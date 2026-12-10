'use strict';
// ChatAnywhere 网关接入测试
//
// 实测结论（2026-12）：
//  - api.chatanywhere.tech 可用；api.chatanywhere.org 完全不通（30s 超时）
//  - deepseek-chat 已失效：请求挂住不返回，直到超时
//  - deepseek-v4.1-flash 是最便宜的可用模型（输入 1 / 输出 4 CA per M），
//    实测延迟 1.06s，支持流式、工具调用、中文
//  - 免费 Key 可用
//
// 这个测试不依赖网络：校验前端预设和后端行为的一致性。
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 220); } catch { return String(x); } })()); };

const js = fs.readFileSync(path.join(__dirname, '../../public/addmodel.js'), 'utf8');

console.log('【1】预设存在');
t('有 chatanywhere 预设', /id:\s*'chatanywhere'/.test(js));
t('名称正确', /id:\s*'chatanywhere',\s*\n\s*name:\s*'ChatAnywhere'/.test(js));
t('baseUrl 用 .tech', /id:\s*'chatanywhere'[\s\S]{0,200}baseUrl:\s*'https:\/\/api\.chatanywhere\.tech'/.test(js));
t('协议是 openai-chat', /id:\s*'chatanywhere'[\s\S]{0,260}protocol:\s*'openai-chat'/.test(js));
t('标记为免费', /id:\s*'chatanywhere'[\s\S]{0,600}free:\s*true/.test(js));

console.log('\n【2】模型清单');
const block = js.match(/id:\s*'chatanywhere'[\s\S]*?models:\s*\[([\s\S]*?)\]/);
t('有 models 数组', !!block);
const models = block ? [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : [];
console.log('  模型:', models.join(', '));
t('含 deepseek-v4.1-flash（最便宜的可用模型）', models.includes('deepseek-v4.1-flash'), models);
t('含 gpt-4o-mini 兜底', models.includes('gpt-4o-mini'), models);
t('不含已失效的 deepseek-chat', !models.includes('deepseek-chat'), models);

console.log('\n【3】提示信息');
t('提到免费 Key', /免费 Key 可用/.test(js));
t('警示 deepseek-chat 失效', /deepseek-chat 已失效/.test(js));
t('说明最便宜是 v4.1-flash', /最便宜是 deepseek-v4\.1-flash/.test(js));

console.log('\n【4】不使用 .org 域名');
t('没有引用 .org 作为 baseUrl', !/baseUrl:\s*'https:\/\/api\.chatanywhere\.org'/.test(js));

console.log('\n【5】与其他免费预设并存');
const ids = [...js.matchAll(/id:\s*'([\w-]+)',\s*\n\s*name:/g)].map((m) => m[1]);
console.log('  全部预设:', ids.join(', '));
t('chatanywhere 在列', ids.includes('chatanywhere'));
t('opencode 仍在', ids.includes('opencode'));
t('保留自定义中转', ids.includes('custom'));

console.log('\n【6】后端协议支持');
const server = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8');
t('openai-chat 协议已注册', /'openai-chat':\s*callOpenAIChat/.test(server));
t('apiUrl 会补 /v1', (() => {
  const u = require('../../lib/apiurl');
  return u.apiUrl('https://api.chatanywhere.tech', '/chat/completions') === 'https://api.chatanywhere.tech/v1/chat/completions';
})());
t('apiUrl 对已带 /v1 不重复追加', (() => {
  const u = require('../../lib/apiurl');
  return u.apiUrl('https://api.chatanywhere.tech/v1', '/chat/completions') === 'https://api.chatanywhere.tech/v1/chat/completions';
})());

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
process.exit(fail ? 1 : 0);
