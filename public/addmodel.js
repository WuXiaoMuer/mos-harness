'use strict';
/**
 * 添加模型的向导式面板
 * - 服务商预设模板（MOSS / OpenAI / DeepSeek / Claude / Ollama / 自定义）
 * - 自动拉取模型列表
 * - 创建后立即测试连通性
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

  // ── 服务商模板 ──
  const PROVIDERS = [
    {
      id: 'moss',
      name: 'MOSS 官方',
      icon: '🌙',
      baseUrl: 'https://api.mosi.cn',
      protocol: 'openai-chat',
      models: ['nex-n2.6', 'moss-vl-1.0'],
      hint: '限时免费，需要 api.mosi.cn 的 Key',
      keyHint: 'sk-...',
    },
    {
      id: 'openai',
      name: 'OpenAI',
      icon: '⬡',
      baseUrl: 'https://api.openai.com',
      protocol: 'openai-chat',
      models: ['gpt-4o', 'gpt-4o-mini', 'o3-mini'],
      hint: '官方 API，按量计费',
      keyHint: 'sk-proj-...',
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      icon: '🐋',
      baseUrl: 'https://api.deepseek.com',
      protocol: 'openai-chat',
      models: ['deepseek-chat', 'deepseek-reasoner'],
      hint: '兼容 OpenAI 接口',
      keyHint: 'sk-...',
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      icon: '◆',
      baseUrl: 'https://api.anthropic.com',
      protocol: 'anthropic-messages',
      models: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5'],
      hint: '使用 Messages 协议',
      keyHint: 'sk-ant-...',
    },
    {
      id: 'ollama',
      name: '本地 Ollama',
      icon: '🦙',
      baseUrl: 'http://127.0.0.1:11434',
      protocol: 'openai-chat',
      models: ['llama3.2', 'qwen2.5', 'deepseek-r1'],
      hint: '本地运行，无需 Key',
      keyHint: '留空即可',
      noKey: true,
    },
    {
      id: 'openrouter',
      name: 'OpenRouter 免费',
      icon: '🆓',
      baseUrl: 'https://openrouter.ai/api',
      protocol: 'openai-chat',
      models: [
        'nvidia/nemotron-3.5-lightning:free',
        'nvidia/nemotron-3.5-super-vl:free',
        'google/gemma-4-31b-it:free',
        'meta/muse-ember-1.1:free',
        'openrouter/free',
      ],
      hint: '免费模型池，每天 50 次；额度紧，建议配合「免费额度池」多通道调度',
      keyHint: 'sk-or-v1-...',
      freeDailyBudget: 50,
      free: true,
    },
    {
      id: 'zhipu',
      name: '智谱 GLM 免费',
      icon: '🆓',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      protocol: 'openai-chat',
      models: ['glm-4.7-flash', 'glm-4-flash'],
      hint: 'GLM-Flash 系列免费额度，推理模型注意 max_tokens ≥ 2048',
      keyHint: 'xxxxx.xxxxx',
      free: true,
    },
    {
      id: 'gemini',
      name: 'Gemini 免费档',
      icon: '🆓',
      baseUrl: 'https://generativelanguage.googleapis.com',
      protocol: 'gemini',
      models: ['gemini-flash-latest', 'gemini-3-flash-preview'],
      hint: '免费档有每分钟/每天限额；部分地区需要代理',
      keyHint: 'AIza... 或 AQ....',
      free: true,
    },
    {
      id: 'chatanywhere',
      name: 'ChatAnywhere',
      icon: '💠',
      baseUrl: 'https://api.chatanywhere.tech',
      protocol: 'openai-chat',
      models: [
        'deepseek-v4.1-flash',
        'deepseek-v4.1-flash-1017',
        'deepseek-v3.2',
        'gpt-4o-mini',
        'gpt-5-nano',
      ],
      hint: '免费 Key 可用。最便宜是 deepseek-v4.1-flash（输入 1 / 输出 4 CA per M）。' +
            '注意 deepseek-chat 已失效（会挂到超时），别选。',
      keyHint: 'sk-...',
      free: true,
    },
    {
      id: 'opencode',
      name: 'OpenCode 免费',
      icon: '🆓',
      baseUrl: 'opencode',
      protocol: 'opencode',
      models: [],
      hint: '本机 opencode 自带免费模型，额度独立、无需 Key；一键导入后自动进免费池',
      keyHint: '无需 Key',
      noKey: true,
      free: true,
    },
    {
      id: 'custom',
      name: '自定义中转',
      icon: '⚙',
      baseUrl: '',
      protocol: 'openai-chat',
      models: [],
      hint: '任何 OpenAI 兼容端点',
      keyHint: 'sk-...',
    },
  ];

  async function openAddModel(onDone) {
    const P = window.Panels;
    if (!P || !P.drawer) return;

    // 草稿状态
    const draft = {
      provider: 'moss',
      name: '',
      baseUrl: 'https://api.mosi.cn',
      apiKey: '',
      model: 'nex-n2.6',
      protocol: 'openai-chat',
      maxTokens: 8192,
      concurrency: 3,
      contextBudget: 24000,
      reasoningEffort: 'default',
      systemPrompt: '',
      fetchState: 'idle', // idle | loading | ok | fail
      fetchedModels: [],
      testState: 'idle',
      testMsg: '',
    };

    const render = (key, box) => {
      box.innerHTML = '';

      // ── 第 1 步：选服务商 ──
      if (key === 'provider') {
        const intro = el('div');
        intro.style.cssText = 'font-size:12px;color:var(--muted);margin-bottom:14px;line-height:1.7';
        intro.textContent = '选择服务商后会自动填好接口地址和协议，你只需补上 API Key。';
        box.appendChild(intro);

        const grid = el('div');
        grid.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px';
        for (const p of PROVIDERS) {
          const on = draft.provider === p.id;
          const card = el('div');
          card.style.cssText = `
            border:2px solid ${on ? 'var(--accent)' : 'var(--line)'};
            border-radius:11px;padding:12px;cursor:pointer;background:var(--bg-3);
            ${on ? 'box-shadow:0 0 0 3px var(--accent-dim)' : ''}
          `;
          const head = el('div');
          head.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:6px';
          const ic = el('span', null, p.icon);
          ic.style.cssText = 'font-size:18px';
          head.appendChild(ic);
          const nm = el('span', null, p.name);
          nm.style.cssText = 'font-size:13px;font-weight:600;color:var(--text)';
          head.appendChild(nm);
          card.appendChild(head);

          const hint = el('div', null, p.hint);
          hint.style.cssText = 'font-size:11px;color:var(--muted);line-height:1.5';
          card.appendChild(hint);

          card.onclick = async () => {
            draft.provider = p.id;
            draft.baseUrl = p.baseUrl;
            draft.protocol = p.protocol;
            draft.model = p.models[0] || '';
            draft.name = p.models[0] ? `${p.name} · ${p.models[0]}` : p.name;
            draft.fetchedModels = [];
            draft.fetchState = 'idle';
            draft.testState = 'idle';
            // 免费通道自动带额度标记，进「免费额度池」参与调度
            draft.free = !!p.free;
            draft.freeDailyBudget = p.freeDailyBudget || 0;

            // opencode 特殊：不是填 Key，而是探测本机安装并一键导入全部免费模型
            if (p.id === 'opencode') {
              try {
                const st = await api('GET', '/api/opencode/status');
                if (!st.installed) {
                  alert('本机未安装 opencode。\n\n先执行：npm i -g opencode-ai\n装好后重试。');
                  return;
                }
                const n = st.free ? st.free.length : 0;
                if (!n) {
                  alert('opencode 已安装，但没有发现免费模型。');
                  return;
                }
                if (!confirm(`检测到 opencode，有 ${n} 个免费模型。\n\n全部导入？（额度独立，无需 Key）`)) return;
                const r = await api('POST', '/api/opencode/import', {});
                alert(`已导入 ${r.added} 个免费模型。\n它们会自动进入「免费额度池」参与调度。`);
                if (onDone) onDone();
                P.drawer.close();
                return;
              } catch (e) {
                alert('导入失败：' + e.message);
                return;
              }
            }

            render(key, box);
          };
          grid.appendChild(card);
        }
        box.appendChild(grid);
      }

      // ── 第 2 步：填连接信息 ──
      if (key === 'connect') {
        const prov = PROVIDERS.find((p) => p.id === draft.provider) || PROVIDERS[0];

        const tip = el('div');
        tip.style.cssText =
          'background:var(--accent-dim);border:1px solid color-mix(in srgb, var(--accent) 25%, transparent);color:var(--accent);padding:9px 12px;border-radius:8px;font-size:12px;margin-bottom:16px';
        tip.textContent = `当前服务商：${prov.icon} ${prov.name} — ${prov.hint}`;
        box.appendChild(tip);

        // 接口地址
        const f1 = el('div', 'field');
        f1.appendChild(el('label', null, '接口地址'));
        const i1 = el('input');
        i1.type = 'text';
        i1.value = draft.baseUrl;
        i1.placeholder = 'https://api.example.com';
        i1.oninput = () => (draft.baseUrl = i1.value.trim());
        f1.appendChild(i1);
        const h1 = el('div', 'm', '不用带 /v1，会自动补全');
        h1.style.cssText = 'font-size:11px;color:var(--muted-dim);margin-top:4px';
        f1.appendChild(h1);
        box.appendChild(f1);

        // API Key
        const f2 = el('div', 'field');
        f2.appendChild(el('label', null, prov.noKey ? 'API Key（本地服务可留空）' : 'API Key'));
        const i2 = el('input');
        i2.type = 'password';
        i2.value = draft.apiKey;
        i2.placeholder = prov.keyHint || 'sk-...';
        i2.oninput = () => (draft.apiKey = i2.value.trim());
        f2.appendChild(i2);
        box.appendChild(f2);

        // 模型 ID + 拉取
        const f3 = el('div', 'field');
        const lb3 = el('label');
        lb3.appendChild(el('span', null, '模型 ID'));
        const fetchBtn = el('button', 'btn btn-ghost btn-sm', '拉取列表');
        fetchBtn.style.cssText = 'font-size:11px;padding:2px 8px';
        fetchBtn.onclick = async () => {
          fetchBtn.textContent = '拉取中…';
          fetchBtn.disabled = true;
          try {
            const r = await api('POST', '/api/upstream-models', {
              baseUrl: draft.baseUrl,
              apiKey: draft.apiKey,
            });
            if (r.ok && r.models?.length) {
              draft.fetchedModels = r.models;
              draft.fetchState = 'ok';
              draft.testState = 'idle';
              render(key, box);
            } else {
              draft.fetchState = 'fail';
              draft.testMsg = r.error || `HTTP ${r.status}`;
              render(key, box);
            }
          } catch (e) {
            draft.fetchState = 'fail';
            draft.testMsg = e.message;
            render(key, box);
          }
        };
        lb3.appendChild(fetchBtn);
        f3.appendChild(lb3);

        // 有拉取结果就用下拉，否则手填
        if (draft.fetchState === 'ok' && draft.fetchedModels.length) {
          const sel = el('select');
          for (const m of draft.fetchedModels) {
            const o = el('option', null, m);
            o.value = m;
            if (draft.model === m) o.selected = true;
            sel.appendChild(o);
          }
          sel.onchange = () => (draft.model = sel.value);
          f3.appendChild(sel);
          const cnt = el('div', 'm', `共 ${draft.fetchedModels.length} 个可用模型`);
          cnt.style.cssText = 'font-size:11px;color:var(--ok);margin-top:4px';
          f3.appendChild(cnt);
        } else {
          const i3 = el('input');
          i3.type = 'text';
          i3.value = draft.model;
          i3.placeholder = prov.models[0] || 'model-id';
          i3.oninput = () => (draft.model = i3.value.trim());
          f3.appendChild(i3);

          if (draft.fetchState === 'fail') {
            const err = el('div', 'm', `拉取失败：${draft.testMsg}`);
            err.style.cssText = 'font-size:11px;color:var(--danger);margin-top:4px';
            f3.appendChild(err);
          } else if (prov.models.length) {
            // 快捷选择
            const chips = el('div');
            chips.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-top:6px';
            for (const m of prov.models) {
              const b = el('button', 'qp', m);
              b.onclick = () => {
                draft.model = m;
                render(key, box);
              };
              chips.appendChild(b);
            }
            f3.appendChild(chips);
          }
        }
        box.appendChild(f3);

        // 显示名称
        const f4 = el('div', 'field');
        f4.appendChild(el('label', null, '显示名称'));
        const i4 = el('input');
        i4.type = 'text';
        i4.value = draft.name || (prov.models[0] ? `${prov.name} · ${draft.model}` : prov.name);
        i4.placeholder = '给这个配置起个名字';
        i4.oninput = () => (draft.name = i4.value);
        f4.appendChild(i4);
        box.appendChild(f4);

        // 协议
        const f5 = el('div', 'field');
        f5.appendChild(el('label', null, '协议'));
        const sel5 = el('select');
        for (const [v, t] of [
          ['openai-chat', 'OpenAI Chat（最常用）'],
          ['openai-responses', 'OpenAI Responses'],
          ['anthropic-messages', 'Anthropic Messages'],
        ]) {
          const o = el('option', null, t);
          o.value = v;
          if (draft.protocol === v) o.selected = true;
          sel5.appendChild(o);
        }
        sel5.onchange = () => (draft.protocol = sel5.value);
        f5.appendChild(sel5);
        box.appendChild(f5);

        // 底部按钮
        const bar = el('div');
        bar.style.cssText = 'display:flex;gap:8px;margin-top:18px;padding-top:16px;border-top:1px solid var(--line)';

        const prev = el('button', 'btn btn-ghost', '← 上一步');
        prev.onclick = () => {
          // 切回服务商页
          const bar2 = $('drawerTabs');
          bar2.children[0].click();
        };
        bar.appendChild(prev);

        const sp = el('span');
        sp.style.flex = '1';
        bar.appendChild(sp);

        const testBtn = el('button', 'btn btn-ghost', draft.testState === 'loading' ? '测试中…' : '测试连接');
        testBtn.disabled = draft.testState === 'loading';
        testBtn.onclick = async () => {
          if (!draft.baseUrl) return;
          draft.testState = 'loading';
          render(key, box);
          try {
            const r = await (window.authFetch || fetch)('/api/upstream-models', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ baseUrl: draft.baseUrl, apiKey: draft.apiKey }),
            });
            const j = await r.json();
            if (j.ok) {
              draft.testState = 'ok';
              draft.fetchedModels = j.models || [];
              draft.fetchState = draft.fetchedModels.length ? 'ok' : 'idle';
              draft.testMsg = `连接成功，${draft.fetchedModels.length} 个模型`;
            } else {
              draft.testState = 'fail';
              draft.testMsg = j.error || `HTTP ${j.status}`;
            }
          } catch (e) {
            draft.testState = 'fail';
            draft.testMsg = e.message;
          }
          render(key, box);
        };
        bar.appendChild(testBtn);

        const save = el('button', 'btn btn-primary', '添加配置');
        save.onclick = async () => {
          if (!draft.baseUrl) return alert('请填写接口地址');
          if (!draft.model) return alert('请填写模型 ID');
          save.disabled = true;
          save.textContent = '添加中…';
          try {
            const name =
              (draft.name || '').trim() ||
              (PROVIDERS.find((p) => p.id === draft.provider)?.name || '自定义') + ' · ' + draft.model;
            const j = await api('POST', '/api/configs', {
              name,
              baseUrl: draft.baseUrl,
              apiKey: draft.apiKey,
              model: draft.model,
              protocol: draft.protocol,
              maxTokens: Number(draft.maxTokens) || 8192,
              concurrency: Number(draft.concurrency) || 3,
              contextBudget: Number(draft.contextBudget) || 24000,
              reasoningEffort: draft.reasoningEffort,
              systemPrompt: draft.systemPrompt,
              free: !!draft.free,
              freeDailyBudget: Number(draft.freeDailyBudget) || 0,
            });
            // 激活它
            if (j.config?.id) {
              await api('POST', `/api/configs/${j.config.id}/activate`, {}).catch(() => {});
            }
            if (window.App?.refreshConfigs) await window.App.refreshConfigs();
            if (onDone) onDone(j.config);
            P.drawer.close();
            renderToast(`已添加「${name}」`);
          } catch (e) {
            alert('添加失败：' + e.message);
            save.disabled = false;
            save.textContent = '添加配置';
          }
        };
        bar.appendChild(save);
        box.appendChild(bar);

        // 测试结果
        if (draft.testState === 'ok') {
          const ok = el('div');
          ok.style.cssText =
            'margin-top:12px;padding:9px 12px;border-radius:8px;font-size:12px;background:color-mix(in srgb, var(--ok) 10%, transparent);border:1px solid color-mix(in srgb, var(--ok) 32%, transparent);color:var(--ok)';
          ok.textContent = '✓ ' + draft.testMsg;
          box.appendChild(ok);
        } else if (draft.testState === 'fail') {
          const bad = el('div');
          bad.style.cssText =
            'margin-top:12px;padding:9px 12px;border-radius:8px;font-size:12px;background:color-mix(in srgb, var(--danger) 10%, transparent);border:1px solid color-mix(in srgb, var(--danger) 32%, transparent);color:var(--danger)';
          bad.textContent = '✗ ' + draft.testMsg;
          box.appendChild(bad);
        }
      }

      // ── 第 3 步：高级参数 ──
      if (key === 'advanced') {
        const intro = el('div');
        intro.style.cssText = 'font-size:12px;color:var(--muted);margin-bottom:16px;line-height:1.7';
        intro.textContent = '这些参数都有合理默认值，不确定就保持不动，之后随时可以在「参数」里改。';
        box.appendChild(intro);

        const num = (label, key2, val, hint) => {
          const f = el('div', 'field');
          f.appendChild(el('label', null, label));
          const i = el('input');
          i.type = 'number';
          i.value = val;
          i.oninput = () => (draft[key2] = i.value);
          f.appendChild(i);
          if (hint) {
            const h = el('div', 'm', hint);
            h.style.cssText = 'font-size:11px;color:var(--muted-dim);margin-top:4px';
            f.appendChild(h);
          }
          box.appendChild(f);
        };

        num('max_tokens（输出上限）', 'maxTokens', draft.maxTokens, '推理模型建议 ≥2048，否则正文可能为空');
        num('并发上限', 'concurrency', draft.concurrency, '超出会自动排队');
        num('上下文预算 (tokens)', 'contextBudget', draft.contextBudget, '超出会丢弃较早历史');

        const f = el('div', 'field');
        f.appendChild(el('label', null, '思考强度'));
        const sel = el('select');
        for (const [v, t] of [
          ['default', '默认'],
          ['none', '关闭思考'],
          ['low', '低'],
          ['medium', '中'],
          ['high', '高'],
        ]) {
          const o = el('option', null, t);
          o.value = v;
          if (draft.reasoningEffort === v) o.selected = true;
          sel.appendChild(o);
        }
        sel.onchange = () => (draft.reasoningEffort = sel.value);
        f.appendChild(sel);
        box.appendChild(f);

        const f2 = el('div', 'field');
        f2.appendChild(el('label', null, '系统提示词（可选）'));
        const ta = el('textarea');
        ta.rows = 4;
        ta.value = draft.systemPrompt;
        ta.placeholder = '给这个模型设定角色或规则…';
        ta.oninput = () => (draft.systemPrompt = ta.value);
        f2.appendChild(ta);
        box.appendChild(f2);

        const bar = el('div');
        bar.style.cssText = 'display:flex;gap:8px;margin-top:18px';
        const back = el('button', 'btn btn-ghost', '← 返回连接');
        back.onclick = () => $('drawerTabs').children[1].click();
        bar.appendChild(back);
        box.appendChild(bar);
      }
    };

    P.drawer.open(
      '添加模型配置',
      [
        { key: 'provider', label: '① 服务商' },
        { key: 'connect', label: '② 连接' },
        { key: 'advanced', label: '③ 高级' },
      ],
      'provider',
      render
    );
  }

  // 轻提示
  function renderToast(msg) {
    const t = document.createElement('div');
    t.textContent = msg;
    t.style.cssText = `
      position:fixed;left:50%;bottom:70px;transform:translateX(-50%);
      background:var(--ok);color:#fff;padding:9px 18px;border-radius:999px;
      font-size:13px;z-index:9999;box-shadow:0 8px 24px rgba(0,0,0,.35);
      opacity:0;transition:opacity .2s;
    `;
    document.body.appendChild(t);
    requestAnimationFrame(() => (t.style.opacity = '1'));
    setTimeout(() => {
      t.style.opacity = '0';
      setTimeout(() => t.remove(), 250);
    }, 2200);
  }

  function merge() {
    window.Panels = window.Panels || {};
    window.Panels.openAddModel = openAddModel;
    window.Panels.toast = renderToast;
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', merge);
  else merge();
})();
