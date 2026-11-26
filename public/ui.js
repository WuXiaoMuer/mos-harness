'use strict';
/**
 * 界面增强：消息状态栏、任务进度、轨迹时间线、产物文件卡片、常用词
 * 挂到 window.UI，供 app.js 调用
 */
(function () {
  const el = (t, c, x) => {
    const e = document.createElement(t);
    if (c) e.className = c;
    if (x != null) e.textContent = x;
    return e;
  };

  const MONO = 'font-family:var(--mono)';

  // ───────────────────────── 状态栏 ─────────────────────────
  /**
   * 构造消息底部的状态栏
   * @param m 消息对象
   * @param opts { onTrace: fn, onOpenFile: fn }
   */
  /**
   * 简洁状态栏（图标风格，无边框）
   * 形如：⟳ 3 轮 12 步 · 48 tok/s   ⛁ 12,340 tok · 缓存 42%   ◔ 18%
   */
  function buildStatusBar(m, opts = {}) {
    const bar = el('div', 'msg-status');
    if (!m) return bar;

    const ic = (name, size = 13) => (window.Icons ? window.Icons.icon(name, size) : '');

    const u = m.usage || {};
    const inp = u.prompt_tokens ?? u.input_tokens ?? 0;
    const out = u.completion_tokens ?? u.output_tokens ?? 0;
    const think = u.completion_tokens_details?.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens ?? 0;
    const cache = u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? 0;
    const total = u.total_tokens ?? inp + out;

    // 每一项：图标 + 文本
    const item = (iconName, html, title, cls) => {
      const n = el('span', 'sb-item' + (cls ? ' ' + cls : ''));
      if (title) n.title = title;
      if (iconName) n.innerHTML = ic(iconName);
      const span = el('span');
      span.innerHTML = html;
      n.appendChild(span);
      return n;
    };

    const sep = () => el('span', 'sb-sep');

    // ① 轮次 / 步数 / 速度（组合成一组，最像图1）
    const parts = [];
    const tools = m.toolRounds || (Array.isArray(m.files) ? 0 : 0);
    const steps = m.steps || 0;
    if (steps) parts.push(`${steps} 步`);
    if (out > 0 && m.totalMs > 0) {
      const tps = (out / (m.totalMs / 1000)).toFixed(0);
      parts.push(`${tps} tok/s`);
    }
    if (m.firstByteMs != null && !steps) {
      parts.push(`${(m.firstByteMs / 1000).toFixed(1)}s`);
    }
    if (parts.length) {
      bar.appendChild(item('gauge', parts.join(' · '), '生成速度与步骤'));
      bar.appendChild(sep());
    }

    // ② token 用量 + 缓存命中
    if (total || inp || out) {
      const tokHtml = `<b>${total.toLocaleString()}</b> tok`;
      let cacheHtml = '';
      if (cache && inp) {
        const rate = Math.round((cache / inp) * 100);
        cacheHtml = ` · 缓存 <b>${rate}%</b>`;
      }
      bar.appendChild(
        item(
          'database',
          tokHtml + cacheHtml,
          `输入 ${inp.toLocaleString()} / 输出 ${out.toLocaleString()}${think ? ` / 思考 ${think}` : ''}${cache ? ` / 缓存命中 ${cache}` : ''}`
        )
      );
      bar.appendChild(sep());
    }

    // ③ 上下文占用环
    const ctxPct = m._ctxPct;
    if (ctxPct != null) {
      const ring = el('span', 'sb-item');
      ring.title = `上下文占用 ${ctxPct}%`;
      ring.innerHTML = `<svg viewBox="0 0 24 24" width="13" height="13">
        <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.6" opacity=".3"/>
        <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="2.2"
          stroke-dasharray="${(2 * Math.PI * 8.5).toFixed(1)}"
          stroke-dashoffset="${((2 * Math.PI * 8.5) * (1 - ctxPct / 100)).toFixed(1)}"
          stroke-linecap="round" transform="rotate(-90 12 12)"/>
      </svg><span><b>${ctxPct}%</b></span>`;
      bar.appendChild(ring);
      bar.appendChild(sep());
    }

    // ④ 时间
    if (m.ts) {
      const t = new Date(m.ts);
      bar.appendChild(
        item('clock', t.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }), '生成时间')
      );
    }

    // ⑤ 轨迹入口
    if (m.taskId && opts.onTrace) {
      const c = item('trace', '轨迹', '查看执行轨迹', 'act');
      c.onclick = () => opts.onTrace(m.taskId);
      bar.appendChild(c);
    }

    // 去掉末尾多余分隔符
    while (bar.lastChild && bar.lastChild.classList && bar.lastChild.classList.contains('sb-sep')) {
      bar.lastChild.remove();
    }

    return bar;
  }

  // ───────────────────────── 进度条 ─────────────────────────
  function buildProgress() {
    const wrap = el('div', 'progress-wrap');
    const bar = el('div', 'progress-bar');
    const fill = el('i');
    fill.style.width = '5%';
    bar.appendChild(fill);
    const label = el('div', 'progress-label', '0%');
    wrap.appendChild(bar);
    wrap.appendChild(label);
    wrap._fill = fill;
    wrap._bar = bar;
    wrap._label = label;
    wrap.setPercent = (p, status) => {
      const v = Math.max(0, Math.min(100, p));
      fill.style.width = v + '%';
      label.textContent = v + '%';
      if (status === 'done') bar.classList.add('done');
      if (status === 'error') bar.classList.add('err');
    };
    return wrap;
  }

  // ───────────────────────── 工具卡片 ─────────────────────────
  function buildToolCard(name, args) {
    const card = el('div', 'tool-card');
    const head = el('div', 'tool-head');
    const spin = el('div', 'tool-spinner');
    head.appendChild(spin);
    head.appendChild(el('span', 'tname', name || 'tool'));
    const state = el('span', 'tstate run', '运行中');
    head.appendChild(state);
    const ms = el('span', 'tms', '');
    head.appendChild(ms);
    card.appendChild(head);

    const body = el('div', 'tool-body');
    if (args) {
      const a = el('div', 'args', String(args).slice(0, 400));
      body.appendChild(a);
    }
    card.appendChild(body);

    card._finish = (ok, msVal, preview) => {
      spin.remove();
      state.className = 'tstate ' + (ok ? 'ok' : 'bad');
      state.textContent = ok ? '完成' : '失败';
      if (msVal != null) ms.textContent = msVal + 'ms';
      const res = el('div', 'res' + (ok ? '' : ' err'), String(preview || '').slice(0, 900));
      body.appendChild(res);
    };
    card._progress = (phase, detail) => {
      if (phase === 'start') return;
      const p = el('div', 'res', `${phase}${detail ? ': ' + JSON.stringify(detail).slice(0, 200) : ''}`);
      body.appendChild(p);
    };
    return card;
  }

  // ───────────────────────── 产物文件卡片 ─────────────────────────
  const FILE_ICONS = {
    txt: '📄', md: '📝', json: '🧾', csv: '📊', log: '📜',
    py: '🐍', js: '📜', ts: '📜', html: '🌐', css: '🎨',
    png: '🖼️', jpg: '🖼️', jpeg: '🖼️', gif: '🖼️', webp: '🖼️',
    pdf: '📕', docx: '📘', xlsx: '📗', pptx: '📙', zip: '🗜️',
  };

  /** 单个文件行（紧凑，带 SVG 图标 + hover 操作） */
  function buildFileRow(file) {
    const path = file.path || '';
    const ext = (path.split('.').pop() || '').toLowerCase();
    const isDir = file.action === 'mkdir';
    const row = el('div', 'file-row');
    row.title = path;

    row.innerHTML = window.Icons ? window.Icons.icon(isDir ? 'folder' : 'file', 13) : '';

    const name = el('div', 'fr-name', path.split(/[\\/]/).pop() || path);
    row.appendChild(name);

    const acts = el('div', 'fr-acts');
    const mkBtn = (iconName, title, fn) => {
      const b = el('button');
      b.title = title;
      if (window.Icons) b.innerHTML = window.Icons.icon(iconName, 13);
      else b.textContent = title;
      b.onclick = (e) => {
        e.stopPropagation();
        fn();
      };
      return b;
    };

    acts.appendChild(
      mkBtn('external', '用系统程序打开', async () => {
        try {
          await fetch('/api/file/open', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path, mode: 'open' }),
          });
        } catch {}
      })
    );
    acts.appendChild(
      mkBtn('locate', '在文件管理器中定位', async () => {
        try {
          await fetch('/api/file/open', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path, mode: 'reveal' }),
          });
        } catch {}
      })
    );
    if (!isDir) {
      acts.appendChild(mkBtn('eye', '预览内容', () => showPreview(path)));
    }
    row.appendChild(acts);
    return row;
  }

  /**
   * 多个文件折叠成一组，避免占满屏幕
   * @param files [{path, action}]
   */
  function buildFilesGroup(files) {
    const list = (files || []).filter((f) => f && f.path);
    if (!list.length) return null;

    const group = el('div', 'files-group');

    const head = el('div', 'files-group-head');
    if (window.Icons) head.innerHTML = window.Icons.icon('folder', 13);
    const label = el('span', null, list.length === 1 ? '产出文件' : '产出文件');
    head.appendChild(label);
    head.appendChild(el('span', 'fgh-count', String(list.length)));
    head.appendChild(el('span', 'fgh-arrow', '▶'));
    head.onclick = () => group.classList.toggle('open');
    group.appendChild(head);

    const body = el('div', 'files-group-body');
    const seen = new Set();
    for (const f of list) {
      if (seen.has(f.path)) continue;
      seen.add(f.path);
      body.appendChild(buildFileRow(f));
    }
    group.appendChild(body);

    // 只有 1 个文件时默认展开，多个时默认收起
    if (list.length === 1) group.classList.add('open');
    return group;
  }

  /** 兼容旧接口：单个文件直接返回行 */
  function buildFileCard(file) {
    return buildFileRow(file);
  }

  async function showPreview(path) {
    let data;
    try {
      const r = await fetch('/api/file/read', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, maxBytes: 100000 }),
      });
      data = await r.json();
    } catch (e) {
      return alert('读取失败: ' + e.message);
    }
    if (!data.ok) return alert('读取失败: ' + data.error);

    const mask = el('div', 'drawer-mask');
    const box = el('div', 'drawer');
    box.style.maxWidth = '860px';
    const head = el('div', 'drawer-head');
    head.appendChild(el('span', null, path));
    const sp = el('span');
    sp.style.flex = '1';
    head.appendChild(sp);
    const close = el('button', 'icon-btn', '✕');
    close.onclick = () => mask.remove();
    head.appendChild(close);
    box.appendChild(head);

    const bodyEl = el('div', 'drawer-body');
    if (data.isText) {
      const pre = el('pre');
      pre.style.cssText = 'margin:0;font-family:var(--mono);font-size:12px;white-space:pre-wrap;word-break:break-all;color:var(--text-2)';
      pre.textContent = data.content + (data.truncated ? '\n\n… (已截断)' : '');
      bodyEl.appendChild(pre);
    } else {
      const img = el('img');
      img.src = 'data:image/png;base64,' + data.base64;
      img.style.cssText = 'max-width:100%;border-radius:8px';
      bodyEl.appendChild(img);
    }
    box.appendChild(bodyEl);
    mask.appendChild(box);
    mask.onclick = (e) => {
      if (e.target === mask) mask.remove();
    };
    document.body.appendChild(mask);
  }

  // ───────────────────────── 轨迹面板 ─────────────────────────
  const STEP_LABEL = {
    start: '开始',
    queue: '排队',
    context: '上下文',
    think: '思考',
    tool_call: '调用工具',
    tool_result: '工具结果',
    file: '产出文件',
    delta: '生成',
    error: '错误',
    done: '完成',
  };

  function buildTracePanel(steps, summary) {
    const panel = el('div', 'trace-panel');
    const head = el('div', 'trace-head');
    head.appendChild(el('span', 'arrow', '▶'));
    const total = summary?.durationMs != null ? `${(summary.durationMs / 1000).toFixed(1)}s` : '';
    head.appendChild(el('span', null, `执行轨迹 · ${steps.length} 步${total ? ' · ' + total : ''}`));
    head.onclick = () => panel.classList.toggle('open');
    panel.appendChild(head);

    const body = el('div', 'trace-body');
    for (const s of steps) {
      const row = el('div', 'trace-step');
      if (s.type === 'tool_result') row.classList.add(s.ok ? 'ok' : 'err');
      else if (s.type === 'tool_call' || s.type === 'file') row.classList.add(s.type === 'file' ? 'file' : 'tool');
      else if (s.type === 'error') row.classList.add('err');

      row.appendChild(el('span', 'tlabel', STEP_LABEL[s.type] || s.type));

      let detail = '';
      if (s.type === 'start') detail = s.model || '';
      else if (s.type === 'context') detail = `${s.kind} ${s.count} 条`;
      else if (s.type === 'tool_call') detail = `${s.name} ${String(s.args || '').slice(0, 80)}`;
      else if (s.type === 'tool_result') detail = `${s.name} ${s.ok ? '成功' : '失败'} ${s.ms != null ? s.ms + 'ms' : ''}`;
      else if (s.type === 'file') detail = `${s.action} ${s.path}`;
      else if (s.type === 'error') detail = s.message || '';
      else if (s.type === 'done') detail = `↑${s.tokensIn || 0} ↓${s.tokensOut || 0}`;
      row.appendChild(el('span', 'tdetail', detail));

      if (s.offsetMs != null) row.appendChild(el('span', 'tms', `+${(s.offsetMs / 1000).toFixed(2)}s`));
      body.appendChild(row);
    }
    panel.appendChild(body);
    return panel;
  }

  // ───────────────────────── 常用词 ─────────────────────────
  let phrases = [];

  async function loadPhrases() {
    try {
      const r = await fetch('/api/phrases');
      const j = await r.json();
      phrases = j.phrases || [];
    } catch {
      phrases = [];
    }
    renderPhrases();
  }

  function renderPhrases() {
    const box = document.getElementById('quickPhrases');
    if (!box) return;
    box.innerHTML = '';
    for (const p of phrases) {
      const b = el('button', 'qp', p);
      b.title = '点击发送';
      b.onclick = () => {
        const input = document.getElementById('input');
        if (input) {
          input.value = p;
          if (window.App && window.App.send) window.App.send();
        }
      };
      box.appendChild(b);
    }
    const add = el('button', 'qp add', '＋ 编辑');
    add.title = '管理常用词';
    add.onclick = () => {
      if (window.Panels && window.Panels.openPhrases) window.Panels.openPhrases();
    };
    box.appendChild(add);
  }

  async function savePhrases(list) {
    const r = await fetch('/api/phrases', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phrases: list }),
    });
    const j = await r.json();
    phrases = j.phrases || [];
    renderPhrases();
    return phrases;
  }

  window.UI = {
    buildStatusBar,
    buildProgress,
    buildToolCard,
    buildFileCard,
    buildFileRow,
    buildFilesGroup,
    buildTracePanel,
    showPreview,
    loadPhrases,
    renderPhrases,
    savePhrases,
    getPhrases: () => phrases,
  };
})();
