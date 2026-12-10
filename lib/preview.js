'use strict';
/**
 * Preview —— 结构化输出预览
 *
 * 工具返回的东西五花八门：JSON、表格、代码、Markdown、图片、错误堆栈。
 * 直接丢给用户是一坨文本，很难看也没法操作。
 *
 * 这里做：
 *   1. 识别数据类型（json / table / code / markdown / image / text / error / file）
 *   2. 生成一个前端可以直接渲染的 preview 结构
 *   3. 附带统计信息（行数、字节数、是否截断）
 *
 * 设计原则：
 *   - 只描述，不渲染。前端拿到 schema 自己决定怎么画
 *   - 大对象只给摘要 + 前 N 条，避免把几十 MB 塞进事件流
 *   - 检测到敏感字段自动脱敏
 */

const path = require('path');

const MAX_PREVIEW_BYTES = 64 * 1024;    // 预览最多 64KB
const MAX_ROWS = 50;                     // 表格最多 50 行
const MAX_DEPTH = 4;                     // 嵌套最多 4 层

// 需要脱敏的字段名
const SECRET_KEYS = /^(pass(word)?|pwd|secret|token|api[_-]?key|authorization|cookie|session|private[_-]?key|access[_-]?key)$/i;

// 常见文件类型
const FILE_KINDS = {
  '.json': 'json',
  '.csv': 'csv',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.html': 'html',
  '.htm': 'html',
  '.js': 'code',
  '.ts': 'code',
  '.py': 'code',
  '.sh': 'code',
  '.go': 'code',
  '.rs': 'code',
  '.java': 'code',
  '.c': 'code',
  '.cpp': 'code',
  '.sql': 'code',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.xml': 'xml',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.gif': 'image',
  '.webp': 'image',
  '.svg': 'image',
  '.pdf': 'pdf',
  '.zip': 'archive',
  '.tar': 'archive',
  '.gz': 'archive',
};

// ───────────────────────── 工具函数 ─────────────────────────

function byteLen(s) {
  if (typeof s !== 'string') return 0;
  return Buffer.byteLength(s, 'utf8');
}

function humanSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1048576) return (v / 1024).toFixed(1) + ' KB';
  if (v < 1073741824) return (v / 1048576).toFixed(1) + ' MB';
  return (v / 1073741824).toFixed(1) + ' GB';
}

/** 脱敏：递归处理对象里的敏感字段 */
function redactDeep(v, depth = 0) {
  if (depth > MAX_DEPTH + 2) return '[deep]';
  if (v == null) return v;
  if (Array.isArray(v)) return v.slice(0, MAX_ROWS).map((x) => redactDeep(x, depth + 1));
  if (typeof v === 'object') {
    const out = {};
    let i = 0;
    for (const [k, val] of Object.entries(v)) {
      if (i++ > 100) { out.__truncated = true; break; }
      if (SECRET_KEYS.test(k)) {
        out[k] = typeof val === 'string' && val.length > 0 ? '***已脱敏***' : val;
      } else {
        out[k] = redactDeep(val, depth + 1);
      }
    }
    return out;
  }
  return v;
}

/** 从对象数组推断表格列 */
function inferColumns(rows) {
  const keys = new Map();
  for (const r of rows.slice(0, 20)) {
    if (!r || typeof r !== 'object') continue;
    for (const k of Object.keys(r)) keys.set(k, (keys.get(k) || 0) + 1);
  }
  return [...keys.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => {
      // 推断类型
      let type = 'string';
      for (const r of rows.slice(0, 20)) {
        const v = r?.[k];
        if (v == null) continue;
        if (typeof v === 'number') { type = 'number'; break; }
        if (typeof v === 'boolean') { type = 'boolean'; break; }
        if (Array.isArray(v)) { type = 'array'; break; }
        if (typeof v === 'object') { type = 'object'; break; }
      }
      return { key: k, type };
    });
}

// ───────────────────────── 类型识别 ─────────────────────────

/**
 * 识别数据类型并生成预览。
 * @param {*} value 工具返回值
 * @param {object} opts { toolName, maxBytes }
 * @returns {object} preview schema
 */
function build(value, opts = {}) {
  const maxBytes = opts.maxBytes || MAX_PREVIEW_BYTES;
  const base = {
    tool: opts.toolName || '',
    at: Date.now(),
  };

  // 错误
  if (value instanceof Error) {
    return {
      ...base,
      kind: 'error',
      name: value.name,
      message: value.message,
      stack: String(value.stack || '').split('\n').slice(0, 8).join('\n'),
      text: value.message,
    };
  }

  // 空
  if (value == null) {
    return { ...base, kind: 'empty', text: '(空)' };
  }

  // 字符串：可能是 JSON / 代码 / markdown / 普通文本
  if (typeof value === 'string') {
    return buildFromString(value, base, maxBytes);
  }

  // 数字 / 布尔
  if (typeof value === 'number' || typeof value === 'boolean') {
    return { ...base, kind: 'scalar', value, text: String(value) };
  }

  // 数组
  if (Array.isArray(value)) {
    const allObj = value.length > 0 && value.every((x) => x && typeof x === 'object' && !Array.isArray(x));
    if (allObj) {
      const rows = value.slice(0, MAX_ROWS);
      return {
        ...base,
        kind: 'table',
        count: value.length,
        columns: inferColumns(rows),
        rows: redactDeep(rows),
        truncated: value.length > MAX_ROWS,
        text: `${value.length} 行`,
      };
    }
    const shown = value.slice(0, MAX_ROWS);
    return {
      ...base,
      kind: 'list',
      count: value.length,
      items: redactDeep(shown),
      truncated: value.length > MAX_ROWS,
      text: `${value.length} 项`,
    };
  }

  // 对象
  if (typeof value === 'object') {
    // Buffer / TypedArray
    if (Buffer.isBuffer(value)) {
      return { ...base, kind: 'binary', bytes: value.length, size: humanSize(value.length), text: humanSize(value.length) };
    }
    // 文件描述对象
    if (value.path && (value.kind || value.type || value.mime)) {
      const ext = path.extname(String(value.path)).toLowerCase();
      return {
        ...base,
        kind: 'file',
        path: value.path,
        fileKind: value.kind || FILE_KINDS[ext] || 'file',
        size: value.size != null ? humanSize(value.size) : undefined,
        mime: value.mime,
        text: value.path,
      };
    }

    const keys = Object.keys(value);
    const safe = redactDeep(value);

    // 带 items 数组的对象 → 表格
    if (Array.isArray(value.items) && value.items.length && typeof value.items[0] === 'object') {
      const rows = value.items.slice(0, MAX_ROWS);
      return {
        ...base,
        kind: 'table',
        count: value.items.length,
        columns: inferColumns(rows),
        rows: redactDeep(rows),
        truncated: value.items.length > MAX_ROWS,
        meta: Object.fromEntries(Object.entries(safe).filter(([k]) => k !== 'items')),
        text: `${value.items.length} 行`,
      };
    }

    return {
      ...base,
      kind: 'object',
      keys,
      value: safe,
      text: `${keys.length} 个字段`,
    };
  }

  return { ...base, kind: 'text', text: String(value).slice(0, 2000) };
}

/** 从字符串推断 */
function buildFromString(s, base, maxBytes) {
  const bytes = byteLen(s);
  const truncated = bytes > maxBytes;
  const text = truncated ? s.slice(0, Math.floor(maxBytes / 2)) : s;

  // JSON
  const t = s.trim();
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try {
      const parsed = JSON.parse(t);
      const inner = build(parsed, { ...base });
      return { ...inner, kind: inner.kind === 'object' ? 'json' : inner.kind, parsedFrom: 'string', bytes, size: humanSize(bytes) };
    } catch { /* 不是合法 JSON，继续 */ }
  }

  // 代码特征
  const codeHints = [
    /^\s*(const|let|var|function|class|import|export|async|await)\s/m,
    /^\s*(def|class)\s+\w+\s*[:(]/m,
    /^\s*(package|func)\s+\w+/m,
    /^\s*#include\s*</m,
    /^\s*SELECT\s+.+\s+FROM\s/is,
    /=>|<\/?[a-z][\w-]*[^>]*>/i,
  ];
  const codeHits = codeHints.filter((re) => re.test(s)).length;

  // Markdown 特征
  const mdHints = [/^#{1,6}\s+\S/m, /^\s*[-*+]\s+\S/m, /```/, /\[[^\]]+\]\([^)]+\)/];
  const mdHits = mdHints.filter((re) => re.test(s)).length;

  // CSV / TSV
  const lines = s.split('\n').slice(0, 10).filter((l) => l.trim());
  let csvDelim = null;
  if (lines.length >= 2) {
    for (const d of [',', '\t', ';', '|']) {
      const counts = lines.map((l) => l.split(d).length);
      if (counts[0] >= 2 && counts.every((c) => c === counts[0])) { csvDelim = d; break; }
    }
  }

  // 错误堆栈
  if (/^\s*(Error|TypeError|ReferenceError|SyntaxError|RangeError)\b/.test(s) || /\n\s+at\s+\S+\s+\(/.test(s)) {
    return { ...base, kind: 'error', message: lines[0] || '', stack: s.split('\n').slice(0, 8).join('\n'), text: lines[0] || '', bytes, size: humanSize(bytes) };
  }

  if (csvDelim && lines.length >= 2) {
    const cols = lines[0].split(csvDelim).map((x) => x.trim());
    const rows = lines.slice(1).map((l) => {
      const cells = l.split(csvDelim);
      const o = {};
      cols.forEach((c, i) => { o[c] = cells[i] == null ? '' : cells[i].trim(); });
      return o;
    });
    return {
      ...base,
      kind: 'table',
      delimiter: csvDelim === '\t' ? 'tab' : csvDelim,
      columns: cols.map((c) => ({ key: c, type: 'string' })),
      rows,
      count: s.split('\n').length - 1,
      bytes, size: humanSize(bytes),
      text: `${s.split('\n').length - 1} 行`,
    };
  }

  if (codeHits >= 1 && codeHits > mdHits) {
    return { ...base, kind: 'code', language: guessLang(s), code: text, lines: s.split('\n').length, bytes, size: humanSize(bytes), truncated };
  }

  if (mdHits >= 1) {
    return { ...base, kind: 'markdown', text, lines: s.split('\n').length, bytes, size: humanSize(bytes), truncated };
  }

  // data:image / http 图片
  if (/^data:image\//.test(s) || /^https?:\/\/\S+\.(png|jpe?g|gif|webp|svg)(\?\S*)?$/i.test(t)) {
    return { ...base, kind: 'image', src: text, bytes, size: humanSize(bytes) };
  }

  return { ...base, kind: 'text', text, lines: s.split('\n').length, bytes, size: humanSize(bytes), truncated };
}

function guessLang(s) {
  if (/^\s*(const|let|var|function|=>|import\s|export\s)/m.test(s)) return 'javascript';
  if (/^\s*def\s+\w+|^\s*import\s+\w+$/m.test(s)) return 'python';
  if (/^\s*package\s+\w+|^\s*func\s+/m.test(s)) return 'go';
  if (/^\s*#include\s*</m.test(s)) return 'c';
  if (/^\s*SELECT\s+/i.test(s)) return 'sql';
  if (/^\s*<[a-z!]/i.test(s)) return 'html';
  if (/^\s*(\{|\})\s*$/m.test(s) && /"\w+"\s*:/.test(s)) return 'json';
  return 'text';
}

/** 把 preview 压成一行摘要（给事件流用） */
function summarize(p) {
  if (!p) return '';
  switch (p.kind) {
    case 'table': return `表格 ${p.count || (p.rows || []).length} 行 × ${(p.columns || []).length} 列`;
    case 'list': return `列表 ${p.count || 0} 项`;
    case 'object': return `对象 ${(p.keys || []).length} 字段`;
    case 'json': return `JSON ${p.size || ''}`.trim();
    case 'code': return `代码 ${p.lines || 0} 行${p.language ? ' · ' + p.language : ''}`;
    case 'markdown': return `Markdown ${p.lines || 0} 行`;
    case 'image': return `图片 ${p.size || ''}`.trim();
    case 'file': return `文件 ${p.path || ''}`;
    case 'binary': return `二进制 ${p.size || ''}`.trim();
    case 'error': return `错误：${(p.message || '').slice(0, 60)}`;
    case 'scalar': return String(p.value).slice(0, 60);
    case 'empty': return '(空)';
    default: return `${(p.text || '').length} 字符`;
  }
}

module.exports = {
  build,
  summarize,
  redactDeep,
  inferColumns,
  humanSize,
  byteLen,
  guessLang,
  MAX_PREVIEW_BYTES,
  MAX_ROWS,
};
