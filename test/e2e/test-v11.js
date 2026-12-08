'use strict';
require('./_gate')({ need: 'model' });
// v1.1 新功能集成测试：轨迹/进度/回收站/常用词/设置/远程/文件/向量检索
const BASE = process.argv[2] || 'http://127.0.0.1:8787';

const j = async (m, p, b) => {
  const o = { method: m, headers: {} };
  if (b !== undefined) {
    o.headers['Content-Type'] = 'application/json';
    o.body = JSON.stringify(b);
  }
  const r = await fetch(BASE + p, o);
  const t = await r.text();
  try {
    return { status: r.status, data: JSON.parse(t) };
  } catch {
    return { status: r.status, data: t };
  }
};

const chat = async (chatId, configId, text) => {
  const r = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId, configId, text }),
  });
  if (!r.ok) return { ok: false, error: (await r.json().catch(() => ({}))).error };
  const rd = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const ev = [];
  for (;;) {
    const { value, done } = await rd.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const l = buf.slice(0, i).trim();
      buf = buf.slice(i + 2);
      if (l.startsWith('data:')) {
        try {
          ev.push(JSON.parse(l.slice(5).trim()));
        } catch {}
      }
    }
  }
  return { ok: true, events: ev };
};

let pass = 0;
let fail = 0;
const ck = (n, c, x = '') => {
  c ? (pass++, console.log(`  ✓ ${n}${x ? '  ' + x : ''}`)) : (fail++, console.log(`  ✗ ${n}${x ? '  ' + x : ''}`));
};

(async () => {
  console.log(`\n目标: ${BASE}\n`);

  const cfgs = (await j('GET', '/api/configs')).data;
  const nex = cfgs.configs.find((c) => c.model === 'nex-n2.6');

  console.log('【1】设置与常用词');
  const s0 = await j('GET', '/api/settings');
  ck('读取设置', s0.data.ok && s0.data.settings.ui.fontSize > 0);
  const s1 = await j('PUT', '/api/settings', { ui: { fontSize: 16, compact: true } });
  ck('更新设置', s1.data.settings.ui.fontSize === 16 && s1.data.settings.ui.compact === true);
  await j('PUT', '/api/settings', { ui: { fontSize: 14, compact: false } });

  const p0 = await j('GET', '/api/phrases');
  ck('读取常用词', p0.data.ok && p0.data.phrases.length > 0, `${p0.data.phrases.length} 条`);
  const p1 = await j('PUT', '/api/phrases', { phrases: ['测试词A', '测试词B'] });
  ck('保存常用词', p1.data.phrases.length === 2);
  await j('PUT', '/api/phrases', { phrases: p0.data.phrases });

  console.log('\n【2】回收站');
  const nc = await j('POST', '/api/chats', {});
  const tid = nc.data.chat.id;
  await j('PATCH', `/api/chats/${tid}`, { title: '回收站测试会话' });
  const del = await j('DELETE', `/api/chats/${tid}`);
  ck('软删除成功', del.data.ok && del.data.trashed);
  const gone = await j('GET', `/api/chats/${tid}`);
  ck('会话已移出主列表', gone.status === 404);
  const tr = await j('GET', '/api/trash');
  ck('出现在回收站', tr.data.items.some((x) => x.id === tid));
  const rs = await j('POST', `/api/trash/${tid}/restore`, {});
  ck('可恢复', rs.data.ok && rs.data.chat.id === tid);
  const back = await j('GET', `/api/chats/${tid}`);
  ck('恢复后可见', back.status === 200);
  // 清理
  await j('DELETE', `/api/chats/${tid}?hard=1`);

  console.log('\n【3】会话置顶与未读');
  const nc2 = await j('POST', '/api/chats', {});
  const cid2 = nc2.data.chat.id;
  await j('PATCH', `/api/chats/${cid2}`, { pinned: true });
  const list2 = await j('GET', '/api/chats');
  const pinned = list2.data.chats.find((c) => c.id === cid2);
  ck('置顶标记', pinned?.pinned === true);
  ck('置顶排在最前', list2.data.chats[0].id === cid2);
  await j('PATCH', `/api/chats/${cid2}`, { pinned: false });

  console.log('\n【4】任务轨迹与进度事件');
  const nc3 = await j('POST', '/api/chats', {});
  const cid3 = nc3.data.chat.id;
  const r1 = await chat(cid3, nex.id, '只回复一个词：OK');
  const hasTraceStart = r1.events.some((e) => e.type === 'trace_start');
  const traces = r1.events.filter((e) => e.type === 'trace');
  const progresses = r1.events.filter((e) => e.type === 'progress');
  const traceEnd = r1.events.find((e) => e.type === 'trace_end');
  ck('trace_start 事件', hasTraceStart);
  ck('轨迹步骤推送', traces.length >= 2, `${traces.length} 步`);
  ck('进度事件推送', progresses.length >= 2, `${progresses.length} 次`);
  ck('最终 100%', progresses.some((p) => p.percent === 100));
  ck('trace_end 摘要', !!traceEnd && traceEnd.summary.durationMs >= 0);

  const tasks = await j('GET', `/api/chats/${cid3}/tasks`);
  ck('轨迹已持久化', tasks.data.ok && tasks.data.tasks.length > 0, `${tasks.data.tasks?.length} 个`);

  console.log('\n【5】工具调用 + 产出文件');
  // 确保权限开启
  const os = require('os');
  const path = require('path');
  const nodeFsEarly = require('fs');
  const ws = path.join(os.tmpdir(), 'moss-v11-' + Date.now());
  nodeFsEarly.mkdirSync(ws, { recursive: true }); // 必须真实存在
  await j('PUT', '/api/permissions', {
    enabled: true,
    fs: { read: true, write: true, list: true, root: ws },
  });
  // 验证权限已生效
  const permCheck = await j('POST', '/api/tools/call', { name: 'fs_list', args: { path: '.' } });
  ck('工具权限生效', permCheck.data.ok === true, permCheck.data.error || '');

  const nc4 = await j('POST', '/api/chats', {});
  const cid4 = nc4.data.chat.id;
  const r2 = await chat(cid4, nex.id, '在工作目录创建 report.md，内容写「测试报告」，然后告诉我完成了。');
  const toolResults = r2.events.filter((e) => e.type === 'tool_result');
  ck('触发了工具调用', toolResults.length > 0, `${toolResults.length} 次`);
  const okTool = toolResults.find((t) => t.ok && t.name === 'fs_write');
  ck('工具执行成功', !!okTool, okTool ? `${okTool.name} ${okTool.ms}ms` : toolResults.map((t) => t.error).join(';'));
  const fileEvents = r2.events.filter((e) => e.type === 'trace' && e.step?.type === 'file');
  ck('登记产出文件', fileEvents.length > 0, fileEvents[0]?.step?.path || '');
  // 工具结果里也带了 files 字段
  const withFiles = toolResults.find((t) => Array.isArray(t.files) && t.files.length);
  ck('工具结果含 files', !!withFiles);

  // 验证文件真的存在
  const nodeFs = require('fs');
  const produced = path.join(ws, 'report.md');
  const exists = nodeFs.existsSync(produced);
  ck('文件真实存在', exists, produced);

  if (exists) {
    const rd = await j('POST', '/api/file/read', { path: 'report.md' });
    ck('可通过 API 读回', rd.data.ok && rd.data.content.includes('测试报告'));
  }

  console.log('\n【6】向量检索（混合模式）');
  const docsText = [
    '# 报销制度\n\n员工报销需要提供发票原件，并在系统提交审批流程。差旅费按标准限额报销。',
    '# 请假流程\n\n年假需提前三个工作日申请，病假需提供医院证明。',
    '# 代码规范\n\n所有提交必须通过 lint 检查，函数命名使用驼峰式。',
  ].join('\n\n');
  const addDoc = await j('POST', '/api/kb', { name: 'v11-test.md', text: docsText });
  ck('文档入库', addDoc.data.ok, `${addDoc.data.doc?.chunks} 块`);

  const searchK = await j('POST', '/api/kb/search', { query: '发票 报销', limit: 3 });
  ck('关键词检索命中', searchK.data.hits.length > 0, searchK.data.hits[0]?.docName);
  const top1 = searchK.data.hits[0]?.text || '';
  ck('命中正确文档', top1.includes('发票'));

  // 语义相近但字面不同的查询（靠同义词扩展）
  const searchV = await j('POST', '/api/kb/search', { query: '出差费用怎么报', limit: 3 });
  ck('同义扩展检索有结果', searchV.data.hits.length > 0, searchV.data.hits[0]?.score);
  ck('命中文档正确', (searchV.data.hits[0]?.text || '').includes('发票'));

  const hybridHit = searchK.data.hits[0];
  ck('返回向量/关键词分项', hybridHit.vecScore !== undefined || hybridHit.kwScore !== undefined);

  console.log('\n【7】远程控制');
  const r0 = await j('GET', '/api/remote');
  ck('远程状态可读', r0.data.ok && r0.data.remote.port === 8787);
  // 未开启时应拒绝
  const ping0 = await j('GET', '/api/remote/ping');
  ck('未开启时拒绝', ping0.status === 403);

  await j('PUT', '/api/remote', { enabled: true, generateToken: true });
  const st2 = await j('GET', '/api/settings');
  const token = st2.data.settings.remote.token;
  ck('生成 token', !!token, token ? token.slice(0, 8) + '...' : '');

  const pingOk = await fetch(BASE + '/api/remote/ping', { headers: { 'X-Remote-Token': token } });
  ck('带 token 可访问', pingOk.status === 200);
  const pingBad = await fetch(BASE + '/api/remote/ping', { headers: { 'X-Remote-Token': 'wrong' } });
  ck('错误 token 被拒', pingBad.status === 401);

  const toolViaRemote = await fetch(BASE + '/api/remote/tool', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Remote-Token': token },
    body: JSON.stringify({ name: 'fs_list', args: { path: '.' } }),
  });
  const tj = await toolViaRemote.json();
  ck('远程调用工具', tj.ok === true, tj.error || '');

  await j('PUT', '/api/remote', { enabled: false });

  console.log('\n【8】回归');
  const nc5 = await j('POST', '/api/chats', {});
  const r3 = await chat(nc5.data.chat.id, nex.id, 'Reply: OK');
  ck('基础对话正常', !r3.events.find((e) => e.type === 'error'));

  console.log('\n════════════════════════════');
  console.log(`  通过 ${pass} / 失败 ${fail}`);
  console.log('════════════════════════════\n');

  // 清理
  try {
    nodeFs.rmSync(ws, { recursive: true, force: true });
  } catch {}
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n测试异常:', e);
  process.exit(1);
});
