'use strict';
/**
 * Auth —— 账户体系（零依赖）
 *
 * 设计：
 *   - 单机模式（users.enabled=false）：不校验，所有请求归属 owner（首个用户或内置 local）
 *   - 多用户模式（users.enabled=true）：除 /api/auth/* 与静态资源外全部需要 Bearer token
 *   - 角色：owner > admin > member
 *       owner  全部 + 系统设置 + 删除他人
 *       admin  账户管理 + 看所有数据 + 配置模型
 *       member 只能访问自己的会话/知识库/运行；共享资源可读
 *   - 密码：scrypt（N=16384,r=8,p=1）+ 16B salt
 *   - Token：HMAC-SHA256 签名的 JWT 子集（sub/role/exp），密钥首次启动随机生成持久化
 *   - 登录限流：同用户名 5 次失败锁 5 分钟
 *   - 所有数据增加 ownerId 字段；单机模式下的旧数据默认归 owner
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

let DATA_DIR = process.env.MOSS_CHAT_DATA
  ? path.resolve(process.env.MOSS_CHAT_DATA)
  : path.resolve(__dirname, '..', 'data');
function setDataDir(dir) { DATA_DIR = dir; }

const USERS_FILE = () => path.join(DATA_DIR, 'users.json');
const SECRET_FILE = () => path.join(DATA_DIR, '.auth-secret');
const SESSIONS_FILE = () => path.join(DATA_DIR, 'sessions.json');

const ROLES = ['owner', 'admin', 'member'];
const ROLE_RANK = { owner: 3, admin: 2, member: 1 };
const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_SALT = 16;

// ───────────────────────── 存储结构 ─────────────────────────
// users.json: { enabled: false, users: [{ id, username, passHash, salt, role, quota, createdAt, lastLoginAt, disabled }] }
// sessions.json: { [tokenHash]: { userId, issuedAt, expiresAt, ua, ip } }

let db = null;
let sessions = null;
let saveTimer = null;
const attempts = new Map(); // username -> { count, until }

const uid = (p) => p + crypto.randomBytes(6).toString('hex');

async function readJson(file, fb) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return fb; }
}
async function writeJson(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 10) + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

async function load() {
  if (db) return db;
  db = await readJson(USERS_FILE(), null);
  if (!db) {
    db = { enabled: false, users: [], createdAt: new Date().toISOString() };
    // 单机模式预置一个 owner，作为所有旧数据的归属
    db.users.push({
      id: 'u_local', username: 'local', passHash: null, salt: null,
      role: 'owner', createdAt: new Date().toISOString(), builtin: true,
    });
    await writeJson(USERS_FILE(), db);
  }
  if (!sessions) sessions = await readJson(SESSIONS_FILE(), {});
  return db;
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    try { await writeJson(USERS_FILE(), db); } catch {}
  }, 50);
}
async function flush() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (db) await writeJson(USERS_FILE(), db);
  if (sessions) await writeJson(SESSIONS_FILE(), sessions);
}

async function secret() {
  // 只有「文件不存在」才生成新密钥。
  // 原来 catch {} 吞掉所有错误（EACCES/EBUSY/EIO），读失败就覆盖写新密钥，
  // 结果所有已签发 token 瞬间失效、全员登出且没有任何日志。
  let s = '';
  try {
    s = (await fsp.readFile(SECRET_FILE(), 'utf8')).trim();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (s) return s;
  const next = crypto.randomBytes(48).toString('hex');
  await fsp.mkdir(DATA_DIR, { recursive: true });
  // wx：并发时只有一个能创建成功，避免两个实例各写一份
  try {
    await fsp.writeFile(SECRET_FILE(), next, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return next;
  } catch (e) {
    if (e.code === 'EEXIST') {
      // 别人刚创建好了，读回来用
      return (await fsp.readFile(SECRET_FILE(), 'utf8')).trim() || next;
    }
    throw e;
  }
}

// ───────────────────────── 密码 ─────────────────────────

function hashPassword(password, salt = crypto.randomBytes(MAX_SALT).toString('hex')) {
  const passHash = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return { salt, passHash };
}
function verifyPassword(password, salt, passHash) {
  if (!salt || !passHash) return false;
  const h = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 });
  const expected = Buffer.from(passHash, 'hex');
  return h.length === expected.length && crypto.timingSafeEqual(h, expected);
}

// ───────────────────────── Token ─────────────────────────

function b64url(buf) { return Buffer.from(buf).toString('base64url'); }

async function signToken(user, meta = {}) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Date.now();
  const payload = b64url(JSON.stringify({ sub: user.id, role: user.role, name: user.username, iat: now, exp: now + TOKEN_TTL_MS }));
  const sig = crypto.createHmac('sha256', await secret()).update(`${header}.${payload}`).digest('base64url');
  const token = `${header}.${payload}.${sig}`;
  // 记录会话（只存 hash）
  sessions[tokenHash(token)] = {
    userId: user.id, issuedAt: now, expiresAt: now + TOKEN_TTL_MS,
    ua: meta.ua ? String(meta.ua).slice(0, 200) : '', ip: meta.ip || '',
  };
  await flush();
  return token;
}

function tokenHash(token) { return crypto.createHash('sha256').update(token).digest('hex'); }

async function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const expected = crypto.createHmac('sha256', await secret()).update(`${header}.${payload}`).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let p;
  try { p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
  if (!p.exp || Date.now() > p.exp) return null;
  await load();
  if (db.enabled && !sessions[tokenHash(token)]) return null; // 已登出
  const user = db.users.find((u) => u.id === p.sub);
  if (!user || user.disabled) return null;
  return { user: publicUser(user), token: p };
}

async function revokeToken(token) {
  if (!token) return;
  await load();
  delete sessions[tokenHash(token)];
  await flush();
}

async function revokeAll(userId) {
  await load();
  for (const [h, s] of Object.entries(sessions)) if (s.userId === userId) delete sessions[h];
  await flush();
}

// ───────────────────────── 用户管理 ─────────────────────────

function publicUser(u) {
  return { id: u.id, username: u.username, role: u.role, quota: u.quota || {}, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt, disabled: !!u.disabled, builtin: !!u.builtin };
}

function assertEnabled() {
  if (!db.enabled) throw Object.assign(new Error('多用户模式未开启'), { status: 400 });
}
function assertName(name) {
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(String(name || ''))) {
    throw Object.assign(new Error('用户名需为 3-32 位字母/数字/_.-'), { status: 400 });
  }
}
function assertPass(pass) {
  if (typeof pass !== 'string' || pass.length < 8) {
    throw Object.assign(new Error('密码至少 8 位'), { status: 400 });
  }
}

async function countByRole(role) { return db.users.filter((u) => u.role === role && !u.builtin).length; }

/** 开启多用户：把 local owner 转成真实账户（必须提供密码） */
async function enable({ username, password }) {
  await load();
  if (db.enabled) throw Object.assign(new Error('已处于多用户模式'), { status: 400 });
  assertName(username); assertPass(password);
  const { salt, passHash } = hashPassword(password);
  const local = db.users.find((u) => u.id === 'u_local');
  if (local) {
    local.username = username; local.passHash = passHash; local.salt = salt; local.builtin = false;
  } else {
    db.users.push({ id: uid('u_'), username, passHash, salt, role: 'owner', createdAt: new Date().toISOString() });
  }
  db.enabled = true;
  db.enabledAt = new Date().toISOString();
  await flush();
  return publicUser(db.users.find((u) => u.username === username));
}

/** 关闭多用户：回到单机，所有数据归 local */
async function disable() {
  await load();
  if (!db.enabled) return { enabled: false };
  db.enabled = false;
  // 保留用户记录，但所有 session 失效
  sessions = {};
  await flush();
  return { enabled: false };
}

async function register({ username, password, role = 'member', invite }) {
  await load();
  assertEnabled();
  assertName(username); assertPass(password);
  if (db.registration === 'invite' && !db.invites?.includes(invite)) {
    throw Object.assign(new Error('邀请码无效'), { status: 403 });
  }
  if (db.registration === 'closed') {
    throw Object.assign(new Error('当前未开放注册'), { status: 403 });
  }
  if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
    throw Object.assign(new Error('用户名已存在'), { status: 409 });
  }
  // 注册一律 member；试图指定角色视为越权，直接拒绝
  if (role && role !== 'member') {
    throw Object.assign(new Error('注册时不能指定角色'), { status: 400 });
  }
  const r = 'member';
  const { salt, passHash } = hashPassword(password);
  const user = {
    id: uid('u_'), username, passHash, salt, role: r,
    quota: defaultQuota(), createdAt: new Date().toISOString(),
  };
  db.users.push(user);
  await flush();
  return publicUser(user);
}

async function login({ username, password }, meta = {}) {
  await load();
  assertEnabled();
  // 限流 key 必须归一化。原来直接用原始输入，
  // Admin / aDmin / admin 各算一份，穷举时轮换大小写就能绕过 5 次锁定。
  const key = String(username || '').toLowerCase().trim();
  const a = attempts.get(key);
  if (a && a.until > Date.now() && a.count >= 5) {
    throw Object.assign(new Error('尝试次数过多，请 5 分钟后再试'), { status: 429 });
  }
  const user = db.users.find((u) => u.username.toLowerCase() === key);
  if (!user || !verifyPassword(password, user.salt, user.passHash)) {
    const cur = attempts.get(key) || { count: 0, until: 0 };
    cur.count++;
    if (cur.count >= 5) cur.until = Date.now() + 5 * 60 * 1000;
    attempts.set(key, cur);
    throw Object.assign(new Error('用户名或密码错误'), { status: 401 });
  }
  if (user.disabled) throw Object.assign(new Error('账户已被禁用'), { status: 403 });
  attempts.delete(key);
  user.lastLoginAt = new Date().toISOString();
  await flush();
  const token = await signToken(user, meta);
  return { token, user: publicUser(user) };
}

function defaultQuota() {
  return { dailyTokens: null, dailyModelCalls: null, maxChats: null, maxKbDocs: null, tools: null };
}

async function listUsers() {
  await load();
  return db.users.filter((u) => !u.builtin || db.enabled).map(publicUser);
}

async function getUser(id) {
  await load();
  const u = db.users.find((x) => x.id === id);
  return u ? publicUser(u) : null;
}

async function updateUser(id, patch, byUser) {
  await load();
  const u = db.users.find((x) => x.id === id);
  if (!u) throw Object.assign(new Error('用户不存在'), { status: 404 });
  if (!byUser) throw Object.assign(new Error('需要操作者'), { status: 401 });
  const byRank = ROLE_RANK[byUser.role] || 0;
  const targetRank = ROLE_RANK[u.role] || 0;
  const isSelf = byUser.id === id;

  // 规则 1：非 admin 不能改任何人的角色/禁用/配额
  const wantsPrivilege = patch.role !== undefined || patch.disabled !== undefined || patch.quota !== undefined;
  if (wantsPrivilege && !isAdmin(byUser)) {
    throw Object.assign(new Error('无权修改用户权限'), { status: 403 });
  }
  // 规则 2：非 owner 只能操作严格低于自己角色的用户；owner 可操作所有人
  if (!isSelf && byUser.role !== 'owner' && byRank <= targetRank) {
    throw Object.assign(new Error('无权修改同级或更高角色的用户'), { status: 403 });
  }
  // 规则 3：任何人不能给自己改角色（防止 self-promote）
  if (patch.role !== undefined && isSelf) {
    throw Object.assign(new Error('不能修改自己的角色'), { status: 403 });
  }
  // 规则 4：只有 owner 可以授予 owner 或 admin
  if ((patch.role === 'owner' || patch.role === 'admin') && byUser.role !== 'owner') {
    throw Object.assign(new Error(`只有 owner 可以授予 ${patch.role}`), { status: 403 });
  }
  // 规则 5：最后一个 owner 不能被降级
  if (u.role === 'owner' && patch.role && patch.role !== 'owner') {
    if (db.users.filter((x) => x.role === 'owner').length <= 1) {
      throw Object.assign(new Error('不能降级最后一个 owner'), { status: 400 });
    }
  }

  if (patch.role) u.role = patch.role;
  if (patch.disabled !== undefined) u.disabled = !!patch.disabled;
  if (patch.quota) u.quota = { ...defaultQuota(), ...u.quota, ...patch.quota };
  if (patch.password) {
    assertPass(patch.password);
    const { salt, passHash } = hashPassword(patch.password);
    u.salt = salt; u.passHash = passHash;
    await revokeAll(id);
  }
  await flush();
  return publicUser(u);
}

async function deleteUser(id, byUser) {
  await load();
  const u = db.users.find((x) => x.id === id);
  if (!u) throw Object.assign(new Error('用户不存在'), { status: 404 });
  // 顺序：先挡「删自己」和「删 owner」，再查角色等级，
  // 这样原有语义（400）保持不变，又补上了越权删除。
  if (byUser && byUser.id === id) throw Object.assign(new Error('不能删除自己'), { status: 400 });
  if (u.role === 'owner') throw Object.assign(new Error('不能删除 owner'), { status: 400 });
  // 删除权限校验：原来只挡了 owner 和自己，任何 member 知道 id 就能删别人。
  // 规则：admin 起步才能删；且不能删同级或更高角色。
  if (byUser) {
    if (!isAdmin(byUser)) {
      throw Object.assign(new Error('无权删除用户'), { status: 403 });
    }
    const myRank = ROLE_RANK[byUser.role] || 0;
    const targetRank = ROLE_RANK[u.role] || 0;
    if (myRank <= targetRank) {
      throw Object.assign(new Error('无权删除同级或更高角色的用户'), { status: 403 });
    }
  }
  db.users = db.users.filter((x) => x.id !== id);
  await revokeAll(id);
  await flush();
  return true;
}

async function changePassword(id, oldPass, newPass) {
  await load();
  const u = db.users.find((x) => x.id === id);
  if (!u) throw Object.assign(new Error('用户不存在'), { status: 404 });
  if (!verifyPassword(oldPass, u.salt, u.passHash)) throw Object.assign(new Error('原密码错误'), { status: 401 });
  assertPass(newPass);
  const { salt, passHash } = hashPassword(newPass);
  u.salt = salt; u.passHash = passHash;
  await revokeAll(id);
  await flush();
  return true;
}

// ───────────────────────── 注册策略 / 邀请码 ─────────────────────────

async function setRegistration(mode, invites) {
  await load();
  if (!['open', 'invite', 'closed'].includes(mode)) throw Object.assign(new Error('无效模式'), { status: 400 });
  db.registration = mode;
  if (Array.isArray(invites)) db.invites = invites.filter(Boolean);
  await flush();
  return { registration: db.registration, invites: db.invites || [] };
}
async function createInvite() {
  await load();
  const code = crypto.randomBytes(4).toString('hex');
  db.invites = db.invites || [];
  db.invites.push(code);
  await flush();
  return code;
}

/** 撤销一个未使用的邀请码 */
async function revokeInvite(code) {
  await load();
  const c = String(code || '').trim();
  if (!c) throw Object.assign(new Error('缺少邀请码'), { status: 400 });
  db.invites = (db.invites || []).filter((x) => x !== c);
  await flush();
  return { ok: true, remaining: db.invites.length };
}

/** 列出未使用邀请码 */
async function listInvites() {
  await load();
  return db.invites || [];
}
async function useInvite(code) {
  await load();
  db.invites = (db.invites || []).filter((c) => c !== code);
  await flush();
}

// ───────────────────────── 权限判定 ─────────────────────────

/**
 * 请求中间件：
 *   - 单机：返回 local owner
 *   - 多用户：校验 Bearer，无效抛 401
 */
async function authenticate(req) {
  await load();
  if (!db.enabled) {
    const local = db.users.find((u) => u.id === 'u_local') || db.users[0];
    return { user: publicUser(local), mode: 'single' };
  }
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : (req.headers['x-auth-token'] || '').trim();
  const v = await verifyToken(token);
  if (!v) throw Object.assign(new Error('未登录或登录已过期'), { status: 401 });
  return { user: v.user, mode: 'multi', token: v.token };
}

function can(role, need) { return (ROLE_RANK[role] || 0) >= (ROLE_RANK[need] || 0); }
function isAdmin(user) { return can(user?.role, 'admin'); }
function isOwner(user) { return user?.role === 'owner'; }

/** 资源归属：owner/admin 可访问全部；member 只能自己的（共享资源除外） */
function canAccess(user, resource) {
  if (!resource) return true;
  if (isAdmin(user)) return true;
  return resource.ownerId === user.id || resource.shared === true;
}

function statusOf() { return db ? db.enabled : false; }

module.exports = {
  setDataDir,
  load, flush,
  ROLES, can, isAdmin, isOwner, canAccess,
  authenticate, statusOf,
  enable, disable, register, login, logout: revokeToken, revokeAll,
  listUsers, getUser, updateUser, deleteUser, changePassword,
  setRegistration, createInvite, useInvite, revokeInvite, listInvites,
  verifyToken, publicUser, defaultQuota,
  hashPassword, verifyPassword,
};
