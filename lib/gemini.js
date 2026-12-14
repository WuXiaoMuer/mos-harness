'use strict';
/**
 * Gemini 原生协议适配
 *
 * 特点：
 *  - 端点：/v1beta/models/{model}:generateContent 或 :streamGenerateContent?alt=sse
 *  - 鉴权：?key=xxx（或 x-goog-api-key 头）
 *  - 请求体：{ contents: [{role, parts:[{text}]}], systemInstruction, generationConfig }
 *  - 响应：{ candidates: [{ content:{ parts:[{text}] } }], usageMetadata }
 *  - 角色：user / model（不是 assistant）
 */
const { apiUrl } = require('./apiurl');

/** 把 OpenAI 风格消息转成 Gemini contents */
function toGeminiContents(history) {
  const contents = [];
  let systemParts = [];

  for (const m of history) {
    if (m.role === 'system') {
      systemParts.push(typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
      continue;
    }
    if (m.error) continue;

    // Gemini 不支持 tool 角色，把工具结果转成 user 文本
    if (m.role === 'tool') {
      const text = `工具返回结果：${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`;
      const last = contents[contents.length - 1];
      if (last && last.role === 'user' && last._toolMerge) {
        last.parts.push({ text });
      } else {
        contents.push({ role: 'user', parts: [{ text }], _toolMerge: true });
      }
      continue;
    }

    if (m.role === 'assistant') {
      const parts = [];
      const c = m.content == null ? '' : String(m.content);
      if (c.trim()) parts.push({ text: c });
      // functionCall 回放
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          let argsObj = {};
          try {
            argsObj = JSON.parse(tc.function?.arguments || '{}');
          } catch {
            argsObj = {};
          }
          parts.push({
            functionCall: { name: tc.function?.name || '', args: argsObj },
          });
        }
      }
      if (!parts.length) continue;
      contents.push({ role: 'model', parts });
      continue;
    }

    // user
    const parts = [];
    const c = m.content == null ? '' : String(m.content);
    if (c.trim()) parts.push({ text: c });
    if (Array.isArray(m.images)) {
      for (const img of m.images) {
        if (typeof img !== 'string' || !img) continue;
        const mm = /^data:([^;]+);base64,(.+)$/.exec(img);
        if (mm) {
          parts.push({ inlineData: { mimeType: mm[1], data: mm[2] } });
        } else if (/^https?:/i.test(img)) {
          // 远程图片 Gemini 不支持直接 URL，跳过
          continue;
        }
      }
    }
    if (!parts.length) continue;
    contents.push({ role: 'user', parts, _toolMerge: true });
  }

  // 清理内部标记
  for (const c of contents) delete c._toolMerge;

  // Gemini 要求 contents 以 user 开头
  while (contents.length && contents[0].role !== 'user') contents.shift();

  return { contents, systemInstruction: systemParts.length
    ? { parts: systemParts.map((t) => ({ text: t })) }
    : undefined };
}

/** 把 OpenAI 工具定义转成 Gemini functionDeclarations */
function toGeminiTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  const decls = [];
  for (const t of tools) {
    const fn = t.function || t;
    const params = fn.parameters || { type: 'object', properties: {} };
    decls.push({
      name: fn.name,
      description: fn.description || '',
      parameters: sanitizeSchema(params),
    });
  }
  return decls.length ? [{ functionDeclarations: decls }] : undefined;
}

/** Gemini 的 schema 不接受空 required 和部分字段 */
function sanitizeSchema(s) {
  if (!s || typeof s !== 'object') return { type: 'object', properties: {} };
  const out = { type: s.type || 'object' };
  if (s.properties && typeof s.properties === 'object') {
    out.properties = {};
    for (const [k, v] of Object.entries(s.properties)) {
      out.properties[k] = sanitizeSchema(v);
    }
  }
  if (Array.isArray(s.required) && s.required.length) out.required = s.required;
  if (s.items) out.items = sanitizeSchema(s.items);
  if (s.description) out.description = s.description;
  if (s.enum) out.enum = s.enum;
  return out;
}

/** 构造请求体 */
function buildBody(cfg, history, extra = {}) {
  const { contents, systemInstruction } = toGeminiContents(history);
  const body = { contents };
  if (systemInstruction) body.systemInstruction = systemInstruction;

  const genCfg = {};
  if (cfg.temperature != null) genCfg.temperature = cfg.temperature;
  if (cfg.topP != null) genCfg.topP = cfg.topP;
  if (cfg.topK != null) genCfg.topK = cfg.topK;
  if (cfg.maxTokens) genCfg.maxOutputTokens = cfg.maxTokens;
  if (cfg.presencePenalty != null) genCfg.presencePenalty = cfg.presencePenalty;
  if (cfg.frequencyPenalty != null) genCfg.frequencyPenalty = cfg.frequencyPenalty;
  if (Object.keys(genCfg).length) body.generationConfig = genCfg;

  const tools = toGeminiTools(extra.tools || cfg.tools);
  if (tools) body.tools = tools;

  return body;
}

/** Gemini usageMetadata → OpenAI usage */
function normalizeUsage(u) {
  if (!u) return null;
  return {
    prompt_tokens: u.promptTokenCount || 0,
    completion_tokens: u.candidatesTokenCount || 0,
    total_tokens: u.totalTokenCount || 0,
    prompt_tokens_details: { cached_tokens: u.cachedContentTokenCount || 0 },
    completion_tokens_details: { reasoning_tokens: u.thoughtsTokenCount || 0 },
  };
}

/** 从响应体提取文本和函数调用 */
function extractResponse(j) {
  const cand = j.candidates?.[0];
  const parts = cand?.content?.parts || [];
  let text = '';
  let reasoning = '';
  const toolCalls = [];

  for (const p of parts) {
    // Gemini 3 会返回带 thoughtSignature 的空 text 分片，必须跳过
    const isThought = p.thought === true;
    const t = typeof p.text === 'string' ? p.text : '';

    if (isThought) {
      if (t) reasoning += t;
      continue;
    }

    // 只有 thoughtSignature 没有实际文本的分片，直接忽略
    if (!t && p.thoughtSignature) continue;

    if (t) text += t;

    if (p.functionCall) {
      toolCalls.push({
        id: `call_${p.functionCall.name}_${Math.random().toString(36).slice(2, 8)}`,
        type: 'function',
        function: {
          name: p.functionCall.name,
          arguments: JSON.stringify(p.functionCall.args || {}),
        },
      });
    }
  }

  return {
    text,
    reasoning,
    toolCalls,
    finishReason: cand?.finishReason,
    usage: normalizeUsage(j.usageMetadata),
  };
}

function buildUrl(cfg, stream) {
  const base = String(cfg.baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  // 不再把 key 拼进 URL：URL 会进代理日志、访问日志、错误信息。
  // key 改走 x-goog-api-key 请求头（见 server.js 的 gem 调用处）。
  return `${base}/v1beta/models/${cfg.model}:${action}`;
}

module.exports = {
  toGeminiContents,
  toGeminiTools,
  buildBody,
  normalizeUsage,
  extractResponse,
  buildUrl,
  sanitizeSchema,
};
