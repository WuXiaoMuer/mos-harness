'use strict';
/**
 * 扩展面板 v2：回收站 / 设置 / 关于 / 远程控制 / 常用词
 * 挂到 window.Panels（与 panels.js 共用 drawer）
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const el = (t, c, x) => {
    const e = document.createElement(t);
    if (c) e.className = c;
    if (x != null) e.textContent = x;
    return e;
  };

  const api = async (m, p, b) => {
    const o = { method: m, headers: {} };
    if (b !== undefined) {
      o.headers['Content-Type'] = 'application/json';
      o.body = JSON.stringify(b);
    }
    const r = await fetch(p, o);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  };

  const drawer = {
    open(title, tabs, activeKey, render) {
      $('drawerTitle').textContent = title;
      const bar = $('drawerTabs');
      bar.innerHTML = '';
      for (const t of tabs) {
        const b = el('button', 'drawer-tab' + (t.key === activeKey ? ' active' : ''), t.label);
        b.onclick = () => {
          [...bar.children].forEach((x) => x.classList.remove('active'));
          b.classList.add('active');
          render(t.key, $('drawerBody'));
        };
        bar.appendChild(b);
      }
      $('drawerMask').classList.remove('hidden');
      render(activeKey, $('drawerBody'));
    },
  };

  const switchRow = (parent, label, checked, onChange, hint) => {
    const w = el('div', 'field');
    const sw = el('label', 'switch');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = !!checked;
    cb.onchange = () => onChange(cb.checked);
    sw.appendChild(cb);
    sw.appendChild(el('span', 'track'));
    sw.appendChild(el('span', 'lbl', label));
    w.appendChild(sw);
    if (hint) {
      const h = el('div', 'm', hint);
      h.style.cssText = 'font-size:11.5px;color:var(--muted-dim);margin-top:4px;line-height:1.6';
      w.appendChild(h);
    }
    parent.appendChild(w);
    return cb;
  };

  // ───────────────────────── 回收站 ─────────────────────────
  async function openTrash() {
    const render = async (key, box) => {
      box.innerHTML = '';
      const { items } = await api('GET', '/api/trash');

      if (!items.length) {
        box.appendChild(el('div', 'empty-hint', '回收站是空的'));
        return;
      }

      const bar = el('div');
      bar.style.cssText = 'display:flex;gap:8px;margin-bottom:14px;align-items:center';
      bar.appendChild(el('span', null, `共 ${items.length} 个会话`)).style.cssText =
        'font-size:12px;color:var(--muted);flex:1;font-family:var(--mono)';
      const clear = el('button', 'btn btn-danger btn-sm', '清空回收站');
      clear.onclick = async () => {
        if (!confirm(`永久删除 ${items.length} 个会话？此操作不可恢复。`)) return;
        await api('POST', '/api/trash/clear', {});
        render(key, box);
      };
      bar.appendChild(clear);
      box.appendChild(bar);

      for (const it of items) {
        const row = el('div', 'trash-item');
        const g = el('div', 'grow');
        g.appendChild(el('div', 't', it.title || '未命名'));
        g.appendChild(el('div', 'm', `${it.count} 条 · 删除于 ${new Date(it.deletedAt).toLocaleString('zh-CN')}`));
        if (it.preview) {
          const p = el('div', 'm', it.preview);
          p.style.color = 'var(--muted-dim)';
          g.appendChild(p);
        }
        row.appendChild(g);

        const bRestore = el('button', 'btn btn-ghost btn-sm', '恢复');
        bRestore.onclick = async () => {
          await api('POST', `/api/trash/${it.id}/restore`, {});
          if (window.App && window.App.refreshChats) await window.App.refreshChats();
          render(key, box);
        };
        row.appendChild(bRestore);

        const bDel = el('button', 'btn btn-danger btn-sm', '彻底删除');
        bDel.onclick = async () => {
          if (!confirm('永久删除该会话？')) return;
          await api('DELETE', `/api/trash/${it.id}`);
          render(key, box);
        };
        row.appendChild(bDel);

        box.appendChild(row);
      }
    };

    drawer.open('回收站', [{ key: 'list', label: '已删除会话' }], 'list', render);
  }

  // ───────────────────────── 设置 ─────────────────────────
  async function openSettings(initialTab = 'models') {
    const { settings } = await api('GET', '/api/settings');
    const draft = JSON.parse(JSON.stringify(settings));

    const save = async () => {
      try {
        await api('PUT', '/api/settings', draft);
        applyUiSettings(draft.ui);
      } catch (e) {
        alert('保存失败: ' + e.message);
      }
    };

    const render = (key, box) => {
      box.innerHTML = '';

      // ── 模型管理 ──
      if (key === 'models') {
        const intro = el('div');
        intro.style.cssText = 'font-size:12px;color:var(--muted);margin-bottom:14px;line-height:1.7';
        intro.textContent = '管理所有模型配置。当前使用的会标记 ▶。';
        box.appendChild(intro);

        const addBtn = el('button', 'btn btn-primary', '＋ 添加模型');
        addBtn.style.cssText = 'width:100%;margin-bottom:14px';
        addBtn.onclick = () => {
          if (window.Panels?.openAddModel) {
            window.Panels.openAddModel(() => {
              if (window.App?.refreshConfigs) window.App.refreshConfigs();
              render(key, box);
            });
          }
        };
        box.appendChild(addBtn);

        const st = window.App?.getState?.();
        const configs = st?.configs || [];

        for (const c of configs) {
          const bad = c.usable === false || c.protocol === 'realtime';
          const active = c.id === st.activeId;

          const row = el('div', 'item-row');
          row.style.cssText = 'cursor:pointer;align-items:center';
          if (active) row.style.borderColor = 'color-mix(in srgb, var(--accent) 40%, var(--line))';

          const mark = el('span', null, active ? '▶' : '');
          mark.style.cssText = 'width:14px;color:var(--accent);font-size:11px;flex:0 0 14px';
          row.appendChild(mark);

          const g = el('div', 'grow');
          const t = el('div', 't', c.name);
          if (bad) t.style.opacity = '0.55';
          g.appendChild(t);
          const sub = el('div', 'm', `${c.model}${bad ? ' · 不支持对话' : ''}`);
          g.appendChild(sub);
          row.appendChild(g);

          // 操作
          const acts = el('div');
          acts.style.cssText = 'display:flex;gap:4px;flex:0 0 auto';

          if (!active && !bad) {
            const use = el('button', 'btn btn-ghost btn-sm', '使用');
            use.onclick = async (e) => {
              e.stopPropagation();
              if (window.App?.switchConfig) await window.App.switchConfig(c.id);
              await new Promise((r) => setTimeout(r, 300));
              render(key, box);
            };
            acts.appendChild(use);
          }

          const edit = el('button', 'btn btn-ghost btn-sm', '参数');
          edit.onclick = (e) => {
            e.stopPropagation();
            if (window.Panels?.openParams) window.Panels.openParams(c.id);
          };
          acts.appendChild(edit);

          const del = el('button', 'btn btn-danger btn-sm', '删除');
          del.onclick = async (e) => {
            e.stopPropagation();
            if (!confirm(`删除配置「${c.name}」？`)) return;
            try {
              await api('DELETE', `/api/configs/${c.id}`);
              if (window.App?.refreshConfigs) await window.App.refreshConfigs();
              render(key, box);
            } catch (err) {
              alert('删除失败: ' + err.message);
            }
          };
          acts.appendChild(del);

          row.appendChild(acts);
          box.appendChild(row);
        }

        // 导入导出
        const ioRow = el('div');
        ioRow.style.cssText = 'margin-top:18px;padding-top:16px;border-top:1px solid var(--line);display:flex;gap:8px';
        const b1 = el('button', 'btn btn-ghost', '导入配置');
        b1.onclick = () => window.Panels?.openIO?.();
        ioRow.appendChild(b1);
        const b2 = el('button', 'btn btn-ghost', '导出配置');
        b2.onclick = () => window.Panels?.openIO?.();
        ioRow.appendChild(b2);
        box.appendChild(ioRow);
      }

      // ── 工具与数据 ──
      if (key === 'tools') {
        const items = [
          ['🤖 Agent 工具', '注册插件工具、查看清单', () => window.Panels?.openHarnessTools?.()],
          ['🪝 钩子', '拦截与改写流程节点', () => window.Panels?.openHarnessHooks?.()],
          ['🛡 审批策略', '哪些操作需要确认', () => window.Panels?.openHarnessApproval?.()],
          ['🧠 Agent 运行', '规划、子代理、并行任务', () => window.Panels?.openHarnessAgents?.()],
          ['🔧 工具与权限', '文件读写、命令执行、网页抓取', () => window.Panels?.openPerm?.()],
          ['♻ 回收站', '恢复误删的会话', () => window.Panels?.openTrash?.()],
          ['🌐 远程控制', 'HTTP API 接入', () => window.Panels?.openRemote?.()],
          ['👤 身份外观', '头像、名称、气泡配色', () => window.Panels?.openIdentity?.()],
          ['🎨 配色主题', '6 套主题 + 自定义强调色', () => window.Theme?.openThemePanel?.()],
          ['ℹ 关于', '版本信息与快捷键', () => window.Panels?.openAbout?.()],
        ];
        for (const [title, desc, fn] of items) {
          const row = el('div', 'item-row');
          row.style.cssText = 'cursor:pointer;align-items:center';
          row.onclick = fn;
          const g = el('div', 'grow');
          g.appendChild(el('div', 't', title));
          g.appendChild(el('div', 'm', desc));
          row.appendChild(g);
          const arrow = el('span', null, '›');
          arrow.style.cssText = 'color:var(--muted-dim);font-size:16px;flex:0 0 auto';
          row.appendChild(arrow);
          box.appendChild(row);
        }
      }

      if (key === 'ui') {
        // 主题入口
        const themeRow = el('div', 'field');
        themeRow.appendChild(el('label', null, '配色主题'));
        const tbtn = el('button', 'btn', '🎨 打开主题面板');
        tbtn.style.width = '100%';
        tbtn.onclick = () => {
          if (window.Theme) window.Theme.openThemePanel();
        };
        themeRow.appendChild(tbtn);
        const cur = window.Theme?.getState?.();
        if (cur) {
          const hint = el('div', 'm', `当前：${cur.theme}${cur.customAccent ? ' · 自定义色 ' + cur.customAccent : ''}`);
          hint.style.cssText = 'font-size:11px;color:var(--muted-dim);margin-top:5px;font-family:var(--mono)';
          themeRow.appendChild(hint);
        }
        box.appendChild(themeRow);

        const f = el('div', 'field');
        f.appendChild(el('label', null, '字号'));
        const row = el('div', 'range-row');
        const rng = el('input');
        rng.type = 'range';
        rng.min = 12;
        rng.max = 20;
        rng.step = 1;
        rng.value = draft.ui.fontSize || 14;
        const num = el('input', 'num');
        num.type = 'number';
        num.value = rng.value;
        const lbl = el('span', 'val', rng.value + 'px');
        f.querySelector('label').appendChild(lbl);
        rng.oninput = () => {
          num.value = rng.value;
          draft.ui.fontSize = Number(rng.value);
          lbl.textContent = rng.value + 'px';
        };
        num.onchange = () => {
          draft.ui.fontSize = Number(num.value);
          rng.value = num.value;
          lbl.textContent = num.value + 'px';
        };
        row.appendChild(rng);
        row.appendChild(num);
        f.appendChild(row);
        box.appendChild(f);

        switchRow(box, '紧凑模式', draft.ui.compact, (v) => (draft.ui.compact = v), '减小气泡间距，同屏显示更多内容');
        switchRow(box, '默认展开思维链', draft.ui.reasoningDefaultOpen, (v) => (draft.ui.reasoningDefaultOpen = v));
        switchRow(box, '显示消息状态栏', draft.ui.showMeta !== false, (v) => (draft.ui.showMeta = v), 'token 用量、耗时、缓存等');
        switchRow(box, '显示任务进度条', draft.ui.showProgress !== false, (v) => (draft.ui.showProgress = v));
        switchRow(box, '显示工具执行轨迹', draft.ui.showTrace !== false, (v) => (draft.ui.showTrace = v));
        switchRow(box, 'Enter 发送（Shift+Enter 换行）', draft.ui.enterToSend !== false, (v) => (draft.ui.enterToSend = v));

        const btns = el('div');
        btns.style.cssText = 'margin-top:18px;display:flex;gap:8px';
        const bSave = el('button', 'btn btn-primary', '保存');
        bSave.onclick = async () => {
          await save();
          bSave.textContent = '已保存 ✓';
          setTimeout(() => (bSave.textContent = '保存'), 1200);
        };
        btns.appendChild(bSave);
        const bReset = el('button', 'btn btn-danger', '恢复默认');
        bReset.onclick = async () => {
          if (!confirm('恢复所有设置为默认值？')) return;
          const r = await api('POST', '/api/settings/reset', {});
          Object.assign(draft, r.settings);
          render(key, box);
        };
        btns.appendChild(bReset);
        box.appendChild(btns);
      }

      if (key === 'retrieval') {
        box.appendChild(el('div', 'm', '知识库检索策略。混合模式结合向量相似度与关键词匹配，效果最稳。')).style.cssText =
          'font-size:12px;color:var(--muted);margin-bottom:16px;line-height:1.7';

        const f = el('div', 'field');
        f.appendChild(el('label', null, '检索模式'));
        const sel = el('select');
        for (const [v, t] of [
          ['hybrid', '混合（向量 60% + 关键词 40%）'],
          ['keyword', '仅关键词（BM25）'],
          ['vector', '仅向量（TF-IDF）'],
        ]) {
          const o = el('option', null, t);
          o.value = v;
          if ((draft.retrieval.mode || 'hybrid') === v) o.selected = true;
          sel.appendChild(o);
        }
        sel.onchange = () => (draft.retrieval.mode = sel.value);
        f.appendChild(sel);
        box.appendChild(f);

        const f2 = el('div', 'field');
        f2.appendChild(el('label', null, '召回条数'));
        const n = el('input');
        n.type = 'number';
        n.min = 1;
        n.max = 20;
        n.value = draft.retrieval.topK || 4;
        n.onchange = () => (draft.retrieval.topK = Number(n.value));
        f2.appendChild(n);
        box.appendChild(f2);

        box.appendChild(el('div', 'm', '真实 Embedding（可选，需支持 /v1/embeddings 的服务）')).style.cssText =
          'font-size:12px;color:var(--muted);margin:18px 0 10px;font-weight:600';

        switchRow(box, '启用 Embedding', draft.retrieval.embedding.enabled, (v) => (draft.retrieval.embedding.enabled = v), '关闭时使用内置 TF-IDF，完全离线');

        for (const [k, label, ph] of [
          ['baseUrl', '接口地址', 'https://api.openai.com 或中转站'],
          ['apiKey', 'API Key', 'sk-...'],
          ['model', 'Embedding 模型', 'text-embedding-3-small'],
        ]) {
          const fld = el('div', 'field');
          fld.appendChild(el('label', null, label));
          const i = el('input');
          i.type = k === 'apiKey' ? 'password' : 'text';
          i.value = draft.retrieval.embedding[k] || '';
          i.placeholder = ph;
          i.onchange = () => (draft.retrieval.embedding[k] = i.value);
          fld.appendChild(i);
          box.appendChild(fld);
        }

        const btns = el('div');
        btns.style.cssText = 'margin-top:16px';
        const bSave = el('button', 'btn btn-primary', '保存');
        bSave.onclick = async () => {
          await save();
          bSave.textContent = '已保存 ✓';
          setTimeout(() => (bSave.textContent = '保存'), 1200);
        };
        btns.appendChild(bSave);
        box.appendChild(btns);
      }

      if (key === 'storage') {
        box.appendChild(el('div', 'm', '数据保存在 data/ 目录，可直接备份整个目录。')).style.cssText =
          'font-size:12.5px;color:var(--muted);margin-bottom:16px;line-height:1.7';

        const list = [
          ['configs.json', '模型配置（含 API Key）'],
          ['chats/', '会话记录'],
          ['trash/', '回收站'],
          ['tasks/', '任务轨迹'],
          ['memory/', '长期记忆'],
          ['kb/', '知识库索引'],
          ['stats.json', '运行统计'],
          ['permissions.json', '工具权限'],
          ['audit.log', '工具调用审计'],
          ['settings.json', '界面设置'],
        ];
        for (const [p, d] of list) {
          const row = el('div', 'item-row');
          const g = el('div', 'grow');
          g.appendChild(el('div', 't', p)).style.fontFamily = 'var(--mono)';
          g.appendChild(el('div', 'm', d));
          row.appendChild(g);
          box.appendChild(row);
        }
      }
    };

    drawer.open(
      '设置',
      [
        { key: 'models', label: '模型' },
        { key: 'tools', label: '工具与数据' },
        { key: 'ui', label: '界面' },
        { key: 'retrieval', label: '检索' },
        { key: 'storage', label: '存储' },
      ],
      initialTab,
      render
    );
  }

  function applyUiSettings(ui) {
    if (!ui) return;
    const body = document.body;
    if (ui.fontSize) body.style.setProperty('--msg-font-size', ui.fontSize + 'px');
    document.documentElement.style.setProperty('--user-font-size', (ui.fontSize || 14) + 'px');
    body.classList.toggle('compact', !!ui.compact);
    if (window.App && window.App.reloadIdentity) window.App.reloadIdentity();
  }

  // ───────────────────────── 关于 ─────────────────────────
  async function openAbout() {
    const render = (key, box) => {
      box.innerHTML = '';
      if (key === 'app') {
        const hero = el('div');
        hero.style.cssText = 'text-align:center;padding:20px 0 26px';
        const logo = el('img');
        logo.src = '/favicon.png';
        logo.style.cssText = 'width:72px;height:72px;border-radius:18px;margin-bottom:14px';
        hero.appendChild(logo);
        const h = el('div', null, 'MOSS Chat');
        h.style.cssText = 'font-size:22px;font-weight:650;margin-bottom:6px';
        hero.appendChild(h);
        const v = el('div', null, 'v1.1.0');
        v.style.cssText = 'font-size:12px;color:var(--muted);font-family:var(--mono)';
        hero.appendChild(v);
        box.appendChild(hero);

        const intro = el('div');
        intro.style.cssText = 'font-size:13px;color:var(--text-2);line-height:1.9;text-align:center;margin-bottom:22px';
        intro.innerHTML =
          '本地多配置 AI 对话工具<br>' +
          '零依赖 · 单文件可执行 · 支持工具调用与知识库';
        box.appendChild(intro);

        const grid = el('div', 'stat-grid');
        const card = (k, v2) => {
          const c = el('div', 'stat-card');
          c.appendChild(el('div', 'k', k));
          c.appendChild(el('div', 'v', v2));
          grid.appendChild(c);
        };
        card('图标灵感', '550W');
        card('渲染引擎', '自研');
        card('依赖数量', '0');
        card('协议', 'MIT');
        box.appendChild(grid);

        const note = el('div');
        note.style.cssText = 'font-size:11.5px;color:var(--muted-dim);line-height:1.9;margin-top:18px;text-align:center';
        note.innerHTML =
          '图标致敬《流浪地球》中的 550W（MOSS）<br>' +
          '环形量子计算机阵列 · 中央感知核心';
        box.appendChild(note);
      }

      if (key === 'features') {
        const feats = [
          ['多配置切换', '每个会话独立记忆所用模型，随时切换'],
          ['流式对话', '思维链独立折叠，正文逐字输出'],
          ['Markdown 渲染', '代码块高亮、语言标签、一键复制、表格'],
          ['图像理解', '点 📎 或粘贴，自动压缩'],
          ['工具调用', '文件读写、命令执行、网页抓取、系统信息'],
          ['任务轨迹', '每步操作可追溯，含耗时与产出'],
          ['知识库', 'PDF/DOCX/XLSX/PPTX 解析 + 混合检索'],
          ['长期记忆', '跨会话保留偏好，时间衰减召回'],
          ['回收站', '删除可恢复'],
          ['运行统计', 'token/缓存/首字延迟/输出速度'],
          ['配置导入导出', '脱敏分享，一键迁移'],
          ['远程控制', 'HTTP API + token 鉴权'],
        ];
        for (const [t, d] of feats) {
          const row = el('div', 'item-row');
          const g = el('div', 'grow');
          g.appendChild(el('div', 't', t));
          g.appendChild(el('div', 'm', d));
          row.appendChild(g);
          box.appendChild(row);
        }
      }

      if (key === 'keys') {
        const keys = [
          ['Ctrl/Cmd + Enter', '发送消息'],
          ['Shift + Enter', '换行'],
          ['Ctrl/Cmd + F', '浏览器内搜索'],
          ['📎 按钮', '选择图片/文档'],
          ['粘贴图片', '直接 Ctrl+V 到输入框'],
          ['点击产物文件', '打开 / 定位 / 预览'],
        ];
        for (const [k, d] of keys) {
          const row = el('div', 'item-row');
          const g = el('div', 'grow');
          g.appendChild(el('div', 't', k)).style.fontFamily = 'var(--mono)';
          g.appendChild(el('div', 'm', d));
          row.appendChild(g);
          box.appendChild(row);
        }
      }
    };

    drawer.open('关于', [
      { key: 'app', label: '应用' },
      { key: 'features', label: '功能' },
      { key: 'keys', label: '快捷键' },
    ], 'app', render);
  }

  // ───────────────────────── 远程控制 ─────────────────────────
  async function openRemote() {
    const render = async (key, box) => {
      box.innerHTML = '';
      const { remote } = await api('GET', '/api/remote');

      if (key === 'main') {
        switchRow(
          box,
          '启用远程控制',
          remote.enabled,
          async (v) => {
            await api('PUT', '/api/remote', { enabled: v });
            render(key, box);
          },
          '开启后其他设备可通过 HTTP API 访问本机'
        );

        const warn = el('div');
        warn.style.cssText =
          'background:color-mix(in srgb, var(--danger) 10%, var(--bg-2));border:1px solid color-mix(in srgb, var(--danger) 32%, transparent);color:var(--danger);padding:10px 12px;border-radius:8px;font-size:12px;line-height:1.7;margin:12px 0';
        warn.innerHTML =
          '<b>安全提示</b><br>' +
          '· 远程接口可发起对话、调用工具（含文件写入与命令执行）<br>' +
          '· 必须设置强 token，且只在可信网络使用<br>' +
          '· 不需要时请保持关闭';
        box.appendChild(warn);

        const bk = el('div', 'field');
        bk.appendChild(el('label', null, '访问 Token'));
        const ki = el('input');
        ki.type = 'text';
        ki.value = remote.hasToken ? '••••••••（已设置，重新生成可覆盖）' : '尚未设置';
        ki.readOnly = true;
        bk.appendChild(ki);
        box.appendChild(bk);

        const btns = el('div');
        btns.style.cssText = 'display:flex;gap:8px;margin-top:6px';
        const gen = el('button', 'btn btn-primary', '生成新 Token');
        gen.onclick = async () => {
          const r = await api('PUT', '/api/remote', { generateToken: true });
          const full = await api('GET', '/api/remote');
          alert('已生成新 Token，请立即保存（只显示这一次）：\n\n' + (r.token || '（请到 data/settings.json 查看）'));
          render(key, box);
        };
        btns.appendChild(gen);
        box.appendChild(btns);

        const info = el('div');
        info.style.cssText = 'margin-top:18px;font-size:12px;color:var(--muted);font-family:var(--mono);line-height:1.9';
        info.innerHTML =
          `<div>监听: ${remote.lanIp}:${remote.port}</div>` +
          `<div>局域网访问: http://${remote.lanIp}:${remote.port}</div>`;
        box.appendChild(info);
      }

      if (key === 'api') {
        box.appendChild(el('div', 'm', '所有远程接口需要请求头 X-Remote-Token，或 URL 参数 ?token=')).style.cssText =
          'font-size:12px;color:var(--muted);margin-bottom:14px';

        const eps = [
          ['GET', '/api/remote/ping', '健康检查，返回 pong'],
          ['GET', '/api/remote/chats', '会话列表'],
          ['POST', '/api/remote/tool', '调用工具 {name, args}'],
          ['POST', '/api/remote/chat', '创建会话并返回 chatId'],
        ];
        for (const [m, p, d] of eps) {
          const row = el('div', 'item-row');
          const g = el('div', 'grow');
          g.appendChild(el('div', 't', `${m} ${p}`)).style.fontFamily = 'var(--mono)';
          g.appendChild(el('div', 'm', d));
          row.appendChild(g);
          box.appendChild(row);
        }

        const code = el('pre');
        code.style.cssText =
          'background:var(--code-bg);border:1px solid var(--line);border-radius:8px;padding:12px;font-size:11.5px;font-family:var(--mono);overflow-x:auto;color:var(--text-2);margin-top:16px';
        code.textContent = `# 示例
curl -H "X-Remote-Token: YOUR_TOKEN" \\
  http://${remote.lanIp}:${remote.port}/api/remote/ping

curl -X POST -H "X-Remote-Token: YOUR_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"name":"sys_info","args":{}}' \\
  http://${remote.lanIp}:${remote.port}/api/remote/tool`;
        box.appendChild(code);
      }
    };

    drawer.open('远程控制', [
      { key: 'main', label: '开关' },
      { key: 'api', label: 'API' },
    ], 'main', render);
  }

  // ───────────────────────── 常用词编辑 ─────────────────────────
  async function openPhrases() {
    const render = async (key, box) => {
      box.innerHTML = '';
      const { phrases } = await api('GET', '/api/phrases');
      let list = [...phrases];

      box.appendChild(el('div', 'm', '点击对话输入框上方的按钮即可一键发送。')).style.cssText =
        'font-size:12px;color:var(--muted);margin-bottom:14px';

      const listBox = el('div');
      const rerender = () => {
        listBox.innerHTML = '';
        list.forEach((p, i) => {
          const row = el('div', 'item-row');
          const g = el('div', 'grow');
          const inp = el('input');
          inp.type = 'text';
          inp.value = p;
          inp.style.cssText =
            'width:100%;background:transparent;border:none;color:var(--text);font-size:13px;outline:none;font-family:inherit';
          inp.onchange = () => (list[i] = inp.value.slice(0, 200));
          g.appendChild(inp);
          row.appendChild(g);

          const del = el('button', 'del', '✕');
          del.onclick = () => {
            list.splice(i, 1);
            rerender();
          };
          row.appendChild(del);
          listBox.appendChild(row);
        });
      };
      rerender();
      box.appendChild(listBox);

      const add = el('button', 'btn btn-ghost', '＋ 添加一条');
      add.style.marginTop = '8px';
      add.onclick = () => {
        list.push('');
        rerender();
      };
      box.appendChild(add);

      const save = el('button', 'btn btn-primary', '保存');
      save.style.marginTop = '16px';
      save.onclick = async () => {
        const clean = list.map((x) => String(x).trim()).filter(Boolean);
        await api('PUT', '/api/phrases', { phrases: clean });
        if (window.UI) await window.UI.loadPhrases();
        save.textContent = '已保存 ✓';
        setTimeout(() => (save.textContent = '保存'), 1200);
      };
      box.appendChild(save);
    };

    drawer.open('常用词', [{ key: 'edit', label: '编辑' }], 'edit', render);
  }

  // 合并到 window.Panels
  const merge = () => {
    window.Panels = window.Panels || {};
    Object.assign(window.Panels, {
      openTrash,
      openSettings,
      openAbout,
      openRemote,
      openPhrases,
      applyUiSettings,
    });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', merge);
  else merge();
})();
