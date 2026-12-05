'use strict';
/**
 * 向量检索（零依赖）
 *
 * 提供商优先级：
 *   1) 若配置了 embedding API（OpenAI 兼容 /v1/embeddings），调用真实向量
 *   2) 否则用内置的 TF-IDF 稀疏向量 + 余弦相似度（离线可用，中英混排友好）
 *
 * 混合检索：向量分 × 0.6 + BM25 关键词分 × 0.4，取长补短。
 */

// ───────────────────────── 分词 ─────────────────────────
const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'in', 'is', 'are', 'and', 'or', 'for', 'on', 'at', 'by',
  'with', 'as', 'be', 'this', 'that', 'it', 'from', 'was', 'were', 'has', 'have',
  '的', '了', '是', '在', '和', '就', '都', '而', '及', '与', '着', '或', '一个',
  '没有', '我们', '你们', '他们', '这个', '那个', '什么', '可以', '如何',
]);

/** 中英混合分词：英文按词+词干，中文按 2-gram 与 3-gram */
function tokenize(text) {
  const s = String(text || '').toLowerCase();
  const out = [];

  // 英文单词
  for (const w of s.match(/[a-z0-9_]{2,}/g) || []) {
    if (STOPWORDS.has(w)) continue;
    out.push(w);
    // 简单词干：去掉常见后缀
    if (w.length > 4) {
      const stem = w.replace(/(ing|ed|es|s|ly|ion|tion|ness|ment)$/, '');
      if (stem.length >= 3 && stem !== w) out.push(stem);
    }
  }

  // 中文 n-gram
  const cjk = s.replace(/[^\u4e00-\u9fff]+/g, ' ');
  for (const seg of cjk.split(/\s+/)) {
    if (!seg) continue;
    for (let n = 2; n <= 3; n++) {
      for (let i = 0; i + n <= seg.length; i++) {
        const gram = seg.slice(i, i + n);
        if (!STOPWORDS.has(gram)) out.push(gram);
      }
    }
  }
  return out;
}

// ───────────────────────── 同义词扩展 ─────────────────────────
// 内置小词表：让「出差费用」也能命中「报销发票」这类语义相关但字面不同的内容。
// 不追求通用语义理解，只覆盖常见办公/技术场景。
const SYNONYMS = {
  报销: ['差旅', '发票', '票据'],
  差旅: ['出差', '报销'],
  发票: ['报销', '票据', '单据'],
  出差: ['差旅'],
  请假: ['休假', '年假', '病假'],
  年假: ['请假', '休假'],
  病假: ['请假', '休假'],
  休假: ['请假', '年假'],
  代码: ['编程', '源码', '编码'],
  编程: ['代码', '开发'],
  编码: ['代码', '编程'],
  部署: ['上线', '发布'],
  上线: ['部署', '发布'],
  错误: ['异常', '报错'],
  异常: ['错误', '报错'],
  性能: ['效率', '速度'],
  优化: ['改进', '提升'],
  接口: ['api', '端点'],
  权限: ['授权', '认证'],
  文档: ['说明', '手册'],
  会议: ['评审', '讨论'],
};

/** 对查询词做同义词扩展，返回额外词项（带衰减权重） */
function expandTerms(text) {
  const toks = tokenize(text);
  const extra = [];
  const seen = new Set(toks);
  for (const t of toks) {
    const syns = SYNONYMS[t];
    if (!syns) continue;
    for (const s of syns) {
      const k = String(s).toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      extra.push(k);
    }
  }
  return extra;
}

/** 分词 + 同义词扩展（用于查询侧） */
function tokenizeQuery(text) {
  const base = tokenize(text);
  const extra = expandTerms(text);
  // 扩展词权重衰减，通过重复控制不了权重，这里靠 hybridSearch 的加权处理
  return { base, extra, all: [...base, ...extra] };
}

// ───────────────────────── TF-IDF 稀疏向量 ─────────────────────────
class TfidfIndex {
  constructor() {
    this.df = new Map(); // term -> document frequency
    this.docs = []; // {id, tf:Map, norm}
    this.n = 0;
  }

  /** 批量建索引（terms 已存在时直接复用，省掉重新分词） */
  build(items) {
    this.df.clear();
    this.docs = [];
    this.n = 0;

    for (const it of items) {
      const toks = Array.isArray(it.terms) ? it.terms : tokenize(it.text);
      const tf = new Map();
      for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) || 0) + 1);
      this.docs.push({ id: it.id, meta: it.meta || {}, tf, len: toks.length });
      this.n++;
    }

    // 计算 TF-IDF 向量与模长
    for (const d of this.docs) {
      const vec = new Map();
      let sq = 0;
      for (const [t, f] of d.tf) {
        const idf = Math.log(1 + (this.n - (this.df.get(t) || 0) + 0.5) / ((this.df.get(t) || 0) + 0.5));
        const w = (1 + Math.log(f)) * idf;
        vec.set(t, w);
        sq += w * w;
      }
      d.vec = vec;
      d.norm = Math.sqrt(sq) || 1;
    }
    return this;
  }

  /** 查询：返回 [{id, score, meta}] */
  query(text, topK = 5) {
    if (!this.docs.length) return [];
    const toks = tokenize(text);
    if (!toks.length) return [];

    // 同义词扩展：扩展词权重打 0.45 折，避免喧宾夺主
    const qTokens = toks.map((t) => ({ t, w: 1 }));
    for (const s of expandTerms(text)) {
      if (!this.df.has(s)) continue; // 索引里没有的词无意义
      qTokens.push({ t: s, w: 0.45 });
    }

    const qtf = new Map();
    for (const { t, w } of qTokens) {
      qtf.set(t, (qtf.get(t) || 0) + w);
    }

    const qvec = new Map();
    let qsq = 0;
    for (const [t, f] of qtf) {
      const df = this.df.get(t);
      if (!df) continue;
      const idf = Math.log(1 + (this.n - df + 0.5) / (df + 0.5));
      const w = (1 + Math.log(f)) * idf;
      qvec.set(t, w);
      qsq += w * w;
    }
    const qnorm = Math.sqrt(qsq);
    if (!qnorm) return [];

    const results = [];
    for (const d of this.docs) {
      // 稀疏点积
      let dot = 0;
      // 遍历较小的一侧
      const [small, large] = qvec.size < d.vec.size ? [qvec, d.vec] : [d.vec, qvec];
      for (const [t, w] of small) {
        const w2 = large.get(t);
        if (w2) dot += w * w2;
      }
      if (dot <= 0) continue;
      results.push({ id: d.id, score: dot / (qnorm * d.norm), meta: d.meta });
    }

    return results.sort((a, b) => b.score - a.score).slice(0, topK);
  }
}

// ───────────────────────── BM25 ─────────────────────────
function bm25Score(docs, query, opts = {}) {
  const { k1 = 1.5, b = 0.75, topK = 5 } = opts;
  if (!docs.length) return [];

  const qterms = [...new Set(tokenize(query))];
  if (!qterms.length) return [];

  // 同义词扩展（权重 0.45）
  const termWeights = new Map();
  for (const t of qterms) termWeights.set(t, 1);
  for (const s of expandTerms(query)) {
    if (!termWeights.has(s)) termWeights.set(s, 0.45);
  }

  const N = docs.length;
  let totalLen = 0;
  for (const d of docs) totalLen += d.terms?.length || 0;
  const avgLen = totalLen / N || 1;

  // 一次遍历算 df：同一条文档里重复出现只计一次
  const df = new Map();
  for (const d of docs) {
    const seen = new Set();
    for (const t of d.terms || []) {
      if (!termWeights.has(t) || seen.has(t)) continue;
      seen.add(t);
      df.set(t, (df.get(t) || 0) + 1);
    }
  }

  const scored = [];
  for (const d of docs) {
    const terms = d.terms || [];
    const len = terms.length || 1;
    // 只统计查询词的词频，不再对每个查询词过滤整段 terms
    const tfMap = new Map();
    for (const t of terms) {
      if (termWeights.has(t)) tfMap.set(t, (tfMap.get(t) || 0) + 1);
    }
    if (!tfMap.size) continue;

    let score = 0;
    for (const [t, tf] of tfMap) {
      const dfi = df.get(t) || 0;
      if (!dfi) continue;
      const idf = Math.log(1 + (N - dfi + 0.5) / (dfi + 0.5));
      score += termWeights.get(t) * idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * len) / avgLen)));
    }
    if (score > 0) scored.push({ id: d.id, score, meta: d.meta });
  }

  return scored.sort((a, b2) => b2.score - a.score).slice(0, topK);
}

// ───────────────────────── 混合检索 ─────────────────────────
/** 限并发 map，保持结果顺序 */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * @param chunks  [{id, text, meta, terms?}]
 * @param query   查询串
 * @param opts    {topK, vecWeight, embedFn}
 */
async function hybridSearch(chunks, query, opts = {}) {
  const { topK = 5, vecWeight = 0.6, embedFn = null, index = null } = opts;
  if (!chunks.length || !String(query || '').trim()) return [];

  let vecResults = null;

  // 优先用真实 embedding（限并发，避免一次甩出上千个请求把上游打挂）
  if (typeof embedFn === 'function') {
    try {
      const qv = await embedFn(query);
      if (Array.isArray(qv) && qv.length) {
        // 已预计算的 chunk 向量直接用，缺失的才现算（换模型/新入库）
        const missing = chunks.filter((c) => !(Array.isArray(c.vec?.v) && c.vec.v.length === qv.length));
        let computed = new Map();
        if (missing.length) {
          const dv = await mapLimit(missing, 4, (c) => embedFn(c.text));
          missing.forEach((c, i) => computed.set(c.id, dv[i]));
        }
        vecResults = chunks
          .map((c) => {
            const v = (Array.isArray(c.vec?.v) && c.vec.v.length === qv.length) ? c.vec.v : computed.get(c.id);
            return { id: c.id, meta: c.meta, score: cosine(qv, v) };
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, topK * 3);
      }
    } catch {
      /* 回退到 TF-IDF */
    }
  }

  // 回退：TF-IDF（调用方可以传入复用索引）
  if (!vecResults) {
    const idx = index || new TfidfIndex().build(chunks.map((c) => ({ id: c.id, text: c.text, terms: c.terms, meta: c.meta })));
    vecResults = idx.query(query, topK * 3);
  }

  // BM25 关键词
  const kwResults = bm25Score(
    chunks.map((c) => ({ id: c.id, terms: c.terms || tokenize(c.text), meta: c.meta })),
    query,
    { topK: topK * 3 }
  );

  // 归一化后加权融合
  const norm = (arr) => {
    const max = Math.max(...arr.map((x) => x.score), 0.0001);
    return new Map(arr.map((x) => [x.id, x.score / max]));
  };
  const vn = norm(vecResults);
  const kn = norm(kwResults);

  const ids = new Set([...vn.keys(), ...kn.keys()]);
  const byId = new Map(chunks.map((c) => [c.id, c]));
  const fused = [];
  for (const id of ids) {
    const v = vn.get(id) || 0;
    const k = kn.get(id) || 0;
    fused.push({
      id,
      score: v * vecWeight + k * (1 - vecWeight),
      vecScore: v,
      kwScore: k,
      meta: byId.get(id)?.meta || {},
    });
  }

  return fused.sort((a, b) => b.score - a.score).slice(0, topK);
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// ───────────────────────── Embedding 客户端 ─────────────────────────
function makeEmbedder(cfg) {
  if (!cfg || !cfg.enabled || !cfg.baseUrl || !cfg.model) return null;
  const cache = new Map();
  const MAX_CACHE = 5000;

  return async function embed(text) {
    const key = String(text).slice(0, 4000);
    if (cache.has(key)) {
      // LRU：命中后挪到队尾
      const hit = cache.get(key);
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }

    const url = cfg.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1/embeddings';
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + cfg.apiKey,
      },
      body: JSON.stringify({ model: cfg.model, input: key }),
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) throw new Error('embedding HTTP ' + r.status);
    const j = await r.json();
    const v = j.data?.[0]?.embedding;
    if (!Array.isArray(v)) throw new Error('embedding 返回格式异常');
    // 只淘汰最旧的一条，别把整个缓存清空导致全量重算
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
    cache.set(key, v);
    return v;
  };
}

module.exports = { tokenize, TfidfIndex, bm25Score, hybridSearch, cosine, makeEmbedder };
