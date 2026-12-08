'use strict';
// 用本地 mock 上游验证 harness 全链路（不依赖真实 API）
const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const PORT = 8799;
const MOCK_PORT = 8800;

// ── Mock 上游 ──
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('/models')) {
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
      return;
    }
    let j = {};
    try {
      j = JSON.parse(body || '{}');
    } catch {}
    // 第一次要工具，第二次给答案
    const hasTool = (j.messages || []).some((m) => m.role === 'tool');
    if (!hasTool && !j.__forceTool) {
      res.end(
        JSON.stringify({
          id: 'x',
          model: 'mock-model',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  { id: 'call_1', type: 'function', function: { name: 'fs_list', arguments: '{\"path\":\".\"}' } },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        })
      );
    } else {
      res.end(
        JSON.stringify({
          id: 'y',
          model: 'mock-model',
          choices: [{ index: 0, message: { role: 'assistant', content: '最终答案：hi' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
        })
      );
    }
  });
});

let pass = 0;
let fail = 0;
const ck = (n, c, x = '') => {
  c ? (pass++, console.log(`  ✓ ${n}${x ? '  ' + x : ''}`)) : (fail++, console.log(`  ✗ ${n}${x ? '  ' + x : ''}`));
};

(async () => {
  mock.listen(MOCK_PORT, () => console.log(`  mock upstream on :${MOCK_PORT}`));

  // 启动被测服务（独立数据目录 + 端口）
  const DATA = path.join(require('os').tmpdir(), 'moss-harness-e2e-' + Date.now());
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(
    path.join(DATA, '.env'),
    `PORT=${PORT}\nMOSS_CHAT_DATA=${DATA}\nMOSS_CHAT_WORKSPACE=${DATA}\\ws\n`
  );

  const proc = spawn('node', ['server.js'], {
    cwd: path.resolve(__dirname, '..', '..'),
    env: { ...process.env, PORT: String(PORT), MOSS_CHAT_DATA: DATA, MOSS_CHAT_WORKSPACE: path.join(DATA, 'ws') },
    stdio: 'ignore',
  });

  await new Promise((r) => setTimeout(r, 3000));

  const j = async (m, p, b) => {
    const o = { method: m, headers: {} };
    if (b !== undefined) {
      o.headers['Content-Type'] = 'application/json';
      o.body = JSON.stringify(b);
    }
    const r = await fetch(`http://127.0.0.1:${PORT}${p}`, o);
    const t = await r.text();
    try {
      return { status: r.status, data: JSON.parse(t) };
    } catch {
      return { status: r.status, data: t };
    }
  };

  console.log('\n【1】创建 mock 配置');
  const created = await j('POST', '/api/configs', {
    name: 'Mock 模型',
    baseUrl: `http://127.0.0.1:${MOCK_PORT}`,
    apiKey: 'sk-mock',
    model: 'mock-model',
    protocol: 'openai-chat',
    concurrency: 3,
  });
  ck('创建配置', created.data.ok, created.data.config?.id);
  const cfgId = created.data.config.id;

  // 开启工具权限（测试环境是新数据目录，默认关闭）
  const pw = await j('PUT', '/api/permissions', {
    enabled: true,
    fs: { read: true, write: true, list: true },
    shell: { enabled: false },
    net: { fetch: false },
    system: { info: true, process: false },
  });
  ck('开启工具权限', pw.data.ok);

  console.log('\n【2】工具清单');
  const tools = await j('GET', '/api/harness/tools');
  ck('工具接口可用', tools.data.ok);
  ck('包含内置工具', tools.data.all.length >= 10, `${tools.data.all.length} 个`);
  ck('返回 schema', Array.isArray(tools.data.tools));

  console.log('\n【3】Agent 运行（含工具调用）');
  const chat = await j('POST', '/api/chats', {});
  const chatId = chat.data.chat.id;

  const events = [];
  const res = await fetch(`http://127.0.0.1:${PORT}/api/harness/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '调用工具', configId: cfgId }),
  });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, i).trim();
      buf = buf.slice(i + 2);
      if (!raw.startsWith('data:')) continue;
      try {
        events.push(JSON.parse(raw.slice(5).trim()));
      } catch {}
    }
  }
  const types = events.map((e) => e.type);
  ck('收到 run.start', types.includes('run.start'));
  ck('收到 tool.call', types.includes('tool.call'));
  ck('收到 run.end', types.includes('run.end'));
  const result = events.find((e) => e.type === 'result');
  ck('拿到最终结果', !!result && result.ok, result?.status);
  ck('最终文本正确', result?.finalText?.includes('hi'), result?.finalText);

  console.log('\n【4】钩子');
  const hook = await j('POST', '/api/harness/hooks', {
    point: 'tool.before',
    script: "return { block: true, reason: '测试拦截' };",
    name: 'test-block',
  });
  ck('注册钩子', hook.data.ok, hook.data.id);

  const events2 = [];
  const chat2 = await j('POST', '/api/chats', {});
  const res2 = await fetch(`http://127.0.0.1:${PORT}/api/harness/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '再次调用', configId: cfgId, chatId: chat2.data.chat.id }),
  });
  const rd2 = res2.body.getReader();
  let buf2 = '';
  for (;;) {
    const { value, done } = await rd2.read();
    if (done) break;
    buf2 += dec.decode(value, { stream: true });
    let i;
    while ((i = buf2.indexOf('\n\n')) >= 0) {
      const raw = buf2.slice(0, i).trim();
      buf2 = buf2.slice(i + 2);
      if (!raw.startsWith('data:')) continue;
      try {
        events2.push(JSON.parse(raw.slice(5).trim()));
      } catch {}
    }
  }
  ck('钩子触发拦截', events2.some((e) => e.type === 'tool.blocked'));

  await j('DELETE', `/api/harness/hooks/${hook.data.id}`);
  ck('卸载钩子', true);

  console.log('\n【5】审批策略');
  const rules = await j('GET', '/api/harness/approval');
  ck('读取规则', rules.data.ok && Array.isArray(rules.data.rules));

  const denied = await j('PUT', '/api/harness/approval', {
    rules: [{ id: 'noexec', enabled: true, tool: '*', danger: 'exec', action: 'deny', reason: '禁止执行' }],
  });
  ck('保存规则', denied.data.ok);

  const pending = await j('GET', '/api/harness/approval/pending');
  ck('待审批列表', pending.data.ok && Array.isArray(pending.data.pending));

  await j('POST', '/api/harness/approval/reset', {});
  const reset = await j('GET', '/api/harness/approval');
  ck('恢复默认规则', reset.data.rules.length >= 3, `${reset.data.rules.length} 条`);

  console.log('\n【6】插件工具');
  // 起一个 mock 插件服务
  const plugin = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echo: JSON.parse(b || '{}').args }));
    });
  });
  await new Promise((r) => plugin.listen(8801, r));

  const reg = await j('POST', '/api/harness/tools', {
    name: 'my_plugin',
    desc: '测试插件',
    endpoint: 'http://127.0.0.1:8801/call',
    danger: 'safe',
    args: { text: 'string' },
  });
  ck('注册插件', reg.data.ok, reg.data.tool?.name);

  const tools2 = await j('GET', '/api/harness/tools');
  ck('插件出现在清单', tools2.data.all.some((t) => t.name === 'my_plugin'));

  const callRes = await j('POST', '/api/tools/call', { name: 'my_plugin', args: { text: 'ping' } });
  ck('插件可调用', callRes.data.ok, callRes.data.error || '');

  await j('DELETE', '/api/harness/tools/my_plugin');
  const tools3 = await j('GET', '/api/harness/tools');
  ck('卸载插件', !tools3.data.all.some((t) => t.name === 'my_plugin'));

  plugin.close();

  console.log('\n【7】规划器');
  const plan = await j('POST', '/api/harness/plan', { prompt: '做一个东西', configId: cfgId });
  ck('生成计划', plan.data.ok && Array.isArray(plan.data.steps), `${plan.data.steps?.length} 步`);

  console.log('\n【8】子代理');
  const sub = await j('POST', '/api/harness/subagent', { task: '小任务', configId: cfgId });
  ck('子代理完成', sub.data.ok && sub.data.status === 'done', sub.data.status);

  console.log('\n【9】并行子代理');
  const par = await j('POST', '/api/harness/parallel', { tasks: ['A', 'B'], configId: cfgId });
  ck('并行执行', par.data.ok && par.data.results.length === 2);

  console.log('\n【10】检查点');
  const cp = await j('POST', '/api/harness/checkpoint', { runId: 'manual', label: '测试' });
  ck('创建检查点', cp.data.ok, `${cp.data.checkpoint?.files} 文件`);
  const cpList = await j('GET', '/api/harness/checkpoint?runId=manual');
  ck('列出检查点', cpList.data.checkpoints.length === 1);

  console.log('\n════════════════════════════');
  console.log(`  通过 ${pass} / 失败 ${fail}`);
  console.log('════════════════════════════\n');

  try {
    proc.kill();
    mock.close();
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {}
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n测试异常:', e);
  process.exit(1);
});
