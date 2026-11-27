'use strict';
/**
 * 上游错误分类与重试
 *
 * 429 → 限流，可等一会儿重试，或换模型
 * 402 → 余额不足，换模型（重试无用）
 * 5xx → 上游故障，退避重试
 * 401/403 → Key 无效，不重试
 * 400 → 请求格式问题，不重试
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 从错误信息里解析状态码 */
function parseStatus(err) {
  const s = String(err?.message || err || '');
  const m = /HTTP (\d{3})/.exec(s);
  if (m) return Number(m[1]);
  // 有些错误直接带 code
  if (/\b429\b|rate.?limit|too many requests|访问量过大|concurrency_limit/i.test(s)) return 429;
  if (/\b402\b|insufficient_credits|billing.?error|余额|quota/i.test(s)) return 402;
  if (/\b401\b|\b403\b|invalid.?api.?key|unauthorized|invalid_api_key/i.test(s)) return 401;
  if (/\b5\d\d\b|temporarily unavailable|service unavailable|bad gateway/i.test(s)) return 503;
  return 0;
}

/** 错误分类 */
function classify(err) {
  const status = parseStatus(err);
  const msg = String(err?.message || err || '');

  if (status === 429) {
    return {
      status,
      kind: 'rate_limit',
      retryable: true,
      switchable: true, // 可以换模型
      userMessage: '模型繁忙（429），正在尝试其他模型…',
      waitMs: 3000,
    };
  }
  if (status === 402) {
    return {
      status,
      kind: 'no_credit',
      retryable: false,
      switchable: true, // 只能换模型
      userMessage: '该模型余额不足（402），正在切换其他模型…',
      waitMs: 0,
    };
  }
  if (status === 401 || status === 403) {
    return {
      status,
      kind: 'auth',
      retryable: false,
      switchable: true,
      userMessage: 'Key 无效或无权限（401/403）',
      waitMs: 0,
    };
  }
  if (status >= 500) {
    return {
      status,
      kind: 'upstream',
      retryable: true,
      switchable: true,
      userMessage: '上游故障（5xx），稍后重试…',
      waitMs: 2000,
    };
  }
  if (status === 400) {
    return {
      status,
      kind: 'bad_request',
      retryable: false,
      switchable: false,
      userMessage: '请求格式有误（400）',
      waitMs: 0,
    };
  }
  if (/timeout|aborted|超时/i.test(msg)) {
    return {
      status: 0,
      kind: 'timeout',
      retryable: true,
      switchable: true,
      userMessage: '请求超时',
      waitMs: 1000,
    };
  }
  return {
    status,
    kind: 'unknown',
    retryable: false,
    switchable: false,
    userMessage: msg.slice(0, 200),
    waitMs: 0,
  };
}

/**
 * 带重试的执行
 * @param {function} fn 返回 Promise 的执行体
 * @param {object} opts { maxRetries, onRetry }
 */
async function withRetry(fn, opts = {}) {
  const { maxRetries = 2, onRetry = () => {} } = opts;
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const info = classify(e);
      if (attempt >= maxRetries || !info.retryable) throw e;
      const wait = info.waitMs * (attempt + 1);
      onRetry({ attempt: attempt + 1, maxRetries, info, waitMs: wait });
      await sleep(wait);
    }
  }
  throw lastErr;
}

/** 判断是否应该换模型 */
function shouldSwitch(err) {
  return classify(err).switchable === true;
}

/**
 * 按优先级挑选替代配置
 * @param {Array} configs 全部配置
 * @param {object} current 当前失败的配置
 * @param {Set} tried 已试过的 baseUrl|model 集合
 */
function pickAlternative(configs, current, tried = new Set()) {
  const candidates = configs.filter(
    (c) =>
      c.usable !== false &&
      c.protocol !== 'realtime' &&
      c.apiKey &&
      c.id !== current.id &&
      !tried.has(`${c.baseUrl}|${c.model}`)
  );

  // 优先级：同 baseUrl 的其他模型 > 不同 baseUrl 的模型
  const sameBase = candidates.filter((c) => c.baseUrl === current.baseUrl);
  const diffBase = candidates.filter((c) => c.baseUrl !== current.baseUrl);

  return sameBase[0] || diffBase[0] || null;
}

module.exports = { classify, withRetry, shouldSwitch, parseStatus, sleep, pickAlternative };
