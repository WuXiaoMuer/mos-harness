'use strict';
/**
 * 安全的深合并。
 *
 * 为什么需要它：
 *   JSON.parse('{"__proto__":{"x":1}}') 会产生一个**自有**属性 __proto__，
 *   Object.entries 能取到它。如果直接 `base[k] = v`，就等于改写了
 *   Object.prototype，全进程所有对象都被污染。
 *   这些 patch 都来自 HTTP body（policy / permissions / settings），
 *   属于用户可控输入，必须过滤。
 */

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 深合并 patch 到 base，返回 base。
 *
 * @param {object} base   被合并的目标（会被就地修改）
 * @param {object} patch  来自外部输入的补丁
 * @param {object} [opts] { maxDepth }
 */
function deepMerge(base, patch, opts = {}) {
  const maxDepth = opts.maxDepth || 12;
  return mergeInto(base, patch, 0, maxDepth);
}

function mergeInto(base, patch, depth, maxDepth) {
  if (depth > maxDepth) return base;
  if (!patch || typeof patch !== 'object') return base;
  if (!base || typeof base !== 'object') return base;

  for (const key of Object.keys(patch)) {
    if (FORBIDDEN.has(key)) continue;          // 原型污染防线
    if (key.startsWith('__')) continue;        // 其它双下划线内部键一律拒绝

    const v = patch[key];
    if (v === undefined) continue;

    // 只在两边都是普通对象时递归，避免覆盖数组/类实例
    const isPlainObj = (x) => x && typeof x === 'object' && !Array.isArray(x) &&
      (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);

    if (isPlainObj(v) && isPlainObj(base[key])) {
      mergeInto(base[key], v, depth + 1, maxDepth);
    } else {
      // 用 defineProperty 而不是赋值，避免 __proto__ setter 被触发
      Object.defineProperty(base, key, {
        value: v,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return base;
}

module.exports = { deepMerge, FORBIDDEN };
