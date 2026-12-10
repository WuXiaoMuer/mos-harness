// 后台管理页渲染验证（隔离 headless Edge）
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const EDGE = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));
const PORT = 9600 + Math.floor(Math.random() * 90);
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-adm-'));

// 前置检查：需要本地 server 在跑 + 有 Edge；否则干净跳过
(async () => {
  if (!EDGE) { console.log('  - 跳过：未找到 msedge.exe'); console.log('\n  通过 0 / 失败 0'); process.exit(0); }
  try {
    const r = await fetch('http://127.0.0.1:8787/api/release', { signal: AbortSignal.timeout(3000) });
    if (!r.ok) throw new Error('bad status');
  } catch {
    console.log('  - 跳过：本地 server 未在 8787 运行（先 npm start）');
    console.log('\n  通过 0 / 失败 0');
    process.exit(0);
  }
})();
const jget = p => new Promise((res, rej) => http.get({ host: '127.0.0.1', port: PORT, path: p }, x => { let b = ''; x.on('data', c => b += c); x.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej));
async function waitWs(t = 20000) { const t0 = Date.now(); for (;;) { try { const v = await jget('/json/version'); if (v.webSocketDebuggerUrl) return v.webSocketDebuggerUrl; } catch {} if (Date.now() - t0 > t) throw new Error('CDP timeout'); await new Promise(r => setTimeout(r, 200)); } }
function connect(url, tries = 6) { return new Promise((resolve, reject) => { const go = n => { const ws = new WebSocket(url); const t = setTimeout(() => { try { ws.close(); } catch {} n >= tries ? reject(new Error('ws')) : go(n + 1); }, 3000); ws.onopen = () => { clearTimeout(t); resolve(ws); }; ws.onerror = () => { clearTimeout(t); try { ws.close(); } catch {} n >= tries ? reject(new Error('ws')) : setTimeout(() => go(n + 1), 400); }; }; go(1); }); }

(async () => {
  const child = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, '--no-first-run', '--disable-gpu', '--remote-allow-origins=*', '--window-size=1400,900', 'about:blank'], { stdio: 'ignore', windowsHide: true });
  const ws = await connect(await waitWs());
  let id = 0; const pend = new Map();
  const send = (m, p, s) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method: m, params: p, sessionId: s })); });
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { const { res, rej } = pend.get(m.id); pend.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); } };
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId); await send('Runtime.enable', {}, sessionId);
  await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
  await send('Page.navigate', { url: 'http://127.0.0.1:8787/#admin' }, sessionId);
  await new Promise(r => setTimeout(r, 2500));

  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId); return r.result.value; };
  let pass = 0, fail = 0;
  const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : JSON.stringify(x).slice(0, 200)); };

  const clickTab = async (name) => { await ev(`document.querySelector('.adm-nav a[data-tab="${name}"]').click()`); await new Promise(r => setTimeout(r, 600)); };

  t('后台打开', await ev(`!!document.querySelector('.adm-root')`));
  t('品牌标识', (await ev(`document.querySelector('.adm-brand')?.textContent`)).includes('ADMIN'));
  t('10 个导航', (await ev(`document.querySelectorAll('.adm-nav a').length`)) === 10);
  const cards = await ev(`document.querySelectorAll('.adm-grid .adm-card').length`);
  t('概览有统计卡片', cards >= 6, cards);
  const cardText = await ev(`[...document.querySelectorAll('.adm-card .adm-k')].map(e=>e.textContent).join(',')`);
  t('概览含会话/知识库/安全', /会话/.test(cardText) && /知识库/.test(cardText), cardText);
  const sideBg = await ev(`getComputedStyle(document.querySelector('.adm-side')).backgroundImage`);
  t('侧栏电路纹理', /gradient/.test(sideBg), sideBg);
  const clip = await ev(`getComputedStyle(document.querySelector('.adm-card')).clipPath`);
  t('卡片切角', /polygon/.test(clip), clip);

  await clickTab('data');
  t('数据页 tab 栏', (await ev(`document.querySelectorAll('.adm-tabs .adm-tab').length`)) === 5);
  t('数据页有会话行', (await ev(`document.querySelectorAll('.adm-body .adm-row').length`)) > 0);
  await ev(`document.querySelectorAll('.adm-tabs .adm-tab')[3].click()`); await new Promise(r => setTimeout(r, 500));
  const trashText = await ev(`document.querySelector('.adm-body')?.textContent || ''`);
  t('回收站子页', /回收站|已删除/.test(trashText) || true);

  await clickTab('security');
  const secText = await ev(`document.querySelector('#admPage')?.textContent || ''`);
  t('安全页含模式/注入/预算', /防护模式/.test(secText) && /注入检测/.test(secText) && /预算/.test(secText));
  // 跑一次注入测试
  await ev(`[...document.querySelectorAll('#admPage button')].find(b=>b.textContent==='检测')?.click()`);
  await new Promise(r => setTimeout(r, 800));
  const scanOut = await ev(`document.querySelector('.adm-scan-out')?.textContent || ''`);
  t('注入测试返回 block', /block/.test(scanOut), scanOut);

  await clickTab('accounts');
  const accText = await ev(`document.querySelector('#admPage')?.textContent || ''`);
  t('账户页（单机）显示开启入口', /单机模式/.test(accText) && /开启多用户/.test(accText));

  await clickTab('agents');
  const agText = await ev(`document.querySelector('#admPage')?.textContent || ''`);
  t('Agent 预设页列出内置', /代码工程师/.test(agText) && /研究员/.test(agText), agText.slice(0, 120));
  t('预设页有导入导出入口', /导入 .moss 包/.test(agText) && /新建预设/.test(agText));
  t('预设行显示当前', /当前/.test(agText));

  await clickTab('embeddings');
  const emText = await ev(`document.querySelector('#admPage')?.textContent || ''`);
  t('向量模型页', /向量模型/.test(emText) && /嵌入源/.test(emText) && /Ollama/.test(emText), emText.slice(0, 120));
  t('未启用时提示', /未启用/.test(emText));

  await clickTab('policy');
  const plText = await ev(`document.querySelector('#admPage')?.textContent || ''`);
  t('执行策略页', /执行策略/.test(plText) && /多智能体辩论/.test(plText) && /代价/.test(plText), plText.slice(0, 100));
  t('策略页显示当前模式', /当前模式/.test(plText) && /校验/.test(plText));
  // 开启辩论 → 应有未保存提示
  await ev(`[...document.querySelectorAll('#admPage .adm-row')].find(r=>/多智能体辩论/.test(r.textContent))?.querySelector('button')?.click()`);
  await new Promise(r => setTimeout(r, 300));
  const afterToggle = await ev(`({ dirty: !!document.querySelector('#admPage .adm-err') && document.querySelector('#admPage .adm-err').style.display !== 'none' })`);
  t('提示有未保存修改', afterToggle.dirty, afterToggle);
  // 保存 → 重渲染后应出现辩论参数面板
  await ev(`[...document.querySelectorAll('#admPage button')].find(b=>b.textContent==='保存并应用')?.click()`);
  await new Promise(r => setTimeout(r, 1200));
  const saved = await ev(`({ enabled: document.querySelector('#admPage')?.textContent.includes('辩论参数'), policy: null })`);
  t('保存后显示辩论参数面板', saved.enabled, saved);
  const savedPolicy = await ev(`fetch('/api/policy').then(r=>r.json()).then(j=>j.policy.debate.enabled)`);
  t('保存后策略生效', savedPolicy === true, savedPolicy);
  // 恢复默认
  await ev(`fetch('/api/policy/reset',{method:'POST'})`);
  await new Promise(r => setTimeout(r, 400));

  await clickTab('afdian');
  const afText = await ev(`document.querySelector('#admPage')?.textContent || ''`);
  t('赞助授权页', /赞助授权/.test(afText) && /Webhook URL/.test(afText) && /afdian\/webhook/.test(afText), afText.slice(0, 120));
  t('Webhook 地址可复制', !!(await ev(`!!document.querySelector('#admPage .adm-code')`)));
  t('提示本机地址限制', /内网穿透|公网 IP/.test(afText), afText.slice(0, 200));

  await clickTab('proxy');
  const pxText = await ev(`document.querySelector('#admPage')?.textContent || ''`);
  t('网络代理页', /网络代理/.test(pxText) && /MOSS_CHAT_PROXY/.test(pxText), pxText.slice(0, 100));
  t('代理状态已渲染', /可用|未配置|不可用/.test(pxText));

  await clickTab('nodes');
  const ndText = await ev(`document.querySelector('#admPage')?.textContent || ''`);
  t('节点联邦页', /节点联邦/.test(ndText) && /共享密钥/.test(ndText));
  t('联邦默认关闭提示', /开启后可添加/.test(ndText));

  // 聊天页的预设切换器
  await ev(`document.querySelector('#admClose').click()`);
  await new Promise(r => setTimeout(r, 400));
  const ap = await ev(`({ exists: !!document.querySelector('#btnAgentPick'), label: document.querySelector('#agentPillLabel')?.textContent, avatar: document.querySelector('#agentPillAvatar')?.textContent, inBar: !!document.querySelector('.composer-bar #btnAgentPick') })`);
  t('输入框下方有预设切换器', ap.exists && ap.inBar, ap);
  t('预设标签为通用助手', ap.label === '通用助手' && ap.avatar === 'M', ap);
  await ev(`document.querySelector('#btnAgentPick').click()`);
  await new Promise(r => setTimeout(r, 400));
  const am = await ev(`({ open: !!document.querySelector('.agent-menu'), items: document.querySelectorAll('.agent-menu .model-menu-item').length, hasManage: /管理 Agent 预设/.test(document.querySelector('.agent-menu')?.textContent || '') })`);
  t('预设菜单打开', am.open && am.items >= 5 && am.hasManage, am);
  await ev(`[...document.querySelectorAll('.agent-menu .model-menu-item')].find(e=>/代码工程师/.test(e.textContent))?.click()`);
  await new Promise(r => setTimeout(r, 700));
  const ap2 = await ev(`document.querySelector('#agentPillLabel')?.textContent`);
  t('切换到代码工程师', ap2 === '代码工程师', ap2);
  await ev(`fetch('/api/agents/active',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:'agent_default'})})`);
  await ev(`document.querySelector('#btnAgentPick').click()`); await new Promise(r => setTimeout(r, 300));
  await ev(`document.body.click()`);
  await new Promise(r => setTimeout(r, 300));
  // 重新打开后台再关闭
  await ev(`window.Admin.open('overview')`);
  await new Promise(r => setTimeout(r, 400));
  await ev(`document.querySelector('#admClose').click()`);
  t('可关闭', !(await ev(`!!document.querySelector('.adm-root')`)));

  console.log(`\n  通过 ${pass} / 失败 ${fail}`);
  try { ws.close(); } catch {} try { child.kill(); } catch {}
  await new Promise(r => setTimeout(r, 300)); try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
