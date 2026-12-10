'use strict';
/**
 * 运行统计 + 参数规范化
 *
 * 统计：请求数、token（输入/输出/缓存/推理）、耗时（首字/总时长）、速度
 */
const fsp = require('fs/promises');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.MOSS_CHAT_DATA ? path.resolve(process.env.MOSS_CHAT_DATA) : path.join(ROOT, 'data');
const STAT_FILE = path.join(DATA_DIR, 'stats.json');
const MAX_SAMPLES = 500;

async function readJson(file, fb) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return fb;
  }
}

const empty = () => ({
  total: { requests: 0, ok: 0, fail: 0 },
  tokens: { input: 0, output: 0, reasoning: 0, cached: 0, total: 0 },
  timing: { firstByteMs: [], totalMs: [] },
  byModel: {},
  samples: [],
});

// 统计常驻内存，写入合并成一次落盘：避免每个请求都「读整份 JSON → 改 → 写整份」
let cache = null;
let dirty = false;
let flushTimer = null;
let writeChain = Promise.resolve();

async function loadStats() {
  if (cache) return cache;
  const s = await readJson(STAT_FILE, null);
  if (!s) {
    cache = empty();
    return cache;
  }
  // 旧版本文件可能缺字段，按默认结构补齐，避免 += 变成 NaN
  const base = empty();
  base.total = { ...base.total, ...(s.total || {}) };
  base.tokens = { ...base.tokens, ...(s.tokens || {}) };
  base.timing = {
    firstByteMs: Array.isArray(s.timing?.firstByteMs) ? s.timing.firstByteMs : [],
    totalMs: Array.isArray(s.timing?.totalMs) ? s.timing.totalMs : [],
  };
  base.byModel = s.byModel && typeof s.byModel === 'object' ? s.byModel : {};
  base.samples = Array.isArray(s.samples) ? s.samples : [];
  cache = base;
  return cache;
}

function scheduleSave() {
  dirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush().catch(() => {});
  }, 400);
  flushTimer.unref?.();
}

/** 把内存里的统计串行写盘（并发请求不会互相覆盖） */
async function flush() {
  if (!cache || !dirty) return;
  dirty = false;
  const payload = JSON.stringify(cache, null, 2);
  writeChain = writeChain
    .then(async () => {
      await fsp.mkdir(DATA_DIR, { recursive: true });
      const tmp = STAT_FILE + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 10) + '.tmp';
      await fsp.writeFile(tmp, payload, 'utf8');
      await fsp.rename(tmp, STAT_FILE);
    })
    .catch(() => {});
  await writeChain;
}

async function saveStats(s) {
  cache = s;
  dirty = true;
  await flush();
}

/** 从上游 usage 解析出统一字段 */
function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const input = u.prompt_tokens ?? u.input_tokens ?? 0;
  const output = u.completion_tokens ?? u.output_tokens ?? 0;
  const total = u.total_tokens ?? input + output;
  const reasoning =
    u.completion_tokens_details?.reasoning_tokens ??
    u.output_tokens_details?.reasoning_tokens ??
    u.reasoning_tokens ??
    0;
  const cached =
    u.prompt_tokens_details?.cached_tokens ??
    u.input_tokens_details?.cached_tokens ??
    u.cache_read_input_tokens ??
    0;
  return { input, output, reasoning, cached, total };
}

async function record({ model, ok, usage, firstByteMs, totalMs, configId }) {
  const s = await loadStats();
  s.total.requests++;
  if (ok) s.total.ok++;
  else s.total.fail++;

  const u = normalizeUsage(usage);
  if (u) {
    s.tokens.input += u.input;
    s.tokens.output += u.output;
    s.tokens.reasoning += u.reasoning;
    s.tokens.cached += u.cached;
    s.tokens.total += u.total;
  }

  if (firstByteMs != null) s.timing.firstByteMs.push(Math.round(firstByteMs));
  if (totalMs != null) s.timing.totalMs.push(Math.round(totalMs));
  // 只保留最近 N 个样本
  if (s.timing.firstByteMs.length > MAX_SAMPLES) s.timing.firstByteMs = s.timing.firstByteMs.slice(-MAX_SAMPLES);
  if (s.timing.totalMs.length > MAX_SAMPLES) s.timing.totalMs = s.timing.totalMs.slice(-MAX_SAMPLES);

  const key = model || 'unknown';
  s.byModel[key] = {
    requests: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cached: 0,
    fail: 0,
    totalMs: 0,
    ...(s.byModel[key] || {}),
  };
  const bm = s.byModel[key];
  bm.requests++;
  if (!ok) bm.fail++;
  if (u) {
    bm.input += u.input;
    bm.output += u.output;
    bm.reasoning += u.reasoning;
    bm.cached += u.cached;
  }
  if (totalMs != null) bm.totalMs += Math.round(totalMs);

  s.samples.push({
    ts: new Date().toISOString(),
    model: key,
    configId,
    ok,
    firstByteMs: firstByteMs != null ? Math.round(firstByteMs) : null,
    totalMs: totalMs != null ? Math.round(totalMs) : null,
    usage: u,
  });
  if (s.samples.length > 200) s.samples = s.samples.slice(-200);

  scheduleSave();
  return s;
}

function avg(arr) {
  if (!arr || !arr.length) return null;
  return Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);
}

function pct(arr, p) {
  if (!arr || !arr.length) return null;
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(a.length * p))];
}

/** 汇总成前端易读的视图 */
async function summary() {
  const s = await loadStats();
  const last = s.samples.slice(-50);  const okSamples = last.filter((x) => x.ok && x.totalMs);

  return {
    total: s.total,
    tokens: s.tokens,
    cache: {
      cached: s.tokens.cached,
      input: s.tokens.input,
      hitRate: s.tokens.input ? +((s.tokens.cached / s.tokens.input) * 100).toFixed(1) : 0,
    },
    speed: {
      ttftAvg: avg(s.timing.firstByteMs),
      ttftP50: pct(s.timing.firstByteMs, 0.5),
      ttftP90: pct(s.timing.firstByteMs, 0.9),
      totalAvg: avg(s.timing.totalMs),
      // 输出速度 tok/s（基于最近成功的请求）
      tokPerSec: (() => {
        const rates = okSamples
          .filter((x) => x.usage?.output > 0 && x.totalMs > 0)
          .map((x) => (x.usage.output / (x.totalMs / 1000)));
        if (!rates.length) return null;
        return +(rates.reduce((a, b) => a + b, 0) / rates.length).toFixed(1);
      })(),
    },
    byModel: s.byModel,
    recent: s.samples.slice(-20).reverse(),
  };
}

async function reset() {
  cache = empty();
  dirty = true;
  await flush();
}

// ───────────────────────── 参数规范化 ─────────────────────────
/**
 * 把配置里的自由度参数整理成上游能接受的形状。
 * 支持：temperature / top_p / top_k / max_tokens / 思考强度(reasoning effort) / 惩罚项
 */
function buildParams(cfg) {
  const p = {};
  const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

  const temp = num(cfg.temperature);
  if (temp != null && !Number.isNaN(temp)) p.temperature = Math.max(0, Math.min(2, temp));

  const topP = num(cfg.topP);
  if (topP != null && !Number.isNaN(topP)) p.top_p = Math.max(0, Math.min(1, topP));

  const topK = num(cfg.topK);
  if (topK != null && !Number.isNaN(topK)) p.top_k = Math.max(1, Math.round(topK));

  const maxT = num(cfg.maxTokens);
  if (maxT != null && !Number.isNaN(maxT)) p.max_tokens = Math.max(1, Math.round(maxT));

  const presence = num(cfg.presencePenalty);
  if (presence != null && !Number.isNaN(presence)) p.presence_penalty = presence;

  const frequency = num(cfg.frequencyPenalty);
  if (frequency != null && !Number.isNaN(frequency)) p.frequency_penalty = frequency;

  // 思考强度：不同上游字段不同，这里给出常见的几种
  const effort = cfg.reasoningEffort; // none | low | medium | high
  if (effort && effort !== 'default') {
    if (effort === 'none') {
      p.reasoning_effort = 'low';
      p.thinking = { type: 'disabled' };
    } else {
      p.reasoning_effort = effort;
      p.thinking = { type: 'enabled', budget_tokens: effort === 'low' ? 1024 : effort === 'medium' ? 4096 : 16384 };
    }
  }

  const budget = num(cfg.reasoningBudget);
  if (budget != null && !Number.isNaN(budget)) p.reasoning_budget = Math.max(0, Math.round(budget));

  return p;
}

module.exports = { record, summary, reset, normalizeUsage, buildParams, loadStats, flush };
