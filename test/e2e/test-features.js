'use strict';
require('./_gate')({ need: 'model' });
// 端到端集成测试：新能力接入后的完整链路
const BASE = process.argv[2] || 'http://127.0.0.1:8787';

const j = async (m, p, b, raw) => {
  const o = { method: m, headers: {} };
  if (b !== undefined) {
    o.headers['Content-Type'] = 'application/json';
    o.body = JSON.stringify(b);
  }
  const r = await fetch(BASE + p, o);
  const t = await r.text();
  if (raw) return { status: r.status, text: t, headers: r.headers };
  try {
    return { status: r.status, data: JSON.parse(t) };
  } catch {
    return { status: r.status, data: t };
  }
};

const chat = async (chatId, configId, text, images = []) => {
  const t0 = Date.now();
  const r = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId, configId, text, images }),
  });
  if (!r.ok) return { ok: false, error: (await r.json().catch(() => ({}))).error, ms: Date.now() - t0 };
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
  return { ok: true, events: ev, ms: Date.now() - t0, text: ev.filter((e) => e.type === 'delta').map((e) => e.delta).join('') };
};

let pass = 0,
  fail = 0;
const ck = (n, c, x = '') => {
  c ? (pass++, console.log(`  ✓ ${n}${x ? '  ' + x : ''}`)) : (fail++, console.log(`  ✗ ${n}${x ? '  ' + x : ''}`));
};

(async () => {
  console.log(`\n目标: ${BASE}\n`);

  console.log('【1】参数调节');
  const cfgList = (await j('GET', '/api/configs')).data;
  const nexCfg = cfgList.configs.find((c) => c.model === 'nex-n2.6');
  ck('配置含新字段', nexCfg.contextBudget != null && nexCfg.reasoningEffort != null && !!nexCfg.features);

  const upd = await j('PUT', `/api/configs/${nexCfg.id}`, { temperature: 0.3, topP: 0.8, topK: 20, reasoningEffort: 'low' });
  ck('温度/采样/思考强度可保存', upd.data.config.temperature === 0.3 && upd.data.config.reasoningEffort === 'low');

  console.log('\n【2】长期记忆');
  const m1 = await j('POST', '/api/memory', { text: '用户的称呼是老张', tags: ['身份'] });
  ck('写入记忆', m1.data.ok && !!m1.data.item.id);
  const memList = await j('GET', '/api/memory');
  ck('记忆列表', memList.data.items.length > 0);
  const rec = await j('POST', '/api/memory/recall', { query: '老张' });
  ck('记忆检索', rec.data.items.length > 0, rec.data.items[0]?.text || '');

  console.log('\n【3】知识库 + 文档上传');
  const longDoc = Array.from({ length: 20 }, (_, i) => `第${i}条：公司报销流程要求提供发票原件，并在系统提交审批。`).join('\n\n');
  const docRes = await j('POST', '/api/kb', { name: '报销制度.md', text: longDoc });
  ck('文档入库', docRes.data.ok && docRes.data.doc.chunks > 1, `${docRes.data.doc?.chunks} 块`);
  const hits = await j('POST', '/api/kb/search', { query: '报销 发票' });
  ck('知识库检索', hits.data.hits.length > 0, hits.data.hits[0]?.docName || '');

  // 上传 txt
  const txtB64 = Buffer.from('上传测试文档内容：产品代号 Falcon，发布日期 2026 年。').toString('base64');
  const up = await j('POST', '/api/upload', { name: 'upload-test.txt', data: txtB64 });
  ck('文本文件上传入知识库', up.data.ok && up.data.kind === 'document' && up.data.doc, up.data.preview?.slice(0, 24) || '');

  console.log('\n【4】权限与工具');
  const perms0 = await j('GET', '/api/permissions');
  ck('默认总开关关闭', perms0.data.permissions.enabled === false);
  const tools0 = await j('GET', '/api/tools');
  ck('未开启时无工具暴露', tools0.data.tools.length === 0);

  const os = require('os');
  const path = require('path');
  const ws = path.join(os.tmpdir(), 'moss-e2e-' + Date.now());
  await j('PUT', '/api/permissions', { enabled: true, fs: { read: true, write: true, list: true, root: ws }, shell: { enabled: true } });
  const tools1 = await j('GET', '/api/tools');
  ck('开启后暴露工具', tools1.data.tools.length > 0, `${tools1.data.tools.length} 个`);

  const w = await j('POST', '/api/tools/call', { name: 'fs_write', args: { path: 'note.txt', content: 'hello e2e' } });
  ck('工具：写文件', w.data.ok, w.data.error || '');
  const rd = await j('POST', '/api/tools/call', { name: 'fs_read', args: { path: 'note.txt' } });
  ck('工具：读文件', rd.data.ok && rd.data.result.content === 'hello e2e');
  const sh = await j('POST', '/api/tools/call', { name: 'shell_exec', args: { command: 'echo e2e-ok' } });
  ck('工具：执行命令', sh.data.ok && sh.data.result.stdout.includes('e2e-ok'));
  const esc = await j('POST', '/api/tools/call', { name: 'fs_read', args: { path: '../../../../etc/passwd' } });
  ck('工具：路径穿越被拦', esc.data.ok === false);

  const audit = await j('GET', '/api/permissions/audit');
  ck('审计日志', audit.data.audit.length > 0, `${audit.data.audit.length} 条`);

  // 关闭工具，避免影响后续对话测试
  await j('PUT', '/api/permissions', { enabled: false });

  console.log('\n【5】上下文注入（记忆 + 知识库）');
  const nc = await j('POST', '/api/chats', {});
  const cid = nc.data.chat.id;
  const r1 = await chat(cid, nexCfg.id, '报销需要什么材料？简短回答。');
  const ctxEvents = r1.events.filter((e) => e.type === 'context');
  ck('注入上下文事件', ctxEvents.length > 0, ctxEvents.map((e) => `${e.kind}:${e.count ?? e.dropped}`).join(' '));
  ck('回答引用了知识库', /发票|报销/.test(r1.text), r1.text.slice(0, 40).replace(/\n/g, ' '));
  ck('返回 metrics', !!r1.events.find((e) => e.type === 'metrics'));

  console.log('\n【6】统计与速度');
  const st = await j('GET', '/api/stats');
  const s = st.data.stats;
  ck('请求计数增加', s.total.requests > 0, `${s.total.requests} 次`);
  ck('token 累计', s.tokens.total > 0, `in=${s.tokens.input} out=${s.tokens.output}`);
  ck('TTFT 记录', s.speed.ttftAvg > 0, `${s.speed.ttftAvg}ms`);
  ck('输出速度', s.speed.tokPerSec > 0, `${s.speed.tokPerSec} tok/s`);
  ck('按模型分组', Object.keys(s.byModel).length > 0, Object.keys(s.byModel).join(','));

  console.log('\n【7】配置导入导出');
  const exp = await j('GET', '/api/configs/export', undefined, true);
  let exported;
  try {
    exported = JSON.parse(exp.text);
  } catch {
    exported = null;
  }
  ck('导出配置', !!exported && Array.isArray(exported.configs) && exported.configs.length > 0, `${exported?.configs?.length} 个`);
  ck('导出默认脱敏 key', exported.configs.every((c) => c.apiKey === '__KEEP__' || c.apiKey === ''));

  const expWithKeys = await j('GET', '/api/configs/export?keys=1', undefined, true);
  const ek = JSON.parse(expWithKeys.text);
  ck('可选导出含 key', ek.configs.some((c) => c.apiKey && c.apiKey !== '__KEEP__'));

  const impCfg = {
    configs: [
      { name: '导入测试-A', baseUrl: 'https://api.mosi.cn', model: 'nex-n2.6', apiKey: '__KEEP__' },
      { name: '导入测试-B', baseUrl: 'https://example.com/v1', model: 'custom-model', apiKey: 'sk-fake' },
    ],
  };
  const imp = await j('POST', '/api/configs/import', impCfg);
  ck('导入配置', imp.data.ok, `新增 ${imp.data.added} / 合并 ${imp.data.merged}`);
  const after = await j('GET', '/api/configs');
  ck('导入后配置存在', after.data.configs.some((c) => c.name === '导入测试-B'));
  const kept = after.data.configs.find((c) => c.name === '导入测试-A');
  ck('__KEEP__ 保留原 key', !!kept?.apiKey && kept.apiKey.startsWith('sk-'));

  // 清理
  for (const c of after.data.configs.filter((x) => x.name.startsWith('导入测试'))) {
    await j('DELETE', `/api/configs/${c.id}`);
  }

  console.log('\n【8】回归：原有功能');
  const fresh = (await j('GET', '/api/configs')).data.configs.find((c) => c.model === 'nex-n2.6');
  const nc2 = await j('POST', '/api/chats', {});
  const r2 = await chat(nc2.data.chat.id, fresh.id, 'Reply exactly: OK');
  ck('基础对话仍正常', !r2.events.find((e) => e.type === 'error') && r2.text.length > 0, r2.text.slice(0, 20));
  const saved = await j('GET', `/api/chats/${nc2.data.chat.id}`);
  ck('持久化正常', saved.data.chat.messages.length >= 2, `${saved.data.chat.messages.length} 条`);

  console.log('\n════════════════════════════');
  console.log(`  通过 ${pass} / 失败 ${fail}`);
  console.log('════════════════════════════\n');

  // 清理测试数据
  try {
    require('fs').rmSync(ws, { recursive: true, force: true });
  } catch {}
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n测试异常:', e);
  process.exit(1);
});
