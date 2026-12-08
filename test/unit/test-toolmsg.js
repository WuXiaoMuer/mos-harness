'use strict';
/**
 * 工具调用协议清洗测试
 * 复现并验证 "tool messages must include a non-empty string tool_call_id"
 */
const path = require('path');
const os = require('os');
const fs = require('fs');

let pass = 0;
let fail = 0;
const ck = (n, c, x = '') => {
  c ? (pass++, console.log(`  ✓ ${n}${x ? '  ' + x : ''}`)) : (fail++, console.log(`  ✗ ${n}${x ? '  ' + x : ''}`));
};

// 从 server.js 里提取 sanitizeToolMessages（避免加载整个 server）
const src = fs.readFileSync(path.join(__dirname, '..', '..', 'server.js'), 'utf8');
const start = src.indexOf('function sanitizeToolMessages');
const end = src.indexOf('function buildOpenAIMessages');
if (start < 0 || end < 0) {
  console.error('无法定位 sanitizeToolMessages');
  process.exit(1);
}
const fnSrc = src.slice(start, end);
const sanitizeToolMessages = new Function(fnSrc + '; return sanitizeToolMessages;')();

const buildSrc = src.slice(end, src.indexOf('async function callOpenAIChat'));
const buildOpenAIMessages = new Function(
  fnSrc + buildSrc + '; return buildOpenAIMessages;'
)();

console.log('\n【1】孤立 tool 消息（无 tool_call_id）');
let out = sanitizeToolMessages([
  { role: 'user', content: 'hi' },
  { role: 'tool', content: '结果' }, // 无 id
  { role: 'assistant', content: 'ok' },
]);
ck('丢弃无 id 的 tool 消息', out.length === 2, `${out.length} 条`);
ck('保留 user 和 assistant', out[0].role === 'user' && out[1].role === 'assistant');

console.log('\n【2】tool 消息 id 为空串');
out = sanitizeToolMessages([
  { role: 'user', content: 'hi' },
  { role: 'tool', tool_call_id: '', content: 'x' },
  { role: 'tool', tool_call_id: '   ', content: 'x' },
]);
ck('丢弃空串 id', out.length === 1, `${out.length} 条`);

console.log('\n【3】tool 消息找不到对应 assistant');
out = sanitizeToolMessages([
  { role: 'user', content: 'hi' },
  { role: 'tool', tool_call_id: 'call_orphan', content: 'x' },
]);
ck('丢弃孤立响应', out.length === 1, `${out.length} 条`);

console.log('\n【4】正常配对');
out = sanitizeToolMessages([
  { role: 'user', content: 'hi' },
  {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'fs_list', arguments: '{}' } }],
  },
  { role: 'tool', tool_call_id: 'c1', content: '文件列表' },
]);
ck('保留完整配对', out.length === 3, `${out.length} 条`);
ck('tool 消息有 id', out[2].tool_call_id === 'c1');

console.log('\n【5】assistant.tool_calls 里 id 缺失');
out = sanitizeToolMessages([
  { role: 'user', content: 'hi' },
  {
    role: 'assistant',
    content: '思考中',
    tool_calls: [
      { type: 'function', function: { name: 'fs_list', arguments: '{}' } }, // 无 id
      { id: 'c2', type: 'function', function: { name: 'fs_read', arguments: '{}' } },
    ],
  },
  { role: 'tool', tool_call_id: 'c2', content: 'ok' },
]);
ck('丢弃无 id 的调用', out[1].tool_calls.length === 1, `${out[1].tool_calls?.length} 个`);
ck('保留有 id 的调用', out[1].tool_calls[0].id === 'c2');

console.log('\n【6】所有调用都无 id');
out = sanitizeToolMessages([
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: '正文', tool_calls: [{ type: 'function', function: { name: 'x' } }] },
]);
ck('降级为普通文本', out[1].tool_calls === undefined && out[1].content === '正文');

console.log('\n【7】调用无响应（补齐占位）');
out = sanitizeToolMessages([
  { role: 'user', content: 'hi' },
  {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'c9', type: 'function', function: { name: 'fs_list', arguments: '{}' } }],
  },
  { role: 'user', content: '继续' },
]);
const placeholder = out.find((m) => m.role === 'tool' && m.tool_call_id === 'c9');
ck('自动补齐占位响应', !!placeholder, placeholder?.content);
ck('占位在 assistant 之后', out.findIndex((m) => m.role === 'tool') === 2);

console.log('\n【8】buildOpenAIMessages 端到端');
out = buildOpenAIMessages('系统提示', [
  { role: 'user', content: '看看文件' },
  { role: 'assistant', content: '我查一下' },
  { role: 'tool', content: '无主响应' }, // 脏数据
  { role: 'user', content: '继续' },
]);
ck('system 在最前', out[0].role === 'system');
ck('脏 tool 被剔除', !out.some((m) => m.role === 'tool'), `${out.length} 条`);
ck('正常消息保留', out.length === 4, `${out.length} 条`);

console.log('\n【9】真实场景：模拟流式分片累积后的残缺调用');
// 模拟上游分片：首片有 id，次片只有 index
const acc = new Map();
const pieces = [
  { index: 0, id: 'call_abc', type: 'function', function: { name: 'fs_list', arguments: '' } },
  { index: 0, function: { arguments: '{"path":' } },
  { index: 0, function: { arguments: '"."}' } },
];
for (const p of pieces) {
  const idx = p.index ?? 0;
  let cur = acc.get(idx);
  if (!cur) {
    cur = { id: '', type: 'function', function: { name: '', arguments: '' } };
    acc.set(idx, cur);
  }
  if (p.id) cur.id = p.id;
  if (p.function?.name) cur.function.name += p.function.name;
  if (p.function?.arguments) cur.function.arguments += p.function.arguments;
}
const merged = [...acc.values()];
ck('分片合并后有 id', merged[0].id === 'call_abc');
ck('参数完整拼接', merged[0].function.arguments === '{"path":"."}', merged[0].function.arguments);
ck('工具名完整', merged[0].function.name === 'fs_list');

console.log('\n【10】多工具并行分片');
const acc2 = new Map();
const multi = [
  { index: 0, id: 'c_a', function: { name: 'fs_list', arguments: '{}' } },
  { index: 1, id: 'c_b', function: { name: 'fs_read', arguments: '{"path"' } },
  { index: 1, function: { arguments: ':"a.txt"}' } },
];
for (const p of multi) {
  const idx = p.index;
  let cur = acc2.get(idx);
  if (!cur) {
    cur = { id: '', type: 'function', function: { name: '', arguments: '' } };
    acc2.set(idx, cur);
  }
  if (p.id) cur.id = p.id;
  if (p.function?.name) cur.function.name += p.function.name;
  if (p.function?.arguments) cur.function.arguments += p.function.arguments;
}
const m2 = [...acc2.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
ck('两个调用分开累积', m2.length === 2);
ck('第一个 id 正确', m2[0].id === 'c_a');
ck('第二个参数完整', m2[1].function.arguments === '{"path":"a.txt"}', m2[1].function.arguments);

console.log('\n════════════════════════════');
console.log(`  通过 ${pass} / 失败 ${fail}`);
console.log('════════════════════════════\n');
process.exit(fail ? 1 : 0);
