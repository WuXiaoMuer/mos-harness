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
  const opt = { method, headers: {} };
  if (body !== undefined) {
    opt.headers['Content-Type'] = 'application/json';
    opt.body = JSON.stringify(body);
  }
  const r = await fetch(url, opt);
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

function renderChatList() {
  const box = $('chatList');
  box.innerHTML = '';
  if (state.chats.length === 0) {
    box.appendChild(el('div', 'chat-item', '暂无会话'));
    return;
  }
  for (const c of state.chats) {
    const item = el('div', 'chat-item' + (state.chat && state.chat.id === c.id ? ' active' : ''));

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
    if (c.pinned) title.appendChild(el('span', 'pin', '📌'));
    title.appendChild(el('span', null, c.title || '未命名'));
    body.appendChild(title);

    const sub = el('div', 'ci-sub');
    if (c.model) sub.appendChild(el('span', null, c.model));
    sub.appendChild(el('span', null, `${c.count} 条`));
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
    box.appendChild(item);
  }
}

async function newChat() {
  const j = await api('POST', '/api/chats', {});
  state.chat = j.chat;
  await loadChats();
  renderMessages();
  $('input').focus();
}

async function openChat(id) {
  const j = await api('GET', '/api/chats/' + id);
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
  aiName: 'MOSS',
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
    if (m._ctxPct == null && cfg?.contextBudget) {
      const used = window.Composer?.estHistory?.(state.chat?.messages || []) || 0;
      m._ctxPct = Math.min(100, Math.round((used / cfg.contextBudget) * 100));
    }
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
    const r = await fetch(`/api/chats/${chatId}/tasks`);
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

function renderMessages() {
  const box = $('messages');
  box.innerHTML = '';
  $('chatTitle').textContent = state.chat ? state.chat.title : '新对话';

  if (!state.chat || state.chat.messages.length === 0) {
    box.appendChild(buildWelcome());
    return;
  }

  // 历史消息多时不逐条播入场动画，避免打开会话时闪烁
  box.classList.add('no-anim');
  for (const m of state.chat.messages) {
    box.appendChild(messageNode(m, { reasoningOpen: false }));
  }
  scrollToBottom();

  // 下一帧恢复动画，后续新消息才有入场效果
  requestAnimationFrame(() => {
    requestAnimationFrame(() => box.classList.remove('no-anim'));
  });
}

function buildWelcome() {
  const cfg = activeConfig();
  const w = el('div', 'welcome');
  w.id = 'welcome';
  w.appendChild(el('h1', null, '开始新的对话'));
  const p = el('p');
  p.innerHTML = '当前使用 <b>' + (cfg ? `${cfg.model} · ${cfg.name}` : '—') + '</b>';
  w.appendChild(p);
  const tips = el('div', 'welcome-tips');
  for (const t of [
    ['Nex-N2.6', '推理模型，支持文本 / 图片 / 视频，限时免费'],
    ['MOSS-VL-1.0', '纯视觉理解，图片识别更干净，限时免费'],
    ['并发上限 3', '超出会自动排队，不会直接报错'],
  ]) {
    const d = el('div', 'tip');
    d.innerHTML = `<b>${t[0]}</b> ${t[1]}`;
    tips.appendChild(d);
  }
  w.appendChild(tips);
  return w;
}

function scrollToBottom() {
  const box = $('messages');
  box.scrollTop = box.scrollHeight;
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
  scrollToBottom();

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

  // 流式渲染节流（约 40ms 一次），兼顾流畅度与动画不被打断
  let pendingRender = false;
  let lastRenderAt = 0;
  const RENDER_INTERVAL = 40;

  function doRender() {
    if (!bubble || !bubble.isConnected) return;
    bubble.innerHTML = window.MD ? window.MD.render(asstMsg.content) : escapeHtml(asstMsg.content);
    bubble.appendChild(el('span', 'cursor-blink'));
    // 记住哪些块已播过动画，避免每次重渲染都重播
    bubble.querySelectorAll('.md-p, .md-h1, .md-h2, .md-h3, .code-block, ul, ol, .md-quote, .md-table-wrap').forEach((n, i, arr) => {
      if (i < arr.length - 1) n.style.animation = 'none';
    });
    lastRenderAt = Date.now();
    scrollToBottom();
  }

  function scheduleBubbleRender() {
    if (pendingRender) return;
    const wait = Math.max(0, RENDER_INTERVAL - (Date.now() - lastRenderAt));
    pendingRender = true;
    setTimeout(() => {
      pendingRender = false;
      doRender();
    }, wait);
  }

  state.streaming = true;
  $('btnSend').classList.add('hidden');
  $('btnStop').classList.remove('hidden');
  setStatus('生成中…', 'busy');

  // 顶部扫光进度条
  const topProg = $('topbarProgress');
  if (topProg) topProg.classList.add('active');

  // 任务中心记录 + 会话列表转动环
  const taskTitle = (text || '图片对话').slice(0, 40);
  const task = window.Notify?.addTask({
    chatId: state.chat.id,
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
    const res = await fetch('/api/chat', {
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
          $('chatTitle').textContent = ev.title;
          if (state.chat) state.chat.title = ev.title;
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
            updateChatRing(state.chat.id, ev.percent, 'running');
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
            if (bubble) {
              bubble.innerHTML = window.MD ? window.MD.render(ev.clean) : escapeHtml(ev.clean);
            }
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
      updateChatRing(state.chat.id, 100, errored ? 'err' : 'done');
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

    // 用最终状态重渲染这条消息
    const fresh = messageNode(asstMsg, { reasoningOpen: false });
    if (asstNode.parentNode) asstNode.parentNode.replaceChild(fresh, asstNode);

    await loadChats();
    $('chatTitle').textContent = state.chat.title;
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
$('btnToggleSide').onclick = () => $('sidebar').classList.toggle('open');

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
      const r = await fetch('/api/settings');
      const j = await r.json();
      state.settings = j.settings || {};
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
