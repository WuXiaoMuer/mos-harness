'use strict';
require('./_gate')({ need: 'jsdom' });
// v1.1 UI 层测试：在 jsdom 中加载真实前端，验证所有面板与组件
const { JSDOM } = require('jsdom');
const http = require('http');

const BASE = 'http://127.0.0.1:8787';

const get = (p) =>
  new Promise((res, rej) => {
    http
      .get(BASE + p, (r) => {
        let d = '';
        r.on('data', (c) => (d += c));
        r.on('end', () => res(d));
      })
      .on('error', rej);
  });

let pass = 0;
let fail = 0;
const ck = (n, c, x = '') => {
  c ? (pass++, console.log(`  ✓ ${n}${x ? '  ' + x : ''}`)) : (fail++, console.log(`  ✗ ${n}${x ? '  ' + x : ''}`));
};

(async () => {
  const html = await get('/');
  const errors = [];
  const dom = new JSDOM(html, {
    url: BASE + '/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.fetch = (u, o) => fetch(String(u).startsWith('http') ? u : BASE + u, o);
  window.alert = () => {};
  window.confirm = () => true;
  window.prompt = () => '{}';
  window.TextDecoder = TextDecoder;
  window.AbortController = AbortController;
  window.FileReader = class {
    readAsDataURL() {
      this.onload && this.onload();
    }
  };
  window.addEventListener('error', (e) => errors.push(e.message));

  console.log('\n【1】脚本加载');
  for (const f of ['/icons.js', '/markdown.js', '/ui.js', '/panels.js', '/panels2.js', '/addmodel.js', '/theme.js', '/widgets.js', '/notify.js', '/composer.js', '/app.js']) {
    try {
      window.eval(await get(f));
      ck(`${f} 加载`, true);
    } catch (e) {
      ck(`${f} 加载`, false, e.message.slice(0, 70));
    }
  }

  await new Promise((r) => setTimeout(r, 1500));

  console.log('\n【2】全局导出');
  ck('window.UI', !!window.UI);
  ck('window.Panels', !!window.Panels);
  ck('window.App', !!window.App);
  ck('window.MD', !!window.MD);

  const need = ['buildStatusBar', 'buildProgress', 'buildToolCard', 'buildFileCard', 'buildTracePanel', 'loadPhrases'];
  for (const fn of need) ck(`UI.${fn}`, typeof window.UI?.[fn] === 'function');

  const needP = ['openTrash', 'openSettings', 'openAbout', 'openRemote', 'openPhrases', 'openParams', 'openStats', 'openKB', 'openMemory', 'openPerm', 'openIO', 'openIdentity'];
  for (const fn of needP) ck(`Panels.${fn}`, typeof window.Panels?.[fn] === 'function');

  console.log('\n【3】状态栏组件');
  const bar = window.UI.buildStatusBar({
    ts: new Date().toISOString(),
    model: 'nex-n2.6',
    usage: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 60 }, completion_tokens_details: { reasoning_tokens: 20 } },
    firstByteMs: 1200,
    totalMs: 3000,
  });
  const items = bar.querySelectorAll('.sb-item');
  ck('状态栏渲染', items.length >= 3, `${items.length} 个 sb-item`);
  const barText = bar.textContent;
  ck('含 token 数', barText.includes('150') || barText.includes('100'));
  ck('含缓存命中率', barText.includes('60%'));
  ck('含图标 SVG', bar.querySelectorAll('svg').length >= 2, `${bar.querySelectorAll('svg').length} 个`);
  ck('含首字/速度', /tok\/s|s$/.test(barText.trim()));
  ck('含输出速度', /tok\/s/.test(barText));
  ck('状态栏无边框', window.getComputedStyle(bar).borderStyle === 'none' || !window.getComputedStyle(bar).borderWidth || window.getComputedStyle(bar).borderWidth === '0px');

  console.log('\n【4】进度条组件');
  const prog = window.UI.buildProgress();
  ck('进度条结构', !!prog.querySelector('.progress-bar'));
  prog.setPercent(45);
  ck('进度可更新', prog.querySelector('.progress-label').textContent === '45%');
  prog.setPercent(100, 'done');
  ck('完成状态类', prog.querySelector('.progress-bar').classList.contains('done'));

  console.log('\n【5】工具卡片');
  const card = window.UI.buildToolCard('fs_write', '{"path":"a.txt"}');
  ck('工具卡片结构', !!card.querySelector('.tool-head'));
  ck('显示运行中', card.textContent.includes('运行中'));
  card._finish(true, 42, '{"ok":true}');
  ck('完成后状态', card.textContent.includes('完成') && card.textContent.includes('42ms'));
  const card2 = window.UI.buildToolCard('shell_exec', '{}');
  card2._finish(false, 100, '命令被拦截');
  ck('失败状态', card2.textContent.includes('失败'));

  console.log('\n【6】文件行 + 折叠组');
  const fc = window.UI.buildFileRow({ path: 'report.md', action: 'write' });
  ck('文件行结构', !!fc.querySelector('.fr-name'));
  ck('显示文件名', fc.textContent.includes('report.md'));
  const btns = fc.querySelectorAll('.fr-acts button');
  ck('三个操作按钮', btns.length === 3, `${btns.length} 个`);
  ck('操作按钮有 title', [...btns].every((b) => !!b.title), [...btns].map((b) => b.title).join('|'));

  // 折叠组
  const grp = window.UI.buildFilesGroup([
    { path: 'a.md', action: 'write' },
    { path: 'b.js', action: 'write' },
    { path: 'c.json', action: 'write' },
  ]);
  ck('折叠组已生成', !!grp && grp.classList.contains('files-group'));
  ck('默认收起（多文件）', !grp.classList.contains('open'));
  ck('显示文件数量', grp.querySelector('.fgh-count')?.textContent === '3');
  ck('展开后有 3 行', (() => {
    grp.classList.add('open');
    return grp.querySelectorAll('.file-row').length === 3;
  })());

  // 单文件默认展开
  const grp1 = window.UI.buildFilesGroup([{ path: 'only.md', action: 'write' }]);
  ck('单文件默认展开', grp1.classList.contains('open'));

  console.log('\n【7】轨迹面板');
  const steps = [
    { type: 'start', offsetMs: 0, model: 'nex-n2.6' },
    { type: 'context', offsetMs: 120, kind: 'kb', count: 2 },
    { type: 'tool_call', offsetMs: 300, name: 'fs_write', args: '{}' },
    { type: 'tool_result', offsetMs: 450, name: 'fs_write', ok: true, ms: 40 },
    { type: 'file', offsetMs: 460, action: 'write', path: 'a.md' },
    { type: 'done', offsetMs: 2000, tokensIn: 100, tokensOut: 50 },
  ];
  const tp = window.UI.buildTracePanel(steps, { durationMs: 2000 });
  ck('轨迹面板结构', !!tp.querySelector('.trace-head'));
  const rows = tp.querySelectorAll('.trace-step');
  ck('步骤行数', rows.length === 6, `${rows.length} 行`);
  ck('含中文标签', tp.textContent.includes('调用工具') && tp.textContent.includes('产出文件'));
  ck('含耗时标注', tp.textContent.includes('+0.30s'));
  // 展开
  tp.querySelector('.trace-head').onclick();
  ck('可展开', tp.classList.contains('open'));

  console.log('\n【8】常用词');
  await window.UI.loadPhrases();
  const qp = window.document.getElementById('quickPhrases');
  ck('常用词容器存在', !!qp);
  ck('常用词已渲染', qp.children.length > 0, `${qp.children.length} 个按钮`);
  ck('含编辑入口', qp.textContent.includes('编辑'));

  console.log('\n【9】会话列表增强');
  const chatList = window.document.getElementById('chatList');
  ck('会话列表存在', !!chatList);

  console.log('\n【10】打开各面板');
  const panels = [
    ['回收站', () => window.Panels.openTrash()],
    ['设置', () => window.Panels.openSettings()],
    ['关于', () => window.Panels.openAbout()],
    ['远程控制', () => window.Panels.openRemote()],
    ['常用词', () => window.Panels.openPhrases()],
    ['参数', () => window.Panels.openParams()],
    ['统计', () => window.Panels.openStats()],
    ['知识库', () => window.Panels.openKB()],
    ['记忆', () => window.Panels.openMemory()],
    ['权限', () => window.Panels.openPerm()],
    ['导入导出', () => window.Panels.openIO()],
    ['身份外观', () => window.Panels.openIdentity()],
  ];
  for (const [name, fn] of panels) {
    try {
      await fn();
      await new Promise((r) => setTimeout(r, 350));
      const body = window.document.getElementById('drawerBody');
      const mask = window.document.getElementById('drawerMask');
      const visible = mask && !mask.classList.contains('hidden');
      ck(`打开${name}`, visible && body.children.length > 0, `${body?.children?.length} 节点`);
    } catch (e) {
      ck(`打开${name}`, false, e.message.slice(0, 60));
    }
  }

  console.log('\n【11】设置应用');
  window.Panels.applyUiSettings({ fontSize: 16, compact: true });
  ck('字号变量生效', window.document.documentElement.style.getPropertyValue('--user-font-size') === '16px');
  ck('紧凑模式类', window.document.body.classList.contains('compact'));
  window.Panels.applyUiSettings({ fontSize: 14, compact: false });

  console.log('\n【12】最终检查');
  ck('无未捕获错误', errors.length === 0, errors.slice(0, 2).join('; '));

  console.log('\n════════════════════════════');
  console.log(`  通过 ${pass} / 失败 ${fail}`);
  console.log('════════════════════════════\n');
  window.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试异常:', e);
  process.exit(1);
});
