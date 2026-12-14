'use strict';
/**
 * 输入区下栏：模型快捷切换 + 上下文占用环
 * 同时把侧栏散落按钮收敛到「设置」面板
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const el = (t, c, x) => {
    const e = document.createElement(t);
    if (c) e.className = c;
    if (x != null) e.textContent = x;
    return e;
  };

  // ── 上下文估算（与服务端 lib/context.js 同口径）──
  function estTokens(text) {
    if (!text) return 0;
    let cjk = 0;
    let ascii = 0;
    let other = 0;
    for (const ch of String(text)) {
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
    if (Array.isArray(m.images)) t += m.images.length * 800;
    return t + 4;
  }

  function estHistory(messages) {
    return (messages || []).reduce((a, m) => a + estMessage(m), 0);
  }

  // ── 上下文环 ──
  const RING_LEN = 97.4; // 2πr, r=15.5

  function updateCtxRing() {
    const svg = $('ctxRingFg');
    const pctEl = $('ctxPct');
    const btn = $('btnCtxRing');
    if (!svg || !pctEl) return;

    const st = window.App?.getState?.();
    const chat = st?.chat;
    const cfg = st?.configs?.find((c) => c.id === st.activeId);

    const used = chat ? estHistory(chat.messages) : 0;
    const budget = Number(cfg?.contextBudget) || 24000;
    const pct = budget > 0 ? Math.min(100, Math.round((used / budget) * 100)) : 0;

    // 圆环
    const offset = RING_LEN * (1 - pct / 100);
    svg.setAttribute('stroke-dashoffset', String(offset));

    const ring = svg.closest('.ctx-ring');
    ring.classList.toggle('fg-warn', pct >= 60 && pct < 85);
    ring.classList.toggle('fg-bad', pct >= 85);

    pctEl.textContent = pct + '%';

    if (btn) {
      btn.title = `上下文占用 ${pct}%\n已用 ${used.toLocaleString()} / ${budget.toLocaleString()} tokens`;
    }

    // 缓存下来给浮层用
    window.__ctxInfo = { used, budget, pct, free: Math.max(0, budget - used) };
  }

  // ── 上下文浮层 ──
  let ctxPop = null;
  function toggleCtxPop(anchor) {
    if (ctxPop) {
      ctxPop.remove();
      ctxPop = null;
      return;
    }
    const info = window.__ctxInfo || { used: 0, budget: 24000, pct: 0, free: 24000 };

    const pop = el('div', 'ctx-pop');
    pop.appendChild(el('div', 'cp-title', '上下文占用'));

    const row = (k, v) => {
      const r = el('div', 'cp-row');
      r.appendChild(el('span', 'k', k));
      r.appendChild(el('span', null, v));
      pop.appendChild(r);
      return r;
    };
    row('已使用', info.used.toLocaleString() + ' tokens');
    row('预算', info.budget.toLocaleString() + ' tokens');
    row('剩余', info.free.toLocaleString() + ' tokens');

    const bar = el('div', 'cp-bar');
    const fill = el('i');
    fill.style.width = info.pct + '%';
    bar.appendChild(fill);
    pop.appendChild(bar);

    const hint = el('div', 'cp-hint');
    if (info.pct >= 85) hint.textContent = '接近上限，较早的对话会被自动丢弃以腾出空间。';
    else if (info.pct >= 60) hint.textContent = '已过半，继续长对话可能触发历史裁剪。';
    else hint.textContent = '空间充足。超出预算时会自动裁掉较早的历史消息。';
    pop.appendChild(hint);

    // 定位到按钮上方
    const r = anchor.getBoundingClientRect();
    pop.style.left = Math.max(8, r.left) + 'px';
    pop.style.bottom = window.innerHeight - r.top + 8 + 'px';

    document.body.appendChild(pop);
    ctxPop = pop;

    const close = (ev) => {
      if (pop.contains(ev.target) || ev.target === anchor) return;
      pop.remove();
      ctxPop = null;
      document.removeEventListener('mousedown', close);
    };
    setTimeout(() => document.addEventListener('mousedown', close), 0);
  }

  // ── 模型菜单 ──
  let modelMenu = null;

  function closeModelMenu() {
    if (modelMenu) {
      // 统一解绑 document 监听：原来只在「点外部」那条路径里 remove，
      // 用 toggle 关或选中菜单项关的时候监听器会一直留着。
      if (modelMenu._onDoc) document.removeEventListener('mousedown', modelMenu._onDoc);
      modelMenu.remove();
      modelMenu = null;
    }
    const pick = $('btnModelPick');
    if (pick) pick.setAttribute('aria-expanded', 'false');
  }

  function toggleModelMenu(anchor) {
    if (modelMenu) {
      closeModelMenu();
      return;
    }
    const st = window.App?.getState?.();
    if (!st) return;

    const menu = el('div', 'model-menu');

    for (const c of st.configs) {
      const bad = c.usable === false || c.protocol === 'realtime';
      const item = el('div', 'model-menu-item' + (c.id === st.activeId ? ' active' : '') + (bad ? ' disabled' : ''));

      const dot = el('span', 'pill-dot' + (bad ? ' bad' : ''));
      item.appendChild(dot);

      const body = el('div', 'mmi-body');
      body.appendChild(el('div', 'mmi-name', c.name));
      body.appendChild(el('div', 'mmi-sub', `${c.model}${bad ? ' · 不支持对话' : ''}`));
      item.appendChild(body);

      if (c.id === st.activeId) item.appendChild(el('span', 'mmi-check', '✓'));

      if (!bad) {
        item.onclick = async () => {
          closeModelMenu();
          if (window.App?.switchConfig) {
            await window.App.switchConfig(c.id);
          }
          updateModelPill();
          updateCtxRing();
        };
      }
      menu.appendChild(item);
    }

    menu.appendChild(el('div', 'model-menu-sep'));

    const add = el('div', 'model-menu-add', '＋ 添加模型');
    add.onclick = () => {
      closeModelMenu();
      if (window.Panels?.openAddModel) window.Panels.openAddModel(() => updateModelPill());
    };
    menu.appendChild(add);

    const manage = el('div', 'model-menu-add', '⚙ 管理全部配置');
    manage.style.marginTop = '4px';
    manage.style.borderStyle = 'solid';
    manage.onclick = () => {
      closeModelMenu();
      if (window.Panels?.openSettings) window.Panels.openSettings('models');
    };
    menu.appendChild(manage);

    const r = anchor.getBoundingClientRect();
    menu.style.left = Math.max(8, r.left) + 'px';
    menu.style.bottom = window.innerHeight - r.top + 8 + 'px';

    document.body.appendChild(menu);
    modelMenu = menu;
    anchor.setAttribute('aria-expanded', 'true');

    const close = (ev) => {
      if (menu.contains(ev.target) || ev.target === anchor) return;
      closeModelMenu();
    };
    menu._onDoc = close;
    setTimeout(() => document.addEventListener('mousedown', close), 0);
  }

  function updateModelPill() {
    const st = window.App?.getState?.();
    if (!st) return;
    const cfg = st.configs?.find((c) => c.id === st.activeId);
    const label = $('modelPillLabel');
    const sub = $('modelPillSub');
    const dot = document.querySelector('#btnModelPick .mp-dot') || document.querySelector('#btnModelPick .pill-dot');
    if (!label) return;

    if (!cfg) {
      label.textContent = '选择模型';
      if (sub) {
        sub.textContent = '';
        sub.style.display = 'none';
      }
      if (dot) dot.className = 'mp-dot bad';
      return;
    }
    const bad = cfg.usable === false || cfg.protocol === 'realtime';
    label.textContent = cfg.name;
    const subText = cfg.model || '';
    if (sub) {
      // 模型 id 已经包含在配置名里时不再重复显示第二行
      const dupe = !!subText && String(cfg.name || '').toLowerCase().includes(subText.toLowerCase());
      sub.textContent = subText;
      sub.style.display = dupe ? 'none' : '';
    }

    let dotCls = 'mp-dot';
    if (bad) dotCls += ' bad';
    else if (!cfg.apiKey) dotCls += ' warn';
    if (dot) dot.className = dotCls;

    const pick = $('btnModelPick');
    if (pick) {
      pick.title = bad
        ? `${cfg.name}\n该配置不支持对话`
        : `${cfg.name}\n模型：${cfg.model}\n点击切换`;
    }
  }

  // ── 初始化 ──
  function syncPlaceholder() {
    const ta = $('input');
    if (!ta) return;
    ta.placeholder = window.innerWidth < 620
      ? '输入消息…'
      : '输入消息，Enter 发送，Shift+Enter 换行';
  }

  // ── Agent 预设切换器 ──
  let agentList = [];
  let agentActive = 'agent_default';
  let agentMenu = null;

  // 预设被改动后自动刷新切换器
  window.addEventListener('moss:agents-changed', () => { loadAgents(); });

  async function loadAgents() {
    try {
      const r = await (window.authFetch || fetch)('/api/agents');
      const j = await r.json();
      if (j.ok) { agentList = j.agents || []; agentActive = j.active || 'agent_default'; }
    } catch { /* 多用户未登录时静默 */ }
    renderAgentPick();
  }

  function renderAgentPick() {
    const btn = $('btnAgentPick');
    if (!btn) return;
    const a = agentList.find((x) => x.id === agentActive);
    const label = $('agentPillLabel');
    const av = $('agentPillAvatar');
    if (av) av.textContent = a?.avatar || 'M';
    if (label) label.textContent = a?.name || '通用助手';
    btn.title = a ? `${a.name}\n${a.role || ''}\n点击切换 Agent`.trim() : 'Agent 预设';
  }

  function closeAgentMenu() {
    if (agentMenu) {
      if (agentMenu._onDoc) document.removeEventListener('mousedown', agentMenu._onDoc);
      agentMenu.remove();
      agentMenu = null;
    }
    const b = $('btnAgentPick'); if (b) b.setAttribute('aria-expanded', 'false');
  }

  function toggleAgentMenu(anchor) {
    if (agentMenu) { closeAgentMenu(); return; }
    if (!agentList.length) return loadAgents();
    const menu = el('div', 'model-menu agent-menu');
    for (const a of agentList) {
      const item = el('div', 'model-menu-item' + (a.id === agentActive ? ' active' : ''));
      item.appendChild(el('span', 'adm-avatar', a.avatar || 'M'));
      const body = el('div', 'mmi-body');
      body.appendChild(el('div', 'mmi-name', a.name));
      body.appendChild(el('div', 'mmi-sub', a.role || (a.tools === null ? '全部工具' : a.tools.join(', '))));
      item.appendChild(body);
      if (a.id === agentActive) item.appendChild(el('span', 'mmi-check', '✓'));
      item.onclick = async () => {
        closeAgentMenu();
        try {
          const r = await (window.authFetch || fetch)('/api/agents/active', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: a.id }) });
          const j = await r.json();
          if (j.ok) { agentActive = j.active; renderAgentPick(); }
        } catch {}
      };
      menu.appendChild(item);
    }
    menu.appendChild(el('div', 'model-menu-sep'));
    const manage = el('div', 'model-menu-add', '⚙ 管理 Agent 预设');
    manage.onclick = () => {
      closeAgentMenu();
      // 优先用前端抽屉，不再跳后台（后台只留高级功能入口）
      if (window.AgentCenter && window.AgentCenter.open) window.AgentCenter.open();
      else window.Admin?.open?.('agents');
    };
    menu.appendChild(manage);

    const r = anchor.getBoundingClientRect();
    menu.style.left = Math.max(8, r.left) + 'px';
    menu.style.bottom = window.innerHeight - r.top + 8 + 'px';
    document.body.appendChild(menu);
    agentMenu = menu;
    anchor.setAttribute('aria-expanded', 'true');
    const close = (ev) => {
      if (menu.contains(ev.target) || ev.target === anchor) return;
      closeAgentMenu();
    };
    menu._onDoc = close;
    setTimeout(() => document.addEventListener('mousedown', close), 0);
  }

  function init() {
    syncPlaceholder();
    window.addEventListener('resize', syncPlaceholder);

    const agentPick = $('btnAgentPick');
    if (agentPick) agentPick.onclick = (e) => { e.stopPropagation(); toggleAgentMenu(agentPick); };
    loadAgents();

    const pick = $('btnModelPick');
    if (pick) pick.onclick = (e) => {
      e.stopPropagation();
      toggleModelMenu(pick);
    };

    const ring = $('btnCtxRing');
    if (ring) ring.onclick = (e) => {
      e.stopPropagation();
      toggleCtxPop(ring);
    };

    // 定期刷新环（对话中 token 增长）。
    // 页面隐藏时跳过——后台标签页没必要每 1.2 秒扫一遍全部消息估算 token。
    const ringTimer = setInterval(() => {
      if (document.hidden) return;
      updateCtxRing();
    }, 1200);
    window.addEventListener('pagehide', () => clearInterval(ringTimer));

    // 挂到 App 以便别处触发刷新
    const hook = setInterval(() => {
      if (window.App && window.App.getState) {
        clearInterval(hook);
        updateModelPill();
        updateCtxRing();
        // 劫持 renderConfigSelect 后的刷新
        const st = window.App.getState();
        window.App.refreshComposer = () => {
          updateModelPill();
          updateCtxRing();
          loadAgents();
        };
        // 合并而不是替换：原来这里直接 `window.Composer = { reloadAgents }`，
        // 把文件末尾导出的 updateModelPill / updateCtxRing 等方法全丢了，
        // 300ms 之后只要 app.js 调 Composer.updateModelPill 就 TypeError，
        // 表现为「点会话列表打不开对话」。
        window.Composer = Object.assign(window.Composer || {}, { reloadAgents: loadAgents });
      }
    }, 300);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.Composer = { updateCtxRing, updateModelPill, estHistory, estTokens };
})();
