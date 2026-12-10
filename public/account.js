'use strict';
/**
 * 账号中心
 *
 * 侧栏账号条 + 账号面板（账号信息 / 我的显示身份 / 密码与登录）
 *
 * 表单一律用抽屉既有的 .field 约定，不写内联样式 ——
 * 之前内联的 input 没有边框和背景，深色主题下基本看不见。
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const el = (t, c, x) => {
    const e = document.createElement(t);
    if (c) e.className = c;
    if (x != null) e.textContent = x;
    return e;
  };
  const af = (url, init) => (window.authFetch || fetch)(url, init);

  const ROLE_LABEL = { owner: '所有者', admin: '管理员', member: '成员' };

  let me = null;

  // ───────── 身份（本地显示）─────────
  function identity() {
    try {
      const v = JSON.parse(localStorage.getItem('moss-chat-identity') || '{}');
      return { userName: v.userName || '你', userAvatar: v.userAvatar || '🙂' };
    } catch {
      return { userName: '你', userAvatar: '🙂' };
    }
  }

  function paintAvatar(node, src, fallback) {
    if (!node) return;
    node.innerHTML = '';
    const v = String(src || '').trim();
    if (/^data:image|^https?:/i.test(v)) {
      const im = el('img');
      im.src = v;
      im.alt = '';
      node.appendChild(im);
    } else {
      node.textContent = v || fallback || '?';
    }
  }

  function accountAvatar(user) {
    if (!user) return identity().userAvatar;
    return String(user.username || '?').slice(0, 1).toUpperCase();
  }

  // ───────── 侧栏账号条 ─────────
  async function refresh() {
    let st = null;
    try {
      const r = await af('/api/auth/status');
      st = await r.json();
    } catch { /* 网络异常时保持原样 */ }

    const multi = !!(st && st.enabled);
    const user = multi ? st.user : null;

    const btn = $('btnAccount');
    const av = $('saAvatar');
    const nm = $('saName');
    const rl = $('saRole');

    if (multi && !user) {
      if (av) av.textContent = '?';
      if (nm) nm.textContent = '未登录';
      if (rl) rl.textContent = '点击登录';
      if (btn) { btn.dataset.role = ''; btn.title = '点击登录'; }
      return;
    }

    if (multi && user) {
      paintAvatar(av, accountAvatar(user), '?');
      if (nm) nm.textContent = user.username;
      if (rl) rl.textContent = ROLE_LABEL[user.role] || user.role;
      if (btn) {
        btn.dataset.role = user.role || '';
        btn.title = `${user.username} · ${ROLE_LABEL[user.role] || user.role}`;
      }
    } else {
      const id = identity();
      paintAvatar(av, id.userAvatar, '你');
      if (nm) nm.textContent = id.userName || '你';
      if (rl) rl.textContent = '单机模式';
      if (btn) { btn.dataset.role = ''; btn.title = '本机使用，无需登录'; }
    }
  }

  // ───────── 面板 ─────────
  async function open() {
    const P = window.Panels;
    if (!P || !P.drawer) return;

    try {
      const r = await af('/api/auth/me');
      const j = await r.json();
      me = j.ok ? j : null;
    } catch { me = null; }

    if (!me) {
      try {
        const r = await af('/api/auth/status');
        const j = await r.json();
        me = { user: j.user, mode: j.mode, quota: null };
      } catch { me = { user: null, mode: 'single', quota: null }; }
    }

    const render = (key, box) => {
      box.innerHTML = '';
      if (key === 'account') renderAccount(box);
      else if (key === 'identity') renderIdentity(box);
      else if (key === 'security') renderSecurity(box);
    };

    P.drawer.open(
      '账号',
      [
        { key: 'account', label: '账号信息' },
        { key: 'identity', label: '我的显示身份' },
        { key: 'security', label: '密码与登录' },
      ],
      'account',
      render,
    );
  }

  // ── 通用小工具 ──
  function section(box, title, desc) {
    const s = el('div', 'acct-sec');
    s.appendChild(el('div', 'acct-sec-title', title));
    if (desc) {
      const d = el('div', 'acct-sec-desc', desc);
      s.appendChild(d);
    }
    box.appendChild(s);
    return s;
  }

  /** 用抽屉既有的 .field 约定生成表单项 */
  function field(parent, label, node, hint) {
    const w = el('div', 'field');
    const lb = el('label', null, label);
    w.appendChild(lb);
    w.appendChild(node);
    if (hint) {
      const h = el('div', 'acct-hint', hint);
      w.appendChild(h);
    }
    parent.appendChild(w);
    return node;
  }

  function input(type, ph, value) {
    const i = el('input');
    i.type = type || 'text';
    if (ph) i.placeholder = ph;
    if (value != null) i.value = String(value);
    return i;
  }

  // ── 账号信息 ──
  function renderAccount(box) {
    const user = me && me.user;
    const multi = me && me.mode === 'multi';

    // 头部
    const card = el('div', 'acct-card');
    const av = el('div', 'acct-av');
    paintAvatar(av, accountAvatar(user), '?');
    card.appendChild(av);

    const info = el('div', 'acct-info');
    const n = el('div', 'acct-n');
    if (user) {
      n.textContent = user.username;
      n.appendChild(el('span', 'acct-badge ' + (user.role || 'member'), ROLE_LABEL[user.role] || user.role));
    } else if (multi) {
      n.textContent = '未登录';
      n.appendChild(el('span', 'acct-badge member', '访客'));
    } else {
      n.textContent = identity().userName || '你';
      n.appendChild(el('span', 'acct-badge member', '本机'));
    }
    info.appendChild(n);
    info.appendChild(el('div', 'acct-r', multi ? '多用户模式' : '单机模式 · 无需登录'));
    card.appendChild(info);
    box.appendChild(card);

    // 详情
    const sec = section(box, '详情');
    const dl = el('dl', 'acct-kv');
    const kv = (k, v) => {
      dl.appendChild(el('dt', null, k));
      dl.appendChild(el('dd', null, v == null || v === '' ? '—' : String(v)));
    };
    if (user) {
      kv('账号 ID', user.id);
      kv('用户名', user.username);
      kv('角色', ROLE_LABEL[user.role] || user.role);
      kv('创建时间', user.createdAt ? new Date(user.createdAt).toLocaleString('zh-CN', { hour12: false }) : '—');
      kv('状态', user.disabled ? '已停用' : '正常');
    } else if (multi) {
      kv('状态', '未登录');
      kv('说明', '登录后可查看账号详情');
    } else {
      kv('模式', '单机');
      kv('数据归属', '本机全部数据');
      kv('登录', '不需要');
    }
    sec.appendChild(dl);

    // 用量
    if (me && me.quota) {
      const qs = section(box, '今日用量');
      const q = me.quota;
      if (q.unlimited) {
        const row = el('div', 'acct-quota');
        row.appendChild(el('span', 'aq-label', '额度'));
        row.appendChild(el('span', 'aq-unlimited', '不限量'));
        qs.appendChild(row);
      } else {
        const today = q.today || {};
        const quota = q.quota || {};
        const bar = (label, used, limit, unit) => {
          if (limit == null) return;
          const u = Number(used) || 0;
          const pct = limit > 0 ? Math.min(100, Math.round((u / limit) * 100)) : 0;
          const row = el('div', 'acct-quota');
          row.appendChild(el('span', 'aq-label', label));
          const track = el('div', 'aq-bar');
          const fill = el('div', 'aq-fill');
          fill.style.width = pct + '%';
          if (pct >= 90) fill.classList.add('danger');
          else if (pct >= 70) fill.classList.add('warn');
          track.appendChild(fill);
          row.appendChild(track);
          row.appendChild(el('span', 'aq-num', `${u.toLocaleString()} / ${Number(limit).toLocaleString()}${unit || ''}`));
          qs.appendChild(row);
        };
        bar('模型调用', today.calls, quota.dailyModelCalls, ' 次');
        bar('Token', today.tokens, quota.dailyTokens, '');
        if (quota.dailyModelCalls == null && quota.dailyTokens == null) {
          const row = el('div', 'acct-quota');
          row.appendChild(el('span', 'aq-label', '今日'));
          row.appendChild(el('span', 'aq-num', `${(today.calls || 0).toLocaleString()} 次调用 · ${(today.tokens || 0).toLocaleString()} tokens`));
          qs.appendChild(row);
        }
      }
    }

    // 操作
    const acts = el('div', 'acct-actions');
    if (user) {
      const logout = el('button', 'btn btn-ghost btn-sm', '登出');
      logout.onclick = async () => {
        if (!confirm('确定登出？')) return;
        try { await af('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
        localStorage.removeItem('moss-token');
        window.dispatchEvent(new CustomEvent('moss:auth-changed'));
        window.Panels.drawer.close?.();
        setTimeout(() => location.reload(), 150);
      };
      acts.appendChild(logout);
    }
    if (window.Admin) {
      const adm = el('button', 'btn btn-ghost btn-sm', '后台管理');
      adm.onclick = () => { window.Panels.drawer.close?.(); window.Admin.open('overview'); };
      acts.appendChild(adm);
    }
    if (acts.children.length) box.appendChild(acts);
  }

  // ── 我的显示身份 ──
  function renderIdentity(box) {
    const id = identity();

    const card = el('div', 'acct-card');
    const av = el('div', 'acct-av');
    paintAvatar(av, id.userAvatar, '🙂');
    card.appendChild(av);
    const info = el('div', 'acct-info');
    info.appendChild(el('div', 'acct-n', id.userName || '你'));
    info.appendChild(el('div', 'acct-r', '界面显示名 · 与登录账号无关'));
    card.appendChild(info);
    box.appendChild(card);

    const sec = section(box, '说明',
      '这里的头像和名字只影响你在聊天界面上的显示，不改变登录账号。登录账号见「账号信息」。');

    const acts = el('div', 'acct-actions');
    const btn = el('button', 'btn btn-primary btn-sm', '打开身份外观设置');
    btn.onclick = () => {
      if (window.Panels && window.Panels.openIdentity) window.Panels.openIdentity();
      else alert('身份设置模块未加载');
    };
    acts.appendChild(btn);
    sec.appendChild(acts);

    const note = el('div', 'acct-hint', '支持 emoji、单个字符、图片 URL 或上传本地图片；还可设置气泡配色。');
    sec.appendChild(note);
  }

  // ── 密码与登录 ──
  function renderSecurity(box) {
    const user = me && me.user;
    const multi = me && me.mode === 'multi';

    if (!user) {
      const sec = section(box, multi ? '未登录' : '单机模式',
        multi
          ? '当前没有登录。登录后才能修改密码。'
          : '单机模式没有密码，本机访问无需登录。若要多人使用，可在后台开启多用户。');

      const acts = el('div', 'acct-actions');
      if (multi && window.Admin) {
        const b = el('button', 'btn btn-primary btn-sm', '去登录');
        b.onclick = () => { window.Panels.drawer.close?.(); window.Admin.login(); };
        acts.appendChild(b);
      }
      if (window.Admin) {
        const b2 = el('button', 'btn btn-ghost btn-sm', '账户管理');
        b2.onclick = () => { window.Panels.drawer.close?.(); window.Admin.open('accounts'); };
        acts.appendChild(b2);
      }
      sec.appendChild(acts);
      return;
    }

    // 修改密码
    const sec = section(box, '修改密码', '改密码后所有设备的登录态都会失效，需要重新登录。');

    const form = el('div', 'acct-form');
    const o1 = input('password', '当前密码');
    o1.autocomplete = 'current-password';
    const o2 = input('password', '新密码（至少 8 位）');
    o2.autocomplete = 'new-password';
    const o3 = input('password', '再输一次新密码');
    o3.autocomplete = 'new-password';

    field(form, '当前密码', o1);
    field(form, '新密码', o2, '至少 8 位');
    field(form, '确认新密码', o3);

    const err = el('div', 'acct-err');
    err.style.display = 'none';
    form.appendChild(err);

    const acts = el('div', 'acct-actions');
    const btn = el('button', 'btn btn-primary btn-sm', '修改密码');
    const showErr = (msg) => { err.textContent = msg; err.style.display = 'block'; };

    btn.onclick = async () => {
      err.style.display = 'none';
      if (!o1.value) return showErr('请输入当前密码');
      if (String(o2.value).length < 8) return showErr('新密码至少 8 位');
      if (o2.value !== o3.value) return showErr('两次输入的新密码不一致');
      btn.disabled = true;
      btn.textContent = '提交中…';
      try {
        const r = await af('/api/auth/password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ oldPassword: o1.value, newPassword: o2.value }),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || j.ok === false) throw new Error(j.error || '修改失败');
        localStorage.removeItem('moss-token');
        window.dispatchEvent(new CustomEvent('moss:auth-changed'));
        window.Panels.drawer.close?.();
        alert('密码已修改，请用新密码重新登录');
        setTimeout(() => location.reload(), 150);
      } catch (e) {
        showErr(e.message);
        btn.disabled = false;
        btn.textContent = '修改密码';
      }
    };
    acts.appendChild(btn);

    // 回车提交
    [o1, o2, o3].forEach((i) => {
      i.addEventListener('keydown', (e) => { if (e.key === 'Enter') btn.click(); });
    });

    sec.appendChild(form);
    sec.appendChild(acts);

    // 登录信息
    const sec2 = section(box, '当前登录');
    const dl = el('dl', 'acct-kv');
    const kv = (k, v) => {
      dl.appendChild(el('dt', null, k));
      dl.appendChild(el('dd', null, v == null || v === '' ? '—' : String(v)));
    };
    kv('用户名', user.username);
    kv('角色', ROLE_LABEL[user.role] || user.role);
    kv('登录有效期', '7 天（过期需重新登录）');
    sec2.appendChild(dl);

    const acts2 = el('div', 'acct-actions');
    const logout = el('button', 'btn btn-ghost btn-sm', '登出');
    logout.onclick = async () => {
      if (!confirm('确定登出？')) return;
      try { await af('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
      localStorage.removeItem('moss-token');
      window.dispatchEvent(new CustomEvent('moss:auth-changed'));
      window.Panels.drawer.close?.();
      setTimeout(() => location.reload(), 150);
    };
    acts2.appendChild(logout);
    sec2.appendChild(acts2);
  }

  // ───────── 初始化 ─────────
  function init() {
    const btn = $('btnAccount');
    if (btn) btn.onclick = () => open();

    refresh();

    window.addEventListener('moss:auth-changed', () => setTimeout(refresh, 200));
    window.addEventListener('storage', (e) => {
      if (e.key === 'moss-token') refresh();
    });

    let lastTok = (() => { try { return localStorage.getItem('moss-token') || ''; } catch { return ''; } })();
    setInterval(() => {
      let t = '';
      try { t = localStorage.getItem('moss-token') || ''; } catch { /* ignore */ }
      if (t !== lastTok) { lastTok = t; refresh(); }
    }, 1500);

    setInterval(refresh, 5 * 60 * 1000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.AccountCenter = { refresh, open, get state() { return me; } };
})();
