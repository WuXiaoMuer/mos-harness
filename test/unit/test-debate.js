'use strict';
// 辩论机制测试：mock 模型验证 开关 / 推翻误判 / 多数票 / 预算降级 / 代价
process.env.MOSS_CHAT_DATA = require('path').join(require('os').tmpdir(), 'moss-debate-test-' + Date.now());
require('fs').mkdirSync(process.env.MOSS_CHAT_DATA, { recursive: true });
const { AgentExecutor } = require('../../lib/executor');
const { ToolRegistry } = require('../../lib/registry');
const { HookBus } = require('../../lib/hooks');
const { ApprovalEngine } = require('../../lib/approval');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 220); } catch { return String(x); } })()); };

/** 按脚本回答的 mock 模型：根据 system prompt 里的角色决定输出 */
function mockModel(script) {
  const calls = [];
  const fn = async (cfg, messages, opts) => {
    const sys = messages[0]?.content || '';
    const role = /裁判/.test(sys) ? 'judge' : /第 \d+ 位独立评审/.test(sys) ? 'reviewer' : /校验器/.test(sys) ? 'verifier' : /汇总器/.test(sys) ? 'synth' : 'actor';
    calls.push({ role, messages });
    const r = script[role] ? script[role](messages, calls) : { content: 'ok' };
    return r;
  };
  fn.calls = calls;
  return fn;
}
const count = (fn, role) => fn.calls.filter((c) => c.role === role).length;
// 收集某类事件：ex.on('event') 统一出口
const collected = new Map();
function collect(ex, type) {
  if (!collected.has(ex)) collected.set(ex, new Map());
  const m = collected.get(ex);
  if (!m.has(type)) {
    const arr = [];
    m.set(type, arr);
    ex.on('event', (ev) => { if (ev.type === type) arr.push(ev); });
  }
  return m.get(type);
}
const got = (ex, type) => (collected.get(ex)?.get(type) || []);

function makeExecutor(policy, model) {
  const dir = require('path').join(process.env.MOSS_CHAT_DATA, 'ws');
  const ex = new AgentExecutor({
    registry: new ToolRegistry(), hooks: new HookBus(), approval: new ApprovalEngine(require('path').join(process.env.MOSS_CHAT_DATA, 'appr.json')),
    callModel: model, workspace: dir, dataDir: process.env.MOSS_CHAT_DATA,
    policy: { ...policy, budget: { maxNodes: 1, maxModelCalls: 60, maxRetries: 1, ...(policy.budget || {}) } },
  });
  return ex;
}
// 单节点计划：规划器返回 1 个无依赖节点
const planJson = JSON.stringify({ nodes: [{ id: 'n1', title: '写摘要', goal: '写一段摘要', deps: [], tools: [], verify: '有摘要即可' }], final: '摘要' });
const actorOk = { content: '这是摘要正文。', toolCalls: [] };

(async () => {
  console.log('【1】辩论关闭：单校验器说不通过 → 直接重试');
  {
    let verifierVerdict = false;
    const m = mockModel({
      actor: () => planJson,                      // 第一次调用是规划
      verifier: () => ({ content: JSON.stringify({ pass: verifierVerdict, reason: '不够好', fix: '再写详细点' }) }),
    });
    // 第二次 actor 调用才是执行节点
    let actorCalls = 0;
    m.calls.length = 0;
    const m2 = mockModel({
      actor: () => (++actorCalls === 1 ? planJson : actorOk),
      verifier: () => ({ content: JSON.stringify({ pass: false, reason: '不够好', fix: '再写详细点' }) }),
    });
    const ex = makeExecutor({ debate: { enabled: false } }, m2);
    collect(ex, 'debate.start');
    const r = await ex.run({ prompt: '写摘要', modelCfg: { id: 'c', model: 'm' }, model: 'm' });
    t('无辩论事件', got(ex, 'debate.start').length === 0);
    t('无评审调用', count(m2, 'reviewer') === 0);
    t('校验器被调用 2 次（首次 + 重试后）', count(m2, 'verifier') === 2, count(m2, 'verifier'));
    t('最终标记未通过', r.nodes[0].verified === false || r.nodeResults?.n1?.verified === false, r);
  }

  console.log('【2】辩论开启：单校验器误判，评审多数通过 → 推翻');
  {
    let actorCalls = 0;
    const m = mockModel({
      actor: () => (++actorCalls === 1 ? planJson : actorOk),
      verifier: () => ({ content: JSON.stringify({ pass: false, reason: '误判：认为没有摘要', fix: '重写' }) }),
      reviewer: (msgs, calls) => {
        const idx = calls.filter((c) => c.role === 'reviewer').length;
        // 3 个评审：2 个通过 1 个不通过
        return { content: JSON.stringify({ pass: idx <= 2, reason: 'r' + idx, fix: idx <= 2 ? '' : 'f' }) };
      },
      judge: () => ({ content: JSON.stringify({ pass: true, reason: '多数评审认为已完成', fix: '' }) }),
    });
    const ex = makeExecutor({ debate: { enabled: true, reviewers: 3, judge: true } }, m);
    collect(ex, 'debate.start');
    collect(ex, 'debate.result');
    const ev = got(ex, 'debate.result');
    const r = await ex.run({ prompt: '写摘要', modelCfg: { id: 'c', model: 'm' }, model: 'm' });
    t('辩论启动，3 评审', got(ex, 'debate.start').some((e) => e.reviewers === 3));
    t('评审调用 3 次', count(m, 'reviewer') === 3, count(m, 'reviewer'));
    t('裁判调用 1 次', count(m, 'judge') === 1);
    t('裁决推翻误判', ev.some((e) => e.verdict === 'pass' && e.overturn === true), ev);
    t('票数 2:1', ev.some((e) => e.votes?.pass === 2 && e.votes?.fail === 1), ev);
    t('最终标记通过且 debated', r.nodeResults?.n1?.verified === true && r.nodeResults?.n1?.debated === true, r.nodeResults?.n1);
    t('没有触发重试（actor 只执行 1 次）', actorCalls === 2, actorCalls);
  }

  console.log('【3】辩论开启：评审也认为不通过 → 带综合意见重试');
  {
    let actorCalls = 0;
    const m = mockModel({
      actor: () => (++actorCalls === 1 ? planJson : actorOk),
      verifier: () => ({ content: JSON.stringify({ pass: false, reason: '不够好', fix: 'v-fix' }) }),
      reviewer: () => ({ content: JSON.stringify({ pass: false, reason: 'no', fix: 'r-fix' }) }),
      judge: () => ({ content: JSON.stringify({ pass: false, reason: 'all fail', fix: 'j-fix' }) }),
    });
    const ex = makeExecutor({ debate: { enabled: true, reviewers: 3, judge: true } }, m);
    collect(ex, 'node.retry');
    const r = await ex.run({ prompt: '写摘要', modelCfg: { id: 'c', model: 'm' }, model: 'm' });
    const retried = got(ex, 'node.retry').map((e) => e.reason);
    t('触发重试', retried.length === 1, retried);
    t('重试意见含裁判的修正', /j-fix/.test(retried[0] || ''), retried[0]);
    t('最终未通过', r.nodeResults?.n1?.verified === false);
  }

  console.log('【4】无裁判：多数票，平票保守判不通过');
  {
    let actorCalls = 0;
    const m = mockModel({
      actor: () => (++actorCalls === 1 ? planJson : actorOk),
      verifier: () => ({ content: JSON.stringify({ pass: false, reason: 'x' }) }),
      reviewer: (msgs, calls) => { const n = calls.filter((c) => c.role === 'reviewer').length; return { content: JSON.stringify({ pass: n % 2 === 1 }) }; }, // 2 通过 1 不通过 → 通过
    });
    const ex = makeExecutor({ debate: { enabled: true, reviewers: 3, judge: false } }, m);
    collect(ex, 'debate.result');
    await ex.run({ prompt: '写摘要', modelCfg: { id: 'c', model: 'm' }, model: 'm' });
    const ev = got(ex, 'debate.result');
    t('无裁判调用', count(m, 'judge') === 0);
    t('多数票通过', ev[0]?.verdict === 'pass' && ev[0]?.votes?.pass === 2, ev[0]);
  }

  console.log('【5】预算降级：剩余预算不够一轮辩论 → 跳过');
  {
    let actorCalls = 0;
    const m = mockModel({
      actor: () => (++actorCalls === 1 ? planJson : actorOk),
      verifier: () => ({ content: JSON.stringify({ pass: false, reason: 'x' }) }),
      reviewer: () => ({ content: JSON.stringify({ pass: true }) }),
    });
    // 预算只给 5：规划 1 + 执行 1 + 校验 1 = 3，剩 2；辩论要 4，预留 2 → 跳过
    const ex = makeExecutor({ debate: { enabled: true, reviewers: 3, judge: true }, budget: { maxModelCalls: 5 } }, m);
    collect(ex, 'debate.skipped');
    await ex.run({ prompt: '写摘要', modelCfg: { id: 'c', model: 'm' }, model: 'm' });
    const skipped = got(ex, 'debate.skipped').map((e) => e.reason);
    t('记录跳过原因（每次校验失败都尝试，均因预算跳过）', skipped.length >= 1 && skipped.every((s) => /预算/.test(s)), skipped);
    t('评审未被调用', count(m, 'reviewer') === 0);
  }

  console.log('【6】辩论次数上限 maxDebateCalls');
  {
    // 用 2 节点让辩论有机会触发两次；maxDebateCalls=4 → 只能辩一轮
    const plan2 = JSON.stringify({ nodes: [{ id: 'a', title: 'A', goal: 'a', deps: [], tools: [] }, { id: 'b', title: 'B', goal: 'b', deps: [], tools: [] }], final: 'x' });
    let actorCalls = 0;
    const m = mockModel({
      actor: () => (++actorCalls === 1 ? plan2 : actorOk),
      verifier: () => ({ content: JSON.stringify({ pass: false, reason: 'x' }) }),
      reviewer: () => ({ content: JSON.stringify({ pass: false }) }),
      judge: () => ({ content: JSON.stringify({ pass: false }) }),
      synth: () => ({ content: 'final' }),
    });
    const ex = makeExecutor({ debate: { enabled: true, reviewers: 2, judge: true }, budget: { maxDebateCalls: 3, maxNodes: 2, maxRetries: 0 } }, m);
    collect(ex, 'debate.start');
    await ex.run({ prompt: 'x', modelCfg: { id: 'c', model: 'm' }, model: 'm' });
    const starts = got(ex, 'debate.start').map((e) => e.nodeId);
    t('每轮辩论 3 次调用，上限 3 → 只辩 1 个节点', starts.length === 1, starts);
  }

  console.log('【7】关闭校验 → 辩论无效');
  {
    const m = mockModel({ actor: () => planJson });
    const ex = makeExecutor({ verify: false, debate: { enabled: true } }, m);
    t('策略强制关闭', ex.policy.debate.enabled === false && ex.policy.verify === false);
  }

  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  require('fs').rmSync(process.env.MOSS_CHAT_DATA, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
