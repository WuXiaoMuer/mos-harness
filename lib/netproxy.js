'use strict';
/**
 * 网络代理节点自动管理
 *
 * 问题：Gemini 对出口 IP 地区极敏感，同一订阅里只有少数节点可用。
 * 方案：
 *   1. 自动探测哪些节点能真正访问 Gemini API
 *   2. 缓存可用节点，切换到最佳节点
 *   3. 调用失败时自动换节点重试
 */
const http = require('http');

// 代理控制接口密钥只从环境变量读取，不设默认值。
// 原因：控制接口虽只绑定本机回环，但代码里出现任何"密钥默认值"都是坏习惯，
// 且公开仓库会把它暴露出来。未配置时留空，由调用方给出明确提示。
const SECRET_DEFAULT = '';

class GenericProxy {
  constructor(opts = {}) {
    this.host = opts.host || '127.0.0.1';
    this.port = opts.port || 9097; // 代理控制 API 端口
    this.proxyPort = opts.proxyPort || 7890; // 网络代理端口（混入）
    this.secret = opts.secret || SECRET_DEFAULT;
    this.group = opts.group || ''; // 为空则自动找含 gemini 节点的组
    this.probeUrl = opts.probeUrl || 'https://generativelanguage.googleapis.com/v1beta/models';
    this.goodNodes = []; // 已验证可用的节点
    this.lastProbe = 0;
    this.probeCacheMs = opts.probeCacheMs || 10 * 60 * 1000; // 10 分钟
  }

  /** 代理地址（走流量的端口，不是控制端口） */
  get proxyUrl() {
    return `http://${this.host}:${this.proxyPort}`;
  }

  api(path, method = 'GET', body) {
    return new Promise((resolve) => {
      const b = body ? JSON.stringify(body) : null;
      const headers = { Authorization: 'Bearer ' + this.secret };
      if (b) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(b);
      }
      const q = http.request({ host: this.host, port: this.port, path, method, headers }, (x) => {
        let s = '';
        x.on('data', (c) => (s += c));
        x.on('end', () => resolve({ code: x.statusCode, body: s }));
      });
      q.on('error', (e) => resolve({ err: e.message }));
      q.setTimeout(10000, () => {
        q.destroy();
        resolve({ err: 'timeout' });
      });
      if (b) q.write(b);
      q.end();
    });
  }

  /** 是否可用（控制端口通且密钥正确） */
  async available() {
    const r = await this.api('/proxies');
    return r.code === 200;
  }

  /**
   * 诊断：为什么不可用。返回 null 表示可用。
   * 区分「代理 没运行」「端口不对」「密钥未配置/错误」，给用户可操作的提示。
   */
  async diagnose() {
    const r = await this.api('/proxies');
    if (r.code === 200) return null;
    if (r.err) {
      return {
        reason: 'unreachable',
        message: `连不上 代理控制接口 ${this.host}:${this.port}（${r.err}）。请确认 代理软件 已启动，且「外部控制」已开启。`,
      };
    }
    if (r.code === 401 || r.code === 403) {
      if (!this.secret) {
        return {
          reason: 'no_secret',
          message: `代理控制接口需要密钥，但未设置环境变量 PROXY_SECRET。请在 .env 中加入：PROXY_SECRET=<代理软件「外部控制」里的密钥>`,
        };
      }
      return {
        reason: 'bad_secret',
        message: `代理控制接口拒绝了密钥（HTTP ${r.code}）。请核对 .env 里的 PROXY_SECRET 是否与 代理软件「外部控制」设置一致。`,
      };
    }
    return { reason: 'http_' + r.code, message: `代理控制接口返回 HTTP ${r.code}` };
  }

  /** 找到目标选择器组（优先含 gemini 节点的组） */
  async findGroup() {
    if (this.group) return this.group;
    const r = await this.api('/proxies');
    if (r.code !== 200) return null;
    let j;
    try {
      j = JSON.parse(r.body);
    } catch {
      return null;
    }

    let best = null;
    let bestScore = -1;

    for (const [name, info] of Object.entries(j.proxies || {})) {
      if (info.type !== 'Selector' && info.type !== 'Fallback') continue;
      if (!Array.isArray(info.all)) continue;
      if (name === 'GLOBAL') continue; // 全局组不是我们要的
      if (name === 'DIRECT' || name === 'REJECT') continue;

      const geminiCount = info.all.filter((n) => /gemini/i.test(n)).length;
      // 优先含 gemini 标注节点最多的组
      const score = geminiCount * 100 + info.all.length;
      if (score > bestScore) {
        bestScore = score;
        best = name;
      }
    }

    if (best) this.group = best;
    return best;
  }

  /** 列出候选节点 */
  async candidates() {
    const g = await this.findGroup();
    if (!g) return [];
    const r = await this.api('/proxies');
    if (r.code !== 200) return [];
    let j;
    try {
      j = JSON.parse(r.body);
    } catch {
      return [];
    }
    const info = j.proxies?.[g];
    if (!info?.all) return [];
    return info.all.filter((n) => /gemini|美国|日本|新加坡|韩国|德国|英国/i.test(n) && !/续费|返佣|exp:|官网/i.test(n));
  }

  /** 当前节点 */
  async current() {
    const g = await this.findGroup();
    if (!g) return null;
    const r = await this.api('/proxies');
    if (r.code !== 200) return null;
    try {
      return JSON.parse(r.body).proxies?.[g]?.now || null;
    } catch {
      return null;
    }
  }

  /** 切换节点 */
  async switchTo(node) {
    const g = await this.findGroup();
    if (!g) return { ok: false, error: '找不到选择器组' };
    const r = await this.api('/proxies/' + encodeURIComponent(g), 'PUT', { name: node });
    if (r.code !== 204 && r.code !== 200) {
      return { ok: false, error: r.err || `HTTP ${r.code}` };
    }
    await new Promise((res) => setTimeout(res, 1500));
    return { ok: true, node };
  }

  /** 用 代理 自带接口测节点延迟 */
  async delay(node, timeoutMs = 5000) {
    const r = await this.api(
      `/proxies/${encodeURIComponent(node)}/delay?timeout=${timeoutMs}&url=${encodeURIComponent(this.probeUrl)}`
    );
    if (r.err || r.code !== 200) return null;
    try {
      const d = JSON.parse(r.body);
      return d.delay || null;
    } catch {
      return null;
    }
  }

  /**
   * 探测所有候选节点，找出真正能用的
   * 优化：先测延迟（快），只对延迟达标的做真实 API 验证；
   *      找到前 N 个可用就提前收敛，避免全量扫描耗时过长。
   */
  async probeAll(onProgress, opts = {}) {
    const maxGood = opts.maxGood || 5;
    const nodes = await this.candidates();
    const good = [];
    let consecFail = 0;

    for (const node of nodes) {
      if (good.length >= maxGood) break;
      // 连续失败太多就提前退出（说明这组节点整体不可用）
      if (consecFail >= 6 && good.length === 0) break;

      const ms = await this.delay(node, 4000);
      if (!ms) {
        consecFail++;
        onProgress?.(node, '延迟失败');
        continue;
      }

      const sw = await this.switchTo(node);
      if (!sw.ok) {
        consecFail++;
        onProgress?.(node, '切换失败');
        continue;
      }

      const real = await this.realCheck();
      if (real.ok) {
        good.push({ node, ms, status: real.status });
        consecFail = 0;
        onProgress?.(node, `${ms}ms ✓`);
      } else {
        consecFail++;
        onProgress?.(node, `${ms}ms ${real.reason}`);
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    good.sort((a, b) => a.ms - b.ms);
    this.goodNodes = good;
    this.lastProbe = Date.now();
    return good;
  }

  /**
   * 用真实 Gemini API 验证当前节点
   * 注意：会消耗少量配额，所以结果要缓存，不要频繁调用
   */
  async realCheck() {
    const { execFile } = require('child_process');
    const proxy = this.proxyUrl; // 关键：用代理端口，不是控制端口

    return new Promise((resolve) => {
      execFile(
        'curl.exe',
        [
          '-sS',
          '-m',
          '20',
          '-x',
          proxy,
          '-o',
          process.platform === 'win32' ? 'NUL' : '/dev/null',
          '-w',
          '%{http_code}',
          this.probeUrl,
        ],
        { timeout: 25000, windowsHide: true },
        (err, stdout) => {
          const code = parseInt(String(stdout || '').trim(), 10);
          if (err && !code) {
            resolve({ ok: false, reason: '连接失败' });
            return;
          }
          if (code === 200) resolve({ ok: true, status: 200 });
          else if (code === 429) resolve({ ok: true, status: 429, reason: '配额限流(地区OK)' });
          else if (code === 401 || code === 403) resolve({ ok: true, status: code, reason: 'key问题(地区OK)' });
          else if (code === 404) resolve({ ok: true, status: 404, reason: '端点OK' });
          else if (code === 400) resolve({ ok: false, status: 400, reason: '地区不支持' });
          else resolve({ ok: false, status: code, reason: `HTTP ${code}` });
        }
      );
    });
  }

  /**
   * 确保当前在可用节点上
   * 1. 缓存有效且当前节点在缓存里 → 不动
   * 2. 否则探测，切到最快的
   */
  async ensureGood() {
    const cur = await this.current();
    const cached = this.goodNodes.length && Date.now() - this.lastProbe < this.probeCacheMs;

    if (cached && cur && this.goodNodes.some((g) => g.node === cur)) {
      return { ok: true, node: cur, cached: true };
    }

    const good = await this.probeAll();
    if (!good.length) {
      return { ok: false, error: '没有可用节点', current: cur };
    }

    const target = good[0].node;
    if (cur !== target) {
      const sw = await this.switchTo(target);
      if (!sw.ok) return { ok: false, error: sw.error, current: cur };
    }
    return { ok: true, node: target, ms: good[0].ms, candidates: good };
  }

  /** 当前节点失败时，换到下一个可用节点 */
  async failover() {
    const cur = await this.current();
    const good = this.goodNodes.length ? this.goodNodes : await this.probeAll();
    if (!good.length) return { ok: false, error: '没有可用节点' };

    const next = good.find((g) => g.node !== cur);
    if (!next) return { ok: false, error: '只有一个可用节点，无法切换' };

    const sw = await this.switchTo(next.node);
    if (!sw.ok) return { ok: false, error: sw.error };
    // 把失败的节点从缓存里去掉
    this.goodNodes = good.filter((g) => g.node !== cur);
    return { ok: true, node: next.node, from: cur };
  }
}

module.exports = { GenericProxy };
