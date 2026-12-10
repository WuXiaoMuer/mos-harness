'use strict';
// Agents 预设测试：CRUD / 内置覆盖 / 校验 / 切换 / 导入导出 / 应用
process.env.MOSS_CHAT_DATA = require('path').join(require('os').tmpdir(), 'moss-agents-test-' + Date.now());
require('fs').mkdirSync(process.env.MOSS_CHAT_DATA, { recursive: true });
const A = require('../../lib/agents');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 200); } catch { return String(x); } })()); };
async function expectErr(fn, status) { try { await fn(); return null; } catch (e) { return e.status === status ? e : e; } }

(async () => {
  console.log('【1】内置预设');
  await A.load();
  const list = A.list();
  t('5 个内置', list.filter((a) => a.builtin).length === 5, list.length);
  t('默认激活 agent_default', A.active().id === 'agent_default');
  t('代码工程师含 shell_exec', A.get('agent_coder').tools.includes('shell_exec'));
  t('通用助手 tools=null', A.get('agent_default').tools === null);

  console.log('【2】创建 + 校验');
  let e = await expectErr(() => A.create({ name: '' }), 400);
  t('空名称拒绝', e && e.status === 400);
  e = await expectErr(() => A.create({ name: 'x', systemPrompt: 'a'.repeat(9000) }), 400);
  t('systemPrompt 过长拒绝', e && e.status === 400);
  e = await expectErr(() => A.create({ name: 'x', tools: 'shell' }), 400);
  t('tools 非数组拒绝', e && e.status === 400);
  e = await expectErr(() => A.create({ name: 'x', maxSteps: 99 }), 400);
  t('maxSteps 越界拒绝', e && e.status === 400);
  e = await expectErr(() => A.create({ name: 'x', temperature: 3 }), 400);
  t('temperature 越界拒绝', e && e.status === 400);
  const custom = await A.create({ id: 'agent_test', name: '测试助手', role: '测试', systemPrompt: '你是测试助手', tools: ['fs_read'], maxSteps: 3, temperature: 0.2 });
  t('创建成功保留 id', custom.id === 'agent_test' && custom.builtin === false);
  const dup = await A.create({ id: 'agent_test', name: '重复 id' });
  t('重复 id 自动生成新 id', dup.id !== 'agent_test');
  await A.remove(dup.id);

  console.log('【3】更新 / 切换');
  const up = await A.update('agent_test', { systemPrompt: '新的提示', maxSteps: 5 });
  t('更新自定义', up.systemPrompt === '新的提示' && up.maxSteps === 5);
  e = await expectErr(() => A.update('agent_test', { maxSteps: 100 }), 400);
  t('更新校验生效', e && e.status === 400);
  const act = await A.setActive('agent_test');
  t('切换激活', act.id === 'agent_test' && A.active().id === 'agent_test');
  await A.setActive('nope');
  t('无效 id 回落默认', A.active().id === 'agent_default');

  console.log('【4】内置覆盖与恢复');
  await A.update('agent_coder', { systemPrompt: '覆盖后的提示' });
  t('内置可覆盖', A.get('agent_coder').systemPrompt === '覆盖后的提示' && A.get('agent_coder').builtin === true);
  await A.remove('agent_coder');
  t('删除内置 = 恢复默认', A.get('agent_coder').systemPrompt !== '覆盖后的提示');

  console.log('【5】导出 / 导入（FDE 包）');
  const fakeKB = { docs: [{ id: 'd1', name: '手册.md', type: 'md', meta: {}, chunks: [{ text: '第一段' }, { text: '第二段' }] }, { id: 'd2', name: '无关.txt', type: 'txt', meta: {}, chunks: [{ text: 'x' }] }] };
  await A.update('agent_test', { kbDocs: ['d1'] });
  const pack = await A.exportPack('agent_test', { description: '测试包', includeTools: true, tools: ['fs_read'], secret: 's3cret' }, { loadKB: async () => fakeKB });
  t('包格式', pack.format === 'moss-agent-pack' && pack.version === A.PACK_VERSION);
  t('声明最低版本', typeof pack.requires?.minVersion === 'string' && pack.requires.minVersion.length > 0, pack.requires);
  t('声明特性', Array.isArray(pack.requires?.features) && pack.requires.features.includes('kb-binding'), pack.requires?.features);
  t('包含 agent', pack.agent.name === '测试助手' && pack.agent.id === undefined);
  t('只含绑定的 1 份文档', pack.knowledge.length === 1 && pack.knowledge[0].name === '手册.md');
  t('文档正文拼接', pack.knowledge[0].text === '第一段\n第二段');
  t('含工具清单', Array.isArray(pack.tools));
  t('有签名', typeof pack.signature === 'string');
  t('签名校验通过', A.verifyPack(pack, 's3cret'));
  t('错密钥校验失败', !A.verifyPack(pack, 'wrong'));
  const tampered = JSON.parse(JSON.stringify(pack)); tampered.agent.systemPrompt = '篡改';
  t('篡改后校验失败', !A.verifyPack(tampered, 's3cret'));
  // 导入
  const deps = { addDocument: async ({ name, text }) => ({ id: 'new_' + name }) };
  e = await expectErr(() => A.importPack({ format: 'bad' }, deps), 400);
  t('非包格式拒绝', e && e.status === 400);
  e = await expectErr(() => A.importPack(pack, deps, { secret: 'wrong' }), 403);
  t('签名失败拒绝导入', e && e.status === 403);
  const imp = await A.importPack(pack, deps, { secret: 's3cret' });
  t('导入成功', imp.agent.name === '测试助手' && imp.agent.id !== 'agent_test');
  t('导入 1 份文档并绑定', imp.kbDocs === 1 && imp.agent.kbDocs[0] === 'new_手册.md');
  t('导入的为自定义', imp.agent.builtin === false);
  t('返回兼容性信息', imp.compat && imp.compat.ok === true, imp.compat);

  console.log('【5.5】版本兼容');
  t('版本比较 1.10 > 1.9', A.versionGte('1.10.0', '1.9.0'));
  t('版本比较 1.5 < 1.6', !A.versionGte('1.5.0', '1.6.0'));
  t('版本相等', A.versionGte('1.6.0', '1.6.0'));
  let cc = A.checkCompat({ version: 99 });
  t('包格式过新 → 拒绝', cc.ok === false && /只支持到 v/.test(cc.error), cc);
  cc = A.checkCompat({ version: A.PACK_VERSION, requires: { minVersion: '99.0.0' } });
  t('minVersion 过高 → 拒绝', cc.ok === false && /要求 MOS ≥/.test(cc.error), cc);
  cc = A.checkCompat({ version: A.PACK_VERSION, requires: { minVersion: '0.1.0', features: ['weird'] } });
  t('未知特性 → 警告但可导入', cc.ok === true && /未知特性/.test(cc.warn || ''), cc);
  cc = A.checkCompat({ version: 1 });
  t('旧包格式 → 允许（向后兼容）', cc.ok === true, cc);
  e = await expectErr(() => A.importPack({ format: 'moss-agent-pack', version: 99, agent: { name: 'x' } }, deps), 409);
  t('格式过新的包 importPack 拒绝 409', e && e.status === 409);

  console.log('【6】应用到请求');
  const allTools = [{ type: 'function', function: { name: 'fs_read' } }, { type: 'function', function: { name: 'shell_exec' } }, { type: 'function', function: { name: 'net_fetch' } }];
  let r = A.applyToRequest(A.get('agent_test'), { allTools });
  t('白名单过滤工具', r.tools.length === 1 && r.tools[0].function.name === 'fs_read', r.tools);
  t('带 systemPrompt', r.systemPrompt === '新的提示');
  t('带 maxSteps', r.maxSteps === 5);
  r = A.applyToRequest(A.get('agent_default'), { allTools });
  t('tools=null 用全部', r.tools.length === 3);
  r = A.applyToRequest(null);
  t('空预设返回空', Object.keys(r).length === 0);

  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  require('fs').rmSync(process.env.MOSS_CHAT_DATA, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
