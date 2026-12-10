'use strict';
/**
 * Agent 预设 —— 前端独立管理面板
 *
 * 原来「管理 Agent 预设」直接跳转到后台管理（window.Admin.open('agents')），
 * 用户在前端想改个预设得先进入全屏后台，体验割裂。
 *
 * 这里做一个前端抽屉，功能对齐后台：
 *  - 列出所有预设，点击切换当前使用
 *  - 新建 / 编辑 / 删除
 *  - 编辑：名称、定位、头像、系统提示、工具白名单、绑定模型、最大步数、温度
 *  - 导入 / 导出 .moss 包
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

  let cache = { agents: [], active: 'agent_default', models: [] };

  async function load() {
    cache = await jget('/api/agents');
    return cache;
  }

  /** 打开 Agent 管理 */
  async function open() {
    const P = window.Panels;
    if (!P || !P.drawer) {
      // 兜底：没有抽屉就跳后台
      window.Admin?.open?.('agents');
      return;
    }
    try {
      await load();
    } catch (e) {
      alert('加载 Agent 预设失败：' + e.message);
      return;
    }

    let editing = null;   // null=列表，对象=编辑

    const render = (key, box) => {
      box.innerHTML = '';
      if (editing) renderEdit(box, editing, () => { editing = null; render(key, box); });
      else renderList(box, key, (a) => { editing = a; render(key, box); });
    };

    P.drawer.open(
      'Agent 预设',
      [{ key: 'agents', label: '预设列表' }],
      'agents',
      render,
    );
  }

  // ───────── 列表 ─────────
  function renderList(box, key, onEdit) {
    const intro = el('div', 'm',
      '预设 = 人设 + 系统提示 + 工具白名单 + 可选模型。点一下切换当前使用的 Agent；导出为 .moss 包可分发给别人。');
    intro.style.cssText = 'font-size:12px;color:var(--muted);margin-bottom:16px;line-height:1.7';
    box.appendChild(intro);

    const bar = el('div');
    bar.style.cssText = 'display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap';
    const add = el('button', 'btn btn-primary btn-sm', '＋ 新建预设');
    add.onclick = () => onEdit({ name: '', role: '', systemPrompt: '', tools: ['fs_read', 'fs_list'], model: null, maxSteps: 8, temperature: null, avatar: 'M', kbDocs: [] });
    bar.appendChild(add);

    const imp = el('button', 'btn btn-ghost btn-sm', '导入 .moss');
    imp.onclick = () => importPack(() => renderList(box, key, onEdit));
    bar.appendChild(imp);

    if (window.Admin) {
      const adv = el('button', 'btn btn-ghost btn-sm', '高级（后台）');
      adv.title = '知识库绑定、版本兼容检查等在后台完成';
      adv.onclick = () => { window.Panels.drawer.close?.(); window.Admin.open('agents'); };
      bar.appendChild(adv);
    }
    box.appendChild(bar);

    if (!cache.agents.length) {
      box.appendChild(el('div', 'm', '还没有预设'));
      return;
    }

    for (const a of cache.agents) {
      const isActive = a.id === cache.active;
      const row = el('div', 'item-row');
      row.style.cssText = 'cursor:pointer;align-items:center' + (isActive ? ';border-color:color-mix(in srgb, var(--accent) 45%, var(--line))' : '');

      const av = el('div', 'agent-avatar');
      av.style.cssText = 'width:34px;height:34px;border-radius:9px;display:grid;place-items:center;background:var(--bg-4);font-size:15px;flex:0 0 auto;overflow:hidden';
      const avv = String(a.avatar || 'M');
      if (/^data:image|^https?:/i.test(avv)) {
        const im = el('img');
        im.src = avv;
        im.style.cssText = 'width:100%;height:100%;object-fit:cover';
        av.appendChild(im);
      } else {
        av.textContent = avv;
      }
      row.appendChild(av);

      const g = el('div', 'grow');
      const t = el('div', 't', a.name || '未命名');
      g.appendChild(t);
      const bits = [];
      if (a.role) bits.push(a.role);
      if (a.model) bits.push('模型: ' + (cache.models.find((m) => m.id === a.model)?.name || a.model));
      bits.push(a.tools === null ? '全部工具' : (a.tools || []).length + ' 个工具');
      if (a.maxSteps) bits.push(a.maxSteps + ' 步');
      g.appendChild(el('div', 'm', bits.join(' · ')));
      row.appendChild(g);

      if (isActive) {
        const badge = el('span', 'chip ok', '使用中');
        row.appendChild(badge);
      }

      // 点击行 = 切换
      row.onclick = async (e) => {
        if (e.target.closest('button')) return;
        if (isActive) { onEdit(a); return; }
        try {
          await jsend('POST', '/api/agents/active', { id: a.id });
          await load();
          window.dispatchEvent(new CustomEvent('moss:agents-changed'));
          renderList(box, key, onEdit);
        } catch (err) {
          alert('切换失败：' + err.message);
        }
      };

      const edit = el('button', 'btn btn-ghost btn-sm', '编辑');
      edit.onclick = (e) => { e.stopPropagation(); onEdit(a); };
      row.appendChild(edit);

      const exp = el('button', 'btn btn-ghost btn-sm', '导出');
      exp.onclick = (e) => { e.stopPropagation(); exportPack(a); };
      row.appendChild(exp);

      box.appendChild(row);
    }
  }

  // ───────── 编辑 ─────────
  function renderEdit(box, a, onDone) {
    const isNew = !a.id;
    box.appendChild(el('h3', null, isNew ? '新建预设' : '编辑 · ' + (a.name || '未命名')));

    const form = el('div');
    form.style.cssText = 'display:flex;flex-direction:column;gap:14px;max-width:560px';

    const field = (label, node, hint) => {
      const w = el('div');
      w.style.cssText = 'display:flex;flex-direction:column;gap:5px';
      const lb = el('label', null, label);
      lb.style.cssText = 'font-family:var(--mono);font-size:10.5px;letter-spacing:1.2px;text-transform:uppercase;color:var(--muted)';
      w.appendChild(lb);
      w.appendChild(node);
      if (hint) {
        const h = el('div', null, hint);
        h.style.cssText = 'font-size:11px;color:var(--muted-dim);line-height:1.6';
        w.appendChild(h);
      }
      form.appendChild(w);
      return node;
    };

    const inp = (val, ph) => {
      const i = el('input');
      i.value = val == null ? '' : String(val);
      if (ph) i.placeholder = ph;
      i.style.cssText = 'padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg-3);color:var(--text);font-size:13px;font-family:inherit';
      return i;
    };

    const name = field('名称', inp(a.name, '例如：代码审查员'));
    const role = field('定位（一句话）', inp(a.role, '例如：严格审查代码质量'));
    const avatar = field('头像', inp(a.avatar || 'M', '单个字符或 emoji'), '支持 emoji、单个字符，或图片 URL');

    const sp = el('textarea');
    sp.value = a.systemPrompt || '';
    sp.rows = 7;
    sp.placeholder = '你是一名……请遵循以下规则……';
    sp.style.cssText = 'padding:9px 11px;border-radius:8px;border:1px solid var(--line);background:var(--bg-3);color:var(--text);font-size:12.5px;font-family:var(--mono);line-height:1.65;resize:vertical';
    field('系统提示', sp, '这是预设的核心：告诉模型它是谁、要做什么、有什么约束');

    // 工具
    const toolBox = el('div');
    toolBox.style.cssText = 'display:flex;flex-wrap:wrap;gap:7px';
    const KNOWN = ['fs_read', 'fs_list', 'fs_write', 'shell', 'http', 'web_search', 'kb_search', 'memory'];
    const toolSet = new Set(a.tools === null ? KNOWN : (a.tools || []));
    const allChk = el('label');
    allChk.style.cssText = 'display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--text)';
    const allCb = el('input');
    allCb.type = 'checkbox';
    allCb.checked = a.tools === null;
    allChk.appendChild(allCb);
    allChk.appendChild(el('span', null, '全部工具'));
    toolBox.appendChild(allChk);
    for (const t of KNOWN) {
      const lb = el('label');
      lb.style.cssText = 'display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--text);padding:3px 8px;border:1px solid var(--line);border-radius:6px;cursor:pointer';
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = a.tools === null || toolSet.has(t);
      cb.disabled = a.tools === null;
      cb.dataset.tool = t;
      lb.appendChild(cb);
      lb.appendChild(el('span', null, t));
      toolBox.appendChild(lb);
    }
    allCb.onchange = () => {
      toolBox.querySelectorAll('input[data-tool]').forEach((c) => {
        c.disabled = allCb.checked;
        if (allCb.checked) c.checked = true;
      });
    };
    field('工具白名单', toolBox, '勾选「全部工具」表示不限制');

    // 模型
    const modelSel = el('select');
    modelSel.style.cssText = 'padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg-3);color:var(--text);font-size:13px';
    const opt0 = el('option', null, '跟随当前模型');
    opt0.value = '';
    modelSel.appendChild(opt0);
    for (const m of cache.models || []) {
      const o = el('option', null, `${m.name}${m.usable === false ? '（不可用）' : ''}`);
      o.value = m.id;
      o.selected = a.model === m.id;
      modelSel.appendChild(o);
    }
    field('绑定模型', modelSel, '留空则用输入框上方当前选的模型');

    // 步数 + 温度
    const row2 = el('div');
    row2.style.cssText = 'display:flex;gap:14px';
    const steps = el('input');
    steps.type = 'number'; steps.min = 1; steps.max = 50;
    steps.value = a.maxSteps == null ? 8 : a.maxSteps;
    steps.style.cssText = 'width:90px;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg-3);color:var(--text);font-size:13px';
    const w1 = el('div');
    w1.style.cssText = 'display:flex;flex-direction:column;gap:5px';
    const l1 = el('label', null, '最大步数');
    l1.style.cssText = 'font-family:var(--mono);font-size:10.5px;letter-spacing:1.2px;text-transform:uppercase;color:var(--muted)';
    w1.appendChild(l1); w1.appendChild(steps);

    const temp = el('input');
    temp.type = 'number'; temp.min = 0; temp.max = 2; temp.step = 0.1;
    temp.value = a.temperature == null ? '' : a.temperature;
    temp.placeholder = '默认';
    temp.style.cssText = 'width:90px;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg-3);color:var(--text);font-size:13px';
    const w2 = el('div');
    w2.style.cssText = 'display:flex;flex-direction:column;gap:5px';
    const l2 = el('label', null, '温度');
    l2.style.cssText = 'font-family:var(--mono);font-size:10.5px;letter-spacing:1.2px;text-transform:uppercase;color:var(--muted)';
    w2.appendChild(l2); w2.appendChild(temp);

    row2.appendChild(w1); row2.appendChild(w2);
    form.appendChild(row2);

    box.appendChild(form);

    // 操作
    const acts = el('div');
    acts.style.cssText = 'display:flex;gap:9px;margin-top:22px;flex-wrap:wrap';
    const save = el('button', 'btn btn-primary btn-sm', isNew ? '创建' : '保存');
    save.onclick = async () => {
      const tools = allCb.checked
        ? null
        : [...toolBox.querySelectorAll('input[data-tool]')].filter((c) => c.checked).map((c) => c.dataset.tool);
      const body = {
        name: name.value.trim() || '未命名预设',
        role: role.value.trim(),
        avatar: (avatar.value.trim() || 'M').slice(0, 8),
        systemPrompt: sp.value,
        tools,
        model: modelSel.value || null,
        maxSteps: Number(steps.value) || 8,
        temperature: temp.value === '' ? null : Number(temp.value),
      };
      try {
        if (isNew) await jsend('POST', '/api/agents', body);
        else await jsend('PUT', '/api/agents/' + a.id, body);
        await load();
        window.dispatchEvent(new CustomEvent('moss:agents-changed'));
        onDone();
      } catch (e) {
        alert('保存失败：' + e.message);
      }
    };
    acts.appendChild(save);

    const cancel = el('button', 'btn btn-ghost btn-sm', '取消');
    cancel.onclick = onDone;
    acts.appendChild(cancel);

    if (!isNew && !a.builtin) {
      const del = el('button', 'btn btn-danger btn-sm', '删除');
      del.style.marginLeft = 'auto';
      del.onclick = async () => {
        if (!confirm(`删除预设「${a.name}」？`)) return;
        try {
          await jsend('DELETE', '/api/agents/' + a.id);
          await load();
          window.dispatchEvent(new CustomEvent('moss:agents-changed'));
          onDone();
        } catch (e) {
          alert('删除失败：' + e.message);
        }
      };
      acts.appendChild(del);
    }
    box.appendChild(acts);
  }

  // ───────── 导入 / 导出 ─────────
  function exportPack(a) {
    const url = '/api/agents/' + a.id + '/export?kb=0&sign=0';
    const tok = (() => { try { return localStorage.getItem('moss-token') || ''; } catch { return ''; } })();
    fetch(url, { headers: tok ? { authorization: 'Bearer ' + tok } : {} })
      .then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.blob();
      })
      .then((blob) => {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `moss-agent-${Date.now()}.moss`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      })
      .catch((e) => alert('导出失败：' + e.message));
  }

  function importPack(onDone) {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.moss,.json';
    inp.onchange = async () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      try {
        const text = await f.text();
        const pack = JSON.parse(text);
        const j = await jsend('POST', '/api/agents/import', pack);
        await load();
        window.dispatchEvent(new CustomEvent('moss:agents-changed'));
        alert(`导入成功${j.compat && j.compat.ok === false ? '\n（警告：' + j.compat.message + '）' : ''}`);
        onDone && onDone();
      } catch (e) {
        alert('导入失败：' + e.message);
      }
    };
    inp.click();
  }

  window.AgentCenter = { open, load, get cache() { return cache; } };
})();
