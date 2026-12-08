'use strict';
/**
 * Policy —— 执行器策略（能力开关 + 代价预算）
 *
 * 设计原则：
 *   1. 每个能力是一个独立开关，默认关闭 = 行为与成本和以前一致
 *   2. 所有"加能力"的开关都消耗预算；预算是唯一的真相来源
 *   3. 开关之间有依赖：开辩论必须开校验；开择优必须开校验
 *   4. 预算耗尽时按"代价从高到低"自动降级，而不是整个任务失败
 *
 * 理论对应：
 *   verify   Actor-Critic          校验器只给通过/修正意见
 *   debate   Multi-Agent Debate    多个评审独立评审 → 裁判综合（Du et al., 2023）
 *   bestOf   Self-Consistency      并行多份输出 → 择优（Wang et al., 2022）
 *   reflect  Reflexion             校验失败带修正意见重试（Shinn et al., 2023）
 */

const DEFAULTS = {
  // ── 能力开关（默认全关）──
  verify: true,               // 校验每个节点输出。关掉省 1 次/节点，但失去质量门
  reflect: true,              // 校验失败带意见重试（依赖 verify）
  debate: {
    enabled: false,           // 多智能体辩论（依赖 verify）
    reviewers: 3,             // 评审人数
    judge: true,              // 是否加一个裁判综合；false 则多数票
  },
  bestOf: {
    enabled: false,           // 择优（依赖 verify）
    n: 2,                     // 并行份数
    onlyCritical: true,       // 只对标记为 critical 的节点启用
  },
  // ── 预算：所有开关共享 ──
  budget: {
    maxNodes: 8,
    concurrency: 3,
    nodeMaxSteps: 6,
    maxModelCalls: 40,        // 总模型调用（含校验/辩论/择优/汇总）
    maxDurationMs: 600000,
    maxRetries: 1,
    maxDebateCalls: 12,       // 辩论单独上限，防止一个节点吃光预算
  },
  // ── 降级：预算紧张时先关什么（代价从高到低）──
  degrade: {
    enabled: true,
    reserveForSynthesis: 2,   // 至少给汇总留 2 次调用
  },
};

/** 合并用户策略：数组替换、对象深合并，未知字段丢弃 */
function resolve(input = {}) {
  const out = structuredClone(DEFAULTS);
  const merge = (dst, src) => {
    for (const [k, v] of Object.entries(src || {})) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) { dst[k] = v; continue; }
      if (typeof v === 'object' && dst[k] && typeof dst[k] === 'object') { merge(dst[k], v); continue; }
      if (typeof v === typeof dst[k] || dst[k] === null) dst[k] = v;
    }
  };
  merge(out, input);
  return enforce(out);
}

/** 范围裁剪：0 是合法值，不能用 || 回退 */
const clampNum = (v, def, lo, hi) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : def;
};

/** 依赖约束 + 范围裁剪 */
function enforce(p) {
  // 依赖：辩论、择优都依赖校验
  if (!p.verify) { p.debate.enabled = false; p.bestOf.enabled = false; p.reflect = false; }
  // 范围
  p.debate.reviewers = clampNum(p.debate.reviewers, 3, 1, 7);
  p.bestOf.n = clampNum(p.bestOf.n, 2, 1, 5);
  p.budget.maxNodes = clampNum(p.budget.maxNodes, 8, 1, 32);
  p.budget.concurrency = clampNum(p.budget.concurrency, 3, 1, 16);
  p.budget.nodeMaxSteps = clampNum(p.budget.nodeMaxSteps, 6, 1, 40);
  p.budget.maxModelCalls = clampNum(p.budget.maxModelCalls, 40, 1, 500);
  p.budget.maxRetries = clampNum(p.budget.maxRetries, 1, 0, 5);
  p.budget.maxDebateCalls = clampNum(p.budget.maxDebateCalls, 12, 0, 100);
  p.budget.maxDurationMs = clampNum(p.budget.maxDurationMs, 600000, 1000, 3600000);
  p.degrade.reserveForSynthesis = clampNum(p.degrade.reserveForSynthesis, 2, 0, 10);
  return p;
}

/**
 * 预算紧张时决定是否降级某个能力。
 * @param {object} p     已 resolve 的策略
 * @param {{calls:number}} ctx  当前上下文（已用调用数）
 * @returns {{debate:boolean, bestOf:boolean, reason?:string}}
 */
function degradeFor(p, ctx) {
  if (!p.degrade.enabled) return { debate: p.debate.enabled, bestOf: p.bestOf.enabled };
  const left = p.budget.maxModelCalls - ctx.calls;
  const reserve = p.degrade.reserveForSynthesis;
  let debate = p.debate.enabled;
  let bestOf = p.bestOf.enabled;
  let reason;
  // 辩论一次至少 reviewers(+judge) 次调用
  const debateCost = p.debate.reviewers + (p.debate.judge ? 1 : 0);
  if (debate && left - debateCost < reserve) { debate = false; reason = '辩论：剩余预算不足以完成一轮'; }
  // 择优一次 n 次执行 + n 次校验
  const bestOfCost = p.bestOf.n * 2;
  if (bestOf && left - bestOfCost < reserve) { bestOf = false; reason = (reason ? reason + '；' : '') + '择优：剩余预算不足'; }
  return { debate, bestOf, reason };
}

/** 估算开启某能力的边际成本（给前端展示用） */
function costEstimate(p) {
  const per = { verify: 1, reflect: 0, debate: 0, bestOf: 0 };
  per.debate = p.debate.enabled ? p.debate.reviewers + (p.debate.judge ? 1 : 0) : 0;
  per.bestOf = p.bestOf.enabled ? p.bestOf.n * 2 - 2 : 0;
  return {
    perNode: per,
    note: '每个节点的额外模型调用次数（相对最基础模式）',
  };
}

/** 给人看的策略摘要 */
function describe(p) {
  const on = [];
  if (p.verify) on.push('校验');
  if (p.reflect && p.verify) on.push('反思重试');
  if (p.debate.enabled) on.push(`辩论(${p.debate.reviewers}${p.debate.judge ? '+裁判' : ''})`);
  if (p.bestOf.enabled) on.push(`择优(x${p.bestOf.n})`);
  return {
    label: on.length ? on.join(' + ') : '基础模式',
    cost: costEstimate(p),
  };
}

/** 持久化：只保存用户显式设置的部分，默认值不落盘 */
function diffFromDefaults(p) {
  const out = {};
  const walk = (d, u, path) => {
    for (const k of Object.keys(u)) {
      if (typeof u[k] === 'object' && u[k] !== null && !Array.isArray(u[k])) {
        walk(d[k] || {}, u[k], path + k + '.');
      } else if (u[k] !== d[k]) {
        out[path + k] = u[k];
      }
    }
  };
  walk(DEFAULTS, p, '');
  // 转回嵌套
  const nested = {};
  for (const [k, v] of Object.entries(out)) {
    const parts = k.split('.');
    let cur = nested;
    parts.forEach((part, i) => { if (i === parts.length - 1) cur[part] = v; else { cur[part] = cur[part] || {}; cur = cur[part]; } });
  }
  return nested;
}

module.exports = { DEFAULTS, resolve, enforce, degradeFor, costEstimate, describe, diffFromDefaults };
