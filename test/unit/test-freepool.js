'use strict';
// FreePool 测试：健康度打分 / 冷却 / 熔断 / 额度感知 / 调度顺序
const path = require('path');
const fs = require('fs');
const os = require('os');

const TMP = path.join(os.tmpdir(), 'mos-freepool-test-' + process.pid);
process.env.MOSS_CHAT_DATA = TMP;
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const P = require('../../lib/freepool');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 240); } catch { return String(x); } })()); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mk = (name, model, extra = {}) => ({
  id: name, name, model, baseUrl: 'https://x/' + name, apiKey: 'k', protocol: 'openai-chat', usable: true, free: true, ...extra,
});

(async () => {
  await P.load();

  console.log('【1】初始状态');
  const a = mk('a', 'm-a'), b = mk('b', 'm-b'), c = mk('c', 'm-c');
  t('无记录时都可用', P.available(a) && P.available(b) && P.available(c));
  const s0 = P.score(a);
  t('初始打分是中性正值', s0 > 0 && s0 < 5, s0);

  console.log('【2】成功提升健康度');
  await P.recordSuccess(a, 800, 100);
  await P.recordSuccess(a, 900, 100);
  await P.recordSuccess(a, 1000, 100);
  const sa = P.score(a);
  t('成功后分数提高', sa > s0, { before: s0, after: sa });
  const st = P._statOf(P.keyOf(a));
  t('成功计数正确', st.success === 3, st.success);
  t('延迟是滑动平均', st.avgLatencyMs > 700 && st.avgLatencyMs < 1200, st.avgLatencyMs);
  t('当日调用累计', st.dayCalls === 3, st.dayCalls);
  t('token 累计', st.dayTokens === 300, st.dayTokens);

  console.log('【3】延迟低的优先');
  await P.recordSuccess(b, 300, 50);
  await P.recordSuccess(b, 350, 50);
  t('低延迟通道分数更高', P.score(b) > P.score(c), { b: P.score(b), c: P.score(c) });

  console.log('【4】429 冷却');
  await P.recordFailure(c, new Error('上游 HTTP 429: rate limit'));
  const sc = P._statOf(P.keyOf(c));
  t('429 后进入冷却', sc.cooldownUntil > Date.now());
  t('429 计数 +1', sc.r429 === 1, sc.r429);
  t('冷却中不可用', P.available(c) === false);
  t('冷却中分数为负', P.score(c) < 0, P.score(c));
  t('冷却剩余时间合理', sc.cooldownUntil - Date.now() <= 60 * 1000 + 1000, sc.cooldownUntil - Date.now());

  console.log('【5】429 指数退避');
  await P.reset(c);
  await P.recordFailure(c, new Error('HTTP 429'));
  const cd1 = P._statOf(P.keyOf(c)).cooldownUntil - Date.now();
  await P.recordFailure(c, new Error('HTTP 429'));
  const cd2 = P._statOf(P.keyOf(c)).cooldownUntil - Date.now();
  t('第二次 429 冷却更久', cd2 > cd1, { cd1, cd2 });

  console.log('【6】402 额度不足');
  const d = mk('d', 'm-d');
  await P.recordFailure(d, new Error('HTTP 402: insufficient credits'));
  const sd = P._statOf(P.keyOf(d));
  t('402 后长时间冷却', sd.cooldownUntil - Date.now() > 60 * 60 * 1000, sd.cooldownUntil - Date.now());
  t('402 计数', sd.r402 === 1, sd.r402);

  console.log('【7】401/403 key 失效');
  const e = mk('e', 'm-e');
  await P.recordFailure(e, new Error('HTTP 401: invalid api key'));
  t('401 后冷却 1 小时', P._statOf(P.keyOf(e)).cooldownUntil - Date.now() > 50 * 60 * 1000);

  console.log('【8】连续失败熔断');
  const f = mk('f', 'm-f');
  for (let i = 0; i < 4; i++) await P.recordFailure(f, new Error('HTTP 500: server error'));
  const sf = P._statOf(P.keyOf(f));
  t('达到阈值后熔断', sf.breakerUntil > Date.now());
  t('熔断后分数极低', P.score(f) <= -1000, P.score(f));
  t('熔断后不可用', P.available(f) === false);

  console.log('【9】成功重置连败计数');
  const g = mk('g', 'm-g');
  await P.recordFailure(g, new Error('HTTP 500'));
  await P.recordFailure(g, new Error('HTTP 500'));
  t('连败计数 2', P._statOf(P.keyOf(g)).consecutiveFails === 2);
  await P.recordSuccess(g, 500, 10);
  t('成功后连败归零', P._statOf(P.keyOf(g)).consecutiveFails === 0);

  console.log('【10】额度感知');
  const h = mk('h', 'm-h', { freeDailyBudget: 5 });
  for (let i = 0; i < 5; i++) await P.recordSuccess(h, 500, 10);
  t('用满日额度后不可用', P.available(h) === false);
  t('额度耗尽后分数降低', P.score(h) < P.score(mk('h2', 'm-h2', { freeDailyBudget: 5 })));

  console.log('【11】pick 调度');
  const pool = [mk('p1', 'm1'), mk('p2', 'm2'), mk('p3', 'm3')];
  await P.resetAll();
  await P.recordSuccess(pool[1], 200, 10);
  await P.recordSuccess(pool[1], 200, 10);
  await P.recordSuccess(pool[2], 8000, 10);
  const picked = await P.pick(pool);
  t('pick 返回配置', !!picked, picked);
  t('pick 挑健康度最高的', picked.model === 'm2', picked?.model);

  console.log('【12】pick 排除已试过的');
  const picked2 = await P.pick(pool, { exclude: new Set([P.keyOf(pool[1])]) });
  t('exclude 生效', picked2 && picked2.model !== 'm2', picked2?.model);

  console.log('【13】全不可用时返回 null');
  await P.resetAll();
  for (const p of pool) {
    for (let i = 0; i < 4; i++) await P.recordFailure(p, new Error('HTTP 500'));
  }
  const none = await P.pick(pool);
  t('全部熔断时返回 null', none === null, none);

  console.log('【14】过滤非法配置');
  await P.resetAll();
  const bad = [
    mk('x1', 'nokey', { apiKey: '' }),
    mk('x2', 'realtime', { protocol: 'realtime' }),
    mk('x3', 'unusable', { usable: false }),
    mk('x4', 'good'),
  ];
  const okOne = await P.pick(bad);
  t('只挑合法通道', okOne && okOne.model === 'good', okOne?.model);

  console.log('【15】快照与总览');
  await P.resetAll();
  await P.recordSuccess(pool[0], 500, 10);
  await P.recordFailure(pool[1], new Error('HTTP 429'));
  const snap = await P.snapshot(pool);
  t('快照含全部通道', snap.length === 3, snap.length);
  t('快照按分数降序', snap[0].score >= snap[1].score, snap.map((s) => s.score));
  t('快照标记冷却', snap.some((s) => s.cooldownLeftMs > 0));
  const sum = await P.summary(pool);
  t('总览统计正确', sum.total === 3 && sum.available >= 1, { total: sum.total, avail: sum.available });
  t('总览给出最佳', !!sum.best, sum.best?.model);

  console.log('【16】重置');
  await P.reset(pool[1]);
  t('单通道重置后可用', P.available(pool[1]) === true);
  t('重置清空错误记录', P._statOf(P.keyOf(pool[1])).lastError === '');

  console.log('【17】配置');
  const cfg = await P.configure({ cooldown429Ms: 5000 });
  t('配置可更新', cfg.cooldown429Ms === 5000, cfg.cooldown429Ms);
  await P.configure({ cooldown429Ms: 60 * 1000 });

  console.log('【17b】可用性基本门槛');
  // 曾经这里只查健康度，导致"配置没 Key"也显示可用，后台数字骗人
  await P.resetAll();
  t('没 Key 不可用', P.available(mk('nk', 'm-nk', { apiKey: '' })) === false);
  t('被禁用不可用', P.available(mk('dis', 'm-dis', { usable: false })) === false);
  t('realtime 不可用', P.available(mk('rt', 'm-rt', { protocol: 'realtime' })) === false);
  t('正常通道可用', P.available(mk('ok1', 'm-ok')) === true);
  const sumNoKey = await P.summary([mk('nk2', 'm-nk2', { apiKey: '' })]);
  t('总览不计无 Key 通道', sumNoKey.available === 0, sumNoKey.available);

  console.log('【18】跨天重置');
  await P.resetAll();
  const k = mk('k', 'm-k');
  const sk = P._statOf(P.keyOf(k));
  sk.dayKey = '2000-01-01';
  sk.dayCalls = 999;
  sk.r402 = 5;
  sk.cooldownUntil = Date.now() + 999999;
  const sk2 = P._statOf(P.keyOf(k));
  t('跨天清零调用数', sk2.dayCalls === 0, sk2.dayCalls);
  t('跨天清除 402 计数', sk2.r402 === 0, sk2.r402);
  t('跨天解除冷却', sk2.cooldownUntil === 0, sk2.cooldownUntil);

  console.log('【19】落盘');
  await sleep(3500);
  t('数据已写入磁盘', fs.existsSync(path.join(TMP, 'freepool.json')));
  if (fs.existsSync(path.join(TMP, 'freepool.json'))) {
    const saved = JSON.parse(fs.readFileSync(path.join(TMP, 'freepool.json'), 'utf8'));
    t('落盘含 channels', !!saved.channels && Object.keys(saved.channels).length > 0, Object.keys(saved.channels || {}).length);
    t('落盘含 config', !!saved.config);
  }

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  process.exit(fail ? 1 : 0);
})();
