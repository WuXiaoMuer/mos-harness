'use strict';
/**
 * 结构化输出渲染 + 任务汇报卡
 *
 * preview 数据结构由 lib/preview.js 生成，这里负责画出来：
 *   table   → 表格（可滚动、列类型对齐）
 *   code    → 代码块（行号、语言标签）
 *   list    → 列表
 *   object  → 键值对
 *   image   → 图片
 *   error   → 错误卡片
 *   file    → 文件行
 *   markdown→ 交给 markdown.js 渲染
 *
 * 汇报卡：任务结束后展示做了什么、产出了什么、有什么问题、下一步
 */
(function () {
  const el = (t, c, x) => {
    const e = document.createElement(t);
    if (c) e.className = c;
    if (x != null) e.textContent = x;
    return e;
  };

  // ═══════════════════ 预览渲染 ═══════════════════

  /**
   * 把 preview 渲染成 DOM。
   * @param {object} p preview schema
   * @param {object} [opts] { maxRows, compact }
   */
  function render(p, opts = {}) {
    if (!p || !p.kind) return el('span', 'out-empty', '(无输出)');
    const maxRows = opts.maxRows || 50;

    switch (p.kind) {
      case 'table': return renderTable(p, maxRows);
      case 'code': return renderCode(p);
      case 'list': return renderList(p, maxRows);
      case 'object': return renderObject(p);
      case 'json': return renderJson(p);
      case 'image': return renderImage(p);
      case 'error': return renderError(p);
      case 'file': return renderFile(p);
      case 'binary': return renderBinary(p);
      case 'scalar': return el('span', 'out-scalar', String(p.value));
      case 'empty': return el('span', 'out-empty', '(空)');
      case 'markdown':
        // markdown.js 导出的全局是 window.MD，不是 window.Markdown。
        // 原来判断错了名字，导致 markdown 类型恒走下面 renderCode 兜底，
        // 把 markdown 源码当代码块显示。
        if (window.MD && window.MD.render) {
          const d = el('div', 'out-md');
          d.innerHTML = window.MD.render(p.text || '');
          return d;
        }
        if (window.Markdown && window.Markdown.render) {
          const d = el('div', 'out-md');
          d.innerHTML = window.Markdown.render(p.text || '');
          return d;
        }
        return renderCode({ code: p.text, language: 'markdown' });
      default: return renderText(p);
    }
  }

  function renderTable(p, maxRows) {
    const wrap = el('div', 'out-table-wrap');
    const tbl = el('table', 'out-table');

    const thead = el('thead');
    const htr = el('tr');
    for (const c of p.columns || []) {
      const th = el('th', null, c.key);
      if (c.type && c.type !== 'string') th.dataset.type = c.type;
      htr.appendChild(th);
    }
    thead.appendChild(htr);
    tbl.appendChild(thead);

    const tbody = el('tbody');
    const rows = (p.rows || []).slice(0, maxRows);
    for (const r of rows) {
      const tr = el('tr');
      for (const c of p.columns || []) {
        const v = r ? r[c.key] : '';
        const td = el('td');
        if (c.type === 'number') {
          td.style.textAlign = 'right';
          td.textContent = v == null ? '—' : Number(v).toLocaleString();
        } else if (c.type === 'boolean') {
          td.textContent = v ? '✓' : '✗';
        } else if (c.type === 'array' || c.type === 'object') {
          td.textContent = v == null ? '—' : (Array.isArray(v) ? `[${v.length}]` : '{…}');
          td.style.color = 'var(--muted)';
        } else {
          const s = v == null ? '' : String(v);
          td.textContent = s.length > 120 ? s.slice(0, 120) + '…' : s;
          if (s.length > 120) td.title = s;
        }
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
    wrap.appendChild(tbl);

    if (p.truncated || (p.count && p.count > rows.length)) {
      const more = el('div', 'out-more', `共 ${p.count} 行，显示前 ${rows.length} 行`);
      wrap.appendChild(more);
    }
    return wrap;
  }

  function renderCode(p) {
    const wrap = el('div', 'out-code');
    const head = el('div', 'out-code-head');
    head.appendChild(el('span', null, p.language || 'text'));
    if (p.lines) head.appendChild(el('span', 'out-code-lines', p.lines + ' 行'));
    wrap.appendChild(head);

    const pre = el('pre');
    const code = el('code');
    const lines = String(p.code || '').split('\n');
    // 超过 300 行只显示前 300 行
    const shown = lines.slice(0, 300);
    code.textContent = shown.join('\n');
    pre.appendChild(code);
    wrap.appendChild(pre);

    if (lines.length > 300) {
      wrap.appendChild(el('div', 'out-more', `共 ${lines.length} 行，显示前 300 行`));
    }
    return wrap;
  }

  function renderList(p, maxRows) {
    const wrap = el('div', 'out-list');
    const items = (p.items || []).slice(0, maxRows);
    for (const it of items) {
      const row = el('div', 'out-list-item');
      if (it && typeof it === 'object') {
        row.textContent = JSON.stringify(it);
        row.style.fontFamily = 'var(--mono)';
        row.style.fontSize = '11.5px';
      } else {
        row.textContent = String(it);
      }
      wrap.appendChild(row);
    }
    if (p.count > items.length) {
      wrap.appendChild(el('div', 'out-more', `共 ${p.count} 项，显示前 ${items.length} 项`));
    }
    return wrap;
  }

  function renderObject(p) {
    const wrap = el('div', 'out-kv');
    const v = p.value || {};
    for (const [k, val] of Object.entries(v)) {
      const row = el('div', 'out-kv-row');
      row.appendChild(el('span', 'out-kv-k', k));
      const vd = el('span', 'out-kv-v');
      if (val == null) {
        vd.textContent = '—';
      } else if (typeof val === 'object') {
        vd.textContent = JSON.stringify(val);
        vd.style.fontFamily = 'var(--mono)';
        vd.style.fontSize = '11.5px';
      } else {
        vd.textContent = String(val);
      }
      row.appendChild(vd);
      wrap.appendChild(row);
    }
    if (!Object.keys(v).length) return el('span', 'out-empty', '(空对象)');
    return wrap;
  }

  function renderJson(p) {
    const wrap = el('div', 'out-code');
    const head = el('div', 'out-code-head');
    head.appendChild(el('span', null, 'JSON'));
    if (p.size) head.appendChild(el('span', 'out-code-lines', p.size));
    wrap.appendChild(head);
    const pre = el('pre');
    const code = el('code');
    try {
      code.textContent = JSON.stringify(p.value ?? p.rows ?? p.items ?? p, null, 2);
    } catch {
      code.textContent = String(p.text || '');
    }
    pre.appendChild(code);
    wrap.appendChild(pre);
    return wrap;
  }

  function renderImage(p) {
    const wrap = el('div', 'out-image');
    const img = el('img');
    img.src = p.src || '';
    img.alt = 'preview';
    img.style.maxWidth = '100%';
    img.style.borderRadius = 'var(--radius)';
    img.onerror = () => { wrap.textContent = '(图片加载失败)'; };
    wrap.appendChild(img);
    if (p.size) wrap.appendChild(el('div', 'out-more', p.size));
    return wrap;
  }

  function renderError(p) {
    const wrap = el('div', 'out-error');
    wrap.appendChild(el('div', 'out-error-msg', p.message || '未知错误'));
    if (p.stack) {
      const det = el('details');
      const sum = el('summary', null, '堆栈');
      det.appendChild(sum);
      const pre = el('pre');
      pre.textContent = p.stack;
      det.appendChild(pre);
      wrap.appendChild(det);
    }
    return wrap;
  }

  function renderFile(p) {
    const wrap = el('div', 'out-file');
    wrap.appendChild(el('span', 'out-file-icon', fileIcon(p.fileKind)));
    const name = el('span', 'out-file-name', p.name || String(p.path || '').split(/[/\\]/).pop());
    name.title = p.path || '';
    wrap.appendChild(name);
    if (p.size) wrap.appendChild(el('span', 'out-file-size', p.size));
    return wrap;
  }

  function fileIcon(kind) {
    const m = { json: '{}', code: '</>', markdown: 'M↓', csv: '⊞', image: '🖼', pdf: 'PDF', archive: '📦' };
    return m[kind] || '📄';
  }

  function renderBinary(p) {
    const wrap = el('div', 'out-file');
    wrap.appendChild(el('span', 'out-file-icon', '⬛'));
    wrap.appendChild(el('span', 'out-file-name', '二进制数据'));
    if (p.size) wrap.appendChild(el('span', 'out-file-size', p.size));
    return wrap;
  }

  function renderText(p) {
    const wrap = el('div', 'out-text');
    const t = String(p.text || '');
    wrap.textContent = t.length > 4000 ? t.slice(0, 4000) + '…' : t;
    if (p.truncated || t.length > 4000) {
      wrap.appendChild(el('div', 'out-more', p.size ? `共 ${p.size}` : '已截断'));
    }
    return wrap;
  }

  // ═══════════════════ 任务汇报卡 ═══════════════════

  /**
   * 渲染任务汇报。
   * @param {object} r report schema（lib/report.js 的 build 结果）
   * @param {object} [opts] { onAction(action, step) }
   */
  function renderReport(r, opts = {}) {
    if (!r) return el('div');
    const card = el('div', 'rp-card');

    // 头部
    const head = el('div', 'rp-head');
    const icon = el('div', 'rp-icon', r.ok ? '✓' : '!');
    icon.style.background = r.ok ? 'var(--ok, #45d4a0)' : 'var(--warn, #f2c062)';
    head.appendChild(icon);

    const hb = el('div', 'rp-hb');
    hb.appendChild(el('div', 'rp-title', r.ok ? '任务完成' : '任务结束'));
    hb.appendChild(el('div', 'rp-goal', r.goal ? String(r.goal).slice(0, 100) : ''));
    head.appendChild(hb);

    const dur = el('div', 'rp-dur', r.durationText || '');
    head.appendChild(dur);
    card.appendChild(head);

    // 统计条
    const stats = el('div', 'rp-stats');
    const st = (k, v, cls) => {
      const d = el('div', 'rp-stat' + (cls ? ' ' + cls : ''));
      d.appendChild(el('div', 'rp-stat-v', String(v)));
      d.appendChild(el('div', 'rp-stat-k', k));
      stats.appendChild(d);
    };
    st('步骤', `${r.stats.done}/${r.stats.steps}`);
    if (r.stats.failed) st('失败', r.stats.failed, 'bad');
    if (r.stats.toolCalls) st('工具', r.stats.toolCalls);
    if (r.stats.tokens) st('Token', r.stats.tokens.toLocaleString());
    if (r.stats.switched) st('切换', r.stats.switched, 'warn');
    if (r.stats.degraded) st('降级', r.stats.degraded, 'warn');
    card.appendChild(stats);

    // 步骤列表
    if (r.steps && r.steps.length) {
      const sec = el('div', 'rp-sec');
      sec.appendChild(el('div', 'rp-sec-title', '执行步骤'));
      for (const s of r.steps.slice(0, 20)) {
        const row = el('div', 'rp-step');
        const ic = s.status === 'done' ? '✓' : s.status === 'failed' ? '✗' : s.status === 'blocked' ? '⊘' : '·';
        const icEl = el('span', 'rp-step-ic', ic);
        icEl.style.color = s.status === 'done' ? 'var(--ok, #45d4a0)'
          : s.status === 'failed' ? 'var(--danger, #ff5a4d)'
          : s.status === 'blocked' ? 'var(--warn, #f2c062)' : 'var(--muted)';
        row.appendChild(icEl);
        row.appendChild(el('span', 'rp-step-t', s.title || s.id));
        if (s.ms) {
          const ms = el('span', 'rp-step-ms', s.ms < 1000 ? s.ms + 'ms' : (s.ms / 1000).toFixed(1) + 's');
          row.appendChild(ms);
        }
        sec.appendChild(row);
      }
      if (r.steps.length > 20) sec.appendChild(el('div', 'rp-more', `还有 ${r.steps.length - 20} 步`));
      card.appendChild(sec);
    }

    // 产物
    if (r.artifacts && r.artifacts.length) {
      const sec = el('div', 'rp-sec');
      sec.appendChild(el('div', 'rp-sec-title', '产出'));
      for (const a of r.artifacts.slice(0, 12)) {
        const row = el('div', 'rp-file');
        row.appendChild(el('span', 'rp-file-icon', fileIcon(a.kind)));
        const n = el('span', 'rp-file-name', a.name || a.path);
        n.title = a.path || '';
        row.appendChild(n);
        if (a.size) row.appendChild(el('span', 'rp-file-size', a.size));
        sec.appendChild(row);
      }
      if (r.artifacts.length > 12) sec.appendChild(el('div', 'rp-more', `还有 ${r.artifacts.length - 12} 个`));
      card.appendChild(sec);
    }

    // 问题
    if (r.issues && r.issues.length) {
      const sec = el('div', 'rp-sec');
      sec.appendChild(el('div', 'rp-sec-title', '需要注意'));
      for (const i of r.issues.slice(0, 8)) {
        const row = el('div', 'rp-issue');
        row.appendChild(el('span', 'rp-issue-k', i.kind));
        row.appendChild(el('span', 'rp-issue-m', i.message || ''));
        sec.appendChild(row);
      }
      card.appendChild(sec);
    }

    // 下一步
    if (r.nextSteps && r.nextSteps.length) {
      const sec = el('div', 'rp-sec');
      sec.appendChild(el('div', 'rp-sec-title', '下一步'));
      const acts = el('div', 'rp-next');
      for (const n of r.nextSteps) {
        const b = el('button', 'rp-next-btn');
        b.appendChild(el('div', 'rp-next-t', n.title));
        b.appendChild(el('div', 'rp-next-d', n.detail || ''));
        b.onclick = () => {
          if (opts.onAction) opts.onAction(n);
          else if (n.prompt && window.App && window.App.sendText) window.App.sendText(n.prompt);
        };
        acts.appendChild(b);
      }
      sec.appendChild(acts);
      card.appendChild(sec);
    }

    // 导出
    const foot = el('div', 'rp-foot');
    const copy = el('button', 'btn btn-ghost btn-sm', '复制报告');
    copy.onclick = () => {
      const text = r.summary + '\n\n' + (r.steps || []).map((s) => `- [${s.status}] ${s.title}`).join('\n');
      navigator.clipboard?.writeText(text).then(
        () => { if (window.Notify) window.Notify.toast('已复制', { type: 'ok' }); },
        () => alert('复制失败'),
      );
    };
    foot.appendChild(copy);
    card.appendChild(foot);

    return card;
  }

  window.Preview = { render };
  window.ReportCard = { render: renderReport };
})();
