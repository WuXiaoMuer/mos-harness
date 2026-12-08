'use strict';
require('./_gate')({ need: 'model' });
// 验证全部配置能否真实对话
const BASE = process.argv[2] || 'http://127.0.0.1:8787';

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
  const t0 = Date.now();
  const r = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId, configId, text }),
  });
  if (!r.ok) return { ok: false, error: (await r.json().catch(() => ({}))).error, ms: Date.now() - t0 };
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
  return { ok: true, events: ev, ms: Date.now() - t0 };
};

(async () => {
  const st = await j('GET', '/api/configs');
  const cfgs = st.data.configs;
  console.log(`\n共 ${cfgs.length} 个配置\n`);
  console.log('  配置                                模型                  结果');
  console.log('  ' + '-'.repeat(74));

  let pass = 0;
  let fail = 0;

  for (const c of cfgs) {
    const label = c.name.padEnd(34);
    const model = (c.model || '').padEnd(20);

    if (c.usable === false || c.protocol === 'realtime') {
      console.log(`  ${label}${model} ⊘ 跳过（不支持对话）`);
      continue;
    }

    const nc = await j('POST', '/api/chats', {});
    const cid = nc.data.chat.id;
    const r = await chat(cid, c.id, 'Reply with exactly one word: PONG');

    if (!r.ok) {
      console.log(`  ${label}${model} ✗ ${String(r.error).slice(0, 40)}`);
      fail++;
      continue;
    }
    const err = r.events.find((e) => e.type === 'error');
    const text = r.events.filter((e) => e.type === 'delta').map((e) => e.delta).join('');
    const reason = r.events.some((e) => e.type === 'reasoning');
    const usage = r.events.find((e) => e.type === 'usage');

    if (err) {
      console.log(`  ${label}${model} ✗ ${String(err.error).slice(0, 50)}`);
      fail++;
    } else if (!text.trim()) {
      console.log(`  ${label}${model} ⚠ 空回复（max_tokens 可能不足）${reason ? ' [有思维链]' : ''}`);
      fail++;
    } else {
      const tok = usage ? `${usage.usage.total_tokens}tok` : '';
      console.log(
        `  ${label}${model} ✓ ${text.trim().slice(0, 14).padEnd(16)} ${(r.ms / 1000).toFixed(1)}s ${tok}`
      );
      pass++;
    }

    await j('DELETE', `/api/chats/${cid}`);
  }

  console.log('\n  ' + '-'.repeat(74));
  console.log(`  可用 ${pass} / 失败 ${fail}\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
