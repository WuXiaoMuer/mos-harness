'use strict';
/**
 * 账号中心
 *
 * 解决两个问题：
 *  1. 侧栏没有"当前登录的是谁"——多用户模式下完全看不出账号状态
 *  2. 身份设置（头像/名字）藏在设置抽屉里，和登录账号是两套东西
 *
 * 这里做：
 *  - 侧栏底部账号条：头像 + 用户名 + 角色，一眼看到当前是谁
 *  - 点击打开账号面板：账号信息、配额、身份外观、改密码、登出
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

  let me = null;      // { user, mode, quota }
  let loaded = false;

  // ───────── 头像 ─────────
  function identity() {
    try {
      const v = JSON.parse(localStorage.getItem('moss-chat-identity') || '{}');
      return { userName: v.userName || '你', userAvatar: v.userAvatar || '🙂' };
    } catch {
      return { userName: '你', userAvatar: '🙂' };
    }
  }

  /** 头像内容：图片 URL 或字符 */
  function paintAvatar(node, src, fallback) {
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

  /** 账号头像：优先用账号名首字，没登录就用身份设置里的 */
  function accountAvatar(user) {
    if (!user) {
      const id = identity();
      return id.userAvatar;
    }
    const name = String(user.username || '?');
    return name.slice(0, 1).toUpperCase();
  }

  // ───────── 侧栏账号条 ─────────
  async function refresh() {
    let st = null;
    try {
      const r = await af('/api/auth/status');
      st = await r.json();
    } catch { /* 网络问题就用单机态 */ }

    const multi = !!(st && st.enabled);
    const user = multi ? st.user : null;

    const btn = $('btnAccount');
    const av = $('saAvatar');
    const nm = $('saName');
    const rl = $('saRole');

    if (multi && !user) {
      // 多用户但还没登录
      if (av) av.textContent = '?';
      if (nm) nm.textContent = '未登录';
      if (rl) rl.textContent = '点击登录';
      if (btn) { btn.dataset.role = ''; btn.title = '点击登录'; }
      loaded = true;
      return;
    }

    if (multi && user) {
      if (av) paintAvatar(av, accountAvatar(user), '?');
      if (nm) nm.textContent = user.username;
      if (rl) rl.textContent = ROLE_LABEL[user.role] || user.role;
      if (btn) { btn.dataset.role = user.role || ''; btn.title = `${user.username} · ${ROLE_LABEL[user.role] || user.role}`; }
    } else {
      // 单机模式
      const id = identity();
      if (av) paintAvatar(av, id.userAvatar, '你');
      if (nm) nm.textContent = id.userName || '你';
      if (rl) rl.textContent = '单机模式';
      if (btn) { btn.dataset.role = ''; btn.title = '本机使用，无需登录'; }
    }
    loaded = true;
  }

  // ───────── 账号面板 ─────────
  async function open() {
    const P = window.Panels;
    if (!P || !P.drawer) return;

    // 拉最新状态
    try {
      const r = await af('/api/auth/me');
      const j = await r.json();
      if (j.ok) me = j;
    } catch { me = null; }
    if (!me) {
      try {
        const r = await af('/api/auth/status');
        const j = await r.json();
        me = { user: j.user, mode: j.mode, quota: null, enabled: j.enabled };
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

  // ── 账号信息 ──
  function renderAccount(box) {
    const user = me && me.user;
    const multi = me && me.mode === 'multi';

    // 头部卡片
    const card = el('div', 'acct-card');
    const av = el('div', 'acct-av');
    paintAvatar(av, accountAvatar(user), '?');
    card.appendChild(av);

    const info = el('div', 'acct-info');
    const n = el('div', 'acct-n');
    if (user) {
      n.textContent = user.username;
      const badge = el('span', 'acct-badge ' + (user.role || 'member'), ROLE_LABEL[user.role] || user.role);
      n.appendChild(badge);
    } else if (multi) {
      n.textContent = '未登录';
    } else {
      n.textContent = identity().userName || '你';
    }
    info.appendChild(n);
    info.appendChild(el('div', 'acct-r', multi ? '多用户模式' : '单机模式 · 无需登录'));
    card.appendChild(info);
    box.appendChild(card);

    // 详情
    const sec = el('div', 'acct-sec');
    sec.appendChild(el('div', 'acct-sec-title', '详情'));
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
    } else {
      kv('模式', '单机');
      kv('数据归属', '本机全部数据');
      kv('登录', '不需要');
    }
    sec.appendChild(dl);
    box.appendChild(sec);

    // 配额
    if (me && me.quota) {
      const q = me.quota;
      const qs = el('div', 'acct-sec');
      qs.appendChild(el('div', 'acct-sec-title', '今日用量'));
      if (q.unlimited) {
        const row = el('div', 'acct-quota');
        row.appendChild(el('span', null, '不限量'));
        qs.appendChild(row);
      } else {
        const today = q.today || {};
        const quota = q.quota || {};
        const bar = (label, used, limit) => {
          if (limit == null) return;
          const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
          const row = el('div', 'acct-quota');
          row.appendChild(el('span', null, label));
          const track = el('div', 'aq-bar');
          const fill = el('div', 'aq-fill');
          fill.style.width = pct + '%';
          if (pct >= 90) fill.style.background = 'var(--danger, #ff5a4d)';
          else if (pct >= 70) fill.style.background = 'var(--warn, #f2c062)';
          track.appendChild(fill);
          row.appendChild(track);
          row.appendChild(el('span', 'aq-num', `${used || 0} / ${limit}`));
          qs.appendChild(row);
        };
        bar('模型调用', today.calls, quota.dailyModelCalls);
        bar('Token', today.tokens, quota.dailyTokens);
        if (quota.dailyModelCalls == null && quota.dailyTokens == null) {
          const row = el('div', 'acct-quota');
          row.appendChild(el('span', null, `今日 ${today.calls || 0} 次调用 · ${(today.tokens || 0).toLocaleString()} tokens`));
          qs.appendChild(row);
        }
      }
      box.appendChild(qs);
    }

    // 操作
    const acts = el('div', 'acct-actions');
    if (user) {
      const logout = el('button', 'btn btn-ghost btn-sm', '登出');
      logout.onclick = async () => {
        if (!confirm('确定登出？')) return;
        try { await af('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
        localStorage.removeItem('moss-token');
        window.Panels.drawer.close?.();
        location.reload();
      };
      acts.appendChild(logout);
    }
    if (window.Admin) {
      const adm = el('button', 'btn btn-ghost btn-sm', '打开后台管理');
      adm.onclick = () => { window.Panels.drawer.close?.(); window.Admin.open('overview'); };
      acts.appendChild(adm);
    }
    if (acts.children.length) box.appendChild(acts);
  }

  // ── 我的显示身份 ──
  function renderIdentity(box) {
    const hint = el('div', 'm', '这里的头像和名字只影响你在界面上的显示，和登录账号无关。');
    hint.style.cssText = 'font-size:12px;color:var(--muted);margin-bottom:16px;line-height:1.7';
    box.appendChild(hint);

    // 复用已有的身份面板
    if (window.Panels && window.Panels.openIdentity) {
      const btn = el('button', 'btn btn-primary btn-sm', '打开身份外观设置');
      btn.onclick = () => window.Panels.openIdentity();
      box.appendChild(btn);
      const note = el('div', 'm', '头像支持 emoji、图片 URL 或上传本地图片；还可以设置气泡配色。');
      note.style.cssText = 'font-size:11.5px;color:var(--muted-dim);margin-top:12px;line-height:1.7';
      box.appendChild(note);
    } else {
      box.appendChild(el('div', 'm', '身份设置模块未加载'));
    }
  }

  // ── 密码与登录 ──
  function renderSecurity(box) {
    const user = me && me.user;
    if (!user) {
      box.appendChild(el('div', 'm', '单机模式没有密码。开启多用户后才有账号和登录。'));
      if (window.Admin) {
        const b = el('button', 'btn btn-primary btn-sm', '去开启多用户');
        b.style.marginTop = '14px';
        b.onclick = () => { window.Panels.drawer.close?.(); window.Admin.open('accounts'); };
        box.appendChild(b);
      }
      return;
    }

    box.appendChild(el('div', 'acct-sec-title', '修改密码'));
    const f = el('div');
    f.style.cssText = 'display:flex;flex-direction:column;gap:10px;max-width:340px';
    const o1 = el('input'); o1.type = 'password'; o1.placeholder = '当前密码'; o1.autocomplete = 'current-password';
    const o2 = el('input'); o2.type = 'password'; o2.placeholder = '新密码（≥8 位）'; o2.autocomplete = 'new-password';
    const o3 = el('input'); o3.type = 'password'; o3.placeholder = '再输一次'; o3.autocomplete = 'new-password';
    const btn = el('button', 'btn btn-primary btn-sm', '修改密码');
    btn.onclick = async () => {
      if (o2.value !== o3.value) return alert('两次输入的新密码不一致');
      if (String(o2.value).length < 8) return alert('新密码至少 8 位');
      try {
        const r = await af('/api/auth/password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ oldPassword: o1.value, newPassword: o2.value }),
        });
        const j = await r.json();
        if (!r.ok || j.ok === false) throw new Error(j.error || '修改失败');
        alert('密码已修改，请重新登录');
        localStorage.removeItem('moss-token');
        location.reload();
      } catch (e) {
        alert('修改失败：' + e.message);
      }
    };
    f.appendChild(o1); f.appendChild(o2); f.appendChild(o3); f.appendChild(btn);
    box.appendChild(f);

    const hint = el('div', 'm', '改密码后所有设备的登录态都会失效，需要重新登录。');
    hint.style.cssText = 'font-size:11.5px;color:var(--muted-dim);margin-top:14px;line-height:1.7';
    box.appendChild(hint);
  }

  // ───────── 初始化 ─────────
  function init() {
    const btn = $('btnAccount');
    if (btn) btn.onclick = () => open();

    refresh();

    // 登录 / 登出后刷新账号条。
    // 三条路径都要覆盖：
    //  1. 本标签页登录（admin.js 派发 moss:auth-changed）
    //  2. 其它标签页登录（storage 事件）
    //  3. 兜底：token 变了就刷新（登录框关闭时比对一次）
    window.addEventListener('moss:auth-changed', () => setTimeout(refresh, 200));

    window.addEventListener('storage', (e) => {
      if (e.key === 'moss-token') refresh();
    });

    let lastTok = (() => { try { return localStorage.getItem('moss-token') || ''; } catch { return ''; } })();
    setInterval(() => {
      let t = '';
      try { t = localStorage.getItem('moss-token') || ''; } catch { /* ignore */ }
      if (t !== lastTok) {
        lastTok = t;
        refresh();
      }
    }, 1500);

    // 定期轻量刷新（5 分钟），避免长时间开着页面后账号状态过期
    setInterval(refresh, 5 * 60 * 1000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.AccountCenter = { refresh, open, get state() { return me; } };
})();
