#!/usr/bin/env node
/**
 * 跨平台构建脚本
 *
 *   node build/build.js            构建当前平台
 *   node build/build.js --all      构建全部平台
 *   node build/build.js linux-x64  构建指定平台
 *
 * 产物落在 dist/。依赖：bun（npm i -g bun）
 */
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const ICONS = path.join(__dirname, 'icons');

const VERSION = require(path.join(ROOT, 'package.json')).version;
const APP_NAME = 'MOS 魔思';

let BUN = 'bun';

// Bun target → 产物文件名
const TARGETS = {
  'bun-windows-x64': 'mos-harness-win-x64.exe',
  'bun-windows-arm64': 'mos-harness-win-arm64.exe',
  'bun-linux-x64': 'mos-harness-linux-x64',
  'bun-linux-arm64': 'mos-harness-linux-arm64',
  'bun-darwin-x64': 'mos-harness-macos-x64',
  'bun-darwin-arm64': 'mos-harness-macos-arm64',
  'bun-linux-x64-musl': 'mos-harness-linux-x64-musl',
  'bun-linux-arm64-musl': 'mos-harness-linux-arm64-musl',
};

// 本机平台对应的默认 target
function hostTarget() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'win32') return `bun-windows-${arch}`;
  if (process.platform === 'darwin') return `bun-darwin-${arch}`;
  return `bun-linux-${arch}`;
}

// 定位 bun 可执行文件：Windows 上 npm 的 bun 是 .ps1 包装，需要找真实 exe
function findBun() {
  const candidates = [];
  if (process.env.BUN_PATH) candidates.push(process.env.BUN_PATH);
  if (process.platform === 'win32') {
    candidates.push(path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'bun', 'bin', 'bun.exe'));
    candidates.push(path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'bun.exe'));
    candidates.push('bun.exe');
  } else {
    candidates.push(path.join(process.env.HOME || '', '.bun', 'bin', 'bun'));
    candidates.push('/usr/local/bin/bun', '/usr/bin/bun', 'bun');
  }
  for (const c of candidates) {
    if (!c) continue;
    try {
      if (c.includes(path.sep) && !fs.existsSync(c)) continue;
      execFileSync(c, ['--version'], { stdio: 'pipe' });
      return c;
    } catch {
      /* 试下一个 */
    }
  }
  return null;
}

function build(target) {
  const outfile = path.join(DIST, TARGETS[target]);
  const args = ['build', '--compile', '--minify', '--target=' + target, '--outfile', outfile];

  // Windows 专属元数据：bun 只允许在 Windows 主机上设置这些，
  // 交叉编译（如 CI 的 ubuntu → windows）时跳过，exe 仍可正常运行
  if (target.startsWith('bun-windows') && process.platform === 'win32') {
    const ico = path.join(ICONS, 'icon.ico');
    if (fs.existsSync(ico)) args.push('--windows-icon=' + ico);
    args.push('--windows-title=' + APP_NAME);
    args.push('--windows-publisher=' + APP_NAME);
    args.push('--windows-description=本地任务图智能体执行器');
    args.push('--windows-version=' + VERSION + '.0');
    args.push('--windows-hide-console');
  } else if (target.startsWith('bun-windows')) {
    console.log('  (cross-compiling to windows: skipping icon/metadata)');
  }

  args.push(path.join(ROOT, 'server.js'));

  process.stdout.write(`  → ${target} ... `);
  try {
    execFileSync(BUN, args, { cwd: ROOT, stdio: 'pipe' });
    const size = fs.statSync(outfile).size;
    console.log(`OK  ${(size / 1024 / 1024).toFixed(1)} MB`);
    return { target, outfile, ok: true, size };
  } catch (e) {
    console.log('FAIL');
    console.log('    ' + (e.stderr ? e.stderr.toString().split('\n').slice(0, 4).join('\n    ') : e.message));
    return { target, outfile, ok: false };
  }
}

function main() {
  const argv = process.argv.slice(2);
  if (!fs.existsSync(DIST)) fs.mkdirSync(DIST, { recursive: true });

  const bunPath = findBun();
  if (!bunPath) {
    console.error('\n  找不到 bun。安装：npm i -g bun   或  https://bun.sh\n');
    process.exit(1);
  }
  BUN = bunPath;

  let targets;
  if (argv.includes('--all')) targets = Object.keys(TARGETS);
  else if (argv.length && !argv[0].startsWith('-')) {
    targets = argv.filter((a) => TARGETS[a] || a.startsWith('bun-'));
  } else targets = [hostTarget()];

  console.log(`\n  构建 MOS 魔思 v${VERSION}`);
  console.log(`  目标: ${targets.join(', ')}\n`);

  const results = targets.map(build);

  const ok = results.filter((r) => r.ok);
  const bad = results.filter((r) => !r.ok);

  console.log(`\n  完成 ${ok.length}/${results.length}`);
  if (bad.length) {
    console.log('  失败: ' + bad.map((b) => b.target).join(', '));
    process.exitCode = 1;
  }

  // 生成校验和
  if (ok.length) {
    const lines = ok.map((r) => {
      const h = require('crypto').createHash('sha256').update(fs.readFileSync(r.outfile)).digest('hex');
      return `${h}  ${path.basename(r.outfile)}`;
    });
    fs.writeFileSync(path.join(DIST, 'SHA256SUMS.txt'), lines.join('\n') + '\n');
    console.log('  校验和: dist/SHA256SUMS.txt');
  }
  console.log('');
}

main();
