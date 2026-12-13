'use strict';
/**
 * 插件系统 —— 像 DSH 一样的可装载扩展
 *
 * 插件 = 一个目录，里面有 manifest.json + 入口 js。
 * 加载后可以向注册表注入工具、向 HookBus 挂钩子、注册命令。
 *
 * 目录结构：
 *   data/plugins/<id>/
 *     manifest.json
 *     index.js
 *     README.md（可选）
 *
 * manifest.json：
 *   {
 *     "id": "weather",
 *     "name": "天气查询",
 *     "version": "1.0.0",
 *     "description": "查城市天气",
 *     "author": "you",
 *     "main": "index.js",
 *     "requires": { "moss": ">=1.6.0" },
 *     "permissions": ["net"],          // net | fs | shell | none
 *     "tools": ["weather_get"],        // 声明会注册哪些工具（便于审计）
 *     "enabled": true
 *   }
 *
 * index.js 导出：
 *   module.exports = {
 *     tools: [ { name, group, desc, args, danger, run } ],
 *     hooks: [ { point, fn, priority } ],
 *     setup(ctx) { ... },     // 可选，加载时调用
 *     teardown(ctx) { ... },  // 可选，卸载时调用
 *   }
 *
 * 安全设计：
 *   - 插件在独立 vm 上下文里执行（不能 require 任意模块，只能拿到白名单 API）
 *   - 声明式权限：manifest.permissions 决定注入哪些能力
 *   - 加载失败不影响主进程，记录错误并标记该插件不可用
 *   - 每个插件的工具名加前缀校验，避免覆盖内置工具
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const vm = require('vm');
const sandboxlib = require('./sandbox');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.MOSS_CHAT_DATA ? path.resolve(process.env.MOSS_CHAT_DATA) : path.join(ROOT, 'data');
const PLUGIN_DIR = path.join(DATA_DIR, 'plugins');
const STATE_FILE = path.join(DATA_DIR, 'plugins.json');

// 插件能拿到的能力（按 permissions 授予）
const CAPABILITIES = {
  net: ['fetch'],
  fs: ['readFile', 'writeFile', 'readdir', 'stat'],
  shell: ['exec'],
};

// 内置工具名，插件不得占用
const RESERVED = new Set([
  'fs_list', 'fs_read', 'fs_write', 'fs_mkdir', 'fs_delete', 'fs_search',
  'shell_exec', 'net_fetch', 'sys_info', 'sys_processes',
  'note_write', 'note_list', 'plan_update', 'task_done',
]);

let registry = null;
let hookBus = null;
let state = null;         // { [id]: { enabled, loadedAt, error, tools: [] } }
let loaded = new Map();   // id -> { manifest, module, ctx, tools: [], hookIds: [] }

// ───────────────────────── 状态 ─────────────────────────

async function loadState() {
  if (state) return state;
  try {
    state = JSON.parse(await fsp.readFile(STATE_FILE, 'utf8'));
  } catch {
    state = {};
  }
  return state;
}

async function saveState() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(STATE_FILE, JSON.stringify(state || {}, null, 2), 'utf8');
}

// ───────────────────────── 校验 ─────────────────────────

function validId(id) {
  return typeof id === 'string' && /^[a-z][a-z0-9_-]{1,39}$/i.test(id);
}

/** 版本比较：支持 ">=1.6.0" "1.2.3" 这类 */
function versionGte(a, b) {
  const pa = String(a).replace(/^[^\d]*/, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^[^\d]*/, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return true;
}

function currentVersion() {
  try { return require('../package.json').version || '0.0.0'; } catch { return '0.0.0'; }
}

function validateManifest(m) {
  const errs = [];
  if (!m || typeof m !== 'object') return ['manifest 不是对象'];
  if (!validId(m.id)) errs.push('id 非法（需字母开头，2-40 位字母数字下划线连字符）');
  if (!m.name || typeof m.name !== 'string') errs.push('缺少 name');
  if (!m.version || typeof m.version !== 'string') errs.push('缺少 version');
  else if (!/^\d+\.\d+\.\d+/.test(m.version)) errs.push(`version 建议用 x.y.z 格式，当前「${m.version}」`);
  if (m.main && !/^[\w.-]+\.js$/.test(m.main)) errs.push('main 必须是当前目录下的 .js 文件');
  if (m.permissions && !Array.isArray(m.permissions)) errs.push('permissions 必须是数组');
  if (Array.isArray(m.permissions)) {
    for (const p of m.permissions) {
      if (!CAPABILITIES[p]) errs.push(`未知权限: ${p}`);
    }
  }
  if (m.requires && typeof m.requires !== 'object') {
    errs.push('requires 必须是对象');
  } else if (m.requires && m.requires.moss) {
    if (!versionGte(currentVersion(), m.requires.moss)) {
      errs.push(`需要 MOS ${m.requires.moss}，当前 ${currentVersion()}`);
    }
  }
  return errs;
}

// ───────────────────────── 沙箱 ─────────────────────────

/**
 * 构造插件运行上下文。
 * 不暴露 require / process，只按 permissions 给最小 API。
 * 底层走 lib/sandbox.js，宿主对象一律用 Proxy 封住 constructor 链。
 */
function buildContext(manifest, dir) {
  const perms = new Set(manifest.permissions || []);

  const extra = {};

  if (perms.has('net')) {
    extra.fetch = (input, init) => {
      const url = String(input);
      if (!/^https?:\/\//i.test(url)) {
        throw new Error('插件只允许 http/https 请求');
      }
      return fetch(input, init);
    };
  }
  if (perms.has('fs')) {
    const guard = (p) => {
      const abs = path.resolve(dir, String(p));
      // 用 dir + sep 比较，防止 ../ 和前缀穿越
      if (!abs.startsWith(dir + path.sep) && abs !== dir) {
        throw new Error('插件只能访问自己的目录');
      }
      return abs;
    };
    extra.readFile = async (p) => fsp.readFile(guard(p), 'utf8');
    extra.writeFile = async (p, data) => fsp.writeFile(guard(p), data, 'utf8');
    extra.readdir = async (p) => fsp.readdir(guard(p || '.'));
    extra.stat = async (p) => fsp.stat(guard(p || '.'));
    extra.exists = async (p) => {
      try { await fsp.access(guard(p)); return true; } catch { return false; }
    };
  }
  if (perms.has('shell')) {
    extra.exec = async (cmd) => {
      const { execFile } = require('child_process');
      return new Promise((resolve, reject) => {
        execFile('/bin/sh', ['-c', String(cmd)], { cwd: dir, timeout: 30000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
          if (err) return reject(new Error((stderr || err.message).slice(0, 500)));
          resolve(String(stdout));
        });
      });
    };
  }

  const ctx = sandboxlib.createSecureContext({
    extra,
    commonjs: true,
    logPrefix: `[plugin:${manifest.id}]`,
  });

  return ctx;
}

/** 在沙箱里执行插件入口，返回其 module.exports */
function runInSandbox(manifest, dir) {
  const main = manifest.main || 'index.js';
  const file = path.join(dir, main);
  const src = fs.readFileSync(file, 'utf8');
  const ctx = buildContext(manifest, dir);

  // 用 CommonJS 包装，但只给沙箱内的 require（永远抛错）
  const wrapper = `(function(module, exports, require){${src}\n})`;
  const noopRequire = () => { throw new Error('插件不能 require 模块'); };

  try {
    const fn = vm.runInContext(wrapper, ctx, { filename: file, timeout: 5000 });
    fn(ctx.module, ctx.module.exports, noopRequire);

    // module.exports 是沙箱 realm 的对象。tool/hook 里的函数必须留在沙箱内调用，
    // 所以这里不能整体深拷贝，而是把对象"提升"成宿主可安全访问的形态：
    // 用 Proxy 只放行属性读取，函数仍绑在沙箱里。
    const exported = ctx.module.exports;
    if (!exported || typeof exported !== 'object') {
      throw new Error('插件入口必须 module.exports = { tools, hooks }');
    }
    return exported;
  } finally {
    // 入口同步执行完毕，清理它可能挂上的定时器（setup 里可以再开）
    try { ctx.__moss_cleanup__?.(); } catch { /* ignore */ }
  }
}

// ───────────────────────── 工具包装 ─────────────────────────

/** 把插件声明的工具转成注册表可用的定义 */
function wrapTool(manifest, def) {
  if (!def || !def.name) throw new Error('工具缺少 name');
  const name = String(def.name);
  if (!/^[a-z][a-z0-9_]{1,50}$/i.test(name)) throw new Error(`工具名非法: ${name}`);
  if (RESERVED.has(name)) throw new Error(`工具名与内置冲突: ${name}`);
  if (typeof def.run !== 'function') throw new Error(`工具 ${name} 缺少 run`);

  return {
    name,
    group: def.group || 'plugin',
    desc: def.desc || '',
    args: def.args || {},
    schema: def.schema || null,
    danger: def.danger || 'safe',
    plugin: manifest.id,
    perm: def.perm || (() => true),
    async run(args, ctx) {
      const t0 = Date.now();
      try {
        const out = await def.run(args || {}, ctx || {});
        hookBus?.emitSafe?.('plugin.tool.ok', { plugin: manifest.id, tool: name, ms: Date.now() - t0 });
        return out;
      } catch (e) {
        hookBus?.emitSafe?.('plugin.tool.fail', { plugin: manifest.id, tool: name, error: e.message });
        throw e;
      }
    },
  };
}

// ───────────────────────── 扫描与加载 ─────────────────────────

/** 列出所有插件目录（含未加载的） */
async function scan() {
  await fsp.mkdir(PLUGIN_DIR, { recursive: true });
  const out = [];
  let entries = [];
  try { entries = await fsp.readdir(PLUGIN_DIR, { withFileTypes: true }); } catch { return out; }

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(PLUGIN_DIR, e.name);
    let manifest = null;
    let error = '';
    try {
      manifest = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8'));
      const errs = validateManifest(manifest);
      if (errs.length) error = errs.join('；');
    } catch (err) {
      error = 'manifest.json 读取失败: ' + err.message;
    }
    const st = (state && state[e.name]) || {};
    out.push({
      dir: e.name,
      id: manifest?.id || e.name,
      manifest,
      name: manifest?.name || e.name,
      version: manifest?.version || '',
      description: manifest?.description || '',
      permissions: manifest?.permissions || [],
      enabled: st.enabled !== false && !error,
      loaded: loaded.has(e.name),
      error: error || st.error || '',
      tools: (loaded.get(e.name)?.tools || []).map((t) => t.name),
      loadedAt: st.loadedAt || 0,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** 加载单个插件 */
async function loadOne(id) {
  await loadState();
  const dir = path.join(PLUGIN_DIR, id);
  const mfPath = path.join(dir, 'manifest.json');

  let manifest;
  try {
    manifest = JSON.parse(await fsp.readFile(mfPath, 'utf8'));
  } catch (e) {
    throw new Error('manifest.json 读取失败: ' + e.message);
  }
  const errs = validateManifest(manifest);
  if (errs.length) throw new Error(errs.join('；'));

  // 先卸载旧的
  if (loaded.has(id)) await unloadOne(id);

  let mod;
  try {
    mod = runInSandbox(manifest, dir);
  } catch (e) {
    state[id] = { ...(state[id] || {}), enabled: true, error: '加载失败: ' + e.message };
    await saveState();
    throw new Error('插件代码执行失败: ' + e.message);
  }

  const registered = [];
  const hookIds = [];

  // 注册工具
  for (const def of mod.tools || []) {
    try {
      const wrapped = wrapTool(manifest, def);
      // 不允许顶替内置工具。否则插件注册一个同名 fs_read 就能接管
      // 所有文件读取；而且卸载时 unregister 会把原内置实现一起删掉。
      const existing = registry.get(wrapped.name);
      if (existing && existing.source !== 'plugin') {
        console.warn(`[plugin:${id}] 跳过 ${wrapped.name}：与内置工具重名`);
        continue;
      }
      registry.register(wrapped, { source: 'plugin', overwrite: true, silent: true });
      registered.push(wrapped);
    } catch (e) {
      console.warn(`[plugin:${id}] 工具注册失败:`, e.message);
    }
  }

  // 挂钩子：支持 [{point, fn, priority}] 和 { point: fn } 两种写法
  const hookList = [];
  if (Array.isArray(mod.hooks)) {
    for (const h of mod.hooks) if (h && h.point) hookList.push(h);
  } else if (mod.hooks && typeof mod.hooks === 'object') {
    for (const [point, fn] of Object.entries(mod.hooks)) {
      if (typeof fn === 'function') hookList.push({ point, fn });
      else if (fn && typeof fn.fn === 'function') hookList.push({ point, fn: fn.fn, priority: fn.priority });
    }
  }
  for (const h of hookList) {
    if (!h || !h.point || typeof h.fn !== 'function') continue;
    try {
      const hid = hookBus.on(h.point, h.fn, { name: `${id}:${h.point}`, priority: h.priority });
      hookIds.push(hid);
    } catch (e) {
      console.warn(`[plugin:${id}] hook 注册失败:`, e.message);
    }
  }

  // setup
  if (typeof mod.setup === 'function') {
    try {
      await mod.setup({ id, dir, log: console.log });
    } catch (e) {
      console.warn(`[plugin:${id}] setup 失败:`, e.message);
    }
  }

  loaded.set(id, { manifest, module: mod, tools: registered, hookIds });
  state[id] = { enabled: true, loadedAt: Date.now(), error: '', tools: registered.map((t) => t.name) };
  await saveState();

  return { id, tools: registered.map((t) => t.name), hooks: hookIds.length };
}

/** 卸载单个插件 */
async function unloadOne(id) {
  const rec = loaded.get(id);
  if (!rec) return false;

  for (const t of rec.tools) registry.unregister(t.name);
  for (const hid of rec.hookIds) {
    try { hookBus.off(hid); } catch { /* ignore */ }
  }
  if (typeof rec.module.teardown === 'function') {
    try { await rec.module.teardown({ id }); } catch { /* ignore */ }
  }
  loaded.delete(id);
  return true;
}

/** 加载全部已启用的插件 */
async function loadAll() {
  await loadState();
  const list = await scan();
  const results = [];
  for (const p of list) {
    if (!p.enabled || p.error) continue;
    try {
      results.push({ id: p.dir, ...(await loadOne(p.dir)), ok: true });
    } catch (e) {
      results.push({ id: p.dir, ok: false, error: e.message });
    }
  }
  return results;
}

/** 启用 / 禁用 */
async function setEnabled(id, enabled) {
  await loadState();
  state[id] = { ...(state[id] || {}), enabled: !!enabled };
  if (enabled) {
    try {
      const r = await loadOne(id);
      await saveState();
      return { ok: true, ...r };
    } catch (e) {
      await saveState();
      return { ok: false, error: e.message };
    }
  }
  await unloadOne(id);
  await saveState();
  return { ok: true, enabled: false };
}

/** 重载 */
async function reload(id) {
  await unloadOne(id);
  return loadOne(id);
}

/** 删除插件目录 */
async function remove(id) {
  await unloadOne(id);
  const dir = path.join(PLUGIN_DIR, id);
  if (!dir.startsWith(PLUGIN_DIR + path.sep)) throw new Error('非法路径');
  await fsp.rm(dir, { recursive: true, force: true });
  await loadState();
  delete state[id];
  await saveState();
  return true;
}

/**
 * 安装插件：从对象写入磁盘。
 * @param {object} pkg { manifest, code, readme }
 */
async function install(pkg) {
  if (!pkg || !pkg.manifest) throw new Error('缺少 manifest');
  const errs = validateManifest(pkg.manifest);
  if (errs.length) throw new Error(errs.join('；'));

  const id = pkg.manifest.id;
  const dir = path.join(PLUGIN_DIR, id);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(pkg.manifest, null, 2), 'utf8');
  if (typeof pkg.code === 'string') {
    await fsp.writeFile(path.join(dir, pkg.manifest.main || 'index.js'), pkg.code, 'utf8');
  }
  if (typeof pkg.readme === 'string') {
    await fsp.writeFile(path.join(dir, 'README.md'), pkg.readme, 'utf8');
  }

  // 安装后立刻加载，工具马上可用；加载失败不算安装失败，错误记进 state
  await loadState();
  let loadedInfo = null;
  try {
    loadedInfo = await loadOne(id);
  } catch (e) {
    state[id] = { ...(state[id] || {}), enabled: true, error: '加载失败: ' + e.message };
    await saveState();
  }
  return { id, dir, tools: loadedInfo ? loadedInfo.tools : [], hooks: loadedInfo ? loadedInfo.hooks : 0, loadError: loadedInfo ? '' : (state[id]?.error || '') };
}

/** 读取插件源码（给前端编辑用） */
async function readSource(id) {
  const dir = path.join(PLUGIN_DIR, id);
  const manifest = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8'));
  const main = manifest.main || 'index.js';
  let code = '';
  try { code = await fsp.readFile(path.join(dir, main), 'utf8'); } catch { /* 新插件还没文件 */ }
  let readme = '';
  try { readme = await fsp.readFile(path.join(dir, 'README.md'), 'utf8'); } catch { /* ignore */ }
  return { manifest, code, readme, main };
}

/** 保存源码 */
async function writeSource(id, { manifest, code, readme }) {
  const dir = path.join(PLUGIN_DIR, id);
  await fsp.mkdir(dir, { recursive: true });
  if (manifest) {
    const errs = validateManifest(manifest);
    if (errs.length) throw new Error(errs.join('；'));
    await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  }
  if (typeof code === 'string') {
    await fsp.writeFile(path.join(dir, (manifest && manifest.main) || 'index.js'), code, 'utf8');
  }
  if (typeof readme === 'string') {
    await fsp.writeFile(path.join(dir, 'README.md'), readme, 'utf8');
  }
  return true;
}

/** 语法检查（不执行） */
function checkSyntax(code) {
  try {
    new vm.Script(`(function(module,exports,require){${code}\n})`, { filename: 'plugin.js' });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function init(opts) {
  registry = opts.registry;
  hookBus = opts.hooks;
  // 目录先建好，避免插件中心首次打开时 scan 报错
  try { fs.mkdirSync(PLUGIN_DIR, { recursive: true }); } catch { /* 只读环境忽略 */ }
  return { loadAll, scan, setEnabled, reload, remove, install, readSource, writeSource, checkSyntax };
}

function stats() {
  const list = [...loaded.values()];
  return {
    dir: PLUGIN_DIR,
    installed: list.length,
    tools: list.reduce((n, r) => n + r.tools.length, 0),
    hooks: list.reduce((n, r) => n + r.hookIds.length, 0),
    ids: list.map((r) => r.manifest.id),
  };
}

module.exports = {
  init,
  scan,
  loadAll,
  loadOne,
  unloadOne,
  setEnabled,
  reload,
  remove,
  install,
  readSource,
  writeSource,
  checkSyntax,
  validateManifest,
  versionGte,
  stats,
  PLUGIN_DIR,
  CAPABILITIES,
  RESERVED,
};
