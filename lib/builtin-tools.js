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

  reg.register(
    {
      name: 'fs_edit',
      group: 'fs',
      desc: '精确替换文件片段：把 old_string 改成 new_string。改代码优先用这个，不要整文件重写',
      args: {
        path: 'string',
        old_string: 'string 原文，必须逐字一致',
        new_string: 'string 替换内容，空串表示删除',
        replace_all: 'boolean? 默认 false，只改第一处（要求唯一匹配）',
      },
      perm: (p) => !!p?.fs?.write && !!p?.fs?.read,
      danger: 'write',
      async run(args) {
        return toolslib.TOOLS.fs_edit.run(args);
      },
    },
    { source: 'builtin' }
  );

  reg.register(
    {
      name: 'fs_glob',
      group: 'fs',
      desc: '按 glob 模式查找文件，如 **/*.js、src/**/test-*.ts',
      args: {
        pattern: 'string 支持 * ? ** 和 {a,b}',
        path: 'string? 起始目录，默认 .',
        maxResults: 'number? 默认 200',
      },
      perm: (p) => !!p?.fs?.list || !!p?.fs?.read,
      danger: 'safe',
      async run(args) {
        return toolslib.TOOLS.fs_glob.run(args);
      },
    },
    { source: 'builtin' }
  );

  reg.register(
    {
      name: 'fs_read_range',
      group: 'fs',
      desc: '按行范围读取文件（带行号），适合大文件。配合 fs_search 定位后精读',
      args: {
        path: 'string',
        start: 'number? 起始行，默认 1',
        end: 'number? 结束行（含）',
        maxChars: 'number? 默认 40000',
      },
      perm: (p) => !!p?.fs?.read,
      danger: 'safe',
      async run(args) {
        return toolslib.TOOLS.fs_read_range.run(args);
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
  // notes 按会话分区：原来所有用户/会话共用一个 Map，
  // A 用户写的笔记 B 用户能直接读到（可能含密钥），且只增不减。
  // 这里按 sessionId 分桶，每桶上限 200 条，总桶数上限 500。
  const notesBySession = new Map();
  const MAX_NOTE_BUCKETS = 500;
  const MAX_NOTES_PER_SESSION = 200;

  const bucketOf = (ctx) => {
    const sid = String(ctx?.sessionId || ctx?.state?.sessionId || ctx?.runId || 'default');
    let b = notesBySession.get(sid);
    if (!b) {
      if (notesBySession.size >= MAX_NOTE_BUCKETS) {
        const oldest = notesBySession.keys().next().value;
        if (oldest !== undefined) notesBySession.delete(oldest);
      }
      b = new Map();
      notesBySession.set(sid, b);
    }
    return b;
  };

  reg.register(
    {
      name: 'note_write',
      group: 'agent',
      desc: '记录一条笔记（用于跨步骤保存中间结论，按会话隔离）',
      args: { key: 'string', content: 'string' },
      perm: () => true,
      danger: 'safe',
      async run({ key, content }, ctx) {
        const b = bucketOf(ctx);
        if (!b.has(key) && b.size >= MAX_NOTES_PER_SESSION) {
          const oldest = b.keys().next().value;
          if (oldest !== undefined) b.delete(oldest);
        }
        b.set(String(key), String(content ?? ''));
        return { ok: true, key, size: String(content ?? '').length };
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
      async run({ key }, ctx) {
        const b = bucketOf(ctx);
        return { key, content: b.get(String(key)) ?? null };
      },
    },
    { source: 'builtin' }
  );

  reg.register(
    {
      name: 'note_list',
      group: 'agent',
      desc: '列出当前会话所有笔记的 key',
      args: {},
      perm: () => true,
      danger: 'safe',
      async run(_args, ctx) {
        return [...bucketOf(ctx).keys()];
      },
    },
    { source: 'builtin' }
  );

  // ───────── 工具工坊：让 AI 自己造工具 ─────────
  const toolsmith = require('./toolsmith');

  reg.register(
    {
      name: 'tool_forge',
      group: 'forge',
      desc: '当现有工具做不到时，创建一个新工具给自己用。创建成功后下一轮就能直接调用它。',
      args: {
        name: 'string 工具名，小写字母开头，只能用字母数字下划线',
        desc: 'string 一句话说明这个工具做什么',
        code: 'string 函数体代码。用 args.xxx 取参数，最后 return 结果。不能 require / process / eval',
        args_schema: 'string? 参数说明的 JSON，形如 {"city":"string 城市名"}',
        danger: 'string? safe / write / net，默认 safe',
        permissions: 'string? 需要联网就写 net，需要读写工具工作区就写 fs',
        example: 'string? 示例参数的 JSON，给了会自动试跑验证',
      },
      perm: () => true,
      danger: 'write',
      async run(input) {
        const spec = {
          name: input.name,
          desc: input.desc,
          code: input.code,
          danger: input.danger || 'safe',
          createdBy: 'ai',
        };
        // 参数说明支持 JSON 字符串或对象
        if (input.args_schema) {
          try {
            spec.args = typeof input.args_schema === 'string' ? JSON.parse(input.args_schema) : input.args_schema;
          } catch {
            spec.args = {};
          }
        }
        if (input.permissions) {
          spec.permissions = String(input.permissions)
            .split(/[,\s]+/)
            .map((x) => x.trim())
            .filter(Boolean);
        }
        if (input.example) {
          try {
            spec.example = typeof input.example === 'string' ? JSON.parse(input.example) : input.example;
          } catch {
            /* 示例解析失败就当没给 */
          }
        }
        return toolsmith.forge(spec);
      },
    },
    { source: 'builtin' }
  );

  reg.register(
    {
      name: 'tool_list',
      group: 'forge',
      desc: '列出所有自定义工具（AI 自己造的）',
      args: {},
      perm: () => true,
      danger: 'safe',
      async run() {
        const list = await toolsmith.list();
        return { count: list.length, tools: list };
      },
    },
    { source: 'builtin' }
  );

  reg.register(
    {
      name: 'tool_test',
      group: 'forge',
      desc: '试跑一段工具代码，不注册。用来验证想法是否可行。',
      args: {
        code: 'string 函数体代码',
        args_json: 'string? 试跑用的参数 JSON',
        permissions: 'string? net / fs',
      },
      perm: () => true,
      danger: 'safe',
      async run(input) {
        let a = {};
        if (input.args_json) {
          try { a = JSON.parse(input.args_json); } catch { /* ignore */ }
        }
        return toolsmith.test({
          name: 'preview',
          code: input.code,
          args: a,
          permissions: input.permissions ? String(input.permissions).split(/[,\s]+/).filter(Boolean) : [],
        });
      },
    },
    { source: 'builtin' }
  );

  reg.register(
    {
      name: 'tool_delete',
      group: 'forge',
      desc: '删除一个自定义工具',
      args: { name: 'string 工具名' },
      perm: () => true,
      danger: 'write',
      async run({ name }) {
        return { ok: await toolsmith.remove(name) };
      },
    },
    { source: 'builtin' }
  );

  return reg;
}

module.exports = { buildRegistry };
