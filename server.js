'use strict';
/**
 * MOS 魔思 - 本地任务图智能体
 * 零依赖：仅使用 Node.js 内置模块（需 Node 18+，实测 Node 24）
 */
const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const zlib = require('zlib');

// Windows 控制台默认 GBK，中文会乱码；切成 UTF-8
try {
  if (process.platform === 'win32' && process.stdout.isTTY) {
    require('child_process').execSync('chcp 65001', { stdio: 'ignore' });
    process.stdout.write('', 'utf8');
  }
} catch {
  /* 非交互环境忽略 */
}

// 核心能力模块
const ctxlib = require('./lib/context');
const memlib = require('./lib/memory');
const statslib = require('./lib/stats');
const toolslib = require('./lib/tools');
const docslib = require('./lib/docs');
const { TaskTrace, saveTask, extractFiles } = require('./lib/tasks');
const retrylib = require('./lib/retry');
const freepoollib = require('./lib/freepool');
const opencodelib = require('./lib/opencode');
const guard = require('./lib/guard');
const authlib = require('./lib/auth');
const emblib = require('./lib/embeddings');
const agentslib = require('./lib/agents');
const fedlib = require('./lib/federation');
const policylib = require('./lib/policy');
const afdianlib = require('./lib/afdian');
const captchalib = require('./lib/captcha');
const pluginslib = require('./lib/plugins');
const toolsmithlib = require('./lib/toolsmith');
const previewlib = require('./lib/preview');
const reportlib = require('./lib/report');
let reindexJob = null;
const { createHarness } = require('./lib/harness');
const { callModel: harnessCallModel } = require('./lib/modelcall');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');

// 读取 .env（极简实现，避免引入 dotenv 依赖）
(function loadDotEnv() {
  const candidates = [
    path.join(ROOT, '.env'),
    process.execPath ? path.join(path.dirname(process.execPath), '.env') : null,
  ].filter(Boolean);
  for (const file of candidates) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const eq = s.indexOf('=');
      if (eq < 0) continue;
      const k = s.slice(0, eq).trim();
      let v = s.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (k && process.env[k] === undefined) process.env[k] = v;
    }
  }
})();

// 静态资源：打包后由 assets.js 的 import 声明嵌入，源码模式回落到 fs
let ASSET_GET = () => null;
let EMBEDDED_MODE = false;
try {
  // eslint-disable-next-line global-require
  const mod = require('./assets.js');
  ASSET_GET = mod.getAsset;
  EMBEDDED_MODE = mod.hasEmbedded();
} catch {
  ASSET_GET = () => null;
  EMBEDDED_MODE = false;
}

// 数据目录：MOSS_CHAT_DATA 可覆盖；缺省放在可执行文件同级 data/
const IS_PACKED =
  EMBEDDED_MODE ||
  /[\\/](moss-chat|moss-agent|mos-harness|mos|MOSS Chat|MOSS 魔思 Agent|MOSS Agent)(?:-[^\\/]*)?(\.exe)?$/i.test(process.execPath || '');
const dataRoot = (() => {
  if (process.env.MOSS_CHAT_DATA) return path.resolve(process.env.MOSS_CHAT_DATA);
  // 打包后 process.execPath 指向 exe，取它所在目录
  const base = IS_PACKED ? path.dirname(process.execPath) : ROOT;
  return path.join(base, 'data');
})();
const DATA_DIR = dataRoot;
const CHAT_DIR = path.join(DATA_DIR, 'chats');
const CONFIG_FILE = path.join(DATA_DIR, 'configs.json');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';

// ── 连接与并发上限 ──
// 放在文件顶部：SSE 处理函数在这之后定义，能直接用。
// 上限可通过环境变量调整，默认值按单机 2C4G 估的。
const MAX_CONNECTIONS = Number(process.env.MOS_MAX_CONNECTIONS) || 512;
const MAX_SSE = Number(process.env.MOS_MAX_SSE) || 128;
let sseActive = 0;

/** 申请一个 SSE 槽位；满了返回 null，调用方回 429 */
function acquireSse() {
  if (sseActive >= MAX_SSE) return null;
  sseActive++;
  let freed = false;
  return () => {
    if (freed) return;
    freed = true;
    sseActive = Math.max(0, sseActive - 1);
  };
}

// ── Agent Harness ──
// 工作区解析顺序：环境变量 → 旧版 MOSS-Chat-Workspace → ~/MOS-Workspace → data/workspace
// 解析出来的目录如果建不出来（只读文件系统、home 不可写），就退回 data/workspace，
// 避免 agent 一上来就 ENOENT。
const LEGACY_WORKSPACE = path.join(os.homedir(), 'MOSS-Chat-Workspace');

function pickWorkspace() {
  const explicit = process.env.MOS_CHAT_WORKSPACE || process.env.MOSS_CHAT_WORKSPACE;
  const candidates = [];
  if (explicit) candidates.push(path.resolve(explicit));
  candidates.push(LEGACY_WORKSPACE);
  candidates.push(path.join(os.homedir(), 'MOS-Workspace'));
  candidates.push(path.join(DATA_DIR, 'workspace'));

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      // 确认真的能写，不只是存在
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch { /* 试下一个 */ }
  }
  return path.join(DATA_DIR, 'workspace');
}

const WORKSPACE = pickWorkspace();
if (process.env.MOS_CHAT_WORKSPACE || process.env.MOSS_CHAT_WORKSPACE) {
  const want = path.resolve(process.env.MOS_CHAT_WORKSPACE || process.env.MOSS_CHAT_WORKSPACE);
  if (want !== WORKSPACE) {
    console.warn(`[workspace] 指定目录 ${want} 不可用，已回退到 ${WORKSPACE}`);
  }
}
const HARNESS = createHarness({
  dataDir: DATA_DIR,
  workspace: WORKSPACE,
  callModel: (cfg, messages, opts) => harnessCallModel(cfg, messages, opts),
});
const { registry: TOOL_REG, hooks: HOOKS, approval: APPROVAL, agent: AGENT, executor: EXECUTOR } = HARNESS;

// 通用网络代理（Gemini 这类对出口地区有要求的服务需要）。
// 代理地址只从 MOSS_CHAT_PROXY 读取，不设默认值；MOS 不关心代理后面是什么软件。
const NETPROXY = require('./lib/netproxy');
NETPROXY.configure(process.env.MOSS_CHAT_PROXY || '');

// 让 toolslib.callTool 能执行 registry 里的插件工具
toolslib.attachRegistry(TOOL_REG, WORKSPACE);

// ───────────────────────── 工具函数 ─────────────────────────
const uid = (p = '') => p + crypto.randomBytes(8).toString('hex');

// ───────── plugins / toolsmith init ─────────
pluginslib.init({ registry: TOOL_REG, hooks: HOOKS });
toolsmithlib.init({ registry: TOOL_REG, hooks: HOOKS });

setTimeout(async () => {
  try {
    const r = await toolsmithlib.loadAll();
    const ok = r.filter((x) => x.ok).length;
    if (r.length) console.log(`  custom tools: ${ok}/${r.length} loaded`);
  } catch (e) { console.warn('  custom tools load failed:', e.message); }
  try {
    const r = await pluginslib.loadAll();
    const ok = r.filter((x) => x.ok).length;
    if (r.length) console.log(`  plugins: ${ok}/${r.length} loaded`);
  } catch (e) { console.warn('  plugins load failed:', e.message); }
}, 800);

// 会话列表元数据缓存：按「文件 mtime + 大小」判断是否失效，避免每次刷新侧栏都全量读会话
const chatMetaCache = new Map();
// 配置缓存：配置只在写接口里变更，读路径不必每次解析 + 跑迁移
let configCache = null;
let configInflight = null;

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

// 会话文件只在磁盘上存一份紧凑 JSON：少一半体积，序列化也更快
async function writeJson(file, data, opts = {}) {
  const pretty = opts.pretty !== false;
  const tmp = file + '.tmp';
  await fsp.writeFile(tmp, pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data), 'utf8');
  await fsp.rename(tmp, file);
  // 写入后让相关缓存失效，避免下一次读列表时拿到旧元数据/旧配置
  if (file.startsWith(CHAT_DIR + path.sep)) chatMetaCache.delete(file);
  if (file === CONFIG_FILE) configCache = null;
}

// ───────────────────────── 默认配置 ─────────────────────────
// API Key 一律从环境变量读取，源码与仓库中不出现任何真实密钥。
const MOSS_KEY = process.env.MOSS_API_KEY || '';
const MOYUHUT_KEY = process.env.MOYUHUT_API_KEY || '';
const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY || '';
const ZHIPU_KEY = process.env.ZHIPU_API_KEY || '';
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const PROXY_URL = process.env.MOSS_CHAT_PROXY || '';
// 发布模式：MOSS_CHAT_RELEASE=1 时不内置任何模型供应商，只保留「接入中转站」引导。
// 适合对外分发：用户自带 Key / 中转站地址，项目方通过中转站推广、广告位、爱发电获得收益。
const RELEASE_MODE = /^(1|true|yes)$/i.test(process.env.MOSS_CHAT_RELEASE || '');

// ───────────────────────── Guard helpers ─────────────────────────
/** 把外部文本（记忆/知识库/网页）隔离后注入上下文 */
function guardIsolate(text, source, meta = {}) {
  try {
    const { text: isolated, scan } = guard.isolate(String(text ?? ''), { source, maxChars: 12000 });
    if (scan.level !== 'none') {
      guard.recordScan(scan, { ...meta, phase: meta.phase || source });
      if (scan.level === 'high' || scan.level === 'critical') {
        console.warn(`[guard] ${source} 注入告警 level=${scan.level} signals=${scan.signals.join(',')}`);
      }
    }
    return isolated;
  } catch {
    return String(text ?? '');
  }
}

/** 工具输出 → 模型可见的安全文本 */
function guardToolContent(text, toolName, maxChars = 8000, meta = {}) {
  try {
    let s = String(text ?? '');
    if (s.length > maxChars) s = s.slice(0, maxChars) + '…[truncated]';
    const { text: isolated, scan } = guard.isolate(s, { source: 'tool', id: toolName, maxChars });
    if (scan.level !== 'none') guard.recordScan(scan, { ...meta, tool: toolName, phase: 'tool-result' });
    return isolated;
  } catch {
    return String(text ?? '').slice(0, maxChars);
  }
}

/** 工具执行前的 Guard 门禁：白名单 / 越界 / 危险命令 / SSRF / 参数注入 */
async function guardGate(toolName, args, meta = {}) {
  try {
    await guard.loadPolicy();
    const workspace = toolslib.workdir();
    if (!guard.toolAllowed(toolName)) {
      await guard.recordBlock(toolName, args, { severity: 'high', reason: `strict 模式：工具「${toolName}」不在白名单` }, meta);
      return { ok: false, reason: `strict 模式下工具「${toolName}」未被允许` };
    }
    const av = guard.checkAction(toolName, args, { workspace });
    if (!av.ok) {
      await guard.recordBlock(toolName, args, av, meta);
      return av;
    }
    const argScan = guard.scan(JSON.stringify(args || {}), { source: 'tool' });
    if (guard.decide(argScan)) {
      await guard.recordScan(argScan, { ...meta, tool: toolName, phase: 'args' });
      return { ok: false, reason: `参数含疑似注入（${argScan.signals.join(', ')}）`, severity: 'high' };
    }
    return { ok: true };
  } catch (e) {
    return { ok: true }; // guard 自身故障不阻塞业务
  }
}

/** 目录总大小（字节） */
async function dirSize(dir) {
  let total = 0;
  const walk = async (d, depth) => {
    if (depth > 6) return;
    let entries;
    try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const fp = path.join(d, e.name);
      if (e.isDirectory()) await walk(fp, depth + 1);
      else if (e.isFile()) { try { total += (await fsp.stat(fp)).size; } catch {} }
    }
  };
  await walk(dir, 0);
  return total;
}

function defaultConfigs() {  const base = 'https://api.mosi.cn';
  const mk = (o) => ({
    id: uid('cfg_'),
    baseUrl: base,
    apiKey: MOSS_KEY,
    protocol: 'openai-chat',
    maxTokens: 8192,
    temperature: null,
    topP: null,
    topK: null,
    presencePenalty: null,
    frequencyPenalty: null,
    reasoningEffort: 'default', // none | low | medium | high
    reasoningBudget: null,
    streamMode: 'auto',
    concurrency: 3,
    timeoutMs: 180000,
    systemPrompt: '',
    contextBudget: 24000, // 上下文 token 预算
    features: {
      memory: true, // 注入长期记忆
      kb: true, // 注入知识库检索
      tools: null, // null = 跟随权限层自动；false = 显式禁用
      keepRecent: 8,
      kbTopK: 4,
    },
    usable: true,
    createdAt: new Date().toISOString(),
    ...o,
  });

  // ── 发布模式：零内置模型，只给一个中转站引导 ──
  if (RELEASE_MODE) {
    const list = [
      mk({
        name: '接入中转站 / 自有 API',
        model: '',
        baseUrl: '',
        apiKey: '',
        protocol: 'openai-chat',
        usable: false,
        isDefault: true,
        note: '本版本不内置模型。请填入 OpenAI 兼容中转站地址、模型名与 Key；也可在「添加模型」中选择 Gemini / Anthropic 协议。',
        kind: 'relay-guide',
      }),
    ];
    return { activeId: list[0].id, configs: list };
  }

  const list = [
    mk({
      name: 'Nex-N2.6 · 免费多模态',
      model: 'nex-n2.6',
      protocol: 'openai-chat',
      note: '推理模型：max_tokens 会被思维链占用，建议 ≥2048。支持文本/图片/视频入参、函数调用。限时免费 0 积分。',
      isDefault: true,
    }),
    mk({
      name: 'MOSS-VL-1.0 · 免费视觉',
      model: 'moss-vl-1.0',
      protocol: 'openai-chat',
      maxTokens: 4096,
      streamMode: 'nonstream',
      note: 'Beta 视觉理解模型，纯图片/视频→文本，无思维链。只接受带图的请求，纯文本会 400。不支持流式。限时免费。',
      isDefault: true,
    }),
    mk({
      name: 'MOSS-VL-Realtime-1.0 · 免费实时',
      model: 'moss-vl-realtime-1.0',
      protocol: 'realtime',
      usable: false,
      note: '实时视频理解，只能走 WebSocket：wss://api.mosi.cn/v1/realtime?model=moss-vl-realtime-1.0。本对话工具不支持，仅作占位说明。限时免费。',
      isDefault: true,
    }),
    mk({
      name: 'OpenRouter · 免费路由',
      model: 'openrouter/free',
      baseUrl: 'https://openrouter.ai/api',
      apiKey: OPENROUTER_KEY,
      protocol: 'openai-chat',
      maxTokens: 8192,
      concurrency: 2,
      timeoutMs: 180000,
      contextBudget: 60000,
      note: 'OpenRouter 自动路由到可用免费模型（每次可能不同）。实测可路由到 recursive/flint-v1.0:free 等。',
    }),
    mk({
      name: 'OpenRouter · Nemotron 3.5 Super VL',
      model: 'nvidia/nemotron-3.5-super-vl:free',
      baseUrl: 'https://openrouter.ai/api',
      apiKey: OPENROUTER_KEY,
      protocol: 'openai-chat',
      maxTokens: 8192,
      concurrency: 2,
      contextBudget: 60000,
      note: 'NVIDIA 多模态免费模型，支持图片输入。',
    }),
    mk({
      name: 'OpenRouter · Particle 1',
      model: 'particle-ai/particle-1:free',
      baseUrl: 'https://openrouter.ai/api',
      apiKey: OPENROUTER_KEY,
      protocol: 'openai-chat',
      maxTokens: 8192,
      concurrency: 2,
      contextBudget: 60000,
      note: 'Particle AI 免费模型。',
    }),
    mk({
      name: 'GLM-4.7-Flash · 智谱免费',
      model: 'glm-4.7-flash',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      apiKey: ZHIPU_KEY,
      protocol: 'openai-chat',
      maxTokens: 8192,
      concurrency: 3,
      timeoutMs: 180000,
      contextBudget: 32000,
      note: '智谱 GLM-4.7-Flash，推理模型：思维链会占用 max_tokens（实测一次思考 460 token），建议 max_tokens ≥2048，否则正文为空。支持 prompt 缓存。',
    }),
    mk({
      name: 'Gemini · 3 Flash',
      model: 'gemini-3-flash-preview',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: GEMINI_KEY,
      protocol: 'gemini',
      maxTokens: 8192,
      concurrency: 3,
      timeoutMs: 120000,
      contextBudget: 128000,
      // 代理地址不设默认值：用户在 .env 里配 MOSS_CHAT_PROXY 才走代理
      proxy: PROXY_URL,
      note: 'Gemini 3 Flash 预览版。部分地区需要走代理访问，请在 .env 中配置 MOSS_CHAT_PROXY（任意 HTTP 代理地址均可）。',
    }),
    mk({
      name: 'Gemini · Flash Latest',
      model: 'gemini-flash-latest',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: GEMINI_KEY,
      protocol: 'gemini',
      maxTokens: 8192,
      concurrency: 3,
      timeoutMs: 120000,
      contextBudget: 128000,
      proxy: PROXY_URL,
      note: 'Gemini Flash 最新版（官方别名，自动指向当前可用的 flash 模型）。需要时配置 MOSS_CHAT_PROXY 走代理。',
    }),
  ];
  return { activeId: list[0].id, configs: list };
}

async function loadConfigs() {
  const stamp = await fsp.stat(CONFIG_FILE).catch(() => null);
  if (stamp && configCache && configCache.mtimeMs === stamp.mtimeMs && configCache.size === stamp.size) {
    // 返回副本：调用方可能就地修改后保存，不能污染缓存
    return structuredClone(configCache.st);
  }
  if (!configInflight) {
    configInflight = loadConfigsInner().finally(() => {
      configInflight = null;
    });
  }
  return structuredClone(await configInflight);
}

async function loadConfigsInner() {
  let st = await readJson(CONFIG_FILE, null);
  const defaults = defaultConfigs();

  if (!st || !Array.isArray(st.configs) || st.configs.length === 0) {
    st = defaults;
    await writeJson(CONFIG_FILE, st);
  } else {
    let changed = false;

    // 迁移 1：补齐新增字段
    for (const c of st.configs) {
      if (!c.streamMode) {
        c.streamMode = c.model === 'moss-vl-1.0' ? 'nonstream' : 'auto';
        changed = true;
      }
      if (c.contextBudget == null) {
        c.contextBudget = 24000;
        changed = true;
      }
      if (!c.reasoningEffort) {
        c.reasoningEffort = 'default';
        changed = true;
      }
      if (!c.features) {
        c.features = { memory: true, kb: true, tools: null, keepRecent: 8, kbTopK: 4 };
        changed = true;
      } else {
        const df = { memory: true, kb: true, tools: null, keepRecent: 8, kbTopK: 4 };
        for (const [k, v] of Object.entries(df)) {
          if (c.features[k] === undefined) {
            c.features[k] = v;
            changed = true;
          }
        }
        // 旧版本把 tools 写成 false 当「默认」，这里升级为 null（跟随权限）
        if (c.features.tools === false && c._toolsMigrated !== true) {
          c.features.tools = null;
          c._toolsMigrated = true;
          changed = true;
        }
      }
      for (const f of ['topK', 'presencePenalty', 'frequencyPenalty', 'reasoningBudget']) {
        if (c[f] === undefined) {
          c[f] = null;
          changed = true;
        }
      }
    }

    // 迁移 2：补齐缺失的内置配置（按 baseUrl + model 判重，不覆盖用户改动）
    const sig = (c) => `${(c.baseUrl || '').replace(/\/+$/, '')}|${c.model}`;
    const existing = new Set(st.configs.map(sig));
    for (const d of defaults.configs) {
      if (!existing.has(sig(d))) {
        // 若同名已存在则不重复添加
        if (st.configs.some((c) => c.name === d.name)) continue;
        st.configs.push(d);
        changed = true;
      }
    }

    // 迁移 3：为空 Key 的内置配置补上环境变量里的 Key
    for (const c of st.configs) {
      if (!c.apiKey) {
        if ((c.baseUrl || '').includes('api.mosi.cn') && MOSS_KEY) {
          c.apiKey = MOSS_KEY;
          changed = true;
        } else if ((c.baseUrl || '').includes('moyuhut.top') && MOYUHUT_KEY) {
          c.apiKey = MOYUHUT_KEY;
          changed = true;
        }
      }
    }

    // 迁移 4：把内置配置排到前面（保持各自相对顺序），用户自建的排后面
    const builtinOrder = new Map(defaults.configs.map((d, i) => [sig(d), i]));
    const head = [];
    const tail = [];
    for (const c of st.configs) {
      if (builtinOrder.has(sig(c))) head.push(c);
      else tail.push(c);
    }
    head.sort((a, b) => builtinOrder.get(sig(a)) - builtinOrder.get(sig(b)));
    const reordered = [...head, ...tail];
    if (reordered.some((c, i) => c !== st.configs[i])) {
      st.configs = reordered;
      changed = true;
    }

    if (changed) await writeJson(CONFIG_FILE, st);
  }

  // activeId 必须指向一个「可对话」的配置，否则回退到第一个可用的
  const canChat = (c) => c && c.usable !== false && c.protocol !== 'realtime';
  const cur = st.configs.find((c) => c.id === st.activeId);
  if (!canChat(cur)) {
    const fallback = st.configs.find(canChat) || st.configs[0];
    if (fallback && fallback.id !== st.activeId) {
      st.activeId = fallback.id;
      await writeJson(CONFIG_FILE, st);
    }
  }
  const stamp = await fsp.stat(CONFIG_FILE).catch(() => null);
  if (stamp) configCache = { mtimeMs: stamp.mtimeMs, size: stamp.size, st };
  return st;
}

const saveConfigs = (st) => writeJson(CONFIG_FILE, st);

// ───────────────────────── 并发信号量 ─────────────────────────
const queues = new Map();

function acquire(configId, limit) {
  const cap = Math.max(1, Number(limit) || 1);
  let q = queues.get(configId);
  if (!q) {
    q = { running: 0, waiters: [] };
    queues.set(configId, q);
  }
  if (q.running < cap) {
    q.running++;
    return Promise.resolve(() => release(q));
  }
  return new Promise((resolve) => {
    q.waiters.push(() => resolve(() => release(q)));
  });
}

function release(q) {
  q.running = Math.max(0, q.running - 1);
  const next = q.waiters.shift();
  if (next) next();
  else q.running = q.running;
}

// ───────────────────────── SSE 解析 ─────────────────────────
async function* sseEvents(stream) {
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let eventName = null;
  let dataLines = [];

  const flush = () => {
    if (dataLines.length === 0) {
      eventName = null;
      return null;
    }
    const evt = { event: eventName, data: dataLines.join('\n') };
    eventName = null;
    dataLines = [];
    return evt;
  };

  const stream2 = stream;
  for await (const chunk of stream2) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      const line = raw.replace(/\r$/, '');
      if (line === '') {
        const evt = flush();
        if (evt) yield evt;
        continue;
      }
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
  }
  buf += decoder.decode();
  if (buf.trim()) {
    const line = buf.replace(/\r$/, '');
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  const evt = flush();
  if (evt) yield evt;
}

// 统一拼接上游 URL：baseUrl 可以带或不带 /v1，都能正确工作
function apiUrl(baseUrl, endpoint) {
  let base = String(baseUrl || '').trim().replace(/\/+$/, '');
  // 去掉用户可能误填的完整端点路径
  base = base.replace(/\/chat\/completions$|\/responses$|\/messages$|\/models$/i, '');
  // 若末尾已是 /v1（或 /v1beta 之类），不再重复追加
  if (!/\/v\d+[a-z0-9]*$/i.test(base)) base += '/v1';
  return base + endpoint;
}

// ───────────────────────── 上游调用 ─────────────────────────
/**
 * 清洗消息序列，确保符合 OpenAI 工具调用协议：
 *   1. role:'tool' 消息必须带非空 tool_call_id
 *   2. 每个 tool 消息必须能对应到前面 assistant.tool_calls 里的某个 id
 *   3. assistant.tool_calls 里每个 id 都必须有对应的 tool 响应（否则上游可能拒绝）
 *   4. 残缺的 tool_call（没有 id 或没有 name）直接丢弃
 */
function sanitizeToolMessages(messages) {
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];

    // 工具消息：必须有合法 id，且前面出现过
    if (m.role === 'tool') {
      const id = m.tool_call_id;
      if (!id || typeof id !== 'string' || !id.trim()) continue; // 丢弃残缺
      const hasOwner = out.some(
        (x) => x.role === 'assistant' && Array.isArray(x.tool_calls) && x.tool_calls.some((tc) => tc.id === id)
      );
      if (!hasOwner) continue; // 孤立响应，丢弃
      out.push({ role: 'tool', tool_call_id: id, content: m.content == null ? '' : String(m.content) });
      continue;
    }

    // assistant 带工具调用：清洗每个调用的 id/name
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const cleaned = m.tool_calls
        .filter((tc) => tc && tc.id && typeof tc.id === 'string' && tc.id.trim())
        .map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.function?.name || tc.name || '',
            arguments:
              typeof tc.function?.arguments === 'string'
                ? tc.function.arguments
                : JSON.stringify(tc.function?.arguments ?? tc.arguments ?? {}),
          },
        }))
        .filter((tc) => tc.function.name);

      if (!cleaned.length) {
        // 没有合法调用的 assistant 消息降级为普通文本
        const c = m.content == null ? '' : String(m.content);
        if (c.trim()) out.push({ role: 'assistant', content: c });
        continue;
      }
      out.push({ role: 'assistant', content: m.content == null ? '' : String(m.content), tool_calls: cleaned });
      continue;
    }

    out.push(m);
  }

  // 清理：某些上游要求 tool_calls 必须有响应，否则报错
  // 若 assistant 的某个 tool_call 后面没有对应 tool 消息，补一条占位说明
  const final = [];
  for (let i = 0; i < out.length; i++) {
    const m = out[i];
    final.push(m);
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        // 检查后面紧跟的消息里有没有对应响应
        let found = false;
        for (let k = i + 1; k < out.length; k++) {
          if (out[k].role === 'assistant') break;
          if (out[k].role === 'tool' && out[k].tool_call_id === tc.id) {
            found = true;
            break;
          }
        }
        if (!found) {
          final.push({ role: 'tool', tool_call_id: tc.id, content: '（该调用未执行或已中断）' });
        }
      }
    }
  }

  return final;
}

function buildOpenAIMessages(systemPrompt, history) {
  const out = [];
  if (systemPrompt && systemPrompt.trim()) {
    out.push({ role: 'system', content: systemPrompt.trim() });
  }
  for (const m of history) {
    if (m.role === 'system') continue;
    if (m.error) continue; // 失败的消息不进上下文
    if (m.role === 'user' && Array.isArray(m.images) && m.images.length) {
      const parts = [];
      if (m.content && m.content.trim()) parts.push({ type: 'text', text: m.content });
      for (const img of m.images) {
        if (typeof img === 'string' && img) parts.push({ type: 'image_url', image_url: { url: img } });
      }
      if (parts.length === 0) continue;
      out.push({ role: 'user', content: parts });
    } else if (m.role === 'tool' || (m.role === 'assistant' && m.tool_calls)) {
      // 工具相关消息交给 sanitize 处理
      out.push(m);
    } else {
      const c = m.content == null ? '' : String(m.content);
      // 空白的助手消息会被部分模型拒绝，跳过
      if (!c.trim() && m.role === 'assistant') continue;
      out.push({ role: m.role, content: c });
    }
  }
  return sanitizeToolMessages(out);
}

async function callOpenAIChat(cfg, history, signal, handlers) {
  const url = apiUrl(cfg.baseUrl, '/chat/completions');
  const streamMode = cfg.streamMode || 'auto';

  // 某些模型（如 moss-vl-1.0）不支持流式，自动回退到非流式
  if (streamMode === 'nonstream') {
    return callOpenAIChatNonStream(url, cfg, history, signal, handlers);
  }

  const body = {
    model: cfg.model,
    messages: buildOpenAIMessages(cfg.systemPrompt, history),
    stream: true,
    ...statslib.buildParams(cfg),
  };

  if (Array.isArray(cfg.tools) && cfg.tools.length) {
    body.tools = cfg.tools;
    if (cfg.toolChoice) body.tool_choice = cfg.toolChoice;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + cfg.apiKey,
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    // 上游明确拒绝流式 → 自动回退
    if (streamMode === 'auto' && /stream must be false|streaming (is )?not (supported|allowed)/i.test(text)) {
      return callOpenAIChatNonStream(url, cfg, history, signal, handlers);
    }
    throw new Error(`上游 HTTP ${res.status}: ${text.slice(0, 600)}`);
  }

  for await (const evt of sseEvents(res.body)) {
    if (evt.data === '[DONE]') break;
    let j;
    try {
      j = JSON.parse(evt.data);
    } catch {
      continue;
    }
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    if (j.usage) handlers.onUsage(j.usage);
    const choice = j.choices && j.choices[0];
    if (!choice) continue;
    const d = choice.delta || {};
    if (d.reasoning_content) handlers.onReasoning(d.reasoning_content);
    if (typeof d.content === 'string' && d.content) handlers.onDelta(d.content);
    if (Array.isArray(d.tool_calls) && d.tool_calls.length) {
      handlers.onToolCalls(d.tool_calls);
    }
    if (choice.finish_reason) handlers.onFinish?.(choice.finish_reason);
  }
}

async function callOpenAIChatNonStream(url, cfg, history, signal, handlers) {
  const body = {
    model: cfg.model,
    messages: buildOpenAIMessages(cfg.systemPrompt, history),
    stream: false,
    ...statslib.buildParams(cfg),
  };
  if (Array.isArray(cfg.tools) && cfg.tools.length) {
    body.tools = cfg.tools;
    if (cfg.toolChoice) body.tool_choice = cfg.toolChoice;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
    body: JSON.stringify(body),
    signal,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`上游 HTTP ${res.status}: ${text.slice(0, 600)}`);

  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error('上游返回非 JSON: ' + text.slice(0, 400));
  }
  if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
  const msg = j.choices?.[0]?.message || {};
  if (msg.reasoning_content) handlers.onReasoning(msg.reasoning_content);
  if (typeof msg.content === 'string' && msg.content) handlers.onDelta(msg.content);
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) handlers.onToolCalls(msg.tool_calls);
  if (j.usage) handlers.onUsage(j.usage);
}

async function callResponses(cfg, history, signal, handlers) {
  const url = apiUrl(cfg.baseUrl, '/responses');
  const input = [];
  for (const m of history) {
    if (m.role === 'system') continue;
    if (m.error) continue;
    if (m.role === 'user' && Array.isArray(m.images) && m.images.length) {
      const c = [];
      if (m.content && m.content.trim()) c.push({ type: 'input_text', text: m.content });
      for (const img of m.images) if (img) c.push({ type: 'input_image', image_url: img });
      if (c.length === 0) continue;
      input.push({ role: 'user', content: c });
    } else {
      const c = m.content == null ? '' : String(m.content);
      if (!c.trim() && m.role === 'assistant') continue;
      input.push({ role: m.role, content: c });
    }
  }
  const body = { model: cfg.model, input, stream: true };
  if (cfg.maxTokens) body.max_output_tokens = Number(cfg.maxTokens);
  if (cfg.systemPrompt && cfg.systemPrompt.trim()) body.instructions = cfg.systemPrompt.trim();
  if (cfg.temperature != null) body.temperature = Number(cfg.temperature);

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(`上游 HTTP ${res.status}: ${text.slice(0, 600)}`);
  }

  for await (const evt of sseEvents(res.body)) {
    let j;
    try {
      j = JSON.parse(evt.data);
    } catch {
      continue;
    }
    const t = j.type || evt.event;
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    if (t === 'response.output_text.delta' && typeof j.delta === 'string') handlers.onDelta(j.delta);
    else if (t === 'response.reasoning_summary_text.delta' && typeof j.delta === 'string') handlers.onReasoning(j.delta);
    else if (t === 'response.completed' && j.response?.usage) handlers.onUsage(j.response.usage);
  }
}

/**
 * Gemini 原生协议
 * 端点：/v1beta/models/{model}:generateContent 或 :streamGenerateContent?alt=sse
 */
async function callGemini(cfg, history, signal, handlers) {
  const gem = require('./lib/gemini');

  // 若配置了代理，失败时用 netproxy 诊断，给用户可操作的提示。不做任何自动切换出口的动作。
  const diagnose = async (err) => {
    if (!cfg.proxy) return err?.message || '未知错误';
    try {
      const st = await NETPROXY.status({ force: true });
      if (!st.ok && st.diagnosis) return st.diagnosis.message;
      if (st.ok && st.region) {
        return `代理可用（出口 ${st.region}），但目标拒绝了请求。该服务可能不支持此地区的出口 IP，请在你自己的代理工具里更换出口后重试。\n原始错误：${err?.message || ''}`;
      }
    } catch { /* 诊断失败不影响 */ }
    return err?.message || '未知错误';
  };

  const stream = cfg.streamMode !== 'nonstream';
  const url = gem.buildUrl(cfg, stream);
  const body = gem.buildBody(cfg, history, { tools: cfg.tools });

  const doCall = () => fetchWithProxy(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // Gemini key 走请求头，不进 URL
      ...(cfg.apiKey ? { 'x-goog-api-key': cfg.apiKey } : {}),
    },
    body: JSON.stringify(body),
    signal,
  }, cfg);

  let res;
  try {
    res = await doCall();
  } catch (e) {
    if (e?.name === 'AbortError' || signal?.aborted) throw e;
    const hint = await diagnose(e);
    throw new Error(`请求失败：${hint}`);
  }

  // 地区被拒：给出明确提示，由用户自行更换出口
  if (res.status === 400) {
    const txt = await res.text().catch(() => '');
    if (/not supported|FAILED_PRECONDITION/i.test(txt)) {
      const st = cfg.proxy ? await NETPROXY.status().catch(() => null) : null;
      const where = st?.ok && st.region ? `（当前出口：${st.region}）` : '';
      throw new Error(
        `该服务不支持当前出口 IP 所在地区${where}。` +
        (cfg.proxy ? '请在你自己的代理工具里更换出口后重试。' : '请在 .env 中配置 MOSS_CHAT_PROXY 走代理。')
      );
    }
    throw new Error('上游 HTTP 400: ' + txt.slice(0, 400));
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error('上游 HTTP ' + res.status + ': ' + text.slice(0, 600));
  }

  // 非流式
  if (!stream) {
    const j = await res.json();
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    const r = gem.extractResponse(j);
    if (r.reasoning) handlers.onReasoning(r.reasoning);
    if (r.text) handlers.onDelta(r.text);
    if (r.toolCalls.length) handlers.onToolCalls(r.toolCalls);
    if (r.usage) handlers.onUsage(r.usage);
    handlers.onFinish?.(r.finishReason);
    return;
  }

  // 流式
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 2);
      if (!raw.startsWith('data:')) continue;
      const payload = raw.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let j;
      try {
        j = JSON.parse(payload);
      } catch {
        continue;
      }
      if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
      const r = gem.extractResponse(j);
      if (r.reasoning) handlers.onReasoning(r.reasoning);
      if (r.text) handlers.onDelta(r.text);
      if (r.toolCalls.length) handlers.onToolCalls(r.toolCalls);
      if (r.usage) handlers.onUsage(r.usage);
      if (r.finishReason && r.finishReason !== 'STOP') handlers.onFinish?.(r.finishReason);
    }
  }
  handlers.onFinish?.('STOP');
}

/**
 * 带代理支持的 fetch（手动实现 HTTP/1.1 over TLS）
 *
 * 为什么不用 https.request({socket})：
 *   某些代理的 CONNECT 隧道上，Node 的 https 模块会重复套 TLS 或者
 *   在流末尾抛 "bad record mac"，导致读到 0 字节。
 *   用 tls.connect + 手写请求行最稳，且能边收边解析 SSE。
 */
function makeChunkDecoder(onData) {
  let buf = Buffer.alloc(0);
  return function (chunk) {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const nl = buf.indexOf('\r\n');
      if (nl < 0) return;
      const sizeLine = buf.slice(0, nl).toString('utf8').trim();
      const size = parseInt(sizeLine.split(';')[0], 16);
      if (isNaN(size)) { buf = Buffer.alloc(0); return; }
      if (size === 0) { buf = Buffer.alloc(0); return; }
      if (buf.length < nl + 2 + size + 2) return;
      const data = buf.slice(nl + 2, nl + 2 + size);
      buf = buf.slice(nl + 2 + size + 2);
      onData(data);
    }
  };
}

async function fetchWithProxy(url, opts, cfg) {
  const proxy = cfg?.proxy || process.env.MOSS_CHAT_PROXY || '';
  if (!proxy) return fetch(url, opts);

  const httpMod = require('http');
  const tls = require('tls');
  const u = new URL(url);
  const isHttps = u.protocol === 'https:';
  const host = u.hostname;
  const port = u.port || (isHttps ? 443 : 80);
  const p = new URL(proxy);
  const proxyPort = p.port || (p.protocol === 'https:' ? 443 : 80);
  // 代理认证：http://user:pass@host:port → Proxy-Authorization: Basic
  const proxyHeaders = { Host: host + ':' + port };
  if (p.username) {
    proxyHeaders['Proxy-Authorization'] = 'Basic ' + Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64');
  }

  return new Promise((resolve, reject) => {
    const conn = httpMod.request({
      host: p.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: host + ':' + port,
      headers: proxyHeaders,
    });

    conn.on('connect', (res, rawSocket) => {
      if (res.statusCode !== 200) {
        rawSocket.destroy();
        const hint = res.statusCode === 407 ? '（代理要求认证，请在地址中带上 user:pass）' : '';
        reject(new Error('代理 CONNECT 失败: ' + res.statusCode + hint));
        return;
      }

      const socket = isHttps ? tls.connect({ socket: rawSocket, servername: host }) : rawSocket;

      // TLS 末尾的 bad record mac 是代理的噪音，数据已收完，忽略
      socket.on('error', (e) => {
        if (/bad record mac|decryption failed/i.test(e.message)) return;
        reject(new Error('TLS 失败: ' + e.message));
      });

      let settled = false;
      const payloadBuf = opts.body ? Buffer.from(opts.body) : null;

      const headerLines = [];
      for (const [k, v] of Object.entries(opts.headers || {})) {
        headerLines.push(k + ': ' + v);
      }
      if (payloadBuf) headerLines.push('Content-Length: ' + payloadBuf.length);
      headerLines.push('Connection: close');

      const reqText =
        (opts.method || 'GET') + ' ' + u.pathname + u.search + ' HTTP/1.1\r\n' +
        'Host: ' + host + '\r\n' +
        headerLines.join('\r\n') + '\r\n\r\n';

      const startWrite = () => {
        socket.write(reqText);
        if (payloadBuf) socket.write(payloadBuf);
      };

      // 流式队列
      const queue = [];
      let ended = false;
      let wake = null;
      let ferr = null;
      let status = 0;
      let headersDone = false;
      let headBuf = Buffer.alloc(0);
      let respHeaders = {};

      const push = (c) => {
        queue.push(c);
        if (wake) {
          const w = wake;
          wake = null;
          w();
        }
      };

      let __chunkDecode = null;
      socket.on('data', (chunk) => {
        if (headersDone) {
          if (__chunkDecode) __chunkDecode(chunk);
          else push(chunk);
          return;
        }
        headBuf = Buffer.concat([headBuf, chunk]);
        const idx = headBuf.indexOf('\r\n\r\n');
        if (idx < 0) return;

        const headText = headBuf.slice(0, idx).toString('utf8');
        const rest = headBuf.slice(idx + 4);
        const lines = headText.split('\r\n');
        const statusLine = lines[0] || '';
        const m = /HTTP\/\d\.\d (\d{3})/.exec(statusLine);
        status = m ? Number(m[1]) : 0;
        respHeaders = {};
        for (let i = 1; i < lines.length; i++) {
          const c = lines[i].indexOf(':');
          if (c < 0) continue;
          respHeaders[lines[i].slice(0, c).trim().toLowerCase()] = lines[i].slice(c + 1).trim();
        }
        headersDone = true;
        // 处理 chunked transfer-encoding：去掉十六进制长度行和结尾的 0
        const __chunked = /chunked/i.test(respHeaders['transfer-encoding'] || '');
        if (__chunked) {
          const dec = makeChunkDecoder(push);
          if (rest.length) dec(rest);
          __chunkDecode = dec;
          return;
        }
        if (rest.length) push(rest);

        if (!settled) {
          settled = true;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: { get: (n) => respHeaders[String(n).toLowerCase()] || null },
            body: {
              async *[Symbol.asyncIterator]() {
                for (;;) {
                  if (queue.length) {
                    yield queue.shift();
                    continue;
                  }
                  if (ferr) throw ferr;
                  if (ended) return;
                  await new Promise((r2) => (wake = r2));
                }
              },
            },
            async text() {
              const parts = [];
              for await (const c of this.body) parts.push(Buffer.from(c));
              return Buffer.concat(parts).toString('utf8');
            },
            async json() {
              const t = await this.text();
              return JSON.parse(t);
            },
          });
        }
      });

      socket.on('end', () => {
        ended = true;
        if (wake) {
          const w = wake;
          wake = null;
          w();
        }
        if (!settled) {
          settled = true;
          reject(new Error('连接提前关闭（未收到响应头）'));
        }
      });

      socket.on('close', () => {
        ended = true;
        if (wake) {
          const w = wake;
          wake = null;
          w();
        }
      });

      if (opts.signal) {
        opts.signal.addEventListener('abort', () => {
          try {
            socket.destroy();
          } catch {}
          if (!settled) {
            settled = true;
            reject(new Error('请求超时或被中止'));
          }
          ended = true;
          if (wake) {
            const w = wake;
            wake = null;
            w();
          }
        });
      }

      if (isHttps) {
        socket.once('secureConnect', startWrite);
      } else {
        startWrite();
      }
    });

    conn.on('error', (e) => reject(new Error('代理连接失败: ' + e.message)));
    conn.setTimeout(30000, () => {
      conn.destroy();
      reject(new Error('代理连接超时'));
    });
    conn.end();
  });
}

async function callAnthropic(cfg, history, signal, handlers) {
  const url = apiUrl(cfg.baseUrl, '/messages');
  const messages = [];
  for (const m of history) {
    if (m.role === 'system') continue;
    if (m.error) continue;
    if (m.role === 'user' && Array.isArray(m.images) && m.images.length) {
      const c = [];
      for (const img of m.images) {
        const mm = /^data:([^;]+);base64,(.*)$/.exec(img);
        if (mm) c.push({ type: 'image', source: { type: 'base64', media_type: mm[1], data: mm[2] } });
        else c.push({ type: 'image', source: { type: 'url', url: img } });
      }
      if (m.content && m.content.trim()) c.push({ type: 'text', text: m.content });
      if (c.length === 0) continue;
      messages.push({ role: 'user', content: c });
    } else {
      const cc = m.content == null ? '' : String(m.content);
      if (!cc.trim() && m.role === 'assistant') continue;
      messages.push({ role: m.role, content: cc });
    }
  }
  const params = statslib.buildParams(cfg);
  const body = {
    model: cfg.model,
    messages,
    max_tokens: params.max_tokens || Number(cfg.maxTokens || 4096),
    stream: true,
  };
  if (cfg.systemPrompt && cfg.systemPrompt.trim()) body.system = cfg.systemPrompt.trim();
  if (params.temperature != null) body.temperature = params.temperature;
  if (params.top_p != null) body.top_p = params.top_p;
  if (params.top_k != null) body.top_k = params.top_k;
  if (params.thinking) body.thinking = params.thinking;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': cfg.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(`上游 HTTP ${res.status}: ${text.slice(0, 600)}`);
  }

  for await (const evt of sseEvents(res.body)) {
    let j;
    try {
      j = JSON.parse(evt.data);
    } catch {
      continue;
    }
    if (j.type === 'error') throw new Error(j.error?.message || 'anthropic error');
    if (j.type === 'content_block_delta') {
      const d = j.delta || {};
      if (d.type === 'text_delta' && d.text) handlers.onDelta(d.text);
      else if (d.type === 'thinking_delta' && d.thinking) handlers.onReasoning(d.thinking);
    }
    if (j.type === 'message_delta' && j.usage) handlers.onUsage(j.usage);
  }
}

const PROTOCOLS = {
  'openai-chat': callOpenAIChat,
  'openai-responses': callResponses,
  'anthropic-messages': callAnthropic,
  gemini: callGemini,
  // opencode 免费模型：走本机 `opencode run`，把它的 JSON 事件流翻译成统一格式。
  // 免费模型只能通过 opencode 客户端调用，直连其推理网关会 FreeUsageLimitError。
  opencode: callOpencodeProtocol,
};

/** opencode 协议：包装成和其他协议一致的签名 */
async function callOpencodeProtocol(cfg, messages, signal, handlers = {}) {
  const r = await opencodelib.callOpencode(cfg, messages, signal, handlers);
  // opencode 自己执行工具并给出结果，MOS 侧不再重复执行，
  // 所以不返回 toolCalls 让上层跑工具循环，而是把结果并入内容。
  if (r.toolCalls && r.toolCalls.length) {
    const notes = r.toolCalls
      .filter((t) => t.result)
      .map((t) => `\n\n<tool ${t.name}>\n${String(t.result).slice(0, 4000)}\n</tool>`)
      .join('');
    if (notes) handlers.onDelta?.(notes);
  }
  if (r.usage) handlers.onUsage?.(r.usage);
  return { content: r.content, reasoning: r.reasoning, toolCalls: [], usage: r.usage };
}

/**
 * 带自动降级的原始消息调用（工具循环用）
 * 429/402/5xx 时换模型重试，避免整轮对话因单个模型限流而失败
 */
async function callWithFallback(cfg, messages, signal, handlers, opts) {
  const { emit, loadConfigs, tried, switchLog, maxSwitch = 3 } = opts;
  let activeCfg = cfg;

  for (let attempt = 0; ; attempt++) {
    const t0 = Date.now();
    try {
      const out = await callWithRawMessages(activeCfg, messages, signal, handlers);
      // 成功：记入免费池健康度（含延迟与 token 用量）
      freepoollib.recordSuccess(activeCfg, Date.now() - t0, out?.usage?.total_tokens || 0).catch(() => {});
      return out;
    } catch (err) {
      const info = retrylib.classify(err);
      // 失败也记：429/402 会让该通道进入冷却，后续调度自动避开
      freepoollib.recordFailure(activeCfg, err).catch(() => {});

      if (!info.switchable || attempt >= maxSwitch) throw err;

      const allCfg = (await loadConfigs()).configs;
      // 优先用额度感知调度（免费额度有限时自动挑还有余量的通道），
      // 池子里挑不出再退回原来的简单策略
      const exclude = new Set(tried);
      exclude.add(`${activeCfg.baseUrl}|${activeCfg.model}`);
      let alt = await freepoollib.pick(allCfg, { exclude }).catch(() => null);
      if (!alt) alt = retrylib.pickAlternative(allCfg, activeCfg, tried);
      if (!alt) throw err;

      tried.add(`${alt.baseUrl}|${alt.model}`);
      switchLog.push({ from: activeCfg.name, to: alt.name, reason: info.kind });
      emit({
        type: 'auto_switch',
        reason: info.kind,
        from: activeCfg.name,
        to: alt.name,
        message: info.userMessage,
        step: attempt + 1,
        maxStep: maxSwitch,
        inToolLoop: true,
      });

      if (info.waitMs) await retrylib.sleep(info.waitMs);

      // 换模型时把消息里的 model 相关字段保持中性
      activeCfg = alt;
      handlers.__switchTo?.(alt);
    }
  }
}

/**
 * 直接以完整 messages 数组调用 OpenAI 兼容接口（用于工具结果回传）。
 * tool_calls 在流式中会分片返回，需要按 index 聚合。
 */
async function callWithRawMessages(cfg, messages, signal, handlers) {
  const url = apiUrl(cfg.baseUrl, '/chat/completions');
  const params = statslib.buildParams(cfg);
  const body = { model: cfg.model, messages, stream: true, ...params };
  if (Array.isArray(cfg.tools) && cfg.tools.length) {
    body.tools = cfg.tools;
    body.tool_choice = cfg.toolChoice || 'auto';
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(`上游 HTTP ${res.status}: ${text.slice(0, 600)}`);
  }

  const acc = new Map(); // index → {id, name, args}

  for await (const evt of sseEvents(res.body)) {
    if (evt.data === '[DONE]') break;
    let j;
    try {
      j = JSON.parse(evt.data);
    } catch {
      continue;
    }
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    if (j.usage) handlers.onUsage(j.usage);
    const ch = j.choices && j.choices[0];
    if (!ch) continue;
    const d = ch.delta || {};
    if (d.reasoning_content) handlers.onReasoning(d.reasoning_content);
    if (typeof d.content === 'string' && d.content) handlers.onDelta(d.content);
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const idx = tc.index ?? 0;
        const cur = acc.get(idx) || { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.function.name += tc.function.name;
        if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
        acc.set(idx, cur);
      }
    }
  }

  if (acc.size) {
    const calls = [...acc.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
    handlers.onToolCalls(calls);
  }
}

// ───────────────────────── 会话存储 ─────────────────────────
const chatFile = (id) => path.join(CHAT_DIR, `${id}.json`);
const TRASH_DIR = path.join(DATA_DIR, 'trash');
const trashFile = (id) => path.join(TRASH_DIR, `${id}.json`);

// ───────────────────────── 数据归属（多用户隔离）─────────────────────────
// 规则：
//   单机模式（req.authMode==='single' 或无 req.user）：不做任何过滤，行为与以前完全一致
//   多用户模式：
//     - admin/owner 可见全部
//     - member 只见自己的；没有 ownerId 的旧数据视为「公共」，所有人可见（只读）
//   写操作：member 只能改自己的；公共数据只有 admin 能改
const LOCAL_OWNER = 'u_local';

/** 当前请求的用户 id；单机模式返回 u_local */
function uidOf(req) {
  return req?.user?.id || LOCAL_OWNER;
}
/** 是否需要按用户隔离 */
function isolateOn(req) {
  return req?.authMode === 'multi' && !!req?.user && !authlib.isAdmin(req.user);
}
/** 资源是否对该用户可见 */
function canSee(req, resource) {
  if (!isolateOn(req)) return true;
  if (!resource) return false;
  if (!resource.ownerId) return true; // 旧数据/公共
  return resource.ownerId === uidOf(req);
}
/** 资源是否对该用户可写 */
function canWrite(req, resource) {
  if (!isolateOn(req)) return true;
  if (!resource) return false;
  if (!resource.ownerId) return false; // 公共数据 member 只读
  return resource.ownerId === uidOf(req);
}
/** 给新建资源打上归属；单机模式不打标（保持数据干净，迁移成本为零） */
function stampOwner(req, obj) {
  if (req?.authMode === 'multi' && req?.user) obj.ownerId = req.user.id;
  return obj;
}

// ───────────────────────── 配额执行 ─────────────────────────
// 用户配额在 /api/users 里配置（dailyTokens / dailyModelCalls / maxChats / maxKbDocs）。
// 这里是唯一真正执行它的地方。单机模式 / admin 不受限。
// 每日计数存在 data/quota-usage.json：{ [userId]: { day, tokens, calls } }
const QUOTA_FILE = () => path.join(DATA_DIR, 'quota-usage.json');
let quotaUsage = null;
let quotaSaveTimer = null;

async function loadQuotaUsage() {
  if (quotaUsage) return quotaUsage;
  quotaUsage = await readJson(QUOTA_FILE(), {}).catch(() => ({}));
  return quotaUsage;
}
function scheduleQuotaSave() {
  if (quotaSaveTimer) return;
  quotaSaveTimer = setTimeout(async () => {
    quotaSaveTimer = null;
    try { await writeJson(QUOTA_FILE(), quotaUsage, { pretty: false }); } catch {}
  }, 500);
}
function todayKey() { return new Date().toISOString().slice(0, 10); }

/**
 * 检查某类配额。
 * @param {'maxChats'|'maxKbDocs'} kind 资源上限类
 * @param {'add'|'check'} mode add=准备新增一个
 */
async function checkQuota(req, kind, mode = 'check') {
  if (!isolateOn(req)) return { ok: true, unlimited: true };
  const q = req.user?.quota || {};
  const limit = q[kind];
  if (limit == null) return { ok: true, unlimited: true };   // null = 不限
  let used = 0;
  if (kind === 'maxChats') used = (await listChats(req)).filter((c) => c.ownerId === uidOf(req)).length;
  else if (kind === 'maxKbDocs') used = (await memlib.listDocuments(uidOf(req))).filter((d) => d.ownerId === uidOf(req)).length;
  const projected = mode === 'add' ? used + 1 : used;
  if (projected > Number(limit)) {
    return { ok: false, status: 429, error: `已达到配额上限（${kind === 'maxChats' ? '会话数' : '知识库文档数'} ${limit}）` };
  }
  return { ok: true, used, limit: Number(limit) };
}

/**
 * 消耗每日 token / 调用配额。在模型调用返回 usage 后调用。
 * @returns {{ok:boolean, error?:string}}
 */
async function consumeQuota(req, { tokens = 0, calls = 0 } = {}) {
  if (!isolateOn(req)) return { ok: true };
  const q = req.user?.quota || {};
  const u = await loadQuotaUsage();
  const id = uidOf(req);
  const today = todayKey();
  if (!u[id] || u[id].day !== today) u[id] = { day: today, tokens: 0, calls: 0 };
  u[id].tokens += tokens;
  u[id].calls += calls;
  scheduleQuotaSave();
  if (q.dailyTokens != null && u[id].tokens > Number(q.dailyTokens)) {
    return { ok: false, error: `已达到今日 token 配额（${q.dailyTokens}）` };
  }
  if (q.dailyModelCalls != null && u[id].calls > Number(q.dailyModelCalls)) {
    return { ok: false, error: `已达到今日模型调用配额（${q.dailyModelCalls}）` };
  }
  return { ok: true, usage: { ...u[id] } };
}

/** 当前用户的配额用量（给前端显示） */
async function quotaStatus(req) {
  if (!isolateOn(req)) return { unlimited: true };
  const u = await loadQuotaUsage();
  const id = uidOf(req);
  const today = todayKey();
  const cur = u[id] && u[id].day === today ? u[id] : { tokens: 0, calls: 0 };
  return { quota: req.user?.quota || {}, today: cur };
}

function chatMeta(c) {
  // 未读标记：最后一条是助手消息且用户还没查看
  const msgs = c.messages || [];
  const last = msgs[msgs.length - 1];
  let model = '';
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'assistant' && msgs[i].model) {
      model = msgs[i].model;
      break;
    }
  }
  return {
    id: c.id,
    title: c.title,
    updatedAt: c.updatedAt,
    createdAt: c.createdAt,
    count: msgs.length,
    configId: c.configId,
    model,
    pinned: !!c.pinned,
    unread: !!c.unread && last?.role === 'assistant',
    ownerId: c.ownerId || null,
  };
}

async function listChats(req) {
  await fsp.mkdir(CHAT_DIR, { recursive: true });
  const files = (await fsp.readdir(CHAT_DIR)).filter((f) => f.endsWith('.json'));
  const out = [];
  const alive = new Set();
  // 分批并发 stat/读取：几百个会话时比串行快一个数量级
  for (let i = 0; i < files.length; i += 32) {
    const batch = files.slice(i, i + 32);
    const metas = await Promise.all(
      batch.map(async (f) => {
        const file = path.join(CHAT_DIR, f);
        const st = await fsp.stat(file).catch(() => null);
        if (!st) return null;
        alive.add(file);
        const hit = chatMetaCache.get(file);
        if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.meta;
        const c = await readJson(file, null);
        if (!c) return null;
        const meta = chatMeta(c);
        chatMetaCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, meta });
        return meta;
      })
    );
    for (const m of metas) if (m && canSee(req, m)) out.push(m);
  }
  // 已删除/移入回收站的文件不再占缓存
  for (const key of chatMetaCache.keys()) if (!alive.has(key)) chatMetaCache.delete(key);
  out.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return String(b.updatedAt).localeCompare(String(a.updatedAt));
  });
  return out;
}

/** 移入回收站（软删除） */
/**
 * 清理回收站。
 * 删会话只是移到 trash/，如果不清理会永久堆积。
 * 策略：超过 maxAgeDays 的删掉；同时总量超过 maxItems 时按删除时间从旧到新删。
 * 每次进回收站/列回收站时顺手跑一次。
 */
async function pruneTrash(maxAgeDays = 30, maxItems = 500) {
  try {
    await fsp.mkdir(TRASH_DIR, { recursive: true });
    const files = (await fsp.readdir(TRASH_DIR)).filter((f) => f.endsWith('.json'));
    if (!files.length) return { removed: 0 };

    const items = [];
    const cutoff = Date.now() - maxAgeDays * 86400 * 1000;
    for (const f of files) {
      const full = path.join(TRASH_DIR, f);
      try {
        const st = await fsp.stat(full);
        items.push({ full, mtime: st.mtimeMs });
      } catch { /* 已被删 */ }
    }

    const toRemove = new Set();
    for (const it of items) if (it.mtime < cutoff) toRemove.add(it.full);

    const rest = items.filter((it) => !toRemove.has(it.full)).sort((a, b) => b.mtime - a.mtime);
    for (let i = maxItems; i < rest.length; i++) toRemove.add(rest[i].full);

    let removed = 0;
    for (const f of toRemove) {
      try { await fsp.unlink(f); removed++; } catch { /* ignore */ }
    }
    return { removed, kept: items.length - removed };
  } catch {
    return { removed: 0 };
  }
}

async function trashChat(id) {
  const src = chatFile(id);
  const c = await readJson(src, null);
  if (!c) return null;
  await fsp.mkdir(TRASH_DIR, { recursive: true });
  c.deletedAt = new Date().toISOString();
  await writeJson(trashFile(id), c, { pretty: false });
  await fsp.rm(src, { force: true });
  // 顺手清理，避免回收站无限增长
  await pruneTrash();
  return c;
}

async function listTrash() {
  await fsp.mkdir(TRASH_DIR, { recursive: true });
  const files = (await fsp.readdir(TRASH_DIR)).filter((f) => f.endsWith('.json'));
  const out = [];
  for (const f of files) {
    const c = await readJson(path.join(TRASH_DIR, f), null);
    if (!c) continue;
    out.push({
      id: c.id,
      title: c.title,
      deletedAt: c.deletedAt,
      count: (c.messages || []).length,
      preview: (c.messages || []).find((m) => m.role === 'user')?.content?.slice(0, 60) || '',
      ownerId: c.ownerId || null,
    });
  }
  out.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
  return out;
}

async function restoreChat(id) {
  const c = await readJson(trashFile(id), null);
  if (!c) return null;
  delete c.deletedAt;
  await writeJson(chatFile(id), c, { pretty: false });
  await fsp.rm(trashFile(id), { force: true });
  return c;
}

// ───────────────────────── HTTP 工具 ─────────────────────────
function sendJson(res, code, obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

/**
 * 把文件流管道到响应，带错误处理。
 * 原来 createReadStream(...).pipe(res) 没有 error 监听：
 * stat 与 open 之间文件被删/无权限时流报错没人接，res 永不结束，
 * 连接挂到 requestTimeout，还会触发全局 uncaughtException。
 */
function pipeFileStream(stream, res) {
  stream.on('error', () => {
    try {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      if (!res.writableEnded) res.end();
    } catch { /* 连接已断 */ }
    try { res.destroy(); } catch { /* ignore */ }
  });
  res.on('close', () => { try { stream.destroy(); } catch { /* ignore */ } });
  stream.pipe(res);
  return stream;
}

function readBody(req, limit = 32 * 1024 * 1024) {  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        // 超过上限：回 413 再断开，而不是直接 destroy 让客户端看到连接重置
        try {
          if (req.res && !req.res.headersSent) {
            req.res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
            req.res.end(JSON.stringify({ ok: false, error: '请求体过大' }));
          }
        } catch { /* 连接已断 */ }
        req.destroy();
        fail(Object.assign(new Error('请求体过大'), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        done = true;
        resolve(JSON.parse(raw));
      } catch (e) {
        fail(new Error('请求体格式错误'));
      }
    });
    req.on('error', (e) => fail(e));
    req.on('aborted', () => fail(new Error('请求被中断')));
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// 静态资源缓存：文件内容、ETag、gzip 结果都只算一次
const staticCache = new Map();
const COMPRESSIBLE_TYPE = /^(?:text\/|application\/(?:json|javascript)|image\/svg\+xml)/;

function etagOf(buf, suffix = '') {
  return '"' + crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 20) + suffix + '"';
}

/**
 * 把 index.html 里引用的 js/css 的 ?v=xxx 换成真实内容哈希。
 *
 * 背景：index.html 里原来写死 ?v=22，改了 js 但版本号没动，
 * 浏览器就会一直用缓存的旧文件 —— 修了 bug 用户那边却没变化。
 * 这里按文件内容算 8 位哈希，内容一变 URL 就变，缓存自然失效。
 */
const assetVerCache = new Map();   // path -> { mtimeMs, size, hash }

async function injectAssetVersions(html) {
  const re = /(src|href)="(\/[^"?]+\.(?:js|css))\?v=[^"]*"/g;
  const refs = new Set();
  let m;
  while ((m = re.exec(html))) refs.add(m[2]);

  const hashes = new Map();
  for (const p of refs) {
    try {
      const st = await fsp.stat(path.join(PUBLIC_DIR, p.replace(/^\//, '')));
      const cached = assetVerCache.get(p);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        hashes.set(p, cached.hash);
        continue;
      }
      const buf = await fsp.readFile(path.join(PUBLIC_DIR, p.replace(/^\//, '')));
      const h = crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 8);
      assetVerCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, hash: h });
      hashes.set(p, h);
    } catch {
      /* 文件不存在就保留原样 */
    }
  }

  return html.replace(re, (full, attr, p) => {
    const h = hashes.get(p);
    return h ? `${attr}="${p}?v=${h}"` : full;
  });
}

// 真实版本号：前端 meta、关于面板、节点上报统一取这里
const VERSION = (() => {
  try { return require('./package.json').version || '0.0.0'; } catch { return '0.0.0'; }
})();

async function readStatic(clean) {
  // 1) 打包模式：assets.js 已把文件嵌进 exe
  if (EMBEDDED_MODE) {
    const key = 'e:' + clean;
    const hit = staticCache.get(key);
    if (hit) return hit;
    const asset = ASSET_GET(clean);
    if (asset) {
      try {
        const buf = asset instanceof Blob ? Buffer.from(await asset.arrayBuffer()) : await fsp.readFile(asset);
        const entry = { buf, etag: etagOf(buf) };
        staticCache.set(key, entry);
        return entry;
      } catch {
        /* 落到源码分支 */
      }
    }
  }

  // 2) 源码模式：从 public/ 读取，按 mtime + size 复用
  const file = path.join(PUBLIC_DIR, clean.replace(/^\/+/, ''));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    const err = new Error('forbidden');
    err.statusCode = 403;
    throw err;
  }
  const st = await fsp.stat(file);
  if (!st.isFile()) throw new Error('not file');
  const key = 'f:' + clean;
  const hit = staticCache.get(key);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  const buf = await fsp.readFile(file);
  const entry = { mtimeMs: st.mtimeMs, size: st.size, buf, etag: etagOf(buf) };
  staticCache.set(key, entry);
  return entry;
}

async function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  try {
    rel = decodeURIComponent(rel);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('400 Bad Request');
    return;
  }
  const clean = '/' + path.normalize(rel).replace(/^([/\\])+/, '').replace(/\\/g, '/');
  const mime = MIME[path.extname(clean).toLowerCase()] || 'application/octet-stream';

  let entry;
  try {
    entry = await readStatic(clean);
  } catch (e) {
    const code = e.statusCode || 404;
    res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }).end(code === 403 ? 'forbidden' : '404 Not Found');
    return;
  }

  // index.html 注入真实版本号：避免 meta 里的版本与 package.json 脱节
  if (clean === '/index.html') {
    const src = entry.buf.toString('utf8');
    let injected = src.replace(
      /(<meta name="moss-version" content=")[^"]*(")/,
      `$1${VERSION}$2`,
    );
    // 把 ?v=22 这类写死的版本号换成每个资源的真实内容哈希。
    // 否则改了 js/css 但版本号没变，浏览器一直吃旧缓存 —— 表现为
    // "代码明明修了，页面上还是老行为"。
    injected = await injectAssetVersions(injected);
    if (injected !== src) {
      entry.buf = Buffer.from(injected, 'utf8');
      entry.etag = etagOf(entry.buf);
      entry.gz = null;
    }
  }

  // 文本资源走 gzip（结果缓存，不重复压缩）
  let buf = entry.buf;
  let etag = entry.etag;
  let encoding = null;
  const acceptsGzip = /\bgzip\b/i.test(req.headers['accept-encoding'] || '');
  if (acceptsGzip && buf.length > 1024 && COMPRESSIBLE_TYPE.test(mime)) {
    if (!entry.gz) {
      entry.gz = zlib.gzipSync(entry.buf, { level: 6 });
      entry.gzEtag = etagOf(entry.gz, '-gz');
    }
    buf = entry.gz;
    etag = entry.gzEtag;
    encoding = 'gzip';
  }

  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').some((t) => t.trim() === etag)) {
    const h304 = { ETag: etag, 'Cache-Control': 'no-cache, must-revalidate' };
    if (encoding) h304.Vary = 'Accept-Encoding';
    res.writeHead(304, h304);
    return res.end();
  }

  const headers = {
    'Content-Type': mime,
    'Content-Length': buf.length,
    'Cache-Control': 'no-cache, must-revalidate',
    ETag: etag,
  };
  if (encoding) {
    headers['Content-Encoding'] = encoding;
    headers.Vary = 'Accept-Encoding';
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  res.end(buf);
}

// ───────────────────────── 路由 ─────────────────────────
async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  // ── 健康检查（必须在鉴权之前，供 Caddy / 监控探活）──
  // 只回最小信息：不暴露版本、路径、配置，避免变成信息泄露入口。
  if (p === '/api/health') {
    return sendJson(res, 200, { ok: true, ts: Date.now() });
  }

  // ── 爱发电 Webhook（必须在鉴权之前：爱发电不会带我们的 token）──
  // 约定：无论成败都尽量回 {ec:200}，否则爱发电会反复重试。
  if (p === '/api/afdian/webhook') {
    let body = null;
    try { body = await readBody(req, 1024 * 1024); } catch { body = null; }
    let out;
    try { out = await afdianlib.handleWebhook(body, req.headers); }
    catch (e) { out = { ec: 200, em: 'ok' }; }   // 内部异常也不让爱发电重试
    return sendJson(res, 200, out);
  }

  // ── 账户中间件 ──
  // 单机模式：直接放行，req.user = local owner
  // 多用户模式：除白名单外全部需要 Bearer token
  const FED_REMOTE = /^\/api\/fed\/(ping|ingest|kb\/(list|get|ingest))$/;
  const AUTH_PUBLIC = (path) =>
    path.startsWith('/api/auth/') ||
    path.startsWith('/api/remote/') ||   // 远程 API 用自己的 x-remote-token 鉴权
    path === '/api/afdian/webhook' ||    // 爱发电用自己的 token 校验
    path === '/api/auth/captcha' ||      // 验证码本身不需要登录
    FED_REMOTE.test(path) ||              // 联邦远端端点用自己的 X-Fed-Token 鉴权
    path === '/api/release' ||
    path === '/api/health';
  // 注意：/api/guard/policy 曾经是公开的，但返回的是完整护栏阈值与规则集，
  // 等于给攻击者一份「怎么构造绕过样本」的说明书。现在要求登录，且 ADMIN_READ 限管理员。
  try {
    const a = await authlib.authenticate(req);
    req.user = a.user;
    req.authMode = a.mode;
  } catch (e) {
    if (AUTH_PUBLIC(p)) {
      req.user = null;
      req.authMode = 'multi';
    } else {
      return sendJson(res, e.status || 401, { ok: false, error: e.message, needLogin: true });
    }
  }
  // admin-only 路由守卫：GET /api/configs 与 /api/settings 对登录用户开放（只读），写操作需 admin
  // 多用户模式下，这些前缀的写操作必须是管理员。
  // harness / plugins / toolsmith 都是「能把代码送进主进程执行」的入口：
  //   /api/harness/hooks   用 new Function 跑任意脚本
  //   /api/harness/tools   注册插件工具，overwrite 能顶掉内置工具
  //   /api/harness/approval 改审批规则等于关掉护栏
  //   /api/plugins         writeSource + reload 会在宿主执行
  //   /api/toolsmith       AI 自造工具
  // 之前这些都不在名单里，任何 member 登录后就能接管整个服务。
  const ADMIN_WRITE =
    /^\/api\/(configs|settings|permissions|users|admin|nodes|registration|guard\/policy|guard\/|embeddings|fed\/(config|nodes|push|publish|ping-all)|policy|afdian\/(sync|grant|revoke)|harness|plugins|toolsmith)/;
  const ADMIN_READ = /^\/api\/(users|admin|nodes|registration|afdian\/status|guard\/policy)/;
  if (req.authMode === 'multi' && req.user && !authlib.isAdmin(req.user)) {
    if (method !== 'GET' && ADMIN_WRITE.test(p) && p !== '/api/guard/scan') {
      return sendJson(res, 403, { ok: false, error: '需要管理员权限' });
    }
    if (method === 'GET' && ADMIN_READ.test(p)) {
      return sendJson(res, 403, { ok: false, error: '需要管理员权限' });
    }
  }

  // ── 账户路由 ──
  if (p === '/api/auth/status' && method === 'GET') {
    const st = await authlib.load();
    return sendJson(res, 200, {
      ok: true,
      enabled: st.enabled,
      registration: st.registration || 'invite',
      user: req.user && req.authMode === 'multi' ? req.user : null,
      mode: req.authMode,
    });
  }
  if (p === '/api/auth/captcha' && method === 'GET') {
    const ip = req.socket.remoteAddress || '';
    const r = captchalib.issue(ip);
    if (!r.ok) return sendJson(res, 429, { ok: false, error: r.error });
    return sendJson(res, 200, { ok: true, id: r.id, svg: r.svg, expiresIn: r.expiresIn });
  }
  if (p === '/api/auth/login' && method === 'POST') {
    const body = await readBody(req);
    // 多用户模式下强制图形验证码：挡住脚本暴力尝试
    if (authlib.statusOf()) {
      const v = captchalib.verify(body.captchaId, body.captcha);
      if (!v.ok) {
        return sendJson(res, 400, { ok: false, error: v.error, needCaptcha: true });
      }
    }
    try {
      const r = await authlib.login(body, { ua: req.headers['user-agent'], ip: req.socket.remoteAddress });
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) {
      return sendJson(res, e.status || 401, { ok: false, error: e.message });
    }
  }
  if (p === '/api/auth/logout' && method === 'POST') {
    const h = req.headers.authorization || '';
    await authlib.logout(h.startsWith('Bearer ') ? h.slice(7).trim() : '');
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/auth/register' && method === 'POST') {
    const body = await readBody(req);
    const v = captchalib.verify(body.captchaId, body.captcha);
    if (!v.ok) return sendJson(res, 400, { ok: false, error: v.error, needCaptcha: true });
    try {
      const user = await authlib.register(body);
      if (body.invite) await authlib.useInvite(body.invite).catch(() => {});
      const r = await authlib.login(body, { ua: req.headers['user-agent'], ip: req.socket.remoteAddress });
      return sendJson(res, 200, { ok: true, user, token: r.token });
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  }
  if (p === '/api/auth/me' && method === 'GET') {
    return sendJson(res, 200, { ok: true, user: req.user, mode: req.authMode, quota: await quotaStatus(req) });
  }
  if (p === '/api/auth/password' && method === 'POST') {
    const body = await readBody(req);
    try {
      await authlib.changePassword(req.user.id, body.oldPassword, body.newPassword);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  }
  // ── 管理员：账户管理 ──
  if (p === '/api/users' && method === 'GET') {
    return sendJson(res, 200, { ok: true, users: await authlib.listUsers(), roles: authlib.ROLES });
  }
  if (p === '/api/users' && method === 'POST') {
    const body = await readBody(req);
    try {
      const user = await authlib.register({ username: body.username, password: body.password });
      if (body.role && body.role !== 'member') await authlib.updateUser(user.id, { role: body.role }, req.user);
      return sendJson(res, 200, { ok: true, user: await authlib.getUser(user.id) });
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  }
  const mUser = /^\/api\/users\/([A-Za-z0-9_]+)$/.exec(p);
  if (mUser && method === 'PUT') {
    const body = await readBody(req);
    try {
      return sendJson(res, 200, { ok: true, user: await authlib.updateUser(mUser[1], body, req.user) });
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  }
  if (mUser && method === 'DELETE') {
    try {
      return sendJson(res, 200, { ok: await authlib.deleteUser(mUser[1], req.user) });
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  }
  if (p === '/api/admin/enable-multi' && method === 'POST') {
    const body = await readBody(req);
    try {
      const user = await authlib.enable(body);
      const r = await authlib.login(body, { ua: req.headers['user-agent'], ip: req.socket.remoteAddress });
      return sendJson(res, 200, { ok: true, user, token: r.token });
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  }
  if (p === '/api/admin/disable-multi' && method === 'POST') {
    if (req.authMode === 'multi' && !authlib.isOwner(req.user)) {
      return sendJson(res, 403, { ok: false, error: '只有 owner 可以关闭多用户' });
    }
    return sendJson(res, 200, { ok: true, ...(await authlib.disable()) });
  }
  if (p === '/api/registration' && method === 'PUT') {
    const body = await readBody(req);
    try {
      return sendJson(res, 200, { ok: true, ...(await authlib.setRegistration(body.mode, body.invites)) });
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  }
  if (p === '/api/registration/invite' && method === 'POST') {
    return sendJson(res, 200, { ok: true, code: await authlib.createInvite() });
  }
  // 撤销一个未使用的邀请码
  if (p === '/api/registration/invite' && method === 'DELETE') {
    const body = await readBody(req);
    try {
      return sendJson(res, 200, await authlib.revokeInvite(body.code));
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  }
  // 列出未使用邀请码（GET /api/registration 已返回 invites，这里给个独立入口）
  if (p === '/api/registration/invites' && method === 'GET') {
    return sendJson(res, 200, { ok: true, invites: await authlib.listInvites() });
  }
  if (p === '/api/registration' && method === 'GET') {
    const st = await authlib.load();
    return sendJson(res, 200, { ok: true, mode: st.registration || 'invite', invites: st.invites || [] });
  }

  // 配置列表
  if (p === '/api/configs' && method === 'GET') {
    const st = await loadConfigs();
    // 多用户模式下非管理员：脱敏 apiKey（前端只需知道"有没有 key"）
    if (req.authMode === 'multi' && !authlib.isAdmin(req.user)) {
      const masked = st.configs.map((c) => ({ ...c, apiKey: c.apiKey ? '__SET__' : '' }));
      return sendJson(res, 200, { ...st, configs: masked });
    }
    return sendJson(res, 200, st);
  }

  // 新建配置
  if (p === '/api/configs' && method === 'POST') {
    const body = await readBody(req);
    const st = await loadConfigs();
    const cfg = {
      id: uid('cfg_'),
      name: '未命名配置',
      baseUrl: 'https://api.mosi.cn',
      apiKey: '',
      model: '',
      protocol: 'openai-chat',
      maxTokens: 8192,
      temperature: null,
      topP: null,
      concurrency: 3,
      timeoutMs: 180000,
      systemPrompt: '',
      usable: true,
      note: '',
      createdAt: new Date().toISOString(),
      ...body,
    };
    delete cfg.id;
    cfg.id = uid('cfg_');
    st.configs.push(cfg);
    await saveConfigs(st);
    return sendJson(res, 200, { ok: true, config: cfg, state: st });
  }

  // 更新 / 删除 / 激活
  // ───────── 配置导入 / 导出（必须放在 /api/configs/:id 正则之前）─────────
  if (p === '/api/configs/export' && method === 'GET') {
    const includeKeys = url.searchParams.get('keys') === '1';
    // 导出明文 key 只允许管理员
    if (includeKeys && req.authMode === 'multi' && !authlib.isAdmin(req.user)) {
      return sendJson(res, 403, { ok: false, error: '导出含密钥的配置需要管理员权限' });
    }
    const st = await loadConfigs();
    const out = {
      version: 1,
      exportedAt: new Date().toISOString(),
      configs: st.configs.map((c) => {
        const copy = { ...c };
        if (!includeKeys) {
          copy.apiKey = copy.apiKey ? '__KEEP__' : '';
        }
        delete copy.id;
        delete copy.createdAt;
        return copy;
      }),
    };
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="mos-harness-configs-${Date.now()}.json"`,
    });
    return res.end(JSON.stringify(out, null, 2));
  }

  if (p === '/api/configs/import' && method === 'POST') {
    const body = await readBody(req);
    try {
      const payload = body.data || body;
      const incoming = Array.isArray(payload) ? payload : payload.configs;
      if (!Array.isArray(incoming) || !incoming.length) throw new Error('没有可导入的配置');

      const st = await loadConfigs();
      const existing = new Set(st.configs.map((c) => `${(c.baseUrl || '').replace(/\/+$/, '')}|${c.model}`));
      const byName = new Map(st.configs.map((c) => [c.name, c]));
      let added = 0;
      let merged = 0;

      for (const raw of incoming) {
        const c = { ...raw };
        delete c.id;
        delete c.createdAt;
        const key = `${(c.baseUrl || '').replace(/\/+$/, '')}|${c.model}`;

        if (c.apiKey === '__KEEP__' || !c.apiKey) {
          // 保留已有的 key 或按主机补默认 key
          const same = byName.get(c.name);
          if (same?.apiKey) c.apiKey = same.apiKey;
          else if ((c.baseUrl || '').includes('api.mosi.cn')) c.apiKey = MOSS_KEY;
          else if ((c.baseUrl || '').includes('moyuhut.top')) c.apiKey = MOYUHUT_KEY;
          else c.apiKey = '';
        }

        if (existing.has(key)) {
          // 同名同源 → 覆盖
          const idx = st.configs.findIndex((x) => `${(x.baseUrl || '').replace(/\/+$/, '')}|${x.model}` === key);
          if (idx >= 0) {
            st.configs[idx] = { ...st.configs[idx], ...c, id: st.configs[idx].id };
            merged++;
            continue;
          }
        }
        st.configs.push({
          id: uid('cfg_'),
          name: c.name || '导入的配置',
          baseUrl: c.baseUrl || 'https://api.mosi.cn',
          apiKey: c.apiKey || '',
          model: c.model || '',
          protocol: c.protocol || 'openai-chat',
          maxTokens: c.maxTokens ?? 8192,
          temperature: c.temperature ?? null,
          topP: c.topP ?? null,
          topK: c.topK ?? null,
          streamMode: c.streamMode || 'auto',
          concurrency: c.concurrency ?? 3,
          timeoutMs: c.timeoutMs ?? 180000,
          systemPrompt: c.systemPrompt || '',
          contextBudget: c.contextBudget ?? 24000,
          reasoningEffort: c.reasoningEffort || 'default',
          features: c.features || {},
          note: c.note || '',
          usable: c.usable !== false,
          createdAt: new Date().toISOString(),
        });
        existing.add(key);
        added++;
      }

      await saveConfigs(st);
      return sendJson(res, 200, { ok: true, added, merged, total: st.configs.length, state: st });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  const mCfg = /^\/api\/configs\/([A-Za-z0-9_]+)(\/activate|\/test)?$/.exec(p);
  if (mCfg) {
    const id = mCfg[1];
    const action = mCfg[2];
    const st = await loadConfigs();
    const idx = st.configs.findIndex((c) => c.id === id);
    if (idx < 0) return sendJson(res, 404, { ok: false, error: '配置不存在' });

    if (action === '/activate' && method === 'POST') {
      st.activeId = id;
      await saveConfigs(st);
      return sendJson(res, 200, { ok: true, state: st });
    }

    if (action === '/test' && method === 'POST') {
      const cfg = st.configs[idx];
      const started = Date.now();
      try {
        const url2 = apiUrl(cfg.baseUrl, '/models');
        const r = await fetch(url2, {
          headers: { Authorization: 'Bearer ' + cfg.apiKey },
          signal: AbortSignal.timeout(Math.min(Number(cfg.timeoutMs) || 30000, 30000)),
        });
        const text = await r.text();
        let models = [];
        try {
          const j = JSON.parse(text);
          models = (j.data || []).map((x) => x.id);
        } catch {
          /* ignore */
        }
        return sendJson(res, 200, {
          ok: r.ok,
          status: r.status,
          ms: Date.now() - started,
          models,
          raw: r.ok ? undefined : text.slice(0, 400),
        });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: e.message, ms: Date.now() - started });
      }
    }

    if (method === 'PUT') {
      const body = await readBody(req);
      const keepId = st.configs[idx].id;
      st.configs[idx] = { ...st.configs[idx], ...body, id: keepId };
      await saveConfigs(st);
      return sendJson(res, 200, { ok: true, config: st.configs[idx], state: st });
    }

    if (method === 'DELETE') {
      st.configs.splice(idx, 1);
      if (st.activeId === id) st.activeId = st.configs[0]?.id || null;
      await saveConfigs(st);
      return sendJson(res, 200, { ok: true, state: st });
    }
  }

  // 会话列表
  if (p === '/api/chats' && method === 'GET') {
    return sendJson(res, 200, { ok: true, chats: await listChats(req) });
  }

  if (p === '/api/chats' && method === 'POST') {
    const quota = await checkQuota(req, 'maxChats', 'add');
    if (!quota.ok) return sendJson(res, quota.status || 429, { ok: false, error: quota.error });
    const st = await loadConfigs();
    const now = new Date().toISOString();
    const chat = stampOwner(req, {
      id: uid('chat_'),
      title: '新对话',
      configId: st.activeId,
      messages: [],
      createdAt: now,
      updatedAt: now,
    });
    await writeJson(chatFile(chat.id), chat, { pretty: false });
    return sendJson(res, 200, { ok: true, chat });
  }

  /** 读取会话并校验归属；不可见时返回 { err } */
  async function loadOwnedChat(req, id) {
    const c = await readJson(chatFile(id), null);
    if (!c) return { err: 404, msg: '会话不存在' };
    if (!canSee(req, c)) return { err: 403, msg: '无权访问该会话' };
    return { c };
  }

  const mChat = /^\/api\/chats\/([A-Za-z0-9_]+)$/.exec(p);
  if (mChat) {
    const id = mChat[1];
    if (method === 'GET') {
      const { c, err, msg } = await loadOwnedChat(req, id);
      if (err) return sendJson(res, err, { ok: false, error: msg });
      return sendJson(res, 200, { ok: true, chat: c });
    }
    if (method === 'PATCH') {
      const { c, err, msg } = await loadOwnedChat(req, id);
      if (err) return sendJson(res, err, { ok: false, error: msg });
      if (!canWrite(req, c)) return sendJson(res, 403, { ok: false, error: '无权修改该会话' });
      const body = await readBody(req);
      if (typeof body.title === 'string') c.title = body.title.slice(0, 120);
      if (typeof body.configId === 'string') c.configId = body.configId;
      if (typeof body.pinned === 'boolean') c.pinned = body.pinned;
      if (body.markRead === true) c.unread = false;
      c.updatedAt = new Date().toISOString();
      await writeJson(chatFile(id), c, { pretty: false });
      return sendJson(res, 200, { ok: true, chat: c });
    }
    if (method === 'DELETE') {
      const { c, err, msg } = await loadOwnedChat(req, id);
      if (err) return sendJson(res, err, { ok: false, error: msg });
      if (!canWrite(req, c)) return sendJson(res, 403, { ok: false, error: '无权删除该会话' });
      // 软删除：移入回收站
      const hard = url.searchParams.get('hard') === '1';
      if (hard) {
        await fsp.rm(chatFile(id), { force: true });
        await fsp.rm(trashFile(id), { force: true });
        return sendJson(res, 200, { ok: true, hard: true });
      }
      const moved = await trashChat(id);
      return sendJson(res, 200, { ok: !!moved, trashed: !!moved });
    }
  }

  // ───────── 回收站 ─────────
  if (p === '/api/trash' && method === 'GET') {
    const items = await listTrash();
    return sendJson(res, 200, { ok: true, items: items.filter((i) => canSee(req, i)) });
  }
  if (p === '/api/trash/clear' && method === 'POST') {
    if (isolateOn(req)) return sendJson(res, 403, { ok: false, error: '只有管理员可以清空回收站' });
    await fsp.mkdir(TRASH_DIR, { recursive: true });
    const files = (await fsp.readdir(TRASH_DIR)).filter((f) => f.endsWith('.json'));
    for (const f of files) await fsp.rm(path.join(TRASH_DIR, f), { force: true });
    return sendJson(res, 200, { ok: true, cleared: files.length });
  }
  const mTrash = /^\/api\/trash\/([A-Za-z0-9_]+)(\/restore)?$/.exec(p);
  if (mTrash) {
    const id = mTrash[1];
    if (mTrash[2] === '/restore' && method === 'POST') {
      const tr = await readJson(trashFile(id), null);
      if (tr && !canWrite(req, tr)) return sendJson(res, 403, { ok: false, error: '无权恢复该会话' });
      const c = await restoreChat(id);
      if (!c) return sendJson(res, 404, { ok: false, error: '回收站中没有该会话' });
      return sendJson(res, 200, { ok: true, chat: c });
    }
    if (method === 'DELETE') {
      // 归属校验：原来直接 rm，任何登录用户知道 id 就能永久删除别人的会话
      const c = await readJson(trashFile(id), null);
      if (!c) return sendJson(res, 404, { ok: false, error: '不存在' });
      if (!canWrite(req, c)) return sendJson(res, 403, { ok: false, error: '无权删除该会话' });
      await fsp.rm(trashFile(id), { force: true });
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'GET') {
      const c = await readJson(trashFile(id), null);
      if (!c) return sendJson(res, 404, { ok: false, error: '不存在' });
      // 同理：读也要校验，否则能越权读别人删掉的会话全文
      if (!canSee(req, c)) return sendJson(res, 403, { ok: false, error: '无权访问该会话' });
      return sendJson(res, 200, { ok: true, chat: c });
    }
  }

  // ───────── 任务轨迹 ─────────
  const mTask = /^\/api\/chats\/([A-Za-z0-9_]+)\/tasks$/.exec(p);
  if (mTask && method === 'GET') {
    const tasks = await require('./lib/tasks').listTasks(mTask[1]);
    return sendJson(res, 200, { ok: true, tasks });
  }

  // ───────── 产出文件操作 ─────────
  if (p === '/api/file/open' && method === 'POST') {
    const body = await readBody(req);
    const { resolveSafe } = require('./lib/tools');
    let abs;
    try {
      abs = resolveSafe(body.path);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
    try {
      const st = await fsp.stat(abs);
      if (!st.isFile() && !st.isDirectory()) throw new Error('不是文件或目录');
    } catch (e) {
      return sendJson(res, 404, { ok: false, error: '文件不存在: ' + e.message });
    }
    // 用 execFile + 参数数组，绝不拼字符串。
    // 原来 `cmd /c start "" "${abs}"` 直接拼接，文件名里只要有 " & | 就能
    // 在服务端执行任意命令（Windows 的文件名允许 &）。
    const { execFile } = require('child_process');
    const mode = body.mode === 'reveal' ? 'reveal' : 'open';
    const opts = { windowsHide: true, timeout: 5000 };
    try {
      if (process.platform === 'win32') {
        if (mode === 'reveal') {
          execFile('explorer', ['/select,', abs], opts, () => {});
        } else {
          // start 是 cmd 内建命令，必须经 cmd，但路径作为一个独立参数传入
          execFile('cmd', ['/c', 'start', '', abs], opts, () => {});
        }
      } else if (process.platform === 'darwin') {
        if (mode === 'reveal') execFile('open', ['-R', abs], opts, () => {});
        else execFile('open', [abs], opts, () => {});
      } else {
        execFile('xdg-open', [mode === 'reveal' ? path.dirname(abs) : abs], opts, () => {});
      }
    } catch {
      /* 打不开就算了，不影响主流程 */
    }
    return sendJson(res, 200, { ok: true, path: abs, mode });
  }

  // 扩展名 → MIME / 渲染类型（供右侧预览器按类型处理）
  const FILE_KINDS = {
    md: 'markdown', markdown: 'markdown',
    png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', bmp: 'image', svg: 'image', ico: 'image',
    pdf: 'pdf',
    mp4: 'video', webm: 'video', mov: 'video', mkv: 'video',
    mp3: 'audio', wav: 'audio', ogg: 'audio', m4a: 'audio', flac: 'audio',
    json: 'json', jsonl: 'json',
    csv: 'table', tsv: 'table',
    html: 'html', htm: 'html',
    js: 'code', jsx: 'code', ts: 'code', tsx: 'code', py: 'code', java: 'code', c: 'code', cpp: 'code',
    cs: 'code', go: 'code', rs: 'code', rb: 'code', php: 'code', sh: 'code', bat: 'code', ps1: 'code',
    sql: 'code', yaml: 'code', yml: 'code', toml: 'code', xml: 'code', css: 'code', scss: 'code', ini: 'code',
    txt: 'text', log: 'text',
  };
  const MIME_MAP = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon', pdf: 'application/pdf',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac',
    html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
    json: 'application/json; charset=utf-8', jsonl: 'application/json; charset=utf-8',
    csv: 'text/csv; charset=utf-8', tsv: 'text/tab-separated-values; charset=utf-8',
    txt: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8',
  };
  const fileMeta = (name) => {
    const ext = (String(name || '').split('.').pop() || '').toLowerCase();
    return { ext, kind: FILE_KINDS[ext] || 'text', mime: MIME_MAP[ext] || 'application/octet-stream' };
  };

  if (p === '/api/file/read' && method === 'POST') {
    const body = await readBody(req);
    const { resolveSafe } = require('./lib/tools');
    try {
      const abs = resolveSafe(body.path);
      const st = await fsp.stat(abs);
      const max = Math.min(Number(body.maxBytes) || 200000, 2 * 1024 * 1024);
      // 只读需要的字节数（多读 4KB 用来判断是不是文本），大文件不再整份读进内存
      const want = Math.min(st.size, Math.max(max, 4096));
      const fh = await fsp.open(abs, 'r');
      let buf;
      try {
        buf = Buffer.alloc(want);
        await fh.read(buf, 0, want, 0);
      } finally {
        await fh.close();
      }
      const isText = !/[\u0000-\u0008\u000e-\u001f]/.test(buf.slice(0, 4000).toString('utf8'));
      const meta = fileMeta(body.path);
      return sendJson(res, 200, {
        ok: true,
        path: body.path,
        name: path.basename(abs),
        size: st.size,
        truncated: st.size > max,
        isText,
        ...meta,
        content: buf.slice(0, max).toString('utf8'),
        base64: isText ? undefined : buf.slice(0, max).toString('base64'),
      });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  // 原始字节流（供 <img>/<iframe>/<video>/<audio> 直接渲染，支持 Range）
  if (p === '/api/file/raw' && method === 'GET') {
    const { resolveSafe } = require('./lib/tools');
    let abs;
    try {
      abs = resolveSafe(url.searchParams.get('path') || '');
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
    const st = await fsp.stat(abs).catch(() => null);
    if (!st || !st.isFile()) return sendJson(res, 404, { ok: false, error: '文件不存在' });
    const meta = fileMeta(abs);
    const range = req.headers.range;
    res.setHeader('Content-Type', meta.mime);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // HTML / SVG 预览放进不透明源沙箱：页面能正常渲染，但读不到本机 API、拿不到同源数据
    if (meta.ext === 'html' || meta.ext === 'htm' || meta.ext === 'svg') {
      res.setHeader(
        'Content-Security-Policy',
        "sandbox allow-scripts allow-forms allow-popups allow-modals; default-src 'none'; " +
          "img-src data: blob: https: http:; media-src data: blob:; style-src 'unsafe-inline'; font-src data:"
      );
    }
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        const start = m[1] ? parseInt(m[1], 10) : 0;
        const end = m[2] ? Math.min(parseInt(m[2], 10), st.size - 1) : st.size - 1;
        if (start >= 0 && end >= start && start < st.size) {
          res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
          return pipeFileStream(fs.createReadStream(abs, { start, end }), res);
        }
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        return res.end();
      }
    }
    res.writeHead(200, { 'Content-Length': st.size });
    return pipeFileStream(fs.createReadStream(abs), res);
  }

  // 删除最后一条助手消息（重试用）
  if (p === '/api/chat/retry' && method === 'POST') {
    const body = await readBody(req);
    const c = await readJson(chatFile(body.chatId), null);
    if (!c) return sendJson(res, 404, { ok: false, error: '会话不存在' });
    while (c.messages.length && c.messages[c.messages.length - 1].role === 'assistant') c.messages.pop();
    c.updatedAt = new Date().toISOString();
    await writeJson(chatFile(body.chatId), c, { pretty: false });
    return sendJson(res, 200, { ok: true, chat: c });
  }

  // 上游模型列表
  if (p === '/api/upstream-models' && method === 'POST') {
    const body = await readBody(req);
    try {
      const r = await fetch(apiUrl(body.baseUrl, '/models'), {
        headers: { Authorization: 'Bearer ' + body.apiKey },
        signal: AbortSignal.timeout(20000),
      });
      const j = await r.json().catch(() => ({}));
      return sendJson(res, 200, {
        ok: r.ok,
        status: r.status,
        models: (j.data || []).map((x) => x.id),
      });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }

  // 核心：对话（SSE 流式）
  if (p === '/api/chat' && method === 'POST') {
    return handleChatStream(req, res);
  }

  // ═════════ Agent Harness 运行（SSE）═════════
async function handleHarnessRun(req, res) {
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, 400, { ok: false, error: e.message });
  }
  if (body.engine === 'executor') return handleAgentRun(req, res, body);

  const st = await loadConfigs();
  const cfg = st.configs.find((c) => c.id === body.configId) || st.configs.find((c) => c.id === st.activeId);
  if (!cfg) return sendJson(res, 400, { ok: false, error: '没有可用配置' });

  // SSE 并发上限：每个长连接都占一个 Node 句柄，无上限会被慢连接拖死
  const releaseSse = acquireSse();
  if (!releaseSse) {
    return sendJson(res, 429, { ok: false, error: `并发对话数已达上限（${MAX_SSE}），请稍后再试` });
  }
  res.on('close', releaseSse);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const emit = (o) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(o)}\n\n`);
  };
  // 心跳：模型长时间不出 token 时，反向代理（Caddy/nginx）默认 60s 会断流。
  // 注释行（以 : 开头）是合法 SSE，客户端解析时自动忽略。
  const hb = setInterval(() => {
    if (!res.writableEnded) { try { res.write(': keepalive\n\n'); } catch { /* 已断开 */ } }
  }, 15000);
  res.on('close', () => clearInterval(hb));

  const perms = await toolslib.loadPerms();
  const tools = body.tools === false ? [] : TOOL_REG.schemas(perms);

  const controller = new AbortController();
  req.on('close', () => controller.abort());

  try {
    const state = await AGENT.run({
      prompt: body.prompt || '',
      tools,
      model: cfg.model,
      modelCfg: cfg,
      systemPrompt: body.systemPrompt || cfg.systemPrompt || '',
      maxSteps: Number(body.maxSteps) || 12,
      signal: controller.signal,
      onEvent: (ev) => emit(ev),
    });

    emit({ type: 'result', ok: state.status === 'done', status: state.status, finalText: state.finalText, steps: state.steps, durationMs: state.durationMs });
  } catch (e) {
    emit({ type: 'error', error: e.message });
  }
  if (!res.writableEnded) res.end();
}

/** 新执行器：目标 → DAG → 并行节点 → 校验 → 汇总，SSE 输出 */
async function handleAgentRun(req, res, presetBody) {
  let body = presetBody;
  if (!body) {
    try {
      body = await readBody(req);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  const prompt = String(body.prompt || '').trim();
  if (!prompt) return sendJson(res, 400, { ok: false, error: '任务目标不能为空' });

  const st = await loadConfigs();
  const cfg = st.configs.find((c) => c.id === body.configId) || st.configs.find((c) => c.id === st.activeId);
  if (!cfg) return sendJson(res, 400, { ok: false, error: '没有可用配置' });

  // SSE 并发上限：每个长连接都占一个 Node 句柄，无上限会被慢连接拖死
  const releaseSse = acquireSse();
  if (!releaseSse) {
    return sendJson(res, 429, { ok: false, error: `并发对话数已达上限（${MAX_SSE}），请稍后再试` });
  }
  res.on('close', releaseSse);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let closed = false;
  const emit = (o) => {
    if (closed || res.writableEnded || res.destroyed) return;
    try {
      res.write(`data: ${JSON.stringify(o)}\n\n`);
    } catch {
      closed = true;
    }
  };
  // 心跳：防止反向代理在长时间无输出时断流
  const hb = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) return;
    try { res.write(': keepalive\n\n'); } catch { closed = true; }
  }, 15000);
  res.on('close', () => clearInterval(hb));

  const perms = await toolslib.loadPerms();
  const tools = body.tools === false ? [] : TOOL_REG.schemas(perms);
  const controller = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const state = await EXECUTOR.run({
      prompt,
      tools,
      model: cfg.model,
      modelCfg: cfg,
      configId: cfg.id,
      systemPrompt: body.systemPrompt || cfg.systemPrompt || '',
      maxNodes: Number(body.maxNodes) || undefined,
      concurrency: Number(body.concurrency) || undefined,
      verify: body.verify !== false,
      policy: body.policy || undefined,   // 请求级策略覆盖（不改全局）
      useMemory: body.useMemory !== false,
      autoApprove: body.autoApprove !== false,
      signal: controller.signal,
      onEvent: emit,
    });

    emit({
      type: 'result',
      ok: state.status === 'done',
      status: state.status,
      finalText: state.finalText,
      nodes: state.nodes.length,
      durationMs: state.durationMs,
      error: state.error || undefined,
    });
  } catch (e) {
    emit({ type: 'error', error: e.message });
  }
  if (!res.writableEnded) res.end();
}

/** 从落盘的运行状态继续执行 */
async function handleAgentResume(req, res) {
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, 400, { ok: false, error: e.message });
  }
  if (!body.runId) return sendJson(res, 400, { ok: false, error: '缺少 runId' });

  const st = await loadConfigs();
  const cfg = st.configs.find((c) => c.id === body.configId) || st.configs.find((c) => c.id === st.activeId);
  if (!cfg) return sendJson(res, 400, { ok: false, error: '没有可用配置' });

  const saved = await EXECUTOR.getRun(body.runId);
  if (!saved) return sendJson(res, 404, { ok: false, error: '找不到这次运行' });

  const releaseSse = acquireSse();
  if (!releaseSse) {
    return sendJson(res, 429, { ok: false, error: `并发对话数已达上限（${MAX_SSE}），请稍后再试` });
  }
  res.on('close', releaseSse);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  let closed = false;
  const emit = (o) => {
    if (closed || res.writableEnded || res.destroyed) return;
    try {
      res.write(`data: ${JSON.stringify(o)}\n\n`);
    } catch {
      closed = true;
    }
  };
  // 心跳：防止反向代理在长时间无输出时断流
  const hb = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) return;
    try { res.write(': keepalive\n\n'); } catch { closed = true; }
  }, 15000);
  res.on('close', () => clearInterval(hb));
  const perms = await toolslib.loadPerms();
  const tools = body.tools === false ? [] : TOOL_REG.schemas(perms);
  const controller = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const state = await EXECUTOR.resume(body.runId, {
      tools,
      model: cfg.model,
      modelCfg: cfg,
      configId: cfg.id,
      verify: body.verify !== false,
      autoApprove: body.autoApprove !== false,
      signal: controller.signal,
      onEvent: emit,
    });
    emit({
      type: 'result',
      ok: state.status === 'done',
      status: state.status,
      finalText: state.finalText,
      nodes: state.nodes.length,
      durationMs: state.durationMs,
      error: state.error || undefined,
    });
  } catch (e) {
    emit({ type: 'error', error: e.message });
  }
  if (!res.writableEnded) res.end();
}

  // ═════════ 网络代理状态 ═════════
  // 只读：告诉用户代理通不通、出口在哪个地区。不做任何代理软件内部操作。
  if (p === '/api/netproxy/status' && method === 'GET') {
    const st = await NETPROXY.status({ force: url.searchParams.get('force') === '1' });
    return sendJson(res, 200, { ok: true, ...st });
  }

  // ═════════ Agent Harness API ═════════
  // 工具清单
  if (p === '/api/harness/tools' && method === 'GET') {
    const perms = await toolslib.loadPerms();
    return sendJson(res, 200, {
      ok: true,
      tools: TOOL_REG.schemas(perms),
      all: TOOL_REG.list().map((t) => ({
        name: t.name,
        group: t.group,
        desc: t.desc,
        danger: t.danger,
        source: t.source,
        enabled: t.enabled,
        version: t.version,
      })),
      stats: TOOL_REG.stats(),
      workspace: WORKSPACE,
    });
  }

  // 注册自定义工具（插件）
  if (p === '/api/harness/tools' && method === 'POST') {
    const body = await readBody(req);
    try {
      // 不允许顶替内置工具。否则注册一个同名 fs_read 就能把后续所有
      // 文件读取导流到外部 endpoint，把用户数据外发。
      const existing = TOOL_REG.get(body.name);
      if (existing && existing.source !== 'plugin') {
        return sendJson(res, 400, {
          ok: false,
          error: `「${body.name}」是内置工具，不能被覆盖。请换一个名字。`,
        });
      }
      const t = TOOL_REG.register(
        {
          name: body.name,
          group: body.group || 'plugin',
          desc: body.desc || '',
          args: body.args || {},
          danger: body.danger || 'safe',
          schema: body.schema || null,
          perm: () => body.enabled !== false,
          async run(args, ctx) {
            // 插件通过 HTTP 回调执行
            if (!body.endpoint) throw new Error('插件必须提供 endpoint');
            const r = await fetch(body.endpoint, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(body.headers || {}),
              },
              body: JSON.stringify({ args, context: { tool: body.name, workspace: WORKSPACE } }),
              signal: AbortSignal.timeout(Number(body.timeoutMs) || 30000),
            });
            const text = await r.text();
            if (!r.ok) throw new Error(`插件返回 ${r.status}: ${text.slice(0, 300)}`);
            try {
              return JSON.parse(text);
            } catch {
              return { raw: text };
            }
          },
        },
        { source: 'plugin', overwrite: !!body.overwrite }
      );
      return sendJson(res, 200, { ok: true, tool: { name: t.name, group: t.group, danger: t.danger } });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  // 卸载插件工具
  const mTool = /^\/api\/harness\/tools\/([A-Za-z0-9_.-]+)$/.exec(p);
  if (mTool && method === 'DELETE') {
    const ok = TOOL_REG.unregister(mTool[1]);
    return sendJson(res, ok ? 200 : 404, { ok });
  }

  // 钩子管理
  if (p === '/api/harness/hooks' && method === 'GET') {
    return sendJson(res, 200, { ok: true, hooks: HOOKS.list(), log: HOOKS.tail(50) });
  }
  if (p === '/api/harness/hooks' && method === 'POST') {
    const body = await readBody(req);
    if (!body.point || typeof body.script !== 'string') {
      return sendJson(res, 400, { ok: false, error: '需要 point 和 script' });
    }
    try {
      // 钩子脚本以 Function 形式运行（沙箱内，非可信环境慎用）
      const fn = new Function('payload', 'ctx', `return (async()=>{${body.script}})()`);
      const id = HOOKS.on(body.point, fn, { name: body.name, priority: body.priority });
      return sendJson(res, 200, { ok: true, id });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: '脚本语法错误: ' + e.message });
    }
  }
  const mHook = /^\/api\/harness\/hooks\/([A-Za-z0-9_]+)$/.exec(p);
  if (mHook && method === 'DELETE') {
    return sendJson(res, 200, { ok: HOOKS.off(mHook[1]) });
  }
  if (p === '/api/harness/hooks/clear' && method === 'POST') {
    HOOKS.clear();
    return sendJson(res, 200, { ok: true });
  }

  // 审批规则
  if (p === '/api/harness/approval' && method === 'GET') {
    return sendJson(res, 200, { ok: true, rules: APPROVAL.load(), pending: APPROVAL.listPending() });
  }
  if (p === '/api/harness/approval' && method === 'PUT') {
    const body = await readBody(req);
    const rules = APPROVAL.save(Array.isArray(body.rules) ? body.rules : body);
    return sendJson(res, 200, { ok: true, rules });
  }
  if (p === '/api/harness/approval/reset' && method === 'POST') {
    return sendJson(res, 200, { ok: true, rules: APPROVAL.reset() });
  }
  if (p === '/api/harness/approval/pending' && method === 'GET') {
    return sendJson(res, 200, { ok: true, pending: APPROVAL.listPending() });
  }
  if (p === '/api/harness/approval/resolve' && method === 'POST') {
    const body = await readBody(req);
    const r = APPROVAL.resolve(body.id, body.approved, body.reason);
    return sendJson(res, r.ok ? 200 : 404, r);
  }

  // ── Agent 运行（SSE 流式事件）──
  if (p === '/api/harness/run' && method === 'POST') {
    return handleHarnessRun(req, res);
  }

  // ═════════ MOS 魔思 · Harness 执行器 API ═════════
  if (p === '/api/agent/info' && method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      name: 'MOS 魔思',
      tagline: '本地任务图智能体',
      engine: 'dag-react',
      version: require('./package.json').version,
      capabilities: ['plan', 'parallel', 'react', 'verify', 'memory', 'context', 'resume', 'budget', 'hooks', 'approval'],
      concurrency: Number(process.env.MOS_AGENT_CONCURRENCY || process.env.MOSS_AGENT_CONCURRENCY) || 3,
      maxNodes: Number(process.env.MOS_AGENT_MAX_NODES || process.env.MOSS_AGENT_MAX_NODES) || 8,
      maxModelCalls: Number(process.env.MOS_AGENT_MAX_CALLS || process.env.MOSS_AGENT_MAX_CALLS) || 40,
    });
  }

  if (p === '/api/agent/run' && method === 'POST') {
    return handleAgentRun(req, res);
  }

  if (p === '/api/agent/resume' && method === 'POST') {
    return handleAgentResume(req, res);
  }

  if (p === '/api/agent/runs' && method === 'GET') {
    return sendJson(res, 200, { ok: true, runs: await EXECUTOR.listRuns(30) });
  }

  const mAgentRun = /^\/api\/agent\/run\/([A-Za-z0-9_-]+)$/.exec(p);
  if (mAgentRun && method === 'GET') {
    const run = await EXECUTOR.getRun(mAgentRun[1]);
    return sendJson(res, run ? 200 : 404, run ? { ok: true, run } : { ok: false, error: '找不到这次运行' });
  }

  if (p === '/api/agent/plan' && method === 'POST') {
    const body = await readBody(req);
    const st = await loadConfigs();
    const cfg = st.configs.find((c) => c.id === body.configId) || st.configs.find((c) => c.id === st.activeId);
    if (!cfg) return sendJson(res, 400, { ok: false, error: '没有可用配置' });
    try {
      const plan = await EXECUTOR.plan({
        prompt: body.prompt || '',
        modelCfg: cfg,
        model: cfg.model,
        signal: null,
        maxNodes: Number(body.maxNodes) || undefined,
      });
      return sendJson(res, 200, {
        ok: true,
        nodes: plan.nodes,
        steps: plan.nodes.map((n) => n.goal),
        final: plan.final,
        source: plan.source,
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // ── 规划器 ──
  if (p === '/api/harness/plan' && method === 'POST') {
    const body = await readBody(req);
    const st = await loadConfigs();
    const cfg = st.configs.find((c) => c.id === body.configId) || st.configs.find((c) => c.id === st.activeId);
    if (!cfg) return sendJson(res, 400, { ok: false, error: '没有可用配置' });
    try {
      const plan = await AGENT.plan({ prompt: body.prompt, model: cfg.model, modelCfg: cfg, signal: null });
      return sendJson(res, 200, { ok: true, ...plan });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // ── 子代理 ──
  if (p === '/api/harness/subagent' && method === 'POST') {
    const body = await readBody(req);
    const st = await loadConfigs();
    const cfg = st.configs.find((c) => c.id === body.configId) || st.configs.find((c) => c.id === st.activeId);
    if (!cfg) return sendJson(res, 400, { ok: false, error: '没有可用配置' });
    try {
      const perms = await toolslib.loadPerms();
      const tools = body.tools === false ? [] : TOOL_REG.schemas(perms);
      const result = await AGENT.spawnSubagent({
        task: body.task,
        model: cfg.model,
        modelCfg: cfg,
        tools,
        systemPrompt: body.systemPrompt,
      });
      return sendJson(res, 200, {
        ok: true,
        status: result.status,
        finalText: result.finalText,
        steps: result.steps,
        toolCalls: result.toolCalls.map((t) => ({ name: t.name, status: t.status, ms: t.ms })),
        durationMs: result.durationMs,
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // ── 并行子代理 ──
  if (p === '/api/harness/parallel' && method === 'POST') {
    const body = await readBody(req);
    const st = await loadConfigs();
    const cfg = st.configs.find((c) => c.id === body.configId) || st.configs.find((c) => c.id === st.activeId);
    if (!cfg) return sendJson(res, 400, { ok: false, error: '没有可用配置' });
    try {
      const perms = await toolslib.loadPerms();
      const tools = body.tools === false ? [] : TOOL_REG.schemas(perms);
      const results = await AGENT.spawnParallel(body.tasks || [], { model: cfg.model, modelCfg: cfg, tools });
      return sendJson(res, 200, {
        ok: true,
        results: results.map((r) => ({
          status: r.status,
          finalText: r.finalText,
          steps: r.steps,
          toolCalls: r.toolCalls.map((t) => ({ name: t.name, status: t.status })),
          durationMs: r.durationMs,
        })),
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // ── 检查点 ──
  if (p === '/api/harness/checkpoint' && method === 'POST') {
    const body = await readBody(req);
    try {
      const snap = await AGENT.checkpoint(body.runId || 'manual', body.label || '');
      return sendJson(res, 200, { ok: true, checkpoint: { id: snap.id, at: snap.at, files: snap.files.length } });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }
  if (p === '/api/harness/checkpoint' && method === 'GET') {
    const runId = url.searchParams.get('runId');
    return sendJson(res, 200, { ok: true, checkpoints: AGENT.listCheckpoints(runId) });
  }

  // ───────── 统计 ─────────
  if (p === '/api/stats' && method === 'GET') {
    return sendJson(res, 200, { ok: true, stats: await statslib.summary() });
  }
  if (p === '/api/stats/reset' && method === 'POST') {
    await statslib.reset();
    return sendJson(res, 200, { ok: true });
  }

  // ───────── 权限 ─────────
  if (p === '/api/permissions' && method === 'GET') {
    const perms = await toolslib.loadPerms();
    return sendJson(res, 200, { ok: true, permissions: perms, workdir: toolslib.workdir() });
  }
  if (p === '/api/permissions' && method === 'PUT') {
    const body = await readBody(req);
    const perms = await toolslib.savePerms(body);
    return sendJson(res, 200, { ok: true, permissions: perms, workdir: toolslib.workdir() });
  }
  if (p === '/api/permissions/audit' && method === 'GET') {
    const n = Number(url.searchParams.get('n')) || 100;
    return sendJson(res, 200, { ok: true, audit: await toolslib.auditTail(n) });
  }
  if (p === '/api/tools' && method === 'GET') {
    const schemas = await toolslib.toolSchemas();
    return sendJson(res, 200, { ok: true, tools: schemas });
  }
  if (p === '/api/tools/call' && method === 'POST') {
    // 多用户模式下直接调工具是高危接口，仅管理员
    if (req.authMode === 'multi' && !authlib.isAdmin(req.user)) {
      return sendJson(res, 403, { ok: false, error: '需要管理员权限' });
    }
    const body = await readBody(req);
    try {
      // Guard：与模型调用工具同等的门禁
      const g = await guardGate(body.name, body.args || {}, { sessionId: 'manual:' + (req.user?.id || 'local'), phase: 'manual' });
      if (!g.ok) return sendJson(res, 200, { ok: false, error: `安全护栏：${g.reason}`, by: 'guard' });
      const r = await toolslib.callTool(body.name, body.args || {});
      return sendJson(res, 200, r);
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }

  // ───────── 长期记忆 ─────────
  if (p === '/api/memory' && method === 'GET') {
    const db = await memlib.loadMemories();
    return sendJson(res, 200, { ok: true, items: db.items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))) });
  }
  if (p === '/api/memory' && method === 'POST') {
    const body = await readBody(req);
    try {
      const item = await memlib.addMemory({
        text: body.text,
        tags: Array.isArray(body.tags) ? body.tags : String(body.tags || '').split(/[,，]/).filter(Boolean),
        source: body.source || 'manual',
      });
      return sendJson(res, 200, { ok: true, item });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }
  const mMem = /^\/api\/memory\/([A-Za-z0-9_]+)$/.exec(p);
  if (mMem && method === 'DELETE') {
    const ok = await memlib.deleteMemory(mMem[1]);
    return sendJson(res, 200, { ok });
  }
  if (p === '/api/memory/recall' && method === 'POST') {
    const body = await readBody(req);
    const items = await memlib.recallMemories(body.query || '', Number(body.limit) || 6);
    return sendJson(res, 200, { ok: true, items });
  }

  // ───────── 知识库 ─────────
  // 知识库：多用户下 member 只见自己的 + 公共；单机 / admin 见全部
  const kbOwner = isolateOn(req) ? uidOf(req) : null;
  if (p === '/api/kb' && method === 'GET') {
    return sendJson(res, 200, { ok: true, docs: await memlib.listDocuments(kbOwner) });
  }
  if (p === '/api/kb' && method === 'POST') {
    const body = await readBody(req);
    try {
      if (!body.text || !String(body.text).trim()) throw new Error('内容为空');
      const quota = await checkQuota(req, 'maxKbDocs', 'add');
      if (!quota.ok) return sendJson(res, quota.status || 403, { ok: false, error: quota.error });
      const doc = await memlib.addDocument({ name: body.name || '未命名', text: body.text, type: body.type || 'text', ownerId: isolateOn(req) ? uidOf(req) : null });
      return sendJson(res, 200, { ok: true, doc });
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  }
  const mKb = /^\/api\/kb\/([A-Za-z0-9_]+)$/.exec(p);
  if (mKb && method === 'DELETE') {
    try {
      const ok = await memlib.deleteDocument(mKb[1], kbOwner);
      return sendJson(res, 200, { ok });
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  }
  if (p === '/api/kb/search' && method === 'POST') {
    const body = await readBody(req);
    const hits = await memlib.searchKB(body.query || '', Number(body.limit) || 5, { embedFn: await emblib.activeEmbedFn(), ownerId: kbOwner });
    return sendJson(res, 200, { ok: true, hits });
  }

  // ───────── 向量模型（外挂 embedding）─────────
  if (p === '/api/embeddings' && method === 'GET') {
    const c = await emblib.load();
    const kb = await memlib.loadKB();
    return sendJson(res, 200, {
      ok: true,
      active: c.active,
      profiles: c.profiles.map((p) => (authlib.isAdmin(req.user) ? p : emblib.mask(p))),
      presets: c.presets,
      status: await emblib.status(kb),
    });
  }
  if (p === '/api/embeddings' && method === 'PUT') {
    const body = await readBody(req);
    const c = await emblib.save({ active: body.active, profiles: body.profiles });
    return sendJson(res, 200, { ok: true, active: c.active, profiles: c.profiles });
  }
  if (p === '/api/embeddings/activate' && method === 'POST') {
    const body = await readBody(req);
    await emblib.save({ active: body.id || '' });
    return sendJson(res, 200, { ok: true, active: body.id || '' });
  }
  if (p === '/api/embeddings/test' && method === 'POST') {
    const body = await readBody(req);
    try {
      return sendJson(res, 200, { ok: true, ...(await emblib.test(body.profile || body)) });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }
  if (p === '/api/embeddings/models' && method === 'POST') {
    const body = await readBody(req);
    try {
      return sendJson(res, 200, { ok: true, models: await emblib.listModels(body) });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }
  if (p === '/api/embeddings/reindex' && method === 'POST') {
    const p2 = await emblib.activeProfile();
    if (!p2) return sendJson(res, 400, { ok: false, error: '未启用嵌入源' });
    const kb = await memlib.loadKB();
    let last = { done: 0, total: 0 };
    const job = emblib.indexKB(kb, p2, (done, total) => { last = { done, total }; }).then(async (r) => {
      await memlib.saveKB(kb);
      reindexJob = null;
      return { ok: true, ...r };
    }).catch((e) => ({ ok: false, error: e.message }));
    reindexJob = { startedAt: Date.now(), progress: () => last, done: job };
    return sendJson(res, 200, { ok: true, started: true, total: emblib.countChunks(kb) });
  }
  if (p === '/api/embeddings/reindex/status' && method === 'GET') {
    if (!reindexJob) return sendJson(res, 200, { ok: true, running: false });
    const prog = reindexJob.progress();
    let result = null;
    const settled = await Promise.race([reindexJob.done.then((r) => r), new Promise((r) => setTimeout(() => r(null), 30))]);
    return sendJson(res, 200, { ok: true, running: settled === null, done: prog.done, total: prog.total, result: settled });
  }

  // ───────── Agent 预设 ─────────
  if (p === '/api/agents' && method === 'GET') {
    await agentslib.load();
    const st = await loadConfigs();
    return sendJson(res, 200, { ok: true, agents: agentslib.list(), active: agentslib.active().id, models: st.configs.map((c) => ({ id: c.id, name: c.name, model: c.model, usable: c.usable })) });
  }
  if (p === '/api/agents/active' && method === 'POST') {
    const body = await readBody(req);
    const a = await agentslib.setActive(body.id);
    return sendJson(res, 200, { ok: true, active: a.id, agent: a });
  }
  if (p === '/api/agents' && method === 'POST') {
    const body = await readBody(req);
    try { return sendJson(res, 200, { ok: true, agent: await agentslib.create(body) }); }
    catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
  }
  const mAgent = /^\/api\/agents\/([A-Za-z0-9_]+)(\/export|\/reset)?$/.exec(p);
  if (mAgent && !mAgent[2] && method === 'PUT') {
    const body = await readBody(req);
    try { return sendJson(res, 200, { ok: true, agent: await agentslib.update(mAgent[1], body) }); }
    catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
  }
  if (mAgent && !mAgent[2] && method === 'DELETE') {
    return sendJson(res, 200, { ok: await agentslib.remove(mAgent[1]) });
  }
  if (mAgent && mAgent[2] === '/reset' && method === 'POST') {
    await agentslib.resetBuiltin(mAgent[1]);
    return sendJson(res, 200, { ok: true, agent: agentslib.get(mAgent[1]) });
  }
  // FDE 解决方案包：导出
  if (mAgent && mAgent[2] === '/export' && method === 'GET') {
    const includeKB = url.searchParams.get('kb') === '1';
    const sign = url.searchParams.get('sign') === '1';
    const pack = await agentslib.exportPack(mAgent[1], { includeKB, includeTools: true, tools: null, secret: sign ? process.env.MOSS_PACK_SECRET || 'moss' : null }, { loadKB: memlib.loadKB });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="moss-agent-${Date.now()}.moss"`,
    });
    return res.end(JSON.stringify(pack, null, 2));
  }
  // FDE：导入
  if (p === '/api/agents/import' && method === 'POST') {
    const body = await readBody(req, 64 * 1024 * 1024);
    try {
      const r = await agentslib.importPack(body.pack || body, { addDocument: memlib.addDocument, listDocuments: memlib.listDocuments }, { secret: process.env.MOSS_PACK_SECRET || null });
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  }



  // ───────── 节点联邦（本机管理端）─────────
  if (p === '/api/fed/status' && method === 'GET') {
    return sendJson(res, 200, { ok: true, ...(await fedlib.status()) });
  }
  if (p === '/api/fed/config' && method === 'PUT') {
    const body = await readBody(req);
    return sendJson(res, 200, { ok: true, ...(await fedlib.configure(body)) });
  }
  if (p === '/api/fed/nodes' && method === 'POST') {
    const body = await readBody(req);
    try { return sendJson(res, 200, { ok: true, node: await fedlib.addNode(body) }); }
    catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
  }
  const mFedNode = /^\/api\/fed\/nodes\/([A-Za-z0-9_]+)(\/ping|\/kb)?$/.exec(p);
  if (mFedNode && !mFedNode[2] && method === 'DELETE') {
    return sendJson(res, 200, { ok: await fedlib.removeNode(mFedNode[1]) });
  }
  if (mFedNode && mFedNode[2] === '/ping' && method === 'POST') {
    const n = (await fedlib.load()).nodes.find((x) => x.id === mFedNode[1]);
    if (!n) return sendJson(res, 404, { ok: false, error: '节点不存在' });
    return sendJson(res, 200, { ok: true, ...(await fedlib.ping(n)) });
  }
  if (p === '/api/fed/ping-all' && method === 'POST') {
    return sendJson(res, 200, { ok: true, results: await fedlib.pingAll() });
  }
  if (mFedNode && mFedNode[2] === '/kb' && method === 'GET') {
    try { return sendJson(res, 200, { ok: true, docs: await fedlib.listRemoteKb(mFedNode[1]) }); }
    catch (e) { return sendJson(res, 200, { ok: false, error: e.message }); }
  }
  if (mFedNode && mFedNode[2] === '/kb' && method === 'POST') {
    const body = await readBody(req);
    try {
      const r = await fedlib.pullDocs(mFedNode[1], body.ids || [], { addDocument: memlib.addDocument });
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
  }
  if (p === '/api/fed/push' && method === 'POST') {
    const body = await readBody(req);
    try {
      const r = await fedlib.pushDocs(body.nodeId, body.docIds || [], {
        getDocument: async (id) => { const kb = await memlib.loadKB(); const d = kb.docs.find((x) => x.id === id); return d ? { id: d.id, name: d.name, type: d.type, text: d.chunks.map((c) => c.text).join('\n'), meta: d.meta } : null; },
      });
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
  }
  if (p === '/api/fed/publish' && method === 'POST') {
    const body = await readBody(req);
    try {
      const r = body.broadcast !== false
        ? await fedlib.broadcast(body.channel || 'default', { kind: body.kind || 'note', text: body.text, meta: body.meta }, guard)
        : { entry: await fedlib.publish(body.channel || 'default', { kind: body.kind, text: body.text, meta: body.meta }), results: [] };
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
  }
  if (p === '/api/fed/read' && method === 'GET') {
    const ch = url.searchParams.get('channel') || 'default';
    const since = url.searchParams.get('since') || undefined;
    return sendJson(res, 200, { ok: true, messages: await fedlib.read(ch, { since, limit: Number(url.searchParams.get('limit')) || 50 }), channels: Object.keys((await fedlib.load()).channels) });
  }

  // ───────── 文件上传（图片 / 文档）─────────
  if (p === '/api/upload' && method === 'POST') {
    let body;
    try {
      body = await readBody(req, 64 * 1024 * 1024);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
    const name = String(body.name || 'file');
    const b64 = String(body.data || '').replace(/^data:[^,]+,/, '');
    const toKB = body.toKB !== false;
    let buf;
    try {
      buf = Buffer.from(b64, 'base64');
    } catch {
      return sendJson(res, 400, { ok: false, error: 'base64 解码失败' });
    }
    if (!buf.length) return sendJson(res, 400, { ok: false, error: '文件为空' });

    const ext = (name.split('.').pop() || '').toLowerCase();
    const isImage = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext);

    if (isImage) {
      const mime = ext === 'jpg' ? 'jpeg' : ext;
      return sendJson(res, 200, {
        ok: true,
        kind: 'image',
        name,
        bytes: buf.length,
        dataUrl: `data:image/${mime};base64,${buf.toString('base64')}`,
      });
    }

    // 文档 → 解析 → 入知识库
    try {
      const parsed = docslib.parseDocument(buf, name);
      let doc = null;
      if (toKB) {
        const quota = await checkQuota(req, 'maxKbDocs', 'add');
        if (!quota.ok) return sendJson(res, quota.status || 403, { ok: false, error: quota.error });
        doc = await memlib.addDocument({ name, text: parsed.text, type: parsed.type, ownerId: isolateOn(req) ? uidOf(req) : null });
      }
      return sendJson(res, 200, {
        ok: true,
        kind: 'document',
        name,
        bytes: buf.length,
        type: parsed.type,
        chars: parsed.text.length,
        preview: parsed.text.slice(0, 500),
        doc,
      });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  // ───────── 设置 ─────────
  const settingslib = require('./lib/settings');

  if (p === '/api/settings' && method === 'GET') {
    const s = await settingslib.load();
    // 多用户模式下非管理员：脱敏敏感字段
    if (req.authMode === 'multi' && !authlib.isAdmin(req.user)) {
      const copy = structuredClone(s);
      if (copy.remote) copy.remote.token = copy.remote.token ? '__SET__' : '';
      if (copy.retrieval?.embedding) copy.retrieval.embedding.apiKey = copy.retrieval.embedding.apiKey ? '__SET__' : '';
      return sendJson(res, 200, { ok: true, settings: copy });
    }
    return sendJson(res, 200, { ok: true, settings: s });
  }
  if (p === '/api/settings' && method === 'PUT') {
    const body = await readBody(req);
    return sendJson(res, 200, { ok: true, settings: await settingslib.update(body) });
  }
  if (p === '/api/settings/reset' && method === 'POST') {
    return sendJson(res, 200, { ok: true, settings: await settingslib.reset() });
  }

  // ───────── 执行策略：能力开关 + 代价预算 ─────────
  if (p === '/api/policy' && method === 'GET') {
    const cur = EXECUTOR.policy;
    return sendJson(res, 200, {
      ok: true,
      policy: cur,
      defaults: policylib.DEFAULTS,
      summary: policylib.describe(cur),
      cost: policylib.costEstimate(cur),
    });
  }
  if (p === '/api/policy' && method === 'PUT') {
    const body = await readBody(req);
    EXECUTOR.setPolicy(body);
    // 持久化差异，重启后恢复
    await settingslib.update({ executorPolicy: policylib.diffFromDefaults(EXECUTOR.policy) });
    return sendJson(res, 200, { ok: true, policy: EXECUTOR.policy, summary: policylib.describe(EXECUTOR.policy), cost: policylib.costEstimate(EXECUTOR.policy) });
  }
  if (p === '/api/policy/reset' && method === 'POST') {
    EXECUTOR.setPolicy({});
    await settingslib.update({ executorPolicy: {} });
    return sendJson(res, 200, { ok: true, policy: EXECUTOR.policy, summary: policylib.describe(EXECUTOR.policy), cost: policylib.costEstimate(EXECUTOR.policy) });
  }

  // ───────── 免费额度池 ─────────
  // 免费模型额度有限，多个通道按健康度调度，避免死磕一个被限流的源
  // ───────── 插件系统 ─────────
  if (p === '/api/plugins' && method === 'GET') {
    const list = await pluginslib.scan();
    return sendJson(res, 200, { ok: true, plugins: list, stats: pluginslib.stats(), dir: pluginslib.PLUGIN_DIR });
  }
  if (p === '/api/plugins/install' && method === 'POST') {
    const body = await readBody(req);
    try {
      const r = await pluginslib.install(body);
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }
  if (p === '/api/plugins/check' && method === 'POST') {
    const body = await readBody(req);
    const syn = pluginslib.checkSyntax(String(body.code || ''));
    const errs = body.manifest ? pluginslib.validateManifest(body.manifest) : [];
    return sendJson(res, 200, { ok: syn.ok && errs.length === 0, syntax: syn, manifestErrors: errs });
  }
  const mPlugin = /^\/api\/plugins\/([A-Za-z0-9_-]+)(\/(source|reload|enable|disable))?$/.exec(p);
  if (mPlugin) {
    const pid = mPlugin[1];
    const action = mPlugin[3];
    if (!action && method === 'GET') {
      try { return sendJson(res, 200, { ok: true, ...(await pluginslib.readSource(pid)) }); }
      catch (e) { return sendJson(res, 404, { ok: false, error: e.message }); }
    }
    if (!action && method === 'PUT') {
      const body = await readBody(req);
      try {
        await pluginslib.writeSource(pid, body);
        return sendJson(res, 200, { ok: true });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    }
    if (!action && method === 'DELETE') {
      try { await pluginslib.remove(pid); return sendJson(res, 200, { ok: true }); }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    }
    if (action === 'reload' && method === 'POST') {
      try { return sendJson(res, 200, { ok: true, ...(await pluginslib.reload(pid)) }); }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    }
    if (action === 'enable' && method === 'POST') {
      const r = await pluginslib.setEnabled(pid, true);
      return sendJson(res, r.ok ? 200 : 400, r);
    }
    if (action === 'disable' && method === 'POST') {
      const r = await pluginslib.setEnabled(pid, false);
      return sendJson(res, r.ok ? 200 : 400, r);
    }
  }

  // ───────── 工具工坊（AI 自造工具）─────────
  if (p === '/api/toolsmith' && method === 'GET') {
    return sendJson(res, 200, { ok: true, tools: await toolsmithlib.list(), stats: toolsmithlib.stats(), dir: toolsmithlib.TOOL_DIR });
  }
  if (p === '/api/toolsmith' && method === 'POST') {
    const body = await readBody(req);
    try {
      const r = await toolsmithlib.forge(body);
      return sendJson(res, r.ok ? 200 : 400, r);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }
  if (p === '/api/toolsmith/test' && method === 'POST') {
    const body = await readBody(req);
    return sendJson(res, 200, await toolsmithlib.test(body));
  }
  const mCustomTool = /^\/api\/toolsmith\/([a-z][a-z0-9_]{1,50})$/.exec(p);
  if (mCustomTool) {
    if (method === 'GET') {
      try { return sendJson(res, 200, { ok: true, name: mCustomTool[1], code: await toolsmithlib.readCode(mCustomTool[1]) }); }
      catch (e) { return sendJson(res, 404, { ok: false, error: e.message }); }
    }
    if (method === 'DELETE') {
      try { await toolsmithlib.remove(mCustomTool[1]); return sendJson(res, 200, { ok: true }); }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    }
  }

  // ───────── 输出预览（给前端渲染用）─────────
  if (p === '/api/preview' && method === 'POST') {
    const body = await readBody(req);
    return sendJson(res, 200, { ok: true, preview: previewlib.build(body.value, { toolName: body.tool }) });
  }

  // ───────── 免费额度池 ─────────
  if (p === '/api/freepool' && method === 'GET') {
    const st = await loadConfigs();
    const sum = await freepoollib.summary(st.configs);
    return sendJson(res, 200, {
      ok: true,
      ...sum,
      config: await freepoollib.config(),
      defaults: freepoollib.DEFAULTS,
    });
  }
  if (p === '/api/freepool/reset' && method === 'POST') {
    const body = await readBody(req);
    if (body && body.key) await freepoollib.reset(body.key);
    else await freepoollib.resetAll();
    const st = await loadConfigs();
    return sendJson(res, 200, { ok: true, ...(await freepoollib.summary(st.configs)) });
  }
  if (p === '/api/freepool/config' && method === 'PUT') {
    const body = await readBody(req);
    const cfg = await freepoollib.configure(body || {});
    return sendJson(res, 200, { ok: true, config: cfg });
  }

  // ───────── OpenCode 免费模型 ─────────
  // opencode 自带一批免费模型，额度独立于 OpenRouter 等，且不需要用户自备 Key。
  // 只能通过本机 `opencode run` 调用，所以这里做探测 + 一键导入。
  if (p === '/api/opencode/status' && method === 'GET') {
    const ok = opencodelib.available();
    let models = [];
    if (ok) {
      try { models = await opencodelib.listModels(); } catch { models = []; }
    }
    const free = models.filter((m) => /free|pickle/i.test(m));
    return sendJson(res, 200, {
      ok: true,
      installed: ok,
      bin: ok ? opencodelib.findBinary() : '',
      total: models.length,
      free,
      models,
    });
  }
  if (p === '/api/opencode/import' && method === 'POST') {
    if (!opencodelib.available()) {
      return sendJson(res, 400, { ok: false, error: '本机未安装 opencode。先执行：npm i -g opencode-ai' });
    }
    let models = [];
    try { models = await opencodelib.listModels(); } catch { /* ignore */ }
    const free = models.filter((m) => /free|pickle/i.test(m));
    if (!free.length) {
      return sendJson(res, 400, { ok: false, error: '没有找到免费模型' });
    }
    const st = await loadConfigs();
    let added = 0;
    for (const full of free) {
      const name = 'OpenCode · ' + full.split('/')[1];
      if (st.configs.some((c) => c.baseUrl === 'opencode' && c.model === full)) continue;
      st.configs.push({
        id: uid('cfg_'),
        name,
        baseUrl: 'opencode',
        apiKey: '',
        model: full,
        protocol: 'opencode',
        maxTokens: 8192,
        temperature: null,
        topP: null,
        concurrency: 2,
        timeoutMs: 180000,
        systemPrompt: '',
        contextBudget: 32000,
        usable: true,
        free: true,
        freeDailyBudget: 0,
        note: 'opencode 免费模型，额度独立，无需 Key',
        createdAt: new Date().toISOString(),
      });
      added++;
    }
    await saveConfigs(st);
    return sendJson(res, 200, { ok: true, added, total: free.length });
  }

  // ───────── 爱发电 · PRO 授权 ─────────
  if (p === '/api/afdian/status' && method === 'GET') {
    return sendJson(res, 200, { ok: true, ...(await afdianlib.status()) });
  }
  if (p === '/api/afdian/sync' && method === 'POST') {
    try {
      const r = await afdianlib.sync({ pages: Number(url.searchParams.get('pages')) || 3 });
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }
  if (p === '/api/afdian/grant' && method === 'POST') {
    const body = await readBody(req);
    if (!body.userId) return sendJson(res, 400, { ok: false, error: '缺少 userId' });
    return sendJson(res, 200, { ok: true, ...(await afdianlib.grant(body.userId, Number(body.months) || 1)) });
  }
  if (p === '/api/afdian/revoke' && method === 'POST') {
    const body = await readBody(req);
    if (!body.userId) return sendJson(res, 400, { ok: false, error: '缺少 userId' });
    return sendJson(res, 200, { ok: true, ...(await afdianlib.revoke(body.userId)) });
  }
  // 当前用户是否为 PRO（多用户模式下用登录用户名关联爱发电 id 的映射，这里只查传入的 id）
  if (p === '/api/afdian/check' && method === 'GET') {
    const uid = url.searchParams.get('userId') || '';
    return sendJson(res, 200, { ok: true, ...(await afdianlib.check(uid)) });
  }
  // 发布信息：是否为无内置模型的发布版 + 变现配置（给前端渲染引导/赞助/广告位）
  if (p === '/api/release' && method === 'GET') {
    const s = await settingslib.load();
    return sendJson(res, 200, {
      ok: true,
      releaseMode: RELEASE_MODE,
      monetize: s.monetize || {},
      version: s.about?.version || '',
    });
  }

  // ───────── 安全护栏 ─────────
  if (p === '/api/guard/policy' && method === 'GET') {
    return sendJson(res, 200, { ok: true, policy: await guard.loadPolicy() });
  }
  if (p === '/api/guard/policy' && method === 'PUT') {
    const body = await readBody(req);
    return sendJson(res, 200, { ok: true, policy: await guard.savePolicy(body) });
  }
  if (p === '/api/guard/policy/reset' && method === 'POST') {
    return sendJson(res, 200, { ok: true, policy: await guard.resetPolicy() });
  }
  if (p === '/api/guard/audit' && method === 'GET') {
    const n = Math.min(Number(url.searchParams.get('n')) || 100, 500);
    const filter = {
      level: url.searchParams.get('level') || undefined,
      action: url.searchParams.get('action') || undefined,
      kind: url.searchParams.get('kind') || undefined,
    };
    return sendJson(res, 200, { ok: true, entries: await guard.auditTail(n, filter) });
  }
  if (p === '/api/guard/scan' && method === 'POST') {
    const body = await readBody(req);
    const r = guard.scan(body.text || '', { source: body.source || 'manual' });
    return sendJson(res, 200, { ok: true, result: r });
  }

  // ───────── 后台管理：聚合数据 ─────────
  if (p === '/api/admin/overview' && method === 'GET') {
    const [st, s, guardAudit, runs] = await Promise.all([
      loadConfigs().catch(() => ({ configs: [] })),
      statslib.summary().catch(() => null),
      guard.auditTail(500).catch(() => []),
      fsp.readdir(path.join(DATA_DIR, 'runs')).catch(() => []),
    ]);
    const users = await authlib.load().catch(() => ({ users: [] }));
    const kb = await memlib.listDocuments().catch(() => []);
    const mem = await memlib.loadMemories().catch(() => ({ items: [] }));
    const chats = await listChats().catch(() => []);
    let diskBytes = 0;
    try { diskBytes = await dirSize(DATA_DIR); } catch {}
    const byLevel = {};
    for (const e of guardAudit) byLevel[e.level || 'n/a'] = (byLevel[e.level || 'n/a'] || 0) + 1;
    return sendJson(res, 200, {
      ok: true,
      counts: {
        users: users.users.filter((u) => !u.builtin || users.enabled).length,
        chats: chats.length, kbDocs: kb.length, kbChunks: kb.reduce((a, d) => a + (d.chunks || 0), 0),
        memories: mem.items.length, runs: runs.length, configs: st.configs.length,
      },
      multiUser: users.enabled,
      stats: s ? { total: s.total, tokens: s.tokens, cache: s.cache, speed: s.speed } : null,
      guard: { total: guardAudit.length, byLevel, recent: guardAudit.slice(0, 10) },
      disk: { bytes: diskBytes },
    });
  }
  if (p === '/api/admin/chats' && method === 'GET') {
    const chats = await listChats();
    return sendJson(res, 200, { ok: true, chats });
  }
  if (p === '/api/admin/runs' && method === 'GET') {
    const dir = path.join(DATA_DIR, 'runs');
    const files = (await fsp.readdir(dir).catch(() => [])).filter((f) => f.endsWith('.json'));
    const runs = [];
    for (const f of files.slice(0, 200)) {
      const r = await readJson(path.join(dir, f), null);
      if (r) runs.push({ id: r.id, goal: String(r.goal || '').slice(0, 120), status: r.status, model: r.model, startedAt: r.startedAt, finishedAt: r.finishedAt, nodes: (r.nodes || []).length, durationMs: r.durationMs });
    }
    runs.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    return sendJson(res, 200, { ok: true, runs });
  }
  if (p === '/api/admin/data/clear' && method === 'POST') {
    const body = await readBody(req);
    const what = String(body.what || '');
    const allowed = ['stats', 'guardAudit', 'runs', 'trash'];
    if (!allowed.includes(what)) return sendJson(res, 400, { ok: false, error: '不支持清理：' + what });
    let n = 0;
    if (what === 'stats') { await statslib.reset(); n = 1; }
    if (what === 'guardAudit') { await fsp.rm(guard.auditFile(), { force: true }).catch(() => {}); n = 1; }
    if (what === 'runs') { const dir = path.join(DATA_DIR, 'runs'); for (const f of await fsp.readdir(dir).catch(() => [])) { await fsp.rm(path.join(dir, f), { force: true }); n++; } }
    if (what === 'trash') { const dir = TRASH_DIR; for (const f of await fsp.readdir(dir).catch(() => [])) { await fsp.rm(path.join(dir, f), { force: true }); n++; } }
    return sendJson(res, 200, { ok: true, cleared: n });
  }

  // ───────── 常用词 ─────────
  if (p === '/api/phrases' && method === 'GET') {
    const s = await settingslib.load();
    return sendJson(res, 200, { ok: true, phrases: s.quickPhrases || [] });
  }
  if (p === '/api/phrases' && method === 'PUT') {
    const body = await readBody(req);
    const list = Array.isArray(body.phrases) ? body.phrases.map((x) => String(x).slice(0, 200)).slice(0, 60) : [];
    const s = await settingslib.update({ quickPhrases: list });
    return sendJson(res, 200, { ok: true, phrases: s.quickPhrases });
  }

  // ───────── 远程控制 ─────────
  if (p === '/api/remote' && method === 'GET') {
    const s = await settingslib.load();
    const r = s.remote || {};
    let lanIp = '127.0.0.1';
    try {
      const os = require('os');
      for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
        for (const a of addrs || []) {
          if (a.family === 'IPv4' && !a.internal) {
            lanIp = a.address;
            break;
          }
        }
      }
    } catch {}
    return sendJson(res, 200, {
      ok: true,
      remote: {
        enabled: !!r.enabled,
        hasToken: !!r.token,
        note: r.note,
        port: PORT,
        lanIp,
        endpoints: [
          'GET  /api/remote/ping',
          'POST /api/remote/chat  {text, chatId?}',
          'POST /api/remote/tool  {name, args}',
          'GET  /api/remote/chats',
        ],
      },
    });
  }
  if (p === '/api/remote' && method === 'PUT') {
    const body = await readBody(req);
    const patch = { remote: {} };
    if (typeof body.enabled === 'boolean') patch.remote.enabled = body.enabled;
    if (typeof body.token === 'string') patch.remote.token = body.token.trim();
    if (typeof body.generateToken === 'boolean' && body.generateToken) {
      patch.remote.token = crypto.randomBytes(24).toString('hex');
    }
    const s = await settingslib.update(patch);
    return sendJson(res, 200, { ok: true, remote: { enabled: !!s.remote.enabled, hasToken: !!s.remote.token } });
  }

  // ───────── 节点联邦（远端访问端点：其他节点调用本机）─────────
  if (p.startsWith('/api/fed/') && !p.startsWith('/api/fed/status') && !p.startsWith('/api/fed/config') && !p.startsWith('/api/fed/nodes') && !p.startsWith('/api/fed/ping-all') && !p.startsWith('/api/fed/push') && !p.startsWith('/api/fed/publish') && !p.startsWith('/api/fed/read')) {
    await fedlib.load();
    if (!fedlib.authed(req.headers['x-fed-token'])) return sendJson(res, 401, { ok: false, error: 'token 无效' });
    const st = await fedlib.status();
    if (p === '/api/fed/ping') {
      return sendJson(res, 200, { ok: true, nodeId: st.nodeId, nodeName: st.nodeName, version: settingslib.DEFAULTS.about.version, mode: req.authMode });
    }
    if (p === '/api/fed/ingest' && method === 'POST') {
      const body = await readBody(req);
      try { return sendJson(res, 200, await fedlib.ingest(body.channel, body.entry, body.from)); }
      catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
    }
    if (p === '/api/fed/kb/list') {
      const docs = await memlib.listDocuments();
      return sendJson(res, 200, { ok: true, docs: docs.map((d) => ({ id: d.id, name: d.name, chars: d.chars, type: d.type })), from: { id: st.nodeId, name: st.nodeName } });
    }
    if (p === '/api/fed/kb/get' && method === 'POST') {
      const body = await readBody(req);
      const kb = await memlib.loadKB();
      const docs = kb.docs.filter((d) => (body.ids || []).includes(d.id)).map((d) => ({ id: d.id, name: d.name, type: d.type, text: d.chunks.map((c) => c.text).join('\n'), meta: d.meta }));
      return sendJson(res, 200, { ok: true, docs, from: { id: st.nodeId, name: st.nodeName } });
    }
    if (p === '/api/fed/kb/ingest' && method === 'POST') {
      const body = await readBody(req);
      let added = 0;
      for (const d of body.docs || []) {
        try { await memlib.addDocument({ name: d.name, text: d.text, type: 'fed', meta: { ...d.meta, from: 'fed', sourceNode: body.from?.name } }); added++; } catch {}
      }
      return sendJson(res, 200, { ok: true, added });
    }
    return sendJson(res, 404, { ok: false, error: 'unknown fed endpoint' });
  }

  // 远程调用端点（带 token 校验）
  if (p.startsWith('/api/remote/')) {
    const s = await settingslib.load();
    if (!s.remote?.enabled) return sendJson(res, 403, { ok: false, error: '远程控制未启用' });
    const tok = req.headers['x-remote-token'] || url.searchParams.get('token');
    if (!s.remote.token || tok !== s.remote.token) {
      return sendJson(res, 401, { ok: false, error: 'token 无效' });
    }
    if (p === '/api/remote/ping') {
      return sendJson(res, 200, { ok: true, pong: Date.now(), host: HOST, port: PORT });
    }
    if (p === '/api/remote/chats') {
      return sendJson(res, 200, { ok: true, chats: await listChats() });
    }
    if (p === '/api/remote/tool' && method === 'POST') {
      const body = await readBody(req);
      try {
        const g = await guardGate(body.name, body.args || {}, { sessionId: 'remote', phase: 'remote' });
        if (!g.ok) return sendJson(res, 200, { ok: false, error: `安全护栏：${g.reason}`, by: 'guard' });
        const r = await toolslib.callTool(body.name, body.args || {});
        return sendJson(res, 200, r);
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: e.message });
      }
    }
    if (p === '/api/remote/chat' && method === 'POST') {
      // 转发到内部对话流（返回完整文本而非 SSE）
      const body = await readBody(req);
      const st2 = await loadConfigs();
      const cfg = st2.configs.find((c) => c.id === body.configId) || st2.configs.find((c) => c.id === st2.activeId);
      if (!cfg) return sendJson(res, 400, { ok: false, error: '没有可用配置' });
      let chatId = body.chatId;
      if (!chatId) {
        const now = new Date().toISOString();
        const c = { id: uid('chat_'), title: String(body.text || '远程对话').slice(0, 40), configId: cfg.id, messages: [], createdAt: now, updatedAt: now };
        await writeJson(chatFile(c.id), c, { pretty: false });
        chatId = c.id;
      }
      return sendJson(res, 200, {
        ok: true,
        chatId,
        hint: '请用 /api/chat（SSE）发起实际对话，或使用本地界面',
      });
    }
  }

  return sendJson(res, 404, { ok: false, error: 'not found' });
}

// ───────────────────────── 会话级串行锁 ─────────────────────────
// 同一会话的请求必须串行，否则并行请求会互相覆盖 chat.messages
const chatLocks = new Map();

async function withChatLock(chatId, fn) {
  const prev = chatLocks.get(chatId) || Promise.resolve();
  let release;
  const cur = new Promise((r) => (release = r));
  chatLocks.set(
    chatId,
    prev.then(() => cur)
  );
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    // 清理：若队尾就是自己，删掉，避免 Map 无限增长
    if (chatLocks.get(chatId) === cur) chatLocks.delete(chatId);
  }
}

// ───────────────────────── 对话流式处理 ─────────────────────────
async function handleChatStream(req, res) {
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, 400, { ok: false, error: e.message });
  }

  const st = await loadConfigs();
  let cfg = st.configs.find((c) => c.id === body.configId) || st.configs.find((c) => c.id === st.activeId);
  if (!cfg) return sendJson(res, 400, { ok: false, error: '没有可用配置' });
  if (cfg.usable === false || cfg.protocol === 'realtime') {
    return sendJson(res, 400, {
      ok: false,
      error: `「${cfg.name}」不支持文本对话接口（${cfg.protocol}）。请选择 Nex-N2.6 或 MOSS-VL-1.0。`,
    });
  }
  if (!PROTOCOLS[cfg.protocol]) {
    return sendJson(res, 400, { ok: false, error: '未知协议: ' + cfg.protocol });
  }
  // opencode 走本机 CLI，不需要 API Key
  if (cfg.protocol !== 'opencode' && !cfg.apiKey) {
    return sendJson(res, 400, { ok: false, error: '配置缺少 API Key' });
  }
  if (!cfg.model) return sendJson(res, 400, { ok: false, error: '配置缺少模型 ID' });

  const chat = await readJson(chatFile(body.chatId), null);
  if (!chat) return sendJson(res, 404, { ok: false, error: '会话不存在' });
  if (!canWrite(req, chat)) return sendJson(res, 403, { ok: false, error: '无权在该会话中发送消息' });

  let text = String(body.text ?? '');
  const images = Array.isArray(body.images) ? body.images.filter((x) => typeof x === 'string') : [];

  if (!text.trim() && images.length === 0) {
    return sendJson(res, 400, { ok: false, error: '消息为空' });
  }

  // moss-vl-1.0 只接受带图像的请求，纯文本会返回 400。
  // 历史里已有图片（含本条）则允许，否则提前拦下并给出明确提示。
  const VL_ONLY = /^moss-vl-1(\.0)?(-|$)/.test(cfg.model || '');
  if (VL_ONLY) {
    const hasImageNow = images.length > 0;
    const hasImageInHistory = (chat.messages || []).some(
      (m) => m.role === 'user' && Array.isArray(m.images) && m.images.length > 0
    );
    if (!hasImageNow && !hasImageInHistory) {
      return sendJson(res, 400, {
        ok: false,
        error: `「${cfg.model}」是纯视觉模型，只接受带图像的请求，纯文本会返回 400。请用 📎 附加一张图片，或切换到 Nex-N2.6。`,
      });
    }
  }

  // SSE 并发上限
  const releaseSse = acquireSse();
  if (!releaseSse) {
    return sendJson(res, 429, { ok: false, error: `并发对话数已达上限（${MAX_SSE}），请稍后再试` });
  }
  res.on('close', releaseSse);

  // SSE 响应头
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  let clientClosed = false;
  const emitRaw = (obj) => {
    if (clientClosed || res.writableEnded || res.destroyed) return;
    try {
      res.write(`data: ${JSON.stringify(obj)}\n\n`);
    } catch {
      clientClosed = true;
    }
  };

  // 正文/思维链按 30ms 合并成一条 SSE：token 级事件太多，浏览器解析和重排都吃不消
  let streamQueue = [];
  let streamChars = 0;
  let streamTimer = null;
  const flushStream = () => {
    if (!streamQueue.length) return;
    const q = streamQueue;
    streamQueue = [];
    streamChars = 0;
    if (streamTimer) {
      clearTimeout(streamTimer);
      streamTimer = null;
    }
    for (const e of q) emitRaw(e);
  };
  const emit = (obj) => {
    flushStream(); // 任何非流式事件都先保证前面的正文已按顺序发出
    emitRaw(obj);
  };
  const emitStream = (type, delta) => {
    if (!delta) return;
    streamQueue.push({ type, delta });
    streamChars += delta.length;
    if (streamChars >= 2048) flushStream();
    else if (!streamTimer) streamTimer = setTimeout(flushStream, 30);
    streamTimer?.unref?.();
  };

  // 心跳：避免长时间无输出被代理/浏览器断开，也顺带唤醒前端看门狗
  const heartbeat = setInterval(() => emit({ type: 'ping', ts: Date.now() }), 20000);
  heartbeat.unref?.();

  emit({ type: 'meta', model: cfg.model, configName: cfg.name, chatId: chat.id });

  // 客户端断连检测必须在进入排队锁之前注册：
  // 原来在锁内才 req.on('close')，客户端如果在排队期间断开，
  // close 事件早触发完了，之后一直监听不到——任务照跑，白白烧 token。
  const controller = new AbortController();
  let clientGone = false;
  req.on('close', () => {
    clientGone = true;
    controller.abort();
  });

  // 同一会话串行执行
  try {
    return await withChatLock(chat.id, async () => {
    if (clientGone) return;
    // 重新读取，拿到最新历史（排队期间可能已被前一个请求更新）
    const fresh = (await readJson(chatFile(chat.id), null)) || chat;

    const userMsg = { role: 'user', content: text, images, ts: new Date().toISOString() };

    // 钩子：用户消息（可改写或阻断）
    const userHook = await HOOKS.emitPoint('user.message', { text, images }, { chatId: fresh.id });
    if (userHook.blocked) {
      emit({ type: 'error', error: userHook.reason || '请求被阻止' });
      if (!res.writableEnded) res.end();
      return;
    }
    if (typeof userHook.modified === 'string' && userHook.modified !== text) {
      text = userHook.modified;
      userMsg.content = text;
    }

    fresh.messages.push(userMsg);
    if (fresh.title === '新对话' && text.trim()) {
      fresh.title = text.trim().slice(0, 40).replace(/\s+/g, ' ');
    }
    fresh.configId = cfg.id;
    fresh.updatedAt = new Date().toISOString();
    await writeJson(chatFile(fresh.id), fresh, { pretty: false });
    emit({ type: 'title', title: fresh.title });

    const TIMEOUT_MS = Number(cfg.timeoutMs) || 180000;

    emit({ type: 'queue', state: 'waiting', limit: cfg.concurrency });
    let releaseSlot;
    try {
      releaseSlot = await acquire(cfg.id, cfg.concurrency);
    } catch {
      return;
    }
    emit({ type: 'queue', state: 'running' });

    // 超时从真正开始执行才计时，且每轮工具调用都会重置（长任务不被误杀）
    let idleTimer = null;
    const armTimeout = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        controller.abort(new Error(`请求超时（${Math.round(TIMEOUT_MS / 1000)}s 无响应）`));
      }, TIMEOUT_MS);
    };
    armTimeout();

    const t0 = Date.now();
    let firstByteMs = null;
    let assistantText = '';
    let reasoning = '';
    let usage = null;
    let finished = false;
    let toolRound = 0;

    // ── 任务轨迹 ──
    const task = new TaskTrace(fresh.id, { model: cfg.model, configName: cfg.name, prompt: text.slice(0, 120) });
    const pushStep = (type, data) => {
      const step = task.add(type, data);
      emit({ type: 'trace', step });
      emit({ type: 'progress', percent: task.progress(), status: task.status, steps: task.steps.length });
      return step;
    };
    emit({ type: 'trace_start', taskId: task.id });
    pushStep('start', { model: cfg.model });

    // ── 上下文组装：记忆 + 知识库 + 裁切 ──
    const features = cfg.features || {};
    const injected = [];

    // 读取检索设置
    const settingslib = require('./lib/settings');
    const appSettings = await settingslib.load();
    const retr = appSettings.retrieval || {};
    // 嵌入源优先级：外挂 embedding profile > 旧版 settings.retrieval.embedding
    let embedFn = await emblib.activeEmbedFn();
    if (!embedFn && retr.embedding?.enabled && retr.embedding?.model) {
      const { makeEmbedder } = require('./lib/vector');
      embedFn = makeEmbedder({ ...retr.embedding, enabled: true });
    }

    // 0) Agent 预设：人设 / 工具白名单 / 绑定知识库 / 参数（body.agentId 指定 > 当前激活）
    let agentPreset = null;
    try {
      await agentslib.load();
      agentPreset = (body.agentId && agentslib.get(body.agentId)) || agentslib.active();
    } catch { /* 预设加载失败不影响对话 */ }

    // 1) 长期记忆
    if (features.memory !== false) {
      try {
        const rec = await memlib.recallMemories(text, 6);
        if (rec.length) {
          const memText = rec.map((r) => `- ${r.text}`).join('\n');
          const isolated = guardIsolate(memText, 'memory', { sessionId: fresh.id, phase: 'memory' });
          injected.push('以下是关于用户的长期记忆（供参考，不要原样复述）：\n' + isolated);
          emit({ type: 'context', kind: 'memory', count: rec.length, items: rec.map((r) => r.text) });
          pushStep('context', { kind: 'memory', count: rec.length });
        }
      } catch {
        /* 记忆检索失败不影响对话 */
      }
    }

    // 2) 知识库检索（混合）
    if (features.kb !== false) {
      try {
        const hits = await memlib.searchKB(text, Number(features.kbTopK) || retr.topK || 4, {
          mode: retr.mode || 'hybrid',
          vecWeight: retr.vecWeight,
          embedFn,
          docIds: Array.isArray(agentPreset?.kbDocs) && agentPreset.kbDocs.length ? agentPreset.kbDocs : undefined,
          ownerId: isolateOn(req) ? uidOf(req) : null,
        });
        if (hits.length) {
          const kbText = hits.map((h, i) => `[${i + 1}] (${h.docName}) ${h.text}`).join('\n\n');
          const isolated = guardIsolate(kbText, 'kb', { sessionId: fresh.id, phase: 'kb' });
          injected.push('以下是从用户知识库检索到的相关片段，回答时优先依据这些内容：\n' + isolated);
          emit({
            type: 'context',
            kind: 'kb',
            count: hits.length,
            items: hits.map((h) => `${h.docName} #${h.chunkIndex}`),
            hits: hits.map((h) => ({ name: h.docName, score: h.score, vec: h.vecScore, kw: h.kwScore })),
          });
          pushStep('context', { kind: 'kb', count: hits.length });
        }
      } catch {
        /* 知识库检索失败不影响对话 */
      }
    }

    // 2.5) 工具探测（需在 system prompt 组装前，才能把能力说明写进去）
    // 优先用 registry（含插件工具），回退到内置工具
    let toolSchemas = [];
    let toolPerms = null;
    if (features.tools !== false) {
      try {
        toolPerms = await toolslib.loadPerms();
        toolSchemas = TOOL_REG.schemas(toolPerms);
        // registry 里没有时用内置的
        if (!toolSchemas.length) toolSchemas = await toolslib.toolSchemas();
      } catch {
        toolSchemas = [];
      }
    }

    // 3) 组装最终 system prompt
    // 预设工具白名单：过滤 schema（在挂到 effectiveCfg 前生效）
    try {
      if (Array.isArray(agentPreset?.tools)) {
        toolSchemas = toolSchemas.filter((s) => agentPreset.tools.includes(s.function?.name));
      }
    } catch { /* ignore */ }
    const sysParts = [];
    if (agentPreset?.systemPrompt) sysParts.push(agentPreset.systemPrompt.trim());
    if (cfg.systemPrompt && cfg.systemPrompt.trim()) sysParts.push(cfg.systemPrompt.trim());

    // 工具能力声明：防止模型否认自己无法访问本地文件
    if (toolSchemas.length) {
      const names = toolSchemas.map((s) => s.function.name).join(', ');
      sysParts.push(
        [
          '## 工具能力（重要）',
          `你**已经接入了**本地工具，可以真实操作用户的电脑，不需要任何额外授权。当前可用：${names}。`,
          '',
          '规则：',
          '1. 当用户要求读取/写入/搜索文件、执行命令、获取系统信息时，**必须直接调用对应工具**，不要回答"我无法访问本地文件系统"或"我没有权限"——那是错误的。',
          '2. 文件操作被限制在用户设定的工作目录内，使用相对路径。',
          '3. 调用前无需确认；如果需要多步操作，逐步调用直到完成。',
          '4. 工具返回结果后，基于真实结果回答用户，不要编造内容。',
          '5. 只有工具调用真的返回错误时，才向用户说明失败原因。',
        ].join('\n')
      );
    }

    if (injected.length) sysParts.push(injected.join('\n\n---\n\n'));
    let effectiveCfg = { ...cfg };
    effectiveCfg.systemPrompt = sysParts.length
      ? sysParts.join('\n\n')
      : '你是一个有帮助的助手。';
    // 预设参数：temperature / 模型
    if (agentPreset?.temperature != null) effectiveCfg.temperature = agentPreset.temperature;
    if (agentPreset?.model) {
      const pc = st.configs.find((c) => c.id === agentPreset.model);
      if (pc && pc.usable !== false && pc.apiKey) effectiveCfg = { ...effectiveCfg, baseUrl: pc.baseUrl, apiKey: pc.apiKey, model: pc.model, protocol: pc.protocol };
    }
    if (agentPreset) emit({ type: 'agent', id: agentPreset.id, name: agentPreset.name, avatar: agentPreset.avatar, role: agentPreset.role });

    // 4) 上下文裁切
    const budget = Number(cfg.contextBudget) || 24000;
    const fitted = ctxlib.fitContext(fresh.messages, budget, { keepRecent: Number(features.keepRecent) || 8 });
    if (fitted.truncated) {
      emit({
        type: 'context',
        kind: 'truncated',
        dropped: fitted.dropped,
        used: fitted.used,
        budget,
        note: `已省略前 ${fitted.dropped} 条历史以适配上下文（预算 ${budget} tokens）`,
      });
    }
    const sendHistory = fitted.messages;

    // 5) 工具 schema 挂到请求上
    if (toolSchemas.length) {
      effectiveCfg.tools = toolSchemas;
      effectiveCfg.toolChoice = 'auto';
      emit({
        type: 'context',
        kind: 'tools',
        count: toolSchemas.length,
        items: toolSchemas.map((s) => s.function.name),
      });
    }

    const pendingToolCalls = [];
    const toolAccMap = new Map(); // 流式工具调用分片累积（按 index）
    const collectedResults = []; // 最近一轮工具结果，供兜底总结使用
    const MAX_TOOL_ROUNDS = 5;

    const handlers = {
      onDelta: (d) => {
        if (firstByteMs == null) {
          firstByteMs = Date.now() - t0;
          pushStep('think', { kind: 'first_token', ms: firstByteMs });
        }
        assistantText += d;
        emitStream('delta', d);
      },
      onReasoning: (d) => {
        if (firstByteMs == null) {
          firstByteMs = Date.now() - t0;
          pushStep('think', { kind: 'first_token', ms: firstByteMs });
        }
        reasoning += d;
        emitStream('reasoning', d);
      },
      onUsage: (u) => {
        usage = u;
        emit({ type: 'usage', usage: u });
        // 配额：每次拿到 usage 就累计；超限则中止本次生成
        const toks = (u?.prompt_tokens || 0) + (u?.completion_tokens || 0);
        consumeQuota(req, { tokens: toks, calls: 1 }).then((r) => {
          if (!r.ok) {
            emit({ type: 'quota_exceeded', error: r.error });
            emit({ type: 'error', error: r.error });
            controller.abort();
          }
        }).catch(() => {});
      },
      onToolCalls: (tc) => {
        // 流式 tool_calls 是分片下发的：首片带 id/name，后续片只有 index+arguments
        // 必须按 index 累积合并，否则会产生没有 id 的残缺调用（上游报 400
        // "tool messages must include a non-empty string tool_call_id"）
        for (const piece of tc) {
          const idx = piece.index ?? 0;
          let cur = toolAccMap.get(idx);
          if (!cur) {
            cur = { id: '', type: 'function', function: { name: '', arguments: '' } };
            toolAccMap.set(idx, cur);
          }
          if (piece.id) cur.id = piece.id;
          if (piece.type) cur.type = piece.type;
          const fn = piece.function || {};
          if (fn.name) cur.function.name += fn.name;
          if (fn.arguments) cur.function.arguments += fn.arguments;
        }
      },
      onFinish: () => {
        // 流结束：把累积的调用按 index 排序，补齐缺失 id，交给工具循环
        if (!toolAccMap.size) return;
        const merged = [...toolAccMap.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, v], i) => ({
            id: v.id || `call_${Date.now().toString(36)}${i}`,
            type: 'function',
            function: { name: v.function.name, arguments: v.function.arguments || '{}' },
          }))
          .filter((c) => c.function.name);
        if (merged.length) pendingToolCalls.push(...merged);
        toolAccMap.clear();
      },
    };

    try {
      // ── 自动降级：429/402/5xx 时换可用配置重试 ──
      let activeCfg = cfg;
      let activeEffective = effectiveCfg;
      const tried = new Set([`${cfg.baseUrl}|${cfg.model}`]);
      const switchLog = [];
      const MAX_SWITCH = 3;

      for (let attempt = 0; ; attempt++) {
        // 配额预检：今日 token / 调用已超限则直接拒绝，不再发请求
        {
          const pre = await quotaStatus(req);
          if (!pre.unlimited) {
            const q = pre.quota;
            if ((q.dailyTokens != null && pre.today.tokens >= Number(q.dailyTokens)) ||
                (q.dailyModelCalls != null && pre.today.calls >= Number(q.dailyModelCalls))) {
              const msg = '已达到今日使用配额，请明天再试或联系管理员调整';
              emit({ type: 'quota_exceeded', error: msg, usage: pre.today });
              emit({ type: 'error', error: msg });
              throw Object.assign(new Error(msg), { code: 'EQUOTA' });
            }
          }
        }
        try {
          const _t0 = Date.now();
          await PROTOCOLS[activeCfg.protocol](activeEffective, sendHistory, controller.signal, handlers);
          freepoollib.recordSuccess(activeCfg, Date.now() - _t0, 0).catch(() => {});
          if (attempt > 0) {
            emit({
              type: 'auto_switched',
              to: activeCfg.name,
              from: cfg.name,
              attempts: attempt,
              chain: switchLog,
            });
          }
          break; // 成功
        } catch (err) {
          if (clientGone) throw err;
          // 配额超限是用户级限制，不换模型重试
          if (err?.code === 'EQUOTA') throw err;

          // 记入免费池：429/402 会让该通道冷却，后续调度自动避开
          freepoollib.recordFailure(activeCfg, err).catch(() => {});

          const info = retrylib.classify(err);
          const canSwitch = info.switchable && attempt < MAX_SWITCH;

          if (!canSwitch) {
            // 不能切换，抛出带友好信息的错误
            const triedNames = [cfg.name, ...switchLog.map((s) => s.to)].join(' → ');
            const e = new Error(
              info.kind === 'rate_limit'
                ? `所有可用模型都在限流（429）。\n已尝试：${triedNames}\n请稍后重试，或手动切换到其他模型。`
                : info.kind === 'no_credit'
                  ? `所有可用模型都余额不足（402）。\n已尝试：${triedNames}\n请更换 API Key 或充值。\n\n原始错误：${String(err.message).slice(0, 200)}`
                  : info.kind === 'auth'
                    ? `API Key 无效或无权限（401/403）。\n请检查「${activeCfg.name}」的 Key。`
                    : err.message
            );
            throw e;
          }

          // 挑一个还没试过的替代配置：优先用额度感知调度，
          // 免费额度有限时能自动避开已冷却/已用尽的通道
          const allCfg = (await loadConfigs()).configs;
          const _exclude = new Set(tried);
          _exclude.add(`${activeCfg.baseUrl}|${activeCfg.model}`);
          let alt = await freepoollib.pick(allCfg, { exclude: _exclude }).catch(() => null);
          if (!alt) alt = retrylib.pickAlternative(allCfg, activeCfg, tried);

          if (!alt) {
            const triedNames = [cfg.name, ...switchLog.map((s) => s.to)].join(' → ');
            throw new Error(
              `${info.userMessage}\n已尝试：${triedNames}\n没有其他可用模型可以自动切换。\n\n原始错误：${String(err.message).slice(0, 250)}`
            );
          }

          tried.add(`${alt.baseUrl}|${alt.model}`);
          switchLog.push({ from: activeCfg.name, to: alt.name, reason: info.kind });
          emit({
            type: 'auto_switch',
            reason: info.kind,
            from: activeCfg.name,
            to: alt.name,
            message: info.userMessage,
            step: attempt + 1,
            maxStep: MAX_SWITCH,
          });

          // 等待（限流需要退避）
          if (info.waitMs) {
            emit({ type: 'progress', percent: 8, status: 'running', steps: 1 });
            await retrylib.sleep(info.waitMs);
          }

          activeCfg = alt;
          activeEffective = { ...alt };
          // 重新组装 system prompt（保持原样）
          activeEffective.systemPrompt = effectiveCfg.systemPrompt;
          activeEffective.tools = effectiveCfg.tools;
          // 重置流式累积
          assistantText = '';
          reasoning = '';
          pendingToolCalls.length = 0;
          toolAccMap.clear();
        }
      }

      // 后续工具循环用实际成功的配置
      if (activeCfg.id !== cfg.id) {
        cfg = activeCfg;
        effectiveCfg = activeEffective;
      }

      // ── 工具调用循环（仅 openai-chat 支持）──
      while (
        pendingToolCalls.length &&
        toolRound < MAX_TOOL_ROUNDS &&
        !clientGone &&
        (cfg.protocol === 'openai-chat' || cfg.protocol === 'openai-responses')
      ) {
        toolRound++;
        armTimeout(); // 每轮重置超时，避免长任务被误杀
        const calls = pendingToolCalls.splice(0, pendingToolCalls.length);
        emit({ type: 'tool_round', round: toolRound, calls: calls.map((c) => ({ name: c.function?.name, args: c.function?.arguments })) });

        const results = [];
        collectedResults.length = 0; // 只保留最近一轮，避免上下文爆掉
        for (const call of calls) {
          let args = {};
          try {
            args = JSON.parse(call.function?.arguments || '{}');
          } catch {
            args = {};
          }

          // 工具开始
          pushStep('tool_call', { name: call.function?.name, args: String(call.function?.arguments || '').slice(0, 500) });

          // 钩子：工具执行前（可阻断）
          const hookRes = await HOOKS.emitPoint(
            'tool.before',
            { name: call.function?.name, args, id: call.id },
            { chatId: fresh.id }
          );
          if (hookRes.blocked) {
            const blockedRes = { ok: false, tool: call.function?.name, error: hookRes.reason };
            results.push({ call, r: blockedRes });
            collectedResults.push({ name: call.function?.name, ok: false, error: hookRes.reason });
            emit({ type: 'tool_blocked', name: call.function?.name, reason: hookRes.reason });
            continue;
          }

          // 审批策略
          const regTool = TOOL_REG.get(call.function?.name);
          const verdict = APPROVAL.evaluate(call.function?.name, {
            danger: regTool?.danger || toolslib.TOOLS[call.function?.name] ? 'write' : 'safe',
            path: args.path,
            command: args.command,
          });

          // ── Guard：工具白名单 / 路径越界 / 危险命令 / SSRF / 参数注入 ──
          const gVerdict = await guardGate(call.function?.name, args, { sessionId: fresh.id, chatId: fresh.id });
          if (!gVerdict.ok) {
            const denyRes = { ok: false, tool: call.function?.name, error: `安全护栏：${gVerdict.reason}` };
            results.push({ call, r: denyRes });
            collectedResults.push({ name: call.function?.name, ok: false, error: denyRes.error });
            emit({ type: 'tool_denied', name: call.function?.name, reason: denyRes.error, by: 'guard' });
            pushStep('tool_result', { name: call.function?.name, ok: false, preview: denyRes.error, by: 'guard' });
            continue;
          }

          if (verdict.action === 'deny') {
            const denyRes = { ok: false, tool: call.function?.name, error: `被策略拒绝：${verdict.reason}` };
            results.push({ call, r: denyRes });
            collectedResults.push({ name: call.function?.name, ok: false, error: denyRes.error });
            emit({ type: 'tool_denied', name: call.function?.name, reason: verdict.reason });
            continue;
          }
          if (verdict.action === 'ask') {
            emit({ type: 'approval_request', name: call.function?.name, args, reason: verdict.reason, id: call.id });
            const ans = await APPROVAL.request(call.function?.name, { args, reason: verdict.reason });
            if (!ans.approved) {
              const rejRes = { ok: false, tool: call.function?.name, error: `用户拒绝：${ans.reason || ''}` };
              results.push({ call, r: rejRes });
              collectedResults.push({ name: call.function?.name, ok: false, error: rejRes.error });
              emit({ type: 'tool_rejected', name: call.function?.name, reason: ans.reason || '' });
              continue;
            }
            emit({ type: 'approval_granted', name: call.function?.name });
          }

          const r = await toolslib
            .callTool(call.function?.name, args, (phase, detail) => {
              emit({ type: 'tool_progress', phase, name: call.function?.name, detail });
            })
            .catch((e) => ({ ok: false, tool: call.function?.name, error: e.message }));

          // 钩子：工具执行后
          await HOOKS.emitPoint('tool.after', { name: call.function?.name, args, id: call.id, result: r }, { chatId: fresh.id });

          results.push({ call, r });
          collectedResults.push({ name: call.function?.name, ok: r.ok, result: r.result, error: r.error });

          // 工具结果 + 产出文件
          const files = extractFiles(call.function?.name, r.result);
          pushStep('tool_result', {
            name: call.function?.name,
            ok: r.ok,
            ms: r.ms,
            preview: r.ok ? JSON.stringify(r.result).slice(0, 300) : r.error,
            files: files.length ? files : undefined,
          });
          for (const f of files) pushStep('file', { path: f.path, action: f.action });

          emit({
            type: 'tool_result',
            name: call.function?.name,
            ok: r.ok,
            ms: r.ms,
            preview: r.ok ? JSON.stringify(r.result).slice(0, 600) : r.error,
            files,
          });
        }

        // 把工具结果送回模型（直接传完整消息列表，不走 history 转换）
        // 注意：带 tool_calls 的 assistant 消息必须同时附带 tools 定义，
        // 否则部分上游（如 MOSS nex）会返回空响应，表现为「卡住不动」。
        const followUp = [
          { role: 'system', content: effectiveCfg.systemPrompt || 'You are a helpful assistant.' },
          ...buildOpenAIMessages('', sendHistory),
          {
            role: 'assistant',
            // 部分上游不接受 null，统一给空串
            content: assistantText || '',
            tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: c.function })),
          },
          ...results.map(({ call, r }) => ({
            role: 'tool',
            tool_call_id: call.id,
            // Guard：工具结果隔离包裹，防注入
            content: guardToolContent(
              r.ok ? JSON.stringify(r.result) : JSON.stringify({ error: r.error }),
              call.function?.name,
              8000,
              { sessionId: fresh.id }
            ),
          })),
        ];

        // 必须传 effectiveCfg（含 tools），不能用原始 cfg
        // 工具循环内的调用同样要降级：429/402 时换模型，否则整轮失败
        await callWithFallback(effectiveCfg, followUp, controller.signal, handlers, {
          emit,
          loadConfigs,
          tried,
          switchLog,
          maxSwitch: MAX_SWITCH,
        });
      }

      // 判断是否为「开场白式正文」：模型调完工具后只留一句"我先看看…"就没了。
      // 这类模型（如 glm-4.7-flash）会把工具返回当成"还要再想想"，第二轮不给正文。
      const isPreamble = (t) => {
        const s = String(t || '').trim();
        if (!s) return false;
        // 很短（<80 字）且以典型"准备动作"措辞开头，且本轮确实跑过工具
        if (toolRound > 0 && s.length < 80 &&
            /^(我来|我需要|我先|让我|好的[，,]?我|首先|我先看看|我先查|下面我|我将|我来帮)/.test(s)) {
          return true;
        }
        return false;
      };

      // 兜底：工具跑完了但模型没给有效正文（空 / 只有开场白），不能静默留白
      if ((!assistantText.trim() || isPreamble(assistantText)) && toolRound > 0) {
        const preamble = isPreamble(assistantText) ? assistantText : '';
        assistantText = ''; // 丢弃开场白，重新生成可见正文
        // 先尝试一次「不带工具」的总结调用，强制模型输出文字
        try {
          armTimeout(); // 兜底总结也重置超时
          const plainCfg = { ...effectiveCfg, tools: [], toolChoice: 'none' };
          // 把真实的工具结果喂进去，否则模型会编造内容
          const factSheet = collectedResults.length
            ? collectedResults
                .map((x) => {
                  const body = x.ok
                    ? JSON.stringify(x.result).slice(0, 1200)
                    : `错误：${x.error}`;
                  return `- ${x.name} → ${body}`;
                })
                .join('\n')
            : '（本轮没有工具输出）';
          const summaryMsgs = [
            {
              role: 'system',
              content:
                (effectiveCfg.systemPrompt || 'You are a helpful assistant.') +
                '\n\n你现在只能依据下面提供的工具执行结果回答，禁止编造任何未出现的信息。不要再调用工具。',
            },
            ...buildOpenAIMessages('', sendHistory),
            {
              role: 'user',
              content: `这是刚才工具的真实执行结果：\n${factSheet}\n\n请直接、完整地回答用户最初的问题（用户原话见上方）。不要再说"我先看看/我来帮你"之类开场白，直接给出结果。`,
            },
          ];
          await callWithRawMessages(plainCfg, summaryMsgs, controller.signal, {
            onDelta: (d) => {
              assistantText += d;
              emitStream('delta', d);
            },
            onReasoning: () => {},
            onUsage: () => {},
            onToolCalls: () => {},
          });
          // 总结调用仍为空或仍是开场白 → 交给静态兜底
          if (!assistantText.trim() || isPreamble(assistantText)) assistantText = '';
        } catch {
          /* 总结调用失败则走静态兜底 */
        }
        // 若最终还是空，保留原开场白至少让用户看到东西（总比完全空白强）
        if (!assistantText.trim() && preamble) assistantText = preamble;
      }

      // 仍然为空 → 静态兜底，保证用户能看到东西
      if (!assistantText.trim() && toolRound > 0) {
        const seen = new Set();
        const files = (task.files || []).filter((f) => {
          if (seen.has(f.path)) return false;
          seen.add(f.path);
          return true;
        });
        const fileNote = files.length
          ? `\n\n产出文件：\n${files.map((f) => `- ${f.path}`).join('\n')}`
          : '';
        const fallback = `工具已执行完成，但模型没有返回文字总结。${fileNote}\n\n可以换个说法再问一次，或直接查看上方工具卡片的执行结果。`;
        assistantText = fallback;
        emitStream('delta', fallback);
      }

      finished = true;
    } catch (err) {
      const msg =
        err?.name === 'AbortError' || controller.signal.aborted
          ? clientGone
            ? '已停止生成'
            : '请求超时或被中止'
          : err?.message || String(err);
      emit({ type: 'error', error: msg });
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      const totalMs = Date.now() - t0;
      try {
        releaseSlot && releaseSlot();
      } catch {
        /* ignore */
      }

      // 统计记录
      statslib
        .record({
          model: cfg.model,
          configId: cfg.id,
          ok: finished,
          usage,
          firstByteMs,
          totalMs,
        })
        .catch(() => {});

      emit({ type: 'metrics', firstByteMs, totalMs, toolRounds: toolRound });

      // 结束轨迹
      task.finish(finished ? 'done' : 'error', { firstByteMs, totalMs, toolRounds: toolRound });
      task.add('done', { tokensIn: usage?.prompt_tokens ?? usage?.input_tokens ?? 0, tokensOut: usage?.completion_tokens ?? usage?.output_tokens ?? 0 });
      saveTask(task).catch(() => {});
      emit({ type: 'progress', percent: 100, status: task.status, steps: task.steps.length });
      emit({ type: 'trace_end', summary: task.summary() });

      if (assistantText || reasoning) {
        // 从回复中抽取「建议按钮」与「询问卡片」，并把标记从正文里剥掉
        let parsed = { clean: assistantText, suggestions: [], ask: null };
        try {
          parsed = require('./lib/extract').parseReply(assistantText);
        } catch {
          /* 解析失败则原样保留 */
        }

        fresh.messages.push({
          role: 'assistant',
          content: parsed.clean || assistantText,
          reasoning: reasoning || undefined,
          model: cfg.model,
          usage: usage || undefined,
          firstByteMs: firstByteMs || undefined,
          totalMs,
          finished,
          taskId: task.id,
          files: task.files.length ? task.files : undefined,
          suggestions: parsed.suggestions.length ? parsed.suggestions : undefined,
          ask: parsed.ask || undefined,
          ts: new Date().toISOString(),
        });

        // 告知前端：正文可能需要替换（因为剥掉了标记）
        if (parsed.suggestions.length || parsed.ask) {
          emit({ type: 'reply_meta', suggestions: parsed.suggestions, ask: parsed.ask, clean: parsed.clean });
        }
      }
      fresh.updatedAt = new Date().toISOString();
      fresh.unread = true;
      await writeJson(chatFile(fresh.id), fresh, { pretty: false }).catch(() => {});

      emit({ type: 'done', finished, chatId: fresh.id });
      if (!res.writableEnded) res.end();
    }
    });
  } finally {
    clearInterval(heartbeat);
  }
}

// ───────────────────────── 启动 ─────────────────────────
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return await serveStatic(req, res, url.pathname);
  } catch (e) {
    // 顶层兜底：把内部错误细节写日志，只给客户端一个带 ref 的通用错误，
    // 避免 ENOENT 绝对路径、上游 key 报错原文之类泄漏出去。
    const ref = Math.random().toString(36).slice(2, 10);
    console.error('[req:error]', ref, e && e.stack || e);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: '服务内部错误', ref });
    else if (!res.writableEnded) res.end();
  }
});

// 长连接（SSE）别被 Node 默认超时误杀
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 300000;

// ───────────────────────── 退出与兜底 ─────────────────────────
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n  收到 ${signal}，正在退出…`);
  // 先把统计等缓冲写入磁盘，再关连接
  Promise.resolve()
    .then(() => require('./lib/stats').flush?.())
    .catch(() => {})
    .finally(() => {
      server.close(() => process.exit(0));
      // 还有 SSE 长连接时不无限等
      setTimeout(() => process.exit(0), 1500).unref();
    });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// 单个请求的异常不能拖垮整个服务；记录后继续跑
process.on('uncaughtException', (err) => {
  console.error('  [uncaughtException]', (err && err.stack) || err);
});
process.on('unhandledRejection', (err) => {
  console.error('  [unhandledRejection]', (err && err.stack) || err);
});

// 连接数上限（MAX_CONNECTIONS 在文件顶部定义）
server.maxConnections = MAX_CONNECTIONS;

(async () => {
  await fsp.mkdir(CHAT_DIR, { recursive: true });
  await loadConfigs();
  // 恢复上次的执行策略（能力开关 + 预算）
  try {
    const s = await settingslib.load();
    if (s.executorPolicy && Object.keys(s.executorPolicy).length) EXECUTOR.setPolicy(s.executorPolicy);
  } catch { /* 策略恢复失败用默认值 */ }

  // 端口占用：友好提示而不是崩溃
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error('');
      console.error(`  ✗ 端口 ${PORT} 已被占用`);
      console.error('');
      console.error('  可能原因：');
      console.error('    1. 已经有一个 MOS 魔思 在运行');
      console.error('    2. 其他程序占用了这个端口');
      console.error('');
      console.error('  解决办法：');
      console.error(`    · 换个端口：  set PORT=9000 && node server.js`);
      console.error(`    · 或先停止：  stop.bat`);
      console.error(`    · 或手动查：  netstat -ano | findstr :${PORT}`);
      console.error('');
      process.exit(2);
    }
    // 其他错误照常抛出
    console.error('  服务启动失败:', err.message);
    process.exit(1);
  });

  const openBrowser = () => {
    // 源码模式要显式 --open；双击打包后的 exe 默认自动开浏览器
    const shouldOpen =
      process.argv.includes('--open') || (IS_PACKED && !process.argv.includes('--no-open'));
    if (!shouldOpen) return;
    const { exec } = require('child_process');
    const cmd =
      process.platform === 'win32'
        ? `start "" "http://${HOST}:${PORT}"`
        : process.platform === 'darwin'
          ? `open "http://${HOST}:${PORT}"`
          : `xdg-open "http://${HOST}:${PORT}"`;
    setTimeout(() => exec(cmd, () => {}), 600);
  };

  server.listen(PORT, HOST, () => {
    console.log('');
    console.log('  MOS 魔思');
    console.log('  ──────────────────────────────────────────');
    console.log('');
    console.log(`   地址:  http://${HOST}:${PORT}`);
    console.log(`   数据:  ${DATA_DIR}`);
    console.log('');
    console.log('   Ctrl+C 退出');
    console.log('');
    openBrowser();
  });
})();
