'use strict';
/**
 * 权限选择器 + 思考强度拖拽滑块
 * 挂到 window.Widgets
 */
(function () {
  const el = (t, c, x) => {
    const e = document.createElement(t);
    if (c) e.className = c;
    if (x != null) e.textContent = x;
    return e;
  };
  const ic = (n, s = 13) => (window.Icons ? window.Icons.icon(n, s) : '');

  // ───────────────────────── 权限选择器 ─────────────────────────
  const PERM_LEVELS = [
    {
      id: 'readonly',
      name: '仅可查看',
      desc: '不允许修改任何文件',
      icon: 'lock',
      cls: 'readonly',
      apply: { enabled: true, fs: { read: true, write: false, list: true }, shell: { enabled: false } },
    },
    {
      id: 'workspace',
      name: '工作区内修改',
      desc: '限制在工作目录内读写',
      icon: 'shield',
      cls: 'workspace',
      apply: { enabled: true, fs: { read: true, write: true, list: true }, shell: { enabled: false } },
    },
    {
      id: 'full',
      name: '完全权限',
      desc: '含命令执行，谨慎使用',
      icon: 'gavel',
      cls: 'full',
      apply: { enabled: true, fs: { read: true, write: true, list: true }, shell: { enabled: true } },
    },
  ];

  let currentLevel = 'workspace';
  let permMenu = null;

  async function loadPermLevel() {
    try {
      const r = await (window.authFetch || fetch)('/api/permissions');
      const j = await r.json();
      const p = j.permissions || {};
      if (!p.enabled) return 'readonly';
      if (p.shell?.enabled) return 'full';
      if (p.fs?.write) return 'workspace';
      return 'readonly';
    } catch {
      return 'workspace';
    }
  }

  async function applyLevel(id) {
    const lv = PERM_LEVELS.find((x) => x.id === id);
    if (!lv) return;
    currentLevel = id;
    try {
      await (window.authFetch || fetch)('/api/permissions', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(lv.apply),
      });
      window.Notify?.toast(`权限已切换为「${lv.name}」`, { type: id === 'full' ? 'warn' : 'ok', duration: 2200 });
    } catch (e) {
      window.Notify?.toast('权限切换失败：' + e.message, { type: 'err' });
    }
    renderPermBtn(document.getElementById('permHost'));
  }

  function renderPermBtn(host) {
    if (!host) return;
    host.innerHTML = '';
    const lv = PERM_LEVELS.find((x) => x.id === currentLevel) || PERM_LEVELS[1];

    const wrap = el('div', 'perm-select');
    const btn = el('button', 'perm-btn ' + lv.cls);
    btn.title = `当前权限：${lv.name}\n${lv.desc}`;
    btn.innerHTML = ic(lv.icon, 13);
    btn.appendChild(el('span', null, lv.name));
    btn.appendChild(el('span', 'pb-caret', '▾'));

    btn.onclick = (e) => {
      e.stopPropagation();
      togglePermMenu(btn);
    };
    wrap.appendChild(btn);
    host.appendChild(wrap);
  }

  function togglePermMenu(anchor) {
    if (permMenu) {
      permMenu.remove();
      permMenu = null;
      return;
    }
    const menu = el('div', 'perm-menu');
    for (const lv of PERM_LEVELS) {
      const item = el('div', 'perm-item' + (lv.id === currentLevel ? ' active' : ''));
      item.innerHTML = ic(lv.icon, 14);
      const nameWrap = el('div', 'pi-name');
      nameWrap.appendChild(el('span', null, lv.name));
      nameWrap.appendChild(el('span', 'pi-desc', lv.desc));
      item.appendChild(nameWrap);
      item.appendChild(el('span', 'pi-check', '✓'));
      item.onclick = () => {
        menu.remove();
        permMenu = null;
        applyLevel(lv.id);
      };
      menu.appendChild(item);
    }

    const r = anchor.getBoundingClientRect();
    menu.style.left = Math.max(8, r.left) + 'px';
    menu.style.bottom = window.innerHeight - r.top + 6 + 'px';
    document.body.appendChild(menu);
    permMenu = menu;

    const close = (ev) => {
      if (menu.contains(ev.target) || ev.target === anchor) return;
      menu.remove();
      permMenu = null;
      document.removeEventListener('mousedown', close);
    };
    setTimeout(() => document.addEventListener('mousedown', close), 0);
  }

  // ───────────────────────── 思考强度滑块 ─────────────────────────
  const EFFORT_LEVELS = [
    { id: 'none', label: '关闭', pct: 0, cls: 'lv-none' },
    { id: 'low', label: '低', pct: 33, cls: 'lv-low' },
    { id: 'medium', label: '中', pct: 66, cls: 'lv-medium' },
    { id: 'high', label: '高', pct: 100, cls: 'lv-high' },
  ];

  function effortFromValue(v) {
    if (!v || v === 'none') return 0;
    if (v === 'low') return 1;
    if (v === 'medium') return 2;
    return 3;
  }

  /**
   * 构建拖拽滑块
   * @param {string} value  none|low|medium|high|default
   * @param {function} onChange (newValue) => void
   */
  function buildEffortSlider(value, onChange) {
    let idx = value === 'default' ? 2 : effortFromValue(value);
    const wrap = el('div', 'effort-widget');

    const track = el('div', 'effort-track ' + EFFORT_LEVELS[idx].cls);
    const rail = el('div', 'effort-rail');
    const fill = el('div', 'effort-fill');
    rail.appendChild(fill);
    track.appendChild(rail);

    const knob = el('div', 'effort-knob');
    track.appendChild(knob);

    const label = el('div', 'effort-label', EFFORT_LEVELS[idx].label);

    const setIdx = (i, fire = true) => {
      idx = Math.max(0, Math.min(3, i));
      const lv = EFFORT_LEVELS[idx];
      fill.style.width = lv.pct + '%';
      knob.style.left = Math.max(4, Math.min(96, lv.pct)) + '%';
      track.className = 'effort-track ' + lv.cls;
      label.textContent = lv.label;
      track.title = `思考强度：${lv.label}`;
      if (fire) onChange?.(lv.id);
    };

    setIdx(idx, false);

    // 点击定位
    const posToIdx = (clientX) => {
      const r = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
      return Math.round(ratio * 3);
    };

    let dragging = false;
    track.onmousedown = (e) => {
      dragging = true;
      track.classList.add('dragging');
      setIdx(posToIdx(e.clientX));
      e.preventDefault();
    };
    const onMove = (e) => {
      if (!dragging) return;
      setIdx(posToIdx(e.clientX));
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      track.classList.remove('dragging');
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);

    // 键盘可达
    track.tabIndex = 0;
    track.onkeydown = (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
        setIdx(idx - 1);
        e.preventDefault();
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
        setIdx(idx + 1);
        e.preventDefault();
      }
    };

    wrap.appendChild(track);
    wrap.appendChild(label);
    wrap.setValue = (v) => setIdx(v === 'default' ? 2 : effortFromValue(v), false);
    wrap.getValue = () => EFFORT_LEVELS[idx].id;
    return wrap;
  }

  // ───────────────────────── 初始化 ─────────────────────────
  async function init() {
    currentLevel = await loadPermLevel();
    const host = document.getElementById('permHost');
    if (host) renderPermBtn(host);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(init, 600));
  else setTimeout(init, 600);

  window.Widgets = {
    buildEffortSlider,
    renderPermBtn,
    loadPermLevel,
    applyLevel,
    PERM_LEVELS,
    EFFORT_LEVELS,
  };
})();
