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
    const r = await (window.authFetch || fetch)(p, o);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  };

  /** 读 SSE 事件流；每个事件回调一次 */
  /**
   * 流式执行 agent 请求。
   * @param {string} url
   * @param {object} body
   * @param {(ev:object)=>void} onEvent
   * @param {AbortSignal} [signal] 用于用户主动取消 / 关闭面板时中断
   */
  async function streamAgent(url, body, onEvent, signal) {
    const res = await (window.authFetch || fetch)(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || `HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    // 心跳是 `: keepalive` 注释行，不是 data:，解析时会被自动跳过。
    // 这里用正则切分以兼容 \r\n\r\n 的代理响应。
    const SEP = /\r?\n\r?\n/;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let m;
      while ((m = SEP.exec(buf))) {
        const raw = buf.slice(0, m.index).trim();
        buf = buf.slice(m.index + m[0].length);
        if (!raw.startsWith('data:')) continue;
        let ev;
        try {
          ev = JSON.parse(raw.slice(5).trim());
        } catch {
          continue;
        }
        onEvent(ev);
      }
    }
    // 末尾可能没有分隔符，冲刷一次
    if (buf.trim().startsWith('data:')) {
      try { onEvent(JSON.parse(buf.trim().slice(5).trim())); } catch { /* ignore */ }
    }
  }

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
        box.appendChild(el('div', 'm', '让规划器把目标拆成任务 DAG；有依赖的节点按顺序，独立节点并行')).style.cssText =
          'font-size:12px;color:var(--muted);margin-bottom:12px;line-height:1.7';
        const f = el('div', 'field');
        const ta = el('textarea');
        ta.rows = 4;
        ta.placeholder = '描述你的目标…';
        f.appendChild(ta);
        box.appendChild(f);

        const btn = el('button', 'btn btn-primary', '生成 DAG');
        btn.onclick = async () => {
          if (!ta.value.trim()) return alert('先写点东西');
          btn.disabled = true;
          btn.textContent = '规划中…';
          try {
            const r = await api('POST', '/api/agent/plan', { prompt: ta.value.trim(), configId: cfg.id });
            const out = el('div');
            out.style.marginTop = '14px';
            (r.nodes || []).forEach((n, i) => {
              const row = el('div', 'item-row');
              const num = el('span');
              num.style.cssText =
                'width:20px;height:20px;flex:0 0 20px;border-radius:5px;background:var(--accent-dim);color:var(--accent);display:grid;place-items:center;font-size:11px;font-family:var(--mono)';
              num.textContent = n.id || String(i + 1);
              row.appendChild(num);
              const g = el('div', 'grow');
              g.appendChild(el('div', 't', n.title || n.goal));
              g.appendChild(el('div', 'm', (n.deps?.length ? '依赖 ' + n.deps.join(', ') : '无依赖') + (n.tools?.length ? ' · 工具 ' + n.tools.join(', ') : '')));
              row.appendChild(g);
              out.appendChild(row);
            });
            box.appendChild(out);
          } catch (e) {
            alert('规划失败: ' + e.message);
          }
          btn.disabled = false;
          btn.textContent = '生成 DAG';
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
        box.appendChild(el('div', 'm', '任务图执行器：先拆 DAG，再让依赖满足的节点并行跑；节点内部是 ReAct 工具循环，结果经过校验后汇总。'))
          .style.cssText = 'font-size:12px;color:var(--muted);margin-bottom:12px;line-height:1.7';

        const f = el('div', 'field');
        f.appendChild(el('label', null, '任务'));
        const ta = el('textarea');
        ta.rows = 4;
        ta.placeholder = '例如：读取工作区里的 notes.md，统计行数并写入 result.txt';
        f.appendChild(ta);
        box.appendChild(f);

        const planBox = el('div');
        planBox.style.cssText = 'margin-top:12px';
        box.appendChild(planBox);
        const nodeEls = new Map();

        const setNode = (id, status, extra = '') => {
          const row = nodeEls.get(id);
          if (!row) return;
          const tag = row.querySelector('.ti-state');
          if (tag) {
            tag.className = 'ti-state ' + (status === 'done' ? 'done' : status === 'running' ? 'running' : status === 'pending' ? '' : 'err');
            tag.textContent = status;
          }
          if (extra) {
            const m = row.querySelector('.m');
            if (m) m.textContent = extra;
          }
        };

        const drawPlan = (nodes) => {
          planBox.innerHTML = '';
          nodeEls.clear();
          const title = el('div', 'm', `执行计划 · ${nodes.length} 个节点`);
          title.style.cssText = 'font-size:11px;color:var(--muted);letter-spacing:.5px;margin-bottom:6px';
          planBox.appendChild(title);
          nodes.forEach((n) => {
            const row = el('div', 'item-row');
            const g = el('div', 'grow');
            const t = el('div', 't', `${n.id} · ${n.title}`);
            t.style.fontFamily = 'var(--mono)';
            g.appendChild(t);
            g.appendChild(el('div', 'm', n.deps?.length ? '依赖 ' + n.deps.join(', ') : '无依赖'));
            row.appendChild(g);
            const tag = el('span', 'ti-state', n.status || 'pending');
            row.appendChild(tag);
            planBox.appendChild(row);
            nodeEls.set(n.id, row);
          });
        };

        const logBox = el('div');
        logBox.style.cssText = 'margin-top:12px;max-height:220px;overflow-y:auto';
        box.appendChild(logBox);

        const finalBox = el('div', 'md');
        finalBox.style.cssText = 'margin-top:12px;font-size:13px;line-height:1.8;white-space:pre-wrap';
        box.appendChild(finalBox);

        const btn = el('button', 'btn btn-primary', '启动执行器');
        let running = null;   // { ctrl, stopBtn }
        const stopBtn = el('button', 'btn btn-sm', '停止');
        stopBtn.style.cssText = 'margin-left:8px;display:none';
        stopBtn.onclick = () => {
          if (running) {
            running.ctrl.abort();
            stopBtn.textContent = '已停止';
          }
        };

        btn.onclick = async () => {
          if (running) return;
          if (!ta.value.trim()) return alert('先写任务');
          btn.disabled = true;
          btn.textContent = '执行中…';
          stopBtn.style.display = '';
          stopBtn.textContent = '停止';
          logBox.innerHTML = '';
          finalBox.textContent = '';
          planBox.innerHTML = '';

          const ctrl = new AbortController();
          running = { ctrl, stopBtn };

          try {
            await streamAgent(
              '/api/agent/run',
              { prompt: ta.value.trim(), configId: cfg.id, maxNodes: 8, concurrency: 3, verify: true, useMemory: true },
              (ev) => {
                if (ev.type === 'plan.created') drawPlan(ev.nodes || []);
                if (ev.type === 'node.start') setNode(ev.nodeId, 'running', `执行中${ev.attempt > 1 ? ' · 第 ' + ev.attempt + ' 次' : ''}`);
                if (ev.type === 'node.done') setNode(ev.nodeId, ev.status, `${ev.status} · ${ev.ms || 0}ms${ev.verified === false ? ' · 未通过校验' : ''}`);
                if (ev.type === 'node.retry') setNode(ev.nodeId, 'running', '校验未通过，重试中');
                if ((ev.type === 'run.result' || ev.type === 'result') && ev.finalText) finalBox.textContent = ev.finalText;
                if (ev.type === 'error' || ev.type.endsWith('.failed')) finalBox.textContent = ev.error || '执行失败';

                // 工具结果：渲染结构化预览
                if (ev.type === 'node.tool' && ev.phase === 'result' && ev.preview && window.Preview) {
                  const holder = el('div', 'out-tool-holder');
                  holder.style.cssText = 'margin:6px 0 10px 14px;border-left:2px solid var(--line);padding-left:10px';
                  const lbl = el('div', null, (ev.name || 'tool') + ' · ' + (ev.ms || 0) + 'ms');
                  lbl.style.cssText = 'font-family:var(--mono);font-size:10.5px;color:var(--muted);margin-bottom:5px;text-transform:uppercase;letter-spacing:.6px';
                  holder.appendChild(lbl);
                  try { holder.appendChild(window.Preview.render(ev.preview)); } catch (e) {
                    holder.appendChild(el('div', null, '(预览渲染失败)'));
                  }
                  logBox.appendChild(holder);
                  logBox.scrollTop = logBox.scrollHeight;
                  return;
                }

                // 任务汇报：跑完自动展示
                if (ev.type === 'run.report' && ev.report && window.ReportCard) {
                  try {
                    const card = window.ReportCard.render(ev.report, {
                      onAction(n) {
                        if (n.prompt && window.App && window.App.sendText) window.App.sendText(n.prompt);
                        else if (window.Notify) window.Notify.toast(n.detail || n.title, { type: 'info' });
                      },
                    });
                    finalBox.appendChild(card);
                  } catch (e) {
                    // 汇报渲染失败不影响主流程
                  }
                  return;
                }

                if (ev.type === 'node.token') return;
                const line = el('div', 'audit-line');
                line.appendChild(el('span', 'ts', new Date(ev.at || Date.now()).toLocaleTimeString()));
                line.appendChild(el('span', ev.type.includes('error') || ev.type.includes('failed') ? 'bad' : 'ok', ev.type));
                line.appendChild(
                  el('span', null, ev.name || ev.title || ev.nodeId || ev.error || ev.finalText?.slice(0, 80) || '')
                );
                logBox.appendChild(line);
                logBox.scrollTop = logBox.scrollHeight;
              },
              ctrl.signal
            );
          } catch (e) {
            if (e && e.name === 'AbortError') {
              finalBox.textContent = '已停止执行';
            } else {
              finalBox.textContent = '执行失败：' + e.message;
            }
          }
          running = null;
          stopBtn.style.display = 'none';
          btn.disabled = false;
          btn.textContent = '启动执行器';
        };
        box.appendChild(btn);
        box.appendChild(stopBtn);
      }

      if (key === 'runs') {
        box.appendChild(el('div', 'm', '最近 30 次执行，状态落盘在 data/runs。可以查看结果或从断点恢复。'))
          .style.cssText = 'font-size:12px;color:var(--muted);margin-bottom:12px;line-height:1.7';
        const list = await api('GET', '/api/agent/runs');
        if (!list.runs.length) {
          box.appendChild(el('div', 'empty-hint', '还没有执行记录'));
          return;
        }
        for (const r of list.runs) {
          const row = el('div', 'item-row');
          const g = el('div', 'grow');
          g.appendChild(el('div', 't', r.goal.slice(0, 80))).style.fontFamily = 'var(--mono)';
          g.appendChild(el('div', 'm', `${r.status} · ${r.done}/${r.nodes} 节点 · ${r.durationMs || 0}ms`));
          row.appendChild(g);
          const show = el('button', 'btn btn-ghost btn-sm', '查看');
          show.onclick = async () => {
            const d = await api('GET', `/api/agent/run/${r.id}`);
            const pre = el('pre', null, d.run.finalText || '(无输出)');
            pre.style.cssText = 'white-space:pre-wrap;font-size:12px;line-height:1.7;max-height:260px;overflow:auto;margin-top:10px';
            box.appendChild(pre);
          };
          row.appendChild(show);
          if (r.status !== 'done') {
            const resume = el('button', 'btn btn-ghost btn-sm', '恢复');
            resume.onclick = async () => {
              resume.disabled = true;
              resume.textContent = '恢复中…';
              let finalText = '';
              try {
                await streamAgent('/api/agent/resume', { runId: r.id, verify: true, autoApprove: true }, (ev) => {
                  if ((ev.type === 'run.result' || ev.type === 'result') && ev.finalText) finalText = ev.finalText;
                  if (ev.type === 'error') finalText = '恢复失败：' + (ev.error || '未知错误');
                });
                const pre = el('pre', null, finalText || '(无输出)');
                pre.style.cssText =
                  'white-space:pre-wrap;font-size:12px;line-height:1.7;max-height:260px;overflow:auto;margin-top:10px;border-left:2px solid var(--accent);padding-left:10px';
                box.appendChild(pre);
              } catch (e) {
                box.appendChild(el('div', 'err-box', '恢复失败：' + e.message));
              }
              resume.disabled = false;
              resume.textContent = '恢复';
            };
            row.appendChild(resume);
          }
          box.appendChild(row);
        }
      }
    };

    P.drawer.open('Agent 执行器', [
      { key: 'plan', label: '规划' },
      { key: 'sub', label: '子代理' },
      { key: 'parallel', label: '并行' },
      { key: 'run', label: '执行器' },
      { key: 'runs', label: '运行记录' },
    ], 'run', render);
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
