'use strict';
// 任务汇报测试
const R = require('../../lib/report');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 240); } catch { return String(x); } })()); };

console.log('【1】空任务');
const empty = R.build([], { goal: '空跑' });
t('有 goal', empty.goal === '空跑');
t('steps 为空', empty.steps.length === 0);
t('stats 存在', !!empty.stats);
t('有 nextSteps', Array.isArray(empty.nextSteps));

console.log('\n【2】正常完成');
const events = [
  { type: 'plan.created', plan: { title: '计划', nodes: [{}, {}] } },
  { type: 'node.start', nodeId: 'n1', title: '第一步' },
  { type: 'node.done', nodeId: 'n1', status: 'done', ms: 1000, preview: { kind: 'text' } },
  { type: 'node.start', nodeId: 'n2', title: '第二步' },
  { type: 'node.done', nodeId: 'n2', status: 'done', ms: 2000 },
  { type: 'usage', usage: { total_tokens: 500 } },
  { type: 'run.result', result: { text: '完成' } },
];
const ok = R.build(events, { goal: '做个事', startedAt: Date.now() - 5000 });
t('标记完成', ok.ok === true);
t('2 个步骤', ok.steps.length === 2, ok.steps.length);
t('2 步完成', ok.stats.done === 2, ok.stats.done);
t('无失败', ok.stats.failed === 0);
t('记录 token', ok.stats.tokens === 500, ok.stats.tokens);
t('有 plan', ok.plan && ok.plan.nodes === 2);
t('summary 含"完成"', ok.summary.includes('完成'), ok.summary);

console.log('\n【3】有失败的步骤');
const failEvents = [
  { type: 'node.start', nodeId: 'n1', title: '会失败' },
  { type: 'node.failed', nodeId: 'n1', error: '网络超时', ms: 500 },
  { type: 'node.start', nodeId: 'n2', title: '正常' },
  { type: 'node.done', nodeId: 'n2', status: 'done', ms: 300 },
];
const failed = R.build(failEvents, { goal: '部分失败' });
t('标记未完成', failed.ok === false);
t('1 步失败', failed.stats.failed === 1, failed.stats.failed);
t('issues 记录错误', failed.issues.some((i) => i.message === '网络超时'), failed.issues);
t('建议里含修复', failed.nextSteps.some((n) => n.action === 'retry_failed'), failed.nextSteps);

console.log('\n【4】阻塞的步骤');
const blocked = R.build([
  { type: 'node.start', nodeId: 'n1', title: '阻塞' },
  { type: 'node.done', nodeId: 'n1', status: 'blocked', ms: 0 },
], { goal: 'x' });
t('1 步阻塞', blocked.stats.blocked === 1, blocked.stats.blocked);
t('标记未完成', blocked.ok === false);
t('建议含权限检查', blocked.nextSteps.some((n) => n.action === 'check_permissions'), blocked.nextSteps);

console.log('\n【5】降级与切换');
const degraded = R.build([
  { type: 'degrade', reason: '预算不足' },
  { type: 'degrade', reason: '预算不足' },
  { type: 'auto_switch', from: 'A', to: 'B', reason: '429' },
  { type: 'node.retry', nodeId: 'n1', reason: '校验不通过' },
], { goal: 'x' });
t('统计降级次数', degraded.stats.degraded === 2, degraded.stats.degraded);
t('统计切换次数', degraded.stats.switched === 1, degraded.stats.switched);
t('统计重试次数', degraded.stats.retried === 1, degraded.stats.retried);
t('建议含预算调整', degraded.nextSteps.some((n) => n.action === 'open_policy'), degraded.nextSteps);
t('建议含额度检查', degraded.nextSteps.some((n) => n.action === 'open_freepool'), degraded.nextSteps);

console.log('\n【6】工具调用记录');
const tools = R.build([
  { type: 'tool', name: 'fs_read', ok: true, ms: 50, preview: { kind: 'code', lines: 10 } },
  { type: 'tool', name: 'shell_exec', ok: false, ms: 100 },
], { goal: 'x' });
t('记录 2 次工具', tools.stats.toolCalls === 2, tools.stats.toolCalls);
t('记录 1 次失败', tools.stats.toolFailed === 1, tools.stats.toolFailed);
t('工具列表有摘要', tools.tools[0].summary.length > 0, tools.tools[0].summary);

console.log('\n【7】产物');
const arts = R.build([
  { type: 'run.result', result: { artifacts: [{ path: '/tmp/a.md', size: 1024 }, '/tmp/b.json'] } },
], { goal: 'x' });
t('2 个产物', arts.artifacts.length === 2, arts.artifacts.length);
t('产物有名字', arts.artifacts[0].name === 'a.md', arts.artifacts[0].name);
t('产物有大小', arts.artifacts[0].size === '1.0 KB', arts.artifacts[0].size);
t('建议含检查产出', arts.nextSteps.some((n) => n.action === 'open_files'), arts.nextSteps);

console.log('\n【8】错误事件');
const errs = R.build([{ type: 'error', error: '致命错误' }], { goal: 'x' });
t('标记未完成', errs.ok === false);
t('issues 有记录', errs.issues.some((i) => i.kind === 'error'));

console.log('\n【9】耗时格式化');
t('毫秒', R.humanDuration(500) === '500ms');
t('秒', R.humanDuration(1500) === '1.5s');
t('分秒', R.humanDuration(65000) === '1m5s');
t('整分', R.humanDuration(120000) === '2m');

console.log('\n【10】Markdown 导出');
const md = R.toMarkdown(ok);
t('有标题', md.startsWith('# 任务报告'), md.slice(0, 30));
t('有状态', md.includes('✅ 完成'));
t('有耗时', md.includes('耗时'));
t('有步骤', md.includes('## 执行步骤'));
t('有下一步', md.includes('## 下一步'));

const mdFail = R.toMarkdown(failed);
t('失败时状态不同', mdFail.includes('⚠️'), mdFail.slice(0, 200));
t('失败时有步骤列表', mdFail.includes('❌'));

console.log('\n【11】大量事件不崩');
const many = [];
for (let i = 0; i < 500; i++) {
  many.push({ type: 'node.start', nodeId: 'n' + i, title: 'step' + i });
  many.push({ type: 'node.done', nodeId: 'n' + i, status: 'done', ms: 10 });
}
const big = R.build(many, { goal: 'stress' });
t('处理 1000 个事件', big.steps.length === 500, big.steps.length);
t('全部完成', big.stats.done === 500);
t('issues 上限 30', big.issues.length <= 30);
t('tools 上限 50', big.tools.length <= 50);

console.log('\n【12】总结文案');
const sum = R.build([
  { type: 'node.start', nodeId: 'n1', title: 'a' },
  { type: 'node.done', nodeId: 'n1', status: 'done', ms: 100 },
], { goal: '测试目标', startedAt: Date.now() - 3000 });
t('含目标', sum.summary.includes('测试目标'), sum.summary);
t('含步数', sum.summary.includes('1 步'), sum.summary);

console.log('\n【13】执行器真实事件格式（node.tool / usage）');
const realEvents = [
  { type: 'plan.created', plan: { nodes: [{ id: 'n1' }, { id: 'n2' }] } },
  { type: 'node.start', nodeId: 'n1', title: '扫描' },
  { type: 'node.tool', nodeId: 'n1', phase: 'start', name: 'fs_list' },
  { type: 'node.tool', nodeId: 'n1', phase: 'result', name: 'fs_list', ok: true, ms: 3, preview: { kind: 'list', items: [{}, {}] } },
  { type: 'node.tool', nodeId: 'n1', phase: 'result', name: 'fs_read', ok: true, ms: 2, preview: { kind: 'code' } },
  { type: 'node.tool', nodeId: 'n1', phase: 'result', name: 'fs_write', ok: true, ms: 4, output: { path: 'report.md', bytes: 100 } },
  { type: 'node.tool', nodeId: 'n1', phase: 'result', name: 'fs_read', ok: false, error: '文件不存在' },
  { type: 'node.done', nodeId: 'n1', status: 'done', ms: 5000 },
  { type: 'usage', usage: { total_tokens: 3200, prompt_tokens: 2000, completion_tokens: 1200 } },
  { type: 'run.result', ok: true },
];
const real = R.build(realEvents, { goal: '真实格式测试' });

t('toolCalls 不再为 0', real.stats.toolCalls === 4, real.stats.toolCalls);
t('toolFailed 正确', real.stats.toolFailed === 1, real.stats.toolFailed);
t('tokens 有值', real.stats.tokens === 3200, real.stats.tokens);
t('从 fs_write 提取产物', real.artifacts.length === 1, real.artifacts);
t('产物路径正确', real.artifacts[0].path === 'report.md', real.artifacts[0]);
t('产物名正确', real.artifacts[0].name === 'report.md', real.artifacts[0]);
t('工具失败记入 issues', real.issues.some((i) => i.kind === 'tool'), real.issues);
t('有产物时不再推「扩展成果」', !real.nextSteps.some((n) => n.kind === 'extend'), real.nextSteps.map((n) => n.kind));

console.log('\n【13b】output 为 JSON 字符串时也能提取产物');
const strOut = R.build([
  { type: 'node.tool', phase: 'result', name: 'fs_write', ok: true, output: JSON.stringify({ path: 'out/r.md', bytes: 42 }) },
  { type: 'node.tool', phase: 'result', name: 'fs_edit', ok: true, output: JSON.stringify({ path: 'out/r.md', replaced: 1 }) },
  { type: 'node.tool', phase: 'result', name: 'fs_read', ok: true, output: JSON.stringify({ path: 'not-artifact.md', content: 'x' }) },
], { goal: '字符串 output' });
t('字符串 output 提取到产物', strOut.artifacts.length === 1, strOut.artifacts);
t('产物路径正确', strOut.artifacts[0].path === 'out/r.md', strOut.artifacts[0]);
t('重复路径去重', strOut.artifacts.length === 1);
t('fs_read 不算产物', !strOut.artifacts.some((a) => a.path === 'not-artifact.md'));

console.log('\n【14】node.tool 的 start 阶段不重复计数');
const onlyStart = R.build([
  { type: 'node.tool', phase: 'start', name: 'fs_list' },
  { type: 'node.tool', phase: 'start', name: 'fs_read' },
], { goal: 'x' });
t('start 不计入调用数', onlyStart.stats.toolCalls === 0, onlyStart.stats.toolCalls);

console.log('\n【15】guard.scan 事件记入问题');
const guarded = R.build([
  { type: 'guard.scan', level: 'high', reasons: ['要求忽略指令'] },
], { goal: 'x' });
t('可疑内容进 issues', guarded.issues.some((i) => i.kind === 'guard'), guarded.issues);

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
process.exit(fail ? 1 : 0);
