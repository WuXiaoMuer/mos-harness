'use strict';
// 新增文件工具：fs_edit / fs_glob / fs_read_range
const fs = require('fs');
const path = require('path');
const os = require('os');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mos-fstools-'));
process.env.MOSS_CHAT_DATA = TMP;

const T = require('../../lib/tools');
T.attachRegistry({ get: () => null }, TMP);
const WS = T.workdir();
if (!fs.existsSync(WS)) fs.mkdirSync(WS, { recursive: true });

let pass = 0;
let fail = 0;
const t = (n, c, x) => {
  c ? pass++ : fail++;
  console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 220); } catch { return String(x); } })());
};

(async () => {
  console.log('【1】fs_edit 精确替换');
  fs.writeFileSync(path.join(WS, 'a.txt'), 'line1\nline2\nline3\n', 'utf8');
  const r1 = await T.TOOLS.fs_edit.run({ path: 'a.txt', old_string: 'line2', new_string: 'LINE-TWO' });
  t('替换成功', r1.ok === true, r1);
  t('替换了 1 处', r1.replaced === 1, r1);
  t('返回行数信息', r1.lines && typeof r1.lines.delta === 'number', r1.lines);
  const after = fs.readFileSync(path.join(WS, 'a.txt'), 'utf8');
  t('内容已改', after.includes('LINE-TWO') && !after.includes('line2'), after);

  console.log('\n【2】fs_edit 安全校验');
  let err1 = '';
  try { await T.TOOLS.fs_edit.run({ path: 'a.txt', old_string: '不存在的文本', new_string: 'x' }); }
  catch (e) { err1 = e.message; }
  t('找不到原文报错', /找不到 old_string/.test(err1), err1);

  fs.writeFileSync(path.join(WS, 'dup.txt'), 'aaa\nbbb\naaa\n', 'utf8');
  let err2 = '';
  try { await T.TOOLS.fs_edit.run({ path: 'dup.txt', old_string: 'aaa', new_string: 'x' }); }
  catch (e) { err2 = e.message; }
  t('多处匹配拒绝改', /出现了 2 次/.test(err2), err2);
  t('提示可以用 replace_all', /replace_all/.test(err2), err2);

  const r2 = await T.TOOLS.fs_edit.run({ path: 'dup.txt', old_string: 'aaa', new_string: 'ZZZ', replace_all: true });
  t('replace_all 生效', r2.replaced === 2, r2);
  t('两处都改了', fs.readFileSync(path.join(WS, 'dup.txt'), 'utf8').split('ZZZ').length - 1 === 2);

  console.log('\n【3】fs_edit 边界');
  let err3 = '';
  try { await T.TOOLS.fs_edit.run({ path: 'a.txt', old_string: '', new_string: 'x' }); }
  catch (e) { err3 = e.message; }
  t('空 old_string 拒绝', /old_string 不能为空/.test(err3), err3);

  let err4 = '';
  try { await T.TOOLS.fs_edit.run({ path: 'a.txt', old_string: 'x', new_string: 'x' }); }
  catch (e) { err4 = e.message; }
  t('无改动拒绝', /没有改动/.test(err4), err4);

  let err5 = '';
  try { await T.TOOLS.fs_edit.run({ path: '不存在.txt', old_string: 'a', new_string: 'b' }); }
  catch (e) { err5 = e.message; }
  t('文件不存在有友好提示', /文件不存在/.test(err5), err5);

  const rDel = await T.TOOLS.fs_edit.run({ path: 'a.txt', old_string: 'LINE-TWO\n', new_string: '' });
  t('空串表示删除', rDel.ok && !fs.readFileSync(path.join(WS, 'a.txt'), 'utf8').includes('LINE-TWO'));

  console.log('\n【4】fs_glob 文件查找');
  fs.mkdirSync(path.join(WS, 'src/sub'), { recursive: true });
  fs.writeFileSync(path.join(WS, 'src/a.js'), '1', 'utf8');
  fs.writeFileSync(path.join(WS, 'src/b.ts'), '1', 'utf8');
  fs.writeFileSync(path.join(WS, 'src/sub/c.js'), '1', 'utf8');
  fs.writeFileSync(path.join(WS, 'src/sub/d.test.js'), '1', 'utf8');

  const g1 = await T.TOOLS.fs_glob.run({ pattern: '**/*.js' });
  t('匹配到 js 文件', g1.count >= 3, g1.count);
  t('包含深层文件', g1.files.some((f) => f.file.includes('src/sub/c.js')), g1.files.map((f) => f.file));

  const g2 = await T.TOOLS.fs_glob.run({ pattern: '**/*.test.js' });
  t('精确匹配 test 文件', g2.count === 1 && g2.files[0].file.endsWith('d.test.js'), g2.files);

  const g3 = await T.TOOLS.fs_glob.run({ pattern: '*.ts' });
  t('按扩展名匹配', g3.count >= 1, g3.count);

  const g4 = await T.TOOLS.fs_glob.run({ pattern: '**/*.{js,ts}' });
  t('花括号多选', g4.count >= 4, g4.count);

  let gerr = '';
  try { await T.TOOLS.fs_glob.run({ pattern: '' }); } catch (e) { gerr = e.message; }
  t('空 pattern 拒绝', /pattern 不能为空/.test(gerr), gerr);

  console.log('\n【5】fs_read_range 分块读取');
  const big = Array.from({ length: 100 }, (_, i) => 'row ' + (i + 1) + ' content').join('\n');
  fs.writeFileSync(path.join(WS, 'big.txt'), big, 'utf8');

  const r1r = await T.TOOLS.fs_read_range.run({ path: 'big.txt', start: 1, end: 10 });
  t('总行数正确', r1r.totalLines === 100, r1r.totalLines);
  t('返回 10 行', r1r.range.end - r1r.range.start + 1 === 10, r1r.range);
  t('带行号', r1r.content.includes('1\trow 1 content'), r1r.content.slice(0, 40));

  const r2r = await T.TOOLS.fs_read_range.run({ path: 'big.txt', start: 50, end: 55 });
  t('指定区间', r2r.content.includes('50\trow 50 content'), r2r.content.slice(0, 40));

  const r3r = await T.TOOLS.fs_read_range.run({ path: 'big.txt', start: 95, end: 999 });
  t('超过末尾自动裁剪', r3r.range.end === 100, r3r.range);

  let rerr = '';
  try { await T.TOOLS.fs_read_range.run({ path: 'big.txt', start: 999 }); } catch (e) { rerr = e.message; }
  t('起止越界报错', /超出文件总行数/.test(rerr), rerr);

  const r4r = await T.TOOLS.fs_read_range.run({ path: 'big.txt', start: 1, end: 100, maxChars: 1200 });
  t('超长截断', r4r.truncated === true, { truncated: r4r.truncated, len: r4r.content.length, range: r4r.range });

  let rerr2 = '';
  try { await T.TOOLS.fs_read_range.run({ path: 'big.txt', start: 10, end: 5 }); } catch (e) { rerr2 = e.message; }
  t('end 小于 start 报错', /不能小于/.test(rerr2), rerr2);

  console.log('\n【6】路径安全');
  let esc = '';
  try { await T.TOOLS.fs_read_range.run({ path: '../../../etc/passwd' }); } catch (e) { esc = e.message; }
  t('目录穿越被拦', /路径越界/.test(esc), esc);

  let esc2 = '';
  try { await T.TOOLS.fs_edit.run({ path: '../evil.txt', old_string: 'a', new_string: 'b' }); } catch (e) { esc2 = e.message; }
  t('edit 也拦穿越', /路径越界/.test(esc2), esc2);

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
