'use strict';
/**
 * 外观系统（原主题系统升级版）
 *
 * - 10 套内置主题，默认「魔思 · 墨黑」
 * - 强调色、圆角、内容宽度、气泡风格、字体、字号、密度
 * - 背景：内置极光 / 网格 / 渐变，或自定义图片
 * - 自定义 CSS、减少动效
 * - 本地 localStorage 即时生效，同时同步到服务端 settings.ui，换浏览器也一致
 * - 桌面端侧栏可折叠（Ctrl+B），Ctrl+, 打开外观面板
 */
(function () {
  const STORAGE_KEY = 'moss-chat-theme';
  const SIDEBAR_KEY = 'mos-sidebar';
  const $ = (id) => document.getElementById(id);
  const el = (t, c, x) => {
    const e = document.createElement(t);
    if (c) e.className = c;
    if (x != null) e.textContent = x;
    return e;
  };

  const PRESETS = [
    { id: 'mos-slate', name: '魔思 · 墨黑', color: '#7c9cff', dark: true, desc: '默认 · 克制的深灰蓝，久看不累', sw: ['#0b0d12', '#151a23', '#7c9cff', '#b08cff'] },
    { id: 'moss-light', name: '魔思 · 浅色', color: '#2563eb', dark: false, desc: '明亮干净，适合白天', sw: ['#f7f8fa', '#ffffff', '#2563eb', '#7c3aed'] },
    { id: 'mos-oled', name: 'OLED 纯黑', color: '#3ecf8e', dark: true, desc: '纯黑底、薄荷绿，对比最强', sw: ['#000000', '#131418', '#3ecf8e', '#b08cff'] },
    { id: 'mos-dark', name: '魔思 深色', color: '#4f8cff', dark: true, desc: '经典蓝 + 紫罗兰点缀', sw: ['#0d0f14', '#181c25', '#4f8cff', '#a86bff'] },
    { id: 'nordic-dark', name: '极夜蓝', color: '#5eb3d6', dark: true, desc: '冷调深空', sw: ['#0f1419', '#1a222c', '#5eb3d6', '#a86bff'] },
    { id: 'lavender-light', name: '柔和紫', color: '#7c3aed', dark: false, desc: '淡雅紫色', sw: ['#faf9ff', '#ffffff', '#7c3aed', '#ec4899'] },
    { id: 'forest-dark', name: '森林绿', color: '#3ecf8e', dark: true, desc: '深林绿意', sw: ['#0a120e', '#122019', '#3ecf8e', '#a86bff'] },
    { id: 'warm-light', name: '暖灰米', color: '#b45309', dark: false, desc: '纸质阅读感', sw: ['#faf6ef', '#ffffff', '#b45309', '#78716c'] },
    { id: 'moss-uee', name: '领航员 · UEE', color: '#e8a33d', dark: true, desc: '琥珀仪表 / 机械缝隙 / 硬核', sw: ['#070a0d', '#10171d', '#e8a33d', '#5cc8ff'] },
    { id: 'mos-forge', name: '铁砧 · 重工', color: '#ff8a1f', dark: true, desc: '枪灰钢板 / 警示琥珀 / 棱角切角 / 铆钉刻度', sw: ['#0c0e10', '#1a1e22', '#ff8a1f', '#6fd3e8'] },
  ];

  const FONT_STACKS = {
    system: { label: '系统默认', css: `-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans SC', sans-serif` },
    hei: { label: '黑体优先', css: `'PingFang SC', 'HarmonyOS Sans SC', 'MiSans', 'Source Han Sans SC', 'Noto Sans CJK SC', 'Microsoft YaHei', 'Segoe UI', sans-serif` },
    mono: { label: '等宽风格', css: `'JetBrains Mono', 'Cascadia Code', 'SF Mono', Consolas, 'Microsoft YaHei', monospace` },
  };

  const WALLS = [
    { v: 'none', label: '无' },
    { v: 'aurora', label: '极光' },
    { v: 'grid', label: '网格' },
    { v: 'mesh', label: '渐变' },
  ];

  const DEFAULTS = {
    theme: 'mos-slate',
    customAccent: '',
    autoDark: false,
    radius: 'standard',     // sharp | standard | round
    bubble: 'bubble',       // bubble | flat
    width: 'standard',      // narrow | standard | wide | full
    fontFamily: 'system',
    reduceMotion: false,
    wallpaper: 'none',      // none | aurora | grid | mesh | 图片 URL
    wallpaperDim: 0.55,
    customCss: '',
  };

  const state = Object.assign({}, DEFAULTS);

  function load() {
    try {
      Object.assign(state, JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'));
    } catch {}
  }

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {}
  }

  // ───────── 颜色工具 ─────────
  function hexToRgb(hex) {
    const h = String(hex).replace('#', '');
    const v = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
  }
  function rgbToHex(r, g, b) {
    const f = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    return '#' + f(r) + f(g) + f(b);
  }
  function mix(a, b, t) {
    const x = hexToRgb(a);
    const y = hexToRgb(b);
    return rgbToHex(x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t);
  }
  const lighten = (h, t) => mix(h, '#ffffff', t);
  const darken = (h, t) => mix(h, '#000000', t);
  const rgba = (h, a) => {
    const [r, g, b] = hexToRgb(h);
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  };

  function validWallpaper(v) {
    if (!v) return 'none';
    if (WALLS.some((w) => w.v === v)) return v;
    if (/^https?:\/\//i.test(v) || /^data:image\//i.test(v)) return v;
    return 'none';
  }

  /** 把外部来源（服务端 / 导入的 JSON）的外观字段清洗到合法取值 */
  function sanitize(obj) {
    const o = {};
    if (PRESETS.some((p) => p.id === obj.theme)) o.theme = obj.theme;
    if (typeof obj.customAccent === 'string' && /^#[0-9a-f]{3,8}$/i.test(obj.customAccent)) o.customAccent = obj.customAccent;
    if (['sharp', 'standard', 'round'].includes(obj.radius)) o.radius = obj.radius;
    if (['bubble', 'flat'].includes(obj.bubble)) o.bubble = obj.bubble;
    if (['narrow', 'standard', 'wide', 'full'].includes(obj.width)) o.width = obj.width;
    if (FONT_STACKS[obj.fontFamily]) o.fontFamily = obj.fontFamily;
    if (typeof obj.reduceMotion === 'boolean') o.reduceMotion = obj.reduceMotion;
    if (typeof obj.wallpaper === 'string') o.wallpaper = validWallpaper(obj.wallpaper);
    if (obj.wallpaperDim != null && Number.isFinite(Number(obj.wallpaperDim))) o.wallpaperDim = Math.max(0, Math.min(1, Number(obj.wallpaperDim)));
    if (typeof obj.customCss === 'string') o.customCss = obj.customCss;
    if (typeof obj.autoDark === 'boolean') o.autoDark = obj.autoDark;
    return o;
  }

  // ───────── 应用 ─────────
  function apply() {
    const root = document.documentElement;
    const body = document.body;
    if (!body) return;
    const preset = PRESETS.find((p) => p.id === state.theme) || PRESETS[0];

    root.setAttribute('data-theme', preset.id);
    root.setAttribute('data-radius', state.radius || 'standard');
    root.setAttribute('data-bubble', state.bubble || 'bubble');
    root.setAttribute('data-width', state.width || 'standard');

    // 强调色覆盖
    if (/^#[0-9a-f]{3,8}$/i.test(state.customAccent || '')) {
      const c = state.customAccent;
      const isDark = preset.dark;
      root.style.setProperty('--accent', c);
      root.style.setProperty('--accent-2', lighten(c, 0.18));
      root.style.setProperty('--accent-dim', rgba(c, 0.14));
      root.style.setProperty(
        '--user-bubble',
        `linear-gradient(135deg, ${isDark ? darken(c, 0.42) : c}, ${isDark ? darken(c, 0.3) : lighten(c, 0.12)})`
      );
      root.style.setProperty('--user-bubble-border', isDark ? darken(c, 0.22) : darken(c, 0.08));
    } else {
      for (const k of ['--accent', '--accent-2', '--accent-dim', '--user-bubble', '--user-bubble-border']) {
        root.style.removeProperty(k);
      }
    }

    // 字体
    const font = FONT_STACKS[state.fontFamily] || FONT_STACKS.system;
    root.style.setProperty('--font-ui', font.css);

    // 背景
    const wall = validWallpaper(state.wallpaper);
    const builtin = WALLS.some((w) => w.v === wall) && wall !== 'none';
    if (builtin) {
      body.dataset.wall = wall;
      body.style.removeProperty('--wallpaper');
      body.style.removeProperty('--wallpaper-opacity');
      body.classList.add('has-wallpaper');
    } else if (wall !== 'none') {
      body.dataset.wall = 'custom';
      body.style.setProperty('--wallpaper', `url("${wall.replace(/"/g, '%22')}")`);
      const dim = Math.max(0, Math.min(1, Number(state.wallpaperDim ?? 0.55)));
      body.style.setProperty('--wallpaper-opacity', String(dim));
      body.classList.add('has-wallpaper');
    } else {
      delete body.dataset.wall;
      body.style.removeProperty('--wallpaper');
      body.style.removeProperty('--wallpaper-opacity');
      body.classList.remove('has-wallpaper');
    }

    body.classList.toggle('reduce-motion', !!state.reduceMotion);
    body.classList.toggle('theme-dark', !!preset.dark);
    body.classList.toggle('theme-light', !preset.dark);

    // 自定义 CSS
    let st = $('userCss');
    if (!st) {
      st = el('style');
      st.id = 'userCss';
      document.head.appendChild(st);
    }
    st.textContent = state.customCss || '';

    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = preset.dark ? '#0b0d12' : '#f7f8fa';
  }

  // ───────── 服务端同步 ─────────
  let syncTimer = 0;
  function syncServer() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      (window.authFetch || fetch)('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ui: {
            theme: state.theme,
            accent: state.customAccent,
            radius: state.radius,
            bubble: state.bubble,
            width: state.width,
            fontFamily: state.fontFamily,
            reduceMotion: state.reduceMotion,
            wallpaper: state.wallpaper,
            wallpaperDim: state.wallpaperDim,
            customCss: state.customCss,
          },
        }),
      }).catch(() => {});
    }, 400);
  }

  /** 写入服务端 settings.ui 的任意字段（字号、密度等由设置页共用的项） */
  async function saveUi(patch) {
    applyUiValues(patch);
    try {
      const r = await (window.authFetch || fetch)('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ui: patch }),
      });
      const j = await r.json().catch(() => ({}));
      return j.settings;
    } catch {
      return null;
    }
  }

  /** 应用字号 / 密度等服务端字段 */
  function applyUiValues(ui) {
    if (!ui) return;
    const body = document.body;
    if (!body) return;
    if (ui.fontSize) {
      body.style.setProperty('--msg-font-size', ui.fontSize + 'px');
      document.documentElement.style.setProperty('--user-font-size', ui.fontSize + 'px');
    }
    body.classList.toggle('compact', !!ui.compact);
  }

  /** 启动时从服务端设置恢复外观（服务端是跨浏览器的同步点） */
  function applyAll(ui) {
    if (!ui) return;
    // 服务端字段名叫 accent，本地叫 customAccent
    const o = sanitize({ ...ui, customAccent: ui.customAccent ?? ui.accent });
    // 服务端没存过的键（老版本 settings.json）不动本地值
    for (const k of Object.keys(o)) state[k] = o[k];
    save();
    apply();
    applyUiValues(ui);
  }

  function commit() {
    save();
    apply();
    syncServer();
  }

  function setTheme(id) {
    if (!PRESETS.some((p) => p.id === id)) return;
    state.theme = id;
    state.autoDark = false;
    commit();
  }

  function setAccent(hex) {
    state.customAccent = hex || '';
    commit();
  }

  function followSystem() {
    const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    state.theme = dark ? 'mos-slate' : 'moss-light';
    state.autoDark = true;
    commit();
    watchSystem();
  }

  /**
   * 跟随系统深浅：真正注册监听器。
   * 之前只记录了 autoDark=true，却没监听变化，
   * 导致系统切到深色时页面纹丝不动 —— 开关形同虚设。
   */
  let sysWatcher = null;
  function watchSystem() {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (sysWatcher) {
      // 已挂过就不再重复注册
      return;
    }
    sysWatcher = (e) => {
      if (!state.autoDark) return;
      state.theme = e.matches ? 'mos-slate' : 'moss-light';
      save();
      apply();
    };
    if (mq.addEventListener) mq.addEventListener('change', sysWatcher);
    else if (mq.addListener) mq.addListener(sysWatcher);   // 老浏览器
  }

  function unwatchSystem() {
    if (!sysWatcher) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (mq.removeEventListener) mq.removeEventListener('change', sysWatcher);
    else if (mq.removeListener) mq.removeListener(sysWatcher);
    sysWatcher = null;
  }

  /** 关闭跟随时停掉监听 */
  function stopFollowSystem() {
    state.autoDark = false;
    unwatchSystem();
    commit();
  }

  function resetAll() {
    Object.assign(state, DEFAULTS);
    commit();
  }

  // ───────── 侧栏折叠 ─────────
  function setSidebarCollapsed(v) {
    document.body.classList.toggle('sidebar-collapsed', !!v);
    try {
      localStorage.setItem(SIDEBAR_KEY, v ? '1' : '0');
    } catch {}
  }
  const isSidebarCollapsed = () => document.body.classList.contains('sidebar-collapsed');

  // ───────── 面板控件 ─────────
  function section(box, title, desc) {
    const s = el('div', 'ap-sec');
    s.appendChild(el('div', 'ap-sec-title', title));
    if (desc) s.appendChild(el('div', 'ap-sec-desc', desc));
    box.appendChild(s);
    return s;
  }

  function seg(parent, options, get, set) {
    const wrap = el('div', 'ap-seg');
    const sync = () => {
      [...wrap.children].forEach((b, i) => b.classList.toggle('active', options[i].v === get()));
    };
    for (const o of options) {
      const b = el('button', null, o.label);
      b.onclick = () => {
        set(o.v);
        sync();
      };
      wrap.appendChild(b);
    }
    sync();
    parent.appendChild(wrap);
    return wrap;
  }

  function row(parent, title, desc) {
    const r = el('div', 'ap-row');
    const g = el('div', 'ap-grow');
    g.appendChild(el('div', 't', title));
    if (desc) g.appendChild(el('div', 'd', desc));
    r.appendChild(g);
    parent.appendChild(r);
    return r;
  }

  function switchCtl(parent, title, desc, get, set) {
    const r = row(parent, title, desc);
    const sw = el('div', 'ap-switch' + (get() ? ' on' : ''));
    sw.onclick = () => {
      set(!get());
      sw.classList.toggle('on', !!get());
    };
    r.appendChild(sw);
    return r;
  }

  function slider(parent, title, desc, min, max, step, get, set, fmt) {
    const r = row(parent, title, desc);
    const input = el('input');
    input.type = 'range';
    input.min = min;
    input.max = max;
    input.step = step;
    input.value = get();
    const val = el('span', 'ap-val', (fmt || String)(get()));
    input.oninput = () => {
      set(Number(input.value));
      val.textContent = (fmt || String)(Number(input.value));
    };
    r.appendChild(input);
    r.appendChild(val);
    return r;
  }

  function textField(parent, label, value, placeholder, onchange, type) {
    const f = el('div', 'ap-field');
    f.appendChild(el('label', null, label));
    const i = el('input');
    i.type = type || 'text';
    i.value = value || '';
    i.placeholder = placeholder || '';
    i.onchange = () => onchange(i.value.trim());
    f.appendChild(i);
    parent.appendChild(f);
    return i;
  }

  // ───────── 外观面板 ─────────
  function openThemePanel(initialTab) {
    const P = window.Panels;
    if (!P || !P.drawer) {
      const idx = PRESETS.findIndex((p) => p.id === state.theme);
      setTheme(PRESETS[(idx + 1) % PRESETS.length].id);
      return;
    }

    const render = (key, box) => {
      box.innerHTML = '';

      if (key === 'theme') {
        const s = section(box, '主题', '选一套配色。所有颜色都走变量，后面的强调色 / 圆角 / 背景可以继续叠加。');
        const grid = el('div', 'ap-grid');
        for (const p of PRESETS) {
          const card = el('div', 'ap-card' + (state.theme === p.id ? ' active' : ''));
          const sw = el('div', 'ap-sw');
          for (const c of p.sw) sw.appendChild(el('i')).style.background = c;
          card.appendChild(sw);
          card.appendChild(el('div', 'ap-card-name', p.name));
          card.appendChild(el('div', 'ap-card-desc', p.desc));
          card.onclick = () => {
            setTheme(p.id);
            render(key, box);
          };
          grid.appendChild(card);
        }
        s.appendChild(grid);

        const s2 = section(box, '深浅');
        switchCtl(s2, '跟随系统深浅', '系统切换深色 / 浅色时自动换主题', () => state.autoDark, (v) => {
          if (v) followSystem();
          else stopFollowSystem();
        });
      }

      if (key === 'color') {
        const s = section(box, '强调色', '作用于按钮、链接、高亮和用户气泡。');
        const chips = el('div', 'ap-chips');
        const colors = ['#7c9cff', '#2563eb', '#06b6d4', '#3ecf8e', '#e9b949', '#f97316', '#ef4444', '#ec4899', '#a855f7', '#8b8fa3'];
        const auto = el('button', 'ap-chip auto' + (!state.customAccent ? ' active' : ''), '跟随主题');
        auto.onclick = () => {
          setAccent('');
          render(key, box);
        };
        chips.appendChild(auto);
        for (const c of colors) {
          const b = el('div', 'ap-chip' + ((state.customAccent || '').toLowerCase() === c ? ' active' : ''));
          b.style.background = c;
          b.title = c;
          b.onclick = () => {
            setAccent(c);
            render(key, box);
          };
          chips.appendChild(b);
        }
        s.appendChild(chips);

        const f = el('div', 'ap-field');
        f.appendChild(el('label', null, '自定义色值'));
        const cr = el('div', 'ap-color-row');
        const picker = el('input');
        picker.type = 'color';
        picker.value = /^#[0-9a-f]{6}$/i.test(state.customAccent || '') ? state.customAccent : '#7c9cff';
        const text = el('input');
        text.type = 'text';
        text.value = state.customAccent || '';
        text.placeholder = '#7c9cff，留空跟随主题';
        picker.oninput = () => {
          text.value = picker.value;
          setAccent(picker.value);
        };
        text.onchange = () => {
          const v = text.value.trim();
          if (!v) {
            setAccent('');
          } else if (/^#[0-9a-f]{6}$/i.test(v)) {
            picker.value = v;
            setAccent(v);
          } else {
            text.value = state.customAccent || '';
          }
          render(key, box);
        };
        cr.appendChild(picker);
        cr.appendChild(text);
        f.appendChild(cr);
        s.appendChild(f);
      }

      if (key === 'layout') {
        const s = section(box, '形状');
        const r1 = row(s, '圆角', '按钮、卡片、气泡的整体圆度');
        seg(r1, [{ v: 'sharp', label: '直角' }, { v: 'standard', label: '标准' }, { v: 'round', label: '圆润' }], () => state.radius, (v) => {
          state.radius = v;
          commit();
        });
        const r2 = row(s, '气泡风格', '「文档」模式下 AI 回复不套气泡，像正文一样铺开');
        seg(r2, [{ v: 'bubble', label: '气泡' }, { v: 'flat', label: '文档' }], () => state.bubble, (v) => {
          state.bubble = v;
          commit();
        });

        const s2 = section(box, '尺寸');
        const r3 = row(s2, '内容宽度', '消息与输入区的最大宽度');
        seg(r3, [{ v: 'narrow', label: '窄' }, { v: 'standard', label: '标准' }, { v: 'wide', label: '宽' }, { v: 'full', label: '铺满' }], () => state.width, (v) => {
          state.width = v;
          commit();
        });
        const r4 = row(s2, '密度', '紧凑模式减小气泡内边距和消息间距');
        const compactNow = () => !!window.App?.getState?.()?.settings?.ui?.compact || document.body.classList.contains('compact');
        seg(r4, [{ v: 'cozy', label: '舒适' }, { v: 'compact', label: '紧凑' }], () => (document.body.classList.contains('compact') ? 'compact' : 'cozy'), (v) => {
          document.body.classList.toggle('compact', v === 'compact');
          if (window.App?.getState?.()?.settings?.ui) window.App.getState().settings.ui.compact = v === 'compact';
          saveUi({ compact: v === 'compact' });
        });
      }

      if (key === 'font') {
        const s = section(box, '字体', '只使用本机已安装的字体，不联网加载。');
        const r = row(s, '字体族');
        seg(r, Object.entries(FONT_STACKS).map(([v, f]) => ({ v, label: f.label })), () => state.fontFamily, (v) => {
          state.fontFamily = v;
          commit();
        });
        const s2 = section(box, '字号');
        const fs = () => Number(window.App?.getState?.()?.settings?.ui?.fontSize) || parseFloat(getComputedStyle(document.body).getPropertyValue('--msg-font-size')) || 14;
        slider(s2, '正文字号', '消息气泡里的文字大小', 12, 20, 1, fs, (v) => {
          document.body.style.setProperty('--msg-font-size', v + 'px');
          if (window.App?.getState?.()?.settings?.ui) window.App.getState().settings.ui.fontSize = v;
          saveUi({ fontSize: v });
        }, (v) => v + 'px');
      }

      if (key === 'wall') {
        const s = section(box, '背景', '内置背景随主题变色；也可以用一张网络图片。设置后侧栏和输入区会变成半透明玻璃。');
        const r = row(s, '内置背景');
        seg(r, WALLS, () => (WALLS.some((w) => w.v === state.wallpaper) ? state.wallpaper : 'custom'), (v) => {
          state.wallpaper = v;
          commit();
          render(key, box);
        });
        const isCustom = !WALLS.some((w) => w.v === state.wallpaper);
        textField(s, '自定义图片地址（https:// 或 data:image/）', isCustom ? state.wallpaper : '', 'https://example.com/bg.jpg', (v) => {
          state.wallpaper = v ? validWallpaper(v) : 'none';
          commit();
          render(key, box);
        }, 'url');
        const isCustomNow = () => !WALLS.some((w) => w.v === state.wallpaper) && state.wallpaper !== 'none';
        slider(s, '背景强度', '越大背景越明显，越小越接近纯色', 0, 1, 0.05, () => (isCustomNow() ? state.wallpaperDim : 0.55), (v) => {
          state.wallpaperDim = v;
          if (isCustomNow()) commit();
        }, (v) => Math.round(v * 100) + '%');
      }

      if (key === 'advanced') {
        const s = section(box, '动效');
        switchCtl(s, '减少动画', '关闭入场、过渡和流式模糊等动效', () => state.reduceMotion, (v) => {
          state.reduceMotion = v;
          commit();
        });

        const s2 = section(box, '自定义 CSS', '直接写在最后的样式层，可以覆盖任何选择器。改动即时生效。');
        const f = el('div', 'ap-field');
        f.appendChild(el('label', null, 'CSS'));
        const ta = el('textarea');
        ta.value = state.customCss || '';
        ta.placeholder = "/* 例：把用户气泡改成绿色 */\n.msg.user .bubble { background: #1f7a5a !important; }";
        ta.spellcheck = false;
        let t = 0;
        ta.oninput = () => {
          clearTimeout(t);
          t = setTimeout(() => {
            state.customCss = ta.value;
            commit();
          }, 350);
        };
        f.appendChild(ta);
        s2.appendChild(f);

        const s3 = section(box, '导入 / 导出', '把整套外观复制出来，粘到另一台机器即可复用。');
        const btns = el('div', 'ap-btns');
        const bExport = el('button', 'btn', '复制外观配置');
        bExport.onclick = async () => {
          const json = JSON.stringify(state, null, 2);
          try {
            await navigator.clipboard.writeText(json);
            bExport.textContent = '已复制 ✓';
          } catch {
            window.prompt('复制下面的内容', json);
          }
          setTimeout(() => (bExport.textContent = '复制外观配置'), 1500);
        };
        const bReset = el('button', 'btn btn-danger', '恢复默认外观');
        bReset.onclick = () => {
          resetAll();
          render(key, box);
        };
        btns.appendChild(bExport);
        btns.appendChild(bReset);
        s3.appendChild(btns);

        const f2 = el('div', 'ap-field');
        f2.appendChild(el('label', null, '粘贴外观配置并应用'));
        const ta2 = el('textarea', 'sm');
        ta2.placeholder = '{"theme":"mos-slate","radius":"round",...}';
        ta2.spellcheck = false;
        f2.appendChild(ta2);
        const bImport = el('button', 'btn btn-primary', '应用');
        bImport.onclick = () => {
          try {
            const obj = JSON.parse(ta2.value);
            const o = sanitize(obj);
            if (!Object.keys(o).length) throw new Error('里面没有可识别的外观字段');
            Object.assign(state, o);
            commit();
            render(key, box);
          } catch (e) {
            alert('JSON 解析失败：' + e.message);
          }
        };
        f2.appendChild(bImport);
        s3.appendChild(f2);
      }

      if (key === 'preview') {
        const s = section(box, '预览', '当前外观在对话里的实际效果。');
        const demo = el('div', 'ap-preview');

        const msg = (isUser, name, text) => {
          const r = el('div', 'ap-pv-msg' + (isUser ? ' user' : ''));
          r.appendChild(el('div', 'ap-pv-av', isUser ? '你' : 'M'));
          r.appendChild(el('div', 'ap-pv-bub', text));
          demo.appendChild(r);
        };
        msg(true, '你', '用一段话介绍 MOS 魔思的 Harness。');
        msg(false, '魔思', 'MOS 魔思把目标拆成任务图，依赖满足的节点并行执行，节点内部跑 ReAct 工具循环，输出经过校验再汇总。');

        const cards = el('div', 'ap-pv-cards');
        for (const [t, d] of [['任务图执行器', '规划 → 并行 → 校验 → 汇总'], ['知识库 / 记忆', '自动检索并注入上下文']]) {
          const c = el('div', 'ap-pv-card');
          c.appendChild(el('b', null, t));
          c.appendChild(document.createTextNode(d));
          cards.appendChild(c);
        }
        demo.appendChild(cards);

        const ctl = el('div', 'ap-pv-ctl');
        for (const [cls, txt] of [['btn btn-primary', '主要按钮'], ['btn', '普通按钮'], ['btn btn-danger', '危险按钮']]) {
          ctl.appendChild(el('button', cls, txt));
        }
        demo.appendChild(ctl);

        const chips = el('div', 'ap-pv-chips msg-status');
        for (const [cls, txt] of [['chip', '↑120 ↓45'], ['chip ok', '缓存 60%'], ['chip warn', '省略 3 条']]) {
          chips.appendChild(el('span', cls, txt));
        }
        demo.appendChild(chips);

        const inp = el('div', 'ap-pv-input');
        inp.appendChild(el('span', null, '输入消息，Enter 发送'));
        inp.appendChild(el('button', 'btn btn-primary', '发送'));
        demo.appendChild(inp);

        s.appendChild(demo);
      }
    };

    P.drawer.open(
      '外观',
      [
        { key: 'theme', label: '主题' },
        { key: 'color', label: '颜色' },
        { key: 'layout', label: '布局' },
        { key: 'font', label: '字体' },
        { key: 'wall', label: '背景' },
        { key: 'advanced', label: '高级' },
        { key: 'preview', label: '预览' },
      ],
      initialTab || 'theme',
      render,
      { className: 'drawer-ap' }
    );
  }

  // ───────── 初始化 ─────────
  function init() {
    load();
    if (localStorage.getItem(SIDEBAR_KEY) === '1') setSidebarCollapsed(true);
    apply();

    // 之前保存过"跟随系统"的话，恢复监听
    if (state.autoDark) watchSystem();

    const btn = $('btnTheme');
    if (btn) btn.onclick = () => openThemePanel();

    const btnAppearance = $('btnAppearance');
    if (btnAppearance) btnAppearance.onclick = () => openThemePanel();

    // 快捷键：Ctrl+B 折叠侧栏，Ctrl+, 打开外观
    document.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'b') {
        e.preventDefault();
        setSidebarCollapsed(!isSidebarCollapsed());
      } else if (k === ',') {
        e.preventDefault();
        openThemePanel();
      }
    });
    // 深链：#appearance 或 #appearance=wall 直接打开外观面板对应 tab
    const m = /#appearance(?:=([\w-]+))?/.exec(location.hash);
    if (m) setTimeout(() => openThemePanel(m[1]), 350);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.Theme = {
    PRESETS,
    FONT_STACKS,
    setTheme,
    setAccent,
    apply,
    applyAll,
    openThemePanel,
    getState: () => ({ ...state }),
    setSidebarCollapsed,
    isSidebarCollapsed,
    saveUi,
  };
})();
