'use strict';
require('./_gate')({ need: 'jsdom' });
// 用 jsdom 验证前端脚本在真实 DOM 中能否正常加载与运行
const { JSDOM } = require('jsdom');
const http = require('http');

const BASE = 'http://127.0.0.1:8787';

function get(pathname) {
  return new Promise((resolve, reject) => {
    http
      .get(BASE + pathname, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => resolve(d));
      })
      .on('error', reject);
  });
}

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

  // 让 fetch 指向真实服务
  window.fetch = (url, opt) => fetch(String(url).startsWith('http') ? url : BASE + url, opt);
  window.alert = (m) => console.log('    [alert]', String(m).slice(0, 80));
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
  try {
    window.eval(await get('/app.js'));
    ck('app.js 执行无异常', true);
  } catch (e) {
    ck('app.js 执行无异常', false, e.message.slice(0, 90));
  }

  try {
    const panelsJs = await get('/panels.js');
    window.eval(panelsJs);
    ck('panels.js 执行无异常', true);
  } catch (e) {
    ck('panels.js 执行无异常', false, e.message);
  }

  ck('无未捕获错误', errors.length === 0, errors.join('; ').slice(0, 100));

  console.log('\n【2】DOM 元素绑定');
  const $ = (id) => window.document.getElementById(id);
  for (const id of ['btnParams', 'btnIO', 'btnManage', 'configSelect', 'chatList', 'input', 'btnSend']) {
    ck(`#${id} 存在`, !!$(id));
  }

  const tabs = window.document.querySelectorAll('.side-tab');
  ck('侧栏标签 5 个', tabs.length === 5, `${tabs.length} 个`);

  console.log('\n【3】Panels 全局导出');
  ck('window.Panels 存在', !!window.Panels);
  if (window.Panels) {
    for (const fn of ['openParams', 'openStats', 'openKB', 'openMemory', 'openPerm', 'openIO', 'uploadFiles']) {
      ck(`Panels.${fn}`, typeof window.Panels[fn] === 'function');
    }
  }

  // 等待 app.js 初始化完成
  await new Promise((r) => setTimeout(r, 1200));

  const sel = $('configSelect');
  ck('配置下拉已填充', sel && sel.options.length > 0, `${sel?.options?.length} 个选项`);

  console.log('\n【4】打开各面板（真实 API 调用）');
  const open = async (name, fn) => {
    try {
      await fn();
      await new Promise((r) => setTimeout(r, 400)); // 等待异步渲染完成
      const mask = $('drawerMask');
      const body = $('drawerBody');
      const visible = mask && !mask.classList.contains('hidden');
      const hasContent = body && body.children.length > 0;
      ck(`打开${name}`, visible && hasContent, `${body?.children?.length} 个节点`);
    } catch (e) {
      ck(`打开${name}`, false, e.message.slice(0, 70));
    }
  };

  await open('统计面板', () => window.Panels.openStats());
  await open('知识库', () => window.Panels.openKB());
  await open('记忆', () => window.Panels.openMemory());
  await open('权限', () => window.Panels.openPerm());
  await open('导入导出', () => window.Panels.openIO());

  // 参数面板需要 configId
  const cfgs = await (await fetch(BASE + '/api/configs')).json();
  await open('参数面板', () => window.Panels.openParams(cfgs.configs[0].id));

  console.log('\n【5】面板交互');
  // 关闭抽屉（drawer.close 是内部 API，按钮绑定在 DOMContentLoaded 里）
  window.Panels.drawer.close();
  ck('抽屉可关闭', $('drawerMask').classList.contains('hidden'));

  // 统计面板内容检查
  await window.Panels.openStats();
  await new Promise((r) => setTimeout(r, 400));
  const statCards = $('drawerBody').querySelectorAll('.stat-card');
  ck('统计卡片渲染', statCards.length >= 4, `${statCards.length} 张`);

  // 参数面板滑块
  await window.Panels.openParams(cfgs.configs[0].id);
  await new Promise((r) => setTimeout(r, 300));
  const sliders = $('drawerBody').querySelectorAll('input[type=range]');
  ck('参数滑块渲染', sliders.length >= 4, `${sliders.length} 个`);

  // 切标签
  const drawerTabs = $('drawerTabs').querySelectorAll('.drawer-tab');
  ck('抽屉标签渲染', drawerTabs.length >= 3, `${drawerTabs.length} 个`);

  // 点击第二个标签，确认内容切换
  if (drawerTabs.length > 1) {
    const before = $('drawerBody').innerHTML.length;
    drawerTabs[1].dispatchEvent(new window.Event('click'));
    await new Promise((r) => setTimeout(r, 300));
    ck('标签切换有响应', drawerTabs[1].classList.contains('active'));
  }

  console.log('\n【6】最终错误检查');
  ck('全程无未捕获错误', errors.length === 0, errors.slice(0, 2).join('; '));

  console.log('\n════════════════════════════');
  console.log(`  通过 ${pass} / 失败 ${fail}`);
  console.log('════════════════════════════\n');
  window.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试异常:', e);
  process.exit(1);
});
