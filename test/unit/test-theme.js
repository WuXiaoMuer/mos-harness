'use strict';
// 主题切换回归测试
//
// 背景：
//  1. 「跟随系统深浅」开关只记录了 autoDark=true，却没注册 matchMedia 监听，
//     系统切换时页面纹丝不动 —— 开关形同虚设。
//  2. theme.js 在样式表之后加载，刷新时首帧先渲染默认深色再跳到用户主题，
//     出现闪白/闪黑。
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 220); } catch { return String(x); } })()); };

const js = fs.readFileSync(path.join(__dirname, '../../public/theme.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../../public/theme.css'), 'utf8');

console.log('【1】跟随系统的监听器');
t('有 watchSystem 函数', /function watchSystem\s*\(/.test(js));
t('有 unwatchSystem 函数', /function unwatchSystem\s*\(/.test(js));
t('有 stopFollowSystem 函数', /function stopFollowSystem\s*\(/.test(js));
t('注册 change 监听', /addEventListener\('change',\s*sysWatcher\)/.test(js));
t('兼容老浏览器 addListener', /mq\.addListener\(sysWatcher\)/.test(js));
t('移除监听', /removeEventListener\('change',\s*sysWatcher\)/.test(js));
t('followSystem 会启动监听', /state\.autoDark = true;[\s\S]{0,120}watchSystem\(\)/.test(js));
t('关闭时停掉监听', /stopFollowSystem[\s\S]{0,120}unwatchSystem\(\)/.test(js));
t('防重复注册', /if\s*\(sysWatcher\)\s*\{[\s\S]{0,80}return/.test(js));

console.log('\n【2】初始化恢复监听');
t('init 里按 autoDark 恢复', /if\s*\(state\.autoDark\)\s*watchSystem\(\)/.test(js));
t('不再用旧的递归写法', !/addEventListener\('change',\s*\(\)\s*=>\s*\{\s*if\s*\(state\.autoDark\)\s*followSystem\(\)/.test(js));

console.log('\n【3】面板开关接线');
t('开启走 followSystem', /if\s*\(v\)\s*followSystem\(\)/.test(js));
t('关闭走 stopFollowSystem', /else\s+stopFollowSystem\(\)/.test(js));
t('不再内联 commit', !/else\s*\{\s*state\.autoDark = false;\s*commit\(\);\s*\}/.test(js));

console.log('\n【4】防闪烁：首帧预置主题');
t('index.html 有内联预置脚本', /localStorage\.getItem\('moss-chat-theme'\)/.test(html));
t('预置脚本在样式表之前', (() => {
  const scriptIdx = html.indexOf("localStorage.getItem('moss-chat-theme')");
  const cssIdx = html.indexOf('<link rel="stylesheet"');
  return scriptIdx > 0 && cssIdx > 0 && scriptIdx < cssIdx;
})());
t('设置 data-theme', /setAttribute\('data-theme',\s*id\)/.test(html));
t('标记 boot-light', /classList\.add\('boot-light'\)/.test(html));
t('同步 theme-color', /meta\.content\s*=\s*LIGHT\[id\]/.test(html));
t('浅色清单含三个主题', /moss-light[\s\S]{0,80}lavender-light[\s\S]{0,80}warm-light/.test(html));
t('有 try/catch 兜底', /catch\s*\(e\)\s*\{\s*\/\*\s*localStorage 不可用时用默认主题/.test(html));

console.log('\n【5】浅色主题变量完整');
const need = ['--bg', '--bg-2', '--bg-3', '--line', '--text', '--text-2', '--muted', '--accent', '--ai-bubble', '--code-bg'];
const lightBlock = css.match(/\[data-theme='moss-light'\]\s*\{([\s\S]*?)\}/);
t('moss-light 有定义块', !!lightBlock);
const body = lightBlock ? lightBlock[1] : '';
for (const v of need) {
  t(`moss-light 定义了 ${v}`, new RegExp(v.replace(/-/g, '\\-') + '\\s*:').test(body));
}
t('浅色底是亮的', /--bg:\s*#f/.test(body), body.match(/--bg:[^;]*/)?.[0]);
t('浅色文字是深的', /--text:\s*#1/.test(body), body.match(/--text:[^;]*/)?.[0]);

console.log('\n【6】setTheme 行为');
t('setTheme 关掉自动跟随', /function setTheme[\s\S]{0,200}state\.autoDark = false/.test(js));
t('setTheme 校验 id 合法', /if\s*\(!PRESETS\.some\(\(p\)\s*=>\s*p\.id === id\)\)\s*return/.test(js));
t('commit 会落盘', /function commit[\s\S]{0,120}save\(\)/.test(js));
t('commit 会应用', /function commit[\s\S]{0,120}apply\(\)/.test(js));
t('commit 会同步服务端', /function commit[\s\S]{0,160}syncServer\(\)/.test(js));

console.log('\n【7】主题清单');
const presetIds = [...js.matchAll(/\{\s*id:\s*'([\w-]+)',\s*name:/g)].map((m) => m[1]);
t('至少 8 套主题', presetIds.length >= 8, presetIds.length);
t('含浅色主题', presetIds.some((x) => /light/.test(x)), presetIds);
t('含深色主题', presetIds.some((x) => /dark|slate|oled/.test(x)), presetIds);
console.log('  主题:', presetIds.join(', '));

console.log('\n【8】重工皮肤（mos-forge）');
const forge = fs.readFileSync(path.join(__dirname, '../../public/forge.css'), 'utf8');
const indexHtml = html;

t('预设已注册', presetIds.includes('mos-forge'), presetIds);
t('预设名含「重工」', /铁砧\s*·\s*重工/.test(js));
t('皮肤文件已引入', /href="\/forge\.css/.test(indexHtml));
t('皮肤限定在 forge 主题下', (forge.match(/\[data-theme='mos-forge'\]/g) || []).length > 20, (forge.match(/\[data-theme='mos-forge'\]/g) || []).length);

// 令牌完整性：与其他主题用同一套变量名，避免遗漏导致回落到默认值
const forgeBlock = /\[data-theme='mos-forge'\]\s*\{([\s\S]*?)\n\}/.exec(forge);
const block = forgeBlock ? forgeBlock[1] : '';
const REQUIRED_TOKENS = ['--bg', '--bg-2', '--bg-3', '--bg-4', '--line', '--line-soft',
  '--text', '--text-2', '--muted', '--muted-dim', '--accent', '--accent-2', '--accent-dim',
  '--danger', '--ok', '--warn', '--purple', '--user-bubble', '--user-bubble-border',
  '--ai-bubble', '--ai-bubble-border', '--code-bg', '--code-head', '--shadow', '--radius'];
const missing = REQUIRED_TOKENS.filter((k) => !new RegExp(k.replace(/-/g, '\\-') + '\\s*:').test(block));
t('色彩令牌齐全', missing.length === 0, missing);

t('主色是芥末黄', /--accent:\s*#d2b22e/i.test(block));
t('底色是中灰', /--bg:\s*#3a4049/i.test(block));
t('底色不是近黑', !/--bg:\s*#0[0-9a-f]/i.test(block), block.match(/--bg:[^;]*/)?.[0]);
t('侧栏与主底不同明度', /#323841/.test(forge), '侧栏需独立一档');
// 黄色实底只留给关键操作：新对话与发送按钮平时不能是实心黄块
t('新对话按钮不是实心黄', /#btnNewChat\s*\{[\s\S]{0,400}background:\s*transparent/.test(forge));
t('发送按钮平时不是实心黄', /\.composer-box \.send\s*\{[\s\S]{0,300}background:\s*var\(--bg-4\)/.test(forge));
t('logo 不用黄绿渐变', /\.wl-logo\s*\{[\s\S]{0,200}background:\s*var\(--text-2\)/.test(forge));
t('消息容器放宽', /\.msg\s*\{[^}]*max-width:\s*1120px/.test(forge));
t('近直角', /--radius:\s*2px/.test(block));
t('圆角档位被覆盖', /html\[data-theme='mos-forge'\]\[data-radius/.test(forge));
// 装饰克制：切角、伪元素、渐变都要少，避免「用力过猛」
const clipCount = (forge.match(/clip-path:\s*polygon/g) || []).length;
t('切角控制在 3 处以内', clipCount <= 3, clipCount);
const pseudoCount = (forge.match(/::(before|after)/g) || []).length;
t('伪元素控制在 8 处以内', pseudoCount <= 8, pseudoCount);
t('没有满屏网格', !/background-size:\s*\d+px\s+\d+px/.test(forge));
t('没有发光阴影', !/drop-shadow\(0 0 \d+px var\(--fg-glow\)\)/.test(forge));
t('保留斜纹变量供少量使用', /--fg-hazard/.test(forge));
t('保留铆钉变量供少量使用', /--fg-rivet/.test(forge));
t('浮层用毛玻璃建立层次', /backdrop-filter:\s*blur/.test(forge));
t('广告清洗器没被主题覆盖 style', !/--fg-hazard[^;]*;[\s\S]{0,200}style\s*=/.test(forge));

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
process.exit(fail ? 1 : 0);
