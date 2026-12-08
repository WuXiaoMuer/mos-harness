'use strict';
// 多用户数据隔离 + 配额执行 端到端：独立端口 + 临时数据目录，不碰真实数据
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const PORT = 8896;
const B = `http://127.0.0.1:${PORT}`;
const DATA = path.join(os.tmpdir(), 'moss-isolation-e2e-' + Date.now());
fs.mkdirSync(DATA, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 220); } catch { return String(x); } })()); };
const j = async (p, opt = {}, token) => {
  const r = await fetch(B + p, { headers: { 'Content-Type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, ...opt });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const post = (p, body, tok) => j(p, { method: 'POST', body: JSON.stringify(body) }, tok);
const put = (p, body, tok) => j(p, { method: 'PUT', body: JSON.stringify(body) }, tok);
const del = (p, tok) => j(p, { method: 'DELETE' }, tok);

(async () => {
  const child = spawn(process.execPath, ['server.js'], { cwd: path.resolve(__dirname, '..', '..'), env: { ...process.env, PORT: String(PORT), MOSS_CHAT_DATA: DATA }, stdio: 'ignore', windowsHide: true });
  for (let i = 0; i < 60; i++) { await sleep(250); try { const r = await fetch(B + '/api/release'); if (r.status) break; } catch {} }
  try {
    console.log('【1】单机模式：行为不变');
    let r = await j('/api/chats');
    t('免登录可列会话', r.status === 200);
    r = await post('/api/chats', {});
    t('免登录可建会话', r.status === 200 && r.body.chat);
    const singleChat = r.body.chat.id;
    t('单机模式会话不打 ownerId（数据保持干净）', r.body.chat.ownerId === undefined, r.body.chat);
    r = await post('/api/kb', { name: '公共文档', text: '这是单机模式上传的公共文档，用于验证迁移后所有人可见。' });
    t('单机模式可传文档', r.status === 200, r.body);
    const publicDoc = r.body.doc?.id;

    console.log('【2】开启多用户，注册两个 member');
    r = await post('/api/admin/enable-multi', { username: 'root', password: 'rootpass123' });
    const ownerTok = r.body.token;
    t('开启成功', !!ownerTok);
    await put('/api/registration', { mode: 'open' }, ownerTok);
    r = await post('/api/auth/register', { username: 'alice', password: 'alicepass1' });
    const aliceTok = r.body.token; const aliceId = r.body.user?.id;
    r = await post('/api/auth/register', { username: 'bob', password: 'bobpass123' });
    const bobTok = r.body.token; const bobId = r.body.user?.id;
    t('注册 alice / bob', !!aliceTok && !!bobTok && aliceId !== bobId);

    console.log('【3】会话隔离');
    r = await post('/api/chats', { title: 'alice 的秘密' }, aliceTok);
    const aliceChat = r.body.chat?.id;
    t('alice 建会话带 ownerId', r.body.chat?.ownerId === aliceId, r.body.chat);
    r = await post('/api/chats', { title: 'bob 的笔记' }, bobTok);
    const bobChat = r.body.chat?.id;
    r = await j('/api/chats', {}, aliceTok);
    const aliceSees = r.body.chats.map((c) => c.id);
    t('alice 列表含自己的', aliceSees.includes(aliceChat));
    t('alice 列表不含 bob 的', !aliceSees.includes(bobChat), aliceSees);
    t('alice 可见旧公共会话（无 ownerId）', aliceSees.includes(singleChat));
    r = await j('/api/chats/' + bobChat, {}, aliceTok);
    t('alice 读 bob 会话 → 403', r.status === 403, r);
    r = await j('/api/chats/' + bobChat, { method: 'PATCH', body: JSON.stringify({ title: 'hack' }) }, aliceTok);
    t('alice 改 bob 会话 → 403', r.status === 403);
    r = await del('/api/chats/' + bobChat, aliceTok);
    t('alice 删 bob 会话 → 403', r.status === 403);
    r = await j('/api/chats/' + aliceChat, { method: 'PATCH', body: JSON.stringify({ title: '改名ok' }) }, aliceTok);
    t('alice 改自己的 → 200', r.status === 200 && r.body.chat.title === '改名ok');
    r = await post('/api/chat', { text: 'hi', chatId: bobChat, configId: 'x' }, aliceTok);
    t('alice 往 bob 会话发消息 → 403', r.status === 403, r);
    r = await j('/api/chats', {}, ownerTok);
    t('owner 看到全部会话', r.body.chats.some((c) => c.id === bobChat) && r.body.chats.some((c) => c.id === aliceChat));

    console.log('【4】知识库隔离');
    r = await post('/api/kb', { name: 'alice 私有', text: 'alice 的私有知识库文档，内容是一段足够长的测试文本。' }, aliceTok);
    const aliceDoc = r.body.doc?.id;
    t('alice 传文档带 ownerId', r.body.doc?.ownerId === aliceId, r.body.doc);
    r = await post('/api/kb', { name: 'bob 私有', text: 'bob 的私有知识库文档，内容是另一段足够长的测试文本。' }, bobTok);
    const bobDoc = r.body.doc?.id;
    r = await j('/api/kb', {}, aliceTok);
    const aliceDocs = r.body.docs.map((d) => d.id);
    t('alice 见自己的文档', aliceDocs.includes(aliceDoc));
    t('alice 不见 bob 的文档', !aliceDocs.includes(bobDoc), aliceDocs);
    t('alice 见公共文档（迁移兼容）', aliceDocs.includes(publicDoc));
    r = await del('/api/kb/' + bobDoc, aliceTok);
    t('alice 删 bob 文档 → 403', r.status === 403 || r.body.ok === false, r);
    r = await del('/api/kb/' + publicDoc, aliceTok);
    t('member 删公共文档 → 403', r.status === 403 || r.body.ok === false, r);
    r = await post('/api/kb/search', { query: 'bob 私有知识库', limit: 5 }, aliceTok);
    t('alice 检索不到 bob 的私有文档', !r.body.hits.some((h) => h.docId === bobDoc), r.body.hits);
    r = await post('/api/kb/search', { query: '公共文档 迁移', limit: 5 }, aliceTok);
    t('alice 能检索到公共文档', r.body.hits.some((h) => h.docId === publicDoc), r.body.hits);
    r = await j('/api/kb', {}, ownerTok);
    t('owner 看到全部文档', r.body.docs.length >= 3);

    console.log('【5】配额：会话数');
    r = await put('/api/users/' + aliceId, { quota: { maxChats: 2, maxKbDocs: 1 } }, ownerTok);
    t('owner 设配额', r.status === 200 && r.body.user.quota.maxChats === 2, r.body);
    r = await post('/api/chats', {}, aliceTok);
    t('第 2 个会话允许', r.status === 200, r);
    r = await post('/api/chats', {}, aliceTok);
    t('第 3 个会话 → 429', r.status === 429 && /会话数/.test(r.body.error), r);
    t('配额拒绝不影响别人', (await post('/api/chats', {}, bobTok)).status === 200);

    console.log('【6】配额：文档数');
    r = await post('/api/kb', { name: '第二份', text: '第二份私有文档，应该被配额拦下。' }, aliceTok);
    t('第 2 份文档 → 429', r.status === 429 && /文档数/.test(r.body.error), r);

    console.log('【7】配额：每日 token（模拟累计）');
    // 先给 alice 设 dailyTokens 限额，再模拟"今天已用很多"
    const rlogin0 = await post('/api/auth/login', { username: 'root', password: 'rootpass123' });
    const ownerTok2 = rlogin0.body.token;
    await put('/api/users/' + aliceId, { quota: { dailyTokens: 1000, dailyModelCalls: null, maxChats: 2, maxKbDocs: 1 } }, ownerTok2);
    const qf = path.join(DATA, 'quota-usage.json');
    fs.writeFileSync(qf, JSON.stringify({ [aliceId]: { day: new Date().toISOString().slice(0, 10), tokens: 999999, calls: 0 } }));
    // 进程内有缓存，重启进程让它读到
    child.kill(); await sleep(600);
    const child2 = spawn(process.execPath, ['server.js'], { cwd: path.resolve(__dirname, '..', '..'), env: { ...process.env, PORT: String(PORT), MOSS_CHAT_DATA: DATA }, stdio: 'ignore', windowsHide: true });
    for (let i = 0; i < 60; i++) { await sleep(250); try { const r2 = await fetch(B + '/api/release'); if (r2.status) break; } catch {} }
    try {
      const relogin = await post('/api/auth/login', { username: 'alice', password: 'alicepass1' });
      const at = relogin.body.token;
      const cfgs = await j('/api/configs', {}, at);
      const cfg = cfgs.body.configs.find((c) => c.apiKey) || cfgs.body.configs[0];
      r = await post('/api/auth/login', { username: 'alice', password: 'alicepass1' });
      // 发消息：预检应直接拒绝。/api/chat 是 SSE 流，用 text 读
      const chatR = await j('/api/chats', {}, at);
      const anyChat = chatR.body.chats.find((c) => c.ownerId === aliceId)?.id;
      const rr = await fetch(B + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + at }, body: JSON.stringify({ text: 'hello', chatId: anyChat, configId: cfg.id }) });
      const txt = await rr.text();
      t('token 超限 → 拒绝且提示配额', /quota_exceeded|配额/.test(txt), txt.slice(0, 200));
      r = await j('/api/auth/me', {}, at);
      t('/me 返回配额用量', r.body.quota && r.body.quota.today && typeof r.body.quota.today.tokens === 'number', r.body.quota);
    } finally { child2.kill(); }

    console.log(`\n  通过 ${pass} / 失败 ${fail}`);
  } finally {
    try { child.kill(); } catch {}
    await sleep(500);
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
