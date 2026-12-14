'use strict';
/**
 * MOS 魔思 执行器测试
 * 不依赖真实模型：用 mock callModel 验证规划、并行、全自动工具、校验、持久化、恢复。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ToolRegistry } = require('../../lib/registry');
const { HookBus } = require('../../lib/hooks');
const { ApprovalEngine } = require('../../lib/approval');
const { AgentExecutor, normalizePlan, summarizeToolOutput } = require('../../lib/executor');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-executor-test-'));
let pass = 0;
let fail = 0;
const ck = (name, cond, extra = '') => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${extra ? '  ' + extra : ''}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${extra ? '  ' + extra : ''}`);
  }
};

function makeRegistry() {
  const reg = new ToolRegistry();
  let echoRuns = 0;
  let dangerRuns = 0;
  reg.register({
    name: 'echo',
    group: 'test',
    desc: '回显',
    args: { text: 'string 文本' },
    danger: 'safe',
    async run(args) {
      echoRuns++;
      return { echo: args.text };
    },
  });
  reg.register({
    name: 'danger',
    group: 'test',
    desc: '高风险测试工具',
    args: {},
    danger: 'exec',
    async run() {
      dangerRuns++;
      return { ok: true };
    },
  });
  return { reg, counts: () => ({ echoRuns, dangerRuns }) };
}

function makeModel(counts, delay = 60) {
  const calls = [];
  const callModel = async (cfg, messages, opts = {}) => {
    const sys = messages[0]?.content || '';
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
    calls.push({ sys: sys.slice(0, 20), user: lastUser.slice(0, 50) });

    if (sys.includes('任务规划器')) {
      return {
        content: JSON.stringify({
          nodes: [
            { id: 'n1', title: '调用工具', goal: '调用 danger 工具并报告', deps: [], tools: ['danger'] },
            { id: 'n2', title: '独立分析', goal: '独立产出一段分析', deps: [], tools: [] },
          ],
          final: '汇总',
        }),
        toolCalls: [],
      };
    }
    if (sys.includes('校验器')) return { content: '{"pass":true,"reason":"完成"}', toolCalls: [] };
    if (sys.includes('汇总器')) return { content: '最终：两个节点都完成', toolCalls: [] };

    if (sys.includes('任务执行节点')) {
      const id = /当前节点：(n\d)/.exec(lastUser)?.[1] || 'n?';
      await new Promise((r) => setTimeout(r, delay));
      const hasTool = messages.some((m) => m.role === 'tool');
      if (id === 'n1' && !hasTool) {
        return { content: '', toolCalls: [{ id: 'c1', name: 'danger', arguments: '{}' }] };
      }
      const content = `${id} 完成`;
      opts.onToken?.(content, 'content');
      return { content, toolCalls: [] };
    }
    return { content: 'ok', toolCalls: [] };
  };
  return { callModel, calls };
}

(async () => {
  console.log('\n【1】规划规范化');
  const cyc = normalizePlan(
    {
      nodes: [
        { id: 'a', title: 'A', goal: 'A', deps: ['b'] },
        { id: 'b', title: 'B', goal: 'B', deps: ['a'] },
      ],
    },
    '目标'
  );
  ck('循环依赖退回单节点', cyc.nodes.length === 1 && cyc.source === 'fallback');
  const bad = normalizePlan({ nodes: [{ id: 'x', goal: '' }] }, '目标');
  ck('空目标节点被丢弃', bad.nodes.length === 1 && bad.source === 'fallback');

  console.log('\n【2】DAG 并行 + 全自动工具 + 校验');
  const { reg, counts } = makeRegistry();
  const hooks = new HookBus();
  const approval = new ApprovalEngine(path.join(TMP, 'rules.json'));
  const model = makeModel(counts);
  const events = [];
  const ex = new AgentExecutor({
    registry: reg,
    hooks,
    approval,
    callModel: model.callModel,
    workspace: TMP,
    dataDir: path.join(TMP, 'data'),
    concurrency: 2,
    verifyByDefault: true,
    autoApprove: true,
  });

  const t0 = Date.now();
  const st = await ex.run({
    prompt: '测试执行器',
    modelCfg: { model: 'mock' },
    tools: reg.schemas({}),
    verify: true,
    onEvent: (e) => events.push(e),
  });
  const ms = Date.now() - t0;

  ck('执行完成', st.status === 'done', st.status);
  ck('生成两个节点', st.nodes.length === 2, `${st.nodes.length}`);
  ck('节点全部完成', st.nodes.every((n) => n.status === 'done'), st.nodes.map((n) => `${n.id}:${n.status}:${n.error || ''}`).join(' | '));
  ck('全自动执行 exec 工具', counts().dangerRuns === 1, `${counts().dangerRuns} 次`);
  ck(
    '发出全自动审批事件',
    events.some((e) => e.type === 'node.approval' && e.mode === 'auto'),
    events.map((e) => e.type).filter((t) => t.includes('approval')).join(',')
  );
  ck('发出 node.token', events.some((e) => e.type === 'node.token'));
  ck('两节点并行（<200ms）', ms < 200, `${ms}ms`);
  ck('最终汇总', st.finalText.includes('两个节点'), st.finalText);

  console.log('\n【3】持久化与恢复');
  const runs = await ex.listRuns();
  ck('运行已落盘', runs.length === 1, `${runs.length}`);
  ck('落盘状态正确', runs[0].status === 'done' && runs[0].done === 2);
  const resumed = await ex.resume(st.id, {
    modelCfg: { model: 'mock' },
    tools: reg.schemas({}),
    verify: true,
  });
  ck('恢复后完成', resumed.status === 'done', resumed.status);
  ck('恢复后有最终文本', !!resumed.finalText, resumed.finalText.slice(0, 20));

  console.log('\n【4】预算保护');
  const ex2 = new AgentExecutor({
    registry: reg,
    hooks,
    approval,
    callModel: model.callModel,
    workspace: TMP,
    dataDir: path.join(TMP, 'data2'),
    maxModelCalls: 1,
    verifyByDefault: false,
  });
  const st2 = await ex2.run({ prompt: '预算测试', modelCfg: { model: 'mock' }, tools: [], verify: false });
  ck('预算用完不崩溃', st2.status === 'error' || st2.status === 'done', st2.status);
  ck('记录错误信息', !!st2.error, st2.error || '');

  // ── 运行记录清理：runs/ 不能无限增长 ──
  console.log('\n【5】运行记录清理');
  const ex3 = new AgentExecutor({
    dataDir: TMP,
    callModel: async () => ({ text: '{"nodes":[]}', usage: {} }),
    maxModelCalls: 2,
    verifyByDefault: false,
  });
  const runsDir = path.join(TMP, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  // 造 12 个假的历史记录
  for (let i = 0; i < 12; i++) {
    const f = path.join(runsDir, `fake_${i}.json`);
    fs.writeFileSync(f, JSON.stringify({ id: 'fake_' + i }), 'utf8');
    // 让 mtime 拉开，保证排序稳定
    const t = Date.now() - (12 - i) * 1000;
    fs.utimesSync(f, new Date(t), new Date(t));
  }
  ck('清理前有记录', fs.readdirSync(runsDir).filter((f) => f.endsWith('.json')).length >= 12);
  const pr = await ex3._pruneRuns(5, 14);
  const left = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
  ck('按上限裁剪', left.length === 5, `剩 ${left.length}`);
  ck('返回删除数', typeof pr.removed === 'number' && pr.removed > 0, JSON.stringify(pr));
  ck('保留的是最新的', left.includes('fake_11.json'), left.join(','));
  ck('删掉的是最旧的', !left.includes('fake_0.json'));

  // 按天数清理
  const old = path.join(runsDir, 'ancient.json');
  fs.writeFileSync(old, '{}', 'utf8');
  const past = new Date(Date.now() - 30 * 86400 * 1000);
  fs.utimesSync(old, past, past);
  await ex3._pruneRuns(100, 14);
  ck('超龄记录被删', !fs.existsSync(old));

  ck('清理不抛错', await ex3._pruneRuns(5, 14).then(() => true).catch(() => false));

  // ── 节点工具过滤 ──
  console.log('\n【6】节点工具过滤');
  const allTools = [
    { function: { name: 'fs_list' } },
    { function: { name: 'fs_read' } },
    { function: { name: 'fs_write' } },
    { function: { name: 'shell_exec' } },
    { function: { name: 'net_fetch' } },
  ];
  const f1 = ex3._toolsForNode({ tools: ['fs_read'] }, allTools);
  ck('精确匹配', f1.length === 1 && f1[0].function.name === 'fs_read', f1.map((t) => t.function.name));

  const f2 = ex3._toolsForNode({ tools: ['fs_*'] }, allTools);
  ck('通配匹配', f2.length === 3, f2.map((t) => t.function.name));

  const f3 = ex3._toolsForNode({ tools: ['fs'] }, allTools);
  ck('组名前缀简写', f3.length === 3, f3.map((t) => t.function.name));

  const f4 = ex3._toolsForNode({ tools: [] }, allTools);
  ck('空列表给全部', f4.length === 5, f4.length);

  // 关键回归：规划器编了不存在的工具名，不能把工具全砍光
  // 注意 shell 会按前缀匹配到 shell_exec，所以用真正不存在的名字
  const f5 = ex3._toolsForNode({ tools: ['grep', 'list_dir', 'ripgrep'] }, allTools);
  ck('不存在的工具名 → 回退全部', f5.length === 5, f5.length);
  const f5b = ex3._toolsForNode({ tools: ['shell'] }, allTools);
  ck('shell 前缀匹配 shell_exec', f5b.length === 1 && f5b[0].function.name === 'shell_exec', f5b.map((t) => t.function.name));
  const f6 = ex3._toolsForNode({ tools: ['fs_read', 'nonexistent'] }, allTools);
  ck('混合时保留有效匹配', f6.length === 1 && f6[0].function.name === 'fs_read', f6.map((t) => t.function.name));

  // ── 工具输出摘要（供校验器核实结论）──
  console.log('\n【7】工具输出摘要');
  ck('null 返回空', summarizeToolOutput(null) === '');
  ck('undefined 返回空', summarizeToolOutput(undefined) === '');
  ck('字符串直返', summarizeToolOutput('hello') === 'hello');
  ck('对象序列化', summarizeToolOutput({ a: 1 }) === '{"a":1}');
  ck('单行化', !summarizeToolOutput('a\nb\n  c').includes('\n'), summarizeToolOutput('a\nb\n  c'));
  const big = 'x'.repeat(5000);
  const s = summarizeToolOutput(big, 100);
  ck('超长截断', s.length < 200 && s.includes('…'), s.length);
  ck('截断标注原长', s.includes('5000'), s.slice(-30));
  ck('循环引用不崩', typeof summarizeToolOutput((() => { const a = {}; a.self = a; return a; })()) === 'string');

  console.log(`\n${'═'.repeat(30)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(30)}`);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
