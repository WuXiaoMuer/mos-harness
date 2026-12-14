'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, txt) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (txt != null) e.textContent = txt;
  return e;
};

const state = {
  configs: [],
  activeId: null,
  chats: [],
  chat: null,
  pendingImages: [],
  streaming: false,
  abortCtrl: null,
  chatRings: {}, // { chatId: { percent, status } }
  currentTask: null,
};

// ───────────────────────── API ─────────────────────────
async function api(method, url, body) {
  // 统一走 authFetch：自动带 token、401 时弹登录并重试一次。
  // 之前这里手写了一份重试逻辑，但其它十几处裸 fetch 没带 token，
  // 多用户模式下必然 401（/api/agents、/api/settings、/api/phrases 等）。
  const f = window.authFetch || fetch;
  const opt = { method, headers: {} };
  if (body !== undefined) {
    opt.headers['Content-Type'] = 'application/json';
    opt.body = JSON.stringify(body);
  }
  const r = await f(url, opt);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

function setStatus(text, kind = '') {
  $('statusText').textContent = text;
  $('statusDot').className = 'dot ' + kind;
}

// ───────────────────────── 配置 ─────────────────────────
async function loadConfigs() {
  const j = await api('GET', '/api/configs');
  state.configs = j.configs;
  state.activeId = j.activeId;
  renderConfigSelect();
}

function activeConfig() {
  return state.configs.find((c) => c.id === state.activeId) || state.configs[0] || null;
}

function renderConfigSelect() {
  // 侧栏下拉已移除，改由输入区胶囊展示；这里做兼容处理
  const sel = $('configSelect');
  if (sel) {
    sel.innerHTML = '';
    for (const c of state.configs) {
      const o = document.createElement('option');
      o.value = c.id;
      let label = c.name;
      if (c.usable === false || c.protocol === 'realtime') {
        label += '（不可对话）';
        o.disabled = true;
      }
      o.textContent = label;
      sel.appendChild(o);
    }
    if (state.activeId) sel.value = state.activeId;
  }

  const cfg = activeConfig();
  // 欢迎页元素在打开历史会话后已被移除，必须做存在性判断
  const setText = (id, text) => {
    const n = $(id);
    if (n) n.textContent = text;
  };
  setText('welcomeModel', cfg ? `${cfg.model} · ${cfg.name}` : '—');
  setText('hintModel', cfg ? `${cfg.model} · 并发 ${cfg.concurrency}` : '');
  setText('topbarModel', cfg ? cfg.model : '');
  if (cfg) {
    const bad = cfg.usable === false || cfg.protocol === 'realtime';
    setStatus(bad ? '该配置不支持对话' : '就绪', bad ? 'err' : 'ok');
  }

  // 同步输入区下栏的模型胶囊与上下文环
  if (window.Composer) {
    window.Composer.updateModelPill();
    window.Composer.updateCtxRing();
  }
}

// ───────────────────────── 会话 ─────────────────────────
async function loadChats() {
  const j = await api('GET', '/api/chats');
  state.chats = j.chats;
  renderChatList();
}

// 更新某个会话的进度环状态；不重建整个列表，直接操作 DOM
function updateChatRing(chatId, percent, status) {
  if (!chatId) return;
  state.chatRings = state.chatRings || {};
  state.chatRings[chatId] = { percent, status };

  // 找到对应列表项
  const box = $('chatList');
  if (!box) return;
  let ring = box.querySelector(`[data-chat-ring="${chatId}"]`);

  if (status === 'idle') {
    if (ring) ring.remove();
    return;
  }

  if (!ring) {
    ring = window.Notify?.ringSvg?.(status);
    if (!ring) return;
    ring.dataset.chatRing = chatId;
    // 插到对应列表项最前面；找不到就跳过（下次 renderChatList 会补上）
    const items = [...box.querySelectorAll('.chat-item')];
    const idx = state.chats.findIndex((c) => c.id === chatId);
    if (idx >= 0 && items[idx]) items[idx].prepend(ring);
    else return;
  }

  ring.className = 'ci-ring ' + status;
  box.style.setProperty('--x', '0'); // 触发重排
  window.Notify?.setRingProgress?.(ring, percent);
}

// 会话列表按时间分组：置顶 / 今天 / 昨天 / 近 7 天 / 更早
function chatBucket(c, now) {
  if (c.pinned) return 'pinned';
  const t = new Date(c.updatedAt || c.createdAt || 0).getTime();
  if (!t) return 'older';
  const d = new Date(t);
  const sameDay = (a, b) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, now)) return 'today';
  const y = new Date(now.getTime() - 86400000);
  if (sameDay(d, y)) return 'yesterday';
  if (now.getTime() - t < 7 * 86400000) return 'week';
  return 'older';
}

const BUCKET_LABEL = { pinned: '置顶', today: '今天', yesterday: '昨天', week: '近 7 天', older: '更早' };

function renderChatList() {
  const box = $('chatList');
  box.innerHTML = '';

  if (state.chats.length === 0) {
    const empty = el('div', 'cl-empty');
    const ic = el('div', 'cl-empty-ic');
    ic.innerHTML = window.Icons ? window.Icons.icon('message', 18) : '';
    empty.appendChild(ic);
    empty.appendChild(el('div', 'cl-empty-t', '还没有会话'));
    empty.appendChild(el('div', 'cl-empty-d', '在右边发一条消息，就会自动存到这里'));
    box.appendChild(empty);
    return;
  }

  const now = new Date();
  const frag = document.createDocumentFragment();
  let lastBucket = '';

  for (const c of state.chats) {
    const bucket = chatBucket(c, now);
    if (bucket !== lastBucket) {
      lastBucket = bucket;
      frag.appendChild(el('div', 'cl-group', BUCKET_LABEL[bucket] || '更早'));
    }

    const item = el('div', 'chat-item' + (state.chat && state.chat.id === c.id ? ' active' : ''));
    item.title = c.title || '未命名';

    // 该会话正在生成时显示转动进度环
    const ringState = state.chatRings?.[c.id];
    let ringNode = null;
    if (ringState && ringState.status !== 'idle') {
      ringNode = window.Notify?.ringSvg?.(ringState.status);
      if (ringNode) {
        window.Notify.setRingProgress(ringNode, ringState.percent || 0);
        item.appendChild(ringNode);
      }
    }

    const body = el('div', 'ci-body');
    const title = el('div', 'ci-title');
    if (c.unread) title.appendChild(el('span', 'unread-dot'));
    title.appendChild(el('span', null, c.title || '未命名'));
    body.appendChild(title);

    const sub = el('div', 'ci-sub');
    const parts = [];
    if (c.model) parts.push(c.model);
    parts.push(c.count ? `${c.count} 条` : '空会话');
    parts.forEach((txt, i) => {
      if (i) sub.appendChild(el('span', 'ci-sep', '·'));
      sub.appendChild(el('span', null, txt));
    });
    body.appendChild(sub);

    item.appendChild(body);

    const acts = el('div', 'ci-actions');

    const pin = el('button', null, c.pinned ? '★' : '☆');
    pin.title = c.pinned ? '取消置顶' : '置顶';
    pin.onclick = async (e) => {
      e.stopPropagation();
      await api('PATCH', '/api/chats/' + c.id, { pinned: !c.pinned });
      await loadChats();
    };
    acts.appendChild(pin);

    const del = el('button', null, '✕');
    del.title = '移入回收站';
    del.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`将「${c.title}」移入回收站？\n可在「回收站」里恢复。`)) return;
      await api('DELETE', '/api/chats/' + c.id);
      if (state.chat && state.chat.id === c.id) state.chat = null;
      await loadChats();
      renderMessages();
    };
    acts.appendChild(del);

    item.appendChild(acts);
    item.onclick = () => openChat(c.id);
    frag.appendChild(item);
  }
  box.appendChild(frag);
}

async function newChat() {
  const j = await api('POST', '/api/chats', {});
  state.chat = j.chat;
  await loadChats();
  renderMessages();
  $('input').focus();
}

// 会话切换序号：快速连点 A→B 时，A 的慢响应不能覆盖已经切到的 B
let openChatSeq = 0;

async function openChat(id) {
  const seq = ++openChatSeq;
  const j = await api('GET', '/api/chats/' + id);
  // 期间用户又点了别的会话，丢弃这次结果
  if (seq !== openChatSeq) return;
  state.chat = j.chat;
  if (j.chat.configId && state.configs.some((c) => c.id === j.chat.configId)) {
    state.activeId = j.chat.configId;
    renderConfigSelect();
  }
  // 清除未读
  if (j.chat.unread) {
    api('PATCH', '/api/chats/' + id, { markRead: true }).catch(() => {});
    j.chat.unread = false;
  }
  await loadChats();
  if (seq !== openChatSeq) return;
  renderMessages();
  $('sidebar').classList.remove('open');
}

// ───────────────────────── 渲染消息 ─────────────────────────
function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function renderMarkdownish(text) {
  // 极简渲染：仅处理 ```代码块``` 与 `行内代码`，其余按纯文本保留换行
  const frag = document.createDocumentFragment();
  const re = /```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      frag.appendChild(makeInline(text.slice(last, m.index)));
    }
    const pre = el('pre');
    const code = el('code', null, m[2].replace(/\n$/, ''));
    pre.appendChild(code);
    frag.appendChild(pre);
    last = m.index + m[0].length;
  }
  if (last < text.length) frag.appendChild(makeInline(text.slice(last)));
  return frag;
}

function makeInline(text) {
  const span = document.createElement('span');
  const re = /`([^`\n]+)`/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) span.appendChild(document.createTextNode(text.slice(last, m.index)));
    span.appendChild(el('code', null, m[1]));
    last = m.index + m[0].length;
  }
  if (last < text.length) span.appendChild(document.createTextNode(text.slice(last)));
  return span;
}

// ───────────────────────── AI 建议按钮 ─────────────────────────
/**
 * suggestions: [{label, prompt, primary?, type?}]
 * 点击后把 prompt 填入输入框并发送
 */
function buildSuggestions(suggestions) {
  const box = el('div', 'suggestions');
  for (let i = 0; i < suggestions.length; i++) {
    const s = typeof suggestions[i] === 'string' ? { label: suggestions[i], prompt: suggestions[i] } : suggestions[i];
    if (!s?.label) continue;

    const btn = el('button', 'sug-btn' + (s.primary ? ' primary' : s.type === 'muted' ? ' muted' : ''));
    if (window.Icons) btn.innerHTML = window.Icons.icon(i === 0 ? 'arrowRight' : 'play', 12);
    const span = el('span', null, s.label);
    btn.appendChild(span);

    btn.onclick = async () => {
      const input = $('input');
      const text = s.prompt || s.label;
      if (input) {
        input.value = text;
        autoGrow();
      }
      // 禁用全部按钮防止重复点
      box.querySelectorAll('.sug-btn').forEach((b) => (b.disabled = true));
      await send();
    };
    box.appendChild(btn);
  }
  return box;
}

// ───────────────────────── AI 询问卡片 ─────────────────────────
/**
 * ask: { question, options: [{label, value}], allowCustom: true, id }
 */
function buildAskCard(ask, msg) {
  const card = el('div', 'ask-card');
  const answered = msg?.askAnswered;

  const head = el('div', 'ask-head');
  if (window.Icons) head.innerHTML = window.Icons.icon('question', 15);
  const q = el('div', 'ask-question', ask.question || '请选择');
  head.appendChild(q);
  card.appendChild(head);

  const opts = el('div', 'ask-options');
  const options = Array.isArray(ask.options) ? ask.options : [];
  options.forEach((o, i) => {
    const opt = typeof o === 'string' ? { label: o, value: o } : o;
    const b = el('button', 'ask-opt');
    b.appendChild(el('span', 'ao-idx', String(i + 1)));
    b.appendChild(el('span', null, opt.label || opt.value));
    if (window.Icons) {
      const chk = el('span', 'ao-check');
      chk.innerHTML = window.Icons.icon('check', 12);
      b.appendChild(chk);
    }

    b.onclick = async () => {
      if (card.classList.contains('answered')) return;
      card.classList.add('answered');
      const tag = el('div', 'ask-answered-tag');
      if (window.Icons) tag.innerHTML = window.Icons.icon('check', 12);
      tag.appendChild(el('span', null, `已选择：${opt.label || opt.value}`));
      card.appendChild(tag);

      if (msg) msg.askAnswered = opt.value;
      autoSaveAnswered(msg);

      const input = $('input');
      if (input) input.value = opt.value;
      await send();
    };
    opts.appendChild(b);
  });
  card.appendChild(opts);

  // 自定义回复
  if (ask.allowCustom !== false) {
    const row = el('div', 'ask-custom');
    const inp = el('input');
    inp.type = 'text';
    inp.placeholder = ask.customPlaceholder || '或输入自定义回复…';
    const go = el('button', null, '发送');
    go.onclick = async () => {
      const v = inp.value.trim();
      if (!v) return;
      card.classList.add('answered');
      const tag = el('div', 'ask-answered-tag');
      if (window.Icons) tag.innerHTML = window.Icons.icon('check', 12);
      tag.appendChild(el('span', null, `已回复：${v}`));
      card.appendChild(tag);
      if (msg) msg.askAnswered = v;
      autoSaveAnswered(msg);

      const input = $('input');
      if (input) input.value = v;
      await send();
    };
    inp.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        go.onclick();
      }
    };
    row.appendChild(inp);
    row.appendChild(go);
    card.appendChild(row);
  }

  if (answered) {
    card.classList.add('answered');
    const tag = el('div', 'ask-answered-tag');
    if (window.Icons) tag.innerHTML = window.Icons.icon('check', 12);
    tag.appendChild(el('span', null, `已回复：${answered}`));
    card.appendChild(tag);
  }

  return card;
}

// 记住已作答状态，避免重渲染后又能点
const answeredStore = new Map();
function autoSaveAnswered(msg) {
  if (msg?.ts) answeredStore.set(msg.ts, msg.askAnswered);
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 流式气泡只给“最后几个字”套模糊入场，前面的字保持清晰。
 * 每帧重渲染 Markdown 后调用，效果像文字尾巴在逐字变清楚。
 */
function wrapStreamTail(root, maxChars = 10) {
  if (!root || !document.createTreeWalker) return;
  const walker = document.createTreeWalker(root, 4, null, false);
  let last = null;
  let n;
  while ((n = walker.nextNode())) {
    if (n.nodeValue && n.nodeValue.trim()) last = n;
  }
  if (!last) return;

  let end = last.nodeValue.length;
  while (end > 0 && /\s/.test(last.nodeValue[end - 1])) end--;
  if (end <= 0) return;

  const start = Math.max(0, end - maxChars);
  const tail = last.nodeValue.slice(start, end);
  if (!tail.trim()) return;

  const after = last.splitText(start);
  const rest = after.nodeValue.slice(tail.length);
  const span = document.createElement('span');
  span.className = 'stream-tail';
  span.textContent = tail;
  after.parentNode.replaceChild(span, after);
  if (rest) span.parentNode.insertBefore(document.createTextNode(rest), span.nextSibling);
}

/** 判断颜色明暗，用于自动决定文字色 */
function isLightHex(hex) {
  const h = String(hex || '').replace('#', '');
  if (h.length !== 6 && h.length !== 3) return false;
  const v = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const r = parseInt(v.slice(0, 2), 16);
  const g = parseInt(v.slice(2, 4), 16);
  const b = parseInt(v.slice(4, 6), 16);
  // 相对亮度
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6;
}

// ───────────────────────── 身份设置 ─────────────────────────
// userColor / aiColor 留空表示「跟随主题」，只有用户显式选色才覆盖
const DEFAULT_IDENTITY = {
  userName: '你',
  userAvatar: '🙂',
  aiName: '魔思',
  aiAvatar: '🌙',
  userColor: '',
  aiColor: '',
};
const IDENTITY_KEY = 'moss-chat-identity';

// 旧版本把深色写死成默认值，这里做一次性迁移：等于旧默认值的视为「未自定义」
const LEGACY_COLORS = ['#2d4270', '#2a2340'];

function loadIdentity() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(IDENTITY_KEY) || '{}');
  } catch {}
  const id = { ...DEFAULT_IDENTITY, ...saved };
  if (id.aiName === 'MOSS' || id.aiName === 'MOSS 魔思 Agent') id.aiName = '魔思';
  if (LEGACY_COLORS.includes(String(id.userColor).toLowerCase())) id.userColor = '';
  if (LEGACY_COLORS.includes(String(id.aiColor).toLowerCase())) id.aiColor = '';
  return id;
}
function saveIdentity(id) {
  try {
    localStorage.setItem(IDENTITY_KEY, JSON.stringify(id));
  } catch {}
}

// 渲染头像（表情或图片）
function avatarNode(identity, isUser, cls) {
  const box = el('div', cls);
  const av = isUser ? identity.userAvatar : identity.aiAvatar;
  if (av && (av.startsWith('data:image') || /^https?:/.test(av))) {
    const img = el('img');
    img.src = av;
    box.appendChild(img);
  } else {
    box.textContent = av || (isUser ? '🙂' : '🌙');
  }
  return box;
}

function messageNode(m, opts = {}) {
  const identity = loadIdentity();
  const isUser = m.role === 'user';
  const wrap = el('div', 'msg ' + m.role);

  wrap.appendChild(avatarNode(identity, isUser, 'msg-avatar'));

  const body = el('div', 'msg-body');

  // 名字：用户用自定义名，AI 用自定义名（不再直接显示模型 id）
  const nameRow = el('div', 'msg-name');
  nameRow.appendChild(el('span', null, isUser ? identity.userName : identity.aiName));
  if (!isUser && m.model) {
    const tag = el('span', null, m.model);
    tag.style.cssText = 'font-size:10px;opacity:.55;font-family:var(--mono)';
    nameRow.appendChild(tag);
  }
  body.appendChild(nameRow);

  if (m.reasoning) {
    const det = el('details', 'reasoning');
    if (!opts.collapsed) det.open = opts.reasoningOpen === true;
    det.appendChild(el('summary', null, `思维链 (${m.reasoning.length} 字)`));
    det.appendChild(el('div', 'reasoning-content', m.reasoning));
    body.appendChild(det);
  }

  if (Array.isArray(m.images) && m.images.length) {
    const box = el('div', 'msg-images');
    for (const src of m.images) {
      const img = el('img');
      img.src = src;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.onclick = () => window.open(src, '_blank');
      box.appendChild(img);
    }
    body.appendChild(box);
  }

  const bubble = el('div', 'bubble');
  // 只有用户显式选了颜色才覆盖；否则完全交给主题 CSS 变量
  const bubbleColor = isUser ? identity.userColor : identity.aiColor;
  if (bubbleColor) {
    bubble.style.background = bubbleColor;
    bubble.style.borderColor = 'transparent';
    // 深色底配白字，浅色底配深字，避免浅主题下白字看不见
    bubble.style.color = isLightHex(bubbleColor) ? '#1a1f2b' : '#fff';
    bubble.classList.add('custom-bubble');
  }
  if (opts.streaming) {
    bubble.innerHTML = window.MD ? window.MD.render(m.content || '') : '';
    if (!m.content) bubble.appendChild(el('span', 'typing'));
    bubble.appendChild(el('span', 'cursor-blink'));
  } else if (m.content) {
    bubble.innerHTML = window.MD ? window.MD.render(m.content) : escapeHtml(m.content);
  } else if (!m.error) {
    bubble.appendChild(el('span', 'typing'));
  }
  body.appendChild(bubble);

  if (m.error) {
    body.appendChild(el('div', 'err-box', m.error));
  }

  // 产出文件（折叠成一组，避免竖着占满屏幕）
  if (Array.isArray(m.files) && m.files.length && window.UI) {
    const group = window.UI.buildFilesGroup(m.files);
    if (group) body.appendChild(group);
  }

  // AI 建议的下一步（仅助手消息，且不是最后一条正在生成的）
  if (!isUser && Array.isArray(m.suggestions) && m.suggestions.length) {
    body.appendChild(buildSuggestions(m.suggestions));
  }

  // AI 询问卡片
  if (!isUser && m.ask && typeof m.ask === 'object') {
    body.appendChild(buildAskCard(m.ask, m));
  }

  // 底部状态栏（附带上下文占比）
  if (window.UI) {
    const cfg = state.configs?.find((c) => c.id === m.configId) || activeConfig();
    if (m._ctxPct == null && cfg?.contextBudget) m._ctxPct = currentCtxPct(cfg.contextBudget);
    body.appendChild(
      window.UI.buildStatusBar(m, {
        onTrace: (taskId) => showTrace(m.chatId || state.chat?.id, taskId),
      })
    );
  }

  wrap.appendChild(body);
  return wrap;
}

// 打开轨迹查看
async function showTrace(chatId, taskId) {
  if (!chatId) return;
  try {
    const r = await (window.authFetch || fetch)(`/api/chats/${chatId}/tasks`);
    const j = await r.json();
    const list = j.tasks || [];
    const t = list.find((x) => x.id === taskId) || list[0];
    if (!t) return alert('没有找到轨迹记录');
    const panel = window.UI.buildTracePanel(t.steps || [], {
      durationMs: (t.finishedAt || Date.now()) - t.startedAt,
    });
    panel.classList.add('open');
    const mask = document.createElement('div');
    mask.className = 'drawer-mask';
    const box = document.createElement('div');
    box.className = 'drawer';
    box.style.maxWidth = '720px';
    const head = document.createElement('div');
    head.className = 'drawer-head';
    head.innerHTML = `<span>任务轨迹</span><span style="flex:1"></span>`;
    const close = document.createElement('button');
    close.className = 'icon-btn';
    close.textContent = '✕';
    close.onclick = () => mask.remove();
    head.appendChild(close);
    box.appendChild(head);
    const bodyEl = document.createElement('div');
    bodyEl.className = 'drawer-body';
    bodyEl.appendChild(panel);
    box.appendChild(bodyEl);
    mask.appendChild(box);
    mask.onclick = (e) => {
      if (e.target === mask) mask.remove();
    };
    document.body.appendChild(mask);
  } catch (e) {
    alert('加载轨迹失败: ' + e.message);
  }
}

// 上下文占比：按「消息条数 + 末条长度」缓存，避免渲染 N 条消息时把整段历史估算 N 遍
let ctxEstCache = { key: '', pct: null };
function currentCtxPct(budget) {
  const b = Number(budget) || activeConfig()?.contextBudget;
  if (!b) return null;
  const msgs = state.chat?.messages || [];
  const last = msgs[msgs.length - 1];
  const key = `${msgs.length}:${b}:${last ? String(last.content || '').length : 0}`;
  if (ctxEstCache.key === key) return ctxEstCache.pct;
  const used = window.Composer?.estHistory?.(msgs) || 0;
  ctxEstCache = { key, pct: Math.min(100, Math.round((used / b) * 100)) };
  return ctxEstCache.pct;
}

function renderMessages() {
  const box = $('messages');
  box.innerHTML = '';
  $('chatTitle').textContent = state.chat ? state.chat.title : '新对话';

  const empty = !state.chat || state.chat.messages.length === 0;
  // 空白页时收起常用词，输入区只留权限和输入框
  document.body.classList.toggle('no-chat', empty);
  if (empty) {
    box.appendChild(buildWelcome());
    return;
  }

  // 历史消息多时不逐条播入场动画，避免打开会话时闪烁
  box.classList.add('no-anim');
  // 先拼进 DocumentFragment，最后一次性挂载，减少长会话的重复重排
  const frag = document.createDocumentFragment();
  for (const m of state.chat.messages) {
    frag.appendChild(messageNode(m, { reasoningOpen: false }));
  }
  box.appendChild(frag);
  scrollToBottom(true);

  // 下一帧恢复动画，后续新消息才有入场效果
  requestAnimationFrame(() => {
    requestAnimationFrame(() => box.classList.remove('no-anim'));
  });
}

// 欢迎页的起手卡：点击填入输入框，不自动发送
const STARTERS = [
  { icon: 'pencil', title: '写代码', desc: '说清需求，直接给可运行的代码和解释', prompt: '帮我用 Python 写一个 ' },
  { icon: 'bulb', title: '解释概念', desc: '把复杂的东西讲成人话，配例子', prompt: '用通俗的话解释一下 ' },
  { icon: 'file', title: '总结文档', desc: '点左下 📎 上传 PDF / Word / 表格，我提炼要点', prompt: '帮我总结这份文档的核心要点，并列出待办事项' },
  { icon: 'steps', title: '交给执行器', desc: '把目标拆成任务图，并行执行、校验、汇总', prompt: '请用任务图执行器完成这个目标：' },
];

const APP_VERSION = (document.querySelector('meta[name="moss-version"]') || {}).content || '';

function buildWelcome() {
  const cfg = activeConfig();
  const w = el('div', 'welcome');
  w.id = 'welcome';

  // logo 是 CSS 蒙版（颜色跟随强调色），这里只放占位
  w.appendChild(el('div', 'wl-logo'));

  const eyebrow = el('div', 'wl-eyebrow');
  eyebrow.appendChild(el('span', null, '本地智能体'));
  if (APP_VERSION) {
    eyebrow.appendChild(el('span', 'wl-dot', '·'));
    eyebrow.appendChild(el('span', null, 'v' + APP_VERSION));
  }
  w.appendChild(eyebrow);

  w.appendChild(el('h1', null, '你好，我是魔思'));
  const sub = el('div', 'wl-sub');
  sub.innerHTML = cfg
    ? `当前模型 <b>${escapeHtml(cfg.model || '')}</b>${cfg.name ? ' · ' + escapeHtml(cfg.name) : ''}`
    : '还没有选择模型，点下方「选择模型」接入一个';
  w.appendChild(sub);

  const grid = el('div', 'wl-grid');
  for (const c of STARTERS) {
    const card = el('div', 'wl-card');
    const icon = el('div', 'wl-card-icon');
    icon.innerHTML = window.Icons ? window.Icons.icon(c.icon, 15) : '';
    card.appendChild(icon);
    const body = el('div', 'wl-card-body');
    body.appendChild(el('div', 'wl-card-title', c.title));
    body.appendChild(el('div', 'wl-card-desc', c.desc));
    card.appendChild(body);
    const arrow = el('div', 'wl-card-arrow');
    arrow.innerHTML = window.Icons ? window.Icons.icon('arrowRight', 13) : '→';
    card.appendChild(arrow);
    card.onclick = () => {
      const inp = $('input');
      if (!inp) return;
      inp.value = c.prompt;
      inp.focus();
      inp.dispatchEvent(new Event('input'));
      inp.setSelectionRange(inp.value.length, inp.value.length);
    };
    grid.appendChild(card);
  }
  w.appendChild(grid);

  const caps = el('div', 'wl-caps');
  for (const [k, t] of [
    ['DAG', '任务图'],
    ['ReAct', '工具调用'],
    ['KB', '知识库'],
    ['MEM', '长期记忆'],
    ['SSE', '流式输出'],
  ]) {
    const chip = el('div', 'wl-cap');
    chip.appendChild(el('b', null, k));
    chip.appendChild(document.createTextNode(t));
    caps.appendChild(chip);
  }
  w.appendChild(caps);

  const kbd = el('div', 'wl-kbd');
  const key = (t) => el('kbd', null, t);
  kbd.appendChild(document.createTextNode('Enter 发送 · Shift+Enter 换行 · '));
  kbd.appendChild(key('Ctrl'));
  kbd.appendChild(document.createTextNode(' B 侧栏 · '));
  kbd.appendChild(key('Ctrl'));
  kbd.appendChild(document.createTextNode(' , 外观'));
  w.appendChild(kbd);

  return w;
}

// 滚动：默认「贴底」才跟随，用户往上翻时不再被强行拽回底部；用 rAF 合并多次调用
let stickToBottom = true;
let scrollRaf = 0;

function rafOnce(fn) {
  if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(fn);
  return setTimeout(fn, 16);
}

function isNearBottom(box, pad = 140) {
  return box.scrollHeight - box.scrollTop - box.clientHeight < pad;
}

function scrollToBottom(force = false) {
  const box = $('messages');
  if (!box) return;
  if (force) stickToBottom = true;
  if (!stickToBottom) return;
  if (scrollRaf) return;
  scrollRaf = rafOnce(() => {
    scrollRaf = 0;
    box.scrollTop = box.scrollHeight;
  });
}

if (typeof document !== 'undefined') {
  document.addEventListener(
    'scroll',
    (e) => {
      const box = e.target;
      if (box && box.id === 'messages') stickToBottom = isNearBottom(box);
    },
    true
  );
}

// ───────────────────────── 发送 ─────────────────────────
function autoGrow() {
  const t = $('input');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 200) + 'px';
}

async function send() {
  if (state.streaming) return;
  const input = $('input');
  const text = input.value.trim();
  const images = state.pendingImages.slice();
  if (!text && images.length === 0) return;

  if (!state.chat) await newChat();

  const cfg = activeConfig();
  if (!cfg) return alert('没有可用配置');
  if (cfg.usable === false || cfg.protocol === 'realtime') {
    return alert(`「${cfg.name}」不支持文本对话，请切换到 Nex-N2.6 或 MOSS-VL-1.0`);
  }

  // 固化本次发送所属的会话 id：流式过程中用户可能切走，
  // 收尾时不能再用 state.chat（那已经是另一个会话了）。
  const sendChatId = state.chat.id;

  input.value = '';
  autoGrow();
  state.pendingImages = [];
  renderAttachments();

  const userMsg = { role: 'user', content: text, images, ts: new Date().toISOString() };
  state.chat.messages.push(userMsg);

  // 占位助手消息
  const asstMsg = { role: 'assistant', content: '', reasoning: '', model: cfg.model, ts: null, usage: null };
  state.chat.messages.push(asstMsg);

  // 增量渲染：清空后重建，最后一个节点改为流式
  const box = $('messages');
  if (box.querySelector('.welcome')) box.innerHTML = '';
  box.appendChild(messageNode(userMsg));
  const asstNode = messageNode(asstMsg, { streaming: true });
  box.appendChild(asstNode);
  scrollToBottom(true);

  const bubble = asstNode.querySelector('.bubble');
  const bodyEl = asstNode.querySelector('.msg-body');
  let reasoningDet = null;
  let reasoningBox = null;

  const ensureReasoning = () => {
    if (reasoningDet) return;
    reasoningDet = el('details', 'reasoning');
    reasoningDet.open = true;
    reasoningDet.appendChild(el('summary', null, '思维链'));
    reasoningBox = el('div', 'reasoning-content');
    reasoningDet.appendChild(reasoningBox);
    bodyEl.insertBefore(reasoningDet, bodyEl.children[1] || null);
  };

  // 流式显示队列：SSE 可能一次送来一大段，这里按“每次几个字”追上去，
  // 积压越多步长越大，避免界面落后 token。
  let revealed = 0;
  let revealTimer = 0;
  let lastRevealAt = 0;

  const renderInterval = () => {
    const len = asstMsg.content.length;
    return len < 2500 ? 33 : len < 9000 ? 45 : len < 20000 ? 60 : 80;
  };

  function doRender() {
    if (!bubble || !bubble.isConnected) return;
    const shown = asstMsg.content.slice(0, revealed);
    bubble.classList.add('is-streaming');
    if (!shown) {
      bubble.innerHTML = '';
      bubble.appendChild(el('span', 'typing'));
    } else {
      bubble.innerHTML = window.MD ? window.MD.render(shown) : escapeHtml(shown);
      wrapStreamTail(bubble);
    }
    bubble.appendChild(el('span', 'cursor-blink'));
    lastRevealAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    scrollToBottom();
  }

  function revealTick() {
    revealTimer = 0;
    if (!bubble || !bubble.isConnected) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dt = Math.min(160, Math.max(16, now - (lastRevealAt || now - 33)));
    lastRevealAt = now;

    const backlog = asstMsg.content.length - revealed;
    if (backlog > 0) {
      // 目标大约 120ms 追平；积压大时一帧多显示一些，不拖着
      const rate = Math.max(32, backlog / 0.12);
      const step = Math.max(1, Math.min(backlog, Math.ceil((rate * dt) / 1000)));
      revealed += step;
      doRender();
    }

    if (revealed < asstMsg.content.length) {
      revealTimer = setTimeout(revealTick, renderInterval());
    }
  }

  function scheduleBubbleRender() {
    if (revealTimer) return;
    revealTimer = setTimeout(revealTick, 0);
  }

  async function finishReveal() {
    if (!bubble || !bubble.isConnected) return;
    const started = Date.now();
    // 收尾时最多再播 500ms；积压太大就直接落到最终文本
    while (revealed < asstMsg.content.length && Date.now() - started < 500) {
      await new Promise((r) => setTimeout(r, 50));
    }
    revealed = asstMsg.content.length;
    doRender();
  }

  state.streaming = true;
  $('btnSend').classList.add('hidden');
  $('btnStop').classList.remove('hidden');
  // 无障碍：流式期间标记忙碌，屏幕阅读器不会播报「发送」按钮可用
  const inputEl = $('input');
  if (inputEl) {
    inputEl.setAttribute('aria-busy', 'true');
    inputEl.setAttribute('aria-disabled', 'true');
  }
  setStatus('生成中…', 'busy');

  // 顶部扫光进度条
  const topProg = $('topbarProgress');
  if (topProg) topProg.classList.add('active');

  // 任务中心记录 + 会话列表转动环
  const taskTitle = (text || '图片对话').slice(0, 40);
  const task = window.Notify?.addTask({
    chatId: sendChatId,
    title: taskTitle,
    model: cfg.model,
  });
  state.currentTask = task;

  const ctrl = new AbortController();
  state.abortCtrl = ctrl;
  let errored = null;

  // 前端硬超时：比后端略长，防止后端假死时界面永远卡在「生成中」
  const hardTimeoutMs = Math.max(30000, (Number(cfg.timeoutMs) || 180000) + 15000);
  let hardTimer = setTimeout(() => {
    if (state.streaming) {
      errored = errored || `请求超过 ${Math.round(hardTimeoutMs / 1000)}s 未完成，已自动中断`;
      ctrl.abort();
    }
  }, hardTimeoutMs);

  // 看门狗：如果连续 90s 没有收到任何事件，提示可能卡住
  let lastEventAt = Date.now();
  const watchdog = setInterval(() => {
    if (!state.streaming) return;
    const idle = Date.now() - lastEventAt;
    if (idle > 90000) {
      window.Notify?.toast('响应较慢，可点「停止」中断', { type: 'warn', duration: 4000 });
      lastEventAt = Date.now(); // 避免重复弹
    }
  }, 15000);

  try {
    const res = await (window.authFetch || fetch)('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId: state.chat.id, configId: cfg.id, text, images }),
      signal: ctrl.signal,
    });

    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || `HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let streamDone = false;

    while (!streamDone) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const line = raw.trim();
        if (!line.startsWith('data:')) continue;
        lastEventAt = Date.now(); // 收到任何事件都算「还在动」
        let ev;
        try {
          ev = JSON.parse(line.slice(5).trim());
        } catch {
          continue;
        }

        if (ev.type === 'delta') {
          asstMsg.content += ev.delta;
          scheduleBubbleRender();
        } else if (ev.type === 'reasoning') {
          asstMsg.reasoning += ev.delta;
          ensureReasoning();
          reasoningBox.textContent = asstMsg.reasoning;
          scrollToBottom();
        } else if (ev.type === 'usage') {
          asstMsg.usage = ev.usage;
        } else if (ev.type === 'title') {
          // 只在用户还停在这个会话时才改标题，避免把别的会话标题覆盖掉
          if (state.chat && state.chat.id === sendChatId) {
            $('chatTitle').textContent = ev.title;
            state.chat.title = ev.title;
          }
        } else if (ev.type === 'context') {
          // 上下文注入提示
          const chips = asstNode.querySelector('.ctx-chips') || (() => {
            const c = el('div', 'ctx-chips');
            bodyEl.insertBefore(c, bubble);
            return c;
          })();
          const label =
            ev.kind === 'memory' ? `记忆 ${ev.count} 条`
            : ev.kind === 'kb' ? `知识库 ${ev.count} 段`
            : ev.kind === 'tools' ? `工具 ${ev.count} 个`
            : ev.kind === 'truncated' ? `省略 ${ev.dropped} 条历史 (${ev.used}/${ev.budget})`
            : ev.kind;
          const chip = el('span', 'ctx-chip' + (ev.kind === 'truncated' ? ' warn' : ev.kind === 'tools' ? ' tool' : ''), label);
          chip.title = (ev.items || []).join('\n') || ev.note || '';
          chips.appendChild(chip);
        } else if (ev.type === 'trace_start') {
          // 进度条挂在气泡「正下方」，状态栏之前
          if (!asstMsg._progress) {
            asstMsg._progress = window.UI.buildProgress();
            asstMsg._progress.classList.add('in-msg');
            // bubble 的下一个兄弟就是插入点（保证紧跟气泡）
            if (bubble.nextSibling) bodyEl.insertBefore(asstMsg._progress, bubble.nextSibling);
            else bodyEl.appendChild(asstMsg._progress);
          }
          asstMsg._steps = asstMsg._steps || [];
          asstMsg.taskId = ev.taskId;

        } else if (ev.type === 'progress') {
          if (asstMsg._progress) asstMsg._progress.setPercent(ev.percent, ev.status);
          if (state.currentTask) {
            window.Notify?.updateTask(state.currentTask.id, { percent: ev.percent });
            updateChatRing(sendChatId, ev.percent, 'running');
          }

        } else if (ev.type === 'trace') {
          if (!asstMsg._steps) asstMsg._steps = [];
          asstMsg._steps.push(ev.step);
          if (state.currentTask && ev.step?.type === 'file' && ev.step.path) {
            state.currentTask.files = state.currentTask.files || [];
            state.currentTask.files.push({ path: ev.step.path });
            window.Notify?.updateTask(state.currentTask.id, { files: state.currentTask.files });
          }

        } else if (ev.type === 'tool_round') {
          asstMsg._toolCards = asstMsg._toolCards || [];
          for (const c of ev.calls || []) {
            const card = window.UI.buildToolCard(c.name, c.args);
            bodyEl.insertBefore(card, bubble);
            asstMsg._toolCards.push(card);
          }

        } else if (ev.type === 'tool_progress') {
          const cards = asstMsg._toolCards || [];
          const last = cards[cards.length - 1];
          if (last && last._progress) last._progress(ev.phase, ev.detail);

        } else if (ev.type === 'tool_result') {
          const cards = asstMsg._toolCards || [];
          // 找到同名且未完成的卡片
          const last = [...cards].reverse().find((c) => !c._done);
          if (last && last._finish) {
            last._finish(ev.ok, ev.ms, ev.preview);
            last._done = true;
          }

        } else if (ev.type === 'metrics') {
          asstMsg._metrics = ev;

        } else if (ev.type === 'reply_meta') {
          // 服务端剥掉了 [建议]/[询问] 标记，用干净正文覆盖
          if (typeof ev.clean === 'string' && ev.clean) {
            asstMsg.content = ev.clean;
            // 不要直接整段覆盖，继续走显示队列，避免流式效果在收尾时突然跳完
            revealed = Math.min(revealed, ev.clean.length);
            scheduleBubbleRender();
          }
          if (Array.isArray(ev.suggestions) && ev.suggestions.length) {
            asstMsg.suggestions = ev.suggestions;
          }
          if (ev.ask) asstMsg.ask = ev.ask;

        } else if (ev.type === 'trace_end') {
          asstMsg._traceSummary = ev.summary;

        } else if (ev.type === 'error') {
          errored = ev.error;
          if (asstMsg._progress) asstMsg._progress.setPercent(100, 'error');
        } else if (ev.type === 'queue') {
          if (ev.state === 'waiting') {
            setStatus('排队中…', 'busy');
            bubble.innerHTML = '';
            bubble.appendChild(el('span', 'typing'));
          }
        } else if (ev.type === 'done') {
          streamDone = true;
        }
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') errored = errored || e.message;
    else errored = null;
  } finally {
    state.streaming = false;
    state.abortCtrl = null;
    // 清理定时器，避免泄漏和误触发
    if (hardTimer) clearTimeout(hardTimer);
    hardTimer = null;
    if (watchdog) clearInterval(watchdog);
    $('btnSend').classList.remove('hidden');
    $('btnStop').classList.add('hidden');
    const inputEl2 = $('input');
    if (inputEl2) {
      inputEl2.removeAttribute('aria-busy');
      inputEl2.removeAttribute('aria-disabled');
    }
    setStatus(errored ? '出错' : '就绪', errored ? 'err' : 'ok');

    // 收尾：进度条、任务、会话环
    const tp = $('topbarProgress');
    if (tp) tp.classList.remove('active');

    if (state.currentTask) {
      const steps = (asstMsg._steps || []).length;
      window.Notify?.finishTask(state.currentTask.id, errored ? 'error' : 'done', {
        steps,
        files: asstMsg.files || [],
      });
      updateChatRing(sendChatId, 100, errored ? 'err' : 'done');
      state.currentTask = null;
    }

    asstMsg.ts = asstMsg.ts || new Date().toISOString();
    if (errored) asstMsg.error = errored;
    if (asstMsg._metrics) {
      asstMsg.firstByteMs = asstMsg._metrics.firstByteMs;
      asstMsg.totalMs = asstMsg._metrics.totalMs;
    }
    // 收集轨迹里的产出文件
    if (Array.isArray(asstMsg._steps)) {
      const files = asstMsg._steps.filter((s) => s.type === 'file').map((s) => ({ path: s.path, action: s.action }));
      if (files.length) asstMsg.files = files;
    }
    if (asstMsg._progress) {
      asstMsg._progress.setPercent(100, errored ? 'error' : 'done');
      // 完成态保留一小会儿再收起，让用户看到 100%
      setTimeout(() => asstMsg._progress?.parentNode && asstMsg._progress.classList.add('is-done'), 700);
    }

    // 用最终状态重渲染这条消息；用户点停止时直接落全量，不再慢慢播
    if (ctrl.signal.aborted) {
      revealed = asstMsg.content.length;
      doRender();
    } else {
      await finishReveal();
    }
    const fresh = messageNode(asstMsg, { reasoningOpen: false });
    if (asstNode.parentNode) asstNode.parentNode.replaceChild(fresh, asstNode);

    await loadChats();
    // 只在还停在原会话时才改标题：切走了就别动当前标题
    if (state.chat && state.chat.id === sendChatId) {
      $('chatTitle').textContent = state.chat.title;
    }
    scrollToBottom();
    $('input').focus();
  }
}

// ───────────────────────── 图片附件 ─────────────────────────
function renderAttachments() {
  const box = $('attachments');
  box.innerHTML = '';
  state.pendingImages.forEach((src, i) => {
    const item = el('div', 'attach-item');
    const img = el('img');
    img.src = src;
    item.appendChild(img);
    const rm = el('button', 'attach-rm', '×');
    rm.onclick = () => {
      state.pendingImages.splice(i, 1);
      renderAttachments();
    };
    item.appendChild(rm);
    box.appendChild(item);
  });
}

function fileToDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

// 压缩大图，避免请求体超限
async function shrinkImage(dataUrl, maxSide = 1280, quality = 0.85) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      if (scale >= 1 && dataUrl.length < 900000) return resolve(dataUrl);
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

// ───────────────────────── 配置弹窗 ─────────────────────────
let editingId = null;

function openModal() {
  $('modalMask').classList.remove('hidden');
  renderCfgList();
  if (!editingId && state.configs.length) selectCfgForEdit(state.activeId || state.configs[0].id);
}

function closeModal() {
  $('modalMask').classList.add('hidden');
}

function renderCfgList() {
  const box = $('cfgList');
  box.innerHTML = '';
  for (const c of state.configs) {
    const item = el('div', 'cfg-list-item' + (c.id === editingId ? ' active' : ''));
    const n = el('div', 'ci-name', c.name);
    if (c.isDefault) {
      const b = el('span', 'ci-badge', '内置');
      n.appendChild(b);
    }
    if (c.usable === false) n.appendChild(el('span', 'ci-badge na', '不可对话'));
    item.appendChild(n);
    item.appendChild(el('div', 'ci-model', c.model || '(未设置模型)'));
    item.onclick = () => selectCfgForEdit(c.id);
    box.appendChild(item);
  }
}

function selectCfgForEdit(id) {
  const c = state.configs.find((x) => x.id === id);
  if (!c) return;
  editingId = id;
  $('editorTitle').textContent = '编辑：' + c.name;
  $('fName').value = c.name || '';
  $('fBaseUrl').value = c.baseUrl || '';
  $('fApiKey').value = c.apiKey || '';
  $('fModel').value = c.model || '';
  $('fProtocol').value = c.protocol || 'openai-chat';
  $('fMaxTokens').value = c.maxTokens ?? '';
  $('fConcurrency').value = c.concurrency ?? 1;
  $('fStreamMode').value = c.streamMode || 'auto';
  $('fTemperature').value = c.temperature ?? '';
  $('fTimeout').value = Math.round((c.timeoutMs || 180000) / 1000);
  $('fSystem').value = c.systemPrompt || '';
  $('fNote').value = c.note || '';
  $('testResult').classList.add('hidden');
  renderCfgList();
}

function collectForm() {
  const num = (v) => (v === '' || v == null ? null : Number(v));
  return {
    name: $('fName').value.trim() || '未命名配置',
    baseUrl: $('fBaseUrl').value.trim() || 'https://api.mosi.cn',
    apiKey: $('fApiKey').value.trim(),
    model: $('fModel').value.trim(),
    protocol: $('fProtocol').value,
    maxTokens: num($('fMaxTokens').value),
    concurrency: Math.max(1, Number($('fConcurrency').value) || 1),
    streamMode: $('fStreamMode').value,
    temperature: num($('fTemperature').value),
    timeoutMs: Math.max(10, Number($('fTimeout').value) || 180) * 1000,
    systemPrompt: $('fSystem').value,
    note: $('fNote').value,
    usable: $('fProtocol').value !== 'realtime',
  };
}

// ───────────────────────── 事件绑定 ─────────────────────────
$('btnNewChat').onclick = newChat;
$('btnCloseModal').onclick = closeModal;
$('modalMask').onclick = (e) => {
  if (e.target === $('modalMask')) closeModal();
};
// 侧栏：手机端是抽屉式开合；桌面端是整体折叠（Ctrl+B）
$('btnToggleSide').onclick = () => {
  if (window.innerWidth > 760) {
    window.Theme && window.Theme.setSidebarCollapsed(!window.Theme.isSidebarCollapsed());
  } else {
    $('sidebar').classList.toggle('open');
  }
};
const btnCollapseSide = $('btnCollapseSide');
if (btnCollapseSide) btnCollapseSide.onclick = () => window.Theme && window.Theme.setSidebarCollapsed(true);

// 统一切换配置的入口（胶囊菜单、下拉、设置面板都走这里）
async function switchConfig(configId) {
  const picked = state.configs.find((c) => c.id === configId);
  if (!picked) return false;
  if (picked.usable === false || picked.protocol === 'realtime') {
    if (window.Panels?.toast) window.Panels.toast(`「${picked.name}」不支持对话`);
    else alert(`「${picked.name}」不支持对话`);
    renderConfigSelect();
    return false;
  }
  state.activeId = configId;
  await api('POST', `/api/configs/${configId}/activate`, {});
  renderConfigSelect();
  if (state.chat) {
    await api('PATCH', '/api/chats/' + state.chat.id, { configId });
  }
  return true;
}

// 侧栏下拉（如果存在）
const selEl = $('configSelect');
if (selEl) {
  selEl.onchange = (e) => switchConfig(e.target.value);
}
// switchConfig 会在文件末尾通过 Object.assign 统一挂载到 window.App

$('btnSaveCfg').onclick = async () => {
  if (!editingId) return;
  const body = collectForm();
  await api('PUT', '/api/configs/' + editingId, body);
  await loadConfigs();
  renderCfgList();
  selectCfgForEdit(editingId);
  setStatus('已保存', 'ok');
};

$('btnDeleteCfg').onclick = async () => {
  if (!editingId) return;
  const c = state.configs.find((x) => x.id === editingId);
  if (!confirm(`删除配置「${c?.name}」？`)) return;
  await api('DELETE', '/api/configs/' + editingId);
  editingId = null;
  await loadConfigs();
  renderCfgList();
  if (state.configs.length) selectCfgForEdit(state.activeId || state.configs[0].id);
};

$('btnTestCfg').onclick = async () => {
  const body = collectForm();
  const box = $('testResult');
  box.classList.remove('hidden', 'ok', 'fail');
  box.textContent = '测试中…';
  try {
    const r = await api('POST', '/api/upstream-models', {
      baseUrl: body.baseUrl,
      apiKey: body.apiKey,
    });
    if (r.ok) {
      box.classList.add('ok');
      const short = r.models.slice(0, 40).join('\n  ');
      box.textContent = `连接成功 (HTTP ${r.status})\n可用模型 ${r.models.length} 个:\n  ${short}${
        r.models.length > 40 ? '\n  …' : ''
      }`;
    } else {
      box.classList.add('fail');
      box.textContent = `失败 (HTTP ${r.status})\n${r.error || ''}`;
    }
  } catch (e) {
    box.classList.add('fail');
    box.textContent = '失败: ' + e.message;
  }
};

$('btnFetchModels').onclick = async () => {
  const body = collectForm();
  if (!body.baseUrl || !body.apiKey) return alert('先填接口地址和 API Key');
  const r = await api('POST', '/api/upstream-models', { baseUrl: body.baseUrl, apiKey: body.apiKey });
  if (!r.ok) return alert('拉取失败: ' + (r.error || r.status));
  const pick = prompt('可用模型（复制需要的 ID 填入模型框）:\n\n' + r.models.join('\n'));
  if (pick) $('fModel').value = pick.trim();
};

$('fileInput').onchange = async (e) => {
  const files = Array.from(e.target.files || []);
  for (const f of files) {
    if (!f.type.startsWith('image/')) continue;
    const url = await fileToDataURL(f);
    const small = await shrinkImage(url);
    state.pendingImages.push(small);
  }
  e.target.value = '';
  renderAttachments();
};

// 粘贴图片
$('input').addEventListener('paste', async (e) => {
  const items = Array.from(e.clipboardData?.items || []);
  for (const it of items) {
    if (!it.type.startsWith('image/')) continue;
    const f = it.getAsFile();
    if (!f) continue;
    e.preventDefault();
    const url = await fileToDataURL(f);
    state.pendingImages.push(await shrinkImage(url));
    renderAttachments();
  }
});

$('input').addEventListener('input', autoGrow);
$('input').addEventListener('keydown', (e) => {
  const enterSend = state.settings?.ui?.enterToSend !== false;
  if (e.key !== 'Enter' || e.isComposing) return;
  // Ctrl/Cmd+Enter 始终发送
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    return send();
  }
  if (enterSend && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});
$('btnSend').onclick = send;
$('btnStop').onclick = () => {
  if (state.abortCtrl) state.abortCtrl.abort();
};

// ───────────────────────── 面板入口（输入区下栏）─────────────────────────
$('btnParams').onclick = () => window.Panels && window.Panels.openParams(state.activeId);
// 设置入口迁到侧栏底部
const sideSettings = $('btnSideSettings');
if (sideSettings) sideSettings.onclick = () => window.Panels && window.Panels.openSettings('models');

// 侧栏标签切换
document.querySelectorAll('.side-tab').forEach((tab) => {
  tab.onclick = () => {
    document.querySelectorAll('.side-tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    const which = tab.dataset.panel;
    if (which === 'chats') {
      renderChatList();
    } else if (which === 'kb') {
      window.Panels && window.Panels.openKB();
      tab.classList.remove('active');
      document.querySelector('.side-tab[data-panel="chats"]').classList.add('active');
    } else if (which === 'memory') {
      window.Panels && window.Panels.openMemory();
      tab.classList.remove('active');
      document.querySelector('.side-tab[data-panel="chats"]').classList.add('active');
    } else if (which === 'stats') {
      window.Panels && window.Panels.openStats();
      tab.classList.remove('active');
      document.querySelector('.side-tab[data-panel="chats"]').classList.add('active');
    } else if (which === 'perm') {
      window.Panels && window.Panels.openPerm();
      tab.classList.remove('active');
      document.querySelector('.side-tab[data-panel="chats"]').classList.add('active');
    }
  };
});

// 全局刷新配置（供 panels 调用）
// 用 Object.assign 合并，避免覆盖前面已挂载的 switchConfig
Object.assign(window.App || (window.App = {}), {
  refreshConfigs: async () => {
    await loadConfigs();
  },
  refreshChats: async () => {
    await loadChats();
  },
  reloadIdentity: () => {
    renderMessages();
  },
  switchConfig,
  updateChatRing,
  loadIdentity,
  saveIdentity,
  openChat,
  newChat,
  send,
  getState: () => state,
});

// ───────────────────────── 启动 ─────────────────────────
(async function init() {
  try {
    // 先加载设置
    try {
      const r = await (window.authFetch || fetch)('/api/settings');
      const j = await r.json();
      state.settings = j.settings || {};
      // 外观（主题 / 布局 / 背景 / 自定义 CSS）以服务端为同步点，字号 / 密度一起应用
      if (window.Theme?.applyAll) window.Theme.applyAll(state.settings.ui);
      if (window.Panels?.applyUiSettings) window.Panels.applyUiSettings(state.settings.ui);
    } catch {
      state.settings = {};
    }

    await loadConfigs();
    await loadChats();
    renderMessages();
    autoGrow();

    // 常用词
    if (window.UI) await window.UI.loadPhrases();
  } catch (e) {
    setStatus('初始化失败: ' + e.message, 'err');
  }
})();
