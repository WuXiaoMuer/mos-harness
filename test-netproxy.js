'use strict';
/**
 * 网络代理管理测试（不依赖真实 代理，用 mock HTTP 服务）
 */
const http = require('http');
const { GenericProxy } = require('./lib/netproxy');

let pass = 0;
let fail = 0;
const ck = (n, c, x = '') => {
  c ? (pass++, console.log(`  ✓ ${n}${x ? '  ' + x : ''}`)) : (fail++, console.log(`  ✗ ${n}${x ? '  ' + x : ''}`));
};

// ── mock 代理控制 API ──
const PROXIES = {
  GLOBAL: { type: 'Selector', now: 'DIRECT', all: ['DIRECT', 'REJECT'] },
  '测试机场.VIP': {
    type: 'Selector',
    now: '美国-节点A-gemini',
    all: [
      '美国-节点A-gemini',
      '美国-节点B-gemini',
      '日本-节点C',
      '节点A',
      '✅官网续费xxx',
      '🎉返佣xxx',
    ],
  },
  '另一个组': {
    type: 'Fallback',
    now: '节点X',
    all: ['节点X', '节点Y'],
  },
};

let switchCalls = [];
let delayBehavior = {}; // node → ms 或 null

const mock = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const auth = req.headers.authorization;

  if (auth !== 'Bearer test123') {
    res.writeHead(401);
    res.end('{"error":"unauthorized"}');
    return;
  }

  if (p === '/proxies' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ proxies: PROXIES }));
    return;
  }

  // PUT /proxies/{name} 切换
  const mSwitch = /^\/proxies\/([^/]+)$/.exec(p);
  if (mSwitch && req.method === 'PUT') {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const name = decodeURIComponent(mSwitch[1]);
      const body = JSON.parse(b || '{}');
      switchCalls.push({ group: name, node: body.name });
      if (PROXIES[name]) PROXIES[name].now = body.name;
      res.writeHead(204);
      res.end();
    });
    return;
  }

  // GET /proxies/{name}/delay
  const mDelay = /^\/proxies\/([^/]+)\/delay$/.exec(p);
  if (mDelay && req.method === 'GET') {
    const name = decodeURIComponent(mDelay[1]);
    const ms = delayBehavior[name];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ms ? { delay: ms } : { message: 'timeout' }));
    return;
  }

  res.writeHead(404);
  res.end('{}');
});

(async () => {
  await new Promise((r) => mock.listen(19097, r));
  console.log('  mock 代理 启动 :19097');

  const cm = new GenericProxy({
    host: '127.0.0.1',
    port: 19097,
    proxyPort: 7890,
    secret: 'test123',
    probeUrl: 'https://example.com/models',
  });

  console.log('\n【1】可用性');
  ck('控制接口可达', await cm.available());
  const badCm = new GenericProxy({ port: 19999, secret: 'x' });
  ck('端口不通返回 false', !(await badCm.available()));

  console.log('\n【2】组选择');
  const group = await cm.findGroup();
  ck('选中含 gemini 节点的组', group === '测试机场.VIP', group);
  ck('跳过了 GLOBAL', group !== 'GLOBAL');

  console.log('\n【3】候选节点');
  const cands = await cm.candidates();
  ck('过滤掉了续费广告', !cands.some((n) => /续费|返佣/.test(n)), cands.join(','));
  ck('保留了正常节点', cands.length >= 3, `${cands.length} 个`);

  console.log('\n【4】当前节点');
  ck('读取当前节点', (await cm.current()) === '美国-节点A-gemini');

  console.log('\n【5】切换节点');
  const sw = await cm.switchTo('日本-节点C');
  ck('切换成功', sw.ok);
  ck('记录到调用', switchCalls.some((c) => c.node === '日本-节点C'));
  ck('当前节点已变', (await cm.current()) === '日本-节点C');

  console.log('\n【6】延迟测试');
  delayBehavior['美国-节点A-gemini'] = 800;
  delayBehavior['日本-节点C'] = null; // 超时
  ck('延迟可读', (await cm.delay('美国-节点A-gemini')) === 800);
  ck('超时返回 null', (await cm.delay('日本-节点C')) === null);

  console.log('\n【7】proxyUrl 用代理端口');
  ck('proxyUrl 是 7890', cm.proxyUrl === 'http://127.0.0.1:7890', cm.proxyUrl);
  ck('不是控制端口 19097', !cm.proxyUrl.includes('19097'));

  console.log('\n【8】坏密钥被拒');
  const badAuth = new GenericProxy({ port: 19097, secret: 'wrong' });
  ck('401 视为不可用', !(await badAuth.available()));

  console.log('\n【9】缓存机制');
  cm.goodNodes = [{ node: '美国-节点A-gemini', ms: 500 }];
  cm.lastProbe = Date.now();
  const cur = await cm.current();
  cm.group = '测试机场.VIP';
  await cm.switchTo('美国-节点A-gemini');
  cm.goodNodes = [{ node: '美国-节点A-gemini', ms: 500 }];
  cm.lastProbe = Date.now();
  ck('缓存在有效期内', Date.now() - cm.lastProbe < cm.probeCacheMs);

  console.log('\n【10】failover 无备选');
  cm.goodNodes = [{ node: '美国-节点A-gemini', ms: 500 }];
  await cm.switchTo('美国-节点A-gemini');
  const fo = await cm.failover();
  ck('只有一个节点时 failover 失败', !fo.ok, fo.error || '');

  console.log('\n【11】failover 有备选');
  cm.goodNodes = [
    { node: '美国-节点A-gemini', ms: 500 },
    { node: '节点A', ms: 900 },
  ];
  await cm.switchTo('美国-节点A-gemini');
  const fo2 = await cm.failover();
  ck('切到了备选节点', fo2.ok && fo2.node === '节点A', fo2.node || fo2.error);

  console.log('\n════════════════════════════');
  console.log(`  通过 ${pass} / 失败 ${fail}`);
  console.log('════════════════════════════\n');

  mock.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试异常:', e);
  mock.close();
  process.exit(1);
});
