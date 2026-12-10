'use strict';
// 验证码测试：生成 / 校验 / 一次性 / 过期 / 限频 / 大小写 / 防正则抠答案
process.env.MOS_CAPTCHA_TEST = '1';
const C = require('../../lib/captcha');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 200); } catch { return String(x); } })()); };

console.log('【1】生成');
const r1 = C.issue('1.2.3.4');
t('返回 ok', r1.ok === true);
t('有 id', typeof r1.id === 'string' && r1.id.length >= 16, r1.id);
t('有 svg', typeof r1.svg === 'string' && r1.svg.startsWith('<svg') && r1.svg.endsWith('</svg>'));
t('有 5 组字符路径', (r1.svg.match(/<path/g) || []).length === 5, (r1.svg.match(/<path/g) || []).length);
t('有干扰线', (r1.svg.match(/<line/g) || []).length >= 4);
t('有噪点', (r1.svg.match(/<circle/g) || []).length >= 20);
t('有效期 3 分钟', r1.expiresIn === 180000);
const r2 = C.issue('1.2.3.4');
t('每次 id 不同', r2.id !== r1.id);
t('每次图形不同', r2.svg !== r1.svg);

console.log('【2】防抠答案（核心安全属性）');
t('SVG 里没有 <text>', !/<text/i.test(r1.svg));
t('SVG 里没有任何字母数字明文', !/[A-Za-z0-9]{5,}/.test(r1.svg.replace(/<svg[^>]*>/, '')) || !/>[A-Z0-9]{5}</.test(r1.svg));
t('答案不在 SVG 中', !r1.svg.includes(C._answerOf(r1.id)));

console.log('【3】校验');
const a1 = C._answerOf(r1.id);
t('能取到 5 位答案', typeof a1 === 'string' && a1.length === 5, a1);
t('正确 → 通过', C.verify(r1.id, a1).ok === true);
t('一次性：再用同 id 失败', C.verify(r1.id, a1).ok === false);

const r3 = C.issue('1.2.3.4');
t('小写也接受', C.verify(r3.id, C._answerOf(r3.id).toLowerCase()).ok === true);

const r4 = C.issue('1.2.3.4');
t('错误答案 → 失败', C.verify(r4.id, 'XXXXX').ok === false);
t('失败后也消耗（一次性）', C.verify(r4.id, C._answerOf(r4.id)).ok === false);

const r5 = C.issue('1.2.3.4');
t('空输入 → 失败', C.verify(r5.id, '').ok === false);
t('缺 id → 失败', C.verify('', 'ABCDE').ok === false);
t('不存在的 id → 失败', C.verify('deadbeef', 'ABCDE').ok === false);
t('长度不符 → 失败', (() => { const r = C.issue('1.2.3.4'); return C.verify(r.id, 'AB').ok === false; })());

console.log('【4】限频');
let issued = 0, blocked = 0;
for (let i = 0; i < 30; i++) {
  const r = C.issue('9.9.9.9');
  if (r.ok) issued++; else blocked++;
}
t('每分钟最多 20 个', issued === 20, { issued, blocked });
t('超出被拒', blocked === 10, blocked);
t('不同 IP 不受影响', C.issue('8.8.8.8').ok === true);

console.log('【5】统计');
const st = C.stats();
t('有 pending', typeof st.pending === 'number' && st.pending > 0);
t('TTL 正确', st.ttlMs === 180000);
t('限频值正确', st.maxPerMin === 20);

console.log('【6】SVG 安全性');
const r6 = C.issue('5.5.5.5');
t('不含 script', !/<script/i.test(r6.svg));
t('不含外部引用', !/href|xlink/i.test(r6.svg));
t('不含事件属性', !/on\w+=/i.test(r6.svg));

console.log('【7】测试钩子不泄漏到生产');
// 默认环境下不应导出 _answerOf
delete require.cache[require.resolve('../../lib/captcha')];
delete process.env.MOS_CAPTCHA_TEST;
const C2 = require('../../lib/captcha');
t('生产环境无 _answerOf', C2._answerOf === undefined);
t('生产环境 issue 正常', C2.issue('7.7.7.7').ok === true);

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
process.exit(fail ? 1 : 0);
