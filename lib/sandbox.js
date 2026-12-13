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
  const timers = new Set();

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
    }
  }

  // ── 宿主能力桥 ──
  //
  // 关键约束：沙箱里绝对不能出现宿主 realm 的对象。
  // 只要出现，攻击者就能沿 getPrototypeOf(x).constructor 拿到宿主 Function，
  // 进而 `Function('return process')()`。Proxy 只挡 get，挡不住
  // Object.getPrototypeOf / Reflect.getPrototypeOf（实测可绕过）。
  //
  // 做法：
  //   1. 宿主把能力登记到一个「只在本函数作用域可见」的闭包表里
  //   2. 在沙箱内部 runInContext 生成包装函数，闭包里持有桥名（字符串）
  //   3. 沙箱通过 __moss_bridge__（宿主函数）调用，但这个全局在包装器
  //      建立后立刻删除，沙箱代码拿不到它
  //   4. 于是沙箱里所有可见函数都是沙箱 realm 的，原型链干净

  const hostCaps = opts.extra || {};

  // 支持两种形态：
  //   1. extra 的值是函数      → 沙箱里得到同名函数
  //   2. extra 的值是对象      → 对象里每个函数方法都注册成 name.method，
  //                              沙箱里重建同名对象（如 sys.cpus()）
  // 只有函数会被桥接；纯数据对象（args / ctx）直接深拷贝进沙箱。
  const flatCaps = {};     // 桥接表：'sys.cpus' -> fn
  const objShape = {};     // 'sys' -> ['cpus', 'uptime', ...]
  const dataCaps = {};     // 纯数据，走 JSON

  for (const [k, v] of Object.entries(hostCaps)) {
    if (typeof v === 'function') {
      flatCaps[k] = v;
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      // 对象里可能同时有函数方法和纯数据属性（如 sys.platform + sys.cpus()）
      const methods = [];
      const props = {};
      for (const [mk, mv] of Object.entries(v)) {
        if (typeof mv === 'function') {
          flatCaps[`${k}.${mk}`] = mv;
          methods.push(mk);
        } else if (mv === null || ['string', 'number', 'boolean'].includes(typeof mv)) {
          props[mk] = mv;
        } else if (mv && typeof mv === 'object') {
          props[mk] = mv;   // 纯数据子对象，走 JSON
        }
      }
      if (methods.length) objShape[k] = { methods, props };
      else dataCaps[k] = v;
    } else {
      dataCaps[k] = v;
    }
  }

  const bridge = (name, argsJson) => {
    const fn = flatCaps[name];
    if (typeof fn !== 'function') throw new Error(`沙箱能力不存在: ${name}`);
    let args;
    try { args = JSON.parse(argsJson); } catch { args = []; }
    const out = fn(...args);
    // 结果必须序列化后才能跨回沙箱
    return JSON.stringify(fromSandboxValue(out, 4 << 20));
  };

  // 把桥挂上，让沙箱内包装器能闭包捕获它
  ctx.__moss_bridge__ = bridge;

  // 在沙箱内部建立所有包装器，然后销毁桥
  const bridgeNames = Object.keys(flatCaps).map((k) => JSON.stringify(k)).join(',');
  const shapesJson = JSON.stringify(objShape);
  try {
    vm.runInContext(`
      (function () {
        const host = globalThis.__moss_bridge__;
        // 立刻从全局删除，后续沙箱代码再也拿不到宿主函数
        try { delete globalThis.__moss_bridge__; } catch (e) {}

        const call = (name, args) => {
          const raw = host(name, JSON.stringify(args));
          const v = JSON.parse(raw);
          return v === null ? null : v;
        };

        // 为每个宿主能力生成一个沙箱 realm 的函数
        const names = [${bridgeNames}];
        for (const name of names) {
          if (name.indexOf('.') < 0) {
            globalThis[name] = function () {
              return call(name, Array.prototype.slice.call(arguments));
            };
          }
        }

        // 对象形态：sys / fs 这类，重建同名对象，方法指向各自的桥
        const shapes = ${shapesJson};
        for (const objName of Object.keys(shapes)) {
          const shape = shapes[objName];
          const o = {};
          // 先放纯数据属性（如 sys.platform）
          const props = shape.props || {};
          for (const p of Object.keys(props)) o[p] = props[p];
          // 再挂函数方法（如 sys.cpus()）
          for (const m of shape.methods) {
            o[m] = (function (full) {
              return function () {
                return call(full, Array.prototype.slice.call(arguments));
              };
            })(objName + '.' + m);
          }
          globalThis[objName] = o;
        }
      })()
    `, ctx);
  } catch (e) {
    throw new Error('沙箱能力桥建立失败: ' + e.message);
  }

  // 纯数据能力：直接放进沙箱（走 JSON 拷贝，得到沙箱 realm 的对象）
  for (const [k, v] of Object.entries(dataCaps)) {
    try {
      ctx[k] = vm.runInContext(`(${JSON.stringify(v)})`, ctx);
    } catch {
      ctx[k] = null;
    }
  }

  // console：同样走桥，且能接受任意参数（先序列化再传）
  ctx.console = makeSandboxConsole(ctx, prefix);

  // 定时器：在沙箱内实现，宿主只负责真正的调度
  const timerCap = {
    setTimeout(fn, ms, args) {
      if (typeof fn !== 'function') throw new TypeError('setTimeout 需要函数');
      const t = setTimeout(() => {
        timers.delete(t);
        try { fn(...(args || [])); } catch (e) { console.error(prefix, 'timer error:', e.message); }
      }, Math.min(Number(ms) || 0, 60000));
      timers.add(t);
      return t;
    },
    clearTimeout(handle) { timers.delete(handle); clearTimeout(handle); },
  };
  ctx.__moss_timer__ = wrapHostObjectMinimal(timerCap);
  vm.runInContext(`
    (function () {
      const host = globalThis.__moss_timer__;
      try { delete globalThis.__moss_timer__; } catch (e) {}
      globalThis.setTimeout = function (fn, ms) {
        const extra = Array.prototype.slice.call(arguments, 2);
        return host.setTimeout(fn, ms, extra);
      };
      globalThis.clearTimeout = function (t) { host.clearTimeout(t); };
      globalThis.setImmediate = function (fn) {
        const extra = Array.prototype.slice.call(arguments, 1);
        return host.setTimeout(fn, 0, extra);
      };
      globalThis.setInterval = function () { throw new Error('沙箱内不允许 setInterval'); };
      globalThis.queueMicrotask = function (fn) { Promise.resolve().then(fn); };
    })()
  `, ctx);

  // URL / URLSearchParams：宿主实现在沙箱内暴露会带回 constructor 链
  //（实测 Object.getPrototypeOf(URL).constructor 能拿到宿主 Function）。
  // 所以这里用纯 JS 在沙箱内部实现一个够用的版本。
  vm.runInContext(`
    (function () {
      function URLSearchParams(init) {
        this._m = [];
        if (typeof init === 'string') {
          const s = init.replace(/^\\?/, '');
          if (s) for (const pair of s.split('&')) {
            const i = pair.indexOf('=');
            const k = i < 0 ? pair : pair.slice(0, i);
            const v = i < 0 ? '' : pair.slice(i + 1);
            this._m.push([decodeURIComponent(k.replace(/\\+/g, ' ')), decodeURIComponent(v.replace(/\\+/g, ' '))]);
          }
        } else if (init && typeof init === 'object') {
          const keys = Array.isArray(init) ? init : Object.keys(init).map(function (k) { return [k, init[k]]; });
          for (const kv of keys) this._m.push([String(kv[0]), String(kv[1])]);
        }
      }
      URLSearchParams.prototype.get = function (k) {
        for (const kv of this._m) if (kv[0] === k) return kv[1];
        return null;
      };
      URLSearchParams.prototype.has = function (k) { return this.get(k) !== null; };
      URLSearchParams.prototype.getAll = function (k) {
        const out = [];
        for (const kv of this._m) if (kv[0] === k) out.push(kv[1]);
        return out;
      };
      URLSearchParams.prototype.set = function (k, v) {
        for (const kv of this._m) if (kv[0] === k) { kv[1] = String(v); return; }
        this._m.push([String(k), String(v)]);
      };
      URLSearchParams.prototype.append = function (k, v) { this._m.push([String(k), String(v)]); };
      URLSearchParams.prototype['delete'] = function (k) { this._m = this._m.filter(function (kv) { return kv[0] !== k; }); };
      URLSearchParams.prototype.toString = function () {
        return this._m.map(function (kv) {
          return encodeURIComponent(kv[0]) + '=' + encodeURIComponent(kv[1]);
        }).join('&');
      };
      URLSearchParams.prototype.forEach = function (fn, thisArg) {
        for (const kv of this._m) fn.call(thisArg, kv[1], kv[0], this);
      };
      Object.defineProperty(URLSearchParams.prototype, 'size', {
        get: function () { return this._m.length; },
      });

      const PROTO_RE = /^([a-z][a-z0-9+.-]*:)/i;
      function URL(url, base) {
        let s = String(url == null ? '' : url);
        let b = null;
        if (base) {
          b = base instanceof URL ? base : new URL(base);
          if (!PROTO_RE.test(s)) {
            if (s.startsWith('//')) s = b.protocol + s;
            else if (s.startsWith('/')) s = b.protocol + '//' + b.host + s;
            else if (s.startsWith('?')) s = b.protocol + '//' + b.host + b.pathname + s;
            else {
              const dir = b.pathname.replace(/[^/]*$/, '');
              s = b.protocol + '//' + b.host + dir + s;
            }
          }
        }
        const m = /^([a-z][a-z0-9+.-]*:)(\\/\\/([^/?#]*))?([^?#]*)(\\?[^#]*)?(#.*)?$/i.exec(s);
        if (!m) throw new TypeError('无效的 URL: ' + s);
        this.protocol = m[1].toLowerCase();
        const auth = m[3] || '';
        const at = auth.lastIndexOf('@');
        this.username = at >= 0 ? auth.slice(0, at).split(':')[0] || '' : '';
        this.password = at >= 0 ? (auth.slice(0, at).split(':')[1] || '') : '';
        this.host = at >= 0 ? auth.slice(at + 1) : auth;
        const hp = this.host.split(':');
        this.hostname = this.host.startsWith('[') ? this.host.replace(/^\\[|\\]$/g, '') : (hp[0] || '');
        this.port = this.host.startsWith('[') ? '' : (hp[1] || '');
        this.pathname = m[4] || '/';
        this.search = m[5] || '';
        this.hash = m[6] || '';
        this.origin = m[2] ? this.protocol + '//' + this.host : 'null';
      }
      Object.defineProperty(URL.prototype, 'searchParams', {
        get: function () { return new URLSearchParams(this.search); },
      });
      URL.prototype.toString = function () {
        let s = this.protocol;
        if (this.host || this.protocol === 'http:' || this.protocol === 'https:') s += '//' + this.host;
        s += this.pathname + this.search + this.hash;
        return s;
      };
      URL.prototype.toJSON = function () { return this.toString(); };

      globalThis.URL = URL;
      globalThis.URLSearchParams = URLSearchParams;
    })()
  `, ctx);

  // Buffer：strict 用沙箱内实现，compat 才给真货
  if (mode === 'compat') {
    ctx.Buffer = wrapHostObject(Buffer);
  } else {
    ctx.Buffer = makeSafeBuffer(ctx);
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
 * 沙箱内的 console：所有日志走桥传回宿主。
 * 函数本体在沙箱 realm 里生成，宿主只负责打印。
 */
function makeSandboxConsole(ctx, prefix) {
  ctx.__moss_log__ = (level, argsJson) => {
    let args;
    try { args = JSON.parse(argsJson); } catch { args = [argsJson]; }
    const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    fn(prefix, ...(Array.isArray(args) ? args : [args]));
  };
  vm.runInContext(`
    (function () {
      const host = globalThis.__moss_log__;
      try { delete globalThis.__moss_log__; } catch (e) {}
      const send = (level) => function () {
        const a = Array.prototype.slice.call(arguments).map(function (x) {
          if (typeof x === 'string') return x;
          try { return JSON.stringify(x); } catch (e) { return String(x); }
        });
        host(level, JSON.stringify(a));
      };
      globalThis.console = {
        log: send('log'), warn: send('warn'), error: send('error'), info: send('log'), debug: send('log'),
      };
    })()
  `, ctx);
  return ctx.console;
}

/**
 * 极简宿主包装：只给一组明确的方法，且每个方法在沙箱里重新生成。
 * 与 wrapHostObject 不同，这里不把宿主对象本身暴露给沙箱。
 */
function wrapHostObjectMinimal(caps) {
  const box = {};
  for (const [k, fn] of Object.entries(caps)) {
    if (typeof fn !== 'function') continue;
    box[k] = function (...a) { return fn(...a); };
  }
  return box;
}

/**
 * 把宿主对象安全地送进沙箱。
 *
 * 警告：Proxy 只能拦 get，拦不住 Object.getPrototypeOf / Reflect.getPrototypeOf。
 * 实测 `Object.getPrototypeOf(proxyFn).constructor` 仍能拿到宿主 Function。
 * 因此这个函数只用于 compat 模式或纯数据对象，
 * strict 模式下所有能力都必须走 createSecureContext 的桥。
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
