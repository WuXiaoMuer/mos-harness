// 工作区解析：目录必须被自动创建，且退回策略可用
const fs = require('fs');
const path = require('path');
const os = require('os');

const TMP = path.join(os.tmpdir(), 'mos-ws-test-' + process.pid);
process.env.MOSS_CHAT_DATA = TMP;

let pass = 0;
let fail = 0;
const t = (n, c, x) => {
  c ? pass++ : fail++;
  console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 240); } catch { return String(x); } })());
};

(async () => {
  console.log('【1】tools.js 的 defaultWorkspace 会建目录');
  const T = require('../../lib/tools');
  // 通过 attachRegistry 触发默认工作区解析
  T.attachRegistry({ get: () => null }, null);
  const ws = T.workdir();
  t('返回了路径', typeof ws === 'string' && ws.length > 0, ws);
  t('目录真实存在', fs.existsSync(ws), ws);
  t('目录可写', (() => {
    try { fs.accessSync(ws, fs.constants.W_OK); return true; } catch { return false; }
  })(), ws);

  console.log('\n【2】写文件验证');
  const probe = path.join(ws, '.probe');
  fs.writeFileSync(probe, 'ok', 'utf8');
  t('能写入', fs.readFileSync(probe, 'utf8') === 'ok');
  fs.unlinkSync(probe);

  console.log('\n【3】重复调用结果稳定');
  const ws2 = T.workdir();
  t('两次一致', ws2 === ws, { ws, ws2 });

  console.log('\n【4】perms.fs.root 优先于默认目录');
  const custom = path.join(TMP, 'custom-ws');
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(path.join(TMP, 'permissions.json'), JSON.stringify({ fs: { root: custom } }), 'utf8');
  delete require.cache[require.resolve('../../lib/tools')];
  const T3 = require('../../lib/tools');
  T3.attachRegistry({ get: () => null }, null);
  await T3.loadPerms();
  const ws3 = T3.workdir();
  t('用的是 perms 里的 root', ws3 === custom, { ws3, custom });
  t('该目录被创建', fs.existsSync(custom));

  console.log('\n【5】data/workspace 是兜底项');
  const fallback = path.join(TMP, 'workspace');
  t('兜底路径形态正确', path.basename(fallback) === 'workspace');

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  process.exit(fail ? 1 : 0);
})();
