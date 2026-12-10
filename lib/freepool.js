'use strict';
/**
 * FreePool —— 免费额度聚合网关
 *
 * 解决的问题：
 *   免费模型（OpenRouter :free、智谱 Flash、Gemini 免费档等）都有严格额度，
 *   单靠一个源必然中途 429。但把多个源放进一个池子里，按"健康度"调度，
 *   就能把零散额度拼成一条基本连续的通道。
 *
 * 核心机制：
 *   1. 健康度打分：每个通道维护 success/fail/429 计数和冷却时间
 *   2. 额度感知排序：可用额度多、延迟低、错误少的优先
 *   3. 429 冷却：被限流的通道进入指数退避，不再继续撞
 *   4. 日额度预算：按通道记录当天用量，接近上限就降权
 *   5. 熔断：连续失败 N 次直接踢出池子一段时间
 *
 * 不依赖任何外部服务，纯内存 + 可选落盘。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.MOSS_CHAT_DATA ? path.resolve(process.env.MOSS_CHAT_DATA) : path.join(ROOT, 'data');
const FILE = path.join(DATA_DIR, 'freepool.json');

// 通道健康度默认参数
const DEFAULTS = {
  cooldown429Ms: 60 * 1000,        // 429 后基础冷却 1 分钟
  cooldownMaxMs: 30 * 60 * 1000,   // 指数退避上限 30 分钟
  breakerFails: 4,                 // 连续失败 4 次熔断
  breakerMs: 10 * 60 * 1000,       // 熔断 10 分钟
  dailyBudget: 0,                  // 0 = 不限制（用上游自己的额度）
  latencyWeight: 0.3,              // 延迟在打分里的权重
  failWeight: 2.0,                 // 失败权重
  quotaWeight: 1.5,                // 剩余额度权重
};

/** 单个通道的健康状态 */
function blankStat() {
  return {
    success: 0,
    fail: 0,
    r429: 0,
    r402: 0,
    consecutiveFails: 0,
    cooldownUntil: 0,       // 冷却到这个时间戳
    breakerUntil: 0,        // 熔断到这个时间戳
    avgLatencyMs: 0,        // 指数滑动平均
    samples: 0,
    dayKey: '',             // YYYY-MM-DD
    dayCalls: 0,
    dayTokens: 0,
    lastError: '',
    lastUsedAt: 0,
  };
}

let state = null;   // { channels: { key: stat }, config: {...} }
let loading = null;
let dirty = false;
let flushTimer = null;

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function keyOf(cfg) {
  return `${cfg.baseUrl || ''}|${cfg.model || ''}`;
}

async function load() {
  if (state) return state;
  if (loading) return loading;
  loading = (async () => {
    let raw = null;
    try { raw = await fs.promises.readFile(FILE, 'utf8'); } catch { /* 首次运行 */ }
    let parsed = {};
    if (raw) {
      try { parsed = JSON.parse(raw); } catch { parsed = {}; }
    }
    state = {
      channels: parsed.channels && typeof parsed.channels === 'object' ? parsed.channels : {},
      config: { ...DEFAULTS, ...(parsed.config || {}) },
      savedAt: parsed.savedAt || 0,
    };
    return state;
  })().finally(() => { loading = null; });
  return loading;
}

function scheduleFlush() {
  dirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(async () => {
    flushTimer = null;
    if (!dirty || !state) return;
    dirty = false;
    try {
      await fs.promises.mkdir(DATA_DIR, { recursive: true });
      state.savedAt = Date.now();
      await fs.promises.writeFile(FILE, JSON.stringify(state, null, 2), 'utf8');
    } catch { /* 落盘失败不影响内存调度 */ }
  }, 3000);
  if (flushTimer.unref) flushTimer.unref();
}

/**
 * 取通道状态，顺手做跨天重置。
 * 接受配置对象或已经算好的 key 字符串 —— 两种都支持，
 * 否则调用方传对象时会被当成 '[object Object]' 建出一条假记录。
 */
function statOf(cfgOrKey) {
  const key = typeof cfgOrKey === 'string' ? cfgOrKey : keyOf(cfgOrKey);
  const s = state.channels[key] || (state.channels[key] = blankStat());
  const tk = todayKey();
  if (s.dayKey !== tk) {
    s.dayKey = tk;
    s.dayCalls = 0;
    s.dayTokens = 0;
    // 跨天时清掉 402（额度可能已恢复）
    s.r402 = 0;
    s.consecutiveFails = 0;
    s.breakerUntil = 0;
    s.cooldownUntil = 0;
  }
  return s;
}

/**
 * 通道当前是否可用。
 * 除了健康度，还要过基本门槛：没 Key、被禁用、realtime 协议都算不可用，
 * 否则后台会显示"可用 8"但实际一个都调不通，误导人。
 */
function available(cfg, now = Date.now()) {
  if (!cfg) return false;
  if (cfg.usable === false) return false;
  // opencode 走本机 CLI，不需要 Key
  if (cfg.protocol !== 'opencode' && !cfg.apiKey) return false;
  if (cfg.protocol === 'realtime') return false;
  const s = statOf(keyOf(cfg));
  if (s.breakerUntil > now) return false;
  if (s.cooldownUntil > now) return false;
  const budget = Number(cfg.freeDailyBudget ?? state.config.dailyBudget ?? 0);
  if (budget > 0 && s.dayCalls >= budget) return false;
  return true;
}

/**
 * 健康度打分：越高越优先。
 *
 * 排序意图（免费额度场景下最要紧的是"别把还有额度的通道饿死"）：
 *   1. 剩余额度权重最高 —— 额度是硬约束，用完就是彻底没得用
 *   2. 成功率次之 —— 但有置信度折扣，只成功过 1 次的通道不该压过成功 40 次的
 *   3. 延迟最低权重 —— 影响体验但不影响可用性
 *
 * 没测过的通道给"中性偏乐观"的先验：成功率按 0.75 起，
 * 这样新加入池子的免费通道有机会被试用，而不是被老通道永久挤占。
 */
function score(cfg, now = Date.now()) {
  const s = statOf(keyOf(cfg));
  const cfgp = state.config;

  if (s.breakerUntil > now) return -1000;
  if (s.cooldownUntil > now) {
    // 冷却中给一个随时间回升的负分，避免完全饿死
    const remain = (s.cooldownUntil - now) / 1000;
    return -100 - Math.min(remain, 100);
  }

  const total = s.success + s.fail;
  // 先验 0.75，样本越多越靠近真实成功率（贝叶斯式收缩）
  const PRIOR_RATE = 0.75;
  const PRIOR_WEIGHT = 2;
  const successRate = total
    ? (s.success + PRIOR_RATE * PRIOR_WEIGHT) / (total + PRIOR_WEIGHT)
    : PRIOR_RATE;

  // 延迟分：1s 内满分，30s 归零；没测过按中性 0.5
  const lat = s.avgLatencyMs;
  const latScore = lat > 0 ? Math.max(0, 1 - Math.min(lat, 30000) / 30000) : 0.5;

  // 额度分：用掉越多分越低
  const budget = Number(cfg.freeDailyBudget ?? cfgp.dailyBudget ?? 0);
  let quotaScore = 1;
  if (budget > 0) {
    quotaScore = Math.max(0, 1 - s.dayCalls / budget);
  } else {
    // 没设预算时，用历史 429 次数粗略降权
    quotaScore = Math.max(0, 1 - Math.min(s.r429, 10) / 10);
  }

  return successRate * 1.0
    + latScore * cfgp.latencyWeight
    + quotaScore * cfgp.quotaWeight
    - (s.consecutiveFails * cfgp.failWeight) / 10;
}

/**
 * 从候选里挑一个最优通道。
 * @param {Array} configs 全部模型配置
 * @param {object} opts { exclude: Set, requireTools, now }
 */
async function pick(configs, opts = {}) {
  await load();
  const now = opts.now || Date.now();
  const exclude = opts.exclude || new Set();

  const candidates = (configs || []).filter((c) => {
    if (!c || c.usable === false) return false;
    if (c.protocol === 'realtime') return false;
    if (c.protocol !== 'opencode' && !c.apiKey) return false;
    const k = keyOf(c);
    if (exclude.has(k)) return false;
    return available(c, now);
  });

  if (!candidates.length) return null;

  const scored = candidates.map((c) => ({ cfg: c, score: score(c, now) }));
  scored.sort((a, b) => b.score - a.score);
  return scored[0].cfg;
}

/** 记录一次成功 */
async function recordSuccess(cfg, latencyMs = 0, tokens = 0) {
  await load();
  const s = statOf(keyOf(cfg));
  s.success++;
  s.consecutiveFails = 0;
  s.dayCalls++;
  s.dayTokens += Number(tokens) || 0;
  s.lastUsedAt = Date.now();
  s.lastError = '';
  // 指数滑动平均延迟
  const a = s.samples < 5 ? 0.5 : 0.2;
  s.avgLatencyMs = s.samples ? Math.round(s.avgLatencyMs * (1 - a) + latencyMs * a) : Math.round(latencyMs);
  s.samples = Math.min(s.samples + 1, 100);
  scheduleFlush();
  return s;
}

/** 记录一次失败，按状态码做不同处理 */
async function recordFailure(cfg, err) {
  await load();
  const s = statOf(keyOf(cfg));
  const now = Date.now();
  s.fail++;
  s.consecutiveFails++;
  s.lastUsedAt = now;
  s.lastError = String(err?.message || err || '').slice(0, 200);

  const msg = String(err?.message || err || '');
  const status = Number((/HTTP (\d{3})/.exec(msg) || [])[1] || 0);
  const cfgp = state.config;

  if (status === 429) {
    s.r429++;
    // 指数退避：1min, 2min, 4min ... 上限 cooldownMaxMs
    const factor = Math.min(2 ** Math.min(s.r429 - 1, 5), cfgp.cooldownMaxMs / cfgp.cooldown429Ms);
    s.cooldownUntil = now + Math.min(cfgp.cooldown429Ms * factor, cfgp.cooldownMaxMs);
  } else if (status === 402) {
    s.r402++;
    // 额度不足：冷却到明天（跨天重置）
    s.cooldownUntil = now + 6 * 60 * 60 * 1000;
  } else if (status === 401 || status === 403) {
    // key 失效：长时间踢出
    s.cooldownUntil = now + 60 * 60 * 1000;
  } else if (status >= 500 || status === 0) {
    s.cooldownUntil = now + Math.min(30 * 1000 * s.consecutiveFails, 5 * 60 * 1000);
  }

  // 熔断
  if (s.consecutiveFails >= cfgp.breakerFails) {
    s.breakerUntil = now + cfgp.breakerMs;
    s.consecutiveFails = 0;
  }

  scheduleFlush();
  return s;
}

/** 通道快照，给后台页面看 */
async function snapshot(configs) {
  await load();
  const now = Date.now();
  return (configs || [])
    // realtime 走 WebSocket，不参与 HTTP 调度，不列进池子
    .filter((c) => c && c.protocol !== 'realtime')
    .map((c) => {
    const k = keyOf(c);
    const s = statOf(c);
    return {
      key: k,
      name: c.name || '',
      model: c.model || '',
      baseUrl: c.baseUrl || '',
      free: !!c.free,
      available: available(c, now),
      score: Math.round(score(c, now) * 100) / 100,
      success: s.success,
      fail: s.fail,
      r429: s.r429,
      r402: s.r402,
      avgLatencyMs: s.avgLatencyMs,
      dayCalls: s.dayCalls,
      dayTokens: s.dayTokens,
      cooldownLeftMs: Math.max(0, s.cooldownUntil - now),
      breakerLeftMs: Math.max(0, s.breakerUntil - now),
      lastError: s.lastError,
      lastUsedAt: s.lastUsedAt,
    };
  }).sort((a, b) => b.score - a.score);
}

/** 手动重置某个通道 */
async function reset(cfgOrKey) {
  await load();
  const k = typeof cfgOrKey === 'string' ? cfgOrKey : keyOf(cfgOrKey);
  state.channels[k] = blankStat();
  scheduleFlush();
  return true;
}

/** 重置全部 */
async function resetAll() {
  await load();
  state.channels = {};
  scheduleFlush();
  return true;
}

/** 更新配置 */
async function configure(patch) {
  await load();
  state.config = { ...state.config, ...(patch || {}) };
  scheduleFlush();
  return state.config;
}

async function config() {
  await load();
  return { ...state.config };
}

/** 池子总览 */
async function summary(configs) {
  const snap = await snapshot(configs);
  const usable = snap.filter((s) => s.available);
  return {
    total: snap.length,
    available: usable.length,
    cooling: snap.filter((s) => s.cooldownLeftMs > 0).length,
    broken: snap.filter((s) => s.breakerLeftMs > 0).length,
    best: usable[0] || null,
    channels: snap,
  };
}

module.exports = {
  DEFAULTS,
  load,
  pick,
  score,
  available,
  recordSuccess,
  recordFailure,
  snapshot,
  reset,
  resetAll,
  configure,
  config,
  summary,
  keyOf,
  _statOf: statOf,
};
