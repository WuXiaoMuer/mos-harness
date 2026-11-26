'use strict';
/**
 * Agent Harness 前端面板
 * 工具 / 钩子 / 审批 / 子代理 / 计划 / 运行
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const el = (t, c, x) => {
    const e = document.createElement(t);
    if (c) e.className = c;
    if (x != null) e.textContent = x;
    return e;
  };
  const ic = (n, s = 13) => (window.Icons ? window.Icons.icon(n, s) : '');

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

  // ═════════════ 工具面板 ═════════════
  async function openTools() {
    const render = async (key, box) => {
      box.innerHTML = '';
      const data = await api('GET', '/api/harness/tools');

      if (key === 'list') {
        const head = el('div');
        head.style.cssText = 'display:flex;align-items:center;gap:10px;margin-bottom:14px';
        const s = el('span', null, `共 ${data.stats.total} 个工具`);
        s.style.cssText = 'font-size:12px;color:var(--muted);font-family:var(--mono);flex:1';
        head.appendChild(s);

        const add = el('button', 'btn btn-primary btn-sm', '＋ 注册插件');
        add.onclick = () => openPluginForm(render, key);
        head.appendChild(add);
        box.appendChild(head);

        const groups = {};
        for (const t of data.all) (groups[t.group] = groups[t.group] || []).push(t);

        for (const [g, list] of Object.entries(groups)) {
          const gtitle = el('div');
          gtitle.style.cssText = 'font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.6px;margin:14px 0 6px';
          gtitle.textContent = g;
          box.appendChild(gtitle);

          for (const t of list) {
            const row = el('div', 'item-row');
            const g2 = el('div', 'grow');
            const nm = el('div', 't');
            nm.style.fontFamily = 'var(--mono)';
            nm.textContent = t.name;
            g2.appendChild(nm);
            g2.appendChild(el('div', 'm', t.desc));
            row.appendChild(g2);

            const dangerTag = el('span', 'ti-state ' + (t.danger === 'exec' || t.danger === 'net' ? 'err' : t.danger === 'write' ? 'running' : 'done'),
              t.danger);
            dangerTag.style.flex = '0 0 auto';
            row.appendChild(dangerTag);

            if (t.source === 'plugin') {
              const del = el('button', 'btn btn-danger btn-sm', '卸载');
              del.onclick = async () => {
                if (!confirm(`卸载插件工具 ${t.name}？`)) return;
                await api('DELETE', `/api/harness/tools/${t.name}`);
                render(key, box);
              };
              row.appendChild(del);
            }
            box.appendChild(row);
          }
        }
      }

      if (key === 'add') {
        openPluginForm(render, key);
      }
    };

    P.drawer.open('Agent 工具', [
      { key: 'list', label: '工具清单' },
      { key: 'add', label: '注册插件' },
    ], 'list', render);
  }

  function openPluginForm(render, key) {
    const box = $('drawerBody');
    box.innerHTML = '';
    box.appendChild(el('div', 'm', '注册一个外部 HTTP 工具。模型调用时，参数会 POST 到你的 endpoint。')).style.cssText =
      'font-size:12px;color:var(--muted);margin-bottom:16px;line-height:1.7';

    const fields = {};
    const mk = (key2, label, placeholder, val = '') => {
      const f = el('div', 'field');
      f.appendChild(el('label', null, label));
      const i = el('input');
      i.type = 'text';
      i.value = val;
      i.placeholder = placeholder;
      f.appendChild(i);
      box.appendChild(f);
      fields[key2] = i;
    };

    mk('name', '工具名（模型调用时使用）', 'my_tool');
    mk('desc', '描述（告诉模型什么时候用）', '查询某个内部系统的数据');
    mk('group', '分组', 'plugin');
    mk('endpoint', 'Endpoint URL', 'https://example.com/tool');
    mk('danger', '危险等级 (safe/write/exec/net)', 'safe');

    const f = el('div', 'field');
    f.appendChild(el('label', null, '参数说明 JSON'));
    const ta = el('textarea');
    ta.rows = 4;
    ta.value = '{\n  "query": "string 搜索关键词",\n  "limit": "number? 返回条数"\n}';
    ta.style.fontFamily = 'var(--mono)';
    ta.style.fontSize = '12px';
    f.appendChild(ta);
    box.appendChild(f);
    fields.args = ta;

    const btn = el('button', 'btn btn-primary', '注册');
    btn.onclick = async () => {
      let args = {};
      try {
        args = JSON.parse(fields.args.value || '{}');
      } catch (e) {
        return alert('参数 JSON 解析失败: ' + e.message);
      }
      if (!fields.name.value.trim()) return alert('请填工具名');
      if (!fields.endpoint.value.trim()) return alert('请填 Endpoint');

      try {
        await api('POST', '/api/harness/tools', {
          name: fields.name.value.trim(),
          desc: fields.desc.value.trim(),
          group: fields.group.value.trim() || 'plugin',
          endpoint: fields.endpoint.value.trim(),
          danger: fields.danger.value.trim() || 'safe',
          args,
        });
        alert('注册成功');
        render('list', box);
      } catch (e) {
        alert('注册失败: ' + e.message);
      }
    };
    box.appendChild(btn);
  }

  // ═════════════ 钩子面板 ═════════════
  const HOOK_POINTS = [
    'session.start',
    'session.end',
    'user.message',
    'assistant.message',
    'tool.before',
    'tool.after',
    'task.step',
    'error',
  ];

  async function openHooks() {
    const render = async (key, box) => {
      box.innerHTML = '';
      const data = await api('GET', '/api/harness/hooks');

      if (key === 'list') {
        const head = el('div');
        head.style.cssText = 'font-size:12px;color:var(--muted);margin-bottom:14px;line-height:1.7';
        head.textContent = '钩子可以在关键节点拦截或改写行为。返回 { block: true, reason } 可阻断，返回 { modified } 可改写。';
        box.appendChild(head);

        if (!data.hooks.length) {
          box.appendChild(el('div', 'empty-hint', '还没有注册钩子'));
        } else {
          for (const h of data.hooks) {
            const row = el('div', 'item-row');
            const g = el('div', 'grow');
            g.appendChild(el('div', 't', h.point)).style.fontFamily = 'var(--mono)';
            g.appendChild(el('div', 'm', `${h.name} · 优先级 ${h.priority}`));
            row.appendChild(g);
            const del = el('button', 'btn btn-danger btn-sm', '删除');
            del.onclick = async () => {
              await api('DELETE', `/api/harness/hooks/${h.id}`);
              render(key, box);
            };
            row.appendChild(del);
            box.appendChild(row);
          }
        }

        const logBox = el('div');
        logBox.style.cssText = 'margin-top:18px';
        logBox.appendChild(el('div', 'm', '最近触发')).style.cssText =
          'font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.6px;margin-bottom:6px';
        for (const l of (data.log || []).slice(-15).reverse()) {
          const line = el('div', 'audit-line');
          line.appendChild(el('span', 'ts', new Date(l.at).toLocaleTimeString()));
          line.appendChild(el('span', l.blocked ? 'bad' : 'ok', l.blocked ? '✗' : '✓'));
          line.appendChild(el('span', null, l.point + (l.reason ? ' — ' + l.reason : '')));
          logBox.appendChild(line);
        }
        box.appendChild(logBox);
      }

      if (key === 'add') {
        const f = el('div', 'field');
        f.appendChild(el('label', null, '钩子点'));
        const sel = el('select');
        for (const p of HOOK_POINTS) {
          const o = el('option', null, p);
          o.value = p;
          sel.appendChild(o);
        }
        f.appendChild(sel);
        box.appendChild(f);

        const f2 = el('div', 'field');
        f2.appendChild(el('label', null, '脚本'));
        const ta = el('textarea');
        ta.rows = 8;
        ta.style.fontFamily = 'var(--mono)';
        ta.style.fontSize = '12px';
        ta.value = `// payload 是钩子数据，ctx 是上下文
// 返回 { block: true, reason: '...' } 可阻断
// 返回 { modified: '新内容' } 可改写
if (payload.text && payload.text.includes('敏感词')) {
  return { block: true, reason: '包含敏感词' };
}`;
        f2.appendChild(ta);
        box.appendChild(f2);

        const btn = el('button', 'btn btn-primary', '注册钩子');
        btn.onclick = async () => {
          try {
            await api('POST', '/api/harness/hooks', { point: sel.value, script: ta.value, name: 'custom' });
            alert('注册成功');
            render('list', box);
          } catch (e) {
            alert('注册失败: ' + e.message);
          }
        };
        box.appendChild(btn);
      }
    };

    P.drawer.open('钩子', [
      { key: 'list', label: '已注册' },
      { key: 'add', label: '新增' },
    ], 'list', render);
  }

  // ═════════════ 审批规则面板 ═════════════
  async function openApproval() {
    const render = async (key, box) => {
      box.innerHTML = '';
      const data = await api('GET', '/api/harness/approval');

      if (key === 'rules') {
        const head = el('div');
        head.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:14px';
        const t = el('span', null, `${data.rules.length} 条规则`);
        t.style.cssText = 'font-size:12px;color:var(--muted);font-family:var(--mono);flex:1';
        head.appendChild(t);
        const rst = el('button', 'btn btn-ghost btn-sm', '恢复默认');
        rst.onclick = async () => {
          await api('POST', '/api/harness/approval/reset', {});
          render(key, box);
        };
        head.appendChild(rst);
        box.appendChild(head);

        const rbox = el('div');
        box.appendChild(rbox);

        const draw = () => {
          rbox.innerHTML = '';
          data.rules.forEach((r, i) => {
            const row = el('div', 'item-row');
            row.style.alignItems = 'flex-start';
            const g = el('div', 'grow');

            const top = el('div');
            top.style.cssText = 'display:flex;align-items:center;gap:6px;margin-bottom:3px';
            const nameEl = el('span', null, r.tool || '*');
            nameEl.style.fontFamily = 'var(--mono)';
            nameEl.style.fontSize = '12px';
            top.appendChild(nameEl);
            const act = el('span', 'ti-state ' + (r.action === 'deny' ? 'err' : r.action === 'ask' ? 'running' : 'done'), r.action);
            top.appendChild(act);
            g.appendChild(top);

            const meta = [];
            if (r.danger) meta.push(`危险=${r.danger}`);
            if (r.pathPattern) meta.push(`路径=${r.pathPattern}`);
            if (r.commandPattern) meta.push(`命令~${r.commandPattern}`);
            if (r.reason) meta.push(r.reason);
            g.appendChild(el('div', 'm', meta.join(' · ')));
            row.appendChild(g);

            const tgl = el('label', 'switch');
            const cb = el('input');
            cb.type = 'checkbox';
            cb.checked = !!r.enabled;
            cb.onchange = async () => {
              r.enabled = cb.checked;
              await api('PUT', '/api/harness/approval', { rules: data.rules });
            };
            tgl.appendChild(cb);
            tgl.appendChild(el('span', 'track'));
            row.appendChild(tgl);

            const del = el('button', 'btn btn-danger btn-sm', '×');
            del.onclick = async () => {
              data.rules.splice(i, 1);
              await api('PUT', '/api/harness/approval', { rules: data.rules });
              render(key, box);
            };
            row.appendChild(del);
            rbox.appendChild(row);
          });

          const add = el('button', 'btn btn-ghost btn-sm', '＋ 添加规则');
          add.onclick = async () => {
            data.rules.push({
              id: 'r_' + Math.random().toString(36).slice(2, 8),
              enabled: true,
              tool: '*',
              action: 'ask',
              reason: '新规则',
            });
            await api('PUT', '/api/harness/approval', { rules: data.rules });
            render(key, box);
          };
          rbox.appendChild(add);
        };
        draw();
      }

      if (key === 'pending') {
        box.appendChild(el('div', 'm', '等待用户确认的调用')).style.cssText =
          'font-size:12px;color:var(--muted);margin-bottom:14px';
        if (!data.pending.length) {
          box.appendChild(el('div', 'empty-hint', '没有待审批的调用'));
          return;
        }
        for (const p of data.pending) {
          const row = el('div', 'item-row');
          const g = el('div', 'grow');
          g.appendChild(el('div', 't', p.tool)).style.fontFamily = 'var(--mono)';
          g.appendChild(el('div', 'm', p.reason || ''));
          row.appendChild(g);

          const ok = el('button', 'btn btn-primary btn-sm', '允许');
          ok.onclick = async () => {
            await api('POST', '/api/harness/approval/resolve', { id: p.id, approved: true });
            render(key, box);
          };
          row.appendChild(ok);

          const no = el('button', 'btn btn-danger btn-sm', '拒绝');
          no.onclick = async () => {
            await api('POST', '/api/harness/approval/resolve', { id: p.id, approved: false, reason: '用户拒绝' });
            render(key, box);
          };
          row.appendChild(no);
          box.appendChild(row);
        }
      }
    };

    P.drawer.open('审批策略', [
      { key: 'rules', label: '规则' },
      { key: 'pending', label: '待审批' },
    ], 'rules', render);
  }

  // ═════════════ 子代理 / 计划面板 ═════════════
  async function openAgents() {
    const render = async (key, box) => {
      box.innerHTML = '';
      const st = await api('GET', '/api/configs');
      const cfg = st.configs.find((c) => c.id === st.activeId) || st.configs[0];

      if (key === 'plan') {
        box.appendChild(el('div', 'm', '让模型把目标拆成可执行步骤')).style.cssText =
          'font-size:12px;color:var(--muted);margin-bottom:12px';
        const f = el('div', 'field');
        const ta = el('textarea');
        ta.rows = 4;
        ta.placeholder = '描述你的目标…';
        f.appendChild(ta);
        box.appendChild(f);

        const btn = el('button', 'btn btn-primary', '生成计划');
        btn.onclick = async () => {
          if (!ta.value.trim()) return alert('先写点东西');
          btn.disabled = true;
          btn.textContent = '规划中…';
          try {
            const r = await api('POST', '/api/harness/plan', { prompt: ta.value.trim(), configId: cfg.id });
            const out = el('div');
            out.style.marginTop = '14px';
            r.steps.forEach((s, i) => {
              const row = el('div', 'item-row');
              const num = el('span');
              num.style.cssText =
                'width:20px;height:20px;flex:0 0 20px;border-radius:5px;background:var(--accent-dim);color:var(--accent);display:grid;place-items:center;font-size:11px;font-family:var(--mono)';
              num.textContent = String(i + 1);
              row.appendChild(num);
              const g = el('div', 'grow');
              g.appendChild(el('div', 't', s));
              row.appendChild(g);
              out.appendChild(row);
            });
            box.appendChild(out);
          } catch (e) {
            alert('规划失败: ' + e.message);
          }
          btn.disabled = false;
          btn.textContent = '生成计划';
        };
        box.appendChild(btn);
      }

      if (key === 'sub') {
        box.appendChild(el('div', 'm', '子代理在独立上下文中执行一个自包含子任务')).style.cssText =
          'font-size:12px;color:var(--muted);margin-bottom:12px';

        const f = el('div', 'field');
        f.appendChild(el('label', null, '子任务'));
        const ta = el('textarea');
        ta.rows = 4;
        ta.placeholder = '例如：统计 src 目录下所有 .js 文件的行数，输出结果';
        f.appendChild(ta);
        box.appendChild(f);

        const btn = el('button', 'btn btn-primary', '启动子代理');
        btn.onclick = async () => {
          if (!ta.value.trim()) return alert('先写子任务');
          btn.disabled = true;
          btn.textContent = '执行中…';
          const out = el('div');
          out.style.marginTop = '14px';
          box.appendChild(out);
          try {
            const r = await api('POST', '/api/harness/subagent', { task: ta.value.trim(), configId: cfg.id });
            const row = el('div', 'item-row');
            const g = el('div', 'grow');
            g.appendChild(el('div', 't', r.finalText || '(无输出)'));
            g.appendChild(el('div', 'm', `${r.steps} 步 · ${r.durationMs}ms · ${r.toolCalls.length} 次工具调用`));
            row.appendChild(g);
            out.appendChild(row);
          } catch (e) {
            out.appendChild(el('div', 'err-box', e.message));
          }
          btn.disabled = false;
          btn.textContent = '启动子代理';
        };
        box.appendChild(btn);
      }

      if (key === 'parallel') {
        box.appendChild(el('div', 'm', '并行启动多个子代理（每个独立上下文）')).style.cssText =
          'font-size:12px;color:var(--muted);margin-bottom:12px';

        const f = el('div', 'field');
        f.appendChild(el('label', null, '子任务（每行一个）'));
        const ta = el('textarea');
        ta.rows = 6;
        ta.placeholder = '统计 src 目录行数\n找出所有 TODO 注释\n列出 README 中的标题';
        f.appendChild(ta);
        box.appendChild(f);

        const btn = el('button', 'btn btn-primary', '并行执行');
        btn.onclick = async () => {
          const tasks = ta.value.split('\n').map((s) => s.trim()).filter(Boolean);
          if (!tasks.length) return alert('至少写一个任务');
          btn.disabled = true;
          btn.textContent = '执行中…';
          const out = el('div');
          out.style.marginTop = '14px';
          box.appendChild(out);
          try {
            const r = await api('POST', '/api/harness/parallel', { tasks, configId: cfg.id });
            r.results.forEach((x, i) => {
              const row = el('div', 'item-row');
              const num = el('span');
              num.style.cssText =
                'width:20px;height:20px;flex:0 0 20px;border-radius:5px;background:var(--accent-dim);color:var(--accent);display:grid;place-items:center;font-size:11px;font-family:var(--mono)';
              num.textContent = String(i + 1);
              row.appendChild(num);
              const g = el('div', 'grow');
              g.appendChild(el('div', 't', x.finalText || '(无输出)'));
              g.appendChild(el('div', 'm', `${x.steps} 步 · ${x.durationMs}ms`));
              row.appendChild(g);
              out.appendChild(row);
            });
          } catch (e) {
            out.appendChild(el('div', 'err-box', e.message));
          }
          btn.disabled = false;
          btn.textContent = '并行执行';
        };
        box.appendChild(btn);
      }

      if (key === 'run') {
        box.appendChild(el('div', 'm', '以 Agent 模式运行：模型自主决定调用哪些工具，直到得出结论')).style.cssText =
          'font-size:12px;color:var(--muted);margin-bottom:12px;line-height:1.7';

        const f = el('div', 'field');
        f.appendChild(el('label', null, '任务'));
        const ta = el('textarea');
        ta.rows = 4;
        ta.placeholder = '例如：读取工作区里的 notes.md，统计行数并写入 result.txt';
        f.appendChild(ta);
        box.appendChild(f);

        const logBox = el('div');
        logBox.style.cssText = 'margin-top:12px;max-height:280px;overflow-y:auto';
        box.appendChild(logBox);

        const btn = el('button', 'btn btn-primary', '启动 Agent');
        btn.onclick = async () => {
          if (!ta.value.trim()) return alert('先写任务');
          btn.disabled = true;
          btn.textContent = '运行中…';
          logBox.innerHTML = '';

          try {
            const res = await fetch('/api/harness/run', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ prompt: ta.value.trim(), configId: cfg.id }),
            });
            const reader = res.body.getReader();
            const dec = new TextDecoder();
            let buf = '';
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              let idx;
              while ((idx = buf.indexOf('\n\n')) >= 0) {
                const raw = buf.slice(0, idx).trim();
                buf = buf.slice(idx + 2);
                if (!raw.startsWith('data:')) continue;
                let ev;
                try {
                  ev = JSON.parse(raw.slice(5).trim());
                } catch {
                  continue;
                }
                const line = el('div', 'audit-line');
                line.appendChild(el('span', 'ts', new Date(ev.at || Date.now()).toLocaleTimeString()));
                line.appendChild(el('span', ev.type.includes('error') ? 'bad' : 'ok', ev.type));
                line.appendChild(el('span', null, ev.type === 'token' ? ev.text : ev.name || ev.error || ev.finalText?.slice(0, 60) || ''));
                logBox.appendChild(line);
                logBox.scrollTop = logBox.scrollHeight;
              }
            }
          } catch (e) {
            logBox.appendChild(el('div', 'err-box', e.message));
          }
          btn.disabled = false;
          btn.textContent = '启动 Agent';
        };
        box.appendChild(btn);
      }
    };

    P.drawer.open('Agent', [
      { key: 'plan', label: '规划' },
      { key: 'sub', label: '子代理' },
      { key: 'parallel', label: '并行' },
      { key: 'run', label: 'Agent 运行' },
    ], 'plan', render);
  }

  // ═════════════ 挂载 ═════════════
  const P = {
    drawer: {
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
      close() {
        $('drawerMask').classList.add('hidden');
      },
    },
  };
  window.Panels = window.Panels || {};
  Object.assign(window.Panels, {
    openHarnessTools: openTools,
    openHarnessHooks: openHooks,
    openHarnessApproval: openApproval,
    openHarnessAgents: openAgents,
    harnessDrawer: P.drawer,
  });
})();
