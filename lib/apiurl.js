'use strict';
/**
 * URL 归一化
 * baseUrl 可以带或不带 /v1，都能得到正确结果。
 */
function apiUrl(baseUrl, endpoint) {
  let base = String(baseUrl || '').trim().replace(/\/+$/, '');
  // 去掉用户可能误填的完整端点
  base = base.replace(/\/chat\/completions$|\/responses$|\/messages$|\/models$|\/embeddings$/i, '');
  // 末尾已是 /v1（或其他版本）就不再追加
  if (!/\/v\d+[a-z0-9]*$/i.test(base)) base += '/v1';
  return base + endpoint;
}

module.exports = { apiUrl };
