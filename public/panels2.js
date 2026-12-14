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
    const r = await (window.authFetch || fetch)(p, o);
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
        // 外观项以外观面板为准，避免抽屉打开期间的旧值把它们覆盖回去
        const th = window.Theme?.getState?.();
        if (th && draft.ui) {
          Object.assign(draft.ui, {
            theme: th.theme,
            accent: th.customAccent,
            radius: th.radius,
            bubble: th.bubble,
            width: th.width,
            fontFamily: th.fontFamily,
            reduceMotion: th.reduceMotion,
            wallpaper: th.wallpaper,
            wallpaperDim: th.wallpaperDim,
            customCss: th.customCss,
          });
        }
        await api('PUT', '/api/settings', draft);
        if (window.App?.getState?.()) window.App.getState().settings = JSON.parse(JSON.stringify(draft));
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

      // ── 发布与变现 ──
      if (key === 'monetize') {
        const m = draft.monetize || (draft.monetize = {});
        m.relay = m.relay || {};
        m.sponsor = m.sponsor || {};
        m.ads = m.ads || {};
        m.pro = m.pro || {};

        const intro = el('div', 'm', '配置发布版的接入引导与收益入口。所有字段留空即不显示；保存后立即生效。');
        intro.style.marginBottom = '14px';
        box.appendChild(intro);

        const section = (title) => {
          const h = el('div');
          h.style.cssText = 'font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:var(--muted);margin:16px 0 8px;font-family:var(--mono)';
          h.textContent = title;
          box.appendChild(h);
        };
        const input = (label, get, set, ph) => {
          const f = el('div', 'field');
          f.appendChild(el('label', null, label));
          const i = el('input');
          i.type = 'text';
          i.value = get() || '';
          i.placeholder = ph || '';
          i.oninput = () => set(i.value);
          f.appendChild(i);
          box.appendChild(f);
        };
        const toggle = (label, get, set) => {
          const row = el('div', 'item-row');
          row.style.cssText = 'cursor:pointer;align-items:center';
          const g = el('div', 'grow');
          g.appendChild(el('div', 't', label));
          row.appendChild(g);
          const st = el('span', 'chip ' + (get() ? 'ok' : ''), get() ? '开启' : '关闭');
          row.appendChild(st);
          row.onclick = () => {
            set(!get());
            st.textContent = get() ? '开启' : '关闭';
            st.className = 'chip ' + (get() ? 'ok' : '');
          };
          box.appendChild(row);
        };

        section('中转站推广');
        toggle('显示推荐中转站入口', () => !!m.relay.enabled, (v) => (m.relay.enabled = v));
        input('中转站名称', () => m.relay.name, (v) => (m.relay.name = v), '如：XX API');
        input('接口地址', () => m.relay.baseUrl, (v) => (m.relay.baseUrl = v), 'https://relay.example.com/v1');
        input('推广 / 邀请链接', () => m.relay.inviteUrl, (v) => (m.relay.inviteUrl = v), 'https://...');
        input('说明文案', () => m.relay.note, (v) => (m.relay.note = v), '通过此中转站接入可享折扣');

        section('赞助');
        toggle('显示赞助入口', () => !!m.sponsor.enabled, (v) => (m.sponsor.enabled = v));
        input('平台', () => m.sponsor.provider, (v) => (m.sponsor.provider = v), '爱发电');
        input('按钮文字', () => m.sponsor.label, (v) => (m.sponsor.label = v), '赞助本项目');
        input('赞助链接', () => m.sponsor.url, (v) => (m.sponsor.url = v), 'https://afdian.com/a/...');

        section('广告位');
        toggle('启用广告位', () => !!m.ads.enabled, (v) => (m.ads.enabled = v));
        {
          const f = el('div', 'field');
          f.appendChild(el('label', null, '展示位置'));
          const sel = el('select');
          for (const [v, t] of [['sidebar-foot', '侧栏底部'], ['welcome', '欢迎页'], ['composer-top', '输入框上方']]) {
            const o = el('option', null, t); o.value = v; sel.appendChild(o);
          }
          sel.value = m.ads.placement || 'sidebar-foot';
          sel.onchange = () => (m.ads.placement = sel.value);
          f.appendChild(sel);
          box.appendChild(f);
        }
        toggle('允许用户关闭', () => m.ads.dismissible !== false, (v) => (m.ads.dismissible = v));
        {
          const f = el('div', 'field');
          f.appendChild(el('label', null, '广告代码（HTML 片段）'));
          const ta = el('textarea');
          ta.rows = 5;
          ta.placeholder = '<a href="..."><img src="..." /></a>';
          ta.value = m.ads.slotHtml || '';
          ta.oninput = () => (m.ads.slotHtml = ta.value);
          f.appendChild(ta);
          box.appendChild(f);
          const warn = el('div', 'm', '仅插入你信任的代码；脚本类广告请自行评估风险。');
          warn.style.cssText = 'font-size:11px;color:var(--warn);margin-top:4px';
          box.appendChild(warn);
        }

        section('PRO 解锁');
        toggle('启用 PRO 入口', () => !!m.pro.enabled, (v) => (m.pro.enabled = v));
        input('价格文案', () => m.pro.price, (v) => (m.pro.price = v), '¥30 / 永久');
        input('解锁链接', () => m.pro.unlockUrl, (v) => (m.pro.unlockUrl = v), 'https://...');
        input('功能清单（用 | 分隔）', () => (m.pro.features || []).join(' | '),
          (v) => (m.pro.features = v.split('|').map((s) => s.trim()).filter(Boolean)),
          '并行子智能体 | 检查点回滚 | 外部工具插件');
      }

      // ── 工具与数据 ──
      if (key === 'tools') {
        const items = [
          ['⚙ 后台管理', '数据 / 账户 / 安全护栏 / 节点', () => window.Admin?.open('overview')],
          ['🛡 安全护栏', '注入检测、白名单、预算、审计', () => window.Admin?.open('security')],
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
        // 外观入口：主题 / 颜色 / 布局 / 字体 / 背景 / 自定义 CSS 都在外观面板里
        const themeRow = el('div', 'field');
        themeRow.appendChild(el('label', null, '外观'));
        const tbtn = el('button', 'btn btn-primary', '🎨 打开外观面板');
        tbtn.style.width = '100%';
        tbtn.onclick = () => {
          if (window.Theme) window.Theme.openThemePanel();
        };
        themeRow.appendChild(tbtn);
        const cur = window.Theme?.getState?.();
        if (cur) {
          const preset = window.Theme.PRESETS.find((p) => p.id === cur.theme);
          const hint = el(
            'div',
            'm',
            `当前：${preset ? preset.name : cur.theme}${cur.customAccent ? ' · 自定义色 ' + cur.customAccent : ''} · 快捷键 Ctrl + ,`
          );
          hint.style.cssText = 'font-size:11px;color:var(--muted-dim);margin-top:5px';
          themeRow.appendChild(hint);
        }
        box.appendChild(themeRow);

        box.appendChild(el('div', 'm', '以下为行为开关；字号、密度、圆角、气泡风格在外观面板里调。')).style.marginBottom =
          '12px';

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
          if (window.App?.getState?.()) window.App.getState().settings = r.settings;
          if (window.Theme?.applyAll) window.Theme.applyAll(r.settings.ui);
          applyUiSettings(r.settings.ui);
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

      // ── 插件与工具工坊 ──
      if (key === 'ext') {
        box.appendChild(el('div', 'm', '插件可以往系统里注入新工具和钩子；工具工坊让 AI 自己写工具给自己用。')).style.cssText =
          'font-size:12.5px;color:var(--muted);margin-bottom:18px;line-height:1.7';

        const card = (title, desc, btnText, onClick) => {
          const w = el('div');
          w.style.cssText = 'display:flex;align-items:center;gap:14px;padding:14px 16px;margin-bottom:12px;background:var(--bg-3);border:1px solid var(--line-soft);border-radius:calc(var(--radius) + 2px)';
          const g = el('div', 'grow');
          const t = el('div', null, title);
          t.style.cssText = 'font-size:13.5px;font-weight:550;color:var(--text);margin-bottom:3px';
          g.appendChild(t);
          const d = el('div', null, desc);
          d.style.cssText = 'font-size:11.5px;color:var(--muted);line-height:1.6';
          g.appendChild(d);
          w.appendChild(g);
          const b = el('button', 'btn btn-primary btn-sm', btnText);
          b.onclick = onClick;
          w.appendChild(b);
          box.appendChild(w);
        };

        card('插件', '安装扩展、注入工具与钩子、在线启用禁用', '管理插件', () => {
          if (window.ExtCenter) window.ExtCenter.openPlugins();
        });

        card('工具工坊', '查看 AI 自己造的工具、读源码、删除', '打开工坊', () => {
          if (window.ExtCenter) window.ExtCenter.openToolsmith();
        });

        const tip = el('div');
        tip.style.cssText = 'margin-top:16px;padding:11px 13px;background:var(--bg-3);border:1px solid var(--line-soft);border-radius:var(--radius);font-size:11.5px;color:var(--muted);line-height:1.75';
        tip.textContent = '想让 AI 自己造工具？直接在对话里说需求，比如「做一个能查 GitHub 用户仓库数的工具」。AI 会写代码、试跑、注册，下一轮就能用。';
        box.appendChild(tip);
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
        { key: 'monetize', label: '发布与变现' },
        { key: 'retrieval', label: '检索' },
        { key: 'ext', label: '插件与工坊' },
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
        logo.src = '/logo.svg';
        logo.style.cssText = 'width:64px;height:64px;border-radius:16px;margin-bottom:14px';
        hero.appendChild(logo);
        const h = el('div', null, 'MOS 魔思');
        h.style.cssText = 'font-size:22px;font-weight:650;margin-bottom:6px';
        hero.appendChild(h);
        const _mv = (document.querySelector('meta[name="moss-version"]') || {}).content || '';
        const v = el('div', null, _mv ? 'v' + _mv : '');
        v.style.cssText = 'font-size:12px;color:var(--muted);font-family:var(--mono)';
        hero.appendChild(v);
        box.appendChild(hero);

        const intro = el('div');
        intro.style.cssText = 'font-size:13px;color:var(--text-2);line-height:1.9;text-align:center;margin-bottom:22px';
        intro.innerHTML =
          '本地任务图智能体<br>' +
          '工具注册 / 钩子 / 审批 / ReAct / DAG 执行器';
        box.appendChild(intro);

        const grid = el('div', 'stat-grid');
        const card = (k, v2) => {
          const c = el('div', 'stat-card');
          c.appendChild(el('div', 'k', k));
          c.appendChild(el('div', 'v', v2));
          grid.appendChild(c);
        };
        card('执行引擎', 'DAG + ReAct');
        card('外部依赖', '0');
        card('数据位置', '本机');
        card('协议', 'MIT');
        box.appendChild(grid);

        const note = el('div');
        note.style.cssText = 'font-size:11.5px;color:var(--muted-dim);line-height:1.9;margin-top:18px;text-align:center';
        note.innerHTML = '所有会话、配置、知识库都保存在本机数据目录，不上传。';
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
        // 用 textContent 构造：lanIp/port 虽来自服务端环境，也不拼进 innerHTML
        const line1 = el('div', null, `监听: ${remote.lanIp}:${remote.port}`);
        const line2 = el('div', null, `局域网访问: http://${remote.lanIp}:${remote.port}`);
        info.appendChild(line1);
        info.appendChild(line2);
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
