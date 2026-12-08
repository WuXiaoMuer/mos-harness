'use strict';
// Embeddings 外挂向量模型测试：配置 / 嵌入 / 增量索引 / 查询用预计算向量
process.env.MOSS_CHAT_DATA = require('path').join(require('os').tmpdir(), 'moss-emb-test-' + Date.now());
require('fs').mkdirSync(process.env.MOSS_CHAT_DATA, { recursive: true });
const http = require('http');
const E = require('../../lib/embeddings');
const { hybridSearch, cosine } = require('../../lib/vector');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : JSON.stringify(x).slice(0, 200)); };

// 模拟 OpenAI 兼容嵌入服务：把文本哈希成 8 维向量（确定性）
function fakeVec(s) {
  const v = new Array(8).fill(0);
  for (let i = 0; i < s.length; i++) v[i % 8] += s.charCodeAt(i) * (i % 3 + 1) / 1000;
  return v.map((x) => Math.tanh(x));
}
let hits = 0;
const srv = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => {
    hits++;
    if (req.url.endsWith('/v1/models')) {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ data: [{ id: 'bge-m3' }, { id: 'text-embedding-3-small' }, { id: 'gpt-4o' }] }));
    }
    if (req.url.endsWith('/v1/embeddings')) {
      if (req.headers.authorization !== 'Bearer k') { res.statusCode = 401; return res.end('{"error":"bad key"}'); }
      const j = JSON.parse(b);
      const inputs = Array.isArray(j.input) ? j.input : [j.input];
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ data: inputs.map((s, i) => ({ index: i, embedding: fakeVec(s) })) }));
    }
    res.statusCode = 404; res.end('{}');
  });
});

(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  console.log('【1】配置');
  let c = await E.load();
  t('默认无激活', c.active === '' && E.activeProfile() === null);
  t('有预置源', c.presets.length >= 3 && c.presets.some((p) => p.provider === 'ollama'));
  const prof = { id: 'p1', provider: 'openai', name: 'mock', baseUrl: base, apiKey: 'k', model: 'bge-m3' };
  c = await E.save({ active: 'p1', profiles: [prof, { ...prof, id: 'p2', apiKey: 'secret-key-12345' }] });
  t('激活 profile', E.activeProfile()?.id === 'p1');
  t('mask 脱敏', E.mask({ apiKey: 'secret-key-12345' }).apiKey !== 'secret-key-12345' && E.mask({ apiKey: 'secret-key-12345' }).apiKey.includes('…'));
  t('modelTag', E.modelTag(prof) === 'openai:bge-m3:d');

  console.log('【2】嵌入调用');
  const [v] = await E.embedBatch(prof, ['hello']);
  t('返回 8 维向量', Array.isArray(v) && v.length === 8);
  const many = await E.embedBatch(prof, ['a', 'b', 'c']);
  t('批量 3 条', many.length === 3);
  const bad = await E.embedBatch({ ...prof, apiKey: 'wrong' }, ['x']).then(() => null).catch((e) => e);
  t('错 key 报 HTTP 401', bad && /401/.test(bad.message));
  const fn = E.makeEmbedFn(prof);
  const a1 = await fn('same text'), a2 = await fn('same text');
  t('embedFn 缓存命中', JSON.stringify(a1) === JSON.stringify(a2));
  hits = 0; await fn('same text'); t('缓存不重复请求', hits === 0);
  const list = await E.listModels(prof);
  t('listModels 嵌入模型优先', list[0] === 'bge-m3' && list.includes('gpt-4o'));
  const tst = await E.test(prof);
  t('test 返回 dim', tst.ok && tst.dim === 8 && typeof tst.ms === 'number');

  console.log('【3】增量索引');
  const kb = { docs: [{ id: 'd1', name: 'doc', chunks: [{ index: 0, text: 'alpha beta' }, { index: 1, text: 'gamma delta' }] }] };
  let prog = [];
  let r = await E.indexKB(kb, prof, (d, tot) => prog.push([d, tot]));
  t('首次全量 2 条', r.computed === 2 && r.failed === 0 && r.dim === 8, r);
  t('进度回调', prog.length >= 1 && prog[prog.length - 1][0] === 2);
  t('chunk 写入 vec.model', kb.docs[0].chunks[0].vec?.model === 'openai:bge-m3:d');
  r = await E.indexKB(kb, prof);
  t('第二次增量跳过', r.computed === 0 && r.pending === 0, r);
  kb.docs[0].chunks.push({ index: 2, text: 'new chunk' });
  r = await E.indexKB(kb, prof);
  t('新增 1 条只算 1', r.computed === 1 && r.pending === 1);
  const prof2 = { ...prof, model: 'text-embedding-3-small' };
  r = await E.indexKB(kb, prof2);
  t('换模型全部重算', r.computed === 3);
  const st = await (async () => { await E.save({ active: 'p1', profiles: [prof, { ...prof, id: 'p2' }] }); return E.status(kb); })();
  t('status：当前模型覆盖率 0（已切到别的模型）', st.tag === 'openai:bge-m3:d' && st.indexed === 0);
  await E.indexKB(kb, prof);
  const st2 = await E.status(kb);
  t('status：覆盖率 100%', st2.indexed === 3 && st2.coverage === 1, st2);

  console.log('【4】hybridSearch 用预计算向量');
  const chunks = [
    { id: 'a', text: 'apple banana cherry', terms: ['apple', 'banana', 'cherry'], vec: { model: 'x', v: fakeVec('apple banana cherry') }, meta: {} },
    { id: 'b', text: 'quantum physics equation', terms: ['quantum', 'physics'], vec: { model: 'x', v: fakeVec('quantum physics equation') }, meta: {} },
  ];
  hits = 0;
  const fn2 = E.makeEmbedFn(prof);
  const res = await hybridSearch(chunks, 'apple banana', { topK: 2, embedFn: fn2 });
  t('查询只用 1 次 embedding（query）', hits === 1, hits);
  t('命中正确 chunk', res[0].id === 'a', res);
  const noVec = chunks.map((c) => ({ ...c, vec: null }));
  hits = 0;
  const res2 = await hybridSearch(noVec, 'quantum physics', { topK: 2, embedFn: fn2 });
  t('无预计算时现算 2+1 次', hits === 3, hits);
  t('现算也命中', res2[0].id === 'b');
  t('无 embedFn 回退 TF-IDF', (await hybridSearch(noVec, 'apple', { topK: 2 })).length > 0);

  console.log('【5】未知 provider');
  const e = await E.embedBatch({ provider: 'nope' }, ['x']).then(() => null).catch((x) => x);
  t('报未知类型', e && /未知/.test(e.message));

  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  srv.close();
  require('fs').rmSync(process.env.MOSS_CHAT_DATA, { recursive: true, force: true });
  await new Promise((r) => setTimeout(r, 300));
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
