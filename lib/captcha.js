'use strict';
/**
 * Captcha —— 图形验证码（零依赖，SVG 输出）
 *
 * 设计：
 *   - 服务端生成字符 + 随机干扰，把答案存内存（带 TTL 和一次性）
 *   - SVG 里的字符用**点阵路径**绘制（<path>），不输出任何 <text>。
 *     这样抓包拿到 SVG 也无法用正则直接读出答案，必须真正做图像识别。
 *   - 一次性：校验后立即失效，无论对错
 *   - 限频：同一 IP 每分钟最多取 20 个验证码，防止刷接口
 *
 * 为什么用点阵而不是 <text>：
 *   <text> 会把明文写进响应体，一行正则就能抠出来，等于没有验证码。
 *   点阵把字形拆成方块，随机抖动 + 旋转 + 干扰线，肉眼可读、正则读不出。
 *
 * 防 OCR 强度说明：
 *   目标是挡住脚本暴力尝试和低成本爬虫，不是挡住训练过的 CNN。
 *   真正的强度来自"一次性 + IP 限频 + 登录失败锁定"三层叠加。
 */

const crypto = require('crypto');

const TTL_MS = 3 * 60 * 1000;        // 3 分钟有效
const MAX_ISSUE_PER_MIN = 20;         // 每 IP 每分钟最多取 20 个
const LEN = 5;                        // 字符数

// 去掉易混字符：0/O、1/I/l、2/Z、5/S
const CHARS = 'ABCDEFGHJKLMNPQRTUVWXY346789';

// ── 5x7 点阵字模 ──
// 每个字符 7 行 × 5 列，'#' 为亮点。只用大写字母和数字。
const GLYPHS = {
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  B: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
  C: ['.###.', '#...#', '#....', '#....', '#....', '#...#', '.###.'],
  D: ['####.', '#...#', '#...#', '#...#', '#...#', '#...#', '####.'],
  E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  F: ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
  G: ['.###.', '#...#', '#....', '#.###', '#...#', '#...#', '.###.'],
  H: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  J: ['..###', '...#.', '...#.', '...#.', '...#.', '#..#.', '.##..'],
  K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  L: ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
  M: ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#'],
  N: ['#...#', '##..#', '#.#.#', '#..##', '#...#', '#...#', '#...#'],
  P: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  Q: ['.###.', '#...#', '#...#', '#...#', '#.#.#', '#..#.', '.##.#'],
  R: ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
  T: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  U: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  V: ['#...#', '#...#', '#...#', '#...#', '#...#', '.#.#.', '..#..'],
  W: ['#...#', '#...#', '#...#', '#.#.#', '#.#.#', '##.##', '#...#'],
  X: ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
  Y: ['#...#', '#...#', '.#.#.', '..#..', '..#..', '..#..', '..#..'],
  3: ['#####', '....#', '....#', '.###.', '....#', '....#', '#####'],
  4: ['#...#', '#...#', '#...#', '#####', '....#', '....#', '....#'],
  6: ['.###.', '#....', '#....', '####.', '#...#', '#...#', '.###.'],
  7: ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  8: ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  9: ['.###.', '#...#', '#...#', '.####', '....#', '....#', '.###.'],
};

const GW = 5;   // 字模宽
const GH = 7;   // 字模高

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

/** 把一个字符的点阵转成 SVG path 的 d 属性（每个亮点一个小方块） */
function glyphPath(ch, x0, y0, cell) {
  const rows = GLYPHS[ch];
  if (!rows) return '';
  const d = [];
  for (let r = 0; r < GH; r++) {
    const row = rows[r];
    for (let c = 0; c < GW; c++) {
      if (row[c] !== '#') continue;
      const x = x0 + c * cell;
      const y = y0 + r * cell;
      // 用相对简单的矩形，四舍五入到 2 位
      d.push(`M${x.toFixed(1)} ${y.toFixed(1)}h${cell.toFixed(1)}v${cell.toFixed(1)}h-${cell.toFixed(1)}z`);
    }
  }
  return d.join('');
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

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="验证码">`,
    `<rect width="${W}" height="${H}" fill="#0b1015"/>`,
  ];

  // 干扰线（先画，在字符下层）
  for (let i = 0; i < 4; i++) {
    parts.push(`<line x1="${rnd(0, W).toFixed(1)}" y1="${rnd(0, H).toFixed(1)}" x2="${rnd(0, W).toFixed(1)}" y2="${rnd(0, H).toFixed(1)}" stroke="hsl(${rnd(180, 220).toFixed(0)},60%,${rnd(28, 42).toFixed(0)}%)" stroke-width="1" opacity=".55"/>`);
  }

  // 字符：点阵 path，随机旋转 + 抖动 + 每个字符独立色相
  const cell = 3.6;                       // 单元格边长
  const glyphW = GW * cell;               // 18
  const glyphH = GH * cell;               // 25.2
  const step = (W - 24) / LEN;
  for (let i = 0; i < LEN; i++) {
    const ch = answer[i];
    const x = 16 + i * step + rnd(-2.5, 2.5);
    const y = (H - glyphH) / 2 + rnd(-3.5, 3.5);
    const rot = rnd(-20, 20).toFixed(1);
    const cx = (x + glyphW / 2).toFixed(1);
    const cy = (y + glyphH / 2).toFixed(1);
    const hue = rnd(28, 48).toFixed(0);   // 琥珀色系，与 UI 一致
    const d = glyphPath(ch, x, y, cell);
    if (!d) continue;
    parts.push(`<path d="${d}" fill="hsl(${hue},85%,62%)" opacity=".95" transform="rotate(${rot} ${cx} ${cy})"/>`);
  }

  // 噪点（覆盖在字符上，增加分割难度）
  for (let i = 0; i < 26; i++) {
    parts.push(`<circle cx="${rnd(0, W).toFixed(1)}" cy="${rnd(0, H).toFixed(1)}" r="${rnd(0.5, 1.4).toFixed(1)}" fill="hsl(${rnd(30, 50).toFixed(0)},70%,55%)" opacity=".35"/>`);
  }
  // 细横线，打断字符轮廓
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

/**
 * 仅供测试：拿某个 id 的明文答案。
 * 生产路径不导出这个（见 module.exports 的条件），避免被内部误用。
 */
function _answerOf(id) {
  const rec = store.get(id);
  return rec ? rec.answer : null;
}

const EXPORTS = { issue, verify, stats, TTL_MS, MAX_ISSUE_PER_MIN };
if (process.env.MOS_CAPTCHA_TEST === '1') EXPORTS._answerOf = _answerOf;
module.exports = EXPORTS;
