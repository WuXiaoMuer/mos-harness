'use strict';
/**
 * Captcha —— 图形验证码（零依赖，SVG 输出）
 *
 * 设计：
 *   - 服务端生成字符 + 随机干扰，把答案存内存（带 TTL 和一次性）
 *   - 返回 SVG 给前端，SVG 里的字符做了随机旋转/位移/噪点，
 *     但不是"图片像素级"防 OCR——目标是挡住脚本暴力尝试，不是挡住专业 OCR
 *   - 一次性：校验后立即失效，无论对错
 *   - 限频：同一 IP 每分钟最多取 20 个验证码，防止刷接口
 *
 * 为什么用 SVG 而不是 PNG：
 *   零依赖。不需要 canvas / sharp。浏览器直接渲染。
 *   字符用 <text> 输出，但叠加了随机旋转、位置抖动、干扰线、噪点，
 *   简单正则抠文本能拿到，但配合"一次性 + 限频 + 登录失败限流"，
 *   暴力破解成本已经很高。
 */

const crypto = require('crypto');

const TTL_MS = 3 * 60 * 1000;        // 3 分钟有效
const MAX_ISSUE_PER_MIN = 20;         // 每 IP 每分钟最多取 20 个
const LEN = 5;                        // 字符数

// 去掉易混字符：0/O、1/I/l、2/Z、5/S
const CHARS = 'ABCDEFGHJKLMNPQRTUVWXY346789';

const store = new Map();   // id -> { answer, expiresAt, ip }
const issueLog = new Map(); // ip -> [timestamps]

function sweep() {
  const now = Date.now();
  for (const [k, v] of store) if (v.expiresAt < now) store.delete(k);
  for (const [ip, arr] of issueLog) {
    const keep = arr.filter((t) => now - t < 60000);
    if (keep.length) issueLog.set(ip, keep); else issueLog.delete(ip);
  }
}

function rateOk(ip) {
  const now = Date.now();
  const arr = (issueLog.get(ip) || []).filter((t) => now - t < 60000);
  if (arr.length >= MAX_ISSUE_PER_MIN) return false;
  arr.push(now);
  issueLog.set(ip, arr);
  return true;
}

function pick(n) {
  const out = [];
  const bytes = crypto.randomBytes(n * 2);
  for (let i = 0; i < n; i++) out.push(CHARS[bytes[i] % CHARS.length]);
  return out.join('');
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * 生成一个验证码。
 * @param {string} ip
 * @returns {{ok:boolean, id?:string, svg?:string, expiresIn?:number, error?:string}}
 */
function issue(ip = '') {
  sweep();
  if (!rateOk(ip)) {
    return { ok: false, error: '验证码请求过于频繁，请稍后再试' };
  }
  const answer = pick(LEN);
  const id = crypto.randomBytes(12).toString('hex');
  store.set(id, { answer, expiresAt: Date.now() + TTL_MS, ip });

  const W = 160, H = 48;
  const rnd = (a, b) => a + Math.random() * (b - a);

  // 背景
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="验证码">`,
    `<rect width="${W}" height="${H}" fill="#0b1015"/>`,
  ];
  // 干扰线
  for (let i = 0; i < 4; i++) {
    parts.push(`<line x1="${rnd(0, W).toFixed(1)}" y1="${rnd(0, H).toFixed(1)}" x2="${rnd(0, W).toFixed(1)}" y2="${rnd(0, H).toFixed(1)}" stroke="hsl(${rnd(180, 220).toFixed(0)},60%,${rnd(28, 42).toFixed(0)}%)" stroke-width="1" opacity=".55"/>`);
  }
  // 噪点
  for (let i = 0; i < 26; i++) {
    parts.push(`<circle cx="${rnd(0, W).toFixed(1)}" cy="${rnd(0, H).toFixed(1)}" r="${rnd(0.5, 1.4).toFixed(1)}" fill="hsl(${rnd(30, 50).toFixed(0)},70%,55%)" opacity=".35"/>`);
  }
  // 字符
  const step = (W - 24) / LEN;
  for (let i = 0; i < LEN; i++) {
    const ch = answer[i];
    const x = 16 + i * step + rnd(-3, 3);
    const y = H / 2 + rnd(-5, 5);
    const rot = rnd(-22, 22).toFixed(1);
    const size = rnd(22, 27).toFixed(1);
    const hue = rnd(28, 48).toFixed(0);      // 琥珀色系，与 UI 一致
    parts.push(`<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-family="monospace" font-size="${size}" font-weight="700" fill="hsl(${hue},85%,62%)" transform="rotate(${rot} ${x.toFixed(1)} ${y.toFixed(1)})" opacity=".95">${esc(ch)}</text>`);
  }
  // 覆盖一层细横线，打断字符轮廓
  for (let i = 0; i < 3; i++) {
    const y = rnd(8, H - 8).toFixed(1);
    parts.push(`<line x1="0" y1="${y}" x2="${W}" y2="${y}" stroke="#5cc8ff" stroke-width="0.6" opacity=".22"/>`);
  }
  parts.push('</svg>');

  return { ok: true, id, svg: parts.join(''), expiresIn: TTL_MS };
}

/**
 * 校验。无论对错都消耗掉该 id（一次性）。
 * @returns {{ok:boolean, error?:string}}
 */
function verify(id, input) {
  sweep();
  if (!id || typeof id !== 'string') return { ok: false, error: '缺少验证码 id' };
  const rec = store.get(id);
  if (!rec) return { ok: false, error: '验证码已失效，请刷新' };
  store.delete(id);                       // 一次性
  if (rec.expiresAt < Date.now()) return { ok: false, error: '验证码已过期，请刷新' };
  const got = String(input || '').trim().toUpperCase();
  if (!got) return { ok: false, error: '请输入验证码' };
  // 常量时间比较，避免时序侧信道（长度不同直接失败）
  const a = Buffer.from(rec.answer);
  const b = Buffer.from(got);
  if (a.length !== b.length) return { ok: false, error: '验证码不正确' };
  const same = crypto.timingSafeEqual(a, b);
  return same ? { ok: true } : { ok: false, error: '验证码不正确' };
}

/** 统计（给后台看） */
function stats() {
  sweep();
  return { pending: store.size, ips: issueLog.size, ttlMs: TTL_MS, maxPerMin: MAX_ISSUE_PER_MIN };
}

module.exports = { issue, verify, stats, TTL_MS, MAX_ISSUE_PER_MIN };
