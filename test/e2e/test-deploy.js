'use strict';
// moss-deploy.js 端到端：临时数据目录 + 真实示例包，验证导入/兼容/备份
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const DATA = path.join(os.tmpdir(), 'moss-deploy-test-' + Date.now());
fs.mkdirSync(DATA, { recursive: true });

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 200); } catch { return String(x); } })()); };
const run = (args, env = {}) => spawnSync(process.execPath, [path.join(ROOT, 'moss-deploy.js'), ...args], {
  cwd: ROOT, encoding: 'utf8', timeout: 30000,
  env: { ...process.env, MOSS_CHAT_DATA: DATA, ...env },
});

console.log('【1】正常部署示例包');
{
  const r = run(['examples/code-reviewer.moss', '--yes', '--no-start']);
  const out = (r.stdout || '') + (r.stderr || '');
  t('退出码 0', r.status === 0, r.status);
  t('输出含校验通过', /版本兼容/.test(out));
  t('输出含导入成功', /已导入/.test(out));
  t('输出含知识库', /知识库文档 1 份/.test(out));
  t('输出含设为当前', /已设为当前 Agent/.test(out));
  const agents = JSON.parse(fs.readFileSync(path.join(DATA, 'agents.json'), 'utf8'));
  const a = agents.custom.find((x) => x.name === '代码审查员');
  t('预设已写入', !!a, agents.custom.map((x) => x.name));
  t('工具白名单正确', a && a.tools.join(',') === 'fs_read,fs_list,fs_search', a?.tools);
  t('已激活', agents.active === a.id);
  const kb = JSON.parse(fs.readFileSync(path.join(DATA, 'kb', 'index.json'), 'utf8'));
  t('知识库文档已入库', kb.docs.some((d) => d.name === '审查清单.md'));
  t('预设绑定了文档', a.kbDocs?.length === 1);
}

console.log('【2】重复部署：复用文档不重复入库');
{
  const before = JSON.parse(fs.readFileSync(path.join(DATA, 'kb', 'index.json'), 'utf8')).docs.length;
  const r = run(['examples/code-reviewer.moss', '--yes', '--no-start']);
  const out = (r.stdout || '') + (r.stderr || '');
  t('退出码 0', r.status === 0);
  t('提示复用文档', /复用已有文档 1 份/.test(out), out.slice(-300));
  const after = JSON.parse(fs.readFileSync(path.join(DATA, 'kb', 'index.json'), 'utf8')).docs.length;
  t('知识库没有重复增长', after === before, { before, after });
}

console.log('【3】备份机制');
{
  const bdir = path.join(DATA, '.deploy-backup');
  t('备份目录存在', fs.existsSync(bdir));
  t('有备份文件', fs.existsSync(bdir) && fs.readdirSync(bdir).length >= 1);
}

console.log('【4】部署另外两个示例');
{
  for (const f of ['doc-writer.moss', 'data-analyst.moss']) {
    const r = run(['examples/' + f, '--yes', '--no-start']);
    t(`${f} 部署成功`, r.status === 0, (r.stdout || '').slice(-200));
  }
  const agents = JSON.parse(fs.readFileSync(path.join(DATA, 'agents.json'), 'utf8'));
  t('三个示例都已导入', ['代码审查员', '技术文档写手', '数据分析师'].every((n) => agents.custom.some((a) => a.name === n)), agents.custom.map((a) => a.name));
}

console.log('【5】错误路径');
{
  let r = run([], {});
  t('无参数 → 退出码 1', r.status === 1);
  t('提示用法', /用法/.test((r.stdout || '') + (r.stderr || '')));

  r = run(['examples/does-not-exist.moss']);
  t('文件不存在 → 退出码 1', r.status === 1);
  t('提示找不到文件', /找不到文件/.test((r.stdout || '') + (r.stderr || '')));

  // 伪造：格式不对
  const bad = path.join(DATA, 'bad.moss');
  fs.writeFileSync(bad, JSON.stringify({ format: 'nope' }));
  r = run([bad, '--yes']);
  t('格式不对 → 退出码 1', r.status === 1);
  t('提示不是解决方案包', /不是 MOS 解决方案包/.test((r.stdout || '') + (r.stderr || '')));

  // 伪造：版本过高
  const future = path.join(DATA, 'future.moss');
  fs.writeFileSync(future, JSON.stringify({ format: 'moss-agent-pack', version: 99, agent: { name: 'x' } }));
  r = run([future, '--yes']);
  t('版本过高 → 退出码 1', r.status === 1);
  t('提示格式不支持', /只支持到 v2/.test((r.stdout || '') + (r.stderr || '')));

  // 伪造：minVersion 过高
  const hi = path.join(DATA, 'hi.moss');
  fs.writeFileSync(hi, JSON.stringify({ format: 'moss-agent-pack', version: 2, requires: { minVersion: '99.0.0' }, agent: { name: 'x' } }));
  r = run([hi, '--yes']);
  t('minVersion 过高 → 退出码 1', r.status === 1);
  t('提示需要升级', /要求 MOS ≥ v99/.test((r.stdout || '') + (r.stderr || '')));
}

console.log('【6】跨大版本只警告不拒绝');
{
  const warn = path.join(DATA, 'warn.moss');
  fs.writeFileSync(warn, JSON.stringify({ format: 'moss-agent-pack', version: 2, requires: { minVersion: '0.9.0', features: ['tools:whitelist', 'unknown-feature'] }, agent: { name: '旧包测试', tools: [], maxSteps: 3 } }));
  const r = run([warn, '--yes', '--no-start']);
  const out = (r.stdout || '') + (r.stderr || '');
  t('可以导入', r.status === 0, out.slice(-200));
  t('提示跨大版本', /跨大版本/.test(out), out.slice(0, 400));
  t('提示未知特性被忽略', /未知特性/.test(out));
}

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
fs.rmSync(DATA, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
