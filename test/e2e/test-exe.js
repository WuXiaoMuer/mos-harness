'use strict';
require('./_gate')({ need: 'exe' });
// 对已编译 exe 做端到端对话验证
const BASE = process.argv[2] || 'http://127.0.0.1:9993';

const j = async (m, p, b) => {
  const o = { method: m, headers: {} };
  if (b !== undefined) {
    o.headers['Content-Type'] = 'application/json';
    o.body = JSON.stringify(b);
  }
  const r = await fetch(BASE + p, o);
  const t = await r.text();
  try {
    return { status: r.status, data: JSON.parse(t) };
  } catch {
    return { status: r.status, data: t };
  }
};

const chat = async (chatId, configId, text) => {
  const r = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId, configId, text }),
  });
  if (!r.ok) return { ok: false, error: (await r.json().catch(() => ({}))).error };
  const rd = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const ev = [];
  for (;;) {
    const { value, done } = await rd.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const l = buf.slice(0, i).trim();
      buf = buf.slice(i + 2);
      if (l.startsWith('data:')) {
        try {
          ev.push(JSON.parse(l.slice(5).trim()));
        } catch {}
      }
    }
  }
  return { ok: true, events: ev };
};

let pass = 0,
  fail = 0;
const ck = (n, c, x = '') => {
  c ? (pass++, console.log(`  ✓ ${n}${x ? '  ' + x : ''}`)) : (fail++, console.log(`  ✗ ${n}${x ? '  ' + x : ''}`));
};

(async () => {
  console.log(`\n目标: ${BASE}\n`);

  const st = await j('GET', '/api/configs');
  ck('配置加载', st.data.configs?.length === 3, `${st.data.configs?.length} 个`);

  const nex = st.data.configs.find((c) => c.model === 'nex-n2.6').id;
  const vl = st.data.configs.find((c) => c.model === 'moss-vl-1.0').id;
  const rt = st.data.configs.find((c) => c.protocol === 'realtime').id;

  const nc = await j('POST', '/api/chats', {});
  const cid = nc.data.chat.id;
  ck('新建会话', !!cid);

  const r1 = await chat(cid, nex, 'Reply with exactly: PONG');
  const reply = r1.events.filter((e) => e.type === 'delta').map((e) => e.delta).join('');
  const err1 = r1.events.find((e) => e.type === 'error');
  ck('Nex-N2.6 对话', !err1 && reply.length > 0, err1 ? err1.error.slice(0, 60) : reply.slice(0, 40).replace(/\n/g, ' '));

  const hasReasoning = r1.events.some((e) => e.type === 'reasoning');
  ck('思维链流式', hasReasoning);

  const usage = r1.events.find((e) => e.type === 'usage');
  ck('usage 返回', !!usage, usage ? `total=${usage.usage.total_tokens}` : '');

  // 图片
  const img = Buffer.from(await (await fetch('https://httpbin.org/image/png')).arrayBuffer());
  const nc2 = await j('POST', '/api/chats', {});
  const rr = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chatId: nc2.data.chat.id,
      configId: vl,
      text: 'What animal? One word.',
      images: ['data:image/png;base64,' + img.toString('base64')],
    }),
  });
  const ev2 = (await rr.text())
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
  const imgReply = ev2.filter((e) => e.type === 'delta').map((e) => e.delta).join('');
  const imgErr = ev2.find((e) => e.type === 'error');
  ck('VL 图片识别', !imgErr && imgReply.length > 0, imgErr ? imgErr.error.slice(0, 60) : imgReply.slice(0, 30));

  // realtime 拒绝
  const r3 = await chat(cid, rt, 'hi');
  ck('realtime 拒绝', r3.ok === false);

  // 持久化
  const saved = await j('GET', `/api/chats/${cid}`);
  ck('历史持久化', saved.data.chat.messages.length >= 2, `${saved.data.chat.messages.length} 条`);

  console.log(`\n  通过 ${pass} / 失败 ${fail}\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
