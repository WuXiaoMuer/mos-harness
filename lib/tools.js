'use strict';
/**
 * 工具链 + 权限管理
 *
 * 设计原则：
 *  - 默认全部关闭，逐项白名单开启
 *  - 文件操作限制在 workdir 内，路径逃逸一律拒绝
 *  - 命令执行有超时、输出上限、危险命令黑名单
 *  - 每次调用都记审计日志
 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.MOSS_CHAT_DATA ? path.resolve(process.env.MOSS_CHAT_DATA) : path.join(ROOT, 'data');
const PERM_FILE = path.join(DATA_DIR, 'permissions.json');
const AUDIT_FILE = path.join(DATA_DIR, 'audit.log');

// ───────────────────────── 权限模型 ─────────────────────────
const DEFAULT_PERMS = {
  enabled: false, // 总开关
  fs: {
    read: false,
    write: false,
    list: false,
    root: '', // 空 = 使用默认 workdir
  },
  shell: {
    enabled: false,
    allowlist: [], // 空 = 走黑名单模式
    timeoutMs: 30000,
    maxOutputBytes: 200000,
  },
  net: {
    fetch: false,
    allowHosts: [],
  },
  system: {
    info: false, // 系统信息（CPU/内存/磁盘）
    process: false, // 进程列表
  },
};

const DANGEROUS = [
  /\brm\s+-rf\s+[\/~]/i,
  /\bformat\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /:\(\)\s*\{.*\};\s*:/, // fork bomb
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\bdel\s+\/[sfq]/i,
  /\bRemove-Item\b.*-Recurse.*-Force/i,
  />\s*\/dev\/sd[a-z]/i,
  /\bchmod\s+777\s+\//i,
  /\bcurl\b.*\|\s*(ba)?sh/i,
  /\bwget\b.*\|\s*(ba)?sh/i,
];

let perms = null;

// ── Agent registry 注入点（由 server.js 挂载）──
// 让 callTool 能执行注册到 registry 的插件工具
let getRegistryTool = null;
let getWorkspace = null;

function defaultWorkspace() {
  // 和 server.js 的 pickWorkspace 保持一致：能建就用，建不出来退回 data/workspace
  const legacy = path.join(os.homedir(), 'MOSS-Chat-Workspace');
  const candidates = [legacy, path.join(os.homedir(), 'MOS-Workspace'), path.join(DATA_DIR, 'workspace')];
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch { /* 试下一个 */ }
  }
  return path.join(DATA_DIR, 'workspace');
}

function attachRegistry(registry, workspace) {
  getRegistryTool = (name) => registry?.get?.(name) || null;
  getWorkspace = () => workspace || defaultWorkspace();
}

async function loadPerms() {
  if (perms) return perms;
  try {
    const raw = await fsp.readFile(PERM_FILE, 'utf8');
    perms = deepMerge(structuredClone(DEFAULT_PERMS), JSON.parse(raw));
  } catch {
    perms = structuredClone(DEFAULT_PERMS);
  }
  return perms;
}

async function savePerms(patch) {
  const cur = await loadPerms();
  perms = deepMerge(cur, patch);
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(PERM_FILE, JSON.stringify(perms, null, 2), 'utf8');
  return perms;
}

function deepMerge(base, patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      deepMerge(base[k], v);
    } else {
      base[k] = v;
    }
  }
  return base;
}

// ───────────────────────── 审计 ─────────────────────────
async function audit(entry) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
  try {
    await fsp.mkdir(DATA_DIR, { recursive: true });
    await fsp.appendFile(AUDIT_FILE, line + '\n', 'utf8');
  } catch {
    /* 审计失败不影响主流程 */
  }
}

/**
 * 工作目录
 * - 优先用权限设置里的 fs.root
 * - 目录不存在时自动创建；创建失败则回退到默认目录
 * - 绝不允许把临时目录当成工作目录（测试残留的典型症状）
 */
function workdir() {
  const fallback = defaultWorkspace();
  const r = perms?.fs?.root;
  if (!r) {
    try {
      fs.mkdirSync(fallback, { recursive: true });
    } catch {
      /* 忽略 */
    }
    return fallback;
  }

  const resolved = path.resolve(r);
  try {
    if (fs.existsSync(resolved)) {
      const st = fs.statSync(resolved);
      if (st.isDirectory()) return resolved;
    }
    // 不存在：尝试创建
    fs.mkdirSync(resolved, { recursive: true });
    return resolved;
  } catch {
    // 创建失败（权限/路径非法）：回退默认
    try {
      fs.mkdirSync(fallback, { recursive: true });
    } catch {
      /* 忽略 */
    }
    return fallback;
  }
}

/** 解析真实路径；目标不存在时沿父目录回溯，把软链也展开 */
function realpathLoose(target) {
  let cur = target;
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native ? fs.realpathSync.native(cur) : fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return target;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** 校验路径必须落在 workdir 内，防目录穿越（含软链逃逸） */
function safePath(p) {
  const base = workdir();
  const abs = path.resolve(base, String(p || '.'));
  const rel = path.relative(base, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径越界：${p}（工作目录为 ${base}）`);
  }
  // 真实路径再校验一次：workdir 里的软链不能指向外面
  const realBase = realpathLoose(base);
  const realAbs = realpathLoose(abs);
  const realRel = path.relative(realBase, realAbs);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new Error(`路径越界（软链）：${p}（工作目录为 ${base}）`);
  }
  return abs;
}

// ───────────────────────── 工具实现 ─────────────────────────
const TOOLS = {
  // ── 文件系统 ──
  fs_list: {
    group: 'fs',
    perm: (p) => p.fs.list,
    desc: '列出目录内容',
    args: { path: 'string? 相对路径，默认 .' },
    async run({ path: p = '.' } = {}) {
      const abs = safePath(p);
      const items = await fsp.readdir(abs, { withFileTypes: true });
      return items
        .map((d) => ({
          name: d.name,
          type: d.isDirectory() ? 'dir' : 'file',
        }))
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
        .slice(0, 500);
    },
  },

  fs_read: {
    group: 'fs',
    perm: (p) => p.fs.read,
    desc: '读取文本文件',
    args: { path: 'string', maxBytes: 'number? 默认 100000' },
    async run({ path: p, maxBytes = 100000 } = {}) {
      const abs = safePath(p);
      const st = await fsp.stat(abs);
      if (!st.isFile()) throw new Error('不是文件');
      const limit = Math.min(Number(maxBytes) || 100000, 2_000_000);
      const size = Math.min(st.size, limit);
      // 只读需要的那段，别把几个 GB 的文件整个塞进内存
      const fh = await fsp.open(abs, 'r');
      try {
        const buf = Buffer.alloc(size);
        await fh.read(buf, 0, size, 0);
        return {
          path: p,
          size: st.size,
          truncated: st.size > limit,
          content: buf.toString('utf8'),
        };
      } finally {
        await fh.close();
      }
    },
  },

  fs_write: {
    group: 'fs',
    perm: (p) => p.fs.write,
    desc: '写入文本文件（自动创建父目录）',
    args: { path: 'string', content: 'string', append: 'boolean?' },
    async run({ path: p, content = '', append = false } = {}) {
      const abs = safePath(p);
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      if (append) await fsp.appendFile(abs, String(content), 'utf8');
      else await fsp.writeFile(abs, String(content), 'utf8');
      const st = await fsp.stat(abs);
      return { path: p, bytes: st.size, append: !!append };
    },
  },

  fs_mkdir: {
    group: 'fs',
    perm: (p) => p.fs.write,
    desc: '创建目录',
    args: { path: 'string' },
    async run({ path: p } = {}) {
      const abs = safePath(p);
      await fsp.mkdir(abs, { recursive: true });
      return { ok: true, path: p };
    },
  },

  fs_delete: {
    group: 'fs',
    perm: (p) => p.fs.write,
    desc: '删除文件或空目录（不递归）',
    args: { path: 'string' },
    async run({ path: p } = {}) {
      const abs = safePath(p);
      if (abs === workdir()) throw new Error('不能删除工作目录本身');
      const st = await fsp.stat(abs);
      if (st.isDirectory()) await fsp.rmdir(abs);
      else await fsp.unlink(abs);
      return { ok: true, path: p };
    },
  },

  fs_search: {
    group: 'fs',
    perm: (p) => p.fs.read,
    desc: '在目录中按内容搜索文本',
    args: { query: 'string', path: 'string?', glob: 'string? 如 .js', maxResults: 'number?' },
    async run({ query = '', path: p = '.', glob: ext = '', maxResults = 50 } = {}) {
      if (!query) throw new Error('query 不能为空');
      const base = safePath(p);
      const out = [];
      const needle = String(query).toLowerCase();
      const wantExt = String(ext || '').toLowerCase();

      async function walk(dir, depth = 0) {
        if (depth > 6 || out.length >= maxResults) return;
        let items;
        try {
          items = await fsp.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const d of items) {
          if (out.length >= maxResults) return;
          if (d.name.startsWith('.') || d.name === 'node_modules') continue;
          const full = path.join(dir, d.name);
          if (d.isDirectory()) {
            await walk(full, depth + 1);
          } else if (d.isFile()) {
            if (wantExt && !d.name.toLowerCase().endsWith(wantExt)) continue;
            try {
              const st = await fsp.stat(full);
              if (st.size > 1_000_000) continue;
              const txt = await fsp.readFile(full, 'utf8');
              txt.split(/\r?\n/).forEach((line, i) => {
                if (out.length < maxResults && line.toLowerCase().includes(needle)) {
                  out.push({ file: path.relative(base, full), line: i + 1, text: line.trim().slice(0, 200) });
                }
              });
            } catch {
              /* 二进制或无法读取，跳过 */
            }
          }
        }
      }
      await walk(base);
      return { query, root: p, count: out.length, matches: out };
    },
  },

  // ── 命令执行 ──
  shell_exec: {
    group: 'shell',
    perm: (p) => p.shell.enabled,
    desc: '执行 shell 命令（受超时与输出上限约束）',
    args: { command: 'string', timeoutMs: 'number?' },
    async run({ command = '', timeoutMs } = {}) {
      const cmd = String(command).trim();
      if (!cmd) throw new Error('command 不能为空');

      for (const re of DANGEROUS) {
        if (re.test(cmd)) throw new Error(`命令被拦截（匹配危险模式 ${re}）`);
      }
      const allow = perms.shell.allowlist || [];
      if (allow.length) {
        const first = cmd.split(/\s+/)[0];
        if (!allow.includes(first)) throw new Error(`命令 ${first} 不在白名单内`);
      }

      const limit = Math.min(Number(timeoutMs) || perms.shell.timeoutMs || 30000, 300000);
      const maxOut = perms.shell.maxOutputBytes || 200000;
      const isWin = process.platform === 'win32';

      return await new Promise((resolve) => {
        const child = spawn(isWin ? 'cmd.exe' : '/bin/sh', isWin ? ['/c', cmd] : ['-c', cmd], {
          cwd: workdir(),
          windowsHide: true,
        });
        let out = '';
        let err = '';
        let killed = false;
        const timer = setTimeout(() => {
          killed = true;
          try {
            child.kill();
          } catch {}
        }, limit);

        child.stdout.on('data', (d) => {
          if (out.length < maxOut) out += d.toString();
        });
        child.stderr.on('data', (d) => {
          if (err.length < maxOut) err += d.toString();
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({
            command: cmd,
            code,
            timeout: killed,
            stdout: out.slice(0, maxOut),
            stderr: err.slice(0, maxOut),
          });
        });
        child.on('error', (e) => {
          clearTimeout(timer);
          resolve({ command: cmd, code: -1, error: e.message });
        });
      });
    },
  },

  // ── 网络 ──
  net_fetch: {
    group: 'net',
    perm: (p) => p.net.fetch,
    desc: '抓取 URL 内容（HTML 会自动提取正文）',
    args: { url: 'string', maxBytes: 'number?' },
    async run({ url, maxBytes = 200000 } = {}) {
      const u = new URL(String(url));
      if (!/^https?:$/.test(u.protocol)) throw new Error('仅支持 http/https');
      const allow = perms.net.allowHosts || [];
      if (allow.length && !allow.some((h) => u.hostname === h || u.hostname.endsWith('.' + h))) {
        throw new Error(`主机 ${u.hostname} 不在允许列表`);
      }
      const r = await fetch(u.href, {
        headers: { 'User-Agent': 'MOS-Harness/1.3' },
        signal: AbortSignal.timeout(20000),
      });
      const ct = r.headers.get('content-type') || '';
      const buf = Buffer.from(await r.arrayBuffer());
      let body = buf.slice(0, maxBytes).toString('utf8');
      if (ct.includes('html')) {
        body = body
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/<style[\s\S]*?<\/style>/gi, '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/g, ' ')
          .replace(/\s{2,}/g, ' ')
          .trim();
      }
      return { url: u.href, status: r.status, contentType: ct, truncated: buf.length > maxBytes, body };
    },
  },

  // ── 系统信息 ──
  sys_info: {
    group: 'system',
    perm: (p) => p.system.info,
    desc: '获取 CPU / 内存 / 磁盘 / 平台信息',
    args: {},
    async run() {
      const cpus = os.cpus() || [];
      return {
        platform: process.platform,
        arch: process.arch,
        release: os.release(),
        hostname: os.hostname(),
        uptime: Math.round(os.uptime()),
        cpu: {
          model: cpus[0]?.model?.trim() || 'unknown',
          cores: cpus.length,
          loadavg: os.loadavg().map((n) => +n.toFixed(2)),
        },
        memory: {
          total: os.totalmem(),
          free: os.freemem(),
          usedPct: +(((os.totalmem() - os.freemem()) / os.totalmem()) * 100).toFixed(1),
        },
        node: process.version,
        workdir: workdir(),
      };
    },
  },

  sys_processes: {
    group: 'system',
    perm: (p) => p.system.process,
    desc: '列出进程（按 CPU 排序，取前 30）',
    args: {},
    async run() {
      const isWin = process.platform === 'win32';
      const cmd = isWin
        ? 'powershell -NoProfile -Command "Get-Process | Sort-Object CPU -Descending | Select-Object -First 30 Id,ProcessName,CPU,WorkingSet | ConvertTo-Json"'
        : 'ps -eo pid,comm,pcpu,pmem --sort=-pcpu | head -31';
      const r = await TOOLS.shell_exec.run({ command: cmd, timeoutMs: 15000 });
      if (isWin) {
        try {
          return JSON.parse(r.stdout);
        } catch {
          return r.stdout;
        }
      }
      return r.stdout;
    },
  },
};

// ───────────────────────── 调用入口 ─────────────────────────
/**
 * @param name 工具名
 * @param args 参数
 * @param onProgress 可选回调 (phase, detail) => void，用于实时进度推送
 */
async function callTool(name, args = {}, onProgress = null) {
  const p = await loadPerms();
  const tool = TOOLS[name];
  // 回退到 Agent registry（插件工具、笔记工具等）
  const ext = tool ? null : getRegistryTool?.(name);
  if (!tool && !ext) throw new Error(`未知工具：${name}`);
  if (!p.enabled) throw new Error('工具链总开关未开启');
  if (tool) {
    if (!tool.perm(p)) throw new Error(`工具 ${name} 未获授权（${tool.group}）`);
  } else if (!ext.perm(p)) {
    throw new Error(`工具 ${name} 未获授权（${ext.group}）`);
  }

  const t0 = Date.now();
  const report = (phase, detail) => {
    try {
      onProgress && onProgress(phase, detail);
    } catch {
      /* 进度回调失败不影响执行 */
    }
  };

  report('start', { tool: name, args });
  try {
    const result = tool
      ? await tool.run(args)
      : await ext.run(args, { workspace: getWorkspace?.() });
    const ms = Date.now() - t0;
    report('done', { tool: name, ms });
    await audit({ tool: name, args: redact(args), ok: true, ms });
    return { ok: true, tool: name, result, ms };
  } catch (e) {
    const ms = Date.now() - t0;
    report('error', { tool: name, error: e.message });
    await audit({ tool: name, args: redact(args), ok: false, error: e.message, ms });
    return { ok: false, tool: name, error: e.message, ms };
  }
}

function redact(args) {
  const s = JSON.stringify(args || {});
  return s.length > 500 ? s.slice(0, 500) + '…' : s;
}

/** 给模型看的工具清单（OpenAI function calling 格式） */
async function toolSchemas() {
  const p = await loadPerms();
  const out = [];
  for (const [name, t] of Object.entries(TOOLS)) {
    if (!p.enabled || !t.perm(p)) continue;
    const props = {};
    const required = [];
    for (const [arg, desc] of Object.entries(t.args)) {
      const opt = desc.includes('?');
      const type = desc.startsWith('number') ? 'number' : desc.startsWith('boolean') ? 'boolean' : 'string';
      props[arg] = { type, description: desc };
      if (!opt) required.push(arg);
    }
    out.push({
      type: 'function',
      function: {
        name,
        description: t.desc,
        parameters: { type: 'object', properties: props, required },
      },
    });
  }
  return out;
}

async function auditTail(n = 100) {
  try {
    const raw = await fsp.readFile(AUDIT_FILE, 'utf8');
    return raw.trim().split('\n').filter(Boolean).slice(-n).map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { raw: l };
      }
    });
  } catch {
    return [];
  }
}

module.exports = {
  DEFAULT_PERMS,
  loadPerms,
  savePerms,
  callTool,
  toolSchemas,
  auditTail,
  TOOLS,
  workdir,
  safePath,
  resolveSafe: safePath,
  attachRegistry,
};
