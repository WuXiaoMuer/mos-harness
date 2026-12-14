'use strict';
/**
 * Federation —— 节点联邦
 *
 * 把多个 MOS 实例（本机 / 服务器 / 同事电脑）注册为「节点」，实现：
 *   1. 共享上下文：把当前会话的关键上下文（摘要/决策）发布到一个「频道」，其他节点订阅
 *   2. 共享知识库：把本地知识库文档推送给其他节点（或从其他节点拉取）
 *   3. 节点发现：本地局域网 UDP 广播（可选）；跨网络用手动添加（url + token）
 *
 * 传输：HTTP JSON。每个节点暴露 /api/fed/*，用共享密钥（fedToken）鉴权。
 * 拓扑：点对点。每个节点维护「已知节点表」，同步时按表逐个推送。
 * 安全：
 *   - 所有 fed 请求需 X-Fed-Token 匹配；单机模式默认不开启（需显式 enabled）
 *   - 推送内容过 guard.scan（高置信度注入不转发）
 *   - 拉取的知识库文档标记 source 节点，可追溯
 */

const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

let DATA_DIR = process.env.MOSS_CHAT_DATA ? path.resolve(process.env.MOSS_CHAT_DATA) : path.resolve(__dirname, '..', 'data');
function setDataDir(dir) { DATA_DIR = dir; }

const FILE = () => path.join(DATA_DIR, 'federation.json');
const uid = (p) => p + crypto.randomBytes(5).toString('hex');

const DEFAULT = {
  enabled: false,
  nodeId: '',            // 本节点 id（首次生成）
  nodeName: os.hostname(),
  token: '',             // 共享密钥（所有节点相同）
  nodes: [],             // [{ id, name, url, lastSeen, ok, version }]
  channels: {},          // { [channel]: [{ id, from, fromName, kind, text, ts }] }
  maxPerChannel: 200,
};

let cache = null;

async function load() {
  if (cache) return cache;
  let disk = null;
  try { disk = JSON.parse(await fsp.readFile(FILE(), 'utf8')); } catch {}
  cache = { ...structuredClone(DEFAULT), ...(disk || {}) };
  if (!cache.nodeId) { cache.nodeId = uid('node_'); await save(); }
  // channels 用无原型对象：避免 channel 名撞到 __proto__ / constructor
  if (!cache.channels) cache.channels = Object.create(null);
  else cache.channels = Object.assign(Object.create(null), cache.channels);
  return cache;
}

async function save() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  // 临时文件名带随机后缀：并发写时各自 rename，不会互相踩掉对方的 tmp
  const tmp = FILE() + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 10) + '.tmp';
  try {
    await fsp.writeFile(tmp, JSON.stringify(cache, null, 2), 'utf8');
    await fsp.rename(tmp, FILE());
  } catch (e) {
    try { await fsp.unlink(tmp); } catch { /* 已不存在 */ }
    throw e;
  }
  return cache;
}

function authed(token) { return !!cache?.token && token === cache.token; }

// ───────────────────────── 节点表 ─────────────────────────

async function status() {
  await load();
  return {
    enabled: cache.enabled, nodeId: cache.nodeId, nodeName: cache.nodeName,
    hasToken: !!cache.token, nodes: cache.nodes, channels: Object.keys(cache.channels).map((c) => ({ name: c, count: cache.channels[c].length })),
  };
}

async function configure({ enabled, nodeName, token }) {
  await load();
  if (enabled !== undefined) cache.enabled = !!enabled;
  if (nodeName !== undefined) cache.nodeName = String(nodeName).slice(0, 60);
  if (token !== undefined) cache.token = String(token).slice(0, 128);
  if (cache.enabled && !cache.token) cache.token = crypto.randomBytes(16).toString('hex');
  await save();
  return status();
}

async function addNode({ name, url, token }) {
  await load();
  if (!/^https?:\/\/\S+$/.test(url || '')) throw Object.assign(new Error('url 需为 http(s) 地址'), { status: 400 });
  const clean = String(url).replace(/\/+$/, '');
  const existing = cache.nodes.find((n) => n.url === clean);
  const node = {
    id: existing?.id || uid('peer_'),
    name: String(name || clean).slice(0, 60), url: clean,
    token: token ? String(token).slice(0, 128) : null,  // 对方 token 与本地不同时单独存
    lastSeen: existing?.lastSeen || null, ok: null, version: null,
  };
  if (existing) Object.assign(existing, node); else cache.nodes.push(node);
  await save();
  return node;
}

async function removeNode(id) {
  await load();
  cache.nodes = cache.nodes.filter((n) => n.id !== id);
  await save();
  return true;
}

function peerToken(n) { return n.token || cache.token; }

/** 探测一个节点：GET /api/fed/ping */
async function ping(n, timeoutMs = 5000) {
  const t0 = Date.now();
  try {
    const r = await fetch(n.url + '/api/fed/ping', { headers: { 'X-Fed-Token': peerToken(n) }, signal: AbortSignal.timeout(timeoutMs) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'HTTP ' + r.status);
    n.ok = true; n.lastSeen = new Date().toISOString(); n.version = j.version || null; n.remoteId = j.nodeId; n.remoteName = j.nodeName;
    scheduleSave();
    return { ok: true, ms: Date.now() - t0, node: j };
  } catch (e) {
    n.ok = false; n.lastSeen = n.lastSeen || null; n.error = e.message.slice(0, 120);
    scheduleSave();
    return { ok: false, error: e.message, ms: Date.now() - t0 };
  }
}

async function pingAll() {
  await load();
  return Promise.all(cache.nodes.map((n) => ping(n).then((r) => ({ id: n.id, name: n.name, ...r }))));
}

let saveTimer = null;
function scheduleSave() { if (saveTimer) return; saveTimer = setTimeout(() => { saveTimer = null; save().catch(() => {}); }, 200); }

// ───────────────────────── 频道（共享上下文）─────────────────────────

// 保证同一毫秒内连续发布的 ts 严格单调递增，否则 since 过滤会丢消息
let lastTs = 0;
function nextTs() {
  let t = Date.now();
  if (t <= lastTs) t = lastTs + 1;
  lastTs = t;
  return new Date(t).toISOString();
}

/** 频道名清洗：只允许字母数字下划线中文点横线 */
function cleanChannel(c) {
  return String(c || 'default').replace(/[^\w\u4e00-\u9fa5.-]/g, '').slice(0, 40) || 'default';
}

async function publish(channel, { kind = 'note', text, meta = {} }, from = null) {
  await load();
  channel = cleanChannel(channel);
  if (!text || typeof text !== 'string') throw Object.assign(new Error('text 不能为空'), { status: 400 });
  if (text.length > 20000) text = text.slice(0, 20000);
  const entry = {
    id: uid('msg_'), channel, kind,
    from: from?.id || cache.nodeId, fromName: from?.name || cache.nodeName,
    text, meta, ts: nextTs(),
  };
  cache.channels[channel] = cache.channels[channel] || [];
  cache.channels[channel].push(entry);
  if (cache.channels[channel].length > cache.maxPerChannel) cache.channels[channel].splice(0, cache.channels[channel].length - cache.maxPerChannel);
  await save();
  return entry;
}

async function read(channel, { since, limit = 50 } = {}) {
  await load();
  const list = cache.channels[channel] || [];
  let out = list;
  if (since) out = out.filter((m) => m.ts > since);
  return out.slice(-limit);
}

/** 把一条消息推送到所有在线节点 */
async function broadcast(channel, payload, guard) {
  await load();
  if (guard) {
    const sc = guard.scan(payload.text || '', { source: 'tool' });
    if (guard.decide(sc)) throw Object.assign(new Error('内容含疑似注入，已拒绝广播'), { status: 400 });
  }
  const entry = await publish(channel, { ...payload, meta: { ...(payload.meta || {}), origin: cache.nodeId } });
  const results = await Promise.all(cache.nodes.map(async (n) => {
    try {
      const r = await fetch(n.url + '/api/fed/ingest', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fed-Token': peerToken(n) },
        body: JSON.stringify({ channel, entry, from: { id: cache.nodeId, name: cache.nodeName } }),
        signal: AbortSignal.timeout(6000),
      });
      const j = await r.json().catch(() => ({}));
      return { id: n.id, name: n.name, ok: r.ok && j.ok, error: j.error };
    } catch (e) { return { id: n.id, name: n.name, ok: false, error: e.message }; }
  }));
  return { entry, results };
}

/** 接收远端推送（供 /api/fed/ingest 调用） */
async function ingest(channel, entry, from) {
  await load();
  if (!entry || !entry.id || typeof entry.text !== 'string') throw Object.assign(new Error('无效消息'), { status: 400 });
  // 原来只 slice 没清字符，channel 可以是 __proto__ / constructor，
  // 会摸到 Object.prototype 上的东西，push/some 行为不可预测。
  channel = cleanChannel(channel);
  cache.channels[channel] = cache.channels[channel] || [];
  if (cache.channels[channel].some((m) => m.id === entry.id)) return { ok: true, dup: true };
  cache.channels[channel].push({ ...entry, channel, remote: true });
  if (cache.channels[channel].length > cache.maxPerChannel) cache.channels[channel].splice(0, cache.channels[channel].length - cache.maxPerChannel);
  // 记录来源节点（未注册的自动登记为"临时"）
  if (from?.id && !cache.nodes.some((n) => n.id === from.id || n.remoteId === from.id)) {
    cache.nodes.push({ id: uid('peer_'), name: from.name || from.id, url: '', remoteId: from.id, remoteName: from.name, lastSeen: new Date().toISOString(), ok: true, ephemeral: true });
  }
  await save();
  return { ok: true };
}

// ───────────────────────── 知识库共享 ─────────────────────────

/**
 * 把本地文档推送到一个节点。
 * @param deps.getDocument(id) -> { name, type, text, meta }
 */
async function pushDocs(nodeId, docIds, deps) {
  await load();
  const n = cache.nodes.find((x) => x.id === nodeId);
  if (!n) throw Object.assign(new Error('节点不存在'), { status: 404 });
  const docs = [];
  for (const id of docIds) {
    const d = await deps.getDocument?.(id);
    if (d) docs.push(d);
  }
  if (!docs.length) throw Object.assign(new Error('没有可推送的文档'), { status: 400 });
  const r = await fetch(n.url + '/api/fed/kb/ingest', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fed-Token': peerToken(n) },
    body: JSON.stringify({ docs, from: { id: cache.nodeId, name: cache.nodeName } }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.error || 'HTTP ' + r.status);
  return j;
}

/** 列出远端节点的知识库目录 */
async function listRemoteKb(nodeId) {
  await load();
  const n = cache.nodes.find((x) => x.id === nodeId);
  if (!n) throw Object.assign(new Error('节点不存在'), { status: 404 });
  const r = await fetch(n.url + '/api/fed/kb/list', { headers: { 'X-Fed-Token': peerToken(n) }, signal: AbortSignal.timeout(10000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.error || 'HTTP ' + r.status);
  return j.docs;
}

/** 从远端拉取文档到本地 */
async function pullDocs(nodeId, docIds, deps) {
  await load();
  const n = cache.nodes.find((x) => x.id === nodeId);
  if (!n) throw Object.assign(new Error('节点不存在'), { status: 404 });
  const r = await fetch(n.url + '/api/fed/kb/get', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fed-Token': peerToken(n) },
    body: JSON.stringify({ ids: docIds }), signal: AbortSignal.timeout(30000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.error || 'HTTP ' + r.status);
  const added = [];
  for (const d of j.docs || []) {
    try { const nd = await deps.addDocument?.({ name: d.name, text: d.text, type: d.type || 'fed', meta: { ...d.meta, from: 'fed', sourceNode: j.from?.name } }); added.push(nd); } catch {}
  }
  return { added: added.length, docs: added };
}

module.exports = {
  setDataDir, load, save, authed, status, configure,
  addNode, removeNode, ping, pingAll,
  publish, read, broadcast, ingest,
  pushDocs, listRemoteKb, pullDocs,
  DEFAULT,
};
