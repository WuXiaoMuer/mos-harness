// 密钥审计：检查已提交内容（会被推到远端的东西）
// 用法：node build/audit-secrets.js
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const git = (args) => { try { return execSync('git -c core.quotepath=off ' + args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); } catch { return ''; } };

const KEY_RE = /sk-[A-Za-z0-9]{24,}|sk-or-v1-[A-Za-z0-9]{24,}|AIzaSy[A-Za-z0-9_-]{30,}|AQ\.Ab8RN6[A-Za-z0-9_-]{20,}|[0-9a-f]{32}\.[A-Za-z0-9]{16}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}/g;
let fail = 0;
const ok = (m) => console.log('  OK  ' + m);
const bad = (m, detail) => { fail++; console.log('  !!  ' + m); if (detail) console.log('      ' + String(detail).split('\n').slice(0, 5).join('\n      ')); };

console.log('【1】已提交内容（HEAD）扫描密钥模式');
{
  const files = git('ls-tree -r --name-only HEAD').split('\n').filter(Boolean);
  let hits = 0;
  for (const f of files) {
    if (/\.(png|jpg|jpeg|gif|ico|icns|exe|zip|woff2?)$/.test(f)) continue;
    let content;
    try { content = git(`show HEAD:"${f.replace(/"/g, '\\"')}"`); } catch { continue; }
    const m = content.match(KEY_RE);
    if (m) { hits++; bad(f, m.slice(0, 3).map((x) => x.slice(0, 24) + '…').join('\n')); }
  }
  if (!hits) ok(`扫描 ${files.length} 个已提交文件，无真实密钥`);
}

console.log('【2】敏感文件是否被 git 追踪');
{
  const tracked = git('ls-files').split('\n').filter((f) => /^\.env$|^\.env\.(?!example$)|^data\/|auth-secret|sessions\.json|users\.json|configs\.json|federation\.json|embeddings\.json|guard-audit|agents\.json/.test(f));
  if (tracked.length) bad('以下敏感文件被追踪', tracked.join('\n')); else ok('.env / data/ 等均未被追踪');
}

console.log('【3】全部历史的 diff 扫描');
{
  const log = git('log --all -p --format="" -- . ":!*.md"');
  // 只看新增行，排除明显的占位符
  const added = log.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
  const found = [];
  for (const l of added) { const m = l.match(KEY_RE); if (m) found.push(...m); }
  const real = found.filter((k) => !/your-|xxx|example|placeholder|test/i.test(k));
  if (real.length) bad('历史中疑似含密钥', [...new Set(real.map((k) => k.slice(0, 24) + '…'))].join('\n'));
  else ok(`扫描 ${added.length} 行新增，无真实密钥`);
}

console.log('【4】.gitignore 对关键路径生效');
{
  for (const f of ['.env', '.env.local', '.env.production', '.env.staging', 'data/configs.json', 'data/users.json', 'data/.auth-secret', 'data/federation.json', 'data/embeddings.json', 'data/guard-audit.log', 'data/kb/index.json', 'node_modules/x']) {
    let ignored = false;
    try { execSync(`git check-ignore -q "${f}"`, { cwd: ROOT, stdio: 'ignore' }); ignored = true; } catch {}
    if (ignored) ok(f + ' → 已忽略'); else bad(f + ' → 未被忽略！');
  }
}

console.log('【5】本地 .env');
{
  const exists = fs.existsSync(path.join(ROOT, '.env'));
  let ignored = false;
  try { execSync('git check-ignore -q .env', { cwd: ROOT, stdio: 'ignore' }); ignored = true; } catch {}
  if (exists && ignored) ok('.env 存在且被忽略');
  else if (!exists) ok('.env 不存在');
  else bad('.env 存在但未被忽略！');
}

console.log('【6】工作区');
{
  const st = git('status --short').trim();
  if (st) bad('有未提交改动', st); else ok('干净');
}

console.log(fail ? `\n  ✗ 审计失败：${fail} 项` : '\n  ✓ 审计通过：可安全公开');
process.exit(fail ? 1 : 0);
