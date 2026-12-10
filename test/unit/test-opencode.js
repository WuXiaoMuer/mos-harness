'use strict';
// OpenCode 协议适配器测试
// 重点：事件映射正确、prompt 压缩合理、失败处理、二进制探测
const path = require('path');
const oc = require('../../lib/opencode');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 200); } catch { return String(x); } })()); };

console.log('【1】二进制探测');
const bin = oc.findBinary();
t('能返回路径或命令名', typeof bin === 'string' && bin.length > 0, bin);
t('available() 返回布尔', typeof oc.available() === 'boolean');

console.log('\n【2】prompt 压缩');
const one = oc.buildPrompt([{ role: 'user', content: '你好' }]);
t('单条消息直接返回原文', one === '你好', one);

const multi = oc.buildPrompt([
  { role: 'system', content: '你是助手' },
  { role: 'user', content: '第一问' },
  { role: 'assistant', content: '第一答' },
  { role: 'user', content: '第二问' },
]);
t('多条消息含历史', multi.includes('第一问') && multi.includes('第一答'), multi.slice(0, 120));
t('最后一条是当前问题', multi.includes('当前问题') && multi.includes('第二问'));
t('带角色标记', multi.includes('[用户]') && multi.includes('[助手]'), multi.slice(0, 80));

const empty = oc.buildPrompt([]);
t('空数组返回空串', empty === '', empty);

const arr = oc.buildPrompt([{ role: 'user', content: [{ type: 'text', text: '数组内容' }] }]);
t('支持 content 数组', arr === '数组内容', arr);

const multiPart = oc.buildPrompt([{ role: 'user', content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] }]);
t('多段内容合并', multiPart === 'A\nB', multiPart);

console.log('\n【3】真实调用（若已安装）');
(async () => {
  if (!oc.available()) {
    console.log('  - 未安装 opencode，跳过真实调用测试');
  } else {
    // 测试 1：基本对话 + 流式回调
    let deltas = [];
    try {
      const r = await oc.callOpencode(
        { model: 'opencode/big-pickle', timeoutMs: 90000, cwd: require('os').tmpdir() },
        [{ role: 'user', content: '只回复两个字：收到' }],
        null,
        { onDelta: (s) => deltas.push(s) },
      );
      t('调用成功返回内容', typeof r.content === 'string' && r.content.length > 0, r.content);
      t('流式回调被调用', deltas.length > 0, deltas.length);
      t('回调内容与最终一致', deltas.join('') === r.content, { deltas: deltas.join(''), final: r.content });
      t('有 usage', !!r.usage && typeof r.usage.total_tokens === 'number', r.usage);
      t('成本为 0', r.usage?.cost === 0, r.usage?.cost);
      t('有 sessionId', typeof r.sessionId === 'string' && r.sessionId.startsWith('ses_'), r.sessionId);
    } catch (e) {
      t('调用成功返回内容', false, e.message);
    }

    // 测试 2：超时处理
    try {
      await oc.callOpencode(
        { model: 'opencode/big-pickle', timeoutMs: 1, cwd: require('os').tmpdir() },
        [{ role: 'user', content: '写一篇一万字的文章' }],
        null, {},
      );
      t('超时应抛错', false, '竟然没超时');
    } catch (e) {
      t('超时抛错', /超时|timeout/i.test(e.message), e.message.slice(0, 80));
    }

    // 测试 3：AbortSignal 取消
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 300);
    try {
      await oc.callOpencode(
        { model: 'opencode/big-pickle', timeoutMs: 60000, cwd: require('os').tmpdir() },
        [{ role: 'user', content: '写一篇长文章' }],
        ctrl.signal, {},
      );
      t('取消应抛错', false, '竟然没取消');
    } catch (e) {
      t('取消抛错', /取消|abort/i.test(e.message) || e.name === 'AbortError', e.message.slice(0, 80));
    }
  }

  console.log('\n【4】模型列表');
  if (oc.available()) {
    const models = await oc.listModels();
    t('能列出模型', Array.isArray(models) && models.length > 0, models.length);
    t('格式是 provider/model', models.every((m) => m.includes('/')), models.slice(0, 3));
    const free = models.filter((m) => /free|pickle/i.test(m));
    t('有免费模型', free.length > 0, free.length);
  } else {
    console.log('  - 未安装，跳过');
  }

  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  process.exit(fail ? 1 : 0);
})();
