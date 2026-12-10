#!/usr/bin/env node
'use strict';
/**
 * 安全部署：只同步代码，绝不带上本地数据与密钥
 *
 * 背景：手工 scp 整个目录时，会把 data/configs.json（含 API Key）
 * 和 .env（含各种 Token）一起传到服务器，造成凭据泄漏。
 * 这个脚本用白名单方式同步，只传代码文件。
 *
 * 用法：
 *   node build/safe-deploy.js --host user@server --dest /opt/mos
 *   node build/safe-deploy.js --host tx-cloud --dest /opt/mos --dry-run
 *
 * 设计：
 *   - 白名单：只同步明确列出的目录和文件
 *   - 黑名单兜底：即使白名单出错，也跳过 data/、.env、密钥文件
 *   - 传输前扫描：发现疑似密钥直接中止
 *   - --dry-run 只打印计划，不实际传输
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

// ── 只同步这些（代码与文档）──
const INCLUDE = [
  'server.js',
  'assets.js',
  'moss-deploy.js',
  'package.json',
  'lib',
  'public',
  'build',
  'examples',
  'test',
  'docs',
];

// ── 明确排除（数据与密钥）──
const EXCLUDE_DIRS = new Set([
  'data', 'node_modules', '.git', 'dist', 'coverage',
  '.deploy-backup', '.bak', '__pycache__',
]);
const EXCLUDE_FILES = new Set([
  '.env', '.env.local', '.env.staging', '.env.production',
  '.auth-secret', 'users.json', 'sessions.json', 'configs.json',
  'settings.json', 'stats.json', 'freepool.json', 'federation.json',
  'embeddings.json', 'guard-audit.log',
]);
const EXCLUDE_EXT = new Set(['.log', '.bak', '.tmp', '.key', '.pem', '.p12', '.pfx']);

// ── 密钥特征 ──
const SECRET_PATTERNS = [
  /sk-[a-zA-Z0-9]{20,}/,
  /sk-or-v1-[a-f0-9]{40,}/,
  /AQ\.[A-Za-z0-9_-]{20,}/,
  /[0-9a-f]{32}\.[A-Za-z0-9]{16}/,           // 智谱格式
  /ghp_[A-Za-z0-9]{30,}/,
  /AKIA[0-9A-Z]{16}/,
];

function parseArgs(argv) {
  const out = { host: '', dest: '', dryRun: false, force: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--host') out.host = argv[++i] || '';
    else if (a === '--dest') out.dest = argv[++i] || '';
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--force') out.force = true;
  }
  return out;
}

function shouldSkip(name, isDir) {
  if (isDir && EXCLUDE_DIRS.has(name)) return true;
  if (!isDir && EXCLUDE_FILES.has(name)) return true;
  if (!isDir && EXCLUDE_EXT.has(path.extname(name).toLowerCase())) return true;
  if (name.startsWith('.env')) return true;
  return false;
}

/** 递归收集要传的文件，同时做密钥扫描 */
function collect(rel, acc, secrets) {
  const abs = path.join(ROOT, rel);
  let st;
  try { st = fs.statSync(abs); } catch { return; }

  if (st.isDirectory()) {
    for (const name of fs.readdirSync(abs)) {
      if (shouldSkip(name, true)) continue;
      collect(path.join(rel, name), acc, secrets);
    }
    return;
  }

  const name = path.basename(rel);
  if (shouldSkip(name, false)) return;

  // 只对文本类做密钥扫描
  const ext = path.extname(rel).toLowerCase();
  if (['.js', '.json', '.md', '.html', '.css', '.txt', '.yml', '.yaml', '.sh'].includes(ext)) {
    let txt = '';
    try { txt = fs.readFileSync(abs, 'utf8'); } catch { /* 二进制跳过 */ }
    if (txt) {
      const lines = txt.split('\n');
      for (let i = 0; i < lines.length; i++) {
        for (const re of SECRET_PATTERNS) {
          if (re.test(lines[i])) {
            // 占位符和示例不算
            if (/sk-\.\.\.|sk-or-v1-\.\.\.|AQ\.\.\.|xxxxx|\.\.\.$|<.*>|你的|placeholder/i.test(lines[i])) continue;
            secrets.push({ file: rel, line: i + 1, sample: lines[i].trim().slice(0, 100) });
            break;
          }
        }
      }
    }
  }
  acc.push(rel);
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.host || !args.dest) {
    console.log('用法: node build/safe-deploy.js --host user@server --dest /opt/mos [--dry-run]');
    process.exit(1);
  }

  console.log('扫描要同步的文件…\n');
  const files = [];
  const secrets = [];
  for (const item of INCLUDE) {
    const abs = path.join(ROOT, item);
    if (!fs.existsSync(abs)) { console.log(`  跳过（不存在）: ${item}`); continue; }
    collect(item, files, secrets);
  }

  // 兜底：绝不能出现 data/ 或 .env
  const dangerous = files.filter((f) => {
    const parts = f.split(/[/\\]/);
    return parts.includes('data') || parts.some((p) => p.startsWith('.env'));
  });
  if (dangerous.length) {
    console.error('\n✗ 白名单里混进了数据/密钥文件：');
    for (const d of dangerous) console.error('   ' + d);
    process.exit(1);
  }

  console.log(`\n将同步 ${files.length} 个文件：`);
  const byTop = {};
  for (const f of files) {
    const top = f.split(/[/\\]/)[0];
    byTop[top] = (byTop[top] || 0) + 1;
  }
  for (const [k, v] of Object.entries(byTop).sort((a, b) => b[1] - a[1])) {
    console.log(`   ${k.padEnd(20)} ${v} 个`);
  }

  if (secrets.length) {
    console.error(`\n✗ 发现 ${secrets.length} 处疑似密钥，已中止：`);
    for (const s of secrets.slice(0, 20)) {
      console.error(`   ${s.file}:${s.line}  ${s.sample}`);
    }
    if (!args.force) {
      console.error('\n确认这些是占位符后，用 --force 跳过检查');
      process.exit(1);
    }
    console.error('\n--force 已指定，继续');
  } else {
    console.log('\n✓ 未发现真实密钥');
  }

  if (args.dryRun) {
    console.log('\n--dry-run，不实际传输');
    return;
  }

  // 打包成 tar 再传，保留目录结构
  const tmpTar = path.join(require('os').tmpdir(), `mos-deploy-${Date.now()}.tar`);
  console.log('\n打包…');
  try {
    execFileSync('tar', ['-cf', tmpTar, '-C', ROOT, ...files], { stdio: 'inherit' });
  } catch (e) {
    console.error('打包失败:', e.message);
    process.exit(1);
  }

  console.log(`传输到 ${args.host}:${args.dest} …`);
  try {
    execFileSync('scp', [tmpTar, `${args.host}:/tmp/mos-deploy.tar`], { stdio: 'inherit' });
    execFileSync('ssh', [args.host, `mkdir -p ${args.dest} && tar -xf /tmp/mos-deploy.tar -C ${args.dest} && rm -f /tmp/mos-deploy.tar`], { stdio: 'inherit' });
  } catch (e) {
    console.error('传输失败:', e.message);
    fs.unlinkSync(tmpTar);
    process.exit(1);
  }

  fs.unlinkSync(tmpTar);
  console.log('\n✓ 完成。数据目录未触碰，服务器上的 data/ 保持原样。');
  console.log('  如需重启：ssh ' + args.host + ' "sudo systemctl restart mos"');
}

main();
