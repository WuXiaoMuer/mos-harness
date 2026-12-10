'use strict';
/**
 * 长期记忆 + 知识库
 *
 * 记忆：从对话中提炼的事实/偏好，跨会话保留
 * 知识库：用户导入的文档，切块后做关键词检索（无需向量库依赖）
 */
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { estTokens } = require('./context');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.MOSS_CHAT_DATA ? path.resolve(process.env.MOSS_CHAT_DATA) : path.join(ROOT, 'data');
const MEM_DIR = path.join(DATA_DIR, 'memory');
const KB_DIR = path.join(DATA_DIR, 'kb');
const MEM_FILE = path.join(MEM_DIR, 'memories.json');
const KB_INDEX = path.join(KB_DIR, 'index.json');

const uid = (p) => p + crypto.randomBytes(6).toString('hex');

async function readJson(file, fb) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return fb;
  }
}
async function writeJson(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 10) + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

// ───────────────────────── 长期记忆 ─────────────────────────
// 两个索引都常驻内存，按 mtime+size 失效：检索时不再每次读整份 JSON
let memCache = null; // {stamp, db}
let kbCache = null; // db
let kbStamp = '';
let kbIndex = null; // {stamp, index}
let kbFlat = null; // {stamp, flat, textById}

async function loadMemories() {
  const st = await fsp.stat(MEM_FILE).catch(() => null);
  const stamp = st ? `${st.mtimeMs}:${st.size}` : '';
  if (memCache && memCache.stamp === stamp) return memCache.db;
  const db = await readJson(MEM_FILE, { items: [] });
  memCache = { stamp, db };
  return db;
}
async function saveMemories(db) {
  await writeJson(MEM_FILE, db);
  const st = await fsp.stat(MEM_FILE).catch(() => null);
  memCache = { stamp: st ? `${st.mtimeMs}:${st.size}` : '', db };
}

async function addMemory({ text, tags = [], source = 'manual', weight = 1 }) {
  const db = await loadMemories();
  const t = String(text || '').trim();
  if (!t) throw new Error('记忆内容为空');
  // 近似去重
  const dup = db.items.find((x) => x.text === t);
  if (dup) {
    dup.weight = (dup.weight || 1) + 1;
    dup.updatedAt = new Date().toISOString();
    await saveMemories(db);
    return dup;
  }
  const item = {
    id: uid('mem_'),
    text: t,
    tags: Array.isArray(tags) ? tags : [],
    source,
    weight,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  db.items.push(item);
  await saveMemories(db);
  return item;
}

async function deleteMemory(id) {
  const db = await loadMemories();
  const before = db.items.length;
  db.items = db.items.filter((x) => x.id !== id);
  await saveMemories(db);
  return before !== db.items.length;
}

/**
 * 检索相关记忆（关键词打分 + 权重 + 时间衰减）
 */
async function recallMemories(query, limit = 6) {
  const db = await loadMemories();
  if (!db.items.length) return [];
  const terms = tokenize(query);
  if (!terms.length) return db.items.slice(-limit);

  const now = Date.now();
  const scored = db.items.map((it) => {
    const hay = (it.text + ' ' + (it.tags || []).join(' ')).toLowerCase();
    let score = 0;
    for (const t of terms) if (hay.includes(t)) score += 1;
    // 权重加成
    score *= 1 + Math.min(it.weight || 1, 5) * 0.1;
    // 时间衰减：30 天半衰
    const ageDays = (now - new Date(it.updatedAt || it.createdAt).getTime()) / 86400000;
    score *= Math.pow(0.5, ageDays / 30);
    return { ...it, score };
  });

  return scored
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// ───────────────────────── 知识库 ─────────────────────────
/** 简易分词：英文按词，中文按 2-gram */
function tokenize(text) {
  const s = String(text || '').toLowerCase();
  const out = new Set();
  for (const w of s.match(/[a-z0-9_]{2,}/g) || []) out.add(w);
  const cjk = s.replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i < cjk.length - 1; i++) out.add(cjk.slice(i, i + 2));
  return [...out];
}

/** 切块：按段落聚合成约 600 字的块 */
function chunkText(text, size = 600, overlap = 80) {
  const clean = String(text || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!clean) return [];
  const paras = clean.split(/\n\n+/);
  const chunks = [];
  let buf = '';
  for (const p of paras) {
    if ((buf + '\n\n' + p).length > size && buf) {
      chunks.push(buf.trim());
      buf = buf.slice(Math.max(0, buf.length - overlap)) + '\n\n' + p;
    } else {
      buf = buf ? buf + '\n\n' + p : p;
    }
    // 超长段落硬切
    while (buf.length > size * 2) {
      chunks.push(buf.slice(0, size).trim());
      buf = buf.slice(size - overlap);
    }
  }
  if (buf.trim()) chunks.push(buf.trim());
  return chunks.filter((c) => c.length > 20);
}

async function loadKB() {
  const st = await fsp.stat(KB_INDEX).catch(() => null);
  const stamp = st ? `${st.mtimeMs}:${st.size}` : '';
  if (kbCache && kbStamp === stamp) return kbCache;
  const db = await readJson(KB_INDEX, { docs: [] });
  kbCache = db;
  kbStamp = stamp;
  kbIndex = null;
  kbFlat = null;
  return db;
}
async function saveKB(db) {
  await writeJson(KB_INDEX, db);
  const st = await fsp.stat(KB_INDEX).catch(() => null);
  kbCache = db;
  kbStamp = st ? `${st.mtimeMs}:${st.size}` : '';
  kbIndex = null;
  kbFlat = null;
}

async function addDocument({ name, text, type = 'text', meta = {}, ownerId = null }) {
  const db = await loadKB();
  const chunks = chunkText(text);
  if (!chunks.length) throw new Error('文档内容为空或过短');

  const docId = uid('doc_');
  const doc = {
    id: docId,
    name: String(name || '未命名文档').slice(0, 200),
    type,
    chars: String(text).length,
    chunkCount: chunks.length,
    meta,
    ...(ownerId ? { ownerId } : {}),   // 无 ownerId = 公共文档（单机模式/旧数据）
    createdAt: new Date().toISOString(),
  };

  doc.chunks = chunks.map((c, i) => ({
    id: `${docId}_${i}`,
    index: i,
    text: c,
    tokens: estTokens(c),
    terms: tokenize(c).slice(0, 400),
  }));

  db.docs.push(doc);
  await saveKB(db);
  return { id: doc.id, name: doc.name, chunks: doc.chunkCount, chars: doc.chars, ownerId: doc.ownerId || null };
}

/** 文档对给定用户是否可见：公共文档所有人可见；私有文档仅 owner */
function docVisible(doc, ownerId) {
  if (!ownerId) return true;           // 不隔离（单机 / admin）
  if (!doc.ownerId) return true;       // 公共
  return doc.ownerId === ownerId;
}

/**
 * 删除文档。传 ownerId 时只能删自己的（公共文档需 ownerId=null 即管理员）。
 */
async function deleteDocument(id, ownerId = null) {
  const db = await loadKB();
  const target = db.docs.find((d) => d.id === id);
  if (!target) return false;
  if (ownerId && target.ownerId && target.ownerId !== ownerId) {
    throw Object.assign(new Error('无权删除该文档'), { status: 403 });
  }
  if (ownerId && !target.ownerId) {
    throw Object.assign(new Error('无权删除公共文档'), { status: 403 });
  }
  db.docs = db.docs.filter((d) => d.id !== id);
  await saveKB(db);
  return true;
}

/**
 * 知识库检索
 * mode: hybrid（默认，向量+关键词） | keyword（仅 BM25） | vector（仅向量）
 */
async function searchKB(query, limit = 5, opts = {}) {
  const db = await loadKB();
  if (!db.docs.length) return [];

  const mode = opts.mode || 'hybrid';
  const vecWeight = opts.vecWeight != null ? opts.vecWeight : 0.6;
  const embedFn = opts.embedFn || null;
  const docFilter = Array.isArray(opts.docIds) && opts.docIds.length ? new Set(opts.docIds) : null;
  // 多用户隔离：传了 ownerId 就只搜「自己的 + 公共」
  const ownerId = opts.ownerId ?? null;

  // 拍平成 chunk 列表；知识库没变就复用，避免每次查询都遍历全部文档
  if (!kbFlat || kbFlat.stamp !== kbStamp) {
    const flat = [];
    const textById = new Map();
    for (const d of db.docs) {
      for (const c of d.chunks) {
        const id = `${d.id}#${c.index}`;
        flat.push({
          id,
          text: c.text,
          terms: c.terms,
          vec: c.vec || null,     // 预计算向量（有则 hybridSearch 直接用）
          meta: { docId: d.id, docName: d.name, chunkIndex: c.index, ownerId: d.ownerId || null },
        });
        textById.set(id, c.text);
      }
    }
    kbFlat = { stamp: kbStamp, flat, textById };
  }
  // 按 docIds 过滤（Agent 预设绑定的知识库子集）/ 按用户过滤（多用户隔离）
  let { flat, textById } = kbFlat;
  if (ownerId) flat = flat.filter((f) => !f.meta.ownerId || f.meta.ownerId === ownerId);
  if (docFilter) flat = flat.filter((f) => docFilter.has(f.meta.docId));

  const { bm25Score, hybridSearch, TfidfIndex } = require('./vector');

  let hits;
  if (mode === 'keyword') {
    hits = bm25Score(flat, query, { topK: limit }).map((h) => ({
      docId: h.meta.docId,
      docName: h.meta.docName,
      chunkIndex: h.meta.chunkIndex,
      score: +h.score.toFixed(3),
      text: textById.get(h.id) || '',
    }));
  } else {
    // 没有真实 embedding 时复用 TF-IDF 索引，知识库不变就不重建
    let index = null;
    if (!embedFn) {
      if (!kbIndex || kbIndex.stamp !== kbStamp) {
        // 用正文建一次向量索引（保留词频），之后查询直接复用
        kbIndex = {
          stamp: kbStamp,
          index: new TfidfIndex().build(flat.map((f) => ({ id: f.id, text: f.text, meta: f.meta }))),
        };
      }
      index = kbIndex.index;
    }
    const fused = await hybridSearch(flat, query, { topK: limit, vecWeight, embedFn, index });
    hits = fused.map((h) => ({
      docId: h.meta.docId,
      docName: h.meta.docName,
      chunkIndex: h.meta.chunkIndex,
      score: +h.score.toFixed(3),
      vecScore: +(h.vecScore || 0).toFixed(3),
      kwScore: +(h.kwScore || 0).toFixed(3),
      text: textById.get(h.id) || '',
    }));
  }

  return hits.slice(0, limit);
}

async function listDocuments(ownerId = null) {
  const db = await loadKB();
  return db.docs.filter((d) => docVisible(d, ownerId)).map((d) => ({
    id: d.id,
    name: d.name,
    type: d.type,
    chars: d.chars,
    chunks: d.chunkCount,
    createdAt: d.createdAt,
    ownerId: d.ownerId || null,
  }));
}

module.exports = {
  loadMemories,
  addMemory,
  deleteMemory,
  recallMemories,
  addDocument,
  deleteDocument,
  searchKB,
  listDocuments,
  chunkText,
  tokenize,
  loadKB,
  saveKB,
  docVisible,
};
