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
        const optional = desc.includes('?');
        const type = desc.startsWith('number')
          ? 'number'
          : desc.startsWith('boolean')
            ? 'boolean'
            : desc.startsWith('array')
              ? 'array'
              : 'string';
        properties[arg] = { type, description: desc.replace(/^\w+\??\s*/, '') || desc };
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
    let n = 0;
    for (const item of list || []) {
      try {
        this.register(
          {
            name: item.name,
            group: item.group || opts.group || 'mcp',
            desc: item.description || item.desc || '',
            args: item.args || {},
            schema: item.parameters || item.inputSchema || null,
            handler: item.handler || item.call || null,
            danger: item.danger || 'net',
            perm: item.perm || (() => opts.allowed !== false),
            async run(args, ctx) {
              if (!this.get(item.name)?.handler) throw new Error('外部工具缺少 handler');
              return await this.get(item.name).handler(args, ctx);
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
