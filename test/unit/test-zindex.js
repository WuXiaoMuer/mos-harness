'use strict';
// 浮层层级（z-index）测试
//
// 背景：各模块 z-index 各自为政，导致高层级盖住低层级：
//   .adm-root    200  ← 后台管理全屏
//   .drawer-mask  60  ← 设置/Agent/模型面板
// 表现：打开过后台后点「设置」，抽屉渲染了（内容 453 字）但完全看不见。
//
// 修复：新增 zindex.css，统一层级 token：
//   10 侧栏/顶栏 · 50 下拉 · 60 后台 · 70 抽屉/模态 · 80 toast · 90 登录框
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 220); } catch { return String(x); } })()); };

const PUB = path.join(__dirname, '../../public');
const z = fs.readFileSync(path.join(PUB, 'zindex.css'), 'utf8');
const html = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');

console.log('【1】zindex.css 存在且被引入');
t('文件存在', z.length > 0);
t('index.html 引入', /href="\/zindex\.css/.test(html));

console.log('\n【2】加载顺序：必须在所有其它 CSS 之后');
// 链接现在都带 ?v= 参数（供服务端注入内容哈希），比较前去掉查询串
const links = [...html.matchAll(/<link rel="stylesheet" href="(\/[^"]+)"/g)].map((m) => m[1].split('?')[0]);
t('是最后一个 stylesheet', links[links.length - 1] === '/zindex.css', links.slice(-2));
t('在 admin.css 之后', links.indexOf('/zindex.css') > links.indexOf('/admin.css'));
console.log('  顺序:', links.join(' → '));

console.log('\n【3】层级定义');
// 直接按选择器字面量匹配，避免正则转义踩坑
const getZ = (selector) => {
  const idx = z.indexOf(selector + ' {');
  if (idx < 0) return null;
  const end = z.indexOf('}', idx);
  const block = z.slice(idx, end);
  const m = block.match(/z-index:\s*(\d+)/);
  return m ? Number(m[1]) : null;
};
const admZ = getZ('.adm-root');
const drawerZ = getZ('.drawer-mask, .modal-mask');
const loginZ = getZ('.adm-mask');
const toastZ = getZ('.toast, .notify, .notify-wrap, #toastBox');
const sideZ = getZ('.sidebar, .topbar');

t('.adm-root 定义了 z-index', admZ !== null, admZ);
t('.drawer-mask 定义了 z-index', drawerZ !== null, drawerZ);
t('.adm-mask 定义了 z-index', loginZ !== null, loginZ);

console.log('\n【4】关键：抽屉必须高于后台');
t('抽屉 z > 后台 z', drawerZ > admZ, { drawerZ, admZ });
t('登录框最高', loginZ > drawerZ && loginZ > admZ, { loginZ, drawerZ, admZ });
t('toast 高于抽屉', toastZ > drawerZ, { toastZ, drawerZ });
t('侧栏最低', sideZ < admZ, { sideZ, admZ });
console.log(`  侧栏 ${sideZ} < 后台 ${admZ} < 抽屉 ${drawerZ} < toast ${toastZ} < 登录 ${loginZ}`);

console.log('\n【5】关键规则带 !important（确保覆盖各模块原值）');
const hasImportant = (selector) => {
  const idx = z.indexOf(selector + ' {');
  if (idx < 0) return false;
  const end = z.indexOf('}', idx);
  return /z-index:\s*\d+\s*!important/.test(z.slice(idx, end));
};
for (const [name, sel] of [['后台', '.adm-root'], ['抽屉', '.drawer-mask, .modal-mask'], ['登录框', '.adm-mask']]) {
  t(`${name} 用 !important`, hasImportant(sel));
}

console.log('\n【6】原模块的 z-index 会被覆盖');
const adminCss = fs.readFileSync(path.join(PUB, 'admin.css'), 'utf8');
const panelsCss = fs.readFileSync(path.join(PUB, 'panels.css'), 'utf8');
t('admin.css 里 .adm-root 原本是 200', /\.adm-root[\s\S]{0,600}z-index:\s*200/.test(adminCss));
t('panels.css 里 .drawer-mask 原本是 60', /\.drawer-mask[\s\S]{0,200}z-index:\s*60/.test(panelsCss));
t('zindex.css 把后台降到 60', admZ === 60, admZ);
t('zindex.css 把抽屉升到 70', drawerZ === 70, drawerZ);

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
process.exit(fail ? 1 : 0);
