'use strict';
// Policy 策略测试：默认值 / 合并 / 依赖约束 / 范围裁剪 / 降级 / 代价估算 / 持久化
process.env.MOSS_CHAT_DATA = require('path').join(require('os').tmpdir(), 'moss-policy-test-' + Date.now());
const P = require('../../lib/policy');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 200); } catch { return String(x); } })()); };

console.log('【1】默认：全部能力关闭，行为与成本不变');
{
  const p = P.resolve();
  t('verify 默认开', p.verify === true);
  t('reflect 默认开', p.reflect === true);
  t('debate 默认关', p.debate.enabled === false);
  t('bestOf 默认关', p.bestOf.enabled === false);
  t('预算默认值', p.budget.maxModelCalls === 40 && p.budget.concurrency === 3 && p.budget.maxNodes === 8);
  t('描述为基础模式', P.describe(p).label === '校验 + 反思重试');
  t('基础模式每节点额外 0 次', P.costEstimate(p).perNode.debate === 0 && P.costEstimate(p).perNode.bestOf === 0);
}

console.log('【2】合并：深合并、数组替换、未知字段丢弃');
{
  const p = P.resolve({ debate: { enabled: true, reviewers: 5 }, budget: { maxModelCalls: 100 }, unknown: 1 });
  t('深合并保留未指定字段', p.debate.enabled === true && p.debate.judge === true && p.debate.reviewers === 5);
  t('预算覆盖', p.budget.maxModelCalls === 100 && p.budget.maxNodes === 8);
  t('未知字段丢弃', !('unknown' in p));
  const q = P.resolve({ budget: null });
  t('null 不破坏', q.budget.maxModelCalls === 40);
}

console.log('【3】依赖约束');
{
  const p = P.resolve({ verify: false, debate: { enabled: true }, bestOf: { enabled: true }, reflect: true });
  t('关校验 → 辩论强制关', p.debate.enabled === false);
  t('关校验 → 择优强制关', p.bestOf.enabled === false);
  t('关校验 → 反思强制关', p.reflect === false);
  t('参数保留以便再开', p.debate.reviewers === 3);
}

console.log('【4】范围裁剪');
{
  const p = P.resolve({ debate: { reviewers: 99 }, bestOf: { n: 0 }, budget: { concurrency: 999, maxNodes: 0, maxRetries: -1, maxModelCalls: 1e9 } });
  t('reviewers 上限 7', p.debate.reviewers === 7);
  t('bestOf.n 下限 1', p.bestOf.n === 1);
  t('concurrency 上限 16', p.budget.concurrency === 16);
  t('maxNodes 下限 1', p.budget.maxNodes === 1);
  t('maxRetries 下限 0', p.budget.maxRetries === 0);
  t('maxModelCalls 上限 500', p.budget.maxModelCalls === 500);
}

console.log('【5】降级：预算不足先关贵的');
{
  const p = P.resolve({ debate: { enabled: true, reviewers: 3, judge: true }, bestOf: { enabled: true, n: 2 }, budget: { maxModelCalls: 20 }, degrade: { reserveForSynthesis: 2 } });
  let d = P.degradeFor(p, { calls: 5 });
  t('预算充足：都开', d.debate && d.bestOf);
  d = P.degradeFor(p, { calls: 13 });  // 剩 7，辩论要 4，择优要 4
  t('剩 7：辩论可开', d.debate === true);
  d = P.degradeFor(p, { calls: 15 });  // 剩 5，辩论要 4 → 5-4=1 < 2 关
  t('剩 5：辩论先关', d.debate === false && /辩论/.test(d.reason));
  t('择优也要 4，5-4=1<2 也关', d.bestOf === false);
  const p2 = P.resolve({ debate: { enabled: true }, degrade: { enabled: false } });
  d = P.degradeFor(p2, { calls: 39 });
  t('关闭降级则不降', d.debate === true);
  d = P.degradeFor(P.resolve(), { calls: 0 });
  t('默认策略降级结果为关', d.debate === false && d.bestOf === false);
}

console.log('【6】代价估算');
{
  const p = P.resolve({ debate: { enabled: true, reviewers: 3, judge: true }, bestOf: { enabled: true, n: 3 } });
  const c = P.costEstimate(p);
  t('辩论代价 = 3+1', c.perNode.debate === 4);
  t('择优代价 = 3*2-2', c.perNode.bestOf === 4);
  t('校验代价 1', c.perNode.verify === 1);
  const d = P.describe(p);
  t('描述含全部', /校验/.test(d.label) && /辩论\(3\+裁判\)/.test(d.label) && /择优\(x3\)/.test(d.label), d.label);
}

console.log('【7】持久化：只存差异');
{
  const p = P.resolve({ debate: { enabled: true }, budget: { maxModelCalls: 60 } });
  const diff = P.diffFromDefaults(p);
  t('只含改动字段', diff.debate?.enabled === true && diff.budget?.maxModelCalls === 60);
  t('不含默认值', diff.verify === undefined && diff.budget?.maxNodes === undefined && diff.debate?.reviewers === undefined);
  const r = P.resolve(diff);
  t('差异可还原', r.debate.enabled === true && r.budget.maxModelCalls === 60 && r.budget.maxNodes === 8);
  t('全默认时差异为空', Object.keys(P.diffFromDefaults(P.resolve())).length === 0);
}

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
require('fs').rmSync(process.env.MOSS_CHAT_DATA, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
