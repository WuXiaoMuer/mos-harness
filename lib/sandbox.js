'use strict';
/**
 * 安全沙箱：为插件和 AI 自造工具提供隔离执行环境
 *
 * 核心问题：往 vm.createContext 里塞宿主 realm 的对象（JSON / Math / Buffer 等），
 * 攻击者可以用 `JSON.constructor.constructor('return process')()` 沿 constructor 链
 * 爬回宿主 realm，拿到真正的 process / require，进而读写任意文件、执行任意命令。
 *
 * 解法：所有对象都在沙箱内部重新求值生成（realm-native），
 * constructor 链只指向沙箱自己的 Function，逃不出去。
 *
 * 模式（由部署者通过环境变量 MOSS_SANDBOX_MODE 决定）：
 *   strict  默认。完全隔离，只能通过显式授权的能力访问外部
 *   compat  兼容模式。额外注入部分宿主能力（如真实 Buffer），换取生态兼容性，
 *           仍然堵死 constructor 链，但攻击面略大
 *   off     关闭沙箱（仅本地调试用，绝不要用于对外部署）
 */

const vm = require('vm');

const MODE = (() => {
  const m = String(process.env.MOSS_SANDBOX_MODE || 'strict').toLowerCase();
  return ['strict', 'compat', 'off'].includes(m) ? m : 'strict';
})();

// 沙箱内可用的原语清单（全部在 realm 内部重建）
const SAFE_GLOBALS = [
  'Object', 'Array', 'String', 'Number', 'Boolean', 'Symbol',
  'Math', 'JSON', 'Date', 'RegExp', 'Error', 'TypeError', 'RangeError',
  'SyntaxError', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise',
  'ArrayBuffer', 'Uint8Array', 'Int8Array', 'Uint16Array', 'Int16Array',
  'Uint32Array', 'Int32Array', 'Float32Array', 'Float64Array',
  'DataView', 'TextEncoder', 'TextDecoder',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite',
  'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI',
  'NaN', 'Infinity', 'undefined',
];

/**
 * 创建一个纯净的沙箱上下文。
 * 所有原语都在 context 内部重新求值，不与宿主共享。
 *
 * @param {object} [opts] { extra: { name: fn }, mode }
 * @returns {object} vm context
 */
function createSecureContext(opts = {}) {
  const mode = opts.mode || MODE;
  if (mode === 'off') {
    // 调试模式：直接用宿主对象，速度最快，但没有任何隔离
    const box = { console };
    for (const name of SAFE_GLOBALS) {
      try { box[name] = globalThis[name]; } catch { /* ignore */ }
    }
    box.Buffer = Buffer;
    box.setTimeout = setTimeout;
    box.clearTimeout = clearTimeout;
    box.URL = URL;
    box.URLSearchParams = URLSearchParams;
    Object.assign(box, opts.extra || {});
    const ctx = vm.createContext(box);
    ctx.__MOSS_SANDBOX_OFF__ = true;
    return ctx;
  }

  // 建一个 context。vm.createContext 会给它一套完整的 JS 内置对象
  //（Object / Array / JSON / Math / TextEncoder 等），且这套对象属于沙箱 realm，
  // 与宿主的不共享。这正是我们要的：直接用它，不要从宿主塞。
  const ctx = vm.createContext({});
  const prefix = opts.logPrefix || '[sandbox]';

  // 关键收尾：封掉 globalThis.constructor 这条逃逸路径。
  // vm.createContext({}) 的全局对象本身没有 constructor，
  // 沿原型链会摸到宿主 realm 的函数，于是 globalThis.constructor.constructor
  // 就能拿到宿主 Function。这里在沙箱内部把 constructor 显式定义为 undefined。
  vm.runInContext(`
    (function () {
      try {
        Object.defineProperty(globalThis, 'constructor', {
          value: undefined, writable: false, enumerable: false, configurable: false,
        });
      } catch (e) { /* 已有不可配置的同名属性，忽略 */ }
      try {
        Object.defineProperty(Object.prototype, 'constructor', {
          value: Object, writable: true, enumerable: false, configurable: true,
        });
      } catch (e) { /* ignore */ }
    })()
  `, ctx);

  // 验证一下：确认 TextEncoder 这类 Web 标准 API 在沙箱里可用。
  // vm 的 context 只有 ECMAScript 内置对象，没有 Web 标准 API，
  // 所以 TextEncoder / URL 必须自己补。补的时候用沙箱内部求值构造，
  // 避免引入宿主 realm 的 constructor 链。
  const missing = vm.runInContext(`
    (function () {
      const need = ['TextEncoder', 'TextDecoder', 'URL', 'URLSearchParams'];
      const out = [];
      for (const n of need) {
        try { if (typeof eval(n) === 'undefined') out.push(n); } catch (e) { out.push(n); }
      }
      return out;
    })()
  `, ctx);

  for (const name of missing) {
    if (name === 'TextEncoder') {
      // 纯 JS 实现的 UTF-8 编码器，在沙箱内定义
      vm.runInContext(`
        globalThis.TextEncoder = class TextEncoder {
          get encoding() { return 'utf-8'; }
          encode(str) {
            const s = String(str == null ? '' : str);
            const out = [];
            for (let i = 0; i < s.length; i++) {
              let c = s.charCodeAt(i);
              if (c < 0x80) out.push(c);
              else if (c < 0x800) {
                out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
              } else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
                const c2 = s.charCodeAt(i + 1);
                if (c2 >= 0xDC00 && c2 <= 0xDFFF) {
                  const cp = 0x10000 + ((c - 0xD800) << 10) + (c2 - 0xDC00);
                  out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
                  i++;
                } else { out.push(0xEF, 0xBF, 0xBD); }
              } else if (c >= 0xD800 && c <= 0xDFFF) {
                out.push(0xEF, 0xBF, 0xBD);
              } else {
                out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
              }
            }
            return new Uint8Array(out);
          }
          encodeInto(str, dest) {
            const bytes = this.encode(str);
            const n = Math.min(bytes.length, dest.length);
            for (let i = 0; i < n; i++) dest[i] = bytes[i];
            return { read: str.length, written: n };
          }
        };
      `, ctx);
    } else if (name === 'TextDecoder') {
      vm.runInContext(`
        globalThis.TextDecoder = class TextDecoder {
          constructor(label) { this.encoding = label || 'utf-8'; }
          decode(buf) {
            if (buf == null) return '';
            const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
            let s = '';
            for (let i = 0; i < bytes.length;) {
              const b = bytes[i];
              if (b < 0x80) { s += String.fromCharCode(b); i++; }
              else if ((b & 0xE0) === 0xC0) { s += String.fromCharCode(((b & 0x1F) << 6) | (bytes[i + 1] & 0x3F)); i += 2; }
              else if ((b & 0xF0) === 0xE0) { s += String.fromCharCode(((b & 0x0F) << 12) | ((bytes[i + 1] & 0x3F) << 6) | (bytes[i + 2] & 0x3F)); i += 3; }
              else if ((b & 0xF8) === 0xF0) {
                const cp = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3F) << 12) | ((bytes[i + 2] & 0x3F) << 6) | (bytes[i + 3] & 0x3F);
                const v = cp - 0x10000;
                s += String.fromCharCode(0xD800 + (v >> 10), 0xDC00 + (v & 0x3FF));
                i += 4;
              } else { s += '\\uFFFD'; i++; }
            }
            return s;
          }
        };
      `, ctx);
    } else if (name === 'URL' || name === 'URLSearchParams') {
      // URL 功能复杂，用宿主实现但包 Proxy
      const hostVal = globalThis[name];
      if (hostVal) ctx[name] = wrapHostObject(hostVal);
    }
  }

  // console：包一层，保证宿主日志里能区分来源。
  // 这个对象来自宿主 realm，必须用 Proxy 封住 constructor 链。
  const rawConsole = {
    log: (...a) => console.log(prefix, ...a),
    warn: (...a) => console.warn(prefix, ...a),
    error: (...a) => console.error(prefix, ...a),
    info: (...a) => console.info(prefix, ...a),
  };
  ctx.console = wrapHostObject(rawConsole);

  // 定时器：包一层，限制在沙箱外真正调度
  const timers = new Set();
  const rawTimers = {
    setTimeout(fn, ms, ...args) {
      if (typeof fn !== 'function') throw new TypeError('setTimeout 需要函数');
      const t = setTimeout(() => {
        timers.delete(t);
        try { fn(...args); } catch (e) { console.error(prefix, 'timer error:', e.message); }
      }, Math.min(Number(ms) || 0, 60000));
      timers.add(t);
      return t;
    },
    clearTimeout(t) { timers.delete(t); clearTimeout(t); },
    setImmediate(fn, ...args) { return rawTimers.setTimeout(fn, 0, ...args); },
    queueMicrotask(fn) { Promise.resolve().then(fn); },
  };
  ctx.setTimeout = wrapHostObject(rawTimers.setTimeout);
  ctx.clearTimeout = wrapHostObject(rawTimers.clearTimeout);
  ctx.setImmediate = wrapHostObject(rawTimers.setImmediate);
  ctx.queueMicrotask = wrapHostObject(rawTimers.queueMicrotask);
  ctx.setInterval = () => { throw new Error('沙箱内不允许 setInterval'); };

  // URL 相关：沙箱内部没有，用宿主包一层（只读 API）
  ctx.URL = wrapHostObject(URL);
  ctx.URLSearchParams = wrapHostObject(URLSearchParams);

  if (mode === 'compat') {
    // 兼容模式：给真实 Buffer，用 Proxy 挡住 constructor
    ctx.Buffer = wrapHostObject(Buffer);
  } else {
    // strict：沙箱内部的简化 Buffer（纯 realm-native，无宿主引用）
    ctx.Buffer = makeSafeBuffer(ctx);
  }

  // 附加能力（net/fs/shell 等），由调用方按权限注入。
  // 这些是宿主函数，一律包 Proxy；但 opts.raw 里的键原样放入（用于纯数据容器）。
  if (opts.raw) {
    for (const [k, v] of Object.entries(opts.raw)) ctx[k] = v;
  }
  if (opts.extra) {
    for (const [k, v] of Object.entries(opts.extra)) {
      ctx[k] = typeof v === 'function' || (v && typeof v === 'object') ? wrapHostObject(v) : v;
    }
  }

  // 提供沙箱内部的 CommonJS 容器。
  // 关键：在沙箱里创建，这样 module.exports 得到的对象属于沙箱 realm，
  // 后续被宿主拿去用时是普通数据，不会把 constructor 链带过去。
  if (opts.commonjs) {
    vm.runInContext(`
      globalThis.module = { exports: {} };
      globalThis.exports = globalThis.module.exports;
    `, ctx);
  }

  // 记录清理函数
  ctx.__moss_cleanup__ = () => {
    for (const t of timers) { try { clearTimeout(t); } catch { /* ignore */ } }
    timers.clear();
  };

  return ctx;
}

/**
 * 把宿主对象安全地送进沙箱。
 *
 * 危险点：任何宿主 realm 的对象，`.constructor` 都指向宿主的 Function，
 * 于是 `obj.constructor.constructor('return process')()` 就能拿到宿主 process。
 *
 * 做法：用 Proxy 拦截 `constructor` / `__proto__` / `prototype` 三个键，
 * 一律返回 undefined；函数则绑定到宿主对象上再传出，避免 this 泄漏。
 * 注意：这只挡直接属性访问，所以调用方仍应尽量用 realm-native 对象。
 */
function wrapHostObject(obj, depth = 0) {
  if (obj === null || obj === undefined) return obj;
  const t = typeof obj;
  if (t === 'string' || t === 'number' || t === 'boolean') return obj;
  if (t === 'function') {
    // 函数 / class：用 Proxy 包一层，保留 new 语义
    return new Proxy(obj, {
      get(target, prop) {
        if (prop === 'constructor' || prop === '__proto__' || prop === 'prototype') {
          // 只有当我们自己需要 prototype 时才放行给 native
          return undefined;
        }
        const v = Reflect.get(target, prop);
        if (typeof v === 'function') return wrapHostObject(v, depth + 1);
        if (v && typeof v === 'object' && depth < 2) return wrapHostObject(v, depth + 1);
        return v;
      },
      apply(target, thisArg, args) {
        // 关键：沙箱里调用 obj.method() 时 thisArg 是沙箱 realm 的代理对象，
        // 直接传给宿主会出错。统一绑回原始宿主对象，语义上等价，
        // 同时避免 this 把沙箱对象带回宿主。
        return obj.apply(obj, args);
      },
      construct(target, args) {
        // class 构造：正常 new，但返回的实例不能再暴露 constructor
        return wrapHostObject(new target(...args), depth + 1);
      },
    });
  }
  if (t === 'object') {
    return new Proxy(obj, {
      get(target, prop, receiver) {
        if (prop === 'constructor' || prop === '__proto__' || prop === 'prototype') return undefined;
        const v = Reflect.get(target, prop, receiver);
        if (typeof v === 'function') {
          // 方法：绑到宿主对象上，避免沙箱内改 this
          return wrapHostObject(v, depth + 1);
        }
        if (v && typeof v === 'object' && depth < 2) return wrapHostObject(v, depth + 1);
        return v;
      },
      set(target, prop, value) {
        // 允许沙箱改这些对象的属性（如 console.log 的字段）
        Reflect.set(target, prop, value);
        return true;
      },
    });
  }
  return obj;
}
/**
 * 在沙箱内部生成 Buffer 替身。
 *
 * 关键：这段代码必须用 vm.runInContext 在沙箱里求值，
 * 否则返回的函数是宿主 realm 的，constructor 链又能爬回宿主。
 */
function makeSafeBuffer(ctx) {
  const code = `
    (function () {
      const U8 = Uint8Array;
      const TE = TextEncoder;
      const TD = TextDecoder;

      function SafeBuffer(input) {
        if (typeof input === 'string') {
          const bytes = new TE().encode(input);
          const u = new U8(bytes.length);
          u.set(bytes);
          return u;
        }
        if (typeof input === 'number') return new U8(Math.max(0, input));
        if (input instanceof U8) return input;
        if (Array.isArray(input)) {
          const u = new U8(input.length);
          u.set(input);
          return u;
        }
        return new U8(0);
      }

      SafeBuffer.from = function (input) { return SafeBuffer(input); };
      SafeBuffer.alloc = function (n) { return new U8(Math.max(0, Number(n) || 0)); };
      SafeBuffer.byteLength = function (s) {
        if (typeof s === 'string') return new TE().encode(s).length;
        return s && s.length ? s.length : 0;
      };
      SafeBuffer.concat = function (list) {
        let total = 0;
        for (const b of list) total += (b.length || 0);
        const out = new U8(total);
        let off = 0;
        for (const b of list) { out.set(b, off); off += b.length || 0; }
        return out;
      };
      SafeBuffer.isBuffer = function () { return false; };
      SafeBuffer.toString = function (buf) {
        if (typeof buf === 'string') return buf;
        if (buf instanceof U8) return new TD().decode(buf);
        return String(buf);
      };
      return SafeBuffer;
    })()
  `;
  return vm.runInContext(code, ctx);
}

/**
 * 在沙箱里执行一段代码，带超时和结果隔离。
 *
 * @param {object} ctx     createSecureContext 的返回值
 * @param {string} code    要执行的函数体（会用 async function 包起来）
 * @param {object} [opts]  { timeout, filename }
 * @returns {Promise<any>}
 */
async function runInContext(ctx, code, opts = {}) {
  const timeout = Math.max(100, Math.min(Number(opts.timeout) || 8000, 60000));
  const filename = opts.filename || 'sandbox.js';

  let script;
  try {
    script = new vm.Script(`(async function(){\n${code}\n})()`, { filename });
  } catch (e) {
    throw new Error('语法错误: ' + e.message);
  }

  const p = script.runInContext(ctx, { timeout });

  // 同步部分已经被 vm 的 timeout 限制；异步部分（await 挂起）需要额外兜底。
  // 注意：定时器必须 ref，否则 process 可能在 race 结束前就退出。
  let timer = null;
  const timeoutPromise = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(`执行超时（${timeout}ms）`)), timeout);
  });

  try {
    return await Promise.race([Promise.resolve(p), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 当前沙箱模式 */
function mode() {
  return MODE;
}

/** 把任意值转成能安全穿过沙箱边界的形式（深拷贝到沙箱 realm） */
function toSandboxValue(ctx, value) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return value;
  if (t === 'function') return undefined;   // 函数不跨界
  try {
    // 用 JSON 往返，得到沙箱 realm 的对象
    const json = JSON.stringify(value);
    if (json === undefined) return undefined;
    return vm.runInContext(`(${json})`, ctx);
  } catch {
    return undefined;
  }
}

/** 把沙箱里产生的值转回宿主 realm（只接受 JSON 可序列化的） */
function fromSandboxValue(value, maxBytes = 1 << 20) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string') return value.length > maxBytes ? value.slice(0, maxBytes) + '…' : value;
  if (t === 'number' || t === 'boolean') return value;
  if (t === 'function') return '[Function]';
  try {
    const s = JSON.stringify(value);
    if (s === undefined) return String(value);
    if (s.length > maxBytes) return s.slice(0, maxBytes) + '…';
    return JSON.parse(s);
  } catch {
    return String(value);
  }
}

module.exports = {
  createSecureContext,
  runInContext,
  toSandboxValue,
  fromSandboxValue,
  mode,
  MODE,
  SAFE_GLOBALS,
};
