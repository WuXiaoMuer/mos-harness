'use strict';
/**
 * 把 lib/tools.js 的工具注册进 ToolRegistry，
 * 并补充 harness 专用工具（笔记、计划、子代理）。
 */
const { ToolRegistry } = require('./registry');
const toolslib = require('./tools');

function buildRegistry(opts = {}) {
  const reg = new ToolRegistry();

  // ── 内置文件工具 ──
  const filePerm = (p) => p?.fs?.list || p?.fs?.read || p?.fs?.write;

  reg.register(
    {
      name: 'fs_list',
      group: 'fs',
      desc: '列出工作目录下的文件与子目录',
      args: { path: 'string? 相对路径，默认 .' },
      perm: (p) => !!p?.fs?.list,
      danger: 'safe',
      async run({ path: p = '.' }) {
        return toolslib.TOOLS.fs_list.run({ path: p });
      },
    },
    { source: 'builtin' }
  );

  reg.register(
    {
      name: 'fs_read',
      group: 'fs',
      desc: '读取文本文件内容',
      args: { path: 'string', maxBytes: 'number? 默认 100000' },
      perm: (p) => !!p?.fs?.read,
      danger: 'safe',
      async run(args) {
        return toolslib.TOOLS.fs_read.run(args);
      },
    },
    { source: 'builtin' }
  );

  reg.register(
    {
      name: 'fs_write',
      group: 'fs',
      desc: '写入文本文件（自动创建父目录）',
      args: { path: 'string', content: 'string', append: 'boolean?' },
      perm: (p) => !!p?.fs?.write,
      danger: 'write',
      async run(args) {
        return toolslib.TOOLS.fs_write.run(args);
      },
    },
    { source: 'builtin' }
  );

  reg.register(
    {
      name: 'fs_mkdir',
      group: 'fs',
      desc: '创建目录',
      args: { path: 'string' },
      perm: (p) => !!p?.fs?.write,
      danger: 'write',
      async run(args) {
        return toolslib.TOOLS.fs_mkdir.run(args);
      },
    },
    { source: 'builtin' }
  );

  reg.register(
    {
      name: 'fs_delete',
      group: 'fs',
      desc: '删除文件或空目录（不递归）',
      args: { path: 'string' },
      perm: (p) => !!p?.fs?.write,
      danger: 'write',
      async run(args) {
        return toolslib.TOOLS.fs_delete.run(args);
      },
    },
    { source: 'builtin' }
  );

  reg.register(
    {
      name: 'fs_search',
      group: 'fs',
      desc: '在工作目录内按内容搜索文本',
      args: { query: 'string', path: 'string?', glob: 'string? 如 .js', maxResults: 'number?' },
      perm: (p) => !!p?.fs?.read,
      danger: 'safe',
      async run(args) {
        return toolslib.TOOLS.fs_search.run(args);
      },
    },
    { source: 'builtin' }
  );

  // ── 命令执行 ──
  reg.register(
    {
      name: 'shell_exec',
      group: 'shell',
      desc: '执行 shell 命令（受超时与危险命令黑名单约束）',
      args: { command: 'string', timeoutMs: 'number?' },
      perm: (p) => !!p?.shell?.enabled,
      danger: 'exec',
      async run(args) {
        return toolslib.TOOLS.shell_exec.run(args);
      },
    },
    { source: 'builtin' }
  );

  // ── 网络 ──
  reg.register(
    {
      name: 'net_fetch',
      group: 'net',
      desc: '抓取 URL 内容（HTML 会自动提取正文）',
      args: { url: 'string', maxBytes: 'number?' },
      perm: (p) => !!p?.net?.fetch,
      danger: 'net',
      async run(args) {
        return toolslib.TOOLS.net_fetch.run(args);
      },
    },
    { source: 'builtin' }
  );

  // ── 系统信息 ──
  reg.register(
    {
      name: 'sys_info',
      group: 'sys',
      desc: '获取 CPU / 内存 / 磁盘 / 平台信息',
      args: {},
      perm: (p) => !!p?.system?.info,
      danger: 'safe',
      async run() {
        return toolslib.TOOLS.sys_info.run();
      },
    },
    { source: 'builtin' }
  );

  reg.register(
    {
      name: 'sys_processes',
      group: 'sys',
      desc: '列出进程（按 CPU 排序，取前 30）',
      args: {},
      perm: (p) => !!p?.system?.process,
      danger: 'safe',
      async run() {
        return toolslib.TOOLS.sys_processes.run();
      },
    },
    { source: 'builtin' }
  );

  // ── Harness 专用 ──
  const notes = new Map();

  reg.register(
    {
      name: 'note_write',
      group: 'agent',
      desc: '记录一条笔记（用于跨步骤保存中间结论）',
      args: { key: 'string', content: 'string' },
      perm: () => true,
      danger: 'safe',
      async run({ key, content }) {
        notes.set(key, content);
        return { ok: true, key, size: String(content).length };
      },
    },
    { source: 'builtin' }
  );

  reg.register(
    {
      name: 'note_read',
      group: 'agent',
      desc: '读取之前记录的笔记',
      args: { key: 'string' },
      perm: () => true,
      danger: 'safe',
      async run({ key }) {
        return { key, content: notes.get(key) ?? null };
      },
    },
    { source: 'builtin' }
  );

  reg.register(
    {
      name: 'note_list',
      group: 'agent',
      desc: '列出所有笔记的 key',
      args: {},
      perm: () => true,
      danger: 'safe',
      async run() {
        return [...notes.keys()];
      },
    },
    { source: 'builtin' }
  );

  return reg;
}

module.exports = { buildRegistry };
