'use strict';
/**
 * Markdown 渲染器（零依赖）
 * 支持：标题、粗体/斜体、行内代码、围栏代码块（带语言标签+复制）、
 *      有序/无序列表、引用、链接、表格、分割线、删除线
 * 安全：先转义 HTML，再应用规则，不执行任何脚本
 */
(function () {
  function esc(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ── 行内规则（作用在已转义文本上）──
  function inline(text) {
    let s = esc(text);

    // 行内代码先抽出，避免内部被其他规则破坏
    const codes = [];
    s = s.replace(/`([^`\n]+)`/g, (_, c) => {
      codes.push(c);
      return `\u0000CODE${codes.length - 1}\u0000`;
    });

    // 图片 ![alt](url)
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_, alt, url) => {
      if (!/^(https?:|data:image\/)/i.test(url)) return `![${alt}](${url})`;
      return `<img src="${url}" alt="${alt}" loading="lazy" style="max-width:100%;border-radius:6px;margin:4px 0" />`;
    });

    // 链接 [text](url)
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, url) => {
      const safe = /^(https?:|mailto:|#|\/)/i.test(url) ? url : '#';
      return `<a href="${safe}" target="_blank" rel="noopener noreferrer">${t}</a>`;
    });

    // 粗体 + 斜体
    s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');

    // 删除线
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');

    // 还原行内代码
    s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => {
      const raw = codes[+i];
      // 语言前缀 ```lang 已在块级处理，这里只处理行内
      return `<code class="inline-code">${raw}</code>`;
    });

    return s;
  }

  // ── 块级渲染 ──
  function render(md) {
    const src = String(md || '').replace(/\r\n/g, '\n');

    // 1) 按行扫描切出围栏代码块（支持嵌套：外层 ```markdown 包住内层 ```python）
    const blocks = [];
    const keptLines = [];
    const fenceRe = /^(\s*)(`{3,}|~{3,})(.*)$/;
    let open = null; // { marker, indent, lang, buf:[] }

    for (const rawLine of src.split('\n')) {
      const fm = fenceRe.exec(rawLine);

      if (!open) {
        if (fm) {
          open = { marker: fm[2][0], len: fm[2].length, lang: fm[3].trim(), buf: [] };
          continue;
        }
        keptLines.push(rawLine);
        continue;
      }

      // 已在围栏内：只有「同字符、长度>=开启长度、且后面无内容」才算闭合
      const isClose =
        fm &&
        fm[2][0] === open.marker &&
        fm[2].length >= open.len &&
        fm[3].trim() === '';

      if (isClose) {
        blocks.push({ lang: open.lang || '', code: open.buf.join('\n').replace(/\n$/, '') });
        keptLines.push(`\u0000BLOCK${blocks.length - 1}\u0000`);
        open = null;
      } else {
        open.buf.push(rawLine);
      }
    }

    // 未闭合的围栏：把已收集内容当普通文本还原（流式中途常见）
    if (open) {
      keptLines.push(open.marker.repeat(open.len) + open.lang);
      keptLines.push(...open.buf);
    }

    const withoutCode = keptLines.join('\n');
    const lines = withoutCode.split('\n');
    const out = [];
    let i = 0;

    const flushList = (items, ordered) => {
      if (!items.length) return '';
      const tag = ordered ? 'ol' : 'ul';
      return `<${tag}>` + items.map((x) => `<li>${inline(x)}</li>`).join('') + `</${tag}>`;
    };

    while (i < lines.length) {
      const line = lines[i];

      // 代码块占位
      const bm = /^\u0000BLOCK(\d+)\u0000$/.exec(line.trim());
      if (bm) {
        const b = blocks[+bm[1]];
        const langLabel = b.lang ? esc(b.lang) : 'text';
        out.push(
          `<div class="code-block" data-lang="${langLabel}">` +
            `<div class="code-head"><span class="code-lang">${langLabel}</span>` +
            `<button class="code-copy" type="button">复制</button></div>` +
            `<pre><code>${esc(b.code)}</code></pre>` +
            `</div>`
        );
        i++;
        continue;
      }

      // 空行
      if (!line.trim()) {
        i++;
        continue;
      }

      // 分割线
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        out.push('<hr class="md-hr" />');
        i++;
        continue;
      }

      // 标题
      const hm = /^(#{1,6})\s+(.*)$/.exec(line);
      if (hm) {
        const lv = hm[1].length;
        out.push(`<h${lv} class="md-h${lv}">${inline(hm[2])}</h${lv}>`);
        i++;
        continue;
      }

      // 引用
      if (/^\s*>\s?/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          buf.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        out.push(`<blockquote class="md-quote">${inline(buf.join('\n')).replace(/\n/g, '<br>')}</blockquote>`);
        continue;
      }

      // 表格
      if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
        const parseRow = (l) =>
          l
            .trim()
            .replace(/^\||\|$/g, '')
            .split('|')
            .map((c) => c.trim());
        const head = parseRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
          rows.push(parseRow(lines[i]));
          i++;
        }
        out.push(
          '<div class="md-table-wrap"><table class="md-table"><thead><tr>' +
            head.map((h) => `<th>${inline(h)}</th>`).join('') +
            '</tr></thead><tbody>' +
            rows.map((r) => '<tr>' + r.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>').join('') +
            '</tbody></table></div>'
        );
        continue;
      }

      // 无序列表
      if (/^\s*[-*+]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
          i++;
        }
        out.push(flushList(items, false));
        continue;
      }

      // 有序列表
      if (/^\s*\d+[.)]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ''));
          i++;
        }
        out.push(flushList(items, true));
        continue;
      }

      // 普通段落（连续行合并）
      const para = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^\s*([-*_])\1{2,}\s*$/.test(lines[i]) &&
        !/^(#{1,6})\s+/.test(lines[i]) &&
        !/^\u0000BLOCK\d+\u0000$/.test(lines[i].trim()) &&
        !/^\s*[-*+]\s+/.test(lines[i]) &&
        !/^\s*\d+[.)]\s+/.test(lines[i]) &&
        !/^\s*>\s?/.test(lines[i]) &&
        !/^\s*\|.*\|\s*$/.test(lines[i])
      ) {
        para.push(lines[i]);
        i++;
      }
      if (para.length) {
        out.push(`<p class="md-p">${inline(para.join('\n')).replace(/\n/g, '<br>')}</p>`);
      }
    }

    return out.join('\n');
  }

  // ── 复制按钮事件委托 ──
  document.addEventListener('click', (e) => {
    const btn = e.target.closest && e.target.closest('.code-copy');
    if (!btn) return;
    const block = btn.closest('.code-block');
    if (!block) return;
    const code = block.querySelector('code');
    if (!code) return;
    const text = code.textContent;
    const done = () => {
      btn.textContent = '已复制';
      setTimeout(() => (btn.textContent = '复制'), 1400);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallback());
    } else fallback();
    function fallback() {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        done();
      } catch {
        btn.textContent = '复制失败';
      }
      document.body.removeChild(ta);
    }
  });

  window.MD = { render, inline, esc };
})();
