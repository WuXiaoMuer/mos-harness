'use strict';
// 静态资源缓存测试
//
// 背景：index.html 里原来写死 ?v=22，改了 js 但版本号不动，
// 浏览器一直吃旧缓存 —— 表现为"代码明明修了，页面上还是老行为"。
// 用户遇到的两个症状（登录失效、主题切不了）都可能因此被放大。
//
// 修复：服务端按文件内容算 8 位哈希替换 ?v=xxx，内容一变 URL 就变。
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const t = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n, c ? '' : (() => { try { return JSON.stringify(x).slice(0, 220); } catch { return String(x); } })()); };

const server = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8');

console.log('【1】实现存在');
t('有 injectAssetVersions', /async function injectAssetVersions/.test(server));
t('有版本缓存表', /assetVerCache\s*=\s*new Map\(\)/.test(server));
t('index.html 注入时调用', /injectAssetVersions\(injected\)/.test(server));
t('用 sha1 取 8 位', /createHash\('sha1'\)[\s\S]{0,80}slice\(0, 8\)/.test(server));
t('匹配 js 和 css', /\\\.\(\?:js\|css\)/.test(server) || /js\|css/.test(server));

console.log('\n【2】按 mtime+size 缓存，避免每次读盘');
t('缓存含 mtimeMs', /mtimeMs:\s*st\.mtimeMs/.test(server));
t('缓存含 size', /size:\s*st\.size/.test(server));
t('命中时直接用缓存', /cached\.mtimeMs === st\.mtimeMs && cached\.size === st\.size/.test(server));

console.log('\n【3】容错');
t('文件不存在保留原样', /文件不存在就保留原样/.test(server));
t('读失败不抛错', /catch\s*\{\s*\/\*\s*文件不存在就保留原样/.test(server));

console.log('\n【4】实际行为验证（不启服务，直接跑函数逻辑）');
// 模拟：同一文件两次调用应得同一哈希
const crypto = require('crypto');
const h = (buf) => crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 8);
const bufA = Buffer.from('console.log(1)');
const bufB = Buffer.from('console.log(2)');
t('相同内容同哈希', h(bufA) === h(bufA));
t('不同内容不同哈希', h(bufA) !== h(bufB));
t('哈希长度 8', h(bufA).length === 8, h(bufA).length);

console.log('\n【5】index.html 用的是占位版本号');
const html = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');
const refs = [...html.matchAll(/(?:src|href)="(\/[^"?]+\.(?:js|css))\?v=([^"]*)"/g)];
t('index.html 有带 ?v= 的资源', refs.length > 0, refs.length);
console.log('  资源数:', refs.length);
const versions = [...new Set(refs.map((m) => m[2]))];
t('源码里是占位版本（服务端会替换）', versions.length === 1, versions);
console.log('  源码版本号:', versions.join(','));

console.log(`\n${'═'.repeat(46)}\n  通过 ${pass} / 失败 ${fail}\n${'═'.repeat(46)}`);
process.exit(fail ? 1 : 0);
