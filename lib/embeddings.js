'use strict';
/**
 * Embeddings —— 外挂向量模型
 *
 * 把知识库 chunk 的向量预先算好存起来（kb/index.json 内嵌 vec 字段），
 * 查询时只算 query 一个向量，不再每次重算整个知识库。
 *
 * 支持的嵌入源（provider）：
 *   openai     任何 OpenAI 兼容 /v1/embeddings（含中转站、硅基流动、智谱 embedding-*）
 *   ollama    本地 Ollama /api/embeddings（零成本，推荐 bge-m3 / nomic-embed-text）
 *   gemini     Google Gemini text-embedding-004（可走代理）
 *
 * 设计：
 *   - 向量与 model 名绑定：vec.model 记录用的模型；换模型后自动判定需重算
 *   - 批量：能批的源（openai/ollama）一次多 chunk；不能批的（gemini）限并发
 *   - 失败容错：单个 chunk 失败不影响其他；整体不可用回退 TF-IDF（上层已处理）
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

let DATA_DIR = process.env.MOSS_CHAT_DATA ? path.resolve(process.env.MOSS_CHAT_DATA) : path.resolve(__dirname, '..', 'data');
function setDataDir(dir) { DATA_DIR = dir; }

const FILE = () => path.join(DATA_DIR, 'embeddings.json');

// ───────────────────────── 配置 ─────────────────────────

const DEFAULT = {
  active: '',           // 当前启用的 profile id
  profiles: [],
  // 预置几个常见源，用户填 key 即可用
  presets: [
    { id: 'preset_ollama', provider: 'ollama', name: 'Ollama 本地', baseUrl: 'http://127.0.0.1:11434', model: 'bge-m3', note: '零成本，需本地安装 Ollama 并 pull 模型' },
    { id: 'preset_silicon', provider: 'openai', name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', model: 'BAAI/bge-m3', note: '免费 bge-m3，注册即用' },
    { id: 'preset_zhipu', provider: 'openai', name: '智谱 embedding-3', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'embedding-3', note: '智谱 embedding，与 GLM 同一 key' },
    { id: 'preset_gemini', provider: 'gemini', name: 'Gemini text-embedding-004', baseUrl: 'https://generativelanguage.googleapis.com', model: 'text-embedding-004', note: '需代理' },
  ],
};

let cfg = null;

async function load() {
  if (cfg) return cfg;
  try {
    const disk = JSON.parse(await fsp.readFile(FILE(), 'utf8'));
    cfg = { ...structuredClone(DEFAULT), ...disk };
    if (!Array.isArray(cfg.profiles)) cfg.profiles = [];
  } catch {
    cfg = structuredClone(DEFAULT);
  }
  return cfg;
}

async function save(patch) {
  const cur = await load();
  if (patch.active !== undefined) cur.active = patch.active;
  if (Array.isArray(patch.profiles)) cur.profiles = patch.profiles;
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const tmp = FILE() + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 10) + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(cur, null, 2), 'utf8');
  await fsp.rename(tmp, FILE());
  return cur;
}

function mask(p) {
  return { ...p, apiKey: p.apiKey ? (p.apiKey.slice(0, 4) + '…' + p.apiKey.slice(-2)) : '' };
}

function activeProfile() {
  return cfg?.profiles.find((p) => p.id === cfg.active) || null;
}

// ───────────────────────── 调用 ─────────────────────────

const uid = (p) => p + Math.random().toString(36).slice(2, 10);

async function embedOpenai(p, inputs) {
  const base = String(p.baseUrl || '').replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1/embeddings';
  const body = { model: p.model, input: inputs };
  if (p.dimensions) body.dimensions = Number(p.dimensions);
  const r = await fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (p.apiKey || '') },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`embedding HTTP ${r.status}: ${(await r.text()).slice(0, 160)}`);
  const j = await r.json();
  const arr = (j.data || []).sort((a, b) => a.index - b.index).map((d) => d.embedding);
  if (arr.length !== inputs.length || arr.some((v) => !Array.isArray(v))) throw new Error('embedding 返回格式异常');
  return arr;
}

async function embedOllama(p, inputs) {
  const base = String(p.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const out = [];
  for (const input of inputs) {
    const r = await fetch(base + '/api/embeddings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: p.model, prompt: input }),
      signal: AbortSignal.timeout(60000),
    });
    if (!r.ok) throw new Error(`ollama HTTP ${r.status}: ${(await r.text()).slice(0, 160)}`);
    const j = await r.json();
    if (!Array.isArray(j.embedding)) throw new Error('ollama 返回无 embedding');
    out.push(j.embedding);
  }
  return out;
}

async function embedGemini(p, inputs) {
  const base = String(p.baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  const out = [];
  for (const input of inputs) {
    const url = `${base}/v1beta/models/${p.model}:embedContent?key=${p.apiKey || ''}`;
    const r = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: { parts: [{ text: input }] } }),
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) throw new Error(`gemini HTTP ${r.status}: ${(await r.text()).slice(0, 160)}`);
    const j = await r.json();
    const v = j.embedding?.values;
    if (!Array.isArray(v)) throw new Error('gemini 返回无 embedding');
    out.push(v);
  }
  return out;
}

/**
 * 批量嵌入。
 * @param {object} p profile
 * @param {string[]} inputs
 * @returns {Promise<number[][]>}
 */
async function embedBatch(p, inputs) {
  if (!inputs.length) return [];
  const size = Number(p.batchSize) || (p.provider === 'openai' ? 16 : 4);
  const out = [];
  for (let i = 0; i < inputs.length; i += size) {
    const slice = inputs.slice(i, i + size).map((s) => String(s).slice(0, 6000));
    const fn = { openai: embedOpenai, ollama: embedOllama, gemini: embedGemini }[p.provider];
    if (!fn) throw new Error('未知嵌入源类型：' + p.provider);
    const arr = p.provider === 'openai' ? await fn(p, slice) : (await Promise.all(slice.map((s) => fn(p, [s])))).flat();
    out.push(...arr);
  }
  return out;
}

/** 单条便捷（给 hybridSearch 的 embedFn 用） */
function makeEmbedFn(profile) {
  if (!profile) return null;
  const cache = new Map();
  return async (text) => {
    const key = String(text).slice(0, 4000);
    if (cache.has(key)) return cache.get(key);
    const [v] = await embedBatch(profile, [key]);
    if (cache.size > 5000) cache.delete(cache.keys().next().value);
    cache.set(key, v);
    return v;
  };
}

/** 当前激活 profile 的 embedFn（供 server 注入 searchKB） */
async function activeEmbedFn() {
  await load();
  const p = activeProfile();
  return p ? makeEmbedFn(p) : null;
}

// ───────────────────────── 索引维护 ─────────────────────────

function modelTag(p) { return `${p.provider}:${p.model}:${p.dimensions || 'd'}`; }

/**
 * 为知识库补齐向量（增量：只算没有 vec 或 model 不匹配的 chunk）。
 * @param {object} kb   loadKB() 的结果 { docs: [...] }（会被原地修改）
 * @param {object} p    profile
 * @param {(done:number,total:number)=>void} onProgress
 * @returns {{ computed:number, skipped:number, failed:number, dim:number }}
 */
async function indexKB(kb, p, onProgress) {
  const tag = modelTag(p);
  const pending = [];
  for (const d of kb.docs) for (const c of d.chunks || []) {
    if (c.vec && c.vec.model === tag && Array.isArray(c.vec.v)) continue;
    pending.push(c);
  }
  let computed = 0, failed = 0, dim = 0;
  const size = Number(p.batchSize) || (p.provider === 'openai' ? 16 : 4);
  for (let i = 0; i < pending.length; i += size) {
    const slice = pending.slice(i, i + size);
    let batchVecs = null;
    try {
      batchVecs = await embedBatch(p, slice.map((c) => c.text));
    } catch {
      batchVecs = null;   // 整批失败，下面逐条重试
    }

    slice.forEach((c, k) => {
      // 上游可能返回条数不足：vecs[k] 为 undefined 时直接 .length 会抛错
      const v = Array.isArray(batchVecs) ? batchVecs[k] : null;
      if (Array.isArray(v) && v.length) {
        c.vec = { model: tag, v };
        dim = v.length;
        computed++;
      }
    });

    // 没拿到向量的条目逐条重试一次（区分「单条坏」和「整体挂」）
    for (let k = 0; k < slice.length; k++) {
      const c = slice[k];
      if (c.vec && Array.isArray(c.vec.v) && c.vec.v.length) continue;
      try {
        const [v] = await embedBatch(p, [c.text]);
        if (!Array.isArray(v) || !v.length) { c.vecError = '空向量：上游未返回有效数据'; failed++; continue; }
        c.vec = { model: tag, v };
        dim = v.length;
        computed++;
      } catch (e2) {
        c.vecError = String(e2.message || e2).slice(0, 200);
        failed++;
      }
    }
    onProgress?.(i + slice.length, pending.length);
  }
  return { computed, skipped: pending.length === 0 ? countChunks(kb) : 0, failed, dim, pending: pending.length };
}

function countChunks(kb) { return kb.docs.reduce((a, d) => a + (d.chunks?.length || 0), 0); }

/** 索引状态：多少 chunk 有当前模型的向量 */
async function status(kb) {
  await load();
  const p = activeProfile();
  const total = countChunks(kb);
  if (!p) return { active: null, total, indexed: 0, coverage: 0 };
  const tag = modelTag(p);
  let indexed = 0;
  for (const d of kb.docs) for (const c of d.chunks || []) if (c.vec?.model === tag) indexed++;
  return { active: mask(p), tag, total, indexed, coverage: total ? +(indexed / total).toFixed(3) : 0 };
}

/** 测试连接：嵌入一句话，返回维度与耗时 */
async function test(p) {
  const t0 = Date.now();
  const [v] = await embedBatch(p, ['连接测试 hello world']);
  return { ok: true, dim: v.length, ms: Date.now() - t0, model: p.model, provider: p.provider };
}

/** 列出某源的可用模型（openai 兼容 /v1/models；ollama /api/tags） */
async function listModels(p) {
  const base = String(p.baseUrl || '').replace(/\/+$/, '');
  if (p.provider === 'ollama') {
    const r = await fetch(base + '/api/tags', { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    return (j.models || []).map((m) => m.name);
  }
  const u = base.replace(/\/v1$/, '') + '/v1/models';
  const r = await fetch(u, { headers: { Authorization: 'Bearer ' + (p.apiKey || '') }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  const ids = (j.data || j.models || []).map((m) => m.id || m.name);
  return ids.filter((id) => /embed|bge|m3|e5|minilm|gte|text-embedding/i.test(id)).concat(ids.filter((id) => !/embed|bge|m3|e5|minilm|gte|text-embedding/i.test(id)));
}

module.exports = {
  setDataDir, load, save, mask, activeProfile, activeEmbedFn, makeEmbedFn,
  embedBatch, indexKB, status, test, listModels, modelTag, countChunks, DEFAULT,
};
