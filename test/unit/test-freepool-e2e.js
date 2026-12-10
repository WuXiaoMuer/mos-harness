'use strict';
// 免费额度池端到端场景：
// 429 自动切换、额度感知排序、慢通道让位、402 长冷却
const path = require('path');
const fs = require('fs');
const os = require('os');

const TMP = path.join(os.tmpdir(), 'mos-fp-e2e-' + process.pid);
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.MOSS_CHAT_DATA = TMP;

const P = require('../../lib/freepool');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : JSON.stringify(x)); };

const mk = (name, model) => ({
  id: name, name, model, baseUrl: 'https://api.' + name + '.com', apiKey: 'k',
  protocol: 'openai-chat', usable: true, free: true,
});

(async () => {
  await P.load();
  const A = mk('openrouter', 'or-free');
  const B = mk('zhipu', 'glm-flash');
  const C = mk('gemini', 'gemini-flash');
  const pool = [A, B, C];

  console.log('=== 场景：主通道 429，自动切换 ===');
  console.log('1) 初始 pick');
  const p1 = await P.pick(pool);
  t('挑出通道', !!p1, p1?.name);
  console.log('   ->', p1.name);

  console.log('\n2) 模拟 A 被限流');
  await P.recordFailure(A, new Error('上游 HTTP 429: free_model_daily_requests limit reached'));
  t('A 进入冷却', P.available(A) === false);
  t('A 评分转负', P.score(A) < 0, P.score(A));

  console.log('\n3) 再 pick，应避开 A');
  const p2 = await P.pick(pool);
  t('切换到其他通道', p2 && p2.id !== A.id, p2?.name);
  console.log('   ->', p2.name);

  console.log('\n4) B 也限流，只剩 C');
  await P.recordFailure(B, new Error('HTTP 429: too many requests'));
  const p3 = await P.pick(pool);
  t('自动切到 C', p3 && p3.id === C.id, p3?.name);
  console.log('   ->', p3.name);

  console.log('\n5) C 也限流，全池不可用');
  await P.recordFailure(C, new Error('HTTP 429: rate limit'));
  const p4 = await P.pick(pool);
  t('全限流时返回 null（让上层报错而不是死等）', p4 === null, p4);

  console.log('\n6) 池子总览');
  const sum = await P.summary(pool);
  t('可用数为 0', sum.available === 0, sum.available);
  t('全部在冷却', sum.cooling === 3, sum.cooling);

  console.log('\n7) 重置后恢复');
  await P.resetAll();
  const p5 = await P.pick(pool);
  t('重置后又能挑出通道', !!p5, p5?.name);

  console.log('\n=== 场景：额度感知排序 ===');
  await P.resetAll();
  for (let i = 0; i < 40; i++) await P.recordSuccess(A, 500, 100);
  for (let i = 0; i < 5; i++) await P.recordSuccess(B, 500, 100);
  A.freeDailyBudget = 50;
  B.freeDailyBudget = 50;
  C.freeDailyBudget = 50;
  const sA = P.score(A), sB = P.score(B), sC = P.score(C);
  console.log(`   分数：A=${sA.toFixed(2)} B=${sB.toFixed(2)} C=${sC.toFixed(2)}`);
  t('额度将尽的通道排最后', sA < sB && sA < sC, { sA, sB, sC });
  t('新通道不被老通道饿死', Math.abs(sB - sC) < 0.5, { sB, sC });
  const p6 = await P.pick(pool);
  t('pick 不会选中额度将尽的 A', p6 && p6.id !== A.id, p6?.name);
  console.log('   ->', p6.name);

  console.log('\n=== 场景：A 额度彻底用完 ===');
  for (let i = 0; i < 10; i++) await P.recordSuccess(A, 500, 100);
  t('用满预算后 A 不可用', P.available(A) === false, P._statOf(P.keyOf(A)).dayCalls);
  const p6b = await P.pick(pool);
  t('pick 自动排除 A', p6b && p6b.id !== A.id, p6b?.name);

  console.log('\n=== 场景：慢通道让位快通道 ===');
  await P.resetAll();
  for (let i = 0; i < 3; i++) await P.recordSuccess(A, 12000, 10);
  for (let i = 0; i < 3; i++) await P.recordSuccess(B, 400, 10);
  const p7 = await P.pick(pool);
  t('优先选低延迟通道', p7 && p7.id === B.id, p7?.name);
  console.log('   ->', p7.name, '(A ~12s, B ~0.4s)');

  console.log('\n=== 场景：402 额度耗尽要等到明天 ===');
  await P.resetAll();
  await P.recordFailure(A, new Error('HTTP 402: insufficient credits'));
  const cd = P._statOf(P.keyOf(A)).cooldownUntil - Date.now();
  t('402 冷却超过 5 小时', cd > 5 * 3600 * 1000, Math.round(cd / 3600000) + 'h');
  const p8 = await P.pick(pool);
  t('自动避开 402 通道', p8 && p8.id !== A.id, p8?.name);

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  process.exit(fail ? 1 : 0);
})();
