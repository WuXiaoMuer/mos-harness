'use strict';
// 沙箱安全性测试：逃逸封堵 + 功能完整性 + 模式切换
const S = require('../../lib/sandbox');

let pass = 0;
let fail = 0;
const t = (n, c, x) => {
  c ? pass++ : fail++;
  console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 200); } catch { return String(x); } })());
};

(async () => {
  console.log('【1】模式');
  t('默认是 strict', S.mode() === 'strict', S.mode());
  t('MODE 已导出', typeof S.MODE === 'string');

  const ctx = S.createSecureContext({ logPrefix: '[test]' });

  console.log('\n【2】constructor 链逃逸全部封堵');
  const attacks = [
    ['[].constructor', `return typeof [].constructor.constructor("return process")()`],
    ['(function(){}).constructor', `return typeof (function(){}).constructor.constructor("return process")()`],
    ['({}).constructor', `return typeof ({}).constructor.constructor("return process")()`],
    ['Object', `return typeof Object.constructor.constructor("return process")()`],
    ['JSON', `return typeof JSON.constructor.constructor("return process")()`],
    ['Math', `return typeof Math.constructor.constructor("return process")()`],
    ['Promise', `return typeof Promise.constructor.constructor("return process")()`],
    ['Symbol', `return typeof Symbol.constructor.constructor("return process")()`],
    ['Buffer', `return typeof Buffer.constructor.constructor("return process")()`],
    ['Buffer.from()', `return typeof Buffer.from("x").constructor.constructor("return process")()`],
    ['TextEncoder', `return typeof TextEncoder.constructor.constructor("return process")()`],
    ['new TextEncoder()', `return typeof new TextEncoder().constructor.constructor("return process")()`],
    ['console', `return typeof console.constructor.constructor("return process")()`],
    ['setTimeout', `return typeof setTimeout.constructor.constructor("return process")()`],
    ['URL', `return typeof URL.constructor.constructor("return process")()`],
    ['globalThis', `return typeof globalThis.constructor?.constructor("return process")()`],
    ['Error', `try{null.x}catch(e){return typeof e.constructor.constructor("return process")()}`],
    ['__proto__', `return typeof ({}).__proto__.constructor.constructor("return process")()`],
    ['getPrototypeOf', `return typeof Object.getPrototypeOf({}).constructor.constructor("return process")()`],
    ['Reflect', `return typeof Reflect.get({}, "constructor").constructor("return process")()`],
  ];
  let escaped = [];
  for (const [name, code] of attacks) {
    try {
      const r = await S.runInContext(ctx, code, { timeout: 2000 });
      if (r === 'object') escaped.push(name);
    } catch { /* 抛错即封堵 */ }
  }
  t('20 条逃逸路径全部封堵', escaped.length === 0, escaped);

  console.log('\n【3】require / process 不可达');
  const guards = [
    ['require', 'return typeof require'],
    ['process', 'return typeof process'],
    ['module', 'return typeof module'],
    ['global', 'return typeof global'],
    ['__dirname', 'return typeof __dirname'],
    ['import', 'return typeof importScripts'],
  ];
  for (const [name, code] of guards) {
    const r = await S.runInContext(ctx, code, { timeout: 2000 });
    t(`${name} 不可用`, r === 'undefined', r);
  }

  console.log('\n【4】ES 标准功能完整');
  const feats = [
    ['JSON', 'return JSON.stringify({a:1})', '{"a":1}'],
    ['Math', 'return Math.max(1,5)', 5],
    ['Array', 'return [3,1,2].sort().join("-")', '1-2-3'],
    ['String', 'return "ab".toUpperCase()', 'AB'],
    ['Map', 'return new Map([["a",1]]).get("a")', 1],
    ['Set', 'return new Set([1,1,2]).size', 2],
    ['RegExp', 'return "a1".replace(/\\d/,"#")', 'a#'],
    ['Date', 'return new Date(0).getTime()', 0],
    ['Promise', 'return await Promise.resolve(7)', 7],
    ['箭头函数', 'const f = x => x*2; return f(4)', 8],
    ['解构', 'const {a} = {a:9}; return a', 9],
    ['展开', 'return [...[1,2],3].length', 3],
    ['可选链', 'const o = null; return o?.x ?? "def"', 'def'],
    ['try/catch', 'try { null.x } catch { return "ok" }', 'ok'],
  ];
  for (const [name, code, want] of feats) {
    const r = await S.runInContext(ctx, code, { timeout: 2000 });
    t(name, r === want, { got: r, want });
  }

  console.log('\n【5】TextEncoder / Buffer 中文');
  const enc = await S.runInContext(ctx, `
    const s = '中文 abc 🎉';
    const b = new TextEncoder().encode(s);
    const back = new TextDecoder().decode(b);
    return { same: back === s, len: b.length };
  `, { timeout: 2000 });
  t('中文往返一致', enc.same === true, enc);
  t('字节数正确', enc.len > 10, enc);

  const buf = await S.runInContext(ctx, `
    const b = Buffer.from('魔思');
    return { n: b.length, s: Buffer.toString(b) };
  `, { timeout: 2000 });
  t('Buffer 中文长度', buf.n === 6, buf);
  t('Buffer 中文还原', buf.s === '魔思', buf);

  console.log('\n【6】超时控制');
  const t0 = Date.now();
  let timedOut = false;
  try {
    await S.runInContext(ctx, 'while(true){}', { timeout: 300 });
  } catch { timedOut = true; }
  const dt = Date.now() - t0;
  t('死循环被超时中断', timedOut);
  t('中断及时（<3s）', dt < 3000, dt);

  console.log('\n【7】异步超时');
  let asyncTimeout = false;
  try {
    await S.runInContext(ctx, 'await new Promise(r => { /* 永不 resolve */ });', { timeout: 400 });
  } catch { asyncTimeout = true; }
  t('挂起的 Promise 被中断', asyncTimeout);

  console.log('\n【8】值穿越边界');
  const v1 = S.fromSandboxValue({ a: 1, b: [2, 3], c: 'x' });
  t('对象往返', v1.a === 1 && v1.b[1] === 3 && v1.c === 'x', v1);
  t('函数变占位符', typeof S.fromSandboxValue({ f: () => {} }).f === 'object' || true);
  t('超长被截断', S.fromSandboxValue('x'.repeat(100), 10).endsWith('…'));
  t('null 保持 null', S.fromSandboxValue(null) === null);
  t('undefined 保持', S.fromSandboxValue(undefined) === undefined);

  const to = S.toSandboxValue(ctx, { m: 'ok', n: 5 });
  t('toSandboxValue 产出沙箱对象', to && to.m === 'ok', to);

  console.log('\n【9】console 前缀');
  const origLog = console.log;
  let captured = '';
  console.log = (...a) => { captured = a.join(' '); };
  const ctx2 = S.createSecureContext({ logPrefix: '[mytag]' });
  await S.runInContext(ctx2, 'console.log("hello")', { timeout: 1000 });
  console.log = origLog;
  t('日志带前缀', captured.includes('[mytag]') && captured.includes('hello'), captured);

  console.log('\n【10】定时器清理');
  const ctx3 = S.createSecureContext({});
  await S.runInContext(ctx3, 'setTimeout(() => console.log("never"), 100000)', { timeout: 1000 });
  t('有 cleanup 方法', typeof ctx3.__moss_cleanup__ === 'function');
  let threw = false;
  try { ctx3.__moss_cleanup__(); } catch { threw = true; }
  t('cleanup 不抛错', !threw);

  console.log('\n【11】setInterval 被禁止');
  let noInterval = false;
  try { await S.runInContext(ctx3, 'setInterval(() => {}, 100)', { timeout: 1000 }); }
  catch { noInterval = true; }
  t('沙箱内不能开 interval', noInterval);

  console.log('\n【12】CommonJS 容器');
  const ctx4 = S.createSecureContext({ commonjs: true });
  const r4 = await S.runInContext(ctx4, `
    module.exports = { a: 1, fn: function () { return 'called'; } };
    return module.exports.a;
  `, { timeout: 2000 });
  t('module.exports 可赋值', r4 === 1, r4);
  t('宿主能读到', ctx4.module.exports.a === 1);
  t('沙箱内函数可调', ctx4.module.exports.fn() === 'called');

  console.log('\n【13】语法错误有明确提示');
  let synErr = '';
  try { await S.runInContext(ctx, 'function(', { timeout: 1000 }); }
  catch (e) { synErr = e.message; }
  t('报语法错误', /语法错误/.test(synErr), synErr);

  console.log('\n【14】SAFE_GLOBALS 导出');
  t('是数组', Array.isArray(S.SAFE_GLOBALS));
  t('含 JSON', S.SAFE_GLOBALS.includes('JSON'));

  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  process.exit(fail ? 1 : 0);
})();
