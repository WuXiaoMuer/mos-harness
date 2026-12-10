'use strict';
// authFetch 测试
//
// 背景：多用户模式下每个 /api/* 都要带 Authorization。
// 之前 14 处裸 fetch 没带 token，导致：
//   /api/agents /api/settings /api/phrases /api/permissions 全部 401
//   POST /api/chat 也 401 —— 点发送必然失败
// 单机模式不校验，问题被掩盖到开多用户才暴露。
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 220); } catch { return String(x); } })()); };

const PUB = path.join(__dirname, '../../public');
const af = fs.readFileSync(path.join(PUB, 'authfetch.js'), 'utf8');

console.log('【1】authFetch 实现');
t('定义在 window 上', /window\.authFetch = authFetch/.test(af));
t('有防重复装载', /if \(window\.authFetch\) return/.test(af));
t('读取 moss-token', /getItem\('moss-token'\)/.test(af));
t('只给 /api/ 加 token', /url\.startsWith\('\/api\/'\)/.test(af));
// 登录类接口不需要 token，但 status/me 必须带 —— 否则账号条永远显示"未登录"
t('登录类接口免 token', /AUTH_OPEN/.test(af) && /captcha\|login\|register/.test(af));
t('status/me 会带 token', /needAuth = url\.startsWith\('\/api\/'\) && !AUTH_OPEN\.test\(url\)/.test(af));
t('401 时触发登录', /res\.status === 401 && retryOn401/.test(af));
t('登录后重试一次', /headers\.authorization = 'Bearer ' \+ t2[\s\S]{0,120}await fetch/.test(af));
t('并发只弹一个框', /if \(loginPromise\) return loginPromise/.test(af));
t('登录框关闭也能 resolve', /Promise\.resolve\(login\(\(\) => resolve\(true\)\)\)/.test(af));

console.log('\n【2】便捷方法');
t('有 .json', /authFetch\.json = async/.test(af));
t('有 .post', /authFetch\.post = /.test(af));
t('有 .put', /authFetch\.put = /.test(af));
t('json 会检查 ok 字段', /j\.ok === false/.test(af));
t('错误带 status', /err\.status = res\.status/.test(af));

console.log('\n【3】index.html 加载顺序');
const html = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
const afIdx = html.indexOf('/authfetch.js');
const firstOther = html.indexOf('/icons.js');
t('authfetch.js 已引入', afIdx > 0);
t('在其它脚本之前加载', afIdx > 0 && afIdx < firstOther, { afIdx, firstOther });

console.log('\n【4】所有裸 fetch 已替换');
const FILES = ['app.js', 'composer.js', 'ui.js', 'widgets.js', 'theme.js', 'release.js', 'addmodel.js', 'admin.js', 'panels.js', 'panels2.js', 'harness.js', 'notify.js'];
let left = 0;
const found = [];
for (const f of FILES) {
  const p = path.join(PUB, f);
  if (!fs.existsSync(p)) continue;
  const src = fs.readFileSync(p, 'utf8');
  const lines = src.split('\n');
  lines.forEach((line, i) => {
    if (/(?<![\w.])fetch\(\s*['"`]\/api\//.test(line)) {
      found.push(`${f}:${i + 1}`);
      left++;
    }
  });
}
t('没有残留的裸 fetch(/api/)', left === 0, found);

console.log('\n【5】替换后的调用形态');
for (const f of ['app.js', 'composer.js', 'ui.js', 'widgets.js']) {
  const src = fs.readFileSync(path.join(PUB, f), 'utf8');
  const n = (src.match(/\(window\.authFetch \|\| fetch\)\(/g) || []).length;
  t(`${f} 用了 authFetch`, n > 0, n);
}

console.log('\n【6】关键接口覆盖');
const appjs = fs.readFileSync(path.join(PUB, 'app.js'), 'utf8');
t('/api/chat 走 authFetch', /\(window\.authFetch \|\| fetch\)\('\/api\/chat'/.test(appjs));
t('api() 统一走 authFetch', /const f = window\.authFetch \|\| fetch;/.test(appjs));
const composer = fs.readFileSync(path.join(PUB, 'composer.js'), 'utf8');
t('/api/agents 走 authFetch', /authFetch/.test(composer));
const widgets = fs.readFileSync(path.join(PUB, 'widgets.js'), 'utf8');
t('/api/permissions 走 authFetch', /authFetch/.test(widgets));
const ui = fs.readFileSync(path.join(PUB, 'ui.js'), 'utf8');
t('/api/phrases 走 authFetch', /authFetch/.test(ui));

console.log('\n【7】各模块自实现的 api() 也必须走 authFetch');
// 这些模块各有一份 api(m, p, b)，内部是 fetch(p, o) —— 变量 URL，
// 上一轮的批量替换只匹配了字面量，漏掉了这些，
// 导致设置面板 / Agent 面板 / 模型面板在多用户下全是空的。
for (const f of ['panels.js', 'panels2.js', 'addmodel.js', 'harness.js', 'admin.js']) {
  const src = fs.readFileSync(path.join(PUB, f), 'utf8');
  const hasBare = /const r = await fetch\(p, o\);/.test(src);
  const hasBare2 = /const r = await fetch\(p, \{/.test(src);
  const hasBare3 = /const res = await fetch\(url, \{/.test(src);
  t(`${f} 的 api() 不再用裸 fetch`, !hasBare && !hasBare2 && !hasBare3, { hasBare, hasBare2, hasBare3 });
  t(`${f} 用了 authFetch`, /\(window\.authFetch \|\| fetch\)\(/.test(src));
}

console.log('\n【8】设置面板能拿到数据');
const p2 = fs.readFileSync(path.join(PUB, 'panels2.js'), 'utf8');
t('openSettings 存在', /async function openSettings/.test(p2));
t('openSettings 拉 /api/settings', /api\('GET', '\/api\/settings'\)/.test(p2));
t('openSettings 有 6 个 tab', /key: 'models'[\s\S]{0,400}key: 'storage'/.test(p2));
t('tab 齐全', ['models', 'tools', 'ui', 'monetize', 'retrieval', 'storage'].every((k) => p2.includes(`key: '${k}'`)));
t('drawer.open 传入 render', /drawer\.open\(\s*'[\s\S]{0,600}render\s*\)/.test(p2));

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
process.exit(fail ? 1 : 0);
