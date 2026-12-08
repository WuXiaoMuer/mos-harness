'use strict';
// 单元测试：lib 下各模块
const path = require('path');
const os = require('os');
const fs = require('fs');

// 用临时数据目录，避免污染真实数据
process.env.MOSS_CHAT_DATA = path.join(os.tmpdir(), 'moss-test-' + Date.now());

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

(async () => {
  console.log('\n【context】token 估算与裁切');
  const ctx = require('../../lib/context');
  ck('英文估算合理', ctx.estTokens('hello world this is a test') > 3);
  ck('中文估算合理', ctx.estTokens('这是一段中文测试内容') >= 8, `=${ctx.estTokens('这是一段中文测试内容')}`);
  ck('空值返回 0', ctx.estTokens('') === 0 && ctx.estTokens(null) === 0);

  const big = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: '这是一段比较长的测试内容，用来撑大上下文体积。'.repeat(20),
  }));
  const before = ctx.estHistory(big);
  const fit = ctx.fitContext(big, 2000);
  const after = ctx.estHistory(fit.messages);
  ck('超预算时裁切', fit.messages.length < big.length, `${big.length}→${fit.messages.length}`);
  ck('裁切后落在预算内', after <= 2200, `${before}→${after}`);
  ck('保留最近消息', fit.messages[fit.messages.length - 1].content === big[big.length - 1].content);
  ck('未超预算时不裁切', ctx.fitContext(big.slice(0, 2), 99999).messages.length === 2);

  console.log('\n【memory】长期记忆');
  const mem = require('../../lib/memory');
  const m1 = await mem.addMemory({ text: '用户偏好用中文回复', tags: ['偏好'] });
  const m2 = await mem.addMemory({ text: '项目代号是 Falcon', tags: ['项目'] });
  ck('添加记忆', !!m1.id && !!m2.id);
  const dup = await mem.addMemory({ text: '用户偏好用中文回复' });
  ck('重复记忆合并权重', dup.id === m1.id);
  const rec = await mem.recallMemories('中文', 5);
  ck('检索命中', rec.length > 0 && rec[0].text.includes('中文'));
  const rec2 = await mem.recallMemories('Falcon', 5);
  ck('英文检索命中', rec2.length > 0 && rec2[0].text.includes('Falcon'));
  await mem.deleteMemory(m1.id);
  const all = await mem.loadMemories();
  ck('删除记忆', !all.items.some((x) => x.id === m1.id));

  console.log('\n【memory】知识库');
  const longText = Array.from({ length: 30 }, (_, i) => `第 ${i} 段：这是一段关于机器学习模型部署的技术说明文档内容。`).join('\n\n');
  const doc = await mem.addDocument({ name: '技术说明.md', text: longText });
  ck('文档入库并切块', doc.chunks > 1, `${doc.chunks} 块 / ${doc.chars} 字`);
  const hits = await mem.searchKB('机器学习 部署', 3);
  ck('知识库检索命中', hits.length > 0, hits[0] ? `score=${hits[0].score}` : '');
  const docs = await mem.listDocuments();
  ck('文档列表', docs.length === 1);
  await mem.deleteDocument(doc.id);
  ck('删除文档', (await mem.listDocuments()).length === 0);

  console.log('\n【stats】统计与参数');
  const stats = require('../../lib/stats');
  ck('usage 归一化', JSON.stringify(stats.normalizeUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 })) === JSON.stringify({ input: 10, output: 5, reasoning: 0, cached: 0, total: 15 }));
  const u2 = stats.normalizeUsage({ prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 60 }, completion_tokens_details: { reasoning_tokens: 30 } });
  ck('缓存与推理 token', u2.cached === 60 && u2.reasoning === 30);

  await stats.record({ model: 'test-model', ok: true, usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, prompt_tokens_details: { cached_tokens: 40 } }, firstByteMs: 1200, totalMs: 3000 });
  await stats.record({ model: 'test-model', ok: false, totalMs: 5000 });
  const sum = await stats.summary();
  ck('请求计数', sum.total.requests === 2 && sum.total.ok === 1 && sum.total.fail === 1);
  ck('token 累计', sum.tokens.input === 100 && sum.tokens.output === 50);
  ck('缓存命中率', sum.cache.hitRate === 40, `${sum.cache.hitRate}%`);
  ck('TTFT 统计', sum.speed.ttftAvg === 1200);
  ck('输出速度', sum.speed.tokPerSec > 0, `${sum.speed.tokPerSec} tok/s`);

  const p = stats.buildParams({ temperature: 0.7, topP: 0.9, topK: 40, maxTokens: 4096, presencePenalty: 0.5, reasoningEffort: 'high' });
  ck('参数构建', p.temperature === 0.7 && p.top_p === 0.9 && p.top_k === 40 && p.max_tokens === 4096);
  ck('思考强度映射', p.reasoning_effort === 'high' && p.thinking.type === 'enabled', JSON.stringify(p.thinking));
  const pClamp = stats.buildParams({ temperature: 99, topP: 5 });
  ck('参数钳制', pClamp.temperature === 2 && pClamp.top_p === 1);

  console.log('\n【docs】文档解析');
  const docParser = require('../../lib/docs');
  const md = docParser.parseDocument(Buffer.from('# 标题\n\n正文内容'), 'a.md');
  ck('markdown 解析', md.text.includes('标题') && md.type === 'text');
  const html = docParser.parseDocument(Buffer.from('<h1>Hi</h1><script>bad()</script><p>Body</p>'), 'a.html');
  ck('html 剥标签', html.text.includes('Hi') && html.text.includes('Body') && !html.text.includes('bad'));
  try {
    docParser.parseDocument(Buffer.from([0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3]), 'x.bin');
    ck('二进制拒绝', false);
  } catch (e) {
    ck('二进制拒绝', true, e.message.slice(0, 30));
  }

  console.log('\n【tools】权限与工具');
  const tools = require('../../lib/tools');
  const perms = await tools.loadPerms();
  ck('默认关闭总开关', perms.enabled === false);

  try {
    await tools.callTool('fs_list', { path: '.' });
    ck('未授权时拒绝', false);
  } catch (e) {
    ck('未授权时拒绝', e.message.includes('总开关'));
  }

  await tools.savePerms({ enabled: true, fs: { list: true, read: true, write: true, root: path.join(os.tmpdir(), 'moss-ws-' + Date.now()) } });
  const p2 = await tools.loadPerms();
  ck('权限可写入', p2.enabled === true && p2.fs.list === true);

  const w = await tools.callTool('fs_write', { path: 'test/a.txt', content: 'hello 内容' });
  ck('写文件', w.ok, w.result ? `${w.result.bytes}b` : w.error);
  const r = await tools.callTool('fs_read', { path: 'test/a.txt' });
  ck('读文件', r.ok && r.result.content.includes('hello'));
  const l = await tools.callTool('fs_list', { path: '.' });
  ck('列目录', l.ok && l.result.some((x) => x.name === 'test'));

  const esc = await tools.callTool('fs_read', { path: '../../../etc/passwd' });
  ck('路径穿越被拦', esc.ok === false, esc.error ? esc.error.slice(0, 40) : '');

  // 未激活时的调用会抛异常，包装一下便于断言
  const tryTool = async (name, args) => {
    try {
      return await tools.callTool(name, args);
    } catch (e) {
      return { ok: false, error: e.message };
    }
  };

  const sh = await tryTool('shell_exec', { command: 'echo hi' });
  ck('shell 未授权被拒', sh.ok === false, sh.error ? sh.error.slice(0, 30) : '');

  await tools.savePerms({ shell: { enabled: true } });
  const sh2 = await tryTool('shell_exec', { command: 'echo hello-shell' });
  ck('shell 执行', sh2.ok && sh2.result.stdout.includes('hello-shell'), sh2.error || '');

  const sh3 = await tryTool('shell_exec', { command: 'rm -rf /' });
  ck('危险命令拦截', sh3.ok === false, sh3.error ? sh3.error.slice(0, 40) : '');

  // 用一个真正会卡住的命令测试超时（跨平台）
  const sleepCmd = process.platform === 'win32' ? 'ping -n 10 127.0.0.1 > nul' : 'sleep 10';
  const sh4 = await tryTool('shell_exec', { command: sleepCmd, timeoutMs: 800 });
  ck('超时控制', sh4.ok && sh4.result.timeout === true, sh4.ok ? `timeout=${sh4.result.timeout}` : sh4.error);

  const schemas = await tools.toolSchemas();
  ck('工具 schema 生成', schemas.length > 0, `${schemas.length} 个`);
  const audit = await tools.auditTail();
  ck('审计日志记录', audit.length > 0, `${audit.length} 条`);

  console.log('\n════════════════════════════');
  console.log(`  通过 ${pass} / 失败 ${fail}`);
  console.log('════════════════════════════\n');

  // 清理
  try {
    fs.rmSync(process.env.MOSS_CHAT_DATA, { recursive: true, force: true });
  } catch {}

  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n测试异常:', e);
  process.exit(1);
});
