'use strict';
/**
 * Gemini 协议适配测试（离线，不依赖网络）
 */
const gem = require('../../lib/gemini');

let pass = 0;
let fail = 0;
const ck = (n, c, x = '') => {
  c ? (pass++, console.log(`  ✓ ${n}${x ? '  ' + x : ''}`)) : (fail++, console.log(`  ✗ ${n}${x ? '  ' + x : ''}`));
};

console.log('\n【1】消息转换');
const h1 = [
  { role: 'system', content: '你是助手' },
  { role: 'user', content: '你好' },
  { role: 'assistant', content: '你好！' },
  { role: 'user', content: '再说一次' },
];
const r1 = gem.toGeminiContents(h1);
ck('system 抽到 systemInstruction', !!r1.systemInstruction);
ck('contents 不含 system', !r1.contents.some((c) => c.role === 'system'));
ck('user 角色正确', r1.contents[0].role === 'user');
ck('assistant 转成 model', r1.contents[1].role === 'model');
ck('消息数量', r1.contents.length === 3, `${r1.contents.length}`);

console.log('\n【2】工具结果合并');
const h2 = [
  { role: 'user', content: '查文件' },
  { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'fs_list', arguments: '{"path":"."}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: 'a.txt' },
];
const r2 = gem.toGeminiContents(h2);
const modelMsg = r2.contents.find((c) => c.role === 'model');
ck('assistant 带 functionCall', !!modelMsg?.parts?.some((p) => p.functionCall));
ck('functionCall 名称', modelMsg.parts.find((p) => p.functionCall)?.functionCall.name === 'fs_list');
ck('functionCall 参数转对象', typeof modelMsg.parts.find((p) => p.functionCall)?.functionCall.args === 'object');
const toolMsg = r2.contents[r2.contents.length - 1];
ck('tool 结果转 user 文本', toolMsg.role === 'user');
ck('tool 内容保留', toolMsg.parts[0].text.includes('a.txt'));

console.log('\n【3】图片处理');
const h3 = [
  {
    role: 'user',
    content: '看图',
    images: ['data:image/png;base64,iVBORw0KGgo='],
  },
];
const r3 = gem.toGeminiContents(h3);
const imgPart = r3.contents[0].parts.find((p) => p.inlineData);
ck('base64 图片转 inlineData', !!imgPart);
ck('mimeType 正确', imgPart?.inlineData.mimeType === 'image/png');
ck('data 已剥离前缀', imgPart?.inlineData.data === 'iVBORw0KGgo=');

console.log('\n【4】tools 转换');
const tools = [
  {
    type: 'function',
    function: {
      name: 'fs_read',
      description: '读文件',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
];
const gt = gem.toGeminiTools(tools);
ck('生成 functionDeclarations', !!gt?.[0]?.functionDeclarations);
ck('声明数量', gt[0].functionDeclarations.length === 1);
ck('名称正确', gt[0].functionDeclarations[0].name === 'fs_read');
ck('required 保留', gt[0].functionDeclarations[0].parameters.required?.includes('path'));

console.log('\n【5】schema 清洗');
const dirty = { type: 'object', properties: {}, required: [] };
const clean = gem.sanitizeSchema(dirty);
ck('空 required 被移除', clean.required === undefined);
const nested = gem.sanitizeSchema({
  type: 'object',
  properties: { a: { type: 'string', description: 'x' } },
  required: ['a'],
});
ck('嵌套属性保留', !!nested.properties.a);
ck('描述保留', nested.properties.a.description === 'x');

console.log('\n【6】响应解析');
const resp = {
  candidates: [{ content: { parts: [{ text: '正常' }], role: 'model' }, index: 0 }],
  usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 1, totalTokenCount: 74, thoughtsTokenCount: 66 },
};
const p1 = gem.extractResponse(resp);
ck('提取文本', p1.text === '正常');
ck('usage 转 OpenAI 格式', p1.usage.prompt_tokens === 7);
ck('思考 token 映射', p1.usage.completion_tokens_details.reasoning_tokens === 66);

const resp2 = { candidates: [{ content: { parts: [{ text: '', thoughtSignature: 'abc' }] }, index: 0 }] };
const p2 = gem.extractResponse(resp2);
ck('忽略纯 thoughtSignature 分片', p2.text === '');

const resp3 = {
  candidates: [{ content: { parts: [{ text: '思考', thought: true }, { text: '答案' }] }, index: 0 }],
};
const p3 = gem.extractResponse(resp3);
ck('thought 分流到 reasoning', p3.reasoning === '思考');
ck('正文不受影响', p3.text === '答案');

console.log('\n【7】函数调用解析');
const resp4 = {
  candidates: [
    {
      content: {
        parts: [{ functionCall: { name: 'fs_list', args: { path: '.' } } }],
        role: 'model',
      },
      finishReason: 'STOP',
    },
  ],
};
const p4 = gem.extractResponse(resp4);
ck('解析 functionCall', p4.toolCalls.length === 1);
ck('工具名正确', p4.toolCalls[0].function.name === 'fs_list');
ck('参数序列化为 JSON', p4.toolCalls[0].function.arguments === '{"path":"."}');
ck('分配了 id', !!p4.toolCalls[0].id);

console.log('\n【8】URL 构造');
const cfg = { baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-3-flash-preview', apiKey: 'AQ.test' };
const u1 = gem.buildUrl(cfg, true);
ck('流式 URL 含 streamGenerateContent', u1.includes('streamGenerateContent'));
ck('流式 URL 含 alt=sse', u1.includes('alt=sse'));
// key 改走请求头，URL 里不能再带（否则会进代理/访问日志）
ck('URL 不含 key（避免泄漏到日志）', !u1.includes('key=') && !u1.includes('AQ.test'));
const u2 = gem.buildUrl(cfg, false);
ck('非流式 URL', u2.includes('generateContent') && !u2.includes('stream'));
ck('非流式 URL 也不含 key', !u2.includes('AQ.test'));

console.log('\n【9】请求体构造');
const body = gem.buildBody(
  { ...cfg, maxTokens: 4096, temperature: 0.7, topP: 0.9 },
  [{ role: 'user', content: 'hi' }],
  { tools }
);
ck('含 contents', Array.isArray(body.contents));
ck('maxOutputTokens 正确', body.generationConfig.maxOutputTokens === 4096);
ck('temperature 传递', body.generationConfig.temperature === 0.7);
ck('tools 已注入', !!body.tools);

console.log('\n【10】contents 必须以 user 开头');
const r5 = gem.toGeminiContents([
  { role: 'assistant', content: '我是助手' },
  { role: 'user', content: '你好' },
]);
ck('开头的 model 被移除', r5.contents[0].role === 'user');

console.log('\n════════════════════════════');
console.log(`  通过 ${pass} / 失败 ${fail}`);
console.log('════════════════════════════\n');
process.exit(fail ? 1 : 0);
