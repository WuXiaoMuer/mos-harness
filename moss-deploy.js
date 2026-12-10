#!/usr/bin/env node
'use strict';
/**
 * MOS 解决方案包 · 一键部署
 *
 * 用法：
 *   node moss-deploy.js solution.moss              交互式部署
 *   node moss-deploy.js solution.moss --yes        全部用默认值（CI / 脚本）
 *   node moss-deploy.js solution.moss --port 8080 --no-open
 *
 * 它做四件事：
 *   1. 校验包（格式 / 版本兼容 / 签名）
 *   2. 检查环境（Node 版本、依赖是否零依赖）
 *   3. 把包写进 data/agents.json 与知识库（复用 lib/agents.js 的导入逻辑）
 *   4. 提示如何填 Key 并启动
 *
 * 设计原则：不修改系统、不装全局依赖、失败可回滚（先备份 data/）。
 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const readline = require('readline');

const ROOT = __dirname;
const DATA = process.env.MOSS_CHAT_DATA ? path.resolve(process.env.MOSS_CHAT_DATA) : path.join(ROOT, 'data');

const args = process.argv.slice(2);
const pkgPath = args.find((a) => !a.startsWith('--'));
const AUTO = args.includes('--yes') || args.includes('-y');
const NO_OPEN = args.includes('--no-open');
const NO_START = args.includes('--no-start') || NO_OPEN;   // 不打开浏览器即不自动起服务
const portArg = (() => { const i = args.indexOf('--port'); return i >= 0 ? Number(args[i + 1]) : null; })();

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  ok: (s) => `\x1b[32m${s}\x1b[0m`,
  warn: (s) => `\x1b[33m${s}\x1b[0m`,
  err: (s) => `\x1b[31m${s}\x1b[0m`,
  b: (s) => `\x1b[1m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
};
const say = (s = '') => console.log(s);
const step = (n, t) => say(`\n${c.cyan('[' + n + ']')} ${c.b(t)}`);

function ask(q, def = '') {
  if (AUTO) return Promise.resolve(def);
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(q + (def ? c.dim(` (${def})`) : '') + ' ', (a) => { rl.close(); resolve(a.trim() || def); });
  });
}

(async () => {
  say(c.b('\n  MOS 魔思 · 解决方案包一键部署\n'));

  if (!pkgPath) {
    say(c.err('  用法：node moss-deploy.js <解决方案.moss>'));
    say(c.dim('  例：  node moss-deploy.js examples/code-reviewer.moss'));
    process.exit(1);
  }
  const abs = path.resolve(pkgPath);
  if (!fs.existsSync(abs)) { say(c.err(`  找不到文件：${abs}`)); process.exit(1); }

  // ── 1. 读包并校验 ──
  step(1, '校验解决方案包');
  let pack;
  try {
    pack = JSON.parse(await fsp.readFile(abs, 'utf8'));
  } catch (e) {
    say(c.err('  不是合法的 JSON 文件：' + e.message));
    process.exit(1);
  }
  const agentslib = require('./lib/agents');
  if (pack.format !== 'moss-agent-pack') {
    say(c.err('  不是 MOS 解决方案包（format 字段不匹配）'));
    process.exit(1);
  }
  const compat = agentslib.checkCompat(pack);
  say(`  格式：${pack.format} v${pack.version}`);
  say(`  名称：${c.b(pack.agent?.name || '(未命名)')}`);
  if (pack.description) say(`  说明：${pack.description}`);
  if (pack.knowledge?.length) say(`  知识库：${pack.knowledge.length} 份文档`);
  if (compat.warn) say(c.warn('  ⚠ ' + compat.warn));
  if (!compat.ok) { say(c.err('  ✗ ' + compat.error)); process.exit(1); }
  say(c.ok('  ✓ 版本兼容'));

  // ── 2. 检查环境 ──
  step(2, '检查运行环境');
  const major = Number(process.versions.node.split('.')[0]);
  say(`  Node.js ${process.versions.node}`);
  if (major < 18) { say(c.err('  ✗ 需要 Node.js ≥ 18')); process.exit(1); }
  say(c.ok('  ✓ Node 版本满足'));
  if (!fs.existsSync(path.join(ROOT, 'server.js'))) {
    say(c.err('  ✗ 当前目录不是 MOS 安装目录（找不到 server.js）'));
    say(c.dim('  请把本脚本放在 MOS 目录下运行'));
    process.exit(1);
  }
  say(c.ok('  ✓ 找到 server.js'));
  say(`  数据目录：${DATA}`);

  // ── 3. 备份并导入 ──
  step(3, '导入预设与知识库');
  const backupDir = path.join(DATA, '.deploy-backup');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(backupDir, `agents-${stamp}.json`);
  try {
    await fsp.mkdir(backupDir, { recursive: true });
    const cur = path.join(DATA, 'agents.json');
    if (fs.existsSync(cur)) { await fsp.copyFile(cur, backupFile); say(c.dim(`  已备份：${path.relative(ROOT, backupFile)}`)); }
  } catch (e) {
    say(c.warn('  ⚠ 备份失败（继续）：' + e.message));
  }

  // 让 lib 用同一个 DATA 目录
  if (process.env.MOSS_CHAT_DATA !== DATA) process.env.MOSS_CHAT_DATA = DATA;
  const memlib = require('./lib/memory');
  let result;
  try {
    result = await agentslib.importPack(pack, {
      addDocument: memlib.addDocument,
      listDocuments: memlib.listDocuments,
    }, { secret: process.env.MOSS_PACK_SECRET || null });
  } catch (e) {
    say(c.err('  ✗ 导入失败：' + e.message));
    if (fs.existsSync(backupFile)) say(c.dim(`  可从备份恢复：${path.relative(ROOT, backupFile)}`));
    process.exit(1);
  }
  say(c.ok(`  ✓ 预设「${result.agent.name}」已导入`));
  if (result.kbDocs) say(`  ✓ 新增知识库文档 ${result.kbDocs} 份`);
  if (result.kbReused) say(`  ✓ 复用已有文档 ${result.kbReused} 份（同名同长度，未重复入库）`);

  // 设为当前激活的预设
  await agentslib.setActive(result.agent.id);
  say(c.ok('  ✓ 已设为当前 Agent'));

  // ── 4. 下一步 ──
  step(4, '接下来');
  const hasKey = fs.existsSync(path.join(ROOT, '.env')) && /^[A-Z_]+_API_KEY=\S+/m.test(fs.readFileSync(path.join(ROOT, '.env'), 'utf8'));
  const port = portArg || 8787;

  if (!hasKey) {
    say(c.warn('  还没有配置模型 Key。'));
    say(`  在 ${c.b(path.join(ROOT, '.env'))} 里加一行（任选其一）：`);
    say(c.dim('    MOSS_API_KEY=sk-...          # MOSS 官方'));
    say(c.dim('    OPENROUTER_API_KEY=sk-or-... # OpenRouter'));
    say(c.dim('    ZHIPU_API_KEY=...            # 智谱 GLM'));
    say(c.dim('    GEMINI_API_KEY=...           # Gemini（需代理）'));
    say(c.dim('  没有 .env 就从 .env.example 复制一份。'));
    say('');
    say(`  配好后运行：  ${c.b('npm start')}   然后打开 ${c.cyan('http://127.0.0.1:' + port)}`);
  } else {
    say(c.ok('  ✓ 已检测到模型 Key'));
    say(`  启动：  ${c.b('npm start')}`);
    say(`  访问：  ${c.cyan('http://127.0.0.1:' + port)}`);
    if (NO_START) {
      say(c.dim('\n  （--no-start / --no-open：不自动启动服务）'));
    } else {
      const go = await ask('  现在启动吗？(Y/n)', 'y');
      if (/^y/i.test(go)) {
        const { spawn } = require('child_process');
        const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, PORT: String(port) } });
        if (!NO_OPEN) {
          setTimeout(() => {
            const url = `http://127.0.0.1:${port}`;
            const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
            require('child_process').exec(cmd, () => {});
          }, 1500);
        }
        child.on('exit', (code) => process.exit(code || 0));
        return;
      }
    }
  }
  say('\n  部署完成。\n');
  process.exit(0);
})().catch((e) => { console.error(c.err('\n部署失败：' + e.message)); process.exit(1); });
