'use strict';
// shell_exec 白名单与超时行为测试
const fs = require('fs');
const path = require('path');
const os = require('os');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-shell-'));
process.env.MOSS_CHAT_DATA = TMP;

const T = require('../../lib/tools');
T.attachRegistry({ get: () => null }, TMP);

let pass = 0, fail = 0;
const t = (n, c, x) => {
  c ? pass++ : fail++;
  console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 220); } catch { return String(x); } })());
};

(async () => {
  console.log('【1】白名单元字符拦截');
  await T.savePerms({ enabled: true, shell: { enabled: true, allowlist: ['echo', 'node'] } });

  const evil = [
    'echo ok && rm -rf /tmp/x',
    'echo ok; whoami',
    'echo ok | cat /etc/passwd',
    'echo ok > /tmp/pwned',
    'echo $(id)',
    'echo `id`',
    'echo ok\nrm -rf /tmp/x',
  ];
  for (const cmd of evil) {
    let err = '';
    try { await T.TOOLS.shell_exec.run({ command: cmd }); } catch (e) { err = e.message; }
    // 有的会被更早的 DANGEROUS 黑名单拦下（如 rm -rf /），同样算拦截成功
    t('拦截: ' + cmd.replace(/\n/g, '\\n').slice(0, 28), /元字符|不在白名单|危险模式/.test(err), err);
  }

  console.log('\n【2】白名单正常命令');
  const r = await T.TOOLS.shell_exec.run({ command: 'echo hello' });
  t('正常执行', r.code === 0, r);
  t('输出正确', String(r.stdout || '').trim() === 'hello', r.stdout);
  t('未超时', r.timeout === false, r);

  let notAllow = '';
  try { await T.TOOLS.shell_exec.run({ command: 'ls' }); } catch (e) { notAllow = e.message; }
  t('不在白名单被拒', /不在白名单/.test(notAllow), notAllow);

  console.log('\n【3】白名单参数含空格');
  const r2 = await T.TOOLS.shell_exec.run({ command: 'echo hello world' });
  t('多参数正常', String(r2.stdout || '').trim() === 'hello world', r2.stdout);

  console.log('\n【4】超时被杀');
  await T.savePerms({ enabled: true, shell: { enabled: true, allowlist: [] } });
  const t0 = Date.now();
  const slow = process.platform === 'win32'
    ? 'ping -n 30 127.0.0.1'
    : 'sleep 30';
  const r3 = await T.TOOLS.shell_exec.run({ command: slow, timeoutMs: 800 });
  const dt = Date.now() - t0;
  t('标记超时', r3.timeout === true, r3);
  t('及时结束（<5s）', dt < 5000, dt);

  console.log('\n【5】危险命令仍然被拦');
  let dang = '';
  try { await T.TOOLS.shell_exec.run({ command: 'rm -rf /' }); } catch (e) { dang = e.message; }
  t('rm -rf / 被拦', /拦截|危险/.test(dang), dang);

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
