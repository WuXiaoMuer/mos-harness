'use strict';
/**
 * OpenCode 协议适配器
 *
 * 为什么需要它：
 *   opencode 的免费模型（opencode/* 系列）额度独立于 OpenRouter 等，
 *   而且它自己代理了多家上游。但这些免费模型**只能通过 opencode 客户端调用**，
 *   直连 https://opencode.ai/inference/openai/v1 会返回
 *   FreeUsageLimitError（"Free models work in OpenCode"）。
 *
 *   所以这里不走上游 HTTP，而是调用本机的 `opencode run --format json`，
 *   把它的 JSON 事件流翻译成 MOS 的统一格式。
 *
 * 事件映射（opencode → MOS）：
 *   {"type":"text",      part:{text}}              → onToken(text, 'content')
 *   {"type":"reasoning", part:{text}}              → onToken(text, 'reasoning')
 *   {"type":"tool_use",  part:{tool,input,state}}  → 收集为 toolCalls
 *   {"type":"step_finish", part:{tokens,cost}}     → usage
 *   {"type":"error",     ...}                      → throw
 *
 * 注意：
 *   opencode 自己会执行工具（读文件、跑命令），返回的是执行结果。
 *   这和 MOS 的"模型给出 tool_call、由 MOS 执行"模型不同。
 *   因此这里把 opencode 已完成的工具调用作为**已完成结果**回传，
 *   不要求 MOS 再执行一次。
 */

const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');

/** 找 opencode 可执行文件 */
function findBinary() {
  const fromEnv = process.env.OPENCODE_BIN;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  const candidates = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'));
    candidates.push(path.join(appData, 'npm', 'opencode.cmd'));
  } else {
    candidates.push('/usr/local/bin/opencode');
    candidates.push('/usr/bin/opencode');
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'opencode'));
    candidates.push(path.join(os.homedir(), '.bun', 'bin', 'opencode'));
  }
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  return 'opencode';   // 交给 PATH
}

/** 探测是否可用 */
function available() {
  const bin = findBinary();
  if (bin === 'opencode') {
    // 走 PATH，用 which/where 粗判
    try {
      const { execFileSync } = require('child_process');
      execFileSync(process.platform === 'win32' ? 'where' : 'which', ['opencode'], { stdio: 'ignore', timeout: 5000 });
      return true;
    } catch { return false; }
  }
  return fs.existsSync(bin);
}

/**
 * 调一次 opencode，把事件流翻译成 MOS 格式。
 *
 * @param {object} cfg        { model: 'opencode/big-pickle', baseUrl, apiKey, cwd, timeoutMs }
 * @param {Array}  messages   MOS 消息数组（只取最后一条 user 作为 prompt）
 * @param {AbortSignal} signal
 * @param {object} handlers   { onToken(text, kind), onTool?, onUsage? }
 * @returns {{content, reasoning, toolCalls, usage, finishReason}}
 */
function callOpencode(cfg, messages, signal, handlers = {}) {
  const { onDelta, onReasoning } = handlers;
  const bin = cfg.bin || findBinary();

  // opencode run 只接受一条消息作为 prompt，把历史压成一段文本
  const prompt = buildPrompt(messages);
  const model = cfg.model || 'opencode/big-pickle';
  const cwd = cfg.cwd || process.env.MOS_CHAT_WORKSPACE || process.cwd();
  const timeoutMs = Number(cfg.timeoutMs) || 180000;

  const args = ['run', '--format', 'json', '-m', model];
  if (cfg.agent) args.push('--agent', cfg.agent);
  if (cfg.sessionId) args.push('--session', cfg.sessionId);
  args.push(prompt);

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      reject(new Error(`无法启动 opencode：${e.message}`));
      return;
    }

    let content = '';
    let reasoning = '';
    const toolCalls = [];
    let usage = null;
    let sessionId = '';
    let stderr = '';
    let buf = '';
    let settled = false;

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      fn(val);
    };

    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(reject, new Error(`opencode 超时（${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);
    if (timer.unref) timer.unref();

    const onAbort = () => {
      try { child.kill(); } catch { /* ignore */ }
      finish(reject, Object.assign(new Error('已取消'), { name: 'AbortError' }));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        handleEvent(ev);
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 20000) stderr = stderr.slice(-20000);
    });

    function handleEvent(ev) {
      if (!ev || typeof ev !== 'object') return;
      if (ev.sessionID) sessionId = ev.sessionID;

      if (ev.type === 'text' && ev.part && typeof ev.part.text === 'string') {
        content += ev.part.text;
        onDelta?.(ev.part.text);
        return;
      }
      if (ev.type === 'reasoning' && ev.part && typeof ev.part.text === 'string') {
        reasoning += ev.part.text;
        onReasoning?.(ev.part.text);
        return;
      }
      if (ev.type === 'tool_use' && ev.part) {
        const p = ev.part;
        const st = p.state || {};
        toolCalls.push({
          id: p.callID || p.id || 'oc_' + toolCalls.length,
          name: p.tool || 'unknown',
          arguments: JSON.stringify(st.input || {}),
          // opencode 已经执行完了，这里带结果
          result: st.status === 'completed' ? (st.output ?? st.result ?? '') : '',
          status: st.status || 'unknown',
          error: st.error || '',
        });
        return;
      }
      if (ev.type === 'step_finish' && ev.part) {
        if (ev.part.tokens) {
          const t = ev.part.tokens;
          usage = {
            prompt_tokens: t.input || 0,
            completion_tokens: t.output || 0,
            total_tokens: t.total || ((t.input || 0) + (t.output || 0)),
            cost: ev.part.cost || 0,
          };
        }
        return;
      }
      if (ev.type === 'error') {
        const msg = ev.error?.message || ev.message || ev.part?.error || 'opencode 返回错误';
        finish(reject, new Error(String(msg).slice(0, 500)));
        return;
      }
    }

    child.on('error', (e) => finish(reject, new Error(`opencode 进程错误：${e.message}`)));

    child.on('close', (code) => {
      // 处理最后一行残留
      const rest = buf.trim();
      if (rest) {
        try { handleEvent(JSON.parse(rest)); } catch { /* ignore */ }
      }
      if (settled) return;
      if (code !== 0 && !content && !toolCalls.length) {
        const hint = stderr.trim().slice(-500) || `退出码 ${code}`;
        finish(reject, new Error(`opencode 失败：${hint}`));
        return;
      }
      finish(resolve, {
        content,
        reasoning,
        toolCalls,
        usage,
        sessionId,
        finishReason: 'stop',
        provider: 'opencode',
      });
    });
  });
}

/** 把 MOS 的 messages 压成一段 prompt */
function buildPrompt(messages) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return '';
  // 最后一条 user 就是本轮输入
  const lastUser = [...list].reverse().find((m) => m.role === 'user');
  const prior = list.filter((m) => m !== lastUser);

  if (!prior.length) return textOf(lastUser);

  const lines = ['以下是对话历史，供你参考：', ''];
  for (const m of prior) {
    const role = m.role === 'assistant' ? '助手' : m.role === 'system' ? '系统' : '用户';
    const t = textOf(m);
    if (t) lines.push(`[${role}] ${t}`);
  }
  lines.push('', '当前问题：', textOf(lastUser));
  return lines.join('\n');
}

function textOf(m) {
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).filter(Boolean).join('\n');
  }
  return '';
}

/** 列出可用模型（解析 `opencode models` 输出） */
function listModels() {
  return new Promise((resolve) => {
    const bin = findBinary();
    const child = spawn(bin, ['models'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c.toString()));
    child.stderr.on('data', (c) => (err += c.toString()));
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve([]); }, 30000);
    child.on('close', () => {
      clearTimeout(timer);
      const lines = out.split('\n').map((s) => s.trim()).filter(Boolean);
      resolve(lines.filter((l) => /^[\w.-]+\/[\w.:-]+$/.test(l)));
    });
    child.on('error', () => { clearTimeout(timer); resolve([]); });
  });
}

module.exports = {
  callOpencode,
  available,
  findBinary,
  listModels,
  buildPrompt,
};
