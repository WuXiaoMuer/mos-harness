'use strict';
/**
 * 给「需要真实环境」的历史 e2e 测试加门禁。
 *
 * 这些测试依赖：真实模型额度 / jsdom / 已打包的 dist/。
 * 在 CI 或常规回归里应该跳过而不是失败。
 *
 * 用法（在测试文件顶部 require 后调用）：
 *   require('./_gate')({ need: 'jsdom' });      // 没装 jsdom 就跳过
 *   require('./_gate')({ need: 'exe' });        // dist/ 不存在就跳过
 *   require('./_gate')({ need: 'model' });      // 没有 MOS_E2E_MODEL=1 就跳过
 */
module.exports = function gate(opts = {}) {
  const fs = require('fs');
  const path = require('path');
  const ROOT = path.resolve(__dirname, '..', '..');
  const skip = (why) => {
    console.log(`  - 跳过：${why}`);
    console.log('\n  通过 0 / 失败 0');
    process.exit(0);
  };
  if (opts.need === 'jsdom') {
    try { require.resolve('jsdom'); } catch { return skip('未安装 jsdom（npm i --no-save jsdom）'); }
  }
  if (opts.need === 'exe') {
    const dist = path.join(ROOT, 'dist');
    const has = fs.existsSync(dist) && fs.readdirSync(dist).some((f) => /^mos-harness/.test(f));
    if (!has) return skip('dist/ 中没有打包产物（先运行 npm run build）');
  }
  if (opts.need === 'model') {
    if (process.env.MOS_E2E_MODEL !== '1') return skip('需要真实模型额度（设置 MOS_E2E_MODEL=1 启用）');
  }
};
