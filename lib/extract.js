'use strict';
/**
 * 从 AI 回复里提取「建议」和「询问」结构
 *
 * 支持的轻量标记（模型可以自然地写出来）：
 *
 * 建议按钮：
 *   [建议] 继续优化 | 添加测试 | 生成文档
 *   <!-- suggest: 继续优化 | 添加测试 -->
 *
 * 询问卡片：
 *   [询问] 你希望用哪种数据库？
 *   - [选项] MySQL | PostgreSQL | SQLite
 *   - [自定义] 或输入其他数据库名
 *
 * 也支持吞掉这些标记后不影响正常 Markdown 渲染。
 */

/**
 * @param {string} text 原始回复
 * @returns {{ clean: string, suggestions: Array, ask: object|null }}
 */
function parseReply(text) {
  let clean = String(text || '');
  const suggestions = [];
  let ask = null;

  // ── 建议：[建议] a | b | c ──
  const sugRe = /^[ \t]*\[建议\][ \t]*(.+)$/gim;
  let m;
  while ((m = sugRe.exec(clean)) !== null) {
    const items = m[1]
      .split(/[|｜]/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const it of items) {
      if (!suggestions.some((x) => x.label === it)) suggestions.push({ label: it, prompt: it });
    }
  }
  if (suggestions.length) clean = clean.replace(sugRe, '');

  // ── HTML 注释形式 <!-- suggest: a | b --> ──
  const htmlSugRe = /<!--\s*suggest\s*:\s*([^-]+?)\s*-->/gi;
  let hm;
  while ((hm = htmlSugRe.exec(clean)) !== null) {
    const items = hm[1].split(/[|｜]/).map((s) => s.trim()).filter(Boolean);
    for (const it of items) {
      if (!suggestions.some((x) => x.label === it)) suggestions.push({ label: it, prompt: it });
    }
  }
  clean = clean.replace(htmlSugRe, '');

  // ── 询问卡片 ──
  const askRe = /^[ \t]*\[询问\][ \t]*(.+)$/im;
  const am = askRe.exec(clean);
  if (am) {
    const question = am[1].trim();
    const after = clean.slice(am.index + am[0].length);
    const options = [];
    let allowCustom = false;
    let customPlaceholder = '';

    // 解析后续的选项行（直到空行或非选项行为止）
    const lines = after.split('\n');
    let consumed = 0;
    for (const line of lines) {
      const l = line.trim();
      if (!l) {
        consumed += line.length + 1;
        if (options.length) break;
        continue;
      }
      const optM = /^[-*+]\s*\[选项\]\s*(.+)$/.exec(l);
      if (optM) {
        const raw = optM[1].trim();
        const parts = raw.split(/[|｜]/).map((s) => s.trim());
        if (parts.length > 1) options.push({ label: parts[0], value: parts[1] });
        else options.push({ label: parts[0], value: parts[0] });
        consumed += line.length + 1;
        continue;
      }
      const cusM = /^[-*+]\s*\[自定义\]\s*(.*)$/.exec(l);
      if (cusM) {
        allowCustom = true;
        customPlaceholder = cusM[1].trim();
        consumed += line.length + 1;
        continue;
      }
      break;
    }

    ask = {
      question,
      options,
      allowCustom: allowCustom || options.length === 0,
      customPlaceholder,
    };

    // 把整段询问标记从正文里抹掉
    clean = clean.slice(0, am.index) + clean.slice(am.index + am[0].length + consumed);
    clean = clean.replace(/\n{3,}/g, '\n\n').trim();
  }

  return { clean: clean.trim(), suggestions, ask };
}

module.exports = { parseReply };
