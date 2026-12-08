'use strict';
// Harness 单元测试：registry / hooks / approval / agent
const path = require('path');
const os = require('os');
const fs = require('fs');

const TMP = path.join(os.tmpdir(), 'moss-harness-test-' + Date.now());
fs.mkdirSync(TMP, { recursive: true });

const { ToolRegistry } = require('../../lib/registry');
const { HookBus } = require('../../lib/hooks');
const { ApprovalEngine, matchPattern } = require('../../lib/approval');
const { AgentHarness } = require('../../lib/agent');

let pass = 0;
let fail = 0;
const ck = (n, c, x = '') => {
  c ? (pass++, console.log(`  ✓ ${n}${x ? '  ' + x : ''}`)) : (fail++, console.log(`  ✗ ${n}${x ? '  ' + x : ''}`));
};

(async () => {
  // 全局超时保护，避免审批等待导致挂起
  const guard = setTimeout(() => {
    console.error('\n⏱ 测试超时（30s），强制退出');
    process.exit(1);
  }, 30000);

  console.log('\n【1】ToolRegistry');
  const reg = new ToolRegistry();
  reg.register({
    name: 'echo',
    group: 'test',
    desc: '回显',
    args: { text: 'string' },
    perm: () => true,
    danger: 'safe',
    async run({ text }) {
      return { echoed: text };
    },
  });
  ck('注册成功', reg.list().length === 1);
  ck('重复注册报错', await (async () => {
    try {
      reg.register({ name: 'echo', run: async () => ({}) });
      return false;
    } catch {
      return true;
    }
  })());
  reg.register({ name: 'secret', group: 'test', desc: '需授权', perm: (p) => p.allow === true, danger: 'write', run: async () => ({}) });
  ck('权限过滤', reg.schemas({ allow: false }).length === 1, `${reg.schemas({ allow: false }).length} 个`);
  ck('授权后可见', reg.schemas({ allow: true }).length === 2);
  ck('schema 格式正确', reg.schemas({ allow: true })[0].type === 'function');
  ck('参数 required 正确', reg.schemas({ allow: true })[0].function.parameters.required.includes('text'));
  ck('可选参数不进 required', !reg.schemas({ allow: true })[1].function.parameters.required.includes('x'));
  ck('describe 文本', reg.describe({ allow: true }).includes('echo'));
  reg.unregister('secret');
  ck('卸载工具', reg.get('secret') === null);
  ck('stats', reg.stats().total === 1);

  // 外部工具加载
  const n = reg.loadExternal([
    { name: 'ext1', description: '外部工具', parameters: { type: 'object', properties: { q: { type: 'string' } } }, handler: async () => ({ ok: 1 }) },
  ]);
  ck('加载外部工具', n === 1);
  ck('外部工具 schema 透传', reg.get('ext1').schema.type === 'object');

  console.log('\n【2】HookBus');
  const hooks = new HookBus();
  let called = 0;
  hooks.on('tool.before', () => {
    called++;
  });
  await hooks.emitPoint('tool.before', { name: 'x' });
  ck('钩子被触发', called === 1);

  hooks.on('tool.before', () => ({ block: true, reason: '禁止' }));
  const blocked = await hooks.emitPoint('tool.before', { name: 'x' });
  ck('可以阻断', blocked.blocked === true && blocked.reason === '禁止');

  const h2 = new HookBus();
  h2.on('user.message', (p) => ({ modified: p.text + '!' }));
  const mod = await h2.emitPoint('user.message', { text: 'hi' });
  ck('可以改写', mod.modified === 'hi!');

  const h3 = new HookBus();
  let onceCount = 0;
  h3.once('x', () => onceCount++);
  await h3.emitPoint('x');
  await h3.emitPoint('x');
  ck('once 只触发一次', onceCount === 1);

  const h4 = new HookBus();
  const id = h4.on('a', () => {});
  ck('off 移除', h4.off(id) === true);
  ck('list 返回钩子', new HookBus().list().length === 0);

  console.log('\n【3】ApprovalEngine');
  const ap = new ApprovalEngine(path.join(TMP, 'rules.json'));
  ap.reset();
  const r1 = ap.evaluate('fs_write', { danger: 'write', path: 'a.txt' });
  ck('写操作默认可写（工作目录内）', r1.action === 'allow', r1.action);
  const r2 = ap.evaluate('fs_read', { danger: 'safe', path: 'a.txt' });
  ck('读操作放行', r2.action === 'allow');
  const r3 = ap.evaluate('shell_exec', { danger: 'exec', command: 'ls' });
  ck('执行需确认', r3.action === 'ask');
  const r4 = ap.evaluate('fs_write', { danger: 'write', path: 'C:/Windows/x.txt' });
  ck('系统路径被拒', r4.action === 'deny', r4.action);

  // 自定义规则
  ap.save([
    { id: 'x', enabled: true, tool: 'fs_write', pathPattern: '*.md', action: 'allow', reason: 'markdown 允许' },
  ]);
  const r5 = ap.evaluate('fs_write', { danger: 'write', path: 'readme.md' });
  ck('路径规则命中', r5.action === 'allow' && r5.ruleId === 'x');
  const r6 = ap.evaluate('fs_write', { danger: 'write', path: 'a.exe' });
  ck('未命中走默认（写=放行）', r6.action === 'allow', r6.action);

  ck('通配匹配 **', matchPattern('a/b/c/d.txt', 'a/**'));
  ck('通配匹配 * 只单层', !matchPattern('a/b/c.txt', 'a/*'));
  ck('单层不跨目录', !matchPattern('a/b/c.txt', 'a/*'));

  // 审批请求
  const ap2 = new ApprovalEngine(path.join(TMP, 'r2.json'));
  ap2.reset();
  const pend = ap2.request('fs_write', { danger: 'write', path: 'x.txt' }, 5000);
  await new Promise((r) => setTimeout(r, 50));
  ck('有待审批', ap2.listPending().length === 1);
  const pid = ap2.listPending()[0].id;
  ap2.resolve(pid, true, 'ok');
  const ans = await pend;
  ck('审批可解决', ans.approved === true);
  ck('解决后清空', ap2.listPending().length === 0);

  console.log('\n【4】AgentHarness（模拟模型）');
  const registry = new ToolRegistry();
  let toolRan = 0;
  registry.register({
    name: 'add',
    group: 'math',
    desc: '加法',
    args: { a: 'number', b: 'number' },
    perm: () => true,
    danger: 'safe',
    async run({ a, b }) {
      toolRan++;
      return { sum: a + b };
    },
  });
  registry.register({
    name: 'danger',
    group: 'sys',
    desc: '危险操作',
    args: {},
    perm: () => true,
    danger: 'exec',
    async run() {
      return { done: true };
    },
  });

  const hk = new HookBus();
  const apv = new ApprovalEngine(path.join(TMP, 'r3.json'));
  apv.save([
    // 明确放行 safe 类工具，其余走默认
    { id: 'safe_ok', enabled: true, tool: 'add', action: 'allow', reason: '纯计算' },
  ]);

  // 模型：第一次要求调工具，第二次给最终答案
  let callCount = 0;
  const callModel = async (messages) => {
    callCount++;
    if (callCount === 1) {
      return {
        content: '',
        toolCalls: [{ id: 'c1', name: 'add', arguments: '{"a":1,"b":2}' }],
      };
    }
    return { content: '最终答案是 3', toolCalls: [] };
  };

  const mockCfg = { model: 'mock-model', baseUrl: 'http://mock.local', apiKey: 'sk-mock' };

  const agent = new AgentHarness({
    registry,
    hooks: hk,
    approval: apv,
    callModel,
    workspace: TMP,
  });

  const st = await agent.run({ prompt: '算一下 1+2', modelCfg: mockCfg });
  ck('执行完成', st.status === 'done', st.status);
  ck('工具被调用', toolRan === 1);
  ck('拿到最终答案', st.finalText.includes('3'), st.finalText);
  ck('记录了步骤', st.steps >= 1, `${st.steps} 步`);
  ck('记录了工具调用', st.toolCalls.length === 1);

  // 钩子阻断
  const hk2 = new HookBus();
  hk2.on('tool.before', () => ({ block: true, reason: '禁止' }));
  const agent2 = new AgentHarness({
    registry,
    hooks: hk2,
    approval: apv,
    callModel: async () => ({ content: '', toolCalls: [{ id: 'c1', name: 'add', arguments: '{"a":1,"b":2}' }] }),
    workspace: TMP,
  });
  const st2 = await agent2.run({ prompt: 'x', modelCfg: mockCfg });
  ck('钩子能阻断工具', st2.toolCalls[0].status === 'blocked', st2.toolCalls[0].status);

  // 审批拒绝
  const apv2 = new ApprovalEngine(path.join(TMP, 'r4.json'));
  apv2.save([{ id: 'askall', enabled: true, tool: 'add', action: 'ask', reason: '需确认' }]);
  const agent3 = new AgentHarness({
    registry,
    hooks: new HookBus(),
    approval: apv2,
    callModel: async () => ({ content: '', toolCalls: [{ id: 'c1', name: 'add', arguments: '{"a":1,"b":2}' }] }),
    workspace: TMP,
    approvalTimeoutMs: 5000,
  });
  const p3 = agent3.run({ prompt: 'x', modelCfg: mockCfg });
  await new Promise((r) => setTimeout(r, 120));
  const pending = apv2.listPending();
  ck('触发审批请求', pending.length === 1);
  if (pending.length) apv2.resolve(pending[0].id, false, '不批');
  else apv2.resolve('nonexistent', false, '不批');
  const st3 = await Promise.race([
    p3,
    new Promise((r) => setTimeout(() => r({ toolCalls: [{ status: 'timeout' }] }), 8000)),
  ]);
  ck('审批拒绝后工具不执行', st3.toolCalls[0].status === 'rejected', st3.toolCalls[0].status);

  // 事件流
  const events = [];
  const agent4 = new AgentHarness({
    registry,
    hooks: new HookBus(),
    approval: apv,
    callModel: async () => ({ content: 'ok', toolCalls: [] }),
    workspace: TMP,
  });
  await agent4.run({ prompt: 'x', modelCfg: mockCfg, onEvent: (e) => events.push(e.type) });
  ck('发出 run.start 事件', events.includes('run.start'));
  ck('发出 run.end 事件', events.includes('run.end'));
  ck('发出 step 事件', events.some((e) => e.startsWith('step.')));

  // 规划器
  const agent5 = new AgentHarness({
    registry,
    hooks: new HookBus(),
    approval: apv,
    callModel: async () => ({ content: '1. 分析需求\n2. 编写代码\n3. 测试验证', toolCalls: [] }),
    workspace: TMP,
  });
  const plan = await agent5.plan({ prompt: '做个东西', modelCfg: mockCfg });
  ck('规划出步骤', plan.steps.length === 3, `${plan.steps.length} 步`);
  ck('剥离了编号', !plan.steps[0].match(/^\d/), plan.steps[0]);

  // 子代理
  const agent6 = new AgentHarness({
    registry,
    hooks: new HookBus(),
    approval: apv,
    callModel: async () => ({ content: '子代理完成', toolCalls: [] }),
    workspace: TMP,
  });
  const sub = await agent6.spawnSubagent({ task: '做个小任务', modelCfg: mockCfg });
  ck('子代理完成', sub.status === 'done');
  ck('子代理有输出', sub.finalText.includes('子代理'));

  // 并行子代理
  const agent7 = new AgentHarness({
    registry,
    hooks: new HookBus(),
    approval: apv,
    callModel: async () => ({ content: 'done', toolCalls: [] }),
    workspace: TMP,
  });
  const par = await agent7.spawnParallel(['任务A', '任务B'], { modelCfg: mockCfg });
  ck('并行执行', par.length === 2);
  ck('并行都完成', par.every((x) => x.status === 'done'));

  // 检查点
  fs.writeFileSync(path.join(TMP, 'x.txt'), 'hello');
  const cp = await agent7.checkpoint('run1', '测试点');
  ck('创建检查点', !!cp.id);
  ck('快照含文件', cp.files.length > 0, `${cp.files.length} 个`);
  ck('列出检查点', agent7.listCheckpoints('run1').length === 1);

  console.log('\n════════════════════════════');
  console.log(`  通过 ${pass} / 失败 ${fail}`);
  console.log('════════════════════════════\n');

  clearTimeout(guard);
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {}
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n测试异常:', e);
  process.exit(1);
});
