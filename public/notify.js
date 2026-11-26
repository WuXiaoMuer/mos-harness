'use strict';
/**
 * 通知系统
 *  - Toast 气泡（右上角，自动消失，可手动关闭）
 *  - 任务中心（记录最近的生成任务）
 *  - 浏览器桌面通知（可选）
 *  - 会话列表转动进度环
 */
(function () {
  const el = (t, c, x) => {
    const e = document.createElement(t);
    if (c) e.className = c;
    if (x != null) e.textContent = x;
    return e;
  };

  // ───────────────────────── Toast ─────────────────────────
  let stack = null;

  function ensureStack() {
    if (stack && document.body.contains(stack)) return stack;
    stack = document.querySelector('.toast-stack');
    if (!stack) {
      stack = el('div', 'toast-stack');
      document.body.appendChild(stack);
    }
    return stack;
  }

  const ICONS = { ok: '✓', warn: '!', err: '✕', info: 'i' };

  /**
   * @param {string} msg  正文
   * @param {object} opt  { type: ok|warn|err|info, title, duration, onClick }
   */
  function toast(msg, opt = {}) {
    const type = opt.type || 'info';
    const duration = opt.duration ?? (type === 'err' ? 5000 : 3000);
    const s = ensureStack();

    const t = el('div', 'toast ' + type);
    t.appendChild(el('div', 'toast-ico', ICONS[type] || 'i'));

    const body = el('div', 'toast-body');
    if (opt.title) body.appendChild(el('div', 'toast-title', opt.title));
    body.appendChild(el('div', 'toast-msg', msg));
    t.appendChild(body);

    const close = el('button', 'toast-close', '✕');
    t.appendChild(close);

    if (duration > 0) {
      const bar = el('div', 'toast-progress');
      bar.style.animationDuration = duration + 'ms';
      t.appendChild(bar);
    }

    let timer = null;
    const dismiss = () => {
      clearTimeout(timer);
      t.classList.add('leaving');
      setTimeout(() => t.remove(), 200);
    };

    close.onclick = dismiss;
    if (opt.onClick) {
      body.style.cursor = 'pointer';
      body.onclick = () => {
        opt.onClick();
        dismiss();
      };
    }

    s.appendChild(t);

    // 最多同时显示 4 条
    while (s.children.length > 4) s.firstChild.remove();

    if (duration > 0) timer = setTimeout(dismiss, duration);
    return dismiss;
  }

  // ───────────────────────── 任务中心 ─────────────────────────
  const tasks = [];
  const MAX_TASKS = 30;
  let unread = 0;

  function addTask(task) {
    const t = {
      id: task.id || 't_' + Date.now(),
      chatId: task.chatId || '',
      title: task.title || '对话',
      model: task.model || '',
      status: 'running', // running | done | error
      percent: 0,
      startedAt: Date.now(),
      finishedAt: null,
      files: [],
      steps: 0,
    };
    tasks.unshift(t);
    if (tasks.length > MAX_TASKS) tasks.pop();
    renderBadge();
    return t;
  }

  function updateTask(id, patch) {
    const t = tasks.find((x) => x.id === id);
    if (!t) return null;
    Object.assign(t, patch);
    if (patch.status && patch.status !== 'running' && !t.finishedAt) {
      t.finishedAt = Date.now();
      unread++;
      renderBadge();
    }
    return t;
  }

  function finishTask(id, status, extra = {}) {
    const t = updateTask(id, { status, ...extra });
    if (t) {
      const ok = status === 'done';
      toast(
        ok ? `「${t.title}」已完成` : `「${t.title}」执行出错`,
        {
          type: ok ? 'ok' : 'err',
          title: ok ? '任务完成' : '任务失败',
          onClick: t.chatId ? () => window.App?.openChat?.(t.chatId) : null,
        }
      );
      // 桌面通知
      desktopNotify(ok ? '任务完成' : '任务失败', t.title);
    }
    return t;
  }

  function renderBadge() {
    const badge = document.getElementById('bellBadge');
    if (!badge) return;
    const running = tasks.filter((t) => t.status === 'running').length;
    const n = running || unread;
    if (n > 0) {
      badge.textContent = String(n);
      badge.classList.add('show');
      badge.style.background = running ? 'var(--warn)' : 'var(--danger)';
    } else {
      badge.classList.remove('show');
    }
  }

  function clearUnread() {
    unread = 0;
    renderBadge();
  }

  // ───────────────────────── 桌面通知 ─────────────────────────
  function desktopNotify(title, body) {
    try {
      if (!('Notification' in window)) return;
      if (Notification.permission === 'granted') {
        new Notification(title, { body, icon: '/favicon.png', silent: false });
      }
    } catch {}
  }

  async function requestNotifyPermission() {
    try {
      if (!('Notification' in window)) return 'unsupported';
      if (Notification.permission === 'granted') return 'granted';
      const r = await Notification.requestPermission();
      return r;
    } catch {
      return 'error';
    }
  }

  // ───────────────────────── 会话内进度环 ─────────────────────────
  const RING_LEN = 37.7; // 2πr, r=6

  function ringSvg(cls) {
    const wrap = el('div', 'ci-ring ' + (cls || ''));
    wrap.innerHTML = `
      <svg viewBox="0 0 16 16">
        <circle class="cr-bg" cx="8" cy="8" r="6" fill="none" stroke-width="2" />
        <circle class="cr-fg" cx="8" cy="8" r="6" fill="none" stroke-width="2"
                stroke-dasharray="${RING_LEN}" stroke-dashoffset="${RING_LEN}"
                stroke-linecap="round" transform="rotate(-90 8 8)" />
      </svg>`;
    return wrap;
  }

  function setRingProgress(node, pct) {
    if (!node) return;
    const fg = node.querySelector('.cr-fg');
    if (!fg) return;
    const off = RING_LEN * (1 - Math.max(0, Math.min(100, pct)) / 100);
    fg.setAttribute('stroke-dashoffset', String(off));
  }

  // ───────────────────────── 任务中心面板 ─────────────────────────
  function openTaskCenter() {
    const P = window.Panels;
    if (!P?.drawer) return;
    clearUnread();

    const render = (key, box) => {
      box.innerHTML = '';

      if (!tasks.length) {
        box.appendChild(el('div', 'empty-hint', '还没有任务记录'));
        return;
      }

      for (const t of tasks) {
        const row = el('div', 'task-item');

        // 小进度环
        const ringWrap = el('div', 'ti-ring ' + t.status);
        ringWrap.innerHTML = `
          <svg viewBox="0 0 22 22">
            <circle class="tr-bg" cx="11" cy="11" r="9" fill="none" stroke-width="2.5" />
            <circle class="tr-fg" cx="11" cy="11" r="9" fill="none" stroke-width="2.5"
                    stroke-dasharray="56.5" stroke-dashoffset="56.5"
                    stroke-linecap="round" transform="rotate(-90 11 11)" />
          </svg>`;
        if (t.status !== 'running') {
          const fg = ringWrap.querySelector('.tr-fg');
          if (fg) fg.setAttribute('stroke-dashoffset', '0');
        }
        row.appendChild(ringWrap);

        const body = el('div', 'ti-body');
        body.appendChild(el('div', 'ti-title', t.title));

        const meta = el('div', 'ti-meta');
        if (t.model) meta.appendChild(el('span', null, t.model));
        const dur = ((t.finishedAt || Date.now()) - t.startedAt) / 1000;
        meta.appendChild(el('span', null, dur.toFixed(1) + 's'));
        if (t.steps) meta.appendChild(el('span', null, `${t.steps} 步`));
        if (t.files?.length) meta.appendChild(el('span', null, `${t.files.length} 文件`));
        body.appendChild(meta);
        row.appendChild(body);

        const st = el(
          'span',
          'ti-state ' + (t.status === 'done' ? 'done' : t.status === 'error' ? 'err' : 'running'),
          t.status === 'done' ? '完成' : t.status === 'error' ? '失败' : '运行中'
        );
        row.appendChild(st);

        if (t.chatId) {
          row.onclick = () => {
            P.drawer.close();
            window.App?.openChat?.(t.chatId);
          };
        }
        box.appendChild(row);
      }
    };

    P.drawer.open('任务中心', [{ key: 'list', label: '全部任务' }], 'list', render);
  }

  // ───────────────────────── 初始化 ─────────────────────────
  function init() {
    const bell = document.getElementById('btnBell');
    if (bell) bell.onclick = openTaskCenter;
    renderBadge();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.Notify = {
    toast,
    addTask,
    updateTask,
    finishTask,
    tasks,
    openTaskCenter,
    ringSvg,
    setRingProgress,
    requestNotifyPermission,
    clearUnread,
    desktopNotify,
  };
})();
