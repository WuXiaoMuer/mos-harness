'use strict';
// 广告位 HTML 清洗器（仓库内唯一的 innerHTML = 动态内容位置）
// 用极简 DOM 桩跑，不引入依赖
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '../..');
const src = fs.readFileSync(path.join(ROOT, 'public/release.js'), 'utf8');

let pass = 0;
let fail = 0;
const t = (n, c, x) => {
  c ? pass++ : fail++;
  console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 300); } catch { return String(x); } })());
};

// ── 极简 DOM：只实现 sanitizeAdsHtml 用到的模板解析 + 节点遍历 ──
function makeDom() {
  class TextNode {
    constructor(text) { this.nodeType = 3; this.textContent = text; this.childNodes = []; this.parentNode = null; }
    get textContent() { return this._text || ''; }
    set textContent(v) { this._text = String(v); }
    replaceWith(n) {
      const p = this.parentNode;
      if (!p) return;
      const i = p.childNodes.indexOf(this);
      if (i >= 0) p.childNodes[i] = n;
      n.parentNode = p;
    }
  }
  class Element {
    constructor(tag) {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this.childNodes = [];
      this.attrs = [];
      this.parentNode = null;
    }
    get attributes() { return this.attrs.map(([name, value]) => ({ name, value })); }
    getAttribute(n) { const a = this.attrs.find((x) => x[0] === n.toLowerCase()); return a ? a[1] : null; }
    setAttribute(n, v) {
      const k = n.toLowerCase();
      const a = this.attrs.find((x) => x[0] === k);
      if (a) a[1] = String(v); else this.attrs.push([k, String(v)]);
    }
    removeAttribute(n) {
      const k = n.toLowerCase();
      this.attrs = this.attrs.filter((x) => x[0] !== k);
    }
    get textContent() {
      if (this.nodeType === 3) return this._text || '';
      return this.childNodes.map((c) => c.textContent).join('');
    }
    appendChild(n) { this.childNodes.push(n); n.parentNode = this; return n; }
    replaceWith(n) {
      const p = this.parentNode;
      if (!p) return;
      const i = p.childNodes.indexOf(this);
      if (i >= 0) p.childNodes[i] = n;
      n.parentNode = p;
    }
  }

  // 极简 HTML 解析：只处理 <tag attr="v">text</tag> 和纯文本
  const VOID = new Set(['BR', 'IMG', 'HR', 'INPUT', 'META', 'LINK']);
  function parse(html) {
    const root = new Element('#root');
    const stack = [root];
    const re = /<\/?([a-zA-Z][\w-]*)((?:\s+[^>]*?)?)\/?>|([^<]+)/g;
    let m;
    while ((m = re.exec(html))) {
      const [full, tag, attrStr, text] = m;
      if (text != null && text !== '') {
        stack[stack.length - 1].appendChild(new TextNode(text));
        continue;
      }
      if (!tag) continue;
      const isClose = full.startsWith('</');
      const name = tag.toUpperCase();
      if (isClose) {
        // 弹栈到匹配的标签
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].tagName === name) { stack.length = i; break; }
        }
        continue;
      }
      const node = new Element(name);
      // 解析属性
      const ar = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
      let am;
      while ((am = ar.exec(attrStr || ''))) {
        node.setAttribute(am[1], am[2] ?? am[3] ?? am[4] ?? '');
      }
      stack[stack.length - 1].appendChild(node);
      if (!VOID.has(name) && !full.endsWith('/>')) stack.push(node);
    }
    return root;
  }

  function serialize(node) {
    if (node.nodeType === 3) return node.textContent;
    const attrs = node.attrs.map(([k, v]) => ` ${k}="${v}"`).join('');
    const inner = node.childNodes.map(serialize).join('');
    const VOIDS = new Set(['BR', 'IMG', 'HR', 'INPUT']);
    if (VOIDS.has(node.tagName)) return `<${node.tagName.toLowerCase()}${attrs}>`;
    return `<${node.tagName.toLowerCase()}${attrs}>${inner}</${node.tagName.toLowerCase()}>`;
  }

  const document = {
    createElement(tag) {
      if (tag === 'template') {
        const t = new Element('template');
        t.content = new Element('#fragment');
        Object.defineProperty(t, 'innerHTML', {
          get() { return this.content.childNodes.map(serialize).join(''); },
          set(v) {
            this.content.childNodes = [];
            const parsed = parse(String(v));
            for (const c of parsed.childNodes) this.content.appendChild(c);
          },
        });
        return t;
      }
      return new Element(tag);
    },
    createTextNode(s) { return new TextNode(s); },
    addEventListener() {},
    querySelector() { return null; },
    getElementById() { return null; },
    querySelectorAll() { return []; },
  };

  return { document, serialize };
}

const { document } = makeDom();
const sandbox = {
  window: {},
  document,
  localStorage: { getItem: () => null, setItem() {} },
  navigator: {},
  fetch: async () => ({ json: async () => ({ ok: false }) }),
  console,
  setTimeout,
  clearTimeout,
};
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const R = sandbox.window.Release;

console.log('【1】模块导出');
t('Release 存在', !!R);
t('暴露 sanitizeAdsHtml', typeof R.sanitizeAdsHtml === 'function');

const clean = (h) => R.sanitizeAdsHtml(h);

console.log('\n【2】脚本注入');
t('剥掉 <script>', !/<script/i.test(clean('<div><script>alert(1)</script>ok</div>')));
t('剥掉 <script src>', !/<script/i.test(clean('<script src="//evil/x.js"></script>')));
t('保留正文', clean('<div>hello</div>').includes('hello'));

console.log('\n【3】事件属性');
for (const h of [
  '<div onclick="alert(1)">x</div>',
  '<img src="a.png" onerror="alert(1)">',
  '<a href="#" onmouseover="alert(1)">x</a>',
  "<div onload='alert(1)'>x</div>",
  '<div onpoINTERENTER=alert(1)>x</div>',
]) {
  const out = clean(h);
  t('剥离: ' + h.slice(0, 32), !/\son[a-z]+\s*=/i.test(out), out);
}

console.log('\n【4】危险协议');
t('javascript: 被清', !/javascript:/i.test(clean('<a href="javascript:alert(1)">x</a>')));
t('data:text/html 被清', !/data\s*:\s*text\/html/i.test(clean('<a href="data:text/html,<script>">x</a>')));
t('正常 https 保留', clean('<a href="https://ok.com/x">x</a>').includes('https://ok.com/x'));

console.log('\n【5】危险标签');
for (const h of ['<iframe src="//e"></iframe>', '<object data="x"></object>', '<embed src="x">', '<style>*{}</style>', '<link rel="stylesheet" href="x">']) {
  const out = clean(h);
  t('移除: ' + h.slice(0, 24), !/<(iframe|object|embed|style|link)\b/i.test(out), out);
}

console.log('\n【6】保留无害内容');
const safe = '<div class="ad"><a href="https://ok.com"><img src="https://ok.com/a.png" alt="ad"></a><p>赞助</p></div>';
const out6 = clean(safe);
t('div 保留', out6.includes('<div'));
t('class 保留', out6.includes('class="ad"'));
t('img 保留', out6.includes('<img'));
t('链接加 noopener', out6.includes('noopener'));
t('链接加 _blank', out6.includes('_blank'));
t('中文保留', out6.includes('赞助'));

console.log('\n【7】边界输入');
t('空串安全', clean('') === '');
t('null 安全', clean(null) === '');
t('undefined 安全', clean(undefined) === '');
t('非字符串安全', clean(123) === '' || typeof clean(123) === 'string');
t('纯文本保留', clean('纯文本').includes('纯文本'));

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
process.exit(fail ? 1 : 0);
