'use strict';
// 鉴权与注入回归测试（对应前端审计发现）
// 主要是静态检查 server.js 的关键守卫是否到位，配合少量运行时验证
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '../..');
const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

let pass = 0;
let fail = 0;
const t = (n, c, x) => {
  c ? pass++ : fail++;
  console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 240); } catch { return String(x); } })());
};

console.log('【1】ADMIN_WRITE 必须覆盖能执行代码的入口');
const awMatch = /const ADMIN_WRITE\s*=\s*\/(.+?)\/;/.exec(serverSrc);
const aw = awMatch ? awMatch[1] : '';
t('找到 ADMIN_WRITE 定义', aw.length > 0);
for (const seg of ['harness', 'plugins', 'toolsmith']) {
  t(`覆盖 ${seg}`, aw.includes(seg), aw.slice(0, 120));
}
t('仍覆盖 configs', aw.includes('configs'));
t('仍覆盖 users', aw.includes('users'));

console.log('\n【2】file/open 不拼命令字符串');
const openIdx = serverSrc.indexOf("p === '/api/file/open'");
const openBlock = serverSrc.slice(openIdx, openIdx + 2200);
t('用 execFile', /execFile\s*\(/.test(openBlock));
t('不用 exec(', !/const\s*\{\s*exec\s*\}\s*=\s*require\('child_process'\)/.test(openBlock));
// 只检查去掉注释后的代码，避免把说明文字当成实现
const openCode = openBlock
  .split('\n')
  .filter((l) => !/^\s*\/\//.test(l) && !/^\s*\*/.test(l))
  .join('\n');
t('没有模板串拼路径', !/`[^`]*\$\{\s*abs\s*\}[^`]*`/.test(openCode), 'template-literal interpolation found');
t('传参数数组', /\['\/c',\s*'start'/.test(openBlock) || /'\/select,'/.test(openBlock));

console.log('\n【3】回收站接口有归属校验');
const trashIdx = serverSrc.indexOf('const mTrash =');
const trashBlock = serverSrc.slice(trashIdx, trashIdx + 1200);
const delPart = trashBlock.slice(trashBlock.indexOf("method === 'DELETE'"), trashBlock.indexOf("method === 'GET'"));
const getPart = trashBlock.slice(trashBlock.indexOf("method === 'GET'"));
t('DELETE 校验 canWrite', /canWrite\(req/.test(delPart), delPart.slice(0, 200));
t('GET 校验 canSee', /canSee\(req/.test(getPart), getPart.slice(0, 200));

console.log('\n【4】插件不能覆盖内置工具');
const postIdx = serverSrc.indexOf("p === '/api/harness/tools' && method === 'POST'");
const postBlock = serverSrc.slice(postIdx, postIdx + 800);
t('注册前检查已有工具', /TOOL_REG\.get\(body\.name\)/.test(postBlock));
t('拒绝覆盖非 plugin 来源', /existing\.source !== 'plugin'/.test(postBlock));

const plugSrc = fs.readFileSync(path.join(ROOT, 'lib/plugins.js'), 'utf8');
t('插件内部也拦截重名', /existing\.source !== 'plugin'/.test(plugSrc));

console.log('\n【5】预览面板 Esc 监听会解绑');
const uiSrc = fs.readFileSync(path.join(ROOT, 'public/ui.js'), 'utf8');
const closeIdx = uiSrc.indexOf('const close = () => {');
t('找到 close 定义', closeIdx > 0);
const closeBody = uiSrc.slice(closeIdx, closeIdx + 500);
t('close 里 removeEventListener', /removeEventListener\('keydown'/.test(closeBody), closeBody.slice(0, 200));
t('有 closed 幂等标记', /let closed = false/.test(uiSrc.slice(closeIdx - 300, closeIdx + 100)));

console.log('\n【6】二进制预览不拼 innerHTML');
t('不再用 innerHTML 拼 ext', !/hint\.innerHTML\s*=/.test(uiSrc));
t('改用 el() 构造', /pv-bin-icon',\s*'📦'/.test(uiSrc));

console.log('\n【7】markdown 预览读对全局');
const outSrc = fs.readFileSync(path.join(ROOT, 'public/output.js'), 'utf8');
t('使用 window.MD', /window\.MD\s*&&\s*window\.MD\.render/.test(outSrc));
const mdSrc = fs.readFileSync(path.join(ROOT, 'public/markdown.js'), 'utf8');
t('markdown.js 确实导出 MD', /window\.MD\s*=/.test(mdSrc));

console.log('\n【8】广告清洗器不放行 style');
const relSrc = fs.readFileSync(path.join(ROOT, 'public/release.js'), 'utf8');
// ALLOWED_ATTR 集合里不能含 'style'
const attrMatch = /const ALLOWED_ATTR = new Set\(\[([\s\S]*?)\]\)/.exec(relSrc);
t('找到白名单定义', !!attrMatch);
const attrBody = attrMatch ? attrMatch[1] : '';
t('不含 style 属性', !/['"]style['"]/.test(attrBody), attrBody.replace(/\s+/g, ' ').slice(0, 160));
t('仍保留 class', /['"]class['"]/.test(attrBody));

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
process.exit(fail ? 1 : 0);
