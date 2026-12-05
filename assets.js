// 静态资源导入表
// 只有被显式 import 的文件才会被 bun build --compile 嵌入可执行文件。
//
// 源码模式：import 返回磁盘绝对路径字符串。
// 打包模式：import 返回 B:/~BUN/root/index-<hash>.html 这样的虚拟路径，
//          对应 Bun.embeddedFiles 里的同名条目（Blob）。
//          所以不能按原文件名查表，必须按 import 顺序与 embeddedFiles 对齐。
import indexHtml from './public/index.html' with { type: 'file' };
import appJs from './public/app.js' with { type: 'file' };
import markdownJs from './public/markdown.js' with { type: 'file' };
import uiJs from './public/ui.js' with { type: 'file' };
import panelsJs from './public/panels.js' with { type: 'file' };
import panels2Js from './public/panels2.js' with { type: 'file' };
import addmodelJs from './public/addmodel.js' with { type: 'file' };
import composerJs from './public/composer.js' with { type: 'file' };
import notifyJs from './public/notify.js' with { type: 'file' };
import iconsJs from './public/icons.js' with { type: 'file' };
import widgetsJs from './public/widgets.js' with { type: 'file' };
import harnessJs from './public/harness.js' with { type: 'file' };
import themeJs from './public/theme.js' with { type: 'file' };
import styleCss from './public/style.css' with { type: 'file' };
import chatCss from './public/chat.css' with { type: 'file' };
import statusCss from './public/status.css' with { type: 'file' };
import panelsCss from './public/panels.css' with { type: 'file' };
import themeCss from './public/theme.css' with { type: 'file' };
import themeFixCss from './public/theme-fix.css' with { type: 'file' };
import composerCss from './public/composer.css' with { type: 'file' };
import notifyCss from './public/notify.css' with { type: 'file' };
import animCss from './public/anim.css' with { type: 'file' };
import refineCss from './public/refine.css' with { type: 'file' };
import layoutCss from './public/layout.css' with { type: 'file' };
import previewCss from './public/preview.css' with { type: 'file' };
import ueeCss from './public/uee.css' with { type: 'file' };
import appearanceCss from './public/appearance.css' with { type: 'file' };
import releaseJs from './public/release.js' with { type: 'file' };
import faviconPng from './public/favicon.png' with { type: 'file' };
import logoSvg from './public/logo.svg' with { type: 'file' };
import logoMaskSvg from './public/logo-mask.svg' with { type: 'file' };

// 顺序必须与上面的 import 顺序严格一致
const ORDER = [
  ['/index.html', indexHtml],
  ['/app.js', appJs],
  ['/markdown.js', markdownJs],
  ['/ui.js', uiJs],
  ['/panels.js', panelsJs],
  ['/panels2.js', panels2Js],
  ['/addmodel.js', addmodelJs],
  ['/composer.js', composerJs],
  ['/notify.js', notifyJs],
  ['/icons.js', iconsJs],
  ['/widgets.js', widgetsJs],
  ['/harness.js', harnessJs],
  ['/theme.js', themeJs],
  ['/style.css', styleCss],
  ['/chat.css', chatCss],
  ['/status.css', statusCss],
  ['/panels.css', panelsCss],
  ['/theme.css', themeCss],
  ['/theme-fix.css', themeFixCss],
  ['/composer.css', composerCss],
  ['/notify.css', notifyCss],
  ['/anim.css', animCss],
  ['/refine.css', refineCss],
  ['/layout.css', layoutCss],
  ['/preview.css', previewCss],
  ['/uee.css', ueeCss],
  ['/appearance.css', appearanceCss],
  ['/release.js', releaseJs],
  ['/favicon.png', faviconPng],
  ['/logo.svg', logoSvg],
  ['/logo-mask.svg', logoMaskSvg],
];

const BUN_PREFIX = 'B:/~BUN/root/';

function isPacked() {
  try {
    return typeof Bun !== 'undefined' && Array.isArray(Bun.embeddedFiles) && Bun.embeddedFiles.length > 0;
  } catch {
    return false;
  }
}

const PACKED = isPacked();

/** 建立 URL 路径 → Blob 的映射（仅打包模式有效） */
const embeddedMap = new Map();
if (PACKED) {
  const blobs = new Map();
  for (const f of Bun.embeddedFiles) blobs.set(f.name, f);

  for (const [route, ref] of ORDER) {
    const s = String(ref);
    if (!s.startsWith(BUN_PREFIX)) continue;
    const base = s.slice(BUN_PREFIX.length); // 例如 index-ydzmm1cb.html
    const blob = blobs.get(base);
    if (blob) embeddedMap.set(route, blob);
  }
}

/** 按 URL 路径取静态资源；打包模式返回 Blob，源码模式返回绝对路径 */
export function getAsset(cleanPath) {
  if (PACKED) return embeddedMap.get(cleanPath) || null;
  const hit = ORDER.find(([r]) => r === cleanPath);
  return hit ? hit[1] : null;
}

export const hasEmbedded = () => PACKED;

export default { getAsset, hasEmbedded, packed: PACKED, count: embeddedMap.size };
