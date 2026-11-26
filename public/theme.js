'use strict';
/**
 * 主题系统
 * - 6 套内置配色
 * - 自定义主色（自动生成强调色/背景色阶）
 * - 深浅档位记忆
 */
(function () {
  const STORAGE_KEY = 'moss-chat-theme';

  const PRESETS = [
    { id: 'moss-dark', name: 'MOSS 深色', color: '#4f8cff', dark: true, desc: '默认 · 550W 红点缀' },
    { id: 'moss-light', name: 'MOSS 浅色', color: '#2563eb', dark: false, desc: '清爽明亮' },
    { id: 'nordic-dark', name: '极夜蓝', color: '#5eb3d6', dark: true, desc: '冷调深空' },
    { id: 'lavender-light', name: '柔和紫', color: '#7c3aed', dark: false, desc: '淡雅紫色' },
    { id: 'forest-dark', name: '森林绿', color: '#3ecf8e', dark: true, desc: '深林绿意' },
    { id: 'warm-light', name: '暖灰米', color: '#b45309', dark: false, desc: '纸质阅读感' },
  ];

  const state = {
    theme: 'moss-dark',
    customAccent: '',
    autoDark: false,
  };

  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      Object.assign(state, s);
    } catch {}
  }

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {}
  }

  /** 十六进制转 RGB */
  function hexToRgb(hex) {
    const h = String(hex).replace('#', '');
    const v = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
  }

  function rgbToHex(r, g, b) {
    const f = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    return '#' + f(r) + f(g) + f(b);
  }

  function mix(hexA, hexB, t) {
    const a = hexToRgb(hexA);
    const b = hexToRgb(hexB);
    return rgbToHex(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
  }

  function lighten(hex, t) {
    return mix(hex, '#ffffff', t);
  }
  function darken(hex, t) {
    return mix(hex, '#000000', t);
  }

  /** 应用主题 */
  function apply() {
    const preset = PRESETS.find((p) => p.id === state.theme) || PRESETS[0];
    const root = document.documentElement;

    // 基础预设
    root.setAttribute('data-theme', preset.id);

    // 自定义主色覆盖
    if (state.customAccent) {
      const c = state.customAccent;
      const isDark = preset.dark;
      root.style.setProperty('--accent', c);
      root.style.setProperty('--accent-2', lighten(c, 0.18));
      root.style.setProperty('--accent-dim', hexToRgba(c, 0.14));
      root.style.setProperty(
        '--user-bubble',
        `linear-gradient(135deg, ${isDark ? darken(c, 0.15) : c}, ${isDark ? c : lighten(c, 0.15)})`
      );
      root.style.setProperty('--user-bubble-border', isDark ? c : darken(c, 0.1));
    } else {
      for (const k of ['--accent', '--accent-2', '--accent-dim', '--user-bubble', '--user-bubble-border']) {
        root.style.removeProperty(k);
      }
    }

    // 深色底不给 body 加亮色类
    document.body?.classList.toggle('theme-dark', !!preset.dark);
    document.body?.classList.toggle('theme-light', !preset.dark);

    // 更新浏览器地址栏颜色
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.content = preset.dark ? '#0d0f14' : '#f7f8fa';
    }
  }

  function hexToRgba(hex, a) {
    const [r, g, b] = hexToRgb(hex);
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }

  function setTheme(id) {
    state.theme = id;
    state.autoDark = false;
    save();
    apply();
  }

  function setAccent(hex) {
    state.customAccent = hex || '';
    save();
    apply();
  }

  /** 跟随系统深浅 */
  function followSystem() {
    const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    state.theme = dark ? 'moss-dark' : 'moss-light';
    state.autoDark = true;
    save();
    apply();
  }

  // ── 主题面板 ──
  function openThemePanel() {
    const P = window.Panels;
    if (!P || !P.drawer) {
      // 退化为循环切换
      const idx = PRESETS.findIndex((p) => p.id === state.theme);
      setTheme(PRESETS[(idx + 1) % PRESETS.length].id);
      return;
    }

    const render = (key, box) => {
      box.innerHTML = '';

      if (key === 'presets') {
        const intro = document.createElement('div');
        intro.style.cssText = 'font-size:12px;color:var(--muted);margin-bottom:14px;line-height:1.7';
        intro.textContent = '选择一套配色。深色适合长时间使用，浅色适合明亮环境。';
        box.appendChild(intro);

        const grid = document.createElement('div');
        grid.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px';

        for (const p of PRESETS) {
          const card = document.createElement('div');
          const active = state.theme === p.id;
          card.style.cssText = `
            border:2px solid ${active ? 'var(--accent)' : 'var(--line)'};
            border-radius:11px;padding:11px;cursor:pointer;
            background:var(--bg-3);transition:border-color .15s,transform .12s;
            ${active ? 'box-shadow:0 0 0 3px var(--accent-dim)' : ''}
          `;
          card.onmouseenter = () => (card.style.transform = 'translateY(-1px)');
          card.onmouseleave = () => (card.style.transform = '');
          card.onclick = () => {
            setTheme(p.id);
            render(key, box);
          };

          // 配色预览条
          const swatch = document.createElement('div');
          swatch.style.cssText = 'display:flex;gap:3px;margin-bottom:9px';
          const colors = p.dark
            ? ['#0d0f14', '#181c25', p.color, '#a86bff']
            : ['#ffffff', '#f0f2f6', p.color, '#7c3aed'];
          for (const c of colors) {
            const s = document.createElement('div');
            s.style.cssText = `flex:1;height:22px;border-radius:4px;background:${c};border:1px solid rgba(128,128,128,.2)`;
            swatch.appendChild(s);
          }
          card.appendChild(swatch);

          const nm = document.createElement('div');
          nm.style.cssText = 'font-size:13px;font-weight:600;margin-bottom:2px;color:var(--text)';
          nm.textContent = p.name;
          card.appendChild(nm);

          const ds = document.createElement('div');
          ds.style.cssText = 'font-size:11px;color:var(--muted)';
          ds.textContent = p.desc;
          card.appendChild(ds);

          grid.appendChild(card);
        }
        box.appendChild(grid);

        // 跟随系统
        const sysWrap = document.createElement('div');
        sysWrap.style.cssText = 'margin-top:18px;padding-top:16px;border-top:1px solid var(--line)';
        const sysBtn = document.createElement('button');
        sysBtn.className = 'btn btn-ghost';
        sysBtn.textContent = state.autoDark ? '✓ 正在跟随系统深浅' : '跟随系统深浅';
        sysBtn.onclick = () => {
          followSystem();
          render(key, box);
        };
        sysWrap.appendChild(sysBtn);
        box.appendChild(sysWrap);
      }

      if (key === 'accent') {
        const intro = document.createElement('div');
        intro.style.cssText = 'font-size:12px;color:var(--muted);margin-bottom:16px;line-height:1.7';
        intro.textContent = '自定义强调色，会应用到按钮、链接、用户气泡和高亮元素。';
        box.appendChild(intro);

        const presetColors = [
          '#4f8cff', '#2563eb', '#7c3aed', '#a855f7', '#ec4899', '#ef4444',
          '#f97316', '#eab308', '#22c55e', '#14b8a6', '#06b6d4', '#64748b',
        ];

        const chips = document.createElement('div');
        chips.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin-bottom:18px';
        for (const c of presetColors) {
          const b = document.createElement('div');
          const on = (state.customAccent || '').toLowerCase() === c.toLowerCase();
          b.style.cssText = `
            width:32px;height:32px;border-radius:50%;background:${c};cursor:pointer;
            border:2px solid ${on ? 'var(--text)' : 'transparent'};
            box-shadow:${on ? '0 0 0 2px var(--accent)' : 'none'};
            transition:transform .12s;
          `;
          b.onmouseenter = () => (b.style.transform = 'scale(1.1)');
          b.onmouseleave = () => (b.style.transform = '');
          b.onclick = () => {
            setAccent(c);
            render(key, box);
          };
          chips.appendChild(b);
        }
        box.appendChild(chips);

        const f = document.createElement('div');
        f.className = 'field';
        const lb = document.createElement('label');
        lb.textContent = '自定义色值';
        f.appendChild(lb);
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:8px;align-items:center';
        const picker = document.createElement('input');
        picker.type = 'color';
        picker.value = state.customAccent || '#4f8cff';
        picker.style.cssText = 'width:48px;height:36px;padding:2px;border-radius:8px;border:1px solid var(--line);background:var(--bg-3);cursor:pointer';
        const text = document.createElement('input');
        text.type = 'text';
        text.value = state.customAccent || '#4f8cff';
        text.style.flex = '1';
        picker.oninput = () => {
          text.value = picker.value;
          setAccent(picker.value);
        };
        text.onchange = () => {
          if (/^#[0-9a-f]{6}$/i.test(text.value)) {
            picker.value = text.value;
            setAccent(text.value);
          }
        };
        row.appendChild(picker);
        row.appendChild(text);
        f.appendChild(row);
        box.appendChild(f);

        const reset = document.createElement('button');
        reset.className = 'btn btn-ghost';
        reset.textContent = '恢复预设色';
        reset.style.marginTop = '8px';
        reset.onclick = () => {
          setAccent('');
          render(key, box);
        };
        box.appendChild(reset);
      }

      if (key === 'preview') {
        const intro = document.createElement('div');
        intro.style.cssText = 'font-size:12px;color:var(--muted);margin-bottom:16px';
        intro.textContent = '当前配色的实际效果预览。';
        box.appendChild(intro);

        // 消息预览
        const demo = document.createElement('div');
        demo.style.cssText = 'background:var(--bg);border:1px solid var(--line);border-radius:11px;padding:16px;display:flex;flex-direction:column;gap:12px';

        const mkMsg = (isUser, text) => {
          const row = document.createElement('div');
          row.style.cssText = `display:flex;gap:9px;${isUser ? 'flex-direction:row-reverse' : ''}`;
          const av = document.createElement('div');
          av.style.cssText = `width:30px;height:30px;border-radius:9px;display:grid;place-items:center;font-size:13px;flex:0 0 30px;
            background:${isUser ? 'var(--accent-dim)' : 'color-mix(in srgb, var(--purple) 20%, var(--bg-3))'};
            border:1px solid var(--line);color:${isUser ? 'var(--accent)' : 'var(--purple)'}`;
          av.textContent = isUser ? '你' : 'M';
          row.appendChild(av);
          const bub = document.createElement('div');
          bub.style.cssText = `padding:9px 13px;border-radius:13px;font-size:13px;max-width:75%;line-height:1.6;
            ${isUser
              ? 'background:var(--user-bubble);color:#fff;border:1px solid var(--user-bubble-border);border-top-right-radius:4px'
              : 'background:var(--ai-bubble);border:1px solid var(--ai-bubble-border);border-top-left-radius:4px;color:var(--text)'}`;
          bub.textContent = text;
          row.appendChild(bub);
          demo.appendChild(row);
        };
        mkMsg(true, '这是一条用户消息');
        mkMsg(false, '这是 AI 回复，支持 Markdown 渲染');

        // 按钮与输入
        const ctrl = document.createElement('div');
        ctrl.style.cssText = 'display:flex;gap:7px;flex-wrap:wrap;margin-top:4px';
        for (const [cls, txt] of [['btn btn-primary', '主要按钮'], ['btn', '普通按钮'], ['btn btn-danger', '危险按钮']]) {
          const b = document.createElement('button');
          b.className = cls;
          b.textContent = txt;
          b.style.fontSize = '12px';
          ctrl.appendChild(b);
        }
        demo.appendChild(ctrl);

        // 状态栏 chip
        const chips = document.createElement('div');
        chips.style.cssText = 'display:flex;gap:5px;flex-wrap:wrap;margin-top:2px';
        for (const [cls, txt] of [['chip', '↑120 ↓45'], ['chip ok', '缓存 60%'], ['chip warn', '省略 3 条'], ['chip err', '错误']]) {
          const c = document.createElement('span');
          c.className = cls;
          c.textContent = txt;
          chips.appendChild(c);
        }
        demo.appendChild(chips);

        box.appendChild(demo);
      }
    };

    P.drawer.open(
      '主题与配色',
      [
        { key: 'presets', label: '配色方案' },
        { key: 'accent', label: '强调色' },
        { key: 'preview', label: '预览' },
      ],
      'presets',
      render
    );
  }

  // ── 初始化 ──
  function init() {
    load();
    apply();

    // 跟随系统变化
    try {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        if (state.autoDark) followSystem();
      });
    } catch {}

    const btn = document.getElementById('btnTheme');
    if (btn) btn.onclick = () => openThemePanel();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.Theme = { PRESETS, setTheme, setAccent, apply, openThemePanel, getState: () => ({ ...state }) };
})();
