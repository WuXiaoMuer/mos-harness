'use strict';
// NetProxy 通用网络代理测试：解析 / 隧道 / 认证 / 诊断 / 状态缓存（不依赖真实代理）
process.env.MOSS_CHAT_DATA = require('path').join(require('os').tmpdir(), 'moss-netproxy-test-' + Date.now());
const http = require('http');
const net = require('net');
const N = require('../../lib/netproxy');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 200); } catch { return String(x); } })()); };

/** 起一个 mock HTTP 代理：只处理 CONNECT，按模式回应。tunnel() 只看 CONNECT 的状态码，不需要真 TLS 上游 */
function mockProxy({ requireAuth = null, reply = 200 } = {}) {
  const seen = [];
  const srv = http.createServer((req, res) => { res.writeHead(405); res.end(); });
  srv.on('connect', (req, clientSock) => {
    seen.push({ path: req.url, auth: req.headers['proxy-authorization'] });
    if (requireAuth !== null && req.headers['proxy-authorization'] !== 'Basic ' + Buffer.from(requireAuth).toString('base64')) {
      clientSock.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); clientSock.destroy(); return;
    }
    if (reply !== 200) { clientSock.write(`HTTP/1.1 ${reply} Bad\r\n\r\n`); clientSock.destroy(); return; }
    clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    // 隧道"建立"后不回任何数据；tunnel() 在收到 200 时即判定成功并主动关闭
    clientSock.on('error', () => {});
    clientSock.on('data', () => {});
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port, seen })));
}

(async () => {
  console.log('【1】解析');
  let p = N.parseProxy('http://127.0.0.1:7890');
  t('host/port', p && p.host === '127.0.0.1' && p.port === 7890 && p.auth === null);
  p = N.parseProxy('http://user:p%40ss@proxy.local:8080');
  t('认证信息 base64', p && p.auth === Buffer.from('user:p@ss').toString('base64') && p.port === 8080);
  p = N.parseProxy('http://proxy.local');
  t('http 默认 80', p && p.port === 80);
  p = N.parseProxy('https://proxy.local');
  t('https 默认 443', p && p.port === 443 && p.secure);
  t('socks5 不支持 → null', N.parseProxy('socks5://127.0.0.1:1080') === null);
  t('非法 → null', N.parseProxy('not a url') === null);

  console.log('【2】未配置');
  N.configure('');
  t('enabled=false', N.enabled() === false);
  const st0 = await N.status();
  t('状态提示去配置', st0.enabled === false && /MOSS_CHAT_PROXY/.test(st0.message));
  N.configure('garbage');
  const stBad = await N.status();
  t('无效地址提示', stBad.ok === false && /无效/.test(stBad.message));

  console.log('【3】隧道 + 诊断');
  N.configure('http://127.0.0.1:1');  // 没人监听
  let st = await N.status();
  t('拒绝连接 → ok=false', st.ok === false);
  t('诊断 reason=refused', st.diagnosis?.reason === 'refused' && /拒绝连接/.test(st.diagnosis.message), st.diagnosis);
  const r1 = N.redact('http://user:secret@1.2.3.4:8080');
  t('redact 脱敏', r1 === 'http://***@1.2.3.4:8080');
  t('redact 无认证不变', N.redact('http://1.2.3.4:8080') === 'http://1.2.3.4:8080');

  const authProxy = await mockProxy({ requireAuth: 'u:p', reply: 407 });
  N.configure(`http://127.0.0.1:${authProxy.port}`);
  st = await N.status();
  t('407 → 诊断 auth', st.ok === false && st.diagnosis?.reason === 'auth', st.diagnosis);
  N.configure(`http://u:p@127.0.0.1:${authProxy.port}/x`);
  await N.status({ force: true });
  t('带认证时发送 Proxy-Authorization', authProxy.seen.some((s) => s.auth === 'Basic ' + Buffer.from('u:p').toString('base64')), authProxy.seen);
  t('CONNECT 路径为目标 host:port', authProxy.seen.some((s) => s.path === 'www.gstatic.com:443'));

  const okProxy = await mockProxy({ reply: 200 });
  N.configure(`http://127.0.0.1:${okProxy.port}`);
  st = await N.status({ force: true, timeoutMs: 1500 });
  t('隧道 200 → ok=true', st.ok === true && typeof st.latencyMs === 'number', st);
  t('egress 失败不致命', st.egress === null || typeof st.egress === 'object');
  const before = st;
  const st2 = await N.status();
  t('60s 内走缓存', st2.cached === true && st2.ok === before.ok);
  const st3 = await N.status({ force: true });
  t('force 绕过缓存', st3.cached === undefined);

  console.log('【4】其他诊断分支');
  t('dns', N.diagnoseError('ENOTFOUND', { host: 'x' }).reason === 'dns');
  t('timeout', N.diagnoseError('timeout', { host: 'x', port: 1 }).reason === 'timeout');
  t('proxy_http_502', N.diagnoseError('proxy_http_502', { host: 'x' }).reason === 'proxy_http' && /HTTP 502/.test(N.diagnoseError('proxy_http_502', {}).message));
  t('unknown', N.diagnoseError('EWEIRD', {}).reason === 'EWEIRD');
  t('proxyUrl', N.proxyUrl().includes('127.0.0.1'));

  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  authProxy.srv.close(); okProxy.srv.close();
  require('fs').rmSync(process.env.MOSS_CHAT_DATA, { recursive: true, force: true });
  await new Promise((r) => setTimeout(r, 300));
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
