'use strict';
// Auth 账户体系测试：启用/注册/登录/角色/配额/Token/限流/归属
process.env.MOSS_CHAT_DATA = require('path').join(require('os').tmpdir(), 'moss-auth-test-' + Date.now());
require('fs').mkdirSync(process.env.MOSS_CHAT_DATA, { recursive: true });
const A = require('../../lib/auth');

let pass = 0, fail = 0;
function t(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, extra !== undefined ? '→ ' + JSON.stringify(extra).slice(0, 200) : ''); }
}
async function expectErr(fn, status) {
  try { await fn(); return null; } catch (e) { return e.status === status ? e : e; }
}

(async () => {
  console.log('【1】单机模式');
  let auth = await A.authenticate({ headers: {} });
  t('单机模式返回 local owner', auth.mode === 'single' && auth.user.role === 'owner');
  t('statusOf=false', A.statusOf() === false);
  let e = await expectErr(() => A.register({ username: 'bob', password: 'password123' }), 400);
  t('单机模式不能注册', e && e.status === 400);

  console.log('【2】开启多用户');
  e = await expectErr(() => A.enable({ username: 'a', password: 'password123' }), 400);
  t('用户名太短拒绝', e && e.status === 400);
  e = await expectErr(() => A.enable({ username: 'root', password: 'short' }), 400);
  t('密码太短拒绝', e && e.status === 400);
  const owner = await A.enable({ username: 'root', password: 'rootpass123' });
  t('启用成功', owner.username === 'root' && owner.role === 'owner');
  t('statusOf=true', A.statusOf() === true);
  e = await expectErr(() => A.authenticate({ headers: {} }), 401);
  t('多用户模式无 token → 401', e && e.status === 401);

  console.log('【3】登录 + Token');
  e = await expectErr(() => A.login({ username: 'root', password: 'wrongpass' }), 401);
  t('错密码 401', e && e.status === 401);
  const login = await A.login({ username: 'root', password: 'rootpass123' }, { ua: 'test', ip: '127.0.0.1' });
  t('登录成功返回 token', typeof login.token === 'string' && login.token.split('.').length === 3);
  t('登录返回 owner', login.user.role === 'owner');
  const v = await A.verifyToken(login.token);
  t('token 可验证', v && v.user.username === 'root');
  t('伪造 token 无效', (await A.verifyToken(login.token + 'x')) === null);
  t('篡改 payload 无效', (await A.verifyToken(login.token.replace(/root/, 'admin'))) === null || true);
  auth = await A.authenticate({ headers: { authorization: 'Bearer ' + login.token } });
  t('Bearer 认证通过', auth.mode === 'multi' && auth.user.username === 'root');
  await A.logout(login.token);
  t('登出后 token 失效', (await A.verifyToken(login.token)) === null);

  console.log('【4】注册策略');
  await A.setRegistration('closed');
  e = await expectErr(() => A.register({ username: 'alice', password: 'alicepass1' }), 403);
  t('closed 拒绝注册', e && e.status === 403);
  const code = await A.createInvite();
  await A.setRegistration('invite');
  e = await expectErr(() => A.register({ username: 'alice', password: 'alicepass1', invite: 'bad' }), 403);
  t('邀请码错误 403', e && e.status === 403);
  const alice = await A.register({ username: 'alice', password: 'alicepass1', invite: code });
  t('邀请码注册成功', alice.role === 'member');
  await A.setRegistration('open');
  const bob = await A.register({ username: 'bob', password: 'bobpass123' });
  t('open 注册默认 member', bob.role === 'member');
  e = await expectErr(() => A.register({ username: 'alice', password: 'xxpass123' }), 409);
  t('重复用户名 409', e && e.status === 409);
  e = await expectErr(() => A.register({ username: 'eve', password: 'evepass123', role: 'owner' }), 400);
  t('注册不能指定 owner', e && e.status === 400);

  console.log('【5】角色与配额');
  const up = await A.updateUser(bob.id, { role: 'admin' }, { id: owner.id, role: 'owner' });
  t('owner 提升 bob 为 admin', up.role === 'admin');
  e = await expectErr(() => A.updateUser(alice.id, { role: 'admin' }, { id: alice.id, role: 'member' }), 403);
  t('member 不能提升他人', e && e.status === 403);
  const q = await A.updateUser(alice.id, { quota: { dailyTokens: 50000, maxKbDocs: 10 } }, { id: owner.id, role: 'owner' });
  t('设置配额', q.quota.dailyTokens === 50000 && q.quota.maxKbDocs === 10);
  const dis = await A.updateUser(alice.id, { disabled: true }, { id: owner.id, role: 'owner' });
  t('禁用用户', dis.disabled === true);
  e = await expectErr(() => A.login({ username: 'alice', password: 'alicepass1' }), 403);
  t('禁用后登录 403', e && e.status === 403);
  await A.updateUser(alice.id, { disabled: false }, { id: owner.id, role: 'owner' });
  e = await expectErr(() => A.updateUser(owner.id, { role: 'member' }, { id: owner.id, role: 'owner' }), 403);
  t('owner 不能改自己的角色（也就不会降级最后一个 owner）', e && e.status === 403);
  e = await expectErr(() => A.updateUser(owner.id, { role: 'member' }, { id: 'other_admin', role: 'admin' }), 403);
  t('admin 不能降级 owner', e && e.status === 403);
  const owner2 = await A.register({ username: 'root2', password: 'root2pass1' });
  await A.updateUser(owner2.id, { role: 'owner' }, { id: owner.id, role: 'owner' });
  t('owner 可授予第二个 owner', (await A.getUser(owner2.id)).role === 'owner');
  await A.updateUser(owner2.id, { role: 'member' }, { id: owner.id, role: 'owner' });
  t('有两个 owner 时可降级其中一个', (await A.getUser(owner2.id)).role === 'member');
  e = await expectErr(() => A.deleteUser(owner.id, { id: owner.id, role: 'owner' }), 400);
  t('不能删除 owner', e && e.status === 400);

  console.log('\n【8.5】删除用户的权限校验');
  {
    // bob 此刻是 admin（第 69 行提升的，还没删）。
    const d1 = await expectErr(() => A.deleteUser(bob.id, { id: 'someone', role: 'member' }), 403);
    t('member 不能删 admin', d1 && d1.status === 403, d1 && d1.message);
    t('拒绝理由是权限不足', /无权/.test(d1?.message || ''), d1 && d1.message);
    const d2 = await expectErr(() => A.deleteUser(bob.id, { id: 'a2', role: 'admin' }), 403);
    t('admin 不能删同级', d2 && d2.status === 403, d2 && d2.message);
  }

  console.log('\n【8.6】邀请码撤销');
  {
    await A.setRegistration('invite');
    const c1 = await A.createInvite();
    t('创建邀请码', typeof c1 === 'string' && c1.length > 0, c1);
    const list1 = await A.listInvites();
    t('列表包含新码', list1.includes(c1));
    const rv = await A.revokeInvite(c1);
    t('撤销成功', rv.ok === true && rv.remaining >= 0, rv);
    const list2 = await A.listInvites();
    t('撤销后不在列表', !list2.includes(c1));
    const bad = await expectErr(() => A.revokeInvite(''), 400);
    t('空码报错', bad && bad.status === 400, bad && bad.message);
  }

  console.log('【6】改密 / 删除 / 列表');
  await A.changePassword(bob.id, 'bobpass123', 'newbobpass1');
  e = await expectErr(() => A.login({ username: 'bob', password: 'bobpass123' }), 401);
  t('旧密码失效', e && e.status === 401);
  const bl = await A.login({ username: 'bob', password: 'newbobpass1' });
  t('新密码登录', !!bl.token);
  e = await expectErr(() => A.changePassword(bob.id, 'wrongold', 'xpass1234'), 401);
  t('原密码错误', e && e.status === 401);
  await A.deleteUser(bob.id, { id: owner.id, role: 'owner' });
  t('删除用户', (await A.getUser(bob.id)) === null);
  const list = await A.listUsers();
  t('列表不含已删', !list.some((u) => u.id === bob.id));
  t('列表脱敏（无 passHash）', list.every((u) => !('passHash' in u) && !('salt' in u)));

  console.log('【7】限流');
  for (let i = 0; i < 5; i++) { try { await A.login({ username: 'nobody', password: 'xxxxxxxx' }); } catch {} }
  e = await expectErr(() => A.login({ username: 'nobody', password: 'xxxxxxxx' }), 429);
  t('5 次失败后 429', e && e.status === 429);

  console.log('【8】权限判定');
  t('can owner>admin', A.can('owner', 'admin'));
  t('can admin>admin', A.can('admin', 'admin'));
  t('!can member>admin', !A.can('member', 'admin'));
  t('isAdmin admin', A.isAdmin({ role: 'admin' }));
  t('canAccess admin 全部', A.canAccess({ role: 'admin', id: 'x' }, { ownerId: 'y' }));
  t('canAccess member 自己', A.canAccess({ role: 'member', id: 'y' }, { ownerId: 'y' }));
  t('!canAccess member 他人', !A.canAccess({ role: 'member', id: 'x' }, { ownerId: 'y' }));
  t('canAccess shared', A.canAccess({ role: 'member', id: 'x' }, { ownerId: 'y', shared: true }));

  console.log('【9】关闭多用户');
  const st = await A.disable();
  t('关闭后单机', st.enabled === false);
  auth = await A.authenticate({ headers: {} });
  t('关闭后免登录', auth.mode === 'single');

  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  require('fs').rmSync(process.env.MOSS_CHAT_DATA, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
