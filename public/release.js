'use strict';
/**
 * 发布信息层
 * - 发布版（releaseMode）：不内置模型，首屏引导用户接入中转站 / 自有 API
 * - 变现：中转站推广卡、爱发电赞助入口、可选广告位、Pro 解锁
 * 全部由 /api/release 返回的配置驱动，不写死任何链接
 */
(function () {
  let info = null;
  const el = (t, c, x) => {
    const e = document.createElement(t);
    if (c) e.className = c;
    if (x != null) e.textContent = x;
    return e;
  };

  async function load() {
    try {
      const r = await (window.authFetch || fetch)('/api/release');
      const j = await r.json();
      if (j.ok) info = j;
    } catch {}
    return info;
  }

  function openAddModel() {
    if (window.Panels?.openAddModel) window.Panels.openAddModel();
    else if (window.Panels?.openSettings) window.Panels.openSettings('models');
  }

  /** 欢迎页：接入中转站引导卡 */
  function renderWelcomeGuide() {
    if (!info?.releaseMode) return;
    const welcome = document.getElementById('welcome');
    if (!welcome || document.querySelector('.rel-guide')) return;

    const m = info.monetize || {};
    const relay = m.relay || {};
    const card = el('div', 'rel-guide');

    const head = el('div', 'rel-head');
    head.appendChild(el('span', 'rel-tag', 'GET STARTED'));
    head.appendChild(el('span', 'rel-title', '接入你的模型'));
    card.appendChild(head);

    const desc = el('div', 'rel-desc',
      '本版本不内置任何模型。填入 OpenAI 兼容的中转站地址、模型名与 Key 即可开始；' +
      '也支持 Gemini / Anthropic 原生协议。');
    card.appendChild(desc);

    const row = el('div', 'rel-actions');
    const primary = el('button', 'btn btn-primary', '接入中转站 / 自有 API');
    primary.onclick = openAddModel;
    row.appendChild(primary);

    if (relay.enabled && (relay.inviteUrl || relay.baseUrl)) {
      const promo = el('a', 'btn', relay.name ? `推荐：${relay.name}` : '使用推荐中转站');
      promo.href = relay.inviteUrl || relay.baseUrl;
      promo.target = '_blank';
      promo.rel = 'noopener noreferrer';
      row.appendChild(promo);
      if (relay.note) card.appendChild(el('div', 'rel-note', relay.note));
    }
    card.appendChild(row);

    // 插在 tips 之前
    const tips = welcome.querySelector('.welcome-tips');
    welcome.insertBefore(card, tips);
  }

  /** 侧栏底部：赞助入口 */
  function renderSponsor() {
    const foot = document.querySelector('.side-foot');
    if (!foot || document.querySelector('.rel-sponsor')) return;
    const sp = info?.monetize?.sponsor;
    if (!sp?.enabled || !sp.url) return;

    const a = el('a', 'rel-sponsor', sp.label || '赞助');
    a.href = sp.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.title = `${sp.provider || ''} ${sp.label || ''}`.trim();
    const btnTheme = document.getElementById('btnTheme');
    if (btnTheme && btnTheme.parentElement === foot) foot.insertBefore(a, btnTheme);
    else foot.appendChild(a);
  }

  /**
   * 广告位 HTML 白名单清洗器（零依赖）。
   * 管理后台配的 slotHtml 理论上可信，但一旦后台被拿下或配置被篡改，
   * 直接 innerHTML 就是存储型 XSS。这里剥掉脚本、事件属性、危险协议。
   */
  function sanitizeAdsHtml(html) {
    if (!html || typeof html !== 'string') return '';
    // 1) 干掉整段 <script> / <style> / <iframe>，以及所有 on* 事件属性
    let s = String(html)
      .replace(/<\s*(script|style|iframe|object|embed|link|meta)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
      .replace(/<\s*(script|style|iframe|object|embed|link|meta)\b[^>]*\/?>/gi, '')
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/javascript\s*:/gi, '')
      .replace(/data\s*:\s*text\/html/gi, '');

    // 2) 用模板 + 白名单遍历，丢弃不在白名单的标签/属性
    const ALLOWED_TAGS = new Set([
      'A', 'IMG', 'DIV', 'SPAN', 'P', 'BR', 'STRONG', 'B', 'EM', 'I',
      'SMALL', 'SECTION', 'ARTICLE', 'BUTTON',
    ]);
    // 注意：不放行 style。
    // style 能写 position:fixed;inset:0;z-index:99999 伪造整页登录框，
    // 也能用 background:url(...) 做像素外带，属于注入面而不是样式需求。
    // 需要样式请用 class + 内置 CSS。
    const ALLOWED_ATTR = new Set([
      'href', 'src', 'alt', 'title', 'class', 'target', 'rel', 'width', 'height',
    ]);
    const tpl = document.createElement('template');
    tpl.innerHTML = s;
    const walk = (node) => {
      const kids = [...node.childNodes];
      for (const child of kids) {
        if (child.nodeType === 1) {
          if (!ALLOWED_TAGS.has(child.tagName)) {
            // 不在白名单：换成文本，保留内容但不保留标签
            const txt = document.createTextNode(child.textContent || '');
            child.replaceWith(txt);
            continue;
          }
          for (const attr of [...child.attributes]) {
            const name = attr.name.toLowerCase();
            if (!ALLOWED_ATTR.has(name)) { child.removeAttribute(attr.name); continue; }
            // 链接协议再校验一次
            if ((name === 'href' || name === 'src') && /^(javascript|data):/i.test(attr.value.trim())) {
              child.removeAttribute(attr.name);
            }
          }
          if (child.tagName === 'A') {
            child.setAttribute('target', '_blank');
            child.setAttribute('rel', 'noopener noreferrer');
          }
          walk(child);
        }
      }
    };
    walk(tpl.content);
    return tpl.innerHTML;
  }

  /** 广告位（可关闭） */
  function renderAds() {
    const ads = info?.monetize?.ads;
    if (!ads?.enabled || !ads.slotHtml) return;
    if (ads.dismissible && localStorage.getItem('moss-ads-dismissed') === '1') return;
    if (document.querySelector('.rel-ads')) return;

    const hostMap = {
      'sidebar-foot': document.querySelector('.side-foot'),
      welcome: document.getElementById('welcome'),
      'composer-top': document.querySelector('.composer-top'),
    };
    const host = hostMap[ads.placement] || hostMap['sidebar-foot'];
    if (!host) return;

    const clean = sanitizeAdsHtml(ads.slotHtml);
    if (!clean) return;

    const wrap = el('div', 'rel-ads');
    const body = el('div', 'rel-ads-body');
    body.innerHTML = clean;
    wrap.appendChild(body);
    if (ads.dismissible) {
      const x = el('button', 'rel-ads-close', '✕');
      x.title = '关闭广告';
      x.onclick = () => {
        wrap.remove();
        localStorage.setItem('moss-ads-dismissed', '1');
      };
      wrap.appendChild(x);
    }
    host.appendChild(wrap);
  }

  /** Pro 解锁提示（仅当开启且有解锁链接） */
  function renderProHint() {
    const pro = info?.monetize?.pro;
    if (!pro?.enabled || !pro.unlockUrl) return;
    const bar = document.querySelector('.composer-bar');
    if (!bar || document.querySelector('.rel-pro')) return;
    const a = el('a', 'rel-pro', pro.price ? `PRO ${pro.price}` : '解锁 PRO');
    a.href = pro.unlockUrl;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    if (pro.features?.length) a.title = pro.features.join(' · ');
    const spacer = bar.querySelector('.pv-tool-spacer') || null;
    bar.appendChild(a);
  }

  function init() {
    load().then(() => {
      renderWelcomeGuide();
      renderSponsor();
      renderAds();
      renderProHint();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.Release = { reload: load, info: () => info, sanitizeAdsHtml };
})();
