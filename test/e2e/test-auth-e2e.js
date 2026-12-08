'use strict';
// 多用户模式端到端：在独立端口 + 临时数据目录启动真实 server，验证鉴权/脱敏/权限
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const PORT = 8899;
const B = `http://127.0.0.1:${PORT}`;
const DATA = path.join(os.tmpdir(), 'moss-auth-e2e-' + Date.now());
fs.mkdirSync(DATA, { recursive: true });

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 200); } catch { return String(x); } })()); };
const j = async (p, opt = {}, token) => {
  const r = await fetch(B + p, { headers: { 'Content-Type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, ...opt });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(__dirname, '..', '..'),
    env: { ...process.env, PORT: String(PORT), MOSS_CHAT_DATA: DATA },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  child.stdout.on('data', (d) => process.stdout.write('[srv] ' + d));
  child.stderr.on('data', (d) => process.stderr.write('[srv-err] ' + d));
  child.on('exit', (code) => console.log('[srv exit]', code));
  // 等端口就绪
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    try { const r = await fetch(B + '/api/auth/status'); if (r.status) break; } catch {}
  }

  try {
    console.log('【1】单机模式（默认）');
    let r = await j('/api/auth/status');
    t('默认单机', r.body.enabled === false && r.body.mode === 'single');
    r = await j('/api/chats');
    t('单机免登录可访问', r.status === 200);

    console.log('【2】开启多用户');
    r = await j('/api/admin/enable-multi', { method: 'POST', body: JSON.stringify({ username: 'root', password: 'rootpass123' }) });
    t('enable 返回 token', r.status === 200 && r.body.token, r);
    const ownerTok = r.body.token;
    r = await j('/api/auth/status');
    t('现为多用户', r.body.enabled === true);

    console.log('【3】未登录被拒');
    r = await j('/api/chats');
    t('无 token → 401 + needLogin', r.status === 401 && r.body.needLogin === true);
    r = await j('/api/configs');
    t('configs 需登录', r.status === 401);
    r = await j('/api/auth/status');
    t('auth/status 公开', r.status === 200);
    r = await j('/api/release');
    t('release 公开', r.status === 200);

    console.log('【4】owner 登录');
    r = await j('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'root', password: 'rootpass123' }) });
    t('登录成功', r.status === 200 && r.body.token);
    const ownerTok2 = r.body.token;
    r = await j('/api/auth/me', {}, ownerTok2);
    t('me 返回 owner', r.body.user.role === 'owner');
    r = await j('/api/configs', {}, ownerTok2);
    t('owner 看 configs 明文 key', r.body.configs.some((c) => c.apiKey && c.apiKey.length > 10));

    console.log('【5】注册 member');
    r = await j('/api/registration', { method: 'PUT', body: JSON.stringify({ mode: 'open' }) }, ownerTok2);
    t('owner 设开放注册', r.status === 200);
    r = await j('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: 'alice', password: 'alicepass1' }) });
    t('开放注册成功', r.status === 200 && r.body.token, r);
    const aliceTok = r.body.token;
    r = await j('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: 'mallory', password: 'mallorypass', role: 'admin' }) });
    t('注册指定角色被拒', r.status === 400);

    console.log('【6】member 权限边界');
    r = await j('/api/configs', {}, aliceTok);
    t('member 可读 configs（脱敏 __SET__）', r.status === 200 && r.body.configs.every((c) => !c.apiKey || c.apiKey === '__SET__'), r.body.configs?.slice(0, 2));
    r = await j('/api/settings', {}, aliceTok);
    t('member 可读 settings（脱敏 token）', r.status === 200 && (r.body.settings.remote.token === '' || r.body.settings.remote.token === '__SET__'));
    r = await j('/api/configs', { method: 'POST', body: JSON.stringify({ name: 'x', model: 'y' }) }, aliceTok);
    t('member 不能写 configs', r.status === 403);
    r = await j('/api/settings', { method: 'PUT', body: JSON.stringify({ ui: { fontSize: 20 } }) }, aliceTok);
    t('member 不能写 settings', r.status === 403);
    r = await j('/api/users', {}, aliceTok);
    t('member 不能列用户', r.status === 403);
    r = await j('/api/tools/call', { method: 'POST', body: JSON.stringify({ name: 'sys_info', args: {} }) }, aliceTok);
    t('member 不能直接调工具', r.status === 403);
    r = await j('/api/guard/policy', { method: 'PUT', body: JSON.stringify({ mode: 'strict' }) }, aliceTok);
    t('member 不能改 guard 策略', r.status === 403);
    r = await j('/api/chats', { method: 'POST', body: JSON.stringify({ title: 'alice chat' }) }, aliceTok);
    t('member 可建会话', r.status === 200);

    console.log('【7】admin 权限');
    // 临时数据目录默认未开工具链，先开启
    await j('/api/permissions', { method: 'PUT', body: JSON.stringify({ enabled: true, system: { info: true } }) }, ownerTok2);
    r = await j('/api/users', { method: 'POST', body: JSON.stringify({ username: 'bob', password: 'bobpass123', role: 'admin' }) }, ownerTok2);
    t('owner 创建 admin', r.status === 200 && r.body.user.role === 'admin', r);
    const bobId = r.body.user.id;
    r = await j('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'bob', password: 'bobpass123' }) });
    const bobTok = r.body.token;
    r = await j('/api/users', {}, bobTok);
    t('admin 可列用户', r.status === 200 && r.body.users.length >= 3);
    r = await j('/api/tools/call', { method: 'POST', body: JSON.stringify({ name: 'sys_info', args: {} }) }, bobTok);
    t('admin 可调安全工具', r.status === 200 && r.body.ok === true, r);
    r = await j('/api/tools/call', { method: 'POST', body: JSON.stringify({ name: 'shell_exec', args: { command: 'rm -rf /' } }) }, bobTok);
    t('admin 调危险命令被 guard 拦', r.body.ok === false && /安全护栏/.test(r.body.error), r.body);
    r = await j('/api/users', { method: 'POST', body: JSON.stringify({ username: 'carol', password: 'carolpass1', role: 'admin' }) }, bobTok);
    t('admin 不能创建 admin（owner 专属路径）', r.status === 403 || r.body.user?.role === 'member', r);
    r = await j('/api/admin/disable-multi', { method: 'POST' }, bobTok);
    t('admin 不能关闭多用户', r.status === 403);

    console.log('【8】禁用用户');
    const aliceId = (await j('/api/users', {}, ownerTok2)).body.users.find((u) => u.username === 'alice').id;
    r = await j('/api/users/' + aliceId, { method: 'PUT', body: JSON.stringify({ disabled: true }) }, ownerTok2);
    t('owner 禁用 alice', r.status === 200 && r.body.user.disabled === true);
    r = await j('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'alice', password: 'alicepass1' }) });
    t('禁用后登录 403', r.status === 403);
    r = await j('/api/chats', {}, aliceTok);
    t('禁用后旧 token 失效', r.status === 401);

    console.log('【9】owner 关闭多用户');
    r = await j('/api/admin/disable-multi', { method: 'POST' }, ownerTok2);
    t('owner 可关闭', r.status === 200 && r.body.enabled === false);
    r = await j('/api/chats');
    t('关闭后免登录', r.status === 200);

    console.log(`\n  通过 ${pass} / 失败 ${fail}`);
  } finally {
    child.kill();
    await sleep(500);
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
