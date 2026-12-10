'use strict';
// 账号中心 + Agent 前端面板测试
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 220); } catch { return String(x); } })()); };

const PUB = path.join(__dirname, '../../public');
const acct = fs.readFileSync(path.join(PUB, 'account.js'), 'utf8');
const agentsUi = fs.readFileSync(path.join(PUB, 'agents-ui.js'), 'utf8');
const html = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(PUB, 'account.css'), 'utf8');
const af = fs.readFileSync(path.join(PUB, 'authfetch.js'), 'utf8');
const composer = fs.readFileSync(path.join(PUB, 'composer.js'), 'utf8');
const admin = fs.readFileSync(path.join(PUB, 'admin.js'), 'utf8');

console.log('【1】authFetch 必须给 status/me 带 token');
// 这是账号条不刷新的根因：原来排除整个 /api/auth/，
// 导致 /api/auth/status 永远返回 user:null。
t('有 AUTH_OPEN 白名单', /AUTH_OPEN\s*=\s*\/\^\\\/api\\\/auth\\\/\(captcha\|login\|register\)/.test(af), af.match(/AUTH_OPEN[^\n]*/)?.[0]);
// 只检查正则字面量本身，不看注释
const authOpenLine = (af.match(/const AUTH_OPEN = [^\n]*/) || [''])[0];
t('白名单只含 captcha/login/register', /captcha\|login\|register/.test(authOpenLine) && !/status|me|logout|password/.test(authOpenLine), authOpenLine);
t('needAuth 用白名单判断', /needAuth = url\.startsWith\('\/api\/'\) && !AUTH_OPEN\.test\(url\)/.test(af));
t('auth 自身 401 不弹登录', /canRetry = needAuth && !isAuth/.test(af));

console.log('\n【2】侧栏账号条');
t('index.html 有 btnAccount', /id="btnAccount"/.test(html));
t('有头像节点 saAvatar', /id="saAvatar"/.test(html));
t('有名字节点 saName', /id="saName"/.test(html));
t('有角色节点 saRole', /id="saRole"/.test(html));
t('account.js 已引入', /src="\/account\.js/.test(html));
t('account.css 已引入', /href="\/account\.css"/.test(html));
t('样式存在', /\.side-account\s*\{/.test(css));
t('头像样式', /\.sa-avatar\s*\{/.test(css));

console.log('\n【3】账号面板');
t('有 open 函数', /async function open\(\)/.test(acct));
t('三个 tab', ['account', 'identity', 'security'].every((k) => acct.includes(`key: '${k}'`)));
t('拉 /api/auth/me', /af\('\/api\/auth\/me'\)/.test(acct));
t('拉 /api/auth/status', /af\('\/api\/auth\/status'\)/.test(acct));
t('显示配额', /quota/.test(acct));
t('有登出', /\/api\/auth\/logout/.test(acct));
t('有改密码', /\/api\/auth\/password/.test(acct));
t('角色中文映射', /owner:\s*'所有者'/.test(acct));
t('导出 window.AccountCenter', /window\.AccountCenter\s*=/.test(acct));

console.log('\n【4】账号条刷新机制');
t('监听 moss:auth-changed', /addEventListener\('moss:auth-changed'/.test(acct));
t('监听 storage 跨标签', /addEventListener\('storage'/.test(acct));
t('轮询 token 变化兜底', /lastTok/.test(acct));
t('定时刷新', /setInterval\(refresh/.test(acct));

console.log('\n【5】admin.js 派发登录事件');
t('登录成功派发', /setItem\('moss-token', j\.token\);[\s\S]{0,120}moss:auth-changed/.test(admin));
t('登出派发', /removeItem\('moss-token'\);\s*\n?\s*window\.dispatchEvent\(new CustomEvent\('moss:auth-changed'\)\)/.test(admin) || (admin.match(/moss:auth-changed/g) || []).length >= 3, (admin.match(/moss:auth-changed/g) || []).length);
console.log('  派发次数:', (admin.match(/moss:auth-changed/g) || []).length);

console.log('\n【6】Agent 前端面板');
t('agents-ui.js 已引入', /src="\/agents-ui\.js/.test(html));
t('有 open 函数', /async function open\(\)/.test(agentsUi));
t('有列表渲染', /function renderList/.test(agentsUi));
t('有编辑渲染', /function renderEdit/.test(agentsUi));
t('拉 /api/agents', /jget\('\/api\/agents'\)/.test(agentsUi));
t('切换用 /api/agents/active', /\/api\/agents\/active/.test(agentsUi));
t('新建用 POST', /jsend\('POST', '\/api\/agents'/.test(agentsUi));
t('保存用 PUT', /jsend\('PUT', '\/api\/agents\/'/.test(agentsUi));
t('删除用 DELETE', /jsend\('DELETE', '\/api\/agents\/'/.test(agentsUi));
t('有导入', /function importPack/.test(agentsUi));
t('有导出', /function exportPack/.test(agentsUi));
t('编辑含工具白名单', /工具白名单/.test(agentsUi));
t('编辑含模型绑定', /绑定模型/.test(agentsUi));
t('导出 window.AgentCenter', /window\.AgentCenter\s*=/.test(agentsUi));

console.log('\n【7】composer 入口改造');
t('优先用前端面板', /window\.AgentCenter\.open/.test(composer));
t('保留后台兜底', /window\.Admin\?\.open\?\.\('agents'\)/.test(composer));
t('监听 agents 变更', /moss:agents-changed/.test(composer));

console.log('\n【8】脚本加载顺序');
// 去掉 ?v=xxx 后缀再比
const scripts = [...html.matchAll(/<script src="(\/[^"?]+)/g)].map((m) => m[1]);
const idxAf = scripts.indexOf('/authfetch.js');
const idxAcct = scripts.indexOf('/account.js');
const idxAgents = scripts.indexOf('/agents-ui.js');
const idxComposer = scripts.indexOf('/composer.js');
t('authfetch 最先', idxAf === 0, idxAf);
t('account.js 在 composer 之后', idxAcct > idxComposer, { idxAcct, idxComposer });
t('agents-ui 在 composer 之后', idxAgents > idxComposer, { idxAgents, idxComposer });
console.log('  顺序:', scripts.join(' → '));

console.log('\n【9】密码与登录表单必须有可见样式');
// 曾经这里用内联样式，input 没有背景和边框，深色主题下基本看不见
t('account.css 定义 password 输入框', /\.acct-form input\[type='password'\]/.test(css));
t('有背景色', /\.acct-form input\[type='password'\][\s\S]{0,200}background:\s*var\(--bg-3\)/.test(css));
t('有边框', /\.acct-form input\[type='password'\][\s\S]{0,200}border:\s*1px solid var\(--line\)/.test(css));
t('有文字色', /\.acct-form input\[type='password'\][\s\S]{0,200}color:\s*var\(--text\)/.test(css));
t('有 focus 高亮', /\.acct-form input:focus/.test(css));
t('有 placeholder 色', /\.acct-form input::placeholder/.test(css));

console.log('\n【10】account.js 不再写内联样式');
t('用 field() 生成表单项', /function field\(parent, label, node, hint\)/.test(acct));
t('密码框用 input() 工厂', /function input\(type, ph, value\)/.test(acct));
t('没有内联 input style', !/o1\.style\.cssText|o2\.style\.cssText|o3\.style\.cssText/.test(acct));
t('三个密码字段齐全', ['当前密码', '新密码', '确认新密码'].every((k) => acct.includes(k)));

console.log('\n【11】三个 tab 都有内容');
t('账号信息有详情', /section\(box, '详情'/.test(acct));
t('账号信息有用量', /section\(box, '今日用量'/.test(acct));
t('身份 tab 有说明', /section\(box, '说明'/.test(acct));
t('密码 tab 有修改密码', /section\(box, '修改密码'/.test(acct));
t('密码 tab 有当前登录', /section\(box, '当前登录'/.test(acct));

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
process.exit(fail ? 1 : 0);
