'use strict';
/**
 * Toolsmith —— 让 AI 自己写工具并注册给自己用
 *
 * 核心思路：
 *   模型遇到现有工具做不到的事，就调用 tool_forge 写一个新工具，
 *   MOS 在沙箱里校验、试跑，通过后注册进 ToolRegistry，
 *   下一轮工具列表里就多了一个新工具，模型可以直接用。
 *
 * 生命周期：
 *   draft   → 模型提交源码
 *   checked → 语法通过
 *   tested  → 在沙箱里跑过示例
 *   active  → 已注册，可被调用
 *   failed  → 任一步失败，带原因
 *
 * 安全：
 *   - 工具代码跑在 vm 沙箱里，不暴露 require / process
 *   - 只给 manifest 声明的能力（net / fs / shell / none）
 *   - 工具名不能与内置冲突
 *   - 试跑有超时（默认 5s）和输出截断
 *   - 落盘到 data/tools/<name>.js，可审计、可删除
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const vm = require('vm');
const sandboxlib = require('./sandbox');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.MOSS_CHAT_DATA ? path.resolve(process.env.MOSS_CHAT_DATA) : path.join(ROOT, 'data');
const TOOL_DIR = path.join(DATA_DIR, 'tools');
const INDEX_FILE = path.join(DATA_DIR, 'custom-tools.json');

const RESERVED = new Set([
  'fs_list', 'fs_read', 'fs_write', 'fs_mkdir', 'fs_delete', 'fs_search',
  'fs_edit', 'fs_glob', 'fs_read_range',
  'shell_exec', 'net_fetch', 'sys_info', 'sys_processes',
  'note_write', 'note_list', 'plan_update', 'task_done',
  'tool_forge', 'tool_list', 'tool_delete', 'tool_test',
]);

const DANGER_LEVELS = new Set(['safe', 'write', 'exec', 'net']);

let registry = null;
let hookBus = null;
let index = null;   // { [name]: meta }

// ───────────────────────── 索引 ─────────────────────────

async function loadIndex() {
  if (index) return index;
  try {
    index = JSON.parse(await fsp.readFile(INDEX_FILE, 'utf8'));
  } catch {
    index = {};
  }
  return index;
}

async function saveIndex() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(INDEX_FILE, JSON.stringify(index || {}, null, 2), 'utf8');
}

// ───────────────────────── 校验 ─────────────────────────

function validToolName(n) {
  return typeof n === 'string' && /^[a-z][a-z0-9_]{1,50}$/.test(n);
}

/** 静态扫描：禁止明显越权写法 */
function scanSource(code) {
  const warns = [];
  const blocks = [];

  const bad = [
    [/\brequire\s*\(/, '禁止 require 模块'],
    [/\bprocess\b/, '禁止访问 process'],
    [/\bglobalThis\b/, '禁止访问 globalThis'],
    [/\bFunction\s*\(/, '禁止动态构造函数'],
    [/\beval\s*\(/, '禁止 eval'],
    [/import\s*\(/, '禁止动态 import'],
    [/child_process/, '禁止直接引用 child_process'],
    // 原型链逃逸：constructor / __proto__ / getPrototypeOf 是拿宿主 Function 的主路径。
    // 注意不能一刀切拦 constructor —— class A { constructor() {} } 是合法语法，
    // 只拦「当属性用」的形态：x.constructor、[constructor]、x['constructor']。
    [/\.\s*constructor\b/, '禁止访问 .constructor（原型链逃逸）'],
    [/\[\s*['"`]constructor['"`]\s*\]/, '禁止访问 ["constructor"]（原型链逃逸）'],
    [/\b__proto__\b/, '禁止访问 __proto__'],
    [/\bgetPrototypeOf\b/, '禁止 getPrototypeOf（原型链逃逸）'],
    [/\bsetPrototypeOf\b/, '禁止 setPrototypeOf'],
    [/\bReflect\b/, '禁止使用 Reflect'],
    // 字符串拼接拼出 process / require 的常见变形
    [/(['"`])(pr|re|ch|gl|ma)[a-z]*\1\s*\+\s*(['"`])/i, '疑似字符串拼接构造敏感标识符'],
    [/\bmainModule\b/, '禁止访问 mainModule'],
    [/\bbinding\s*\(/, '禁止 process.binding'],
  ];
  for (const [re, msg] of bad) {
    if (re.test(code)) blocks.push(msg);
  }

  // 提示性警告
  if (/\bwhile\s*\(\s*true\s*\)/.test(code)) warns.push('检测到 while(true)，可能超时');
  if (code.length > 20000) warns.push('代码超过 20KB，建议精简');
  // 大段连续单字符拼接，是混淆的典型特征
  const concatCount = (code.match(/['"`]\s*\+\s*['"`]/g) || []).length;
  if (concatCount >= 4) warns.push(`检测到 ${concatCount} 处字符串拼接，可能是混淆`);

  return { blocks, warns };
}

function checkSyntax(code) {
  try {
    new vm.Script(`(async function(ctx){${code}\n})`, { filename: 'custom-tool.js' });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ───────────────────────── 沙箱执行 ─────────────────────────

function buildSandbox(meta, ctxData = {}) {
  const perms = new Set(meta.permissions || []);

  // 能力对象：全部是宿主函数，sandbox.js 会自动用 Proxy 封住 constructor 链
  const extra = {
    // 传入的工具上下文（只读参数）
    args: ctxData.args || {},
    ctx: {
      workspace: ctxData.workspace || '',
      signal: ctxData.signal || null,
    },
    // 安全的内置系统信息（代替 require('os')）
    sys: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      cpus: () => require('os').cpus().length,
      loadavg: () => require('os').loadavg(),
      uptime: () => require('os').uptime(),
      totalmem: () => require('os').totalmem(),
      freemem: () => require('os').freemem(),
      hostname: () => require('os').hostname(),
      now: () => Date.now(),
    },
  };

  if (perms.has('net')) {
    extra.fetch = (input, init) => {
      const url = String(input);
      if (!/^https?:\/\//i.test(url)) throw new Error('只允许 http/https');
      return fetch(input, init);
    };
  }
  if (perms.has('fs')) {
    const root = path.join(DATA_DIR, 'tool-workspace');
    const guard = (p) => {
      const abs = path.resolve(root, String(p || '.'));
      // 用 root + sep 比较，避免 tool-workspace-evil 这类前缀穿越
      if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('只能访问工具工作区');
      return abs;
    };
    extra.readFile = async (p) => fsp.readFile(guard(p), 'utf8');
    extra.writeFile = async (p, d) => fsp.writeFile(guard(p), d, 'utf8');
    extra.readdir = async (p) => fsp.readdir(guard(p));
    extra.exists = async (p) => {
      try { await fsp.access(guard(p)); return true; } catch { return false; }
    };
  }

  return sandboxlib.createSecureContext({
    extra,
    logPrefix: `[tool:${meta.name}]`,
  });
}

/**
 * 执行工具代码。
 * 约定：代码体里用 `args` 取参数，最后 return 结果（可以是 Promise）。
 */
async function execTool(meta, code, args, opts = {}) {
  const timeout = Math.max(500, Math.min(Number(opts.timeoutMs) || 8000, 60000));
  const sandbox = buildSandbox(meta, { args, workspace: TOOL_DIR, signal: opts.signal });

  try {
    const out = await sandboxlib.runInContext(sandbox, code, {
      timeout,
      filename: `tool:${meta.name}`,
    });
    // 结果转回宿主 realm，防止沙箱对象泄漏出去
    return sandboxlib.fromSandboxValue(out);
  } finally {
    // 清理沙箱内的定时器
    try { sandbox.__moss_cleanup__?.(); } catch { /* ignore */ }
  }
}

// ───────────────────────── 注册 ─────────────────────────

/** 把自定义工具注册进 ToolRegistry */
function registerTool(meta, code) {
  const def = {
    name: meta.name,
    group: 'custom',
    desc: meta.desc || '',
    args: meta.args || {},
    danger: DANGER_LEVELS.has(meta.danger) ? meta.danger : 'safe',
    custom: true,
    perm: () => true,
    async run(args, ctx) {
      const out = await execTool(meta, code, args || {}, {
        timeoutMs: meta.timeoutMs,
        signal: ctx?.signal,
      });
      hookBus?.emitSafe?.('toolsmith.run', { name: meta.name, ok: true });
      return out;
    },
  };
  registry.register(def, { source: 'custom', overwrite: true, silent: true });
  return def;
}

// ───────────────────────── 对外 API ─────────────────────────

/**
 * 创建（或覆盖）一个自定义工具。
 * @param {object} spec { name, desc, args, danger, permissions, code, timeoutMs, example }
 */
async function forge(spec) {
  await loadIndex();
  const errs = [];
  if (!validToolName(spec?.name)) errs.push('name 非法（小写字母开头，2-51 位字母数字下划线）');
  if (RESERVED.has(spec?.name)) errs.push(`name 与内置工具冲突: ${spec.name}`);
  if (!spec?.desc || String(spec.desc).length < 4) errs.push('desc 太短，至少要说明这个工具做什么');
  if (typeof spec?.code !== 'string' || !spec.code.trim()) errs.push('缺少 code');

  const perms = Array.isArray(spec?.permissions) ? spec.permissions : [];
  for (const p of perms) {
    if (!['net', 'fs', 'shell', 'none'].includes(p)) errs.push(`未知权限: ${p}`);
  }
  if (perms.includes('shell')) errs.push('自定义工具不允许 shell 权限（请用插件系统）');

  if (errs.length) return { ok: false, stage: 'validate', errors: errs };

  // 静态扫描
  const scan = scanSource(spec.code);
  if (scan.blocks.length) {
    return { ok: false, stage: 'scan', errors: scan.blocks, warns: scan.warns };
  }

  // 语法
  const syn = checkSyntax(spec.code);
  if (!syn.ok) return { ok: false, stage: 'syntax', errors: [syn.error], warns: scan.warns };

  const meta = {
    name: spec.name,
    desc: spec.desc,
    args: spec.args || {},
    danger: DANGER_LEVELS.has(spec.danger) ? spec.danger : 'safe',
    permissions: perms,
    timeoutMs: Number(spec.timeoutMs) || 8000,
    example: spec.example || null,
    createdBy: spec.createdBy || 'ai',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  // 试跑（如果给了示例参数）
  let testResult = null;
  if (spec.example && typeof spec.example === 'object') {
    try {
      const out = await execTool(meta, spec.code, spec.example, { timeoutMs: meta.timeoutMs });
      testResult = { ok: true, output: truncate(out) };
    } catch (e) {
      return { ok: false, stage: 'test', errors: ['试跑失败: ' + e.message], warns: scan.warns };
    }
  }

  // 落盘
  await fsp.mkdir(TOOL_DIR, { recursive: true });
  await fsp.writeFile(path.join(TOOL_DIR, meta.name + '.js'), spec.code, 'utf8');
  index[meta.name] = { ...meta, code: undefined, testResult: testResult?.ok ? 'ok' : 'skipped' };
  await saveIndex();

  // 注册
  registerTool(meta, spec.code);

  hookBus?.emitSafe?.('toolsmith.forged', { name: meta.name });

  return {
    ok: true,
    stage: 'active',
    name: meta.name,
    desc: meta.desc,
    danger: meta.danger,
    permissions: perms,
    test: testResult,
    warns: scan.warns,
  };
}

function truncate(v, max = 4000) {
  let s;
  try {
    s = typeof v === 'string' ? v : JSON.stringify(v);
  } catch {
    s = String(v);
  }
  if (s == null) return '';
  return s.length > max ? s.slice(0, max) + `…[truncated ${s.length - max}]` : s;
}

/** 列出所有自定义工具 */
async function list() {
  await loadIndex();
  return Object.values(index).map((m) => ({
    name: m.name,
    desc: m.desc,
    args: m.args,
    danger: m.danger,
    permissions: m.permissions,
    createdBy: m.createdBy,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    testResult: m.testResult,
    active: !!(registry && registry.get(m.name)),
  })).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/** 读取源码 */
async function readCode(name) {
  if (!validToolName(name)) throw new Error('非法工具名');
  return fsp.readFile(path.join(TOOL_DIR, name + '.js'), 'utf8');
}

/** 删除 */
async function remove(name) {
  await loadIndex();
  if (!validToolName(name)) throw new Error('非法工具名');
  if (registry) registry.unregister(name);
  delete index[name];
  await saveIndex();
  try { await fsp.unlink(path.join(TOOL_DIR, name + '.js')); } catch { /* ignore */ }
  return true;
}

/** 试跑（不注册） */
async function test(spec) {
  const syn = checkSyntax(spec?.code || '');
  if (!syn.ok) return { ok: false, error: syn.error };
  const scan = scanSource(spec.code);
  if (scan.blocks.length) return { ok: false, error: scan.blocks.join('；') };
  try {
    const meta = { name: spec.name || 'preview', permissions: spec.permissions || [] };
    const out = await execTool(meta, spec.code, spec.args || {}, { timeoutMs: spec.timeoutMs });
    return { ok: true, output: truncate(out), type: typeof out };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 启动时加载全部已保存的工具 */
async function loadAll() {
  await loadIndex();
  const results = [];
  for (const meta of Object.values(index)) {
    try {
      const code = await readCode(meta.name);
      registerTool(meta, code);
      results.push({ name: meta.name, ok: true });
    } catch (e) {
      results.push({ name: meta.name, ok: false, error: e.message });
    }
  }
  return results;
}

/** 给模型看的工具说明（用于 system prompt 提示它可以自造工具） */
function describeForPrompt() {
  return [
    '【自造工具】',
    '  当现有工具无法完成任务时，你可以用 tool_forge 创建一个新工具给自己用。',
    '  tool_forge 参数：name（小写+下划线）、desc（一句话说明）、code（函数体，用 args.xxx 取参数，return 结果）、',
    '  args（参数说明对象）、danger（safe/write/net）、permissions（["net"] 表示允许联网）、example（示例参数，会自动试跑）。',
    '  代码运行在沙箱里：不能 require、不能用 process、不能 eval。需要联网就声明 permissions:["net"]。',
    '  沙箱内置 sys 对象可读系统信息：sys.platform / sys.arch / sys.cpus() / sys.loadavg() / sys.uptime() / sys.totalmem() / sys.freemem() / sys.hostname()。',
    '  要读本地文件用 readFile/writeFile/readdir（需 permissions:["fs"]，只能访问工具工作区）。',
    '  创建成功后，下一轮对话就能直接调用这个新工具。',
  ].join('\n');
}

function init(opts) {
  registry = opts.registry;
  hookBus = opts.hooks;
  // 目录先建好，避免工坊抽屉首次打开时 stats 报错
  try { fs.mkdirSync(TOOL_DIR, { recursive: true }); } catch { /* 只读环境忽略 */ }
  return { forge, list, readCode, remove, test, loadAll, describeForPrompt };
}

function stats() {
  return {
    dir: TOOL_DIR,
    count: index ? Object.keys(index).length : 0,
    names: index ? Object.keys(index) : [],
  };
}

module.exports = {
  init,
  forge,
  list,
  readCode,
  remove,
  test,
  loadAll,
  describeForPrompt,
  stats,
  checkSyntax,
  scanSource,
  execTool,
  truncate,
  TOOL_DIR,
  RESERVED,
};
