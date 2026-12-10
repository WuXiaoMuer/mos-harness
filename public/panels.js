'use strict';
/**
 * 面板模块：参数调节 / 统计 / 知识库 / 记忆 / 权限 / 导入导出
 * 挂到 window.Panels，供 app.js 调用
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

  // ── 抽屉控制 ──
  const drawer = {
    open(title, tabs, activeKey, render, opts) {
      $('drawerTitle').textContent = title;
      // opts.className：给抽屉加额外类（外观面板用它固定高度）
      const drawerEl = $('drawer');
      if (drawerEl) drawerEl.className = 'drawer' + (opts && opts.className ? ' ' + opts.className : '');
      const tabBar = $('drawerTabs');
      tabBar.innerHTML = '';
      drawer._tabs = tabs;
      drawer._render = render;
      for (const t of tabs) {
        const b = el('button', 'drawer-tab' + (t.key === activeKey ? ' active' : ''), t.label);
        b.onclick = () => {
          [...tabBar.children].forEach((x) => x.classList.remove('active'));
          b.classList.add('active');
          render(t.key, $('drawerBody'));
        };
        tabBar.appendChild(b);
      }
      $('drawerMask').classList.remove('hidden');
      render(activeKey, $('drawerBody'));
    },
    close() {
      $('drawerMask').classList.add('hidden');
    },
  };

  // ── 通用控件 ──
  function field(parent, label, inputEl, valueText) {
    const f = el('div', 'field');
    const lb = el('label');
    lb.appendChild(el('span', null, label));
    if (valueText != null) lb.appendChild(el('span', 'val', valueText));
    f.appendChild(lb);
    f.appendChild(inputEl);
    parent.appendChild(f);
    return { field: f, label: lb, valueEl: lb.querySelector('.val') };
  }

  function slider(parent, label, key, min, max, step, val, onChange, fmt) {
    const wrap = el('div', 'field');
    const lb = el('label');
    lb.appendChild(el('span', null, label));
    wrap.appendChild(lb);

    const row = el('div', 'range-row');
    const rng = el('input');
    rng.type = 'range';
    rng.min = min;
    rng.max = max;
    rng.step = step;
    rng.value = val == null ? (min + max) / 2 : val;

    const num = el('input', 'num');
    num.type = 'number';
    num.min = min;
    num.max = max;
    num.step = step;
    num.value = val == null ? '' : val;
    num.placeholder = '默认';
    num.title = '留空表示使用上游默认值';

    const dec = String(step).includes('.') ? String(step).split('.')[1].length : 0;

    const sync = (v) => {
      const n = v === '' ? null : Number(v);
      if (n != null) {
        rng.value = n;
        if (fmt) num.value = fmt(n);
      }
      onChange(key, n);
    };

    rng.oninput = () => {
      num.value = Number(rng.value).toFixed(dec);
      sync(rng.value);
    };
    num.onchange = () => sync(num.value);

    row.appendChild(rng);
    row.appendChild(num);
    wrap.appendChild(row);
    parent.appendChild(wrap);
    return wrap;
  }

  function switchRow(parent, label, checked, onChange, hint) {
    const w = el('div', 'field');
    const sw = el('label', 'switch');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = !!checked;
    cb.onchange = () => onChange(cb.checked);
    const track = el('span', 'track');
    sw.appendChild(cb);
    sw.appendChild(track);
    sw.appendChild(el('span', 'lbl', label));
    w.appendChild(sw);
    if (hint) w.appendChild(el('div', 'm', hint));
    parent.appendChild(w);
    return cb;
  }

  // ───────────────────────── 参数面板 ─────────────────────────
  async function openParams(configId) {
    const data = await api('GET', '/api/configs');
    const cfg = data.configs.find((c) => c.id === configId) || data.configs[0];
    if (!cfg) return alert('没有可用配置');

    const draft = JSON.parse(JSON.stringify(cfg));
    draft.features = draft.features || {};

    const render = (key, box) => {
      box.innerHTML = '';
      const head = el('div');
      head.style.cssText = 'font-size:12px;color:var(--muted);margin-bottom:14px';
      head.textContent = `正在调节：${draft.name} · ${draft.model}`;
      box.appendChild(head);

      if (key === 'sampling') {
        slider(box, 'temperature 随机性', 'temperature', 0, 2, 0.05, draft.temperature, (k, v) => (draft[k] = v), (v) => v.toFixed(2));
        slider(box, 'top_p 核采样', 'topP', 0, 1, 0.01, draft.topP, (k, v) => (draft[k] = v), (v) => v.toFixed(2));
        slider(box, 'top_k 候选数', 'topK', 1, 100, 1, draft.topK, (k, v) => (draft[k] = v));
        slider(box, 'presence_penalty 话题新鲜度', 'presencePenalty', -2, 2, 0.1, draft.presencePenalty, (k, v) => (draft[k] = v), (v) => v.toFixed(1));
        slider(box, 'frequency_penalty 重复抑制', 'frequencyPenalty', -2, 2, 0.1, draft.frequencyPenalty, (k, v) => (draft[k] = v), (v) => v.toFixed(1));
        const hint = el('div', 'm');
        hint.style.cssText = 'font-size:11.5px;color:var(--muted-dim);margin-top:4px';
        hint.textContent = '留空/置空表示使用上游默认值。推理模型对 temperature 不敏感，重点看思考强度。';
        box.appendChild(hint);
      }

      if (key === 'reasoning') {
        // 思考强度：拖拽滑块（0=关闭 / 1=低 / 2=中 / 3=高）
        const f = el('div', 'field');
        const lb = el('label');
        lb.appendChild(el('span', null, '思考强度'));
        f.appendChild(lb);

        if (window.Widgets?.buildEffortSlider) {
          const slider = window.Widgets.buildEffortSlider(
            draft.reasoningEffort || 'default',
            (v) => {
              draft.reasoningEffort = v;
            }
          );
          const row = el('div');
          row.style.cssText = 'display:flex;align-items:center;gap:12px;padding:2px 0 4px';
          row.appendChild(slider);

          const hintSpan = el('span');
          hintSpan.style.cssText = 'font-size:11px;color:var(--muted-dim);font-family:var(--mono)';
          const describe = (v) =>
            ({ none: '不消耗思考 token', low: '约 1k tokens', medium: '约 4k tokens', high: '约 16k tokens' }[v] || '');
          const refreshHint = () => {
            const v = slider.getValue();
            if (v === 'default') hintSpan.textContent = '';
            else hintSpan.textContent = describe(v);
          };
          row.appendChild(hintSpan);
          f.appendChild(row);
          refreshHint();

          // 默认档位单独放一个开关
          const defWrap = el('label');
          defWrap.style.cssText = 'display:flex;align-items:center;gap:7px;margin-top:6px;cursor:pointer;font-size:12px;color:var(--muted)';
          const cb = el('input');
          cb.type = 'checkbox';
          cb.checked = (draft.reasoningEffort || 'default') === 'default';
          cb.style.cssText = 'accent-color:var(--accent)';
          cb.onchange = () => {
            if (cb.checked) {
              draft.reasoningEffort = 'default';
              slider.setValue('default');
            } else {
              draft.reasoningEffort = slider.getValue();
            }
            refreshHint();
          };
          // 拖动滑块时自动取消「默认」
          const origOnChange = slider.setValue;
          slider.setValue = (v) => {
            origOnChange(v);
            cb.checked = false;
            refreshHint();
          };
          defWrap.appendChild(cb);
          defWrap.appendChild(el('span', null, '使用上游默认（不干预）'));
          f.appendChild(defWrap);
        } else {
          // 回退：下拉框
          const sel = el('select');
          for (const [v, t] of [
            ['default', '默认（不干预）'],
            ['none', '关闭思考'],
            ['low', '低'],
            ['medium', '中'],
            ['high', '高'],
          ]) {
            const o = el('option', null, t);
            o.value = v;
            if ((draft.reasoningEffort || 'default') === v) o.selected = true;
            sel.appendChild(o);
          }
          sel.onchange = () => (draft.reasoningEffort = sel.value);
          f.appendChild(sel);
        }
        box.appendChild(f);

        field(box, '思考预算 reasoning_budget（可留空）', (() => {
          const i = el('input');
          i.type = 'number';
          i.placeholder = '如 4096，留空跟随强度';
          i.value = draft.reasoningBudget ?? '';
          i.onchange = () => (draft.reasoningBudget = i.value === '' ? null : Number(i.value));
          return i;
        })());

        slider(box, 'max_tokens 输出上限', 'maxTokens', 256, 131072, 256, draft.maxTokens, (k, v) => (draft[k] = v));

        const warn = el('div', 'm');
        warn.style.cssText = 'font-size:11.5px;color:var(--warn);margin-top:6px';
        warn.textContent = '注意：Nex-N2.6 / deepseek-flash 等推理模型的思维链会占用 max_tokens，建议 ≥2048，否则正文可能为空。';
        box.appendChild(warn);
      }

      if (key === 'context') {
        slider(box, '上下文预算 (tokens)', 'contextBudget', 2000, 131072, 1000, draft.contextBudget, (k, v) => (draft[k] = v), (v) => `${v}`);
        slider(box, '保留最近消息条数', '_keepRecent', 2, 40, 1, draft.features.keepRecent ?? 8, (k, v) => (draft.features.keepRecent = v));

        switchRow(box, '注入长期记忆', draft.features.memory !== false, (v) => (draft.features.memory = v), '从记忆库检索与当前问题相关的内容，加入系统提示');
        switchRow(box, '注入知识库检索', draft.features.kb !== false, (v) => (draft.features.kb = v), '按关键词从已导入文档中找相关片段');
        slider(box, '知识库召回条数', '_kbTopK', 1, 10, 1, draft.features.kbTopK ?? 4, (k, v) => (draft.features.kbTopK = v));

        const tip = el('div', 'm');
        tip.style.cssText = 'font-size:11.5px;color:var(--muted-dim);margin-top:8px;line-height:1.7';
        tip.textContent = '超出预算时会自动丢弃较早的历史，并在响应里提示省略了多少条。';
        box.appendChild(tip);
      }

      if (key === 'tools') {
        switchRow(box, '允许模型调用工具', !!draft.features.tools, (v) => (draft.features.tools = v), '需要先在「权限」面板开启总开关和对应能力');
        const info = el('div');
        info.style.cssText = 'font-size:12px;color:var(--muted);line-height:1.8;margin-top:10px';
        info.innerHTML =
          '开启后模型可以主动调用文件读写、命令执行、网页抓取等工具完成多步任务。<br>' +
          '工具调用结果会回传模型继续推理，最多 5 轮。<br>' +
          '<b style="color:var(--warn)">安全提示</b>：命令执行和文件写入请谨慎开启，所有调用都会记入审计日志。';
        box.appendChild(info);
      }

      if (key === 'run') {
        const f = el('div', 'field');
        f.appendChild(el('label', null, '流式策略'));
        const sel = el('select');
        for (const [v, t] of [
          ['auto', '自动（流式，失败则回退非流式）'],
          ['nonstream', '强制非流式'],
        ]) {
          const o = el('option', null, t);
          o.value = v;
          if ((draft.streamMode || 'auto') === v) o.selected = true;
          sel.appendChild(o);
        }
        sel.onchange = () => (draft.streamMode = sel.value);
        f.appendChild(sel);
        box.appendChild(f);

        field(box, '并发上限', (() => {
          const i = el('input');
          i.type = 'number';
          i.min = 1;
          i.max = 32;
          i.value = draft.concurrency ?? 3;
          i.onchange = () => (draft.concurrency = Number(i.value));
          return i;
        })());

        field(box, '超时 (秒)', (() => {
          const i = el('input');
          i.type = 'number';
          i.min = 10;
          i.value = Math.round((draft.timeoutMs || 180000) / 1000);
          i.onchange = () => (draft.timeoutMs = Number(i.value) * 1000);
          return i;
        })());
      }

      // 底部操作
      const bar = el('div');
      bar.style.cssText = 'display:flex;gap:8px;margin-top:20px;padding-top:16px;border-top:1px solid var(--line)';
      const save = el('button', 'btn btn-primary', '保存到配置');
      save.onclick = async () => {
        const body = { ...draft };
        delete body.id;
        delete body.createdAt;
        delete body.isDefault;
        try {
          await api('PUT', `/api/configs/${draft.id}`, body);
          save.textContent = '已保存 ✓';
          setTimeout(() => (save.textContent = '保存到配置'), 1500);
          if (window.App && App.refreshConfigs) App.refreshConfigs();
        } catch (e) {
          alert('保存失败: ' + e.message);
        }
      };
      const reset = el('button', 'btn btn-ghost', '重置本页');
      reset.onclick = () => render(key, box);
      bar.appendChild(save);
      bar.appendChild(reset);
      box.appendChild(bar);
    };

    drawer.open('参数调节', [
      { key: 'sampling', label: '采样' },
      { key: 'reasoning', label: '思考与输出' },
      { key: 'context', label: '上下文' },
      { key: 'tools', label: '工具' },
      { key: 'run', label: '运行' },
    ], 'sampling', render);
  }

  // ───────────────────────── 统计面板 ─────────────────────────
  async function openStats() {
    const render = async (key, box) => {
      box.innerHTML = '';
      const { stats } = await api('GET', '/api/stats');

      if (key === 'overview') {
        const grid = el('div', 'stat-grid');
        const card = (k, v, s) => {
          const c = el('div', 'stat-card');
          c.appendChild(el('div', 'k', k));
          c.appendChild(el('div', 'v', v));
          if (s) c.appendChild(el('div', 's', s));
          grid.appendChild(c);
        };
        card('总请求', String(stats.total.requests), `成功 ${stats.total.ok} / 失败 ${stats.total.fail}`);
        card('输入 tokens', stats.tokens.input.toLocaleString(), `缓存 ${stats.cache.cached.toLocaleString()}`);
        card('输出 tokens', stats.tokens.output.toLocaleString(), `含思考 ${stats.tokens.reasoning.toLocaleString()}`);
        card('缓存命中率', stats.cache.hitRate + '%', stats.cache.input ? `命中 ${stats.cache.cached}` : '暂无缓存');
        box.appendChild(grid);
      }

      if (key === 'speed') {
        const grid = el('div', 'stat-grid');
        const card = (k, v, s) => {
          const c = el('div', 'stat-card');
          c.appendChild(el('div', 'k', k));
          c.appendChild(el('div', 'v', v));
          if (s) c.appendChild(el('div', 's', s));
          grid.appendChild(c);
        };
        card('首字延迟 均值', stats.speed.ttftAvg != null ? stats.speed.ttftAvg + 'ms' : '—');
        card('首字 P50', stats.speed.ttftP50 != null ? stats.speed.ttftP50 + 'ms' : '—');
        card('首字 P90', stats.speed.ttftP90 != null ? stats.speed.ttftP90 + 'ms' : '—');
        card('总耗时 均值', stats.speed.totalAvg != null ? stats.speed.totalAvg + 'ms' : '—');
        card('输出速度', stats.speed.tokPerSec != null ? stats.speed.tokPerSec + ' tok/s' : '—');
        box.appendChild(grid);

        // 简单柱状图
        const recent = stats.recent.filter((r) => r.totalMs).slice(0, 12).reverse();
        if (recent.length) {
          const chart = el('div');
          chart.style.cssText = 'display:flex;align-items:flex-end;gap:5px;height:110px;margin-top:8px;padding:8px 0;border-bottom:1px solid var(--line)';
          const maxMs = Math.max(...recent.map((r) => r.totalMs));
          for (const r of recent) {
            const b = el('div');
            const h = Math.max(4, (r.totalMs / maxMs) * 90);
            b.style.cssText = `flex:1;height:${h}px;background:${r.ok ? 'var(--accent)' : 'var(--danger)'};border-radius:3px 3px 0 0;opacity:.85`;
            b.title = `${r.model} ${r.totalMs}ms`;
            chart.appendChild(b);
          }
          box.appendChild(chart);
          box.appendChild(el('div', 'm', '最近 12 次请求耗时（蓝=成功 红=失败）')).style.cssText =
            'font-size:11px;color:var(--muted);margin-top:6px;font-family:var(--mono)';
        }
      }

      if (key === 'models') {
        const entries = Object.entries(stats.byModel);
        if (!entries.length) {
          box.appendChild(el('div', 'empty-hint', '暂无调用记录'));
        } else {
          for (const [name, m] of entries.sort((a, b) => b[1].requests - a[1].requests)) {
            const row = el('div', 'item-row');
            const g = el('div', 'grow');
            g.appendChild(el('div', 't', name));
            g.appendChild(
              el(
                'div',
                'm',
                `${m.requests} 次 · in ${m.input} / out ${m.output}${m.reasoning ? ` / think ${m.reasoning}` : ''}${
                  m.fail ? ` · 失败 ${m.fail}` : ''
                } · 均 ${m.requests ? Math.round(m.totalMs / m.requests) : 0}ms`
              )
            );
            row.appendChild(g);
            box.appendChild(row);
          }
        }
      }

      if (key === 'recent') {
        if (!stats.recent.length) return box.appendChild(el('div', 'empty-hint', '暂无记录'));
        for (const r of stats.recent) {
          const row = el('div', 'item-row');
          const g = el('div', 'grow');
          g.appendChild(el('div', 't', r.model + (r.ok ? '' : '  ✗')));
          g.appendChild(
            el(
              'div',
              'm',
              `${new Date(r.ts).toLocaleTimeString()} · ${r.firstByteMs ?? '-'} / ${r.totalMs ?? '-'}ms · in ${r.usage?.input ?? '-'} out ${r.usage?.output ?? '-'}`
            )
          );
          row.appendChild(g);
          box.appendChild(row);
        }
        const btn = el('button', 'btn btn-danger', '清空统计');
        btn.style.marginTop = '12px';
        btn.onclick = async () => {
          if (!confirm('清空全部统计数据？')) return;
          await api('POST', '/api/stats/reset', {});
          render(key, box);
        };
        box.appendChild(btn);
      }
    };

    drawer.open('运行统计', [
      { key: 'overview', label: '总览' },
      { key: 'speed', label: '速度' },
      { key: 'models', label: '按模型' },
      { key: 'recent', label: '最近' },
    ], 'overview', render);
  }

  // ───────────────────────── 知识库 ─────────────────────────
  async function openKB() {
    const render = async (key, box) => {
      box.innerHTML = '';

      if (key === 'list') {
        const dz = el('div', 'drop-zone', '拖拽文档到此处，或点击选择文件');
        dz.appendChild(el('div', null, '')).style.cssText = 'font-size:11px;color:var(--muted-dim);margin-top:4px';
        dz.onclick = () => $('docInput').click();
        dz.ondragover = (e) => {
          e.preventDefault();
          dz.classList.add('dragover');
        };
        dz.ondragleave = () => dz.classList.remove('dragover');
        dz.ondrop = async (e) => {
          e.preventDefault();
          dz.classList.remove('dragover');
          await uploadFiles([...e.dataTransfer.files]);
          render(key, box);
        };
        box.appendChild(dz);
        box.appendChild(el('div', 'm', '支持 PDF / DOCX / XLSX / PPTX / TXT / MD / CSV / HTML / 代码文件')).style.cssText =
          'font-size:11.5px;color:var(--muted-dim);margin-bottom:16px';

        const { docs } = await api('GET', '/api/kb');
        if (!docs.length) {
          box.appendChild(el('div', 'empty-hint', '还没有文档，上传一份试试'));
        } else {
          for (const d of docs) {
            const row = el('div', 'item-row');
            const g = el('div', 'grow');
            g.appendChild(el('div', 't', d.name));
            g.appendChild(el('div', 'm', `${d.type} · ${d.chars} 字 · ${d.chunks} 块 · ${new Date(d.createdAt).toLocaleDateString()}`));
            row.appendChild(g);
            const del = el('button', 'del', '✕');
            del.onclick = async () => {
              if (!confirm(`删除文档「${d.name}」？`)) return;
              await api('DELETE', `/api/kb/${d.id}`);
              render(key, box);
            };
            row.appendChild(del);
            box.appendChild(row);
          }
        }
      }

      if (key === 'search') {
        const f = el('div', 'field');
        const inp = el('input');
        inp.type = 'text';
        inp.placeholder = '输入关键词检索知识库…';
        f.appendChild(inp);
        box.appendChild(f);
        const out = el('div');
        box.appendChild(out);

        const doSearch = async () => {
          out.innerHTML = '';
          if (!inp.value.trim()) return;
          const { hits } = await api('POST', '/api/kb/search', { query: inp.value, limit: 8 });
          if (!hits.length) return out.appendChild(el('div', 'empty-hint', '没有匹配内容'));
          for (const h of hits) {
            const row = el('div', 'item-row');
            const g = el('div', 'grow');
            g.appendChild(el('div', 't', h.text.slice(0, 260) + (h.text.length > 260 ? '…' : '')));
            g.appendChild(el('div', 'm', `${h.docName} #${h.chunkIndex} · 相关度 ${h.score}`));
            row.appendChild(g);
            out.appendChild(row);
          }
        };
        inp.onkeydown = (e) => e.key === 'Enter' && doSearch();
        const btn = el('button', 'btn btn-primary', '检索');
        btn.onclick = doSearch;
        box.appendChild(btn);
        inp.focus();
      }

      if (key === 'paste') {
        const nf = el('div', 'field');
        nf.appendChild(el('label', null, '文档名称'));
        const ni = el('input');
        ni.type = 'text';
        ni.placeholder = '如：产品需求.md';
        nf.appendChild(ni);
        box.appendChild(nf);

        const tf = el('div', 'field');
        tf.appendChild(el('label', null, '内容'));
        const ta = el('textarea');
        ta.rows = 12;
        ta.placeholder = '直接粘贴文本内容…';
        tf.appendChild(ta);
        box.appendChild(tf);

        const btn = el('button', 'btn btn-primary', '加入知识库');
        btn.onclick = async () => {
          if (!ta.value.trim()) return alert('内容为空');
          try {
            const r = await api('POST', '/api/kb', { name: ni.value || '粘贴内容', text: ta.value, type: 'paste' });
            alert(`已加入：${r.doc.chunks} 块，${r.doc.chars} 字`);
            ta.value = '';
            ni.value = '';
          } catch (e) {
            alert('失败: ' + e.message);
          }
        };
        box.appendChild(btn);
      }
    };

    drawer.open('知识库', [
      { key: 'list', label: '文档' },
      { key: 'search', label: '检索' },
      { key: 'paste', label: '粘贴文本' },
    ], 'list', render);
  }

  async function uploadFiles(files) {
    let ok = 0;
    let bad = [];
    for (const f of files) {
      try {
        const b64 = await new Promise((res, rej) => {
          const r = new FileReader();
          r.onload = () => res(String(r.result).replace(/^data:[^,]+,/, ''));
          r.onerror = rej;
          r.readAsDataURL(f);
        });
        await api('POST', '/api/upload', { name: f.name, data: b64 });
        ok++;
      } catch (e) {
        bad.push(`${f.name}: ${e.message}`);
      }
    }
    if (bad.length) alert(`成功 ${ok} 个\n失败:\n${bad.join('\n')}`);
    else if (ok) console.log(`已导入 ${ok} 个文档`);
  }

  // ───────────────────────── 记忆 ─────────────────────────
  async function openMemory() {
    const render = async (key, box) => {
      box.innerHTML = '';

      if (key === 'list') {
        const row = el('div', 'mem-add');
        const f = el('div', 'field');
        const inp = el('input');
        inp.type = 'text';
        inp.placeholder = '新增一条记忆，如：用户偏好简洁回答';
        f.appendChild(inp);
        row.appendChild(f);
        const add = el('button', 'btn btn-primary', '添加记忆');
        add.onclick = async () => {
          if (!inp.value.trim()) return;
          await api('POST', '/api/memory', { text: inp.value.trim() });
          inp.value = '';
          render(key, box);
        };
        row.appendChild(add);
        box.appendChild(row);

        const spacer = el('div');
        spacer.style.height = '16px';
        box.appendChild(spacer);

        const { items } = await api('GET', '/api/memory');
        if (!items.length) {
          box.appendChild(el('div', 'empty-hint', '还没有记忆'));
        } else {
          for (const m of items) {
            const row = el('div', 'item-row');
            const g = el('div', 'grow');
            g.appendChild(el('div', 't', m.text));
            g.appendChild(el('div', 'm', `${m.tags.join(',') || '无标签'} · 权重 ${m.weight} · ${new Date(m.updatedAt).toLocaleDateString()}`));
            row.appendChild(g);
            const del = el('button', 'del', '✕');
            del.onclick = async () => {
              await api('DELETE', `/api/memory/${m.id}`);
              render(key, box);
            };
            row.appendChild(del);
            box.appendChild(row);
          }
        }
      }

      if (key === 'recall') {
        const f = el('div', 'field');
        const inp = el('input');
        inp.type = 'text';
        inp.placeholder = '输入问题，看会召回哪些记忆…';
        f.appendChild(inp);
        box.appendChild(f);
        const out = el('div');
        box.appendChild(out);
        const btn = el('button', 'btn btn-primary', '召回测试');
        btn.onclick = async () => {
          out.innerHTML = '';
          const { items } = await api('POST', '/api/memory/recall', { query: inp.value, limit: 8 });
          if (!items.length) return out.appendChild(el('div', 'empty-hint', '没有召回任何记忆'));
          for (const m of items) {
            const row = el('div', 'item-row');
            const g = el('div', 'grow');
            g.appendChild(el('div', 't', m.text));
            g.appendChild(el('div', 'm', `相关度 ${m.score.toFixed(2)}`));
            row.appendChild(g);
            out.appendChild(row);
          }
        };
        box.appendChild(btn);
      }
    };

    drawer.open('长期记忆', [
      { key: 'list', label: '全部' },
      { key: 'recall', label: '召回测试' },
    ], 'list', render);
  }

  // ───────────────────────── 权限 ─────────────────────────
  async function openPerm() {
    const render = async (key, box) => {
      box.innerHTML = '';

      if (key === 'main') {
        const { permissions, workdir } = await api('GET', '/api/permissions');
        const draft = JSON.parse(JSON.stringify(permissions));

        const save = async () => {
          await api('PUT', '/api/permissions', draft);
        };

        switchRow(box, '启用工具链总开关', draft.enabled, async (v) => {
          draft.enabled = v;
          await save();
        }, '关闭时任何工具都不可用');

        const warn = el('div');
        warn.style.cssText =
          'background:color-mix(in srgb, var(--danger) 10%, var(--bg-2));border:1px solid color-mix(in srgb, var(--danger) 32%, transparent);color:var(--danger);padding:10px 12px;border-radius:8px;font-size:12px;line-height:1.7;margin:12px 0';
        warn.innerHTML =
          '<b>安全边界</b><br>' +
          '· 文件操作只能在工作目录内，路径穿越会被拒绝<br>' +
          '· 命令执行有超时、输出上限和危险命令黑名单<br>' +
          '· 每次调用写入 <code>data/audit.log</code>';
        box.appendChild(warn);

        const sec = el('div');
        sec.style.cssText = 'font-size:12px;color:var(--muted);margin:16px 0 8px;font-weight:600';
        sec.textContent = '文件系统';
        box.appendChild(sec);

        switchRow(box, '读取文件', draft.fs.read, async (v) => {
          draft.fs.read = v;
          await save();
        });
        switchRow(box, '写入文件', draft.fs.write, async (v) => {
          draft.fs.write = v;
          await save();
        });
        switchRow(box, '列出目录', draft.fs.list, async (v) => {
          draft.fs.list = v;
          await save();
        });
        field(box, '工作目录（留空用默认）', (() => {
          const i = el('input');
          i.type = 'text';
          i.value = draft.fs.root || '';
          i.placeholder = workdir;
          i.onchange = async () => {
            draft.fs.root = i.value;
            await save();
          };
          return i;
        })());

        const sec2 = el('div');
        sec2.style.cssText = 'font-size:12px;color:var(--muted);margin:16px 0 8px;font-weight:600';
        sec2.textContent = '命令执行';
        box.appendChild(sec2);

        switchRow(box, '允许执行命令', draft.shell.enabled, async (v) => {
          draft.shell.enabled = v;
          await save();
        }, '慎开：模型可以运行 shell 命令');

        field(box, '命令白名单（逗号分隔，留空则用黑名单模式）', (() => {
          const i = el('input');
          i.type = 'text';
          i.value = (draft.shell.allowlist || []).join(',');
          i.placeholder = '如: ls,cat,git';
          i.onchange = async () => {
            draft.shell.allowlist = i.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
            await save();
          };
          return i;
        })());

        const sec3 = el('div');
        sec3.style.cssText = 'font-size:12px;color:var(--muted);margin:16px 0 8px;font-weight:600';
        sec3.textContent = '网络与系统';
        box.appendChild(sec3);

        switchRow(box, '允许抓取网页', draft.net.fetch, async (v) => {
          draft.net.fetch = v;
          await save();
        });
        switchRow(box, '允许读取系统信息', draft.system.info, async (v) => {
          draft.system.info = v;
          await save();
        });
        switchRow(box, '允许列出进程', draft.system.process, async (v) => {
          draft.system.process = v;
          await save();
        });
      }

      if (key === 'test') {
        const { tools } = await api('GET', '/api/tools');
        if (!tools.length) {
          box.appendChild(el('div', 'empty-hint', '没有可用工具，请先开启总开关和对应权限'));
          return;
        }
        for (const t of tools) {
          const row = el('div', 'item-row');
          const g = el('div', 'grow');
          g.appendChild(el('div', 't', t.function.name));
          g.appendChild(el('div', 'm', t.function.description));
          row.appendChild(g);
          const btn = el('button', 'btn btn-ghost btn-sm', '调用');
          btn.onclick = async () => {
            let args = {};
            const raw = prompt(`参数 JSON（可留空）:\n${JSON.stringify(t.function.parameters.properties, null, 2)}`, '{}');
            if (raw === null) return;
            try {
              args = raw.trim() ? JSON.parse(raw) : {};
            } catch {
              return alert('JSON 解析失败');
            }
            const r = await api('POST', '/api/tools/call', { name: t.function.name, args });
            alert(r.ok ? JSON.stringify(r.result, null, 2).slice(0, 2000) : '失败: ' + r.error);
          };
          row.appendChild(btn);
          box.appendChild(row);
        }
      }

      if (key === 'audit') {
        const { audit } = await api('GET', '/api/permissions/audit?n=200');
        if (!audit.length) return box.appendChild(el('div', 'empty-hint', '暂无调用记录'));
        const wrap = el('div');
        for (const a of audit.slice().reverse()) {
          const line = el('div', 'audit-line');
          line.appendChild(el('span', 'ts', new Date(a.ts).toLocaleTimeString()));
          line.appendChild(el('span', a.ok ? 'ok' : 'bad', a.ok ? '✓' : '✗'));
          line.appendChild(el('span', null, `${a.tool} ${a.ok ? `${a.ms}ms` : a.error || ''}`));
          wrap.appendChild(line);
        }
        box.appendChild(wrap);
      }
    };

    drawer.open('工具与权限', [
      { key: 'main', label: '权限设置' },
      { key: 'test', label: '工具测试' },
      { key: 'audit', label: '审计日志' },
    ], 'main', render);
  }

  // ───────────────────────── 导入导出 ─────────────────────────
  async function openIO() {
    const render = async (key, box) => {
      box.innerHTML = '';

      if (key === 'export') {
        box.appendChild(el('div', 'm', '导出全部配置为 JSON 文件，可在其他机器导入。')).style.cssText =
          'font-size:12.5px;color:var(--muted);margin-bottom:16px;line-height:1.8';

        const b1 = el('button', 'btn btn-primary', '导出（不含密钥）');
        b1.style.marginRight = '8px';
        b1.onclick = () => {
          window.location.href = '/api/configs/export';
        };
        box.appendChild(b1);

        const b2 = el('button', 'btn btn-ghost', '导出（含密钥）');
        b2.onclick = () => {
          if (!confirm('导出的文件会包含明文 API Key，请妥善保管。继续？')) return;
          window.location.href = '/api/configs/export?keys=1';
        };
        box.appendChild(b2);
      }

      if (key === 'import') {
        const dz = el('div', 'drop-zone', '拖拽配置文件到此处，或点击选择');
        const fi = el('input');
        fi.type = 'file';
        fi.accept = '.json';
        fi.hidden = true;
        fi.onchange = () => fi.files[0] && doImport(fi.files[0], box);
        dz.appendChild(fi);
        dz.onclick = () => fi.click();
        dz.ondragover = (e) => {
          e.preventDefault();
          dz.classList.add('dragover');
        };
        dz.ondragleave = () => dz.classList.remove('dragover');
        dz.ondrop = (e) => {
          e.preventDefault();
          dz.classList.remove('dragover');
          const f = e.dataTransfer.files[0];
          if (f) doImport(f, box);
        };
        box.appendChild(dz);

        const ta = el('textarea');
        ta.rows = 10;
        ta.placeholder = '或者直接粘贴配置 JSON…';
        ta.style.cssText =
          'width:100%;background:var(--bg-3);border:1px solid var(--line);color:var(--text);border-radius:8px;padding:10px;font-family:var(--mono);font-size:12px;outline:none';
        box.appendChild(ta);

        const btn = el('button', 'btn btn-primary', '导入');
        btn.style.marginTop = '10px';
        btn.onclick = async () => {
          if (!ta.value.trim()) return alert('请粘贴 JSON 或选择文件');
          try {
            const data = JSON.parse(ta.value);
            await api('POST', '/api/configs/import', { data });
            alert('导入成功，配置列表已更新');
            if (window.App && App.refreshConfigs) App.refreshConfigs();
            drawer.close();
          } catch (e) {
            alert('导入失败: ' + e.message);
          }
        };
        box.appendChild(btn);

        const note = el('div');
        note.style.cssText = 'font-size:11.5px;color:var(--muted-dim);margin-top:14px;line-height:1.8';
        note.innerHTML =
          '· 同名同源的配置会被覆盖合并<br>' +
          '· 导出时脱敏的 <code>__KEEP__</code> 会保留当前已有的 Key<br>' +
          '· 导入不会删除你没有的配置';
        box.appendChild(note);
      }

      async function doImport(file, box) {
        try {
          const text = await file.text();
          const data = JSON.parse(text);
          const r = await api('POST', '/api/configs/import', { data });
          alert(`导入成功：新增 ${r.added}，合并 ${r.merged}，共 ${r.total} 条`);
          if (window.App && App.refreshConfigs) App.refreshConfigs();
          drawer.close();
        } catch (e) {
          alert('导入失败: ' + e.message);
        }
      }
    };

    drawer.open('配置导入导出', [
      { key: 'export', label: '导出' },
      { key: 'import', label: '导入' },
    ], 'export', render);
  }

  // ───────────────────────── 身份设置 ─────────────────────────
  const EMOJIS = ['🌙', '🤖', '🐱', '🦊', '🐼', '🦉', '🌟', '💡', '🎯', '🚀', '🧠', '🍀', '🎨', '📚', '🔮', '⚡'];
  const COLORS = ['#1b1f2a', '#23324d', '#2d4270', '#2a2340', '#2c3a2e', '#3a2c1d', '#3d2a52', '#1d3a2c'];

  async function openIdentity() {
    const get = () => {
      try {
        const v = { ...DEFAULT_ID, ...JSON.parse(localStorage.getItem('moss-chat-identity') || '{}') };
        if (v.aiName === 'MOSS' || v.aiName === 'MOSS 魔思 Agent') v.aiName = '魔思';
        return v;
      } catch {
        return { ...DEFAULT_ID };
      }
    };
    const set = (v) => {
      try {
        localStorage.setItem('moss-chat-identity', JSON.stringify(v));
      } catch {}
    };
    const DEFAULT_ID = {
      userName: '你',
      userAvatar: '🙂',
      aiName: '魔思',
      aiAvatar: '🌙',
      userColor: '',
      aiColor: '',
    };

    const draft = get();
    // 旧版深色默认值迁移为「跟随主题」
    if (['#2d4270', '#2a2340'].includes(String(draft.userColor).toLowerCase())) draft.userColor = '';
    if (['#2d4270', '#2a2340'].includes(String(draft.aiColor).toLowerCase())) draft.aiColor = '';

    const render = (key, box) => {
      box.innerHTML = '';

      if (key === 'ai') {
        box.appendChild(el('div', 'm', '设置 AI 的显示名称和头像，不影响实际调用的模型。')).style.cssText =
          'font-size:12px;color:var(--muted);margin-bottom:16px';

        const row = el('div', 'identity-row');
        const av = el('div', 'identity-avatar');
        if (draft.aiAvatar.startsWith('data:image') || /^https?:/.test(draft.aiAvatar)) {
          const im = el('img');
          im.src = draft.aiAvatar;
          av.appendChild(im);
        } else {
          av.appendChild(el('span', 'emo', draft.aiAvatar));
        }
        av.title = '点击上传自定义图片';
        av.onclick = () => pickImage((dataUrl) => {
          draft.aiAvatar = dataUrl;
          persist();
          render(key, box);
        });
        row.appendChild(av);

        const f = el('div');
        f.style.flex = '1';
        const inp = el('input');
        inp.type = 'text';
        inp.value = draft.aiName;
        inp.placeholder = 'AI 名字，如 魔思、小助手';
        inp.style.cssText =
          'width:100%;background:var(--bg-3);border:1px solid var(--line);color:var(--text);border-radius:8px;padding:9px 11px;font-size:14px;outline:none';
        inp.oninput = () => {
          draft.aiName = inp.value.slice(0, 24) || '魔思';
          persist();
        };
        f.appendChild(inp);
        row.appendChild(f);
        box.appendChild(row);

        box.appendChild(el('div', 'm', '选择头像表情')).style.cssText = 'font-size:12px;color:var(--muted);margin:14px 0 0';
        const grid = el('div', 'avatar-grid');
        for (const e of EMOJIS) {
          const o = el('div', 'avatar-opt' + (draft.aiAvatar === e ? ' active' : ''), e);
          o.onclick = () => {
            draft.aiAvatar = e;
            persist();
            render(key, box);
          };
          grid.appendChild(o);
        }
        box.appendChild(grid);

        box.appendChild(el('div', 'm', '气泡底色（默认跟随主题）')).style.cssText = 'font-size:12px;color:var(--muted);margin:16px 0 0';
        const cg = el('div', 'color-grid');
        // 「跟随主题」选项
        const auto = el('div', 'color-opt' + (!draft.aiColor ? ' active' : ''), 'A');
        auto.title = '跟随当前主题配色';
        auto.style.cssText += ';font-size:11px;font-weight:700;background:var(--bg-4);color:var(--text)';
        auto.onclick = () => {
          draft.aiColor = '';
          persist();
          render(key, box);
        };
        cg.appendChild(auto);
        for (const c of COLORS) {
          const o = el('div', 'color-opt' + (draft.aiColor === c ? ' active' : ''));
          o.style.background = c;
          o.onclick = () => {
            draft.aiColor = c;
            persist();
            render(key, box);
          };
          cg.appendChild(o);
        }
        box.appendChild(cg);
      }

      if (key === 'user') {
        box.appendChild(el('div', 'm', '设置你自己的显示名称和头像。')).style.cssText =
          'font-size:12px;color:var(--muted);margin-bottom:16px';

        const row = el('div', 'identity-row');
        const av = el('div', 'identity-avatar');
        if (draft.userAvatar.startsWith('data:image') || /^https?:/.test(draft.userAvatar)) {
          const im = el('img');
          im.src = draft.userAvatar;
          av.appendChild(im);
        } else {
          av.appendChild(el('span', 'emo', draft.userAvatar));
        }
        av.title = '点击上传自定义图片';
        av.onclick = () => pickImage((dataUrl) => {
          draft.userAvatar = dataUrl;
          persist();
          render(key, box);
        });
        row.appendChild(av);

        const f = el('div');
        f.style.flex = '1';
        const inp = el('input');
        inp.type = 'text';
        inp.value = draft.userName;
        inp.placeholder = '你的名字';
        inp.style.cssText =
          'width:100%;background:var(--bg-3);border:1px solid var(--line);color:var(--text);border-radius:8px;padding:9px 11px;font-size:14px;outline:none';
        inp.oninput = () => {
          draft.userName = inp.value.slice(0, 24) || '你';
          persist();
        };
        f.appendChild(inp);
        row.appendChild(f);
        box.appendChild(row);

        box.appendChild(el('div', 'm', '选择头像表情')).style.cssText = 'font-size:12px;color:var(--muted);margin:14px 0 0';
        const grid = el('div', 'avatar-grid');
        for (const e of ['🙂', '😎', '🧑', '👩', '👨', '🐧', '🦄', '🐳', '🍊', '🎃', '🌻', '⭐']) {
          const o = el('div', 'avatar-opt' + (draft.userAvatar === e ? ' active' : ''), e);
          o.onclick = () => {
            draft.userAvatar = e;
            persist();
            render(key, box);
          };
          grid.appendChild(o);
        }
        box.appendChild(grid);

        box.appendChild(el('div', 'm', '气泡底色（默认跟随主题）')).style.cssText = 'font-size:12px;color:var(--muted);margin:16px 0 0';
        const cg = el('div', 'color-grid');
        const autoU = el('div', 'color-opt' + (!draft.userColor ? ' active' : ''), 'A');
        autoU.title = '跟随当前主题配色';
        autoU.style.cssText += ';font-size:11px;font-weight:700;background:var(--bg-4);color:var(--text)';
        autoU.onclick = () => {
          draft.userColor = '';
          persist();
          render(key, box);
        };
        cg.appendChild(autoU);
        for (const c of COLORS) {
          const o = el('div', 'color-opt' + (draft.userColor === c ? ' active' : ''));
          o.style.background = c;
          o.onclick = () => {
            draft.userColor = c;
            persist();
            render(key, box);
          };
          cg.appendChild(o);
        }
        box.appendChild(cg);
      }

      if (key === 'reset') {
        box.appendChild(el('div', 'm', '恢复默认的名称、头像和配色。')).style.cssText =
          'font-size:12.5px;color:var(--muted);margin-bottom:16px';
        const b = el('button', 'btn btn-danger', '恢复默认');
        b.onclick = () => {
          Object.assign(draft, DEFAULT_ID);
          persist();
          render(key, box);
        };
        box.appendChild(b);
      }

      function persist() {
        set(draft);
        if (window.App && window.App.reloadIdentity) window.App.reloadIdentity();
      }
    };

    function pickImage(cb) {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = 'image/*';
      inp.onchange = async () => {
        const f = inp.files[0];
        if (!f) return;
        const raw = await new Promise((res) => {
          const r = new FileReader();
          r.onload = () => res(String(r.result));
          r.readAsDataURL(f);
        });
        // 压缩到 128px 以内
        const img = new Image();
        img.onload = () => {
          const c = document.createElement('canvas');
          const s = Math.min(128 / Math.max(img.width, img.height), 1);
          c.width = Math.round(img.width * s);
          c.height = Math.round(img.height * s);
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          cb(c.toDataURL('image/png'));
        };
        img.onerror = () => cb(raw);
        img.src = raw;
      };
      inp.click();
    }

    drawer.open('身份外观', [
      { key: 'ai', label: 'AI 形象' },
      { key: 'user', label: '我的形象' },
      { key: 'reset', label: '重置' },
    ], 'ai', render);
  }

  // ── 绑定 ──
  window.Panels = { openParams, openStats, openKB, openMemory, openPerm, openIO, openIdentity, drawer, uploadFiles };

  document.addEventListener('DOMContentLoaded', () => {
    const close = () => drawer.close();
    $('btnCloseDrawer').onclick = close;
    $('drawerMask').onclick = (e) => {
      if (e.target === $('drawerMask')) close();
    };
    const di = $('docInput');
    if (di) di.onchange = async () => {
      await uploadFiles([...di.files]);
      di.value = '';
    };
  });
})();
