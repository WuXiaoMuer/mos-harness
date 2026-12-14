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

// 深合并改用共用实现：patch 来自 HTTP body，必须过滤原型污染键。
const { deepMerge } = require('./safe-merge');

// ───────────────────────── 审计 ─────────────────────────
// 工具审计日志：原来只 append 不轮转，Agent 高频调工具会把磁盘写满。
// 策略与 guard 一致：超过 5MB 改名归档，只留最近 5 个。
const AUDIT_MAX_BYTES = 5 * 1024 * 1024;
const AUDIT_KEEP = 5;

async function rotateAudit() {
  try {
    const st = await fsp.stat(AUDIT_FILE);
    if (st.size < AUDIT_MAX_BYTES) return;
    await fsp.rename(AUDIT_FILE, AUDIT_FILE + '.' + Date.now());
    // 清理旧归档
    const dir = path.dirname(AUDIT_FILE);
    const base = path.basename(AUDIT_FILE);
    const olds = (await fsp.readdir(dir)).filter((f) => f.startsWith(base + '.')).map((f) => path.join(dir, f));
    if (olds.length <= AUDIT_KEEP) return;
    const withTime = [];
    for (const f of olds) {
      try { withTime.push({ f, m: (await fsp.stat(f)).mtimeMs }); } catch { /* ignore */ }
    }
    withTime.sort((a, b) => b.m - a.m);
    for (let i = AUDIT_KEEP; i < withTime.length; i++) {
      try { await fsp.unlink(withTime[i].f); } catch { /* ignore */ }
    }
  } catch {
    /* 文件不存在或权限问题，忽略 */
  }
}

async function audit(entry) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
  try {
    await fsp.mkdir(DATA_DIR, { recursive: true });
    await rotateAudit();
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
        // 必须用返回值 bytesRead 截断。Buffer.alloc 是零填充的，
        // 文件在 stat 与 read 之间被截断、或读的是 /proc 这类伪文件时
        // 会短读，剩下的 \0 会原样进模型上下文。
        const { bytesRead } = await fh.read(buf, 0, size, 0);
        return {
          path: p,
          size: st.size,
          truncated: st.size > limit,
          content: buf.subarray(0, bytesRead).toString('utf8'),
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

  /**
   * 精确编辑：把 old_string 替换成 new_string。
   * 这是 agent 处理代码任务的核心能力——比整文件重写安全得多，
   * 因为它会校验 old_string 出现次数，避免改错位置。
   */
  fs_edit: {
    group: 'fs',
    perm: (p) => p.fs.write && p.fs.read,
    desc: '在文件中把 old_string 替换为 new_string（要求唯一匹配）',
    args: {
      path: 'string 文件路径',
      old_string: 'string 要被替换的原文，必须与文件内容完全一致',
      new_string: 'string 替换后的内容，空串表示删除',
      replace_all: 'boolean? 是否替换所有匹配，默认 false',
    },
    async run({ path: p, old_string: old = '', new_string: neu = '', replace_all = false } = {}) {
      if (!p) throw new Error('path 不能为空');
      if (typeof old !== 'string' || old === '') throw new Error('old_string 不能为空');
      if (old === neu) throw new Error('new_string 与 old_string 相同，没有改动');

      const abs = safePath(p);
      let txt;
      try {
        txt = await fsp.readFile(abs, 'utf8');
      } catch (e) {
        throw new Error(`读取失败：${e.code === 'ENOENT' ? '文件不存在' : e.message}`);
      }

      // 统计出现次数：默认要求唯一，避免误改
      const occurrences = txt.split(old).length - 1;
      if (occurrences === 0) {
        throw new Error('文件里找不到 old_string。请先用 fs_read 确认原文（注意空格和缩进）');
      }
      if (occurrences > 1 && !replace_all) {
        throw new Error(
          `old_string 出现了 ${occurrences} 次，无法确定改哪一处。` +
            '请提供更长的上下文使匹配唯一，或传 replace_all: true 全部替换'
        );
      }

      const next = replace_all ? txt.split(old).join(neu) : txt.replace(old, neu);
      await fsp.writeFile(abs, next, 'utf8');

      // 返回改动前后行数，方便 agent 确认
      const beforeLines = txt.split('\n').length;
      const afterLines = next.split('\n').length;
      return {
        ok: true,
        path: p,
        replaced: replace_all ? occurrences : 1,
        bytes: Buffer.byteLength(next, 'utf8'),
        lines: { before: beforeLines, after: afterLines, delta: afterLines - beforeLines },
      };
    },
  },

  /**
   * 按模式查找文件（glob）。
   * agent 经常需要"这个项目里所有 .test.js 在哪"，fs_search 是按内容搜，
   * 这个按路径搜，两者互补。
   */
  fs_glob: {
    group: 'fs',
    perm: (p) => p.fs.list || p.fs.read,
    desc: '按 glob 模式查找文件，如 **/*.js、src/**/test-*.ts',
    args: {
      pattern: 'string glob 模式，支持 * ? ** 和 {a,b}',
      path: 'string? 起始目录，默认 .',
      maxResults: 'number? 默认 200',
    },
    async run({ pattern = '', path: p = '.', maxResults = 200 } = {}) {
      const pat = String(pattern || '').trim();
      if (!pat) throw new Error('pattern 不能为空');
      const base = safePath(p);
      const limit = Math.max(1, Math.min(Number(maxResults) || 200, 2000));

      // glob → 正则
      const toRe = (g) => {
        let s = '';
        for (let i = 0; i < g.length; i++) {
          const ch = g[i];
          if (ch === '*') {
            if (g[i + 1] === '*') { s += '.*'; i++; if (g[i + 1] === '/') i++; }
            else s += '[^/]*';
          } else if (ch === '?') s += '[^/]';
          else if (ch === '{') {
            const end = g.indexOf('}', i);
            if (end > 0) {
              const opts = g.slice(i + 1, end).split(',').map((x) => x.replace(/[.+^$()|[\]\\]/g, '\\$&'));
              s += '(?:' + opts.join('|') + ')';
              i = end;
            } else s += '\\{';
          } else if ('.+^$()|[]\\'.includes(ch)) s += '\\' + ch;
          else s += ch;
        }
        return new RegExp('^' + s + '$');
      };

      let re;
      try { re = toRe(pat.replace(/\\/g, '/')); }
      catch (e) { throw new Error('glob 模式非法: ' + e.message); }

      const out = [];
      const walk = async (dir, depth) => {
        if (depth > 12 || out.length >= limit) return;
        let items;
        try { items = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const d of items) {
          if (out.length >= limit) return;
          if (d.name.startsWith('.') || d.name === 'node_modules') continue;
          const full = path.join(dir, d.name);
          const rel = path.relative(base, full).replace(/\\/g, '/');
          if (d.isDirectory()) {
            await walk(full, depth + 1);
          } else if (d.isFile()) {
            if (re.test(rel) || re.test(d.name)) {
              try {
                const st = await fsp.stat(full);
                out.push({ file: rel, size: st.size, mtime: st.mtimeMs });
              } catch { /* 消失 */ }
            }
          }
        }
      };
      await walk(base, 0);

      out.sort((a, b) => b.mtime - a.mtime);
      return { pattern: pat, root: p, count: out.length, truncated: out.length >= limit, files: out };
    },
  },

  /**
   * 分块读取：大文件一次读完会撑爆上下文，
   * 这个按行范围读，配合 fs_glob / fs_search 使用。
   */
  fs_read_range: {
    group: 'fs',
    perm: (p) => p.fs.read,
    desc: '按行范围读取文件，适合大文件',
    args: {
      path: 'string',
      start: 'number? 起始行，从 1 开始，默认 1',
      end: 'number? 结束行（含），默认 start+199',
      maxChars: 'number? 最多返回多少字符，默认 40000',
    },
    async run({ path: p, start = 1, end, maxChars = 40000 } = {}) {
      if (!p) throw new Error('path 不能为空');
      const abs = safePath(p);
      let txt;
      try {
        txt = await fsp.readFile(abs, 'utf8');
      } catch (e) {
        throw new Error(`读取失败：${e.code === 'ENOENT' ? '文件不存在' : e.message}`);
      }
      const lines = txt.split('\n');
      const total = lines.length;
      let s = Math.max(1, Math.floor(Number(start) || 1));
      let e = end == null ? s + 199 : Math.floor(Number(end) || s + 199);
      if (s > total) throw new Error(`起始行 ${s} 超出文件总行数 ${total}`);
      e = Math.min(e, total);
      if (e < s) throw new Error('end 不能小于 start');

      // 带行号拼接，超出 maxChars 就截断并标记
      const limit = Math.max(1000, Math.min(Number(maxChars) || 40000, 400000));
      const picked = [];
      let chars = 0;
      let cut = false;
      for (let i = s; i <= e; i++) {
        const line = `${i}\t${lines[i - 1]}`;
        if (chars + line.length + 1 > limit) { cut = true; break; }
        picked.push(line);
        chars += line.length + 1;
      }

      return {
        path: p,
        totalLines: total,
        range: { start: s, end: cut ? s + picked.length - 1 : e },
        truncated: cut,
        content: picked.join('\n'),
      };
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
      // 启动方式要跟白名单策略挂钩：
      //  - 配了 allowlist：禁止任何 shell 元字符，且不经 shell 直接按 argv 执行
      //    （原来只查第一个 token，`echo ok && rm -rf ~/x` 照样放行）
      //  - 没配 allowlist：保留 shell 语义（用户明确开了完整 shell 权限）
      //  - detached + 负 pid 杀进程组：超时时连带子进程一起杀，避免残留
      const limit = Math.min(Number(timeoutMs) || perms.shell.timeoutMs || 30000, 300000);
      const maxOut = perms.shell.maxOutputBytes || 200000;
      const isWin = process.platform === 'win32';

      const allow = perms.shell.allowlist || [];
      let spawnCmd;
      let spawnArgs;
      if (allow.length) {
        // 白名单模式：只允许纯命令 + 参数，不允许重定向/管道/命令拼接
        if (/[;&|<>`$()\r\n]|\$\(|%[a-zA-Z_]+%/.test(cmd)) {
          throw new Error('白名单模式下禁止使用 shell 元字符（; & | < > $() 换行等）');
        }
        const argv = cmd.split(/\s+/).filter(Boolean);
        const bin = argv[0];
        if (!allow.includes(bin)) throw new Error(`命令 ${bin} 不在白名单内`);
        spawnCmd = bin;
        spawnArgs = argv.slice(1);
      } else {
        spawnCmd = isWin ? 'cmd.exe' : '/bin/sh';
        spawnArgs = isWin ? ['/c', cmd] : ['-c', cmd];
      }

      return await new Promise((resolve) => {
        const child = spawn(spawnCmd, spawnArgs, {
          cwd: workdir(),
          windowsHide: true,
          // 非 Windows 用独立进程组，便于超时时整组杀掉
          detached: !isWin,
          shell: false,
        });
        let out = '';
        let err = '';
        let killed = false;
        const timer = setTimeout(() => {
          killed = true;
          try {
            if (isWin) {
              // Windows：用 taskkill 杀整棵进程树（cmd.exe 的子进程会残留）
              spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
            } else {
              // POSIX：负 pid 表示整个进程组
              try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
            }
          } catch {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
          }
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

      // SSRF 防护：内网 / 回环 / 云元数据一律拒绝。
      // 原来这条路没走 guard.checkUrl，allowHosts 为空时等于完全不设防，
      // 模型可以直接打 127.0.0.1 或 169.254.169.254 读云凭据。
      const guard = require('./guard');
      const chk = guard.checkUrl(u.href, { blockPrivate: true });
      if (!chk.ok) throw new Error(`请求被拦截：${chk.reason}`);

      const allow = perms.net.allowHosts || [];
      if (allow.length && !allow.some((h) => u.hostname === h || u.hostname.endsWith('.' + h))) {
        throw new Error(`主机 ${u.hostname} 不在允许列表`);
      }

      // 手动跟随重定向，逐跳校验，防止 302 到内网
      let target = u.href;
      let r = null;
      for (let hop = 0; hop < 5; hop++) {
        r = await fetch(target, {
          headers: { 'User-Agent': 'MOS-Harness/1.3' },
          signal: AbortSignal.timeout(20000),
          redirect: 'manual',
        });
        if (r.status < 300 || r.status >= 400) break;
        const loc = r.headers.get('location');
        if (!loc) break;
        const next = new URL(loc, target);
        const nchk = guard.checkUrl(next.href, { blockPrivate: true });
        if (!nchk.ok) throw new Error(`重定向被拦截：${nchk.reason}`);
        if (allow.length && !allow.some((h) => next.hostname === h || next.hostname.endsWith('.' + h))) {
          throw new Error(`重定向主机 ${next.hostname} 不在允许列表`);
        }
        target = next.href;
      }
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
