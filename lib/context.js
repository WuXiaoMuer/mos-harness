'use strict';
/**
 * 上下文管理
 *  - token 估算（中文/英文混合，无需 tiktoken 依赖）
 *  - 超限时的截断策略：保留 system + 最近 N 轮 + 摘要
 *  - 逐条统计每个会话的体积
 */

// 粗略但够用的估算：
// 中文 1 字≈1.5 token，英文 1 词≈1.3 token，符号≈0.5
function estTokens(text) {
  if (!text) return 0;
  const s = String(text);
  let cjk = 0;
  let ascii = 0;
  let other = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c >= 0x4e00 && c <= 0x9fff) cjk++;
    else if (c < 128) ascii++;
    else other++;
  }
  return Math.ceil(cjk * 1.5 + ascii / 4 + other);
}

function estMessage(m) {
  let t = estTokens(m.content);
  if (m.reasoning) t += estTokens(m.reasoning);
  if (Array.isArray(m.images)) t += m.images.length * 800; // 图片按约 800 token 估
  return t + 4; // role 等开销
}

function estHistory(messages) {
  return (messages || []).reduce((a, m) => a + estMessage(m), 0);
}

/**
 * 按预算裁切历史
 * @param messages 原始历史
 * @param budget   剩余 token 预算
 * @param opts     { keepRecent: 保留最近几条, keepImages: 是否保留图片 }
 */
function fitContext(messages, budget, opts = {}) {
  const { keepRecent = 6, keepImages = false } = opts;
  const list = messages || [];
  if (estHistory(list) <= budget) {
    return { messages: list, truncated: 0, dropped: 0 };
  }

  // 从后往前累加，直到超预算
  const kept = [];
  let used = 0;
  let dropped = 0;

  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    let cost = estMessage(m);

    // 非最近的消息剥掉图片和思维链，只留正文
    let slim = m;
    if (i < list.length - keepRecent) {
      slim = { ...m };
      if (!keepImages) delete slim.images;
      delete slim.reasoning;
      cost = estMessage(slim);
    }

    if (used + cost > budget && kept.length >= 2) {
      dropped = i + 1;
      break;
    }
    kept.unshift(slim);
    used += cost;
  }

  return {
    messages: kept,
    truncated: dropped,
    dropped,
    used,
    summaryHint: dropped > 0 ? `（已省略前 ${dropped} 条历史以适配上下文）` : '',
  };
}

/** 生成简短摘要（用于替换被丢弃的历史） */
function summarizeDropped(messages, maxLen = 300) {
  const parts = [];
  for (const m of messages) {
    if (m.role === 'user' && m.content) parts.push(`用户：${String(m.content).slice(0, 60)}`);
    else if (m.role === 'assistant' && m.content) parts.push(`助手：${String(m.content).slice(0, 60)}`);
    if (parts.length >= 6) break;
  }
  return parts.join('；').slice(0, maxLen);
}

module.exports = { estTokens, estMessage, estHistory, fitContext, summarizeDropped };
