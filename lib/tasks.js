'use strict';
/**
 * 任务轨迹：记录一次对话里的所有步骤（思考/工具调用/文件产出）
 * 用于界面上的进度条与可展开轨迹时间线。
 */
const fsp = require('fs/promises');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.MOSS_CHAT_DATA ? path.resolve(process.env.MOSS_CHAT_DATA) : path.join(ROOT, 'data');
const TASK_DIR = path.join(DATA_DIR, 'tasks');

const uid = (p) => p + Math.random().toString(36).slice(2, 10);

const STEPS = {
  START: 'start',
  QUEUE: 'queue',
  CONTEXT: 'context',
  THINK: 'think',
  TOOL_CALL: 'tool_call',
  TOOL_RESULT: 'tool_result',
  FILE: 'file',
  DELTA: 'delta',
  ERROR: 'error',
  DONE: 'done',
};

class TaskTrace {
  constructor(chatId, meta = {}) {
    this.id = uid('task_');
    this.chatId = chatId;
    this.meta = meta;
    this.startedAt = Date.now();
    this.finishedAt = null;
    this.steps = [];
    this.status = 'running'; // running | done | error | aborted
    this.files = []; // 产出文件
    this.errorCount = 0;
    this.toolCount = 0;
  }

  add(type, data = {}) {
    const step = {
      type,
      at: Date.now(),
      offsetMs: Date.now() - this.startedAt,
      ...data,
    };
    this.steps.push(step);

    if (type === STEPS.TOOL_CALL) this.toolCount++;
    if (type === STEPS.ERROR) this.errorCount++;
    if (type === STEPS.FILE && data.path) {
      this.files.push({ path: data.path, action: data.action || 'write', at: step.at });
    }
    return step;
  }

  /** 计算粗略进度：基于已识别的阶段 */
  progress() {
    if (this.status === 'done') return 100;
    if (this.status === 'error') return 100;
    const has = (t) => this.steps.some((s) => s.type === t);
    let p = 5;
    if (has(STEPS.CONTEXT)) p = 15;
    if (has(STEPS.THINK)) p = 30;
    const tools = this.steps.filter((s) => s.type === STEPS.TOOL_RESULT).length;
    p = Math.min(85, p + tools * 18);
    if (has(STEPS.DELTA)) p = Math.max(p, 55);
    return Math.min(95, p);
  }

  finish(status = 'done', extra = {}) {
    this.status = status;
    this.finishedAt = Date.now();
    Object.assign(this.meta, extra);
    this.percent = 100;
    return this;
  }

  summary() {
    return {
      id: this.id,
      chatId: this.chatId,
      status: this.status,
      progress: this.progress(),
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      durationMs: (this.finishedAt || Date.now()) - this.startedAt,
      steps: this.steps.length,
      toolCalls: this.toolCount,
      errors: this.errorCount,
      files: this.files,
    };
  }

  toJSON() {
    return {
      id: this.id,
      chatId: this.chatId,
      meta: this.meta,
      status: this.status,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      steps: this.steps,
      files: this.files,
      tools: this.toolCount,
      errors: this.errorCount,
    };
  }
}

// 每会话一条写入链：并发 saveTask 串行化，避免读-改-写互相覆盖。
// 父子代理同时结束时，两条轨迹原来会丢一条。
const saveLocks = new Map();

async function saveTask(task) {
  const chatId = String(task && task.chatId || '');
  if (!chatId) return;
  const prev = saveLocks.get(chatId) || Promise.resolve();
  const next = prev.then(async () => {
    try {
      await fsp.mkdir(TASK_DIR, { recursive: true });
      const file = path.join(TASK_DIR, `${chatId}.json`);
      // 每个会话保留最近 20 个任务
      let arr = [];
      try {
        arr = JSON.parse(await fsp.readFile(file, 'utf8'));
      } catch {
        arr = [];
      }
      if (!Array.isArray(arr)) arr = [];
      arr.push(task.toJSON());
      if (arr.length > 20) arr = arr.slice(-20);
      // 原子写：临时文件带唯一后缀再 rename，避免读到半截
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(arr, null, 2), 'utf8');
      await fsp.rename(tmp, file);
    } catch {
      /* 轨迹保存失败不影响主流程 */
    }
  });
  saveLocks.set(chatId, next.catch(() => {}));
  return next;
}

async function listTasks(chatId) {
  try {
    const file = path.join(TASK_DIR, `${chatId}.json`);
    const arr = JSON.parse(await fsp.readFile(file, 'utf8'));
    return arr.reverse(); // 最新在前
  } catch {
    return [];
  }
}

/** 识别工具结果里的产出文件 */
function extractFiles(toolName, result) {
  const out = [];
  if (!result || typeof result !== 'object') return out;
  const push = (p, action) => {
    if (typeof p === 'string' && p) out.push({ path: p, action });
  };

  if (toolName === 'fs_write' || toolName === 'fs_mkdir') {
    push(result.path, toolName === 'fs_write' ? (result.append ? 'append' : 'write') : 'mkdir');
  } else if (toolName === 'fs_list' && Array.isArray(result)) {
    for (const it of result) {
      if (it.type === 'file') push(it.name, 'exists');
    }
  } else if (toolName === 'shell_exec') {
    // 从 stdout 里找形似路径的产物
    const text = String(result.stdout || '');
    for (const m of text.matchAll(/(?:^|\s)([\w./\\-]+\.(?:txt|md|json|csv|py|js|log|png|jpg|pdf|docx|xlsx))(?:\s|$)/gm)) {
      push(m[1], 'output');
    }
  }
  return out;
}

module.exports = { TaskTrace, saveTask, listTasks, extractFiles, STEPS };
