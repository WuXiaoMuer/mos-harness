'use strict';
// 验证 Markdown 渲染器（在 jsdom 里加载真实 markdown.js）
// jsdom 是可选开发依赖：未安装时跳过（npm i --no-save jsdom 后可运行）
let JSDOM;
try {
  ({ JSDOM } = require('jsdom'));
} catch {
  console.log('  - test-markdown：未安装 jsdom，跳过（npm i --no-save jsdom）');
  console.log('\n  通过 0 / 失败 0');
  process.exit(0);
}
const fs = require('fs');
const path = require('path');

let pass = 0;
let fail = 0;
const ck = (n, c, x = '') => {
  c ? (pass++, console.log(`  ✓ ${n}${x ? '  ' + x : ''}`)) : (fail++, console.log(`  ✗ ${n}${x ? '  ' + x : ''}`));
};

const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
global.window = dom.window;
global.document = dom.window.document;

const src = fs.readFileSync(path.join(__dirname, 'public', 'markdown.js'), 'utf8');
dom.window.eval(src);
const MD = dom.window.MD;

console.log('\n【基础】');
ck('MD 对象存在', !!MD && typeof MD.render === 'function');

console.log('\n【标题】');
const h = MD.render('# 一级标题\n## 二级\n### 三级');
ck('h1', h.includes('<h1 class="md-h1">一级标题</h1>'));
ck('h2', h.includes('<h2 class="md-h2">二级</h2>'));
ck('h3', h.includes('<h3 class="md-h3">三级</h3>'));

console.log('\n【代码块】');
const code = MD.render('```js\nconst a = 1;\nconsole.log(a);\n```');
ck('生成 code-block', code.includes('class="code-block"'));
ck('语言标签', code.includes('data-lang="js"') && code.includes('>js<'));
ck('复制按钮', code.includes('code-copy'));
ck('代码内容保留', code.includes('const a = 1;'));
ck('代码被转义', !code.includes('<script'));

const codeEsc = MD.render('```html\n<div class="x">&</div>\n```');
ck('HTML 被转义', codeEsc.includes('&lt;div') && !codeEsc.includes('<div class="x">'));

console.log('\n【行内】');
const inl = MD.render('这是 **粗体** 和 *斜体* 和 `code` 还有 ~~删除~~');
ck('粗体', inl.includes('<strong>粗体</strong>'));
ck('斜体', inl.includes('<em>斜体</em>'));
ck('行内代码', inl.includes('inline-code') && inl.includes('>code<'));
ck('删除线', inl.includes('<del>删除</del>'));

console.log('\n【列表】');
const ul = MD.render('- 项目一\n- 项目二\n- 项目三');
ck('无序列表', ul.includes('<ul>') && (ul.match(/<li>/g) || []).length === 3);
const ol = MD.render('1. 第一\n2. 第二');
ck('有序列表', ol.includes('<ol>') && (ol.match(/<li>/g) || []).length === 2);

console.log('\n【表格】');
const tbl = MD.render('| 名称 | 值 |\n|---|---|\n| A | 1 |\n| B | 2 |');
ck('table 标签', tbl.includes('<table class="md-table">'));
ck('表头', tbl.includes('<th>名称</th>'));
ck('表体行数', (tbl.match(/<tr>/g) || []).length === 3);

console.log('\n【引用与分割线】');
ck('引用', MD.render('> 这是引用').includes('md-quote'));
ck('分割线', MD.render('---').includes('md-hr'));

console.log('\n【链接与图片】');
const link = MD.render('[点我](https://example.com)');
ck('链接渲染', link.includes('href="https://example.com"') && link.includes('target="_blank"'));
const baddLink = MD.render('[x](javascript:alert(1))');
ck('危险协议被拦截', !baddLink.includes('javascript:alert'));
const img = MD.render('![图](https://example.com/a.png)');
ck('图片渲染', img.includes('<img src="https://example.com/a.png"'));

console.log('\n【XSS 防护】');
const xss1 = MD.render('<script>alert(1)</script>');
ck('script 标签被转义', !xss1.includes('<script>'));

// 关键：转义后的内容不能用 innerHTML 变成可执行节点
const xss2 = MD.render('<img src=x onerror=alert(1)>');
const probe = dom.window.document.createElement('div');
probe.innerHTML = xss2;
ck('onerror 未变成真实属性', !probe.querySelector('img[onerror]'));
ck('尖括号已转义', xss2.includes('&lt;img'));

const xss3 = MD.render('[x](javascript:void(0))');
ck('js 协议被拦', !xss3.includes('javascript:void'));

// 通过 DOM 验证没有任何事件处理器属性被创建
const evil = MD.render('<div onclick="alert(1)">x</div><svg onload=alert(2)>');
const probe2 = dom.window.document.createElement('div');
probe2.innerHTML = evil;
const handlerAttrs = [...probe2.querySelectorAll('*')].filter((n) =>
  [...n.attributes].some((a) => a.name.startsWith('on'))
);
ck('无事件处理器属性', handlerAttrs.length === 0, `${handlerAttrs.length} 个`);

console.log('\n【流式分段渲染】');
const p1 = MD.render('这是**半');
ck('未闭合粗体不崩', typeof p1 === 'string');
const p2 = MD.render('```js\n未关闭的代码块');
ck('未闭合代码块不崩', typeof p2 === 'string');

console.log('\n【混合内容】');
const mixed = MD.render('# 标题\n\n正文 **加粗**\n\n```py\nprint(1)\n```\n\n- 列表项\n\n> 引用');
ck('混合渲染', mixed.includes('md-h1') && mixed.includes('<strong>') && mixed.includes('code-block') && mixed.includes('<li>'));

console.log('\n════════════════════════════');
console.log(`  通过 ${pass} / 失败 ${fail}`);
console.log('════════════════════════════\n');
process.exit(fail ? 1 : 0);
