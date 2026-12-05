'use strict';
/**
 * NetProxy —— 通用网络代理层
 *
 * 作用：让某些模型请求经由用户自己配置的 HTTP 代理出去。
 *   MOS ──→ [MOSS_CHAT_PROXY] ──→ 目标服务
 *
 * 原则：
 *   - MOS 不知道代理后面是什么软件。代理工具的选择、订阅、节点，
 *     全是用户自己的事；MOS 只认一个 HTTP 代理地址。
 *   - 不做任何代理软件的内部操作（不读节点列表、不切节点）。
 *     要换出口，用户在自己的工具里换。
 *   - 不设默认代理地址。没配就走直连；配置是用户显式的行为。
 * 本模块只负责：配置、状态探测、诊断。实际发请求由 server.js 的 fetchWithProxy 完成。
 */

const http = require('http');
const https = require('https');
const tls = require('tls');

let configured = '';      // 用户配置的代理地址
let lastCheck = null;     // { at, result }

function configure(url) {
  configured = String(url || '').trim();
  lastCheck = null;
}

function proxyUrl() { return configured; }
function enabled() { return !!configured; }

/** 解析代理地址 → { host, port, auth, secure }，无效返回 null */
function parseProxy(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const auth = u.username
    ? Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || '')}`).toString('base64')
    : null;
  return { host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80), auth, secure: u.protocol === 'https:' };
}

// ───────────────────────── 连通性 ─────────────────────────

/**
 * 经代理 CONNECT 到目标主机。
 * 语义：代理返回 200 即「隧道已建立」= 代理可用。不继续做 TLS 握手——
 * 目标站点是否响应是另一回事，不该算在代理头上。
 */
function tunnel(target, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = parseProxy(configured);
    if (!p) return resolve({ ok: false, error: 'proxy_invalid', ms: 0 });
    const tgt = new URL(target);
    const host = `${tgt.hostname}:${tgt.port || 443}`;
    const headers = { host };
    if (p.auth) headers['Proxy-Authorization'] = 'Basic ' + p.auth;
    let settled = false;
    let timer = null;
    const done = (v) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); resolve(v); };
    timer = setTimeout(() => { req.destroy(); done({ ok: false, error: 'timeout', ms: Date.now() - t0 }); }, timeoutMs);
    const req = http.request({ host: p.host, port: p.port, method: 'CONNECT', path: host, headers });
    req.on('connect', (x, socket) => {
      socket.destroy();
      if (x.statusCode !== 200) return done({ ok: false, error: 'proxy_http_' + x.statusCode, ms: Date.now() - t0 });
      done({ ok: true, status: 200, ms: Date.now() - t0 });
    });
    req.on('error', (e) => done({ ok: false, error: e.code || e.message, ms: Date.now() - t0 }));
    req.end();
  });
}

/** 出口 IP 与地区（经代理访问一个回显服务）。失败返回 null，不致命。 */
async function egress(timeoutMs = 8000) {
  const p = parseProxy(configured);
  if (!p) return null;
  try {
    const r = await new Promise((resolve, reject) => {
      let settled = false;
      let sock = null;
      let timer = null;
      const done = (fn, v) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        try { sock?.destroy(); } catch {}
        fn(v);
      };
      // 整体硬超时：CONNECT / TLS 握手 / 请求任一阶段超时都收尾，不留悬挂 socket
      timer = setTimeout(() => { req.destroy(); done(reject, new Error('timeout')); }, timeoutMs);
      const host = 'ipinfo.io:443';
      const headers = { host };
      if (p.auth) headers['Proxy-Authorization'] = 'Basic ' + p.auth;
      const req = http.request({ host: p.host, port: p.port, method: 'CONNECT', path: host, headers });
      req.on('connect', (x, socket) => {
        sock = socket;
        if (x.statusCode !== 200) return done(reject, new Error('proxy_http_' + x.statusCode));
        const s = tls.connect({ socket, servername: 'ipinfo.io' }, () => {
          const r2 = https.request({ host: 'ipinfo.io', path: '/json', method: 'GET', socket: s, agent: false, headers: { 'User-Agent': 'curl/8' } }, (y) => {
            let b = '';
            y.on('data', (c) => (b += c));
            y.on('end', () => { try { done(resolve, JSON.parse(b)); } catch (e) { done(reject, e); } });
          });
          r2.on('error', (e) => done(reject, e));
          r2.end();
        });
        s.on('error', (e) => done(reject, e));
      });
      req.on('error', (e) => done(reject, e));
      req.end();
    });
    return { ip: r.ip, country: r.country, region: r.region, org: r.org };
  } catch {
    return null;
  }
}

/**
 * 代理状态。结果缓存 60s。
 * @param {object} opts { force?: boolean }
 */
async function status(opts = {}) {
  if (!configured) {
    return { enabled: false, ok: false, proxy: null, message: '未配置代理。需要走代理的模型请在 .env 设置 MOSS_CHAT_PROXY。' };
  }
  const p = parseProxy(configured);
  if (!p) {
    return { enabled: true, ok: false, proxy: redact(configured), message: '代理地址无效，应为 http://host:port 或 http://user:pass@host:port' };
  }
  if (lastCheck && Date.now() - lastCheck.at < 60_000 && !opts.force) {
    return { enabled: true, proxy: redact(configured), cached: true, ...lastCheck.result };
  }
  const base = await tunnel('https://www.gstatic.com/generate_204', opts.timeoutMs);
  let result;
  if (!base.ok) {
    result = { ok: false, latencyMs: base.ms, error: base.error, diagnosis: diagnoseError(base.error, p) };
  } else {
    const eg = await egress(opts.timeoutMs);
    result = { ok: true, latencyMs: base.ms, egress: eg, region: eg?.country || null, checkedAt: new Date().toISOString() };
  }
  lastCheck = { at: Date.now(), result };
  return { enabled: true, proxy: redact(configured), ...result };
}

function diagnoseError(code, p) {
  if (code === 'ECONNREFUSED') return { reason: 'refused', message: `代理 ${p.host}:${p.port} 拒绝连接。请确认代理软件已启动、端口正确。` };
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { reason: 'dns', message: `解析不了代理主机 ${p.host}。请检查 MOSS_CHAT_PROXY 的地址。` };
  if (code === 'timeout') return { reason: 'timeout', message: `连接代理 ${p.host}:${p.port} 超时。代理软件可能没响应，或端口被占用。` };
  if (code === 'proxy_http_407') return { reason: 'auth', message: '代理要求认证。请在地址里带上用户名密码：http://user:pass@host:port' };
  if (/^proxy_http_/.test(code)) return { reason: 'proxy_http', message: `代理返回 ${code.replace('proxy_http_', 'HTTP ')}。目标可能被代理规则拒绝，或代理不支持 CONNECT。` };
  return { reason: code || 'unknown', message: `代理错误：${code}` };
}

function redact(url) { return String(url).replace(/\/\/[^@/]+@/, '//***@'); }

module.exports = { configure, proxyUrl, enabled, parseProxy, tunnel, egress, status, diagnoseError, redact };
