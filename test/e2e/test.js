'use strict';
require('./_gate')({ need: 'model' });
// 端到端测试脚本：配置 CRUD、错误路径、并发排队
const BASE = 'http://127.0.0.1:8787';

const j = async (method, path, body) => {
  const opt = { method, headers: {} };
  if (body !== undefined) {
    opt.headers['Content-Type'] = 'application/json';
    opt.body = JSON.stringify(body);
  }
  const r = await fetch(BASE + path, opt);
  const t = await r.text();
  try {
    return { status: r.status, data: JSON.parse(t) };
  } catch {
    return { status: r.status, data: t };
  }
};

const streamChat = async (chatId, configId, text) => {
  const r = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId, configId, text }),
  });
  if (!r.ok) return { ok: false, error: (await r.json().catch(() => ({}))).error };
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const events = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 2);
      if (!line.startsWith('data:')) continue;
      try {
        events.push(JSON.parse(line.slice(5).trim()));
      } catch {}
    }
  }
  return { ok: true, events };
};

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${extra ? '  ' + extra : ''}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${extra ? '  ' + extra : ''}`);
  }
};

(async () => {
  console.log('\n【1】配置 CRUD');
  const created = await j('POST', '/api/configs', { name: '测试配置', model: 'nex-n2.6', apiKey: 'sk-fake' });
  check('创建配置', created.status === 200 && !!created.data.config?.id, `id=${created.data.config?.id}`);
  const cid = created.data.config.id;

  const upd = await j('PUT', `/api/configs/${cid}`, { name: '测试配置-已改', maxTokens: 4096 });
  check('更新配置', upd.data.config?.name === '测试配置-已改' && upd.data.config?.maxTokens === 4096);
  check('id 保持不变', upd.data.config?.id === cid);

  const act = await j('POST', `/api/configs/${cid}/activate`, {});
  check('激活配置', act.data.state?.activeId === cid);

  const badTest = await j('POST', `/api/configs/${cid}/test`, {});
  check('测试无效 key 应失败', badTest.data.ok === false, `status=${badTest.data.status || 'err'}`);

  const del = await j('DELETE', `/api/configs/${cid}`);
  check('删除配置', del.status === 200);
  const after = await j('GET', '/api/configs');
  check('删除后不存在', !after.data.configs.some((c) => c.id === cid));

  console.log('\n【2】会话管理');
  const nc = await j('POST', '/api/chats', {});
  check('新建会话', nc.status === 200 && !!nc.data.chat?.id);
  const chatId = nc.data.chat.id;
  const list = await j('GET', '/api/chats');
  check('会话出现在列表', list.data.chats.some((c) => c.id === chatId));
  const ren = await j('PATCH', `/api/chats/${chatId}`, { title: '改名测试' });
  check('重命名会话', ren.data.chat?.title === '改名测试');

  console.log('\n【3】错误路径');
  const st = await j('GET', '/api/configs');
  const nexId = st.data.configs.find((c) => c.model === 'nex-n2.6').id;
  const rtId = st.data.configs.find((c) => c.protocol === 'realtime').id;
  const badKey = await j('POST', '/api/configs', { name: '坏key', model: 'nex-n2.6', apiKey: 'sk-invalid-xxx' });
  const badKeyId = badKey.data.config.id;

  const r1 = await streamChat(chatId, badKeyId, 'hi');
  const errEvt = r1.events?.find((e) => e.type === 'error');
  check('无效 key 返回错误事件', !!errEvt, errEvt ? errEvt.error.slice(0, 60) : '');

  const r2 = await streamChat(chatId, rtId, 'hi');
  check('realtime 配置被拒绝', r2.ok === false, r2.error || '');

  const r3 = await streamChat('chat_notexist', nexId, 'hi');
  check('不存在的会话被拒绝', r3.ok === false, r3.error || '');

  await j('DELETE', `/api/configs/${badKeyId}`);

  console.log('\n【4】并发排队（限 3，5 个不同会话）');
  const t0 = Date.now();
  const chatIds = [];
  for (let i = 0; i < 5; i++) {
    const c = await j('POST', '/api/chats', {});
    chatIds.push(c.data.chat.id);
  }
  const many = await Promise.all(
    chatIds.map((cid, i) => streamChat(cid, nexId, `并发测试 ${i}，只回一个数字 ${i}`))
  );
  const elapsed = Date.now() - t0;
  const allOk = many.every((r) => {
    const err = r.events?.find((e) => e.type === 'error');
    const done = r.events?.find((e) => e.type === 'done');
    return r.ok && !err && done?.finished;
  });
  check('5 个并发请求全部完成', allOk, `耗时 ${(elapsed / 1000).toFixed(1)}s`);
  const queued = many.some((r) => r.events?.some((e) => e.type === 'queue' && e.state === 'waiting'));
  check('观察到排队事件', queued);
  const rateLimited = many.some((r) => r.events?.some((e) => e.type === 'error' && /concurrency/i.test(e.error)));
  check('未触发上游 429', !rateLimited);

  console.log('\n【5】多轮上下文');
  const nc3 = await j('POST', '/api/chats', {});
  const cid3 = nc3.data.chat.id;
  await streamChat(cid3, nexId, '我叫小明，记住这个名字。');
  const r4 = await streamChat(cid3, nexId, '我叫什么名字？只回答名字。');
  const reply = r4.events.filter((e) => e.type === 'delta').map((e) => e.delta).join('');
  check('多轮上下文生效', /小明/.test(reply), reply.slice(0, 60).replace(/\n/g, ' '));

  const final = await j('GET', `/api/chats/${cid3}`);
  check('历史持久化', final.data.chat.messages.length === 4, `${final.data.chat.messages.length} 条消息`);

  console.log('\n【6】图片输入（VL 非流式）');
  const vlId = st.data.configs.find((c) => c.model === 'moss-vl-1.0').id;
  const nc4 = await j('POST', '/api/chats', {});
  const cid4 = nc4.data.chat.id;
  const imgRes = await fetch('https://httpbin.org/image/png');
  const imgBuf = Buffer.from(await imgRes.arrayBuffer());
  const dataUrl = 'data:image/png;base64,' + imgBuf.toString('base64');
  const rr = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId: cid4, configId: vlId, text: '这是什么动物？一个词', images: [dataUrl] }),
  });
  const txt = await rr.text();
  const evts = txt
    .split('\n\n')
    .filter((x) => x.trim().startsWith('data:'))
    .map((x) => {
      try {
        return JSON.parse(x.trim().slice(5).trim());
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const imgReply = evts.filter((e) => e.type === 'delta').map((e) => e.delta).join('');
  const imgErr = evts.find((e) => e.type === 'error');
  check('图片识别成功', !imgErr && imgReply.length > 0, imgErr ? imgErr.error.slice(0, 80) : imgReply.slice(0, 40));

  console.log('\n【7】同一会话并发（串行锁）');
  const nc5 = await j('POST', '/api/chats', {});
  const cid5 = nc5.data.chat.id;
  const seq = await Promise.all(
    [1, 2, 3].map((i) => streamChat(cid5, nexId, `第${i}句话`))
  );
  const allSeqOk = seq.every((r) => {
    const err = r.events?.find((e) => e.type === 'error');
    const done = r.events?.find((e) => e.type === 'done');
    return r.ok && !err && done?.finished;
  });
  check('同会话 3 个并发全部完成', allSeqOk);
  const finalChat = await j('GET', `/api/chats/${cid5}`);
  check('消息条数正确（3问3答）', finalChat.data.chat.messages.length === 6, `${finalChat.data.chat.messages.length} 条`);

  console.log('\n════════════════════════════');
  console.log(`  通过 ${pass} / 失败 ${fail}`);
  console.log('════════════════════════════\n');
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('测试脚本异常:', e);
  process.exit(1);
});
