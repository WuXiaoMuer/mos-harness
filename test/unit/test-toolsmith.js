'use strict';
// 工具工坊测试：AI 自己写工具
const fs = require('fs');
const path = require('path');
const os = require('os');

const TMP = path.join(os.tmpdir(), 'mos-toolsmith-test-' + process.pid);
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.MOSS_CHAT_DATA = TMP;

const T = require('../../lib/toolsmith');
const { ToolRegistry } = require('../../lib/registry');
const { HookBus } = require('../../lib/hooks');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 240); } catch { return String(x); } })()); };

const reg = new ToolRegistry();
const hooks = new HookBus();
T.init({ registry: reg, hooks });

(async () => {
  console.log('【1】静态扫描拦截越权');
  t('拦截 require', T.scanSource("require('fs')").blocks.length > 0);
  t('拦截 process', T.scanSource('process.env.X').blocks.length > 0);
  t('拦截 eval', T.scanSource('eval("1")').blocks.length > 0);
  t('拦截 Function 构造', T.scanSource('new Function("x")').blocks.length > 0);
  t('拦截 child_process', T.scanSource("x.child_process").blocks.length > 0);
  t('正常代码不误报', T.scanSource('return args.a + args.b').blocks.length === 0);
  t('while(true) 给警告', T.scanSource('while(true){}').warns.length > 0);

  console.log('\n【2】语法检查');
  t('合法通过', T.checkSyntax('return 1').ok === true);
  t('非法被拒', T.checkSyntax('return ((((').ok === false);

  console.log('\n【3】forge 校验');
  let r = await T.forge({ name: 'BAD', desc: '名字大写', code: 'return 1' });
  t('大写名被拒', r.ok === false && r.stage === 'validate', r);

  r = await T.forge({ name: 'fs_read', desc: '冒名顶替内置', code: 'return 1' });
  t('与内置冲突被拒', r.ok === false && r.errors.some((e) => e.includes('冲突')), r);

  r = await T.forge({ name: 'ok_name', desc: '太短', code: 'return 1' });
  t('desc 太短被拒', r.ok === false, r);

  r = await T.forge({ name: 'ok_name', desc: '一个正常的说明', code: '' });
  t('空代码被拒', r.ok === false, r);

  r = await T.forge({ name: 'ok_name', desc: '一个正常的说明', code: "require('fs')" });
  t('越权代码被拒', r.ok === false && r.stage === 'scan', r);

  r = await T.forge({ name: 'ok_name', desc: '一个正常的说明', code: 'return (((' });
  t('语法错误被拒', r.ok === false && r.stage === 'syntax', r);

  r = await T.forge({ name: 'ok_name', desc: '一个正常的说明', code: 'return 1', permissions: ['shell'] });
  t('shell 权限被拒', r.ok === false, r);

  console.log('\n【4】创建成功');
  r = await T.forge({
    name: 'add_two',
    desc: '把两个数字相加',
    code: 'return Number(args.a) + Number(args.b);',
    args: { a: 'number 第一个数', b: 'number 第二个数' },
    danger: 'safe',
  });
  t('创建成功', r.ok === true && r.stage === 'active', r);
  t('工具已注册', !!reg.get('add_two'));
  const sum = await reg.get('add_two').run({ a: 3, b: 4 });
  t('执行结果正确', sum === 7, sum);

  console.log('\n【5】带示例自动试跑');
  r = await T.forge({
    name: 'shout',
    desc: '把文本变大写',
    code: 'return String(args.text || "").toUpperCase();',
    args: { text: 'string 文本' },
    example: { text: 'hello' },
  });
  t('创建成功', r.ok === true, r);
  t('试跑通过', r.test && r.test.ok === true, r.test);
  t('试跑输出正确', r.test?.output === 'HELLO', r.test?.output);

  console.log('\n【6】试跑失败则拒绝注册');
  r = await T.forge({
    name: 'boom',
    desc: '故意抛错',
    code: 'throw new Error("炸了");',
    example: {},
  });
  t('试跑失败被拒', r.ok === false && r.stage === 'test', r);
  t('未注册', !reg.get('boom'));

  console.log('\n【7】异步工具');
  r = await T.forge({
    name: 'delayed',
    desc: '延迟返回',
    code: 'await new Promise(r => setTimeout(r, 50)); return "done";',
  });
  t('异步创建成功', r.ok === true, r);
  const dv = await reg.get('delayed').run({});
  t('异步执行正确', dv === 'done', dv);

  console.log('\n【8】返回结构化数据');
  r = await T.forge({
    name: 'make_rows',
    desc: '生成一个对象数组',
    code: 'return [{a:1,b:"x"},{a:2,b:"y"}];',
  });
  t('创建成功', r.ok === true);
  const rows = await reg.get('make_rows').run({});
  t('返回数组', Array.isArray(rows) && rows.length === 2, rows);

  console.log('\n【9】超时保护');
  r = await T.forge({
    name: 'slow',
    desc: '故意很慢',
    code: 'await new Promise(r => setTimeout(r, 3000)); return 1;',
    timeoutMs: 300,
  });
  t('创建成功', r.ok === true, r);
  let timedOut = false;
  try { await reg.get('slow').run({}); } catch (e) { timedOut = /超时/.test(e.message); }
  t('执行超时被拦', timedOut);

  console.log('\n【10】列表');
  const list = await T.list();
  t('列表非空', list.length >= 4, list.length);
  const names = list.map((x) => x.name);
  t('含 add_two', names.includes('add_two'), names);
  t('标记为 active', list.find((x) => x.name === 'add_two')?.active === true);

  console.log('\n【11】读取源码');
  const code = await T.readCode('add_two');
  t('读到源码', code.includes('Number(args.a)'), code.slice(0, 60));

  console.log('\n【12】单独试跑不注册');
  const tr = await T.test({ code: 'return args.x * 2', args: { x: 21 } });
  t('试跑成功', tr.ok === true, tr);
  t('输出正确', tr.output === '42', tr.output);
  const tr2 = await T.test({ code: 'return ((' });
  t('语法错误返回失败', tr2.ok === false);

  console.log('\n【13】删除');
  await T.remove('delayed');
  t('已注销', !reg.get('delayed'));
  const list2 = await T.list();
  t('列表不再包含', !list2.some((x) => x.name === 'delayed'));

  console.log('\n【14】持久化与重新加载');
  const rl = await T.loadAll();
  t('loadAll 返回结果', Array.isArray(rl) && rl.length > 0, rl.length);
  t('add_two 被重新注册', !!reg.get('add_two'));

  console.log('\n【15】提示词说明');
  const desc = T.describeForPrompt();
  t('含 tool_forge', desc.includes('tool_forge'));
  t('说明沙箱限制', desc.includes('沙箱') || desc.includes('不能 require'));

  console.log('\n【16】统计');
  const st = T.stats();
  t('有目录', typeof st.dir === 'string' && st.dir.length > 0);
  t('有计数', typeof st.count === 'number' && st.count > 0, st.count);

  console.log('\n【17】沙箱 sys 对象');
  const sysTool = await T.forge({
    name: 'sys_probe',
    desc: '读系统信息',
    code: `return { platform: sys.platform, cpus: sys.cpus(), up: sys.uptime() > 0 };`,
    args: {},
    danger: 'safe',
    example: {},
  });
  t('sys 工具造成功', sysTool.ok === true, sysTool.errors);
  const sysOut = JSON.parse(sysTool.test.output);
  t('platform 有值', typeof sysOut.platform === 'string' && sysOut.platform.length > 0, sysOut);
  t('cpus 是正数', sysOut.cpus > 0, sysOut);
  t('uptime 可用', sysOut.up === true, sysOut);

  console.log('\n【18】require 仍然被拦');
  const reqTool = await T.forge({
    name: 'req_probe',
    desc: '试 require',
    code: `const os = require('os'); return os.platform();`,
    args: {},
    danger: 'safe',
  });
  t('require 被拒', reqTool.ok === false, reqTool.stage);
  t('阶段是 scan', reqTool.stage === 'scan', reqTool.stage);

  console.log('\n【19】原型链逃逸在扫描层就被拦');
  const escCases = [
    ['取 constructor', `const F = Object.getPrototypeOf(URL).constructor; return F('return 1')();`],
    ['点访问', `return {}.constructor;`],
    ['中括号访问', `return {}['constructor'];`],
    ['__proto__', `return ({}).__proto__;`],
    ['setPrototypeOf', `Object.setPrototypeOf({}, null); return 1;`],
    ['Reflect', `return Reflect.get({}, 'x');`],
    ['字符串拼接', `const k = 'pro'+'cess'; return typeof this[k];`],
    ['mainModule', `return process.mainModule;`],
    ['动态 import', `return import('fs');`],
    ['eval', `return eval('1+1');`],
  ];
  for (const [name, code] of escCases) {
    const sc = T.scanSource(code);
    t(`拦下: ${name}`, sc.blocks.length > 0, sc.blocks);
  }

  console.log('\n【20】正常代码不被误拦');
  const safeCases = [
    ['普通逻辑', `const t = String(args.x || ''); return t.length;`],
    ['class 语法', `class A { constructor(v) { this.v = v; } } return new A(2).v;`],
    ['数组方法', `return args.list.map((x) => x * 2);`],
    ['JSON', `return Object.keys(JSON.parse(args.j));`],
    ['正则', `return String(args.s).replace(/\\d+/g, '#');`],
    ['异步', `await new Promise((r) => setTimeout(r, 5)); return 'ok';`],
    ['可选链', `return args.obj?.deep?.val ?? 0;`],
  ];
  for (const [name, code] of safeCases) {
    const sc = T.scanSource(code);
    t(`放行: ${name}`, sc.blocks.length === 0, sc.blocks);
  }

  await T.remove('sys_probe');
  await T.remove('req_probe');

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  process.exit(fail ? 1 : 0);
})();
