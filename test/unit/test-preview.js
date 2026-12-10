'use strict';
// 输出预览测试
const P = require('../../lib/preview');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 240); } catch { return String(x); } })()); };

console.log('【1】基础类型');
t('null → empty', P.build(null).kind === 'empty');
t('数字 → scalar', P.build(42).kind === 'scalar');
t('布尔 → scalar', P.build(true).kind === 'scalar');
t('scalar 带 value', P.build(42).value === 42);

console.log('\n【2】数组');
const arr = P.build([1, 2, 3]);
t('简单数组 → list', arr.kind === 'list', arr.kind);
t('记录条数', arr.count === 3, arr.count);

const objs = P.build([{ a: 1, b: 'x' }, { a: 2, b: 'y' }]);
t('对象数组 → table', objs.kind === 'table', objs.kind);
t('推断出 2 列', objs.columns.length === 2, objs.columns);
t('列名正确', objs.columns.map((c) => c.key).join(',') === 'a,b', objs.columns.map((c) => c.key));
t('数字列类型正确', objs.columns.find((c) => c.key === 'a').type === 'number');
t('字符串列类型正确', objs.columns.find((c) => c.key === 'b').type === 'string');
t('行数据完整', objs.rows.length === 2);

const big = P.build(Array.from({ length: 200 }, (_, i) => ({ i })));
t('大数组截断到 50 行', big.rows.length === 50, big.rows.length);
t('标记 truncated', big.truncated === true);
t('count 仍是真实数量', big.count === 200);

console.log('\n【3】对象');
const obj = P.build({ a: 1, b: 2 });
t('对象 → object', obj.kind === 'object', obj.kind);
t('列出 keys', obj.keys.length === 2);

const withItems = P.build({ total: 2, items: [{ x: 1 }, { x: 2 }] });
t('带 items 的对象 → table', withItems.kind === 'table', withItems.kind);
t('meta 保留非 items 字段', withItems.meta && withItems.meta.total === 2, withItems.meta);

console.log('\n【4】敏感字段脱敏');
const secret = P.build({ username: 'bob', password: 'hunter2', apiKey: 'sk-xxx', token: 'abc' });
t('password 被脱敏', secret.value.password === '***已脱敏***', secret.value.password);
t('apiKey 被脱敏', secret.value.apiKey === '***已脱敏***', secret.value.apiKey);
t('token 被脱敏', secret.value.token === '***已脱敏***', secret.value.token);
t('username 保留', secret.value.username === 'bob');

console.log('\n【5】字符串识别');
t('JSON 字符串 → json', P.build('{"a":1}').kind === 'json', P.build('{"a":1}').kind);
t('JSON 数组 → table', P.build('[{"a":1},{"a":2}]').kind === 'table');
t('代码 → code', P.build('function foo() {\n  return 1;\n}').kind === 'code', P.build('function foo() {\n  return 1;\n}').kind);
t('JS 语言识别', P.build('const x = 1;').language === 'javascript', P.build('const x = 1;').language);
t('Python 语言识别', P.build('def foo():\n    pass').language === 'python', P.build('def foo():\n    pass').language);
t('Markdown → markdown', P.build('# 标题\n\n- 项目').kind === 'markdown', P.build('# 标题\n\n- 项目').kind);
t('错误堆栈 → error', P.build('TypeError: x is undefined\n    at foo (a.js:1:1)').kind === 'error');

console.log('\n【6】CSV');
const csv = P.build('name,age\nAlice,30\nBob,25');
t('CSV → table', csv.kind === 'table', csv.kind);
t('识别 2 列', csv.columns.length === 2, csv.columns);
t('识别 2 行', csv.rows.length === 2, csv.rows.length);
t('列名正确', csv.columns.map((c) => c.key).join(',') === 'name,age');

console.log('\n【7】文件与二进制');
t('Buffer → binary', P.build(Buffer.from('abc')).kind === 'binary');
t('文件对象 → file', P.build({ path: '/tmp/a.json', kind: 'json', size: 100 }).kind === 'file');
t('带大小', P.build({ path: '/tmp/a.json', kind: 'json', size: 100 }).size === '100 B');

console.log('\n【8】错误对象');
const err = P.build(new Error('出错了'));
t('Error → error', err.kind === 'error');
t('带 message', err.message === '出错了');
t('带 stack', typeof err.stack === 'string' && err.stack.length > 0);

console.log('\n【9】图片');
t('data:image → image', P.build('data:image/png;base64,xxx').kind === 'image');
t('http 图片 → image', P.build('https://a.com/b.png').kind === 'image');

console.log('\n【10】摘要');
t('表格摘要', P.summarize(objs).includes('2 行'), P.summarize(objs));
t('列表摘要', P.summarize(arr).includes('3 项'), P.summarize(arr));
t('错误摘要', P.summarize(err).includes('出错了'), P.summarize(err));
t('代码摘要', P.summarize(P.build('const a=1;')).includes('代码'), P.summarize(P.build('const a=1;')));

console.log('\n【11】工具函数');
t('humanSize B', P.humanSize(500) === '500 B');
t('humanSize KB', P.humanSize(2048) === '2.0 KB');
t('humanSize MB', P.humanSize(1048576) === '1.0 MB');
t('byteLen 中文', P.byteLen('中文') === 6, P.byteLen('中文'));

console.log('\n【12】大文本截断');
const huge = 'a'.repeat(200000);
const hp = P.build(huge);
t('标记截断', hp.truncated === true);
t('size 是真实大小', hp.bytes === 200000, hp.bytes);

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
process.exit(fail ? 1 : 0);
