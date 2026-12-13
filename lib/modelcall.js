'use strict';
/**
 * Harness 用的模型调用器
 * 把现有的 SSE 解析封装成「一次调用返回完整结果」的形式
 */
const { apiUrl } = require('./apiurl');

/**
 * @param {object} cfg      模型配置
 * @param {Array}  messages 完整消息数组
 * @param {object} opts     { tools, model, signal, onToken, noTools }
 */
async function callModel(cfg, messages, opts = {}) {
  const { tools = [], signal, onToken } = opts;
  const model = opts.model || cfg.model;
  const url = apiUrl(cfg.baseUrl, '/chat/completions');

  const body = {
    model,
    messages,
    stream: !!onToken,
    ...require('./stats').buildParams(cfg),
  };
  if (tools.length && !opts.noTools) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`上游 HTTP ${res.status}: ${text.slice(0, 400)}`);
  }

  // 有些上游即使请求 stream:true 也返回普通 JSON，按 Content-Type 判断更稳
  const ctype = (res.headers.get('content-type') || '').toLowerCase();
  const isStream = ctype.includes('text/event-stream');

  if (!isStream) {
    const j = await res.json();
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    const msg = j.choices?.[0]?.message || {};
    const content = msg.content || '';
    const reasoning = msg.reasoning_content || '';
    // 非流式也要把内容推给 onToken，前端才能看到
    if (onToken && content) onToken(content, 'content');
    if (onToken && reasoning) onToken(reasoning, 'reasoning');
    return {
      content,
      reasoning,
      toolCalls: (msg.tool_calls || []).map((c) => ({
        id: c.id,
        name: c.function?.name,
        arguments: c.function?.arguments || '{}',
      })),
      usage: j.usage,
      finishReason: j.choices?.[0]?.finish_reason,
    };
  }

  // 流式：逐块累积
  const decoder = new TextDecoder();
  let content = '';
  let reasoning = '';
  const toolAcc = new Map();
  let usage = null;
  let buf = '';

  // 处理一条 SSE 事件（可能含多行 data:）
  const handleEvent = (rawEvent) => {
    const raw = rawEvent.trim();
    if (!raw) return;
    // 按 SSE 规范，一条事件可以有多行 data:，用换行拼接
    const dataLines = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (!dataLines.length) return;
    const payload = dataLines.join('\n').trim();
    if (payload === '[DONE]') return;
    let j;
    try {
      j = JSON.parse(payload);
    } catch {
      return;
    }
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    if (j.usage) usage = j.usage;
    const ch = j.choices?.[0];
    const d = ch?.delta || {};
    if (d.reasoning_content) {
      reasoning += d.reasoning_content;
      onToken?.(d.reasoning_content, 'reasoning');
    }
    if (typeof d.content === 'string' && d.content) {
      content += d.content;
      onToken?.(d.content, 'content');
    }
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const k = tc.index ?? 0;
        const cur = toolAcc.get(k) || { id: '', name: '', args: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        toolAcc.set(k, cur);
      }
    }
  };

  // 分隔符：兼容 \n\n 与 \r\n\r\n（部分中转站/网关用 CRLF）
  const SEP = /\r?\n\r?\n/;

  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let m;
    while ((m = SEP.exec(buf))) {
      const raw = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      handleEvent(raw);
    }
  }
  // 冲刷尾部：最后一帧可能没有结尾换行
  if (buf.trim()) handleEvent(buf);

  const toolCalls = [...toolAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => ({ id: v.id || 'call_' + Math.random().toString(36).slice(2, 8), name: v.name, arguments: v.args || '{}' }));

  return { content, reasoning, toolCalls, usage };
}

module.exports = { callModel };
