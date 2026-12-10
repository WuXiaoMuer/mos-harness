'use strict';
// 登录框样式回归测试
// 背景：.adm-mask 挂在 document.body 上，不在 .adm-root 内部。
// 曾经因为 .adm-mask 上没有定义 --a-* 变量，导致登录框 input 的
// color/background 全部失效 —— 输入框透明、文字变黑，用户看到"一直空白"。
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 200); } catch { return String(x); } })()); };

const cssPath = path.join(__dirname, '../../public/admin.css');
const css = fs.readFileSync(cssPath, 'utf8');

// ── 1. .adm-mask 必须自带完整的变量定义 ──
console.log('【1】.adm-mask 变量作用域');
const maskBlock = css.match(/\.adm-mask\s*\{([\s\S]*?)\n\}/);
t('.adm-mask 规则存在', !!maskBlock);
const maskVars = maskBlock ? [...maskBlock[1].matchAll(/(--a-[\w-]+)\s*:/g)].map((m) => m[1]) : [];

const NEED = ['--a-bg', '--a-text', '--a-line', '--a-ui', '--a-muted', '--a-amber'];
for (const v of NEED) {
  t(`.adm-mask 定义了 ${v}`, maskVars.includes(v), maskVars.join(','));
}

// ── 2. 登录层用到的变量必须都在 .adm-mask 上定义 ──
console.log('\n【2】登录层变量覆盖');
const loginIdx = css.indexOf('/* 登录层 */');
const loginCss = loginIdx >= 0 ? css.slice(loginIdx) : '';
t('找到登录层区块', loginCss.length > 0);
const loginUsed = [...new Set([...loginCss.matchAll(/var\((--a-[\w-]+)/g)].map((m) => m[1]))];
t('登录层确实用到变量', loginUsed.length >= 5, loginUsed.length);
const missing = loginUsed.filter((v) => !maskVars.includes(v));
t('无缺失变量', missing.length === 0, missing);

// ── 3. input 规则必须有兜底值 ──
console.log('\n【3】input 规则兜底');
const inputRule = css.match(/\.adm-root input,[\s\S]*?\.adm-mask textarea\s*\{([\s\S]*?)\}/);
t('input 规则存在', !!inputRule);
const body = inputRule ? inputRule[1] : '';
t('background 有兜底', /background:\s*var\(--a-bg,\s*#[0-9a-f]{3,8}\)/i.test(body), body.match(/background:[^;]*/)?.[0]);
t('color 有兜底', /color:\s*var\(--a-text,\s*#[0-9a-f]{3,8}\)/i.test(body), body.match(/[^-]color:[^;]*/)?.[0]);
t('border 有兜底', /border:\s*1px solid var\(--a-line,\s*#[0-9a-f]{3,8}\)/i.test(body));
t('有 caret-color', /caret-color:/.test(body));
t('有 -webkit-text-fill-color', /-webkit-text-fill-color/.test(body));

// ── 4. placeholder 与密码框 ──
console.log('\n【4】placeholder / 密码框');
t('有 placeholder 规则', /\.adm-mask input::placeholder/.test(css));
t('placeholder 不透明', /::placeholder[\s\S]{0,200}opacity:\s*1/.test(css));
t('有 password 专用规则', /input\[type='password'\][\s\S]{0,200}-webkit-text-fill-color/.test(css));

// ── 5. 关键：不能出现"变量无兜底且作用域取不到"的组合 ──
console.log('\n【5】防回归核心断言');
// .adm-mask 内所有 var(--a-*) 必须有兜底值，或该变量已在 .adm-mask 定义
const maskVarUses = maskBlock ? [...maskBlock[1].matchAll(/var\((--a-[\w-]+)(\s*,)?/g)] : [];
let bare = [];
for (const m of maskVarUses) {
  if (!m[2] && !maskVars.includes(m[1])) bare.push(m[1]);
}
t('.adm-mask 内无"无兜底且未定义"的变量', bare.length === 0, bare);

// .adm-login 不应再重复定义变量（统一收到 .adm-mask）
const loginBlock = css.match(/\.adm-login\s*\{([\s\S]*?)\n\}/);
const loginOwnVars = loginBlock ? [...loginBlock[1].matchAll(/(--a-[\w-]+)\s*:/g)].map((m) => m[1]) : [];
t('.adm-login 不再重复定义变量', loginOwnVars.length === 0, loginOwnVars);

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
process.exit(fail ? 1 : 0);
