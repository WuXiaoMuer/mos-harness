'use strict';
/**
 * 插件管理 + 工具工坊 —— 前端面板
 *
 * 插件：列表、启用/禁用、重载、删除、查看源码、在线编辑
 * 工坊：列出 AI 自造的工具、看源码、试跑、删除
 */
(function () {
  const el = (t, c, x) => {
    const e = document.createElement(t);
    if (c) e.className = c;
    if (x != null) e.textContent = x;
    return e;
  };
  const af = (url, init) => (window.authFetch || fetch)(url, init);

  async function jget(url) {
    const r = await af(url);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }
  async function jsend(method, url, body) {
    const r = await af(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }

  // ═══════════════════ 插件 ═══════════════════
  async function openPlugins() {
    const P = window.Panels;
    if (!P || !P.drawer) return;
    let list = [];
    let stats = {};

    const load = async () => {
      const d = await jget('/api/plugins');
      list = d.plugins || [];
      stats = d.stats || {};
    };

    const render = (key, box) => {
      box.innerHTML = '';
      renderPluginList(box, list, stats, load, () => render(key, box));
    };

    try { await load(); } catch (e) { alert('加载插件失败：' + e.message); return; }
    P.drawer.open('插件', [{ key: 'plugins', label: '已安装' }], 'plugins', render);
  }

  function renderPluginList(box, list, stats, reload, rerender) {
    // 概览
    const bar = el('div');
    bar.style.cssText = 'display:flex;gap:14px;flex-wrap:wrap;padding:11px 14px;margin-bottom:16px;background:var(--bg-3);border:1px solid var(--line-soft);border-radius:var(--radius);font-size:12px';
    const stat = (k, v) => {
      const d = el('div');
      d.appendChild(el('span', null, k + ' ')).style.color = 'var(--muted)';
      const s = el('strong', null, String(v));
      s.style.color = 'var(--text)';
      d.appendChild(s);
      bar.appendChild(d);
    };
    stat('已加载', stats.installed || 0);
    stat('工具', stats.tools || 0);
    stat('钩子', stats.hooks || 0);
    box.appendChild(bar);

    const intro = el('div', null,
      '插件 = manifest.json + 入口 js。可以往系统里注入新工具和钩子，代码跑在沙箱里（不能 require / process）。');
    intro.style.cssText = 'font-size:12px;color:var(--muted);line-height:1.7;margin-bottom:16px';
    box.appendChild(intro);

    const acts = el('div');
    acts.style.cssText = 'display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap';
    const refresh = el('button', 'btn btn-ghost btn-sm', '刷新');
    refresh.onclick = async () => { await reload(); rerender(); };
    acts.appendChild(refresh);
    const dirHint = el('button', 'btn btn-ghost btn-sm', '插件目录');
    dirHint.onclick = () => alert('插件目录：\n' + (stats.dir || 'data/plugins') + '\n\n把插件目录放进去，点刷新即可。');
    acts.appendChild(dirHint);
    box.appendChild(acts);

    if (!list.length) {
      const empty = el('div', null, '还没有安装插件。');
      empty.style.cssText = 'padding:26px;text-align:center;color:var(--muted);font-size:13px;border:1px dashed var(--line);border-radius:var(--radius)';
      box.appendChild(empty);
      return;
    }

    for (const p of list) {
      const row = el('div', 'item-row');
      row.style.cssText = 'cursor:default;align-items:center' + (p.enabled ? '' : ';opacity:.62');

      const icon = el('div', null, p.enabled ? '🧩' : '📦');
      icon.style.cssText = 'width:32px;height:32px;border-radius:8px;display:grid;place-items:center;background:var(--bg-4);font-size:15px;flex:0 0 auto';
      row.appendChild(icon);

      const g = el('div', 'grow');
      const title = el('div', 't');
      title.textContent = p.name;
      if (p.version) {
        const v = el('span', null, ' v' + p.version);
        v.style.cssText = 'font-size:11px;color:var(--muted);font-family:var(--mono)';
        title.appendChild(v);
      }
      g.appendChild(title);

      const bits = [];
      if (p.description) bits.push(p.description);
      if (p.permissions && p.permissions.length) bits.push('权限: ' + p.permissions.join(','));
      if (p.tools && p.tools.length) bits.push(p.tools.length + ' 个工具');
      if (p.error) bits.push('⚠ ' + p.error);
      g.appendChild(el('div', 'm', bits.join(' · ') || p.id));
      row.appendChild(g);

      if (p.error) {
        row.appendChild(el('span', 'chip danger', '错误'));
      } else {
        row.appendChild(el('span', 'chip ' + (p.enabled ? 'ok' : ''), p.enabled ? '启用' : '禁用'));
      }

      const toggle = el('button', 'btn btn-ghost btn-sm', p.enabled ? '禁用' : '启用');
      toggle.onclick = async () => {
        try {
          await jsend('POST', `/api/plugins/${encodeURIComponent(p.dir)}/${p.enabled ? 'disable' : 'enable'}`);
          await reload();
          rerender();
        } catch (e) { alert('操作失败：' + e.message); }
      };
      row.appendChild(toggle);

      if (p.enabled) {
        const rl = el('button', 'btn btn-ghost btn-sm', '重载');
        rl.onclick = async () => {
          try {
            await jsend('POST', `/api/plugins/${encodeURIComponent(p.dir)}/reload`);
            await reload();
            rerender();
            if (window.Notify) window.Notify.toast('已重载 ' + p.name, { type: 'ok' });
          } catch (e) { alert('重载失败：' + e.message); }
        };
        row.appendChild(rl);
      }

      const del = el('button', 'btn btn-ghost btn-sm', '删除');
      del.style.color = 'var(--danger)';
      del.onclick = async () => {
        if (!confirm(`删除插件「${p.name}」？目录会被整个移除。`)) return;
        try {
          await jsend('DELETE', `/api/plugins/${encodeURIComponent(p.dir)}`);
          await reload();
          rerender();
        } catch (e) { alert('删除失败：' + e.message); }
      };
      row.appendChild(del);

      box.appendChild(row);
    }
  }

  // ═══════════════════ 工具工坊 ═══════════════════
  async function openToolsmith() {
    const P = window.Panels;
    if (!P || !P.drawer) return;
    let list = [];
    let stats = {};

    const load = async () => {
      const d = await jget('/api/toolsmith');
      list = d.tools || [];
      stats = d.stats || {};
    };

    const render = (key, box) => {
      box.innerHTML = '';
      renderToolList(box, list, stats, load, () => render(key, box));
    };

    try { await load(); } catch (e) { alert('加载失败：' + e.message); return; }
    P.drawer.open('工具工坊', [{ key: 'tools', label: '自定义工具' }], 'tools', render);
  }

  function renderToolList(box, list, stats, reload, rerender) {
    const intro = el('div', null,
      'AI 遇到现有工具做不到的事，可以自己写一个新工具注册进来，下一轮就能直接用。这里能看到它造了什么。');
    intro.style.cssText = 'font-size:12px;color:var(--muted);line-height:1.7;margin-bottom:16px';
    box.appendChild(intro);

    const bar = el('div');
    bar.style.cssText = 'display:flex;gap:12px;flex-wrap:wrap;padding:11px 14px;margin-bottom:16px;background:var(--bg-3);border:1px solid var(--line-soft);border-radius:var(--radius);font-size:12px';
    bar.appendChild(el('span', null, '共 ' + (stats.count || 0) + ' 个自定义工具'));
    bar.style.color = 'var(--muted)';
    box.appendChild(bar);

    const acts = el('div');
    acts.style.cssText = 'display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap';
    const refresh = el('button', 'btn btn-ghost btn-sm', '刷新');
    refresh.onclick = async () => { await reload(); rerender(); };
    acts.appendChild(refresh);

    const help = el('button', 'btn btn-ghost btn-sm', '怎么让 AI 造工具');
    help.onclick = () => alert(
      '在对话里直接说需求，例如：\n\n' +
      '「帮我做一个工具，能查某个 GitHub 用户的仓库数量」\n\n' +
      'AI 会调用 tool_forge 写代码、试跑、注册。\n' +
      '下一轮它就能用这个新工具了。'
    );
    acts.appendChild(help);
    box.appendChild(acts);

    if (!list.length) {
      const empty = el('div');
      empty.style.cssText = 'padding:26px;text-align:center;color:var(--muted);font-size:13px;border:1px dashed var(--line);border-radius:var(--radius)';
      empty.appendChild(el('div', null, '还没有自定义工具'));
      const hint = el('div', null, '在对话里让 AI 造一个试试');
      hint.style.cssText = 'font-size:11.5px;color:var(--muted-dim);margin-top:6px';
      empty.appendChild(hint);
      box.appendChild(empty);
      return;
    }

    for (const tl of list) {
      const row = el('div', 'item-row');
      row.style.cssText = 'cursor:default;align-items:center';

      const icon = el('div', null, '🔧');
      icon.style.cssText = 'width:32px;height:32px;border-radius:8px;display:grid;place-items:center;background:var(--bg-4);font-size:15px;flex:0 0 auto';
      row.appendChild(icon);

      const g = el('div', 'grow');
      const title = el('div', 't');
      const code = el('code', null, tl.name);
      code.style.cssText = 'font-family:var(--mono);font-size:12.5px;color:var(--accent)';
      title.appendChild(code);
      g.appendChild(title);

      const bits = [tl.desc || ''];
      if (tl.danger && tl.danger !== 'safe') bits.push('危险级: ' + tl.danger);
      if (tl.permissions && tl.permissions.length) bits.push('权限: ' + tl.permissions.join(','));
      if (tl.args && Object.keys(tl.args).length) bits.push(Object.keys(tl.args).length + ' 个参数');
      g.appendChild(el('div', 'm', bits.filter(Boolean).join(' · ')));
      row.appendChild(g);

      row.appendChild(el('span', 'chip ' + (tl.active ? 'ok' : ''), tl.active ? '已注册' : '未加载'));

      const view = el('button', 'btn btn-ghost btn-sm', '源码');
      view.onclick = async () => {
        try {
          const d = await jget('/api/toolsmith/' + encodeURIComponent(tl.name));
          showCodeModal(tl.name, d.code);
        } catch (e) { alert('读取失败：' + e.message); }
      };
      row.appendChild(view);

      const del = el('button', 'btn btn-ghost btn-sm', '删除');
      del.style.color = 'var(--danger)';
      del.onclick = async () => {
        if (!confirm(`删除工具「${tl.name}」？`)) return;
        try {
          await jsend('DELETE', '/api/toolsmith/' + encodeURIComponent(tl.name));
          await reload();
          rerender();
        } catch (e) { alert('删除失败：' + e.message); }
      };
      row.appendChild(del);

      box.appendChild(row);
    }
  }

  /** 简单的代码查看弹窗 */
  function showCodeModal(title, code) {
    const mask = el('div', 'modal-mask');
    mask.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);display:grid;place-items:center;z-index:75;padding:24px';
    const box = el('div', 'modal');
    box.style.cssText = 'background:var(--bg-2);border:1px solid var(--line);border-radius:14px;max-width:760px;width:100%;max-height:82vh;display:flex;flex-direction:column;overflow:hidden';

    const head = el('div');
    head.style.cssText = 'display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid var(--line-soft)';
    head.appendChild(el('div', null, title)).style.cssText = 'flex:1;font-weight:600;font-size:14px;font-family:var(--mono);color:var(--accent)';
    const close = el('button', 'icon-btn', '✕');
    close.onclick = () => mask.remove();
    head.appendChild(close);
    box.appendChild(head);

    const pre = el('pre');
    pre.style.cssText = 'margin:0;padding:16px;overflow:auto;font-family:var(--mono);font-size:12px;line-height:1.7;color:var(--text);background:var(--bg-3);white-space:pre-wrap;word-break:break-word';
    pre.textContent = code || '(空)';
    box.appendChild(pre);

    mask.appendChild(box);
    mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
    document.body.appendChild(mask);
  }

  window.ExtCenter = { openPlugins, openToolsmith };
})();
