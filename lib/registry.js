'use strict';
/**
 * 工具注册表 —— 插件式扩展
 *
 * 工具定义：
 * {
 *   name, group, desc,
 *   args: { key: '类型? 说明' },
 *   perm: (permObj) => boolean,   // 权限判定
 *   danger: 'safe'|'write'|'exec'|'net',
 *   run: async (args, ctx) => any
 * }
 */
const crypto = require('crypto');
const { EventEmitter } = require('events');

class ToolRegistry extends EventEmitter {
  constructor() {
    super();
    this.tools = new Map();
  }

  /**
   * 注册工具
   * @param {object} def 工具定义
   * @param {object} opts { source: 'builtin'|'plugin'|'mcp', silent }
   */
  register(def, opts = {}) {
    if (!def?.name || typeof def.run !== 'function') {
      throw new Error('工具定义无效：需要 name 和 run');
    }
    if (this.tools.has(def.name) && !opts.overwrite) {
      throw new Error(`工具已存在：${def.name}`);
    }
    const tool = {
      name: def.name,
      group: def.group || 'custom',
      desc: def.desc || '',
      args: def.args || {},
      perm: def.perm || (() => true),
      danger: def.danger || 'safe',
      schema: def.schema || null, // MCP 风格：外部提供的 JSON Schema
      handler: def.handler || null, // MCP 风格：外部处理函数
      run: def.run,
      source: opts.source || 'builtin',
      version: def.version || '1.0.0',
      enabled: def.enabled !== false,
      registeredAt: Date.now(),
    };
    this.tools.set(tool.name, tool);
    if (!opts.silent) this.emit('registered', tool);
    return tool;
  }

  unregister(name) {
    const t = this.tools.get(name);
    this.tools.delete(name);
    if (t) this.emit('unregistered', t);
    return !!t;
  }

  get(name) {
    return this.tools.get(name) || null;
  }

  list() {
    return [...this.tools.values()];
  }

  listByGroup(group) {
    return this.list().filter((t) => t.group === group);
  }

  /** 已授权可用的工具（转成 OpenAI function calling 格式） */
  schemas(perm) {
    const out = [];
    for (const t of this.tools.values()) {
      if (!t.enabled) continue;
      try {
        if (!t.perm(perm)) continue;
      } catch {
        continue;
      }
      if (t.schema) {
        out.push({ type: 'function', function: { name: t.name, description: t.desc, parameters: t.schema } });
        continue;
      }
      const properties = {};
      const required = [];
      for (const [arg, desc] of Object.entries(t.args || {})) {
        // desc 可能不是字符串：AI 自造工具常传 {"city":{"type":"string"}}
        // 这种对象 schema，原代码直接 .includes/.startsWith 会抛 TypeError，
        // 导致整个 registry.schemas() 失败、全部工具从对话里消失。
        const d = typeof desc === 'string' ? desc : String(desc?.description ?? desc?.desc ?? '');
        const optional = d.includes('?') || desc?.optional === true;
        const declared = typeof desc === 'object' && desc?.type ? String(desc.type) : '';
        const type = declared ||
          (d.startsWith('number') ? 'number'
            : d.startsWith('boolean') ? 'boolean'
              : d.startsWith('array') ? 'array'
                : d.startsWith('object') ? 'object'
                  : 'string');
        properties[arg] = { type, description: d.replace(/^\w+\??\s*/, '') || d || arg };
        if (!optional) required.push(arg);
      }
      out.push({
        type: 'function',
        function: {
          name: t.name,
          description: t.desc,
          parameters: { type: 'object', properties, required },
        },
      });
    }
    return out;
  }

  /** 供模型阅读的工具清单（纯文本，给 system prompt 用） */
  describe(perm) {
    const groups = new Map();
    for (const t of this.schemas(perm)) {
      const g = t.function.name.split('_')[0] || 'other';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(`${t.function.name}: ${t.function.description}`);
    }
    const lines = [];
    for (const [g, items] of groups) {
      lines.push(`【${g}】`);
      for (const it of items) lines.push(`  - ${it}`);
    }
    return lines.join('\n');
  }

  /** 从外部（MCP 风格）加载一批工具 */
  loadExternal(list, opts = {}) {
    // 用闭包捕获 registry。
    // 原来 run 里写 this.get(...)，但 this 指向的是那个工具定义字面量
    //（没有 get 方法），所以外部工具一调用就 TypeError。
    const self = this;
    let n = 0;
    for (const item of list || []) {
      try {
        const handler = item.handler || item.call || null;
        if (typeof handler !== 'function') {
          throw new Error(`外部工具 ${item.name} 缺少 handler`);
        }
        self.register(
          {
            name: item.name,
            group: item.group || opts.group || 'mcp',
            desc: item.description || item.desc || '',
            args: item.args || {},
            schema: item.parameters || item.inputSchema || null,
            handler,
            danger: item.danger || 'net',
            perm: item.perm || (() => opts.allowed !== false),
            async run(args, ctx) {
              const h = self.get(item.name)?.handler;
              if (typeof h !== 'function') throw new Error('外部工具缺少 handler');
              return await h(args, ctx);
            },
          },
          { source: opts.source || 'mcp', overwrite: true }
        );
        n++;
      } catch {
        /* 单个失败不影响整批 */
      }
    }
    return n;
  }

  stats() {
    const byGroup = {};
    for (const t of this.tools.values()) byGroup[t.group] = (byGroup[t.group] || 0) + 1;
    return { total: this.tools.size, byGroup, bySource: this.list().reduce((a, t) => ((a[t.source] = (a[t.source] || 0) + 1), a), {}) };
  }
}

module.exports = { ToolRegistry };
