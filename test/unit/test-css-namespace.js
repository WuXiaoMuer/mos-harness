'use strict';
// CSS 命名空间与层级契约测试
// 背景：admin.css 曾经用裸 .chip 定义状态标签，而聊天区（theme.js / panels2.js /
// ext.js / agents-ui.js）也在用 .chip，后台一打开就把外层面板的标签全部污染。
const fs = require('fs');
const path = require('path');

const PUB = path.join(__dirname, '../../public');
const html = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
const order = [...html.matchAll(/href="\/([\w-]+\.css)/g)].map((m) => m[1]);

let pass = 0, fail = 0;
const t = (n, c, x) => {
  c ? pass++ : fail++;
  console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 220); } catch { return String(x); } })());
};

/** 抽取顶层（不在 @media/@supports 内）的规则 */
function topLevelRules(css) {
  const s = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  let i = 0, depth = 0, buf = '';
  while (i < s.length) {
    const c = s[i];
    if (c === '{') {
      const sel = buf.trim().replace(/\s+/g, ' ');
      buf = '';
      depth++;
      let j = i + 1, d = 1, body = '';
      while (j < s.length && d > 0) {
        if (s[j] === '{') d++;
        else if (s[j] === '}') { d--; if (d === 0) break; }
        body += s[j];
        j++;
      }
      if (depth === 1 && !sel.startsWith('@')) out.push({ sel, body: body.trim() });
      i = j + 1;
      depth--;
      continue;
    }
    if (c === '}') { depth = Math.max(0, depth - 1); buf = ''; i++; continue; }
    buf += c;
    i++;
  }
  return out;
}

console.log('【1】样式表加载顺序');
t('appearance.css 在 admin.css 之前', order.indexOf('appearance.css') < order.indexOf('admin.css'));
t('zindex.css 是最后一个', order[order.length - 1] === 'zindex.css', order.slice(-2));
t('forge.css 在 zindex.css 之前', order.indexOf('forge.css') < order.indexOf('zindex.css'));
t('所有 CSS 都带 ?v=（能注入内容哈希）', [...html.matchAll(/href="\/([\w-]+\.css)"/g)].length === 0,
  [...html.matchAll(/href="\/([\w-]+\.css)"/g)].map((m) => m[1]));

console.log('\n【2】后置文件不得裸覆盖核心 UI 选择器');
const CORE = [
  '.sidebar', '.topbar', '.main', '.messages', '.composer', '.composer-box',
  '.welcome', '.msg', '.bubble', '.btn', '.btn-primary', '.icon-btn',
  '.chat-item', '.side-tab', '.drawer', '.modal', '.drawer-tab', '.drawer-head',
  '.modal-head', '.chip', '.model-pick', '.model-menu', '.ctx-pop', '.perm-menu',
  '.topbar-title', '.topbar-model', '.msg-avatar', '.msg-name', '.wl-card',
  '.ap-card', '.ap-switch', 'body', ':root',
];
// 后置文件各自允许的命名空间
const NS = {
  'admin.css': ['.adm-', '.a-'],
  'account.css': ['.acct-'],
  'output.css': ['.out-', '.rp-'],
  'forge.css': [],            // 全靠 [data-theme] 限定
  'zindex.css': [],           // 层级契约，单独校验
};
const after = order.slice(order.indexOf('appearance.css') + 1);
const leaks = [];
for (const f of after) {
  const css = fs.readFileSync(path.join(PUB, f), 'utf8');
  const allowed = NS[f] || [];
  for (const r of topLevelRules(css)) {
    for (let sel of r.sel.split(',')) {
      sel = sel.trim();
      if (!sel) continue;
      if (/data-theme|data-wall|data-radius|data-bubble|data-width/.test(sel)) continue;
      if (allowed.some((p) => sel.startsWith(p) || sel.includes(' ' + p))) continue;
      const hit = CORE.find((c) => sel === c || sel.startsWith(c + ' ') || sel.startsWith(c + ':') || sel.startsWith(c + '.') || sel.startsWith(c + '>'));
      if (hit) leaks.push({ file: f, sel, hit });
    }
  }
}
// zindex.css 只允许改 z-index，不算泄漏
const realLeaks = leaks.filter((l) => l.file !== 'zindex.css');
t('无裸覆盖', realLeaks.length === 0, realLeaks.map((l) => l.file + ':' + l.sel));

console.log('\n【3】admin.css 的 .chip 必须在后台容器内');
const adminCss = fs.readFileSync(path.join(PUB, 'admin.css'), 'utf8');
const bareChip = [...adminCss.matchAll(/^(\.chip[^{]*)\{/gm)].map((m) => m[1].trim());
t('没有裸 .chip 规则', bareChip.length === 0, bareChip);
t('chip 限定在 .adm-root 内', /\.adm-root \.chip/.test(adminCss));

console.log('\n【4】z-index 契约');
const z = fs.readFileSync(path.join(PUB, 'zindex.css'), 'utf8');
const zOf = (sel) => {
  const m = new RegExp(sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{[^}]*z-index:\\s*(\\d+)').exec(z);
  return m ? Number(m[1]) : null;
};
t('侧栏/顶栏 10', zOf('.sidebar, .topbar') === 10, zOf('.sidebar, .topbar'));
t('后台 60', zOf('.adm-root') === 60, zOf('.adm-root'));
t('抽屉 70', zOf('.drawer-mask, .modal-mask') === 70, zOf('.drawer-mask, .modal-mask'));
t('toast 80', zOf('.toast, .notify, .notify-wrap, #toastBox') === 80, zOf('.toast, .notify, .notify-wrap, #toastBox'));
t('登录框 90', zOf('.adm-mask') === 90, zOf('.adm-mask'));
t('后台用 !important 压住自己的 200/300', /\.adm-root\s*\{\s*z-index:\s*60\s*!important/.test(z));
t('输入区菜单被收进 50', /\.model-menu[^}]*z-index:\s*50\s*!important/.test(z));

console.log('\n【5】各皮肤文件的隔离性');
const forge = fs.readFileSync(path.join(PUB, 'forge.css'), 'utf8');
const forgeTop = topLevelRules(forge);
const unthemedForge = forgeTop.filter((r) => !/data-theme/.test(r.sel));
t('forge.css 顶层规则全部带主题限定', unthemedForge.length === 0, unthemedForge.map((r) => r.sel));
t('forge.css 不裸改 body/:root', !/^(body|:root)\s*\{/m.test(forge));

const uee = fs.readFileSync(path.join(PUB, 'uee.css'), 'utf8');
const ueeTop = topLevelRules(uee);
const unthemedUee = ueeTop.filter((r) => !/data-theme/.test(r.sel) && !r.sel.startsWith('.rel-'));
t('uee.css 顶层规则带主题限定或属发布层', unthemedUee.length === 0, unthemedUee.map((r) => r.sel));

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
process.exit(fail ? 1 : 0);
