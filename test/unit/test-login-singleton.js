'use strict';
// 登录框单例回归测试
// 背景：页面加载时多个 API 并发 401，各自调 window.Admin.login()，
// 不去重就叠出多个 .adm-mask。用户看到的是一个框，输入却落进下层，
// 表现为"密码输入不了 / 输入看不见"。
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 200); } catch { return String(x); } })()); };

const js = fs.readFileSync(path.join(__dirname, '../../public/admin.js'), 'utf8');

console.log('【1】单例结构');
t('有 loginMask 单例变量', /let\s+loginMask\s*=\s*null/.test(js));
t('有 loginCallbacks 队列', /let\s+loginCallbacks\s*=\s*\[\]/.test(js));
t('已存在时提前返回', /if\s*\(\s*loginMask\s*&&\s*document\.body\.contains\(loginMask\)\s*\)/.test(js));
t('复用时不新建 mask', /if\s*\(loginMask && document\.body\.contains\(loginMask\)\)[\s\S]{0,300}return done;/.test(js));
t('清理孤儿遮罩', /querySelectorAll\('\.adm-mask'\)\.forEach\(\(m\)\s*=>\s*m\.remove\(\)\)/.test(js));

console.log('\n【1b】返回 Promise（关键）');
// 曾经遮罩已存在时直接 return loginMask（非 Promise），
// 调用方的 await 立刻返回、token 还是空的，于是又报"未登录"。
t('openLogin 用 Promise 包装', /const\s+done\s*=\s*new\s+Promise\(\(resolve\)\s*=>/.test(js));
t('两个分支都返回 done', (js.match(/return done;/g) || []).length >= 2, (js.match(/return done;/g) || []).length);
t('回调里 resolve', /finally\s*\{\s*resolve\(payload\);\s*\}/.test(js));

console.log('\n【2】回调处理');
t('finish 函数存在', /const\s+finish\s*=\s*\(payload\)\s*=>/.test(js));
t('登录成功后清空单例', /loginMask\s*=\s*null;/.test(js));
t('回调逐个 try/catch', /cbs\.forEach\(\(cb\)\s*=>\s*\{\s*try\s*\{\s*cb\(payload\)/.test(js));
t('无回调时开总览', /else\s*\{\s*open\('overview'\);\s*\}/.test(js));
t('关闭时 resolve 等待方', /cbs\.forEach\(\(cb\)\s*=>\s*\{\s*try\s*\{\s*cb\(null\)/.test(js));

console.log('\n【3】防重复提交');
t('提交前检查 disabled', /if\s*\(btn\.disabled\)\s*return;/.test(js));
t('提交时置 disabled', /btn\.disabled\s*=\s*true;/.test(js));
t('失败后恢复', /btn\.disabled\s*=\s*false;/.test(js));

console.log('\n【4】键盘交互');
t('回车阻止默认行为', /e\.preventDefault\(\);\s*submit\(\)/.test(js));
t('用户名回车跳到密码', /pw\.focus\(\)/.test(js));

console.log('\n【5】旧的重复调用已消除');
// 旧代码里 onOk 直接裸调，容易在多次 openLogin 时错乱
t('不再用裸 onOk 分支', !/onOk\s*\?\s*onOk\(j\)\s*:\s*open\('overview'\)/.test(js));
t('openLogin 仍导出', /login:\s*openLogin/.test(js));

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
process.exit(fail ? 1 : 0);
