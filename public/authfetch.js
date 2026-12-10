'use strict';
/**
 * 带鉴权的 fetch —— 所有访问 /api/* 的请求都应该走这里
 *
 * 背景：多用户模式下每个 /api/* 都要带 Authorization: Bearer <token>。
 * 之前很多地方直接用裸 fetch，没带 token，于是：
 *   GET /api/agents     401
 *   GET /api/settings   401
 *   GET /api/phrases    401
 *   GET /api/permissions 401
 *   POST /api/chat      401   ← 点发送必然失败
 * 单机模式下这些都能过，所以问题被掩盖到开启多用户才暴露。
 *
 * 这里统一处理：
 *   1. 自动附加 token
 *   2. 401 时触发一次登录，登录成功后重试
 *   3. 返回原始 Response，调用方照常用 .json() / .text() / body 流
 */
(function () {
  if (window.authFetch) return;   // 只装一次

  let loginPromise = null;

  /** 取 token */
  function tok() {
    try { return localStorage.getItem('moss-token') || ''; } catch { return ''; }
  }

  /**
   * 触发登录并等它完成。
   * 并发 401 时只弹一个框，所有请求共享同一个 Promise。
   */
  function ensureLogin() {
    if (loginPromise) return loginPromise;
    loginPromise = new Promise((resolve) => {
      const login = window.Admin && window.Admin.login;
      if (typeof login !== 'function') {
        resolve(false);
        return;
      }
      Promise.resolve(login(() => resolve(true))).then(
        () => { /* 登录框已关闭也会 resolve，由下面判断 token */ },
        () => resolve(false),
      );
    }).then((ok) => {
      loginPromise = null;
      return ok && !!tok();
    });
    return loginPromise;
  }

  /**
   * @param {string} input  URL
   * @param {object} [init] fetch 选项
   * @param {object} [opts] { retryOn401 = true }
   */
  async function authFetch(input, init = {}, opts = {}) {
    const retryOn401 = opts.retryOn401 !== false;
    const url = String(input);

    // 哪些 /api/auth/* 不需要 token：
    //   captcha / login / register —— 登录前就要能调
    // 其余（status、me、logout、password）必须带 token，
    // 否则 status 永远返回 user:null，账号条一直显示"未登录"。
    const AUTH_OPEN = /^\/api\/auth\/(captcha|login|register)\b/;
    const isAuth = url.startsWith('/api/auth/');
    const needAuth = url.startsWith('/api/') && !AUTH_OPEN.test(url);
    // 带 token 但 401 时不要去弹登录框（status/me 探测用）
    const canRetry = needAuth && !isAuth;

    const headers = { ...(init.headers || {}) };
    const t = tok();
    if (needAuth && t) headers.authorization = 'Bearer ' + t;

    let res = await fetch(input, { ...init, headers });

    if (canRetry && res.status === 401 && retryOn401) {
      const ok = await ensureLogin();
      if (ok) {
        const t2 = tok();
        headers.authorization = 'Bearer ' + t2;
        res = await fetch(input, { ...init, headers });
      }
    }
    return res;
  }

  /** 便捷：JSON 请求，自动解析并检查 ok 字段 */
  authFetch.json = async (input, init = {}, opts = {}) => {
    const res = await authFetch(input, init, opts);
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.ok === false) {
      const err = new Error(j.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.body = j;
      throw err;
    }
    return j;
  };

  /** 便捷：POST JSON */
  authFetch.post = (input, body, opts = {}) =>
    authFetch.json(input, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, opts);

  /** 便捷：PUT JSON */
  authFetch.put = (input, body, opts = {}) =>
    authFetch.json(input, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, opts);

  window.authFetch = authFetch;
})();
