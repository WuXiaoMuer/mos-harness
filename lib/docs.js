'use strict';
/**
 * 文档解析：把上传的 PDF / DOCX / TXT / MD / CSV / HTML 转成纯文本
 * 零依赖实现（PDF 做最简文本流提取，DOCX 解 zip 取 document.xml）
 */
const zlib = require('zlib');

/** DOCX / XLSX / PPTX 本质是 zip，取需要的 xml 再剥标签 */
function extractZipEntry(buf, wanted) {
  // 从 zip 尾部找 End of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 zip/dockx 文件');

  const cdCount = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);

  for (let n = 0; n < cdCount; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8');

    if (name === wanted) {
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const raw = buf.slice(dataStart, dataStart + compSize);
      if (method === 0) return raw;
      if (method === 8) return zlib.inflateRawSync(raw);
      throw new Error('不支持的压缩方式 ' + method);
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error('zip 中找不到 ' + wanted);
}

function stripXml(xml, opts = {}) {
  const { br = ' ' } = opts;
  return xml
    .replace(/<w:p[ >]/g, `\n<w:p `)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseDocx(buf) {
  const xml = extractZipEntry(buf, 'word/document.xml').toString('utf8');
  return stripXml(xml);
}

function parseXlsx(buf) {
  // 共享字符串表 + 第一个 sheet
  let shared = [];
  try {
    const ssXml = extractZipEntry(buf, 'xl/sharedStrings.xml').toString('utf8');
    shared = [...ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => stripXml(m[1]));
  } catch {}
  let sheet = '';
  try {
    sheet = extractZipEntry(buf, 'xl/worksheets/sheet1.xml').toString('utf8');
  } catch {
    return shared.join('\n');
  }
  const rows = [];
  for (const rm of sheet.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells = [];
    for (const cm of rm[1].matchAll(/<c[^>]*?(?:\st="(\w+)")?[^>]*>([\s\S]*?)<\/c>/g)) {
      const type = cm[1];
      const inner = cm[2];
      const v = /<v>([\s\S]*?)<\/v>/.exec(inner);
      const is = /<is>([\s\S]*?)<\/is>/.exec(inner);
      if (type === 's' && v) cells.push(shared[+v[1]] ?? '');
      else if (is) cells.push(stripXml(is[1]));
      else cells.push(v ? v[1] : '');
    }
    if (cells.some((c) => c)) rows.push(cells.join('\t'));
  }
  return rows.join('\n');
}

function parsePptx(buf) {
  const out = [];
  for (let i = 1; i <= 200; i++) {
    try {
      const xml = extractZipEntry(buf, `ppt/slides/slide${i}.xml`).toString('utf8');
      const txt = stripXml(xml, { br: '\n' });
      if (txt) out.push(`--- 幻灯片 ${i} ---\n${txt}`);
    } catch {
      if (i > 3 && out.length) break;
    }
  }
  if (!out.length) throw new Error('pptx 中没有提取到文本');
  return out.join('\n\n');
}

/** PDF：解 FlateDecode 流，抽 ( ) Tj 与 [ ] TJ 里的文本 */
function parsePdf(buf) {
  const text = [];
  const raw = buf.toString('latin1');
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  let count = 0;
  while ((m = streamRe.exec(raw)) !== null && count < 3000) {
    count++;
    let content;
    try {
      content = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
    } catch {
      continue;
    }
    if (!/\bBT\b|\bTj\b|\bTJ\b/.test(content)) continue;

    // (text) Tj
    for (const tm of content.matchAll(/\(((?:\\.|[^\\()])*)\)\s*Tj/g)) {
      text.push(unescapePdf(tm[1]));
    }
    // [(a) -100 (b)] TJ
    for (const tm of content.matchAll(/\[((?:[^\[\]]|\\.)*)\]\s*TJ/g)) {
      const parts = [...tm[1].matchAll(/\(((?:\\.|[^\\()])*)\)/g)].map((x) => unescapePdf(x[1]));
      text.push(parts.join(''));
    }
    // ' 与 "
    for (const tm of content.matchAll(/\(((?:\\.|[^\\()])*)\)\s*['"]/g)) {
      text.push(unescapePdf(tm[1]) + '\n');
    }
  }
  const joined = text.join(' ').replace(/[ \t]{2,}/g, ' ').trim();
  if (!joined) throw new Error('PDF 未提取到文本（可能是扫描件或纯图片 PDF，需要 OCR）');
  return joined;
}

function unescapePdf(s) {
  return s
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '')
    .replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\')
    .replace(/\\(\d{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
}

function parseHtml(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 主入口
 * @param {Buffer} buf
 * @param {string} filename
 * @returns {{text:string, type:string}}
 */
function parseDocument(buf, filename = '') {
  const ext = (filename.split('.').pop() || '').toLowerCase();

  switch (ext) {
    case 'pdf':
      return { text: parsePdf(buf), type: 'pdf' };
    case 'docx':
      return { text: parseDocx(buf), type: 'docx' };
    case 'xlsx':
      return { text: parseXlsx(buf), type: 'xlsx' };
    case 'pptx':
      return { text: parsePptx(buf), type: 'pptx' };
    case 'html':
    case 'htm':
      return { text: parseHtml(buf.toString('utf8')), type: 'html' };
    case 'csv':
    case 'tsv':
    case 'txt':
    case 'md':
    case 'json':
    case 'xml':
    case 'yaml':
    case 'yml':
    case 'log':
    case 'js':
    case 'ts':
    case 'py':
    case 'go':
    case 'rs':
    case 'java':
    case 'c':
    case 'cpp':
    case 'h':
    case 'css':
    case 'sql':
    case 'sh':
      return { text: buf.toString('utf8'), type: 'text' };
    default:
      // 尝试当文本读，含大量不可打印字符则报错
      {
        const t = buf.toString('utf8');
        const bad = (t.match(/[\u0000-\u0008\u000e-\u001f]/g) || []).length;
        if (bad > t.length * 0.05) {
          throw new Error(`不支持的二进制格式 .${ext}（支持 pdf/docx/xlsx/pptx/txt/md/csv/html 等文本格式）`);
        }
        return { text: t, type: 'text' };
      }
  }
}

module.exports = { parseDocument, parsePdf, parseDocx, parseXlsx, parsePptx, parseHtml };
