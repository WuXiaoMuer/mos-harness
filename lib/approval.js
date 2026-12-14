'use strict';
/**
 * 审批策略引擎
 *
 * 规则格式：
 * {
 *   id, enabled,
 *   tool: 'fs_write' | '*',        // 匹配工具名，支持通配
 *   danger: 'write'|'exec'|'net',   // 按危险等级匹配
 *   pathPattern: '*.md',            // 路径匹配（仅文件类工具）
 *   commandPattern: 'rm ',          // 命令匹配
 *   action: 'allow'|'ask'|'deny',    // 处置
 *   reason: '说明'
 * }
 *
 * 优先级：deny > ask > allow，规则按顺序匹配，先命中先用。
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_RULES = [
  {
    id: 'deny_system',
    enabled: true,
    tool: '*',
    pathPattern: 'C:/Windows/**',
    action: 'deny',
    reason: '系统目录不可写',
  },
  {
    id: 'deny_system2',
    enabled: true,
    tool: '*',
    pathPattern: 'C:/Program Files/**',
    action: 'deny',
    reason: '系统目录不可写',
  },
  {
    id: 'ask_exec',
    enabled: true,
    danger: 'exec',
    action: 'ask',
    reason: '执行命令需要确认',
  },
  {
    id: 'ask_net',
    enabled: true,
    danger: 'net',
    action: 'ask',
    reason: '访问网络需要确认',
  },
];

class ApprovalEngine {
  constructor(file) {
    this.file = file;
    this.rules = null;
    this.pending = new Map(); // id → { resolve, payload }
  }

  load() {
    if (this.rules) return this.rules;
    try {
      this.rules = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(this.rules)) throw new Error('bad');
    } catch {
      this.rules = structuredClone(DEFAULT_RULES);
    }
    return this.rules;
  }

  save(rules) {
    this.rules = Array.isArray(rules) ? rules : this.rules;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.rules, null, 2), 'utf8');
    return this.rules;
  }

  reset() {
    return this.save(structuredClone(DEFAULT_RULES));
  }

  /**
   * 判定
   * @returns {object} { action: 'allow'|'ask'|'deny', reason, ruleId }
   */
  evaluate(toolName, ctx = {}) {
    const rules = this.load();
    const danger = ctx.danger || 'safe';
    const rawPath = ctx.path || '';
    // 模型传的 path 通常是相对路径（如 a.txt 或 ../../Windows/x），
    // 而内置规则写的是绝对模式（C:/Windows/**）。
    // 同时保留相对形态与解析后的绝对形态，规则任一命中即可：
    //   - 相对规则 *.md 能命中 readme.md（原有行为）
    //   - 绝对规则 C:/Windows/** 能命中 ../../Windows/x（补上越权路径）
    let absPath = rawPath;
    if (rawPath) {
      try {
        absPath = path.resolve(ctx.workspace || process.cwd(), String(rawPath));
      } catch {
        absPath = rawPath;
      }
    }
    const command = ctx.command || '';

    for (const r of rules) {
      if (!r.enabled) continue;

      // 工具名匹配
      if (r.tool && r.tool !== '*' && r.tool !== toolName) {
        // 支持前缀通配：'fs_*'
        if (!r.tool.endsWith('*') || !toolName.startsWith(r.tool.slice(0, -1))) continue;
      }

      // 危险等级匹配
      if (r.danger && r.danger !== danger) continue;

      // 路径匹配（相对或绝对任一命中）
      if (r.pathPattern) {
        if (!rawPath) continue;
        const hit =
          matchPattern(rawPath, r.pathPattern) ||
          (absPath !== rawPath && matchPattern(absPath, r.pathPattern));
        if (!hit) continue;
      }

      // 命令匹配
      if (r.commandPattern) {
        if (!command) continue;
        if (!command.toLowerCase().includes(String(r.commandPattern).toLowerCase())) continue;
      }

      return { action: r.action || 'allow', reason: r.reason || '', ruleId: r.id };
    }

    // 没命中任何规则：按危险等级默认
    // exec / net → 需确认；write → 放行（工作目录内写入是核心能力）；safe → 放行
    if (danger === 'exec' || danger === 'net') {
      return { action: 'ask', reason: '高风险操作需要确认', ruleId: 'default' };
    }
    return { action: 'allow', reason: '', ruleId: 'default' };
  }

  /**
   * 生成待审批请求
   */
  request(toolName, ctx, timeoutMs = 120000) {
    const id = `apr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((promiseResolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        promiseResolve({ approved: false, reason: '审批超时', auto: true });
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          this.pending.delete(id);
          promiseResolve(v);
        },
        payload: { id, tool: toolName, ...ctx, at: Date.now() },
      });
    });
  }

  /** 处理审批结果（由前端调用） */
  resolve(id, approved, reason = '') {
    const p = this.pending.get(id);
    if (!p) return { ok: false, error: '审批请求不存在或已过期' };
    p.resolve({ approved: !!approved, reason });
    return { ok: true };
  }

  listPending() {
    return [...this.pending.entries()].map(([id, p]) => ({ id, ...p.payload }));
  }
}

/** 简单的路径通配匹配：* 匹配单层，** 匹配多层 */
function matchPattern(target, pattern) {
  const t = String(target).replace(/\\/g, '/').toLowerCase();
  const p = String(pattern).replace(/\\/g, '/').toLowerCase();

  let re = '';
  let i = 0;
  while (i < p.length) {
    if (p[i] === '*') {
      if (p[i + 1] === '*') { re += '.*'; i += 2; continue; }
      re += '[^/]*'; i++; continue;
    }
    if ('.+^${}()|[]\\?'.includes(p[i])) { re += '\\' + p[i]; i++; continue; }
    re += p[i];
    i++;
  }
  try {
    return new RegExp('^' + re + '$', 'i').test(t);
  } catch {
    return t.includes(p);
  }
}

module.exports = { ApprovalEngine, matchPattern, DEFAULT_RULES };
