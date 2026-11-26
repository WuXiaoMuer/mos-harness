'use strict';
/**
 * Hook 系统 —— 在关键节点插入可拦截的回调
 *
 * 钩子点：
 *   session.start      会话开始
 *   session.end        会话结束
 *   user.message       用户发消息之前
 *   assistant.message  AI 回复之前
 *   tool.before        工具执行之前（可阻断）
 *   tool.after         工具执行之后
 *   task.step          任务每一步
 *   approval.request   请求审批
 *   error              发生错误
 */
const { EventEmitter } = require('events');

class HookBus extends EventEmitter {
  constructor() {
    super();
    this.hooks = new Map(); // point → [{ id, fn, priority, once }]
    this.log = [];
    this.maxLog = 300;
  }

  /**
   * 注册钩子
   * @param {string} point 钩子点
   * @param {function} fn (payload, ctx) => any
   * @param {object} opts { id, priority, once, name }
   */
  on(point, fn, opts = {}) {
    if (typeof fn !== 'function') throw new Error('hook 必须是函数');
    const id = opts.id || `h_${Math.random().toString(36).slice(2, 10)}`;
    const entry = { id, fn, priority: opts.priority ?? 100, once: !!opts.once, name: opts.name || id };
    if (!this.hooks.has(point)) this.hooks.set(point, []);
    this.hooks.get(point).push(entry);
    this.hooks.get(point).sort((a, b) => a.priority - b.priority);
    return id;
  }

  once(point, fn, opts = {}) {
    return this.on(point, fn, { ...opts, once: true });
  }

  off(id) {
    for (const [, list] of this.hooks) {
      const i = list.findIndex((h) => h.id === id);
      if (i >= 0) {
        list.splice(i, 1);
        return true;
      }
    }
    return false;
  }

  /**
   * 触发钩子
   * @returns {object} { blocked, reason, modified, results }
   */
  async emitPoint(point, payload = {}, ctx = {}) {
    const list = this.hooks.get(point) || [];
    const results = [];
    let blocked = false;
    let reason = '';
    let modified = null;

    for (const h of [...list]) {
      if (h.once) this.off(h.id);
      try {
        const r = await h.fn(payload, ctx);
        results.push({ id: h.id, result: r });

        // 阻断约定：返回 { block: true, reason }
        if (r && typeof r === 'object') {
          if (r.block) {
            blocked = true;
            reason = r.reason || '被钩子阻断';
          }
          if (r.modified !== undefined) {
            modified = r.modified;
            if (typeof payload === 'object' && payload !== null) {
              if (typeof payload === 'string') {
                /* 字符串 payload 用 replace 语义 */
              } else Object.assign(payload, r.modified);
            }
          }
        }
        if (blocked) break;
      } catch (e) {
        results.push({ id: h.id, error: e.message });
      }
    }

    this.pushLog({ point, blocked, reason, at: Date.now() });
    return { blocked, reason, modified, results };
  }

  pushLog(entry) {
    this.log.push(entry);
    if (this.log.length > this.maxLog) this.log.shift();
  }

  tail(n = 50) {
    return this.log.slice(-n);
  }

  list() {
    const out = [];
    for (const [point, list] of this.hooks) {
      for (const h of list) out.push({ point, id: h.id, name: h.name, priority: h.priority });
    }
    return out;
  }

  clear(point) {
    if (point) this.hooks.delete(point);
    else this.hooks.clear();
  }
}

module.exports = { HookBus };
