'use strict';
// 安全回归测试：防止审计发现的漏洞被改回去
// 每条对应一个已修复的真实问题，改动相关代码时应保持通过
const fs = require('fs');
const path = require('path');
const os = require('os');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-sec-'));
process.env.MOSS_CHAT_DATA = TMP;

let pass = 0;
let fail = 0;
const t = (n, c, x) => {
  c ? pass++ : fail++;
  console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 240); } catch { return String(x); } })());
};

(async () => {
  console.log('【1】原型污染：deepMerge 必须过滤危险键');
  const { deepMerge } = require('../../lib/safe-merge');
  deepMerge({ a: 1 }, JSON.parse('{"__proto__":{"pp1":1},"constructor":{"pp2":1},"prototype":{"pp3":1},"ok":2}'));
  t('不污染 Object.prototype（__proto__）', ({}).pp1 === undefined);
  t('不污染 constructor', ({}).pp2 === undefined);
  t('不污染 prototype', ({}).pp3 === undefined);
  t('正常键仍然合并', deepMerge({ x: 1 }, { y: 2 }).y === 2);
  t('深合并嵌套', JSON.stringify(deepMerge({ a: { b: 1 } }, { a: { c: 2 } })) === '{"a":{"b":1,"c":2}}');

  console.log('\n【2】guard.savePolicy 不被污染');
  const G = require('../../lib/guard');
  await G.savePolicy(JSON.parse('{"__proto__":{"gpp":"X"}}'));
  t('savePolicy 无污染', ({}).gpp === undefined);
  await G.resetPolicy();

  console.log('\n【3】tools.savePerms 不被污染');
  const T = require('../../lib/tools');
  await T.savePerms(JSON.parse('{"__proto__":{"tpp":"X"}}'));
  t('savePerms 无污染', ({}).tpp === undefined);

  console.log('\n【4】settings.update 不被污染');
  const S = require('../../lib/settings');
  await S.update(JSON.parse('{"__proto__":{"spp":"X"}}'));
  t('settings 无污染', ({}).spp === undefined);
  await S.reset();

  console.log('\n【5】沙箱：宿主 process 不可达');
  const SB = require('../../lib/sandbox');
  const ctx = SB.createSecureContext({ logPrefix: '[sec]' });
  const probes = [
    ['URL.constructor', `try{return URL.constructor('return typeof process')()}catch(e){return 'blocked'}`],
    ['getPrototypeOf(URL)', `try{return Object.getPrototypeOf(URL).constructor('return typeof process')()}catch(e){return 'blocked'}`],
    ['getPrototypeOf(setTimeout)', `try{return Object.getPrototypeOf(setTimeout).constructor('return typeof process')()}catch(e){return 'blocked'}`],
    ['getPrototypeOf(console.log)', `try{return Object.getPrototypeOf(console.log).constructor('return typeof process')()}catch(e){return 'blocked'}`],
    ['Reflect.getPrototypeOf', `try{return Reflect.getPrototypeOf({}).constructor.constructor('return typeof process')()}catch(e){return 'blocked'}`],
    ['JSON constructor', `try{return JSON.constructor.constructor('return typeof process')()}catch(e){return 'blocked'}`],
    ['Array constructor', `try{return [].constructor.constructor('return typeof process')()}catch(e){return 'blocked'}`],
    ['Function constructor', `try{return (function(){}).constructor('return typeof process')()}catch(e){return 'blocked'}`],
    ['Buffer constructor', `try{return Buffer.constructor('return typeof process')()}catch(e){return 'blocked'}`],
    ['globalThis.constructor', `try{return globalThis.constructor.constructor('return typeof process')()}catch(e){return 'blocked'}`],
    ['Symbol', `try{return Symbol.constructor.constructor('return typeof process')()}catch(e){return 'blocked'}`],
    ['Promise', `try{return Promise.constructor.constructor('return typeof process')()}catch(e){return 'blocked'}`],
  ];
  let leaked = [];
  for (const [name, code] of probes) {
    let r;
    try { r = await SB.runInContext(ctx, code, { timeout: 2000 }); } catch { r = 'blocked'; }
    if (r !== 'undefined' && r !== 'blocked') leaked.push(name + '=' + r);
  }
  t('12 条原型链逃逸全部封堵', leaked.length === 0, leaked);

  console.log('\n【6】沙箱：能力桥可用且不泄漏');
  const ctx2 = SB.createSecureContext({
    extra: { myfn: (a, b) => a + b, obj: { v: 7, m: () => 'called' } },
  });
  t('函数能力可调', (await SB.runInContext(ctx2, 'return myfn(2,3)', { timeout: 2000 })) === 5);
  t('对象方法可调', (await SB.runInContext(ctx2, 'return obj.m()', { timeout: 2000 })) === 'called');
  t('对象属性可读', (await SB.runInContext(ctx2, 'return obj.v', { timeout: 2000 })) === 7);
  t('桥全局已销毁', (await SB.runInContext(ctx2, 'return typeof __moss_bridge__', { timeout: 2000 })) === 'undefined');

  console.log('\n【7】afdian webhook 必须校验 token');
  const afd = require('../../lib/afdian');
  afd.setDataDir && afd.setDataDir(TMP);
  // 未配置 token 时不拦（保持兼容）
  const r1 = await afd.handleWebhook({ ec: 200, data: { type: 'other' } }, {});
  t('未配置 token 时放行非订单', r1.ec === 200);

  console.log('\n【8】registry.loadExternal 可正常调用');
  const { ToolRegistry } = require('../../lib/registry');
  const reg = new ToolRegistry();
  const n = reg.loadExternal([{
    name: 'ext_echo', description: 'echo', args: { s: 'string' },
    handler: async ({ s }) => 'got:' + s,
  }]);
  t('注册成功', n === 1, n);
  const out = await reg.get('ext_echo').run({ s: 'hi' });
  t('外部工具能调用', out === 'got:hi', out);

  console.log('\n【9】registry.schemas 容忍对象的 args 描述');
  const reg2 = new ToolRegistry();
  reg2.register({
    name: 'objargs', group: 't', desc: 'd', danger: 'safe', perm: () => true,
    args: { city: { type: 'string', description: '城市名' }, n: 'number? 数量' },
    async run() { return 1; },
  }, { source: 'builtin' });
  let schemaErr = null;
  let schemas = null;
  try { schemas = reg2.schemas({}); } catch (e) { schemaErr = e.message; }
  t('不抛 TypeError', schemaErr === null, schemaErr);
  t('产出 schema', Array.isArray(schemas) && schemas.length === 1, schemas && schemas.length);
  const props = schemas?.[0]?.function?.parameters?.properties || {};
  t('对象式描述转成 string', props.city?.type === 'string', props.city);
  t('字符串式描述正常', props.n?.type === 'number', props.n);

  console.log('\n【10】executor 重试不再 TDZ 崩溃');
  const src = fs.readFileSync(path.join(__dirname, '../../lib/executor.js'), 'utf8');
  // 检查 pol 声明在 _runNodeWithRetry 开头，而不是藏在辩论分支里
  const fnStart = src.indexOf('async _runNodeWithRetry');
  const fnBody = src.slice(fnStart, fnStart + 900);
  const polDecl = fnBody.indexOf('const pol =');
  const firstUse = fnBody.indexOf('pol?.budget');
  t('pol 声明在使用之前', polDecl >= 0 && polDecl < firstUse, { polDecl, firstUse });

  console.log('\n【11】net_fetch 走 SSRF 校验');
  const toolsSrc = fs.readFileSync(path.join(__dirname, '../../lib/tools.js'), 'utf8');
  const nfStart = toolsSrc.indexOf('net_fetch:');
  const nfBody = toolsSrc.slice(nfStart, nfStart + 1200);
  t('调用了 guard.checkUrl', /guard\.checkUrl/.test(nfBody));
  t('阻止内网', /blockPrivate/.test(nfBody));
  t('重定向逐跳校验', /redirect:\s*'manual'/.test(nfBody));

  console.log('\n【12】SSE 兼容 CRLF 且冲刷尾部');
  const mcSrc = fs.readFileSync(path.join(__dirname, '../../lib/modelcall.js'), 'utf8');
  t('分隔符兼容 \\r\\n', /\\r\?\\n\\r\?\\n/.test(mcSrc));
  t('有尾部冲刷', /if \(buf\.trim\(\)\) handleEvent/.test(mcSrc));

  console.log('\n【13】登录限流归一化用户名');
  const authSrc = fs.readFileSync(path.join(__dirname, '../../lib/auth.js'), 'utf8');
  const loginBody = authSrc.slice(authSrc.indexOf('async function login'), authSrc.indexOf('async function login') + 900);
  t('用 toLowerCase 做 key', /toLowerCase\(\)/.test(loginBody));
  t('attempts 用归一化 key', /attempts\.get\(key\)/.test(loginBody));

  console.log('\n【14】guard 路径比较带分隔符');
  const gSrc = fs.readFileSync(path.join(__dirname, '../../lib/guard.js'), 'utf8');
  t('用 workspace + path.sep', /startsWith\(workspace \+ path\.sep\)/.test(gSrc));
  t('没有裸 startsWith(workspace)', !/abs\.startsWith\(workspace\)\s*[|)]/.test(gSrc));

  console.log('\n【15】fs_read 短读不塞 \\0');
  const TT = require('../../lib/tools');
  const WSD = TT.workdir();
  fs.mkdirSync(WSD, { recursive: true });
  fs.writeFileSync(path.join(WSD, 'short.txt'), 'abc', 'utf8');
  const rd = await TT.TOOLS.fs_read.run({ path: 'short.txt' });
  t('内容无 \\0 填充', !rd.content.includes('\u0000'), JSON.stringify(rd.content));
  t('内容正确', rd.content === 'abc', rd.content);

  console.log('\n【16】notes 按会话隔离');
  const BT = require('../../lib/builtin-tools');
  const regN = BT.buildRegistry();
  await regN.get('note_write').run({ key: 'secret', content: 'A的数据' }, { sessionId: 'sessA' });
  const fromA = await regN.get('note_read').run({ key: 'secret' }, { sessionId: 'sessA' });
  const fromB = await regN.get('note_read').run({ key: 'secret' }, { sessionId: 'sessB' });
  t('同会话可读', fromA.content === 'A的数据', fromA);
  t('跨会话读不到', fromB.content === null, fromB);

  console.log('\n【17】预算 Map 有上限');
  t('有 LRU 常量', /MAX_BUDGET_SESSIONS/.test(gSrc));
  t('超限时淘汰', /sessions\.delete\(oldest\)/.test(gSrc));

  console.log('\n【18】审计日志会轮转');
  const toolSrc2 = fs.readFileSync(path.join(__dirname, '../../lib/tools.js'), 'utf8');
  t('有 rotateAudit', /async function rotateAudit/.test(toolSrc2));
  t('有大小阈值', /AUDIT_MAX_BYTES/.test(toolSrc2));
  t('写入前调用轮转', /await rotateAudit\(\)/.test(toolSrc2));

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
