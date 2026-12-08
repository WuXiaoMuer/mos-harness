#!/usr/bin/env node
'use strict';
/**
 * 测试运行器：自动发现 test/unit 与 test/e2e 下的所有 *.test.js / test-*.js
 *
 *   node test/run.js            跑单元测试（快，不需要服务）
 *   node test/run.js --e2e      只跑端到端（需要能启动 server）
 *   node test/run.js --all      全部
 *   node test/run.js test-debate  只跑名字匹配的
 *
 * 约定：测试文件以 `通过 N / 失败 M` 行结束，exit code 非 0 视为失败。
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const mode = args.includes('--e2e') ? 'e2e' : args.includes('--all') ? 'all' : args.includes('--unit') ? 'unit' : 'unit';
const filter = args.find((a) => !a.startsWith('--'));

function list(dir) {
  const p = path.join(__dirname, dir);
  if (!fs.existsSync(p)) return [];
  return fs.readdirSync(p).filter((f) => f.endsWith('.js') && !f.startsWith('_') && f !== 'run.js').sort().map((f) => path.join(p, f));
}

const files = [
  ...(mode === 'unit' || mode === 'all' ? list('unit') : []),
  ...(mode === 'e2e' || mode === 'all' ? list('e2e') : []),
].filter((f) => !filter || path.basename(f).includes(filter));

console.log(`\n═══ MOS 测试 · ${mode} · ${files.length} 个文件 ═══\n`);
let tp = 0, tf = 0;
const failedFiles = [];
const t0 = Date.now();
const RETRY = 1;   // 偶发失败（网络探测超时）重试一次

function runOnce(f) {
  return spawnSync(process.execPath, [f], { cwd: ROOT, encoding: 'utf8', timeout: 10 * 60 * 1000, env: { ...process.env } });
}

for (const f of files) {
  const rel = path.relative(ROOT, f).replace(/\\/g, '/');
  let r = runOnce(f);
  let out = (r.stdout || '') + (r.stderr || '');
  let m = [...out.matchAll(/通过 (\d+) \/ 失败 (\d+)/g)].pop();
  let p = m ? +m[1] : 0, x = m ? +m[2] : 0;
  let ok = r.status === 0 && x === 0;
  let retried = false;
  if (!ok && RETRY > 0) {
    retried = true;
    r = runOnce(f);
    out = (r.stdout || '') + (r.stderr || '');
    m = [...out.matchAll(/通过 (\d+) \/ 失败 (\d+)/g)].pop();
    p = m ? +m[1] : 0; x = m ? +m[2] : 0;
    ok = r.status === 0 && x === 0;
  }
  tp += p; tf += x;
  if (!ok) failedFiles.push(rel);
  const mark = ok ? '✓' : '✗';
  console.log(`  ${mark} ${rel.padEnd(34)} ${String(p).padStart(4)} 通过 ${String(x).padStart(3)} 失败  ${r.status === 0 ? '' : 'exit=' + r.status + ' '}${retried ? '(重试后)' : ''}`);
  if (!ok && process.env.VERBOSE) console.log(out.split('\n').filter((l) => /✗|Error|error/.test(l)).slice(0, 8).map((l) => '      ' + l).join('\n'));
}

console.log(`\n${'═'.repeat(56)}`);
console.log(`  ${tp} 通过 · ${tf} 失败 · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (failedFiles.length) {
  console.log(`  失败的文件：\n${failedFiles.map((x) => '    - ' + x).join('\n')}`);
  console.log('  加 VERBOSE=1 查看失败明细');
}
console.log('═'.repeat(56) + '\n');
process.exit(failedFiles.length ? 1 : 0);
