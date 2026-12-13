'use strict';
/**
 * Afdian —— 爱发电对接（PRO 解锁）
 *
 * 双通道：
 *   Webhook  爱发电在有订单时主动 POST 到我们。只校验并记录，不做重活。
 *   API      我们主动查历史订单（用 token + sign），用于对账与补单。
 *
 * 授权模型：
 *   一笔「已支付」的订单 → 按 plan_id 或金额映射到时长（月）→
 *   写进 data/pro-licenses.json：{ [userId]: { until, orders:[...], source } }
 *
 * 安全：
 *   - token / user_id 只从环境变量读，绝不落盘到 data/
 *   - webhook 可选校验 token（AFDIAN_WEBHOOK_TOKEN）
 *   - 幂等：同一 out_trade_no 只记一次
 *   - 状态码 2 才是已支付；其余只记录不授权
 *
 * 爱发电订单字段（status）：
 *   1 未支付  2 已支付  3 已退款  4 已关闭
 */

const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

let DATA_DIR = process.env.MOSS_CHAT_DATA ? path.resolve(process.env.MOSS_CHAT_DATA) : path.resolve(__dirname, '..', 'data');
function setDataDir(dir) { DATA_DIR = dir; }

const LICENSE_FILE = () => path.join(DATA_DIR, 'pro-licenses.json');
const ORDER_LOG = () => path.join(DATA_DIR, 'afdian-orders.json');

// 爱发电主域名：afdian.com 可直连；afdian.net 在部分网络被重置，故默认用 .com。
// 可用 AFDIAN_API_BASE 覆盖。
const API_BASE = () => process.env.AFDIAN_API_BASE || 'https://afdian.com/api/open';
const STATUS = { 1: 'unpaid', 2: 'paid', 3: 'refunded', 4: 'closed' };

function cfg() {
  return {
    userId: process.env.AFDIAN_USER_ID || '',
    token: process.env.AFDIAN_TOKEN || '',
    webhookToken: process.env.AFDIAN_WEBHOOK_TOKEN || '',
  };
}

function configured() {
  const c = cfg();
  return !!(c.userId && c.token);
}

// ───────────────────────── 存储 ─────────────────────────

let cache = null;
async function loadLicenses() {
  if (cache) return cache;
  try { cache = JSON.parse(await fsp.readFile(LICENSE_FILE(), 'utf8')); } catch { cache = {}; }
  return cache;
}
async function saveLicenses() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const tmp = LICENSE_FILE() + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 10) + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(cache, null, 2), 'utf8');
  await fsp.rename(tmp, LICENSE_FILE());
}

let orderCache = null;
async function loadOrders() {
  if (orderCache) return orderCache;
  try { orderCache = JSON.parse(await fsp.readFile(ORDER_LOG(), 'utf8')); } catch { orderCache = { orders: {} }; }
  if (!orderCache.orders) orderCache.orders = {};
  return orderCache;
}
async function saveOrders() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const tmp = ORDER_LOG() + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 10) + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(orderCache, null, 2), 'utf8');
  await fsp.rename(tmp, ORDER_LOG());
}

// ───────────────────────── 授权计算 ─────────────────────────

/**
 * 订单 → 时长（天）。
 * 优先按月数（month），否则按金额映射（默认 5 元/月，可在 settings 覆盖）。
 */
function monthsOf(order, pricePerMonth = 5) {
  const m = Number(order.month);
  if (m > 0) return m;
  const amt = Number(order.total_amount || order.show_amount || 0);
  if (amt > 0) return Math.max(1, Math.floor(amt / pricePerMonth));
  return 1;
}

/**
 * 记录一笔订单并（如果是已支付）延长授权。
 * @returns {{ok:boolean, granted?:boolean, until?:string, reason?:string, dup?:boolean}}
 */
async function applyOrder(order, meta = {}) {
  if (!order || !order.out_trade_no) return { ok: false, reason: '缺少订单号' };
  const lic = await loadLicenses();
  const ords = await loadOrders();

  // 幂等：同一订单号只处理一次
  if (ords.orders[order.out_trade_no]) {
    return { ok: true, dup: true, reason: '订单已处理过' };
  }

  const st = STATUS[order.status] || 'unknown';
  ords.orders[order.out_trade_no] = {
    outTradeNo: order.out_trade_no,
    userId: order.user_id,
    planId: order.plan_id,
    month: order.month,
    amount: order.total_amount,
    status: st,
    at: new Date().toISOString(),
    source: meta.source || 'webhook',
    raw: meta.keepRaw ? order : undefined,
  };

  if (st !== 'paid') {
    await saveOrders();
    return { ok: true, granted: false, reason: `订单状态为 ${st}，不授予` };
  }

  // 授予：以「现在」或「已有到期时间」为起点延长
  const uid = order.user_id;
  const now = Date.now();
  const cur = lic[uid] || { until: null, orders: [], since: new Date().toISOString() };
  const base = cur.until && Date.parse(cur.until) > now ? Date.parse(cur.until) : now;
  const months = monthsOf(order, meta.pricePerMonth);
  const until = new Date(base + months * 30 * 24 * 3600 * 1000);

  cur.until = until.toISOString();
  cur.orders = [...new Set([...(cur.orders || []), order.out_trade_no])];
  cur.lastPlanId = order.plan_id || cur.lastPlanId || '';
  cur.updatedAt = new Date().toISOString();
  lic[uid] = cur;

  await saveOrders();
  await saveLicenses();
  return { ok: true, granted: true, until: cur.until, months, userId: uid };
}

/** 查某人是否有有效 PRO */
async function check(afdianUserId) {
  if (!afdianUserId) return { pro: false };
  const lic = await loadLicenses();
  const l = lic[afdianUserId];
  if (!l || !l.until) return { pro: false };
  const pro = Date.parse(l.until) > Date.now();
  return { pro, until: l.until, orders: l.orders || [] };
}

/** 列出所有授权（后台用） */
async function list() {
  const lic = await loadLicenses();
  const now = Date.now();
  return Object.entries(lic).map(([userId, v]) => ({
    userId,
    until: v.until,
    active: v.until ? Date.parse(v.until) > now : false,
    orders: (v.orders || []).length,
    since: v.since,
    lastPlanId: v.lastPlanId,
  })).sort((a, b) => String(b.until).localeCompare(String(a.until)));
}

/** 手动授予/撤销（后台管理用） */
async function grant(afdianUserId, months = 1) {
  const lic = await loadLicenses();
  const now = Date.now();
  const cur = lic[afdianUserId] || { orders: [], since: new Date().toISOString() };
  const base = cur.until && Date.parse(cur.until) > now ? Date.parse(cur.until) : now;
  cur.until = new Date(base + months * 30 * 24 * 3600 * 1000).toISOString();
  cur.updatedAt = new Date().toISOString();
  cur.manual = true;
  lic[afdianUserId] = cur;
  await saveLicenses();
  return { ok: true, until: cur.until };
}
async function revoke(afdianUserId) {
  const lic = await loadLicenses();
  delete lic[afdianUserId];
  await saveLicenses();
  return { ok: true };
}

// ───────────────────────── Webhook ─────────────────────────

/**
 * 处理爱发电 webhook 请求体。
 * 必须返回 { ec: 200 }，否则爱发电认为失败并重试。
 * @param {object} body  请求体
 * @param {object} headers
 * @returns {Promise<{ec:number, em:string, handled?:object}>}
 */
async function handleWebhook(body, headers = {}) {
  const c = cfg();
  // 可选 token 校验（爱发电支持在 URL 带 token 或 header）
  // 注意：配了 token 就必须校验，「没带」不能当作通过——
  // 否则任何人 POST 一个假订单就能给自己开 PRO。
  if (c.webhookToken) {
    const got = String(headers['x-afdian-token'] || headers['afdian-token'] || '').trim();
    if (!got) {
      return { ec: 403, em: '缺少 token' };
    }
    // 定长比较，避免时序侧信道
    const a = Buffer.from(got);
    const b = Buffer.from(String(c.webhookToken));
    const same = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!same) {
      return { ec: 403, em: 'token 不匹配' };
    }
  }
  if (!body || body.ec !== 200) {
    return { ec: 200, em: 'ok' };   // 不是订单通知也回 200，避免无谓重试
  }
  const d = body.data || {};
  if (d.type !== 'order' || !d.order) {
    return { ec: 200, em: 'ok' };
  }
  try {
    const r = await applyOrder(d.order, { source: 'webhook' });
    return { ec: 200, em: 'ok', handled: r };
  } catch (e) {
    // 内部错误也要回 200？不。回 500 让爱发电重试，但先记录
    return { ec: 500, em: e.message };
  }
}

// ───────────────────────── API ─────────────────────────

/** 生成 sign：sha256(token + "params" + params + "ts" + ts + "user_id" + userId) */
function sign(params, ts, userId, token) {
  const s = token + 'params' + params + 'ts' + ts + 'user_id' + userId;
  return crypto.createHash('sha256').update(s).digest('hex');
}

/**
 * 查订单（主动）。
 * @param {{page?:number, perPage?:number}} opts
 */
async function queryOrders(opts = {}) {
  const c = cfg();
  if (!c.userId || !c.token) throw Object.assign(new Error('未配置 AFDIAN_USER_ID / AFDIAN_TOKEN'), { status: 400 });
  const ts = Math.floor(Date.now() / 1000);
  const params = JSON.stringify({ page: opts.page || 1, per_page: Math.min(opts.perPage || 50, 100) });
  const body = {
    user_id: c.userId,
    params,
    ts,
    sign: sign(params, ts, c.userId, c.token),
  };
  const r = await fetch(API_BASE() + '/query-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error('爱发电 API HTTP ' + r.status);
  const j = await r.json();
  if (j.ec !== 200) {
    // 400005 = sign 校验失败。爱发电的 kv_string 里不含 token，
    // 说明签名算法与文档描述可能有出入；webhook 通道不受影响。
    const hint = j.ec === 400005
      ? '（签名校验失败。webhook 通道不受影响，可继续用它接收订单；若要用 API 对账，请核对 AFDIAN_TOKEN 是否为「API Key」而非「Webhook Token」）'
      : '';
    throw new Error(`爱发电 API 错误 ${j.ec}：${j.em || ''}${hint}`);
  }
  return j.data || {};
}

/**
 * 拉取历史订单并对账（补上 webhook 漏掉的）。
 * @returns {{fetched:number, granted:number, skipped:number, dup:number}}
 */
async function sync(opts = {}) {
  const out = { fetched: 0, granted: 0, skipped: 0, dup: 0 };
  const pages = opts.pages || 3;
  for (let p = 1; p <= pages; p++) {
    let d;
    try { d = await queryOrders({ page: p, perPage: opts.perPage || 50 }); }
    catch (e) { if (p === 1) throw e; break; }
    const list = d.list || [];
    out.fetched += list.length;
    for (const o of list) {
      const r = await applyOrder(o, { source: 'api' });
      if (r.dup) out.dup++;
      else if (r.granted) out.granted++;
      else out.skipped++;
    }
    if (list.length < (opts.perPage || 50)) break;   // 最后一页
  }
  return out;
}

/** 状态摘要（后台展示） */
async function status() {
  const c = cfg();
  const lic = await list();
  return {
    configured: configured(),
    hasWebhookToken: !!c.webhookToken,
    apiUser: c.userId ? c.userId.slice(0, 6) + '…' : '',
    licenses: lic,
    active: lic.filter((x) => x.active).length,
    total: lic.length,
  };
}

module.exports = {
  setDataDir, configured, status, check, list, grant, revoke,
  applyOrder, handleWebhook, queryOrders, sync, monthsOf,
  loadLicenses, loadOrders,
};
