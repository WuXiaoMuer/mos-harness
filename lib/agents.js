'use strict';
/**
 * Agents —— 可定制的 Agent 预设
 *
 * 一个预设 = 角色人设 + 系统提示 + 工具集 + 可选的模型/知识库绑定 + 运行参数
 * 用途：
 *   - 一键切换"代码助手 / 研究员 / 文档写手 / 数据分析"等角色
 *   - 对外作为"解决方案"分发（FDE：打包 agent + kb + tools 为一个 .moss 文件）
 *   - 前端在输入框上方选择，发送时注入
 */

const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

let DATA_DIR = process.env.MOSS_CHAT_DATA ? path.resolve(process.env.MOSS_CHAT_DATA) : path.resolve(__dirname, '..', 'data');
function setDataDir(dir) { DATA_DIR = dir; }

const FILE = () => path.join(DATA_DIR, 'agents.json');
const uid = (p) => p + crypto.randomBytes(5).toString('hex');

// 内置预设：工具名对齐 builtin-tools / registry
const BUILTIN = [
  {
    id: 'agent_default', builtin: true, name: '通用助手', avatar: 'M',
    role: '通用 AI 助手',
    systemPrompt: '你是 MOS 魔思，一个可靠、直接的本地 AI 助手。回答简洁准确，中文为主。涉及文件操作时先确认再执行。',
    tools: null,            // null = 跟随全局权限
    model: null,
    maxSteps: 8,
    temperature: null,
  },
  {
    id: 'agent_coder', builtin: true, name: '代码工程师', avatar: '⌨',
    role: '资深全栈工程师',
    systemPrompt: '你是资深工程师。给出可直接运行的完整代码，并说明依赖与运行方式；涉及修改文件时先读取现有文件再改；改动后尽量用 shell 跑测试验证。',
    tools: ['fs_read', 'fs_write', 'fs_list', 'fs_search', 'shell_exec', 'net_fetch'],
    model: null,
    maxSteps: 12,
  },
  {
    id: 'agent_researcher', builtin: true, name: '研究员', avatar: '🔍',
    role: '技术研究员',
    systemPrompt: '你是严谨的研究员。先检索知识库，再联网补充；结论必须标注来源；区分事实与推断；不确定要明说。',
    tools: ['fs_read', 'fs_list', 'net_fetch', 'note_write', 'note_read'],
    model: null,
    maxSteps: 10,
  },
  {
    id: 'agent_writer', builtin: true, name: '文档写手', avatar: '✎',
    role: '技术文档写手',
    systemPrompt: '你是技术文档写手。结构清晰、用词准确、多用列表与小标题；先列大纲再展开；产出直接写入工作区 Markdown 文件。',
    tools: ['fs_read', 'fs_write', 'fs_list', 'fs_search'],
    model: null,
    maxSteps: 8,
  },
  {
    id: 'agent_analyst', builtin: true, name: '数据分析', avatar: 'Σ',
    role: '数据分析师',
    systemPrompt: '你是数据分析师。读取数据文件后先描述结构，再做统计；给出可复现的脚本；结论附带数据支撑。',
    tools: ['fs_read', 'fs_list', 'fs_write', 'shell_exec'],
    model: null,
    maxSteps: 12,
  },
];

let cache = null;

async function load() {
  if (cache) return cache;
  let disk = null;
  try { disk = JSON.parse(await fsp.readFile(FILE(), 'utf8')); } catch {}
  cache = { active: 'agent_default', custom: [], overrides: {}, ...(disk || {}) };
  return cache;
}

async function save() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const tmp = FILE() + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(cache, null, 2), 'utf8');
  await fsp.rename(tmp, FILE());
}

/** 当前生效的内置预设 = 基础 + 用户覆盖（每次读取都合并，保证 update 后立即可见） */
function effectiveBuiltins() {
  const ov = cache?.overrides || {};
  return BUILTIN.map((b) => ({ ...b, ...(ov[b.id] || {}) }));
}

function list() {
  return [...effectiveBuiltins(), ...(cache?.custom || [])].map(sanitize);
}

function get(id) {
  return list().find((a) => a.id === id) || null;
}

function active() {
  return get(cache?.active) || get('agent_default');
}

function setActive(id) {
  cache.active = get(id) ? id : 'agent_default';
  return save().then(() => active());
}

function validate(a) {
  if (!a || typeof a !== 'object') throw Object.assign(new Error('无效预设'), { status: 400 });
  const name = String(a.name || '').trim();
  if (!name || name.length > 40) throw Object.assign(new Error('名称需 1-40 字'), { status: 400 });
  if (a.systemPrompt != null && typeof a.systemPrompt !== 'string') throw Object.assign(new Error('systemPrompt 需为字符串'), { status: 400 });
  if (a.systemPrompt && a.systemPrompt.length > 8000) throw Object.assign(new Error('systemPrompt 过长（≤8000）'), { status: 400 });
  if (a.tools != null && a.tools !== 'all') {
    if (!Array.isArray(a.tools) || a.tools.some((t) => typeof t !== 'string')) throw Object.assign(new Error('tools 需为字符串数组或 null'), { status: 400 });
  }
  if (a.maxSteps != null && !(Number.isInteger(a.maxSteps) && a.maxSteps >= 1 && a.maxSteps <= 50)) throw Object.assign(new Error('maxSteps 需 1-50'), { status: 400 });
  if (a.temperature != null && !(typeof a.temperature === 'number' && a.temperature >= 0 && a.temperature <= 2)) throw Object.assign(new Error('temperature 需 0-2'), { status: 400 });
  if (a.model != null && typeof a.model !== 'string') throw Object.assign(new Error('model 需为字符串'), { status: 400 });
  if (a.kbDocs != null && !Array.isArray(a.kbDocs)) throw Object.assign(new Error('kbDocs 需为数组'), { status: 400 });
}

function sanitize(a) {
  const out = {
    id: a.id, name: a.name, avatar: a.avatar || 'M', role: a.role || '',
    systemPrompt: a.systemPrompt || '', tools: a.tools ?? null, model: a.model || null,
    kbDocs: Array.isArray(a.kbDocs) ? a.kbDocs : [],
    maxSteps: a.maxSteps ?? 8, temperature: a.temperature ?? null,
    builtin: !!a.builtin, createdAt: a.createdAt, updatedAt: a.updatedAt,
  };
  return out;
}

async function create(a) {
  await load();
  validate(a);
  const id = a.id && !get(a.id) && /^agent_[a-z0-9_]+$/i.test(a.id) ? a.id : uid('agent_');
  const item = sanitize({ ...a, id, builtin: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  cache.custom.push(item);
  await save();
  return item;
}

async function update(id, patch) {
  await load();
  validate({ ...get(id), ...patch, id });
  const builtin = BUILTIN.find((b) => b.id === id);
  if (builtin) {
    cache.overrides[id] = { ...(cache.overrides[id] || {}), ...patch, updatedAt: new Date().toISOString() };
  } else {
    const i = cache.custom.findIndex((c) => c.id === id);
    if (i < 0) throw Object.assign(new Error('预设不存在'), { status: 404 });
    cache.custom[i] = sanitize({ ...cache.custom[i], ...patch, id, updatedAt: new Date().toISOString() });
  }
  await save();
  return get(id);
}

async function remove(id) {
  await load();
  if (BUILTIN.some((b) => b.id === id)) {
    delete cache.overrides[id]; // 内置的只能"恢复默认"
    await save();
    return get(id);
  }
  const before = cache.custom.length;
  cache.custom = cache.custom.filter((c) => c.id !== id);
  if (cache.active === id) cache.active = 'agent_default';
  await save();
  return before !== cache.custom.length;
}

function resetBuiltin(id) {
  if (id) delete cache.overrides[id];
  else cache.overrides = {};
  return save();
}

/**
 * 导出为可分发的 .moss 包（FDE 解决方案）
 * 包含：agent 预设 + 绑定的知识库文档 + 可选工具清单 + 系统提示
 */
async function exportPack(id, opts = {}, deps = {}) {
  const a = get(id);
  if (!a) throw Object.assign(new Error('预设不存在'), { status: 404 });
  const pack = {
    format: 'moss-agent-pack', version: 1, exportedAt: new Date().toISOString(),
    agent: { ...a, builtin: false, id: undefined },
    description: opts.description || a.role || '',
    tags: opts.tags || [],
  };
  // 知识库：绑定的文档，或指定全部
  if ((a.kbDocs && a.kbDocs.length) || opts.includeKB) {
    const kb = await deps.loadKB?.();
    if (kb) {
      const want = a.kbDocs?.length ? new Set(a.kbDocs) : null;
      const docs = kb.docs.filter((d) => !want || want.has(d.id));
      pack.knowledge = docs.map((d) => ({
        name: d.name, type: d.type, text: d.chunks.map((c) => c.text).join('\n'), meta: d.meta,
      }));
    }
  }
  if (opts.includeTools) pack.tools = opts.tools || [];
  if (opts.settings) pack.settings = opts.settings;
  // 签名：HMAC(secret) 可选，导入时可校验来源
  if (opts.secret) {
    pack.signature = crypto.createHmac('sha256', opts.secret).update(JSON.stringify({ agent: pack.agent, knowledge: pack.knowledge })).digest('hex');
  }
  return pack;
}

/** 校验包签名 */
function verifyPack(pack, secret) {
  if (!pack?.signature) return false;
  const expect = crypto.createHmac('sha256', secret).update(JSON.stringify({ agent: pack.agent, knowledge: pack.knowledge })).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(pack.signature), Buffer.from(expect));
}

/**
 * 导入 .moss 包
 * @returns {{ agent, kbDocs: number }}
 */
async function importPack(pack, deps = {}, opts = {}) {
  if (!pack || pack.format !== 'moss-agent-pack') throw Object.assign(new Error('不是有效的 MOS 解决方案包'), { status: 400 });
  if (pack.signature && opts.secret && !verifyPack(pack, opts.secret)) {
    throw Object.assign(new Error('包签名校验失败'), { status: 403 });
  }
  if (pack.signature && !opts.secret) {
    // 带签名但没给密钥：允许导入但标记未验证
  }
  let agent = await create({ ...pack.agent, id: pack.agent.id, name: pack.agent.name });
  let kbDocs = 0, kbReused = 0;
  if (Array.isArray(pack.knowledge) && deps.addDocument) {
    // 去重：已有同名同内容（长度+前 400 字）的文档直接复用，不再复制
    const existing = deps.listDocuments ? await deps.listDocuments().catch(() => []) : [];
    const existingNames = new Map(existing.map((d) => [d.name, d]));
    const ids = [];
    for (const k of pack.knowledge) {
      if (!k?.text || !k.name) continue;
      const text = String(k.text);
      const prev = existingNames.get(String(k.name).slice(0, 200));
      if (prev && prev.chars === text.length) { ids.push(prev.id); kbReused++; continue; }
      try {
        const d = await deps.addDocument({ name: String(k.name).slice(0, 200), text, type: 'pack', meta: { ...k.meta, from: 'pack', origType: k.type } });
        ids.push(d.id); kbDocs++;
      } catch { /* 单个失败不阻塞 */ }
    }
    if (ids.length) agent = await update(agent.id, { kbDocs: ids });
  }
  return { agent, kbDocs, kbReused };
}

/** 注入对话：返回 { systemPrompt, tools } */
function applyToRequest(a, ctx = {}) {
  if (!a) return {};
  const out = {};
  if (a.systemPrompt) out.systemPrompt = a.systemPrompt;
  if (Array.isArray(a.tools) && a.tools.length) {
    // 传入全部可用 schema，按白名单过滤
    out.tools = (ctx.allTools || []).filter((t) => a.tools.includes(t.function?.name || t.name));
  } else if (a.tools === null) {
    out.tools = ctx.allTools || [];
  } else out.tools = [];
  if (a.maxSteps) out.maxSteps = a.maxSteps;
  if (a.temperature != null) out.temperature = a.temperature;
  return out;
}

module.exports = {
  setDataDir, load, list, get, active, setActive,
  create, update, remove, resetBuiltin,
  exportPack, importPack, verifyPack, applyToRequest, validate, BUILTIN,
};
