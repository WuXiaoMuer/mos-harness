'use strict';
/**
 * 统一 SVG 图标库（描边风格，1.6px，24x24 viewBox）
 * 用法：ICONS.clock / 或 icon('clock')
 */
(function () {
  const P = 'stroke="currentColor" fill="none" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"';

  const RAW = {
    // 时间/轮次
    clock: `<circle cx="12" cy="12" r="9" ${P}/><path d="M12 7v5l3 2" ${P}/>`,
    // 步数/层级
    steps: `<path d="M4 19h5v-5H4zM9 14h5V9H9zM14 9h5V4h-5z" ${P}/>`,
    // 速度
    gauge: `<path d="M12 21a9 9 0 1 1 9-9" ${P}/><path d="M12 12l4-4" ${P}/><circle cx="12" cy="12" r="1.5" ${P}/>`,
    // 数据库/token
    database: `<ellipse cx="12" cy="6" rx="8" ry="3" ${P}/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6" ${P}/><path d="M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6" ${P}/>`,
    // 缓存/闪电
    cache: `<path d="M13 2 4 14h7l-1 8 9-12h-7z" ${P}/>`,
    // 上下文环
    ring: `<circle cx="12" cy="12" r="8.5" ${P}/><path d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5" ${P} stroke-width="2.2"/>`,
    // 轨迹
    trace: `<circle cx="6" cy="6" r="2.2" ${P}/><circle cx="6" cy="18" r="2.2" ${P}/><circle cx="18" cy="12" r="2.2" ${P}/><path d="M8.2 6h5.8a4 4 0 0 1 0 8H8.2M9.5 15.5 11 14" ${P}/>`,
    // 文件
    file: `<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" ${P}/><path d="M14 3v5h5" ${P}/>`,
    // 文件夹
    folder: `<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" ${P}/>`,
    // 打开
    external: `<path d="M14 4h6v6" ${P}/><path d="M20 4 11 13" ${P}/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" ${P}/>`,
    // 定位
    locate: `<circle cx="12" cy="12" r="7" ${P}/><path d="M12 2v3M12 19v3M2 12h3M19 12h3" ${P}/><circle cx="12" cy="12" r="2" ${P}/>`,
    // 预览/眼睛
    eye: `<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z" ${P}/><circle cx="12" cy="12" r="2.8" ${P}/>`,
    // 工具
    wrench: `<path d="M15 3a5 5 0 0 0-4.6 7L3 17.4V21h3.6l7.4-7.4A5 5 0 1 0 15 3z" ${P}/>`,
    // 齿轮
    gear: `<circle cx="12" cy="12" r="3.2" ${P}/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-2.7 1.1V21a2 2 0 1 1-4 0v-.1A1.6 1.6 0 0 0 7.5 19.4a1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.6 1.6 0 0 0 3 14.5H3a2 2 0 1 1 0-4h.1A1.6 1.6 0 0 0 4.6 7.5a1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1.6 1.6 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a2 2 0 1 1 0 4z" ${P}/>`,
    // 盾牌
    shield: `<path d="M12 3 4 6v6c0 4.4 3.4 8.4 8 9 4.6-.6 8-4.6 8-9V6z" ${P}/>`,
    // 锁
    lock: `<rect x="4.5" y="10" width="15" height="10" rx="2" ${P}/><path d="M8 10V7a4 4 0 0 1 8 0v3" ${P}/>`,
    // 编辑/铅笔
    pencil: `<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z" ${P}/>`,
    // 刹车/限制
    gavel: `<path d="M4 20h9" ${P}/><path d="M9 4 5 8l6 6 4-4z" ${P}/><path d="M13 8l4 4" ${P}/>`,
    // 警告/提示
    alert: `<path d="M12 3 2 20h20z" ${P}/><path d="M12 9v5M12 17v.01" ${P}/>`,
    // 问号
    question: `<circle cx="12" cy="12" r="9" ${P}/><path d="M9.5 9.5a2.6 2.6 0 0 1 5 .8c0 1.7-2.5 2-2.5 3.7" ${P}/><path d="M12 17v.01" ${P}/>`,
    // 对勾
    check: `<path d="M4 12.5 9 17.5 20 6.5" ${P} stroke-width="2.2"/>`,
    // 箭头右
    arrowRight: `<path d="M5 12h14M13 6l6 6-6 6" ${P}/>`,
    // 加号
    plus: `<path d="M12 5v14M5 12h14" ${P}/>`,
    // 亮度/太阳
    sun: `<circle cx="12" cy="12" r="4" ${P}/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M19 5l-1.5 1.5M6.5 17.5 5 19" ${P}/>`,
    // 月亮
    moon: `<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z" ${P}/>`,
    // 灯泡（思考）
    bulb: `<path d="M9 18h6M10 21h4" ${P}/><path d="M12 3a6 6 0 0 0-3.5 10.9c.4.3.5.8.5 1.3V16h6v-.8c0-.5.1-1 .5-1.3A6 6 0 0 0 12 3z" ${P}/>`,
    // 播放
    play: `<path d="M7 4.5v15l13-7.5z" ${P}/>`,
    // 停止
    stop: `<rect x="6" y="6" width="12" height="12" rx="2" ${P}/>`,
    // 回形针
    clip: `<path d="M20 11.5 11.5 20a5 5 0 0 1-7-7l8.5-8.5a3.5 3.5 0 0 1 5 5L10 18a2 2 0 0 1-3-3l7-7" ${P}/>`,
    // 发送
    send: `<path d="M21 3 10.5 13.5" ${P}/><path d="M21 3 14 21l-3.5-7.5L3 10z" ${P}/>`,
    // 铃铛
    bell: `<path d="M18 9a6 6 0 0 0-12 0c0 6-2 7-2 7h16s-2-1-2-7" ${P}/><path d="M10.5 20a2 2 0 0 0 3 0" ${P}/>`,
    // 调色板
    palette: `<path d="M12 3a9 9 0 1 0 0 18c1.2 0 1.8-.8 1.8-1.8 0-1.8 1.2-2.2 2.7-2.2H18a4 4 0 0 0 4-4c0-5-4.5-10-10-10z" ${P}/><circle cx="8" cy="10" r="1.2" fill="currentColor" stroke="none"/><circle cx="12" cy="7.5" r="1.2" fill="currentColor" stroke="none"/><circle cx="16" cy="10" r="1.2" fill="currentColor" stroke="none"/>`,
    // 三点
    more: `<circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/>`,
    // 叉
    close: `<path d="M6 6l12 12M18 6 6 18" ${P}/>`,
    // 刷新
    refresh: `<path d="M20 11a8 8 0 1 0-2.3 5.7" ${P}/><path d="M20 5v6h-6" ${P}/>`,
    // 消息
    message: `<path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9 9 0 0 1-4-.9L3 20.5l1.5-4.4A8.4 8.4 0 0 1 12.5 3 8.4 8.4 0 0 1 21 11.5z" ${P}/>`,
  };

  function icon(name, size = 13, cls = '') {
    const body = RAW[name];
    if (!body) return '';
    return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" class="${cls}" aria-hidden="true">${body}</svg>`;
  }

  /** 返回 DOM 节点版本的图标 */
  function iconEl(name, size = 13) {
    const d = document.createElement('span');
    d.style.cssText = 'display:inline-flex;align-items:center;justify-content:center';
    d.innerHTML = icon(name, size);
    return d.firstChild || d;
  }

  window.Icons = { icon, iconEl, RAW, names: Object.keys(RAW) };
})();
