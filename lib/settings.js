'use strict';
/**
 * 全局设置：界面偏好、常用词、功能开关
 */
const fsp = require('fs/promises');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.MOSS_CHAT_DATA ? path.resolve(process.env.MOSS_CHAT_DATA) : path.join(ROOT, 'data');
const FILE = path.join(DATA_DIR, 'settings.json');

const DEFAULTS = {
  // 界面
  ui: {
    fontSize: 14,
    compact: false,
    showReasoning: true,
    reasoningDefaultOpen: false,
    showMeta: true, // 每条消息下方的 token/耗时
    showProgress: true, // 任务进度条
    showTrace: true, // 工具轨迹
    enterToSend: true,
    theme: 'dark',
  },
  // 身份（与服务端无关，前端 localStorage 为主，这里做备份）
  identity: {
    userName: '你',
    userAvatar: '🙂',
    aiName: 'MOSS',
    aiAvatar: '550w',
  },
  // 常用词快捷发送
  quickPhrases: [
    '继续',
    '详细解释一下',
    '给出代码示例',
    '总结上面的内容',
    '翻译成英文',
    '有什么风险？',
  ],
  // 检索
  retrieval: {
    mode: 'hybrid', // hybrid | keyword | vector
    topK: 4,
    vecWeight: 0.6,
    embedding: {
      enabled: false,
      baseUrl: '',
      apiKey: '',
      model: '',
    },
  },
  // 远程控制
  remote: {
    enabled: false,
    token: '',
    allowHosts: [],
    note: '开启后可通过 HTTP API 远程发起对话与执行工具调用，务必设置强 token',
  },
  // 关于
  about: {
    name: 'MOSS Chat',
    version: '1.1.0',
    author: '',
    repo: '',
  },
};

function deepMerge(base, patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      deepMerge(base[k], v);
    } else if (v !== undefined) {
      base[k] = v;
    }
  }
  return base;
}

let cache = null;

async function load() {
  if (cache) return cache;
  let disk = null;
  try {
    disk = JSON.parse(await fsp.readFile(FILE, 'utf8'));
  } catch {
    disk = null;
  }
  cache = deepMerge(structuredClone(DEFAULTS), disk || {});
  if (!disk) await save(cache);
  return cache;
}

async function save(s) {
  cache = s;
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(s, null, 2), 'utf8');
  await fsp.rename(tmp, FILE);
  return s;
}

async function update(patch) {
  const cur = await load();
  return save(deepMerge(cur, patch));
}

async function reset() {
  cache = structuredClone(DEFAULTS);
  await save(cache);
  return cache;
}

module.exports = { load, save, update, reset, DEFAULTS };
