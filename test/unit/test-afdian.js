'use strict';
// 爱发电对接测试：webhook / API 签名 / 幂等 / 授权时长 / 退款 / 手动授予
process.env.MOSS_CHAT_DATA = require('path').join(require('os').tmpdir(), 'moss-afdian-test-' + Date.now());
require('fs').mkdirSync(process.env.MOSS_CHAT_DATA, { recursive: true });
const http = require('http');
const crypto = require('crypto');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 220); } catch { return String(x); } })()); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// mock 爱发电 API
let lastReq = null;
const srv = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => {
    lastReq = JSON.parse(b);
    res.setHeader('Content-Type', 'application/json');
    // 校验 sign 是否正确（用已知 token 复算）
    const expect = crypto.createHash('sha256')
      .update('test-token' + 'params' + lastReq.params + 'ts' + lastReq.ts + 'user_id' + lastReq.user_id)
      .digest('hex');
    if (lastReq.sign !== expect) return res.end(JSON.stringify({ ec: 400, em: 'sign 错误' }));
    const page = JSON.parse(lastReq.params).page;
    const list = page === 1
      ? [
        { out_trade_no: 'A1', user_id: 'u_alice', plan_id: 'p1', month: 1, total_amount: '5.00', status: 2 },
        { out_trade_no: 'A2', user_id: 'u_bob', plan_id: 'p1', month: 3, total_amount: '15.00', status: 2 },
        { out_trade_no: 'A3', user_id: 'u_carol', plan_id: 'p1', month: 1, total_amount: '5.00', status: 3 },
      ]
      : [];
    res.end(JSON.stringify({ ec: 200, em: '', data: { list, page, total_page: 1 } }));
  });
});

(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  // 把 API 指到 mock（覆盖模块内的常量）
  process.env.AFDIAN_USER_ID = 'test-user';
  process.env.AFDIAN_TOKEN = 'test-token';
  const A = require('../../lib/afdian');
  // 用 monkey-patch 把 fetch 指向 mock
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, opt) => realFetch(String(url).replace(/https:\/\/afdian\.(net|com)\/api\/open/, `http://127.0.0.1:${port}`), opt);

  console.log('【1】配置检测');
  t('已配置', A.configured() === true);
  const st0 = await A.status();
  t('status 脱敏 user', st0.apiUser.endsWith('…') && !st0.apiUser.includes('test-user'), st0.apiUser);
  t('初始无授权', st0.total === 0 && st0.active === 0);

  console.log('【2】Webhook：已支付订单授予');
  let r = await A.handleWebhook({
    ec: 200, em: 'ok',
    data: { type: 'order', order: { out_trade_no: 'W1', user_id: 'u_alice', plan_id: 'p1', month: 1, total_amount: '5.00', status: 2 } },
  });
  t('返回 ec=200', r.ec === 200, r);
  t('已授予', r.handled?.granted === true, r.handled);
  let c = await A.check('u_alice');
  t('u_alice 是 PRO', c.pro === true && !!c.until);
  const days = Math.round((Date.parse(c.until) - Date.now()) / 86400000);
  t('时长约 30 天', days >= 29 && days <= 30, days);

  console.log('【3】Webhook：幂等');
  r = await A.handleWebhook({
    ec: 200, data: { type: 'order', order: { out_trade_no: 'W1', user_id: 'u_alice', month: 1, status: 2 } },
  });
  t('同订单号不重复授予', r.handled?.dup === true, r.handled);
  c = await A.check('u_alice');
  const days2 = Math.round((Date.parse(c.until) - Date.now()) / 86400000);
  t('到期时间没被延长', days2 === days, { days, days2 });

  console.log('【4】Webhook：未支付 / 退款不授予');
  for (const [no, status, uid] of [['W2', 1, 'u_x'], ['W3', 3, 'u_y'], ['W4', 4, 'u_z']]) {
    r = await A.handleWebhook({ ec: 200, data: { type: 'order', order: { out_trade_no: no, user_id: uid, month: 1, status } } });
    t(`status=${status} 不授予`, r.ec === 200 && r.handled?.granted === false, r.handled);
    t(`status=${status} 未产生授权`, (await A.check(uid)).pro === false);
  }

  console.log('【5】Webhook：非订单 / 非法请求仍回 200');
  t('非订单类型', (await A.handleWebhook({ ec: 200, data: { type: 'other' } })).ec === 200);
  t('ec 不是 200', (await A.handleWebhook({ ec: 500 })).ec === 200);
  t('空 body', (await A.handleWebhook(null)).ec === 200);

  console.log('【6】Webhook：token 校验');
  process.env.AFDIAN_WEBHOOK_TOKEN = 'wh-secret';
  r = await A.handleWebhook({ ec: 200, data: { type: 'order', order: { out_trade_no: 'W5', user_id: 'u_q', status: 2 } } }, { 'x-afdian-token': 'wrong' });
  t('错 token → 403', r.ec === 403, r);
  r = await A.handleWebhook({ ec: 200, data: { type: 'order', order: { out_trade_no: 'W5', user_id: 'u_q', status: 2 } } }, { 'x-afdian-token': 'wh-secret' });
  t('对 token → 200 且授予', r.ec === 200 && r.handled?.granted === true, r.handled);
  process.env.AFDIAN_WEBHOOK_TOKEN = '';

  console.log('【7】API：签名 + 查询 + 对账');
  const d = await A.queryOrders({ page: 1 });
  t('API 返回列表', Array.isArray(d.list) && d.list.length === 3);
  t('请求带正确 sign', !!lastReq.sign && lastReq.user_id === 'test-user', lastReq);
  const sy = await A.sync({ pages: 2 });
  t('对账拉取 3 单', sy.fetched === 3, sy);
  t('授予 2 单（已支付）', sy.granted === 2, sy);
  t('跳过 1 单（退款）', sy.skipped === 1, sy);
  t('bob 3 个月', (await A.check('u_bob')).pro === true);
  const bd = Math.round((Date.parse((await A.check('u_bob')).until) - Date.now()) / 86400000);
  t('bob 约 90 天', bd >= 89 && bd <= 91, bd);
  t('carol 退款无授权', (await A.check('u_carol')).pro === false);

  console.log('【8】续费累加');
  // alice 此时已有：W1(1月) + 同步来的 A1(1月) = 60 天；再买 2 月 → 120 天
  await A.handleWebhook({ ec: 200, data: { type: 'order', order: { out_trade_no: 'W6', user_id: 'u_alice', month: 2, status: 2 } } });
  const c2 = await A.check('u_alice');
  const d3 = Math.round((Date.parse(c2.until) - Date.now()) / 86400000);
  t('续费后约 120 天（30+30+60）', d3 >= 119 && d3 <= 121, d3);
  t('订单累计 3 笔', c2.orders.length === 3, c2.orders);

  console.log('【9】手动授予 / 撤销');
  await A.grant('u_manual', 2);
  const m = await A.check('u_manual');
  t('手动授予生效', m.pro === true);
  const md = Math.round((Date.parse(m.until) - Date.now()) / 86400000);
  t('手动授予 60 天', md >= 59 && md <= 61, md);
  await A.revoke('u_manual');
  t('撤销后失效', (await A.check('u_manual')).pro === false);

  console.log('【10】金额换算时长');
  t('month=0 按金额 10 元 → 2 月', A.monthsOf({ month: 0, total_amount: '10.00' }, 5) === 2);
  t('month=0 金额 3 元 → 至少 1 月', A.monthsOf({ month: 0, total_amount: '3.00' }, 5) === 1);
  t('month=6 优先用月数', A.monthsOf({ month: 6, total_amount: '999' }, 5) === 6);

  console.log('【11】列表与统计');
  const all = await A.list();
  t('列表含多个用户', all.length >= 3, all.length);
  t('按到期时间排序', all[0].until >= all[all.length - 1].until);
  const st1 = await A.status();
  t('统计 active 数', st1.active >= 3, st1.active);

  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  globalThis.fetch = realFetch;
  srv.close();
  await sleep(300);
  require('fs').rmSync(process.env.MOSS_CHAT_DATA, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
