import fs from 'node:fs/promises';
import path from 'node:path';
import { registerTool } from './registry.js';
import * as store from '../storage/service.js';

// Document generation - real binary files (docx/xlsx/pdf) with zero npm deps.
// OOXML formats are ZIP archives of XML parts; we write a minimal store-only
// ZIP (no compression) plus a hand-rolled PDF writer. Output lands in a
// per-user exports dir so it can be downloaded via
// /api/files/download?path=@exports/<name>.

const MAX_CONTENT = 200_000;
const MAX_SHEET_ROWS = 10_000;
const MAX_SHEET_COLS = 100;

export function exportDir(userId) {
  return path.join(store.STORAGE_ROOT, 'exports', String(userId).replace(/[^a-zA-Z0-9_-]/g, '_'));
}

// ---------- CRC32 + store-only ZIP ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// files: [{name, data:Buffer|string}] -> Buffer (ZIP, method=store, UTF-8 names)
function zipStore(files) {
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034B50, 0);
    lh.writeUInt16LE(20, 4);          // version needed
    lh.writeUInt16LE(0x0800, 6);      // flags: UTF-8 names
    lh.writeUInt16LE(0, 8);           // method: store
    lh.writeUInt16LE(dosTime, 10);
    lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);          // extra len
    chunks.push(lh, name, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014B50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(dosTime, 12);
    ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);     // local header offset
    central.push(Buffer.concat([ch, name]));
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054B50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cd, end]);
}

// ---------- shared helpers ----------

function escXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const SS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const RS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

// ---------- markdown-lite block parser (shared by docx + pdf) ----------
// Supports: #..###### headings, paragraphs, **bold** *italic* `code` inline,
// - / * / • bullets, 1. numbered lists, | tables |, ``` code fences,
// --- / *** horizontal rules (page break).

function parseBlocks(md) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  const isTableRow = l => /^\s*\|.*\|\s*$/.test(l);
  const isSepRow = l => /^\s*\|[\s:|-]+\|\s*$/.test(l) && /-/.test(l);
  const isBullet = l => /^\s*[-*•]\s+/.test(l);
  const isNumbered = l => /^\s*\d{1,3}[.)]\s+/.test(l);
  const isFence = l => /^```/.test(l.trim());
  const isHr = l => /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l);
  const isBlockStart = l =>
    /^#{1,6}\s/.test(l) || isFence(l) || isTableRow(l) || isBullet(l) ||
    isNumbered(l) || isHr(l);

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (isHr(line)) { blocks.push({ type: 'pagebreak' }); i++; continue; }
    const h = line.match(/^(#{1,6})\s+(.*?)\s*$/);
    if (h) { blocks.push({ type: 'h', level: h[1].length, text: h[2] }); i++; continue; }
    if (isFence(line)) {
      const buf = [];
      i++;
      while (i < lines.length && !isFence(lines[i])) { buf.push(lines[i]); i++; }
      i++;
      blocks.push({ type: 'code', text: buf.join('\n') });
      continue;
    }
    if (isTableRow(line) && i + 1 < lines.length && isSepRow(lines[i + 1])) {
      const rows = [];
      while (i < lines.length && isTableRow(lines[i])) {
        if (!isSepRow(lines[i])) {
          rows.push(lines[i].trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim()));
        }
        i++;
      }
      if (rows.length) blocks.push({ type: 'table', rows });
      continue;
    }
    if (isBullet(line)) {
      const items = [];
      while (i < lines.length && isBullet(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•]\s+/, '').trim());
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }
    if (isNumbered(line)) {
      const items = [];
      while (i < lines.length && isNumbered(lines[i])) {
        items.push(lines[i].replace(/^\s*\d{1,3}[.)]\s+/, '').trim());
        i++;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }
    const buf = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      buf.push(lines[i]);
      i++;
    }
    blocks.push({ type: 'p', text: buf.join(' ') });
  }
  return blocks;
}

// Inline formatting tokens: **bold**, *italic*, `code`
function inlineTokens(text) {
  const out = [];
  const re = /(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`\n]+`)/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    const t = m[0];
    if (t.startsWith('**')) out.push({ text: t.slice(2, -2), bold: true });
    else if (t.startsWith('`')) out.push({ text: t.slice(1, -1), code: true });
    else out.push({ text: t.slice(1, -1), italic: true });
    last = re.lastIndex;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out.length ? out : [{ text: '' }];
}

// ---------- DOCX ----------

const DOCX_STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${W}">
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="360" w:after="160"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/><w:color w:val="1F3864"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="280" w:after="120"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/><w:color w:val="2E5395"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="220" w:after="100"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="23"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="180" w:after="80"/><w:outlineLvl w:val="3"/></w:pPr><w:rPr><w:b/><w:sz w:val="22"/></w:rPr></w:style>
</w:styles>`;

function docxRuns(text) {
  return inlineTokens(text).map(t => {
    const rpr = [];
    if (t.bold) rpr.push('<w:b/>');
    if (t.italic) rpr.push('<w:i/>');
    if (t.code) rpr.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>');
    return `<w:r>${rpr.length ? `<w:rPr>${rpr.join('')}</w:rPr>` : ''}<w:t xml:space="preserve">${escXml(t.text)}</w:t></w:r>`;
  }).join('');
}

function docxPara(text, { style, bullet, prefix } = {}) {
  const ppr = [];
  if (style) ppr.push(`<w:pStyle w:val="${style}"/>`);
  if (bullet || prefix) ppr.push('<w:ind w:left="360" w:hanging="180"/>');
  const body = (bullet ? '• ' : prefix ? `${prefix} ` : '') + '';
  // prefix/bullet text goes through the same run pipeline so it inherits style
  const full = `${body}${text}`;
  return `<w:p>${ppr.length ? `<w:pPr>${ppr.join('')}</w:pPr>` : ''}${docxRuns(full)}</w:p>`;
}

function docxTable(rows) {
  const cols = Math.max(...rows.map(r => r.length), 1);
  const grid = Array.from({ length: cols }, () => '<w:gridCol w:w="2400"/>').join('');
  const border = '<w:tblBorders>' + ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map(s => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`).join('') + '</w:tblBorders>';
  const trs = rows.map((r, ri) => {
    const tcs = [];
    for (let c = 0; c < cols; c++) {
      const cell = String(r[c] ?? '');
      const paras = cell.split('\n').map(p =>
        `<w:p><w:pPr><w:spacing w:after="40"/></w:pPr>${ri === 0 ? `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${escXml(p)}</w:t></w:r>` : docxRuns(p)}</w:p>`
      ).join('');
      tcs.push(`<w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/></w:tcPr>${paras || '<w:p/>'}</w:tc>`);
    }
    return `<w:tr>${tcs.join('')}</w:tr>`;
  }).join('');
  return `<w:tbl><w:tblPr>${border}<w:tblW w:w="0" w:type="auto"/><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${trs}</w:tbl>`;
}

function buildDocx(blocks, title) {
  const body = [];
  if (title) body.push(docxPara(title, { style: 'Heading1' }));
  for (const b of blocks) {
    switch (b.type) {
      case 'h': body.push(docxPara(b.text, { style: `Heading${Math.min(b.level, 4)}` })); break;
      case 'p': body.push(docxPara(b.text)); break;
      case 'ul': for (const it of b.items) body.push(docxPara(it, { bullet: true })); break;
      case 'ol': b.items.forEach((it, idx) => body.push(docxPara(it, { prefix: `${idx + 1}.` }))); break;
      case 'code':
        for (const ln of b.text.split('\n')) body.push(docxPara(ln || ' '));
        break;
      case 'table': body.push(docxTable(b.rows)); break;
      case 'pagebreak': body.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>'); break;
    }
  }
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}"><w:body>${body.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="2268" w:right="1701" w:bottom="2268" w:left="1701" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  return zipStore([
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>` },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/styles.xml', data: DOCX_STYLES },
  ]);
}

// ---------- XLSX ----------

function colLetter(n) {
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

function sheetXml(rows) {
  const out = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    `<worksheet xmlns="${SS}"><sheetData>`];
  rows.slice(0, MAX_SHEET_ROWS).forEach((row, ri) => {
    const cells = (Array.isArray(row) ? row : [row]).slice(0, MAX_SHEET_COLS).map((cell, ci) => {
      const ref = `${colLetter(ci + 1)}${ri + 1}`;
      if (typeof cell === 'number' && isFinite(cell)) {
        return `<c r="${ref}"><v>${cell}</v></c>`;
      }
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escXml(cell)}</t></is></c>`;
    }).join('');
    out.push(`<row r="${ri + 1}">${cells}</row>`);
  });
  out.push('</sheetData></worksheet>');
  return out.join('');
}

// sheets: [{name, rows:[[...]]}] or fall back to parsing content as CSV.
function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else inQ = false; }
      else cell += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function buildXlsx(sheets) {
  const list = (Array.isArray(sheets) && sheets.length ? sheets : [{ name: 'Sheet1', rows: [] }])
    .slice(0, 20)
    .map((s, i) => ({
      name: String(s?.name || `Sheet${i + 1}`).replace(/[\[\]:*?/\\]/g, ' ').slice(0, 31) || `Sheet${i + 1}`,
      rows: Array.isArray(s?.rows) ? s.rows : [],
    }));
  const overrides = list.map((_, i) =>
    `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('');
  const sheetTags = list.map((s, i) =>
    `<sheet name="${escXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('');
  const rels = list.map((_, i) =>
    `<Relationship Id="rId${i + 1}" Type="${RS}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('');
  const files = [
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${overrides}</Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${SS}" xmlns:r="${RS}"><sheets>${sheetTags}</sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}">${rels}</Relationships>` },
    ...list.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s.rows) })),
  ];
  return zipStore(files);
}

// ---------- PDF (minimal, Helvetica/Courier, A4) ----------

const PDF_W = 595, PDF_H = 842, MARGIN = 56, CONTENT_W = PDF_W - MARGIN * 2;

// WinAnsi specials -> their single-byte codes (emitted raw into the stream,
// which is finally encoded latin1 so each char stays one byte).
const WINANSI = { '•': '\x95', '–': '\x96', '—': '\x97', '…': '\x85', '‘': '\x91', '’': '\x92', '“': '\x93', '”': '\x94', '‹': '\x8B', '›': '\x9B', '€': '\x80' };
function pdfStr(s) {
  let out = '';
  for (const ch of String(s)) {
    if (WINANSI[ch]) { out += WINANSI[ch]; continue; }
    const c = ch.codePointAt(0);
    out += (c >= 0x20 && c <= 0x7E) || (c >= 0xA0 && c <= 0xFF) ? ch : '?';
  }
  return out.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

// rough Helvetica advance width in em units - good enough for wrapping
function charW(ch) {
  const c = ch.codePointAt(0);
  if (c === 32) return 0.25;
  if (c >= 48 && c <= 57) return 0.55;
  if (ch >= 'A' && ch <= 'Z') return 0.65;
  if ('iljtf.,:;!\'|()[]{}'.includes(ch)) return 0.3;
  return 0.5;
}
function textWidth(text, size) {
  let w = 0;
  for (const ch of String(text)) w += charW(ch) * size;
  return w;
}
function wrapText(text, size, maxW) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const trial = cur ? `${cur} ${w}` : w;
    if (textWidth(trial, size) <= maxW || !cur) cur = trial;
    else { lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  return lines;
}

// Layout blocks into pages, then emit a correct xref'd PDF.
function pdfRender(blocks, title) {
  const pages = [];
  let cur = [];
  let y = PDF_H - MARGIN;
  const lineH = size => size * 1.35;
  const newPage = () => { pages.push(cur); cur = []; y = PDF_H - MARGIN; };
  const ensure = need => { if (y - need < MARGIN + 20) newPage(); };
  const push = (text, size, font, x = MARGIN, center = false) => {
    const h = lineH(size);
    ensure(h);
    cur.push({ text, size, font, x, center });
    y -= h;
  };

  if (title) { push(title, 18, 'F2', MARGIN, true); y -= 8; }
  for (const b of blocks) {
    switch (b.type) {
      case 'h': {
        const size = [0, 16, 14, 12.5, 11.5, 11.5, 11][Math.min(b.level, 6)];
        y -= 6; ensure(lineH(size) + 6);
        const txt = inlineTokens(b.text).map(t => t.text).join('');
        for (const ln of wrapText(txt, size, CONTENT_W)) push(ln, size, 'F2');
        y -= 2;
        break;
      }
      case 'p':
        for (const t of inlineTokens(b.text)) {
          for (const ln of wrapText(t.text, 11, CONTENT_W)) push(ln, 11, 'F1');
        }
        y -= 4;
        break;
      case 'ul': case 'ol':
        b.items.forEach((it, idx) => {
          const prefix = b.type === 'ul' ? '• ' : `${idx + 1}. `;
          const plain = inlineTokens(it).map(t => t.text).join('');
          for (const ln of wrapText(prefix + plain, 11, CONTENT_W)) push(ln, 11, 'F1', MARGIN + 36);
        });
        y -= 4;
        break;
      case 'code': {
        const maxChars = Math.floor(CONTENT_W / (9 * 0.6));
        for (const ln of String(b.text).split('\n')) {
          for (let off = 0; off < Math.max(1, ln.length); off += maxChars) {
            push(ln.slice(off, off + maxChars) || ' ', 9, 'F3', MARGIN + 18);
          }
        }
        y -= 4;
        break;
      }
      case 'table': {
        if (!b.rows.length) break;
        const cols = Math.max(...b.rows.map(r => r.length), 1);
        const data = b.rows.map(r => Array.from({ length: cols }, (_, c) =>
          inlineTokens(String(r[c] ?? '')).map(t => t.text).join('')));
        const size = 9, charWpt = size * 0.6;
        const maxTotal = Math.floor(CONTENT_W / charWpt);
        const widths = data[0].map((_, c) => Math.min(28, Math.max(...data.map(r => String(r[c]).length), 3) + 2));
        let total = widths.reduce((a, w) => a + w, 0) + (cols - 1) * 2;
        while (total > maxTotal && widths.some(w => w > 6)) {
          widths[widths.indexOf(Math.max(...widths))]--;
          total = widths.reduce((a, w) => a + w, 0) + (cols - 1) * 2;
        }
        data.forEach((r, ri) => {
          const line = r.map((c, i) => String(c).slice(0, widths[i]).padEnd(widths[i])).join('  ');
          push(line, size, ri === 0 ? 'F4' : 'F3');
        });
        y -= 4;
        break;
      }
      case 'pagebreak': newPage(); break;
    }
  }
  pages.push(cur);

  // Second pass: absolute y per line (leading = 1.35 * size).
  const out = pages.map(pg => {
    let yy = PDF_H - MARGIN;
    return pg.map(l => {
      yy -= l.size * 1.35;
      return { ...l, y: yy };
    });
  });

  const objects = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  const fontObjs = [
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>',
  ];
  fontObjs.forEach((f, i) => { objects[3 + i] = f; });
  const fontNum = { F1: 3, F2: 4, F3: 5, F4: 6 };
  const kids = [];
  let next = 7;
  out.forEach((pg, pi) => {
    const pageNum = next, contentNum = next + 1;
    next += 2;
    kids.push(`${pageNum} 0 R`);
    const parts = [];
    for (const l of pg) {
      const cx = l.center ? (PDF_W - textWidth(l.text, l.size)) / 2 : l.x;
      parts.push(`BT /${l.font} ${l.size} Tf 1 0 0 1 ${cx.toFixed(1)} ${l.y.toFixed(1)} Tm (${pdfStr(l.text)}) Tj ET`);
    }
    const pn = `Halaman ${pi + 1}`;
    parts.push(`BT /F1 9 Tf 1 0 0 1 ${(PDF_W - textWidth(pn, 9)) / 2} 30 Tm (${pdfStr(pn)}) Tj ET`);
    const stream = parts.join('\n');
    objects[pageNum] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PDF_W} ${PDF_H}] /Resources << /Font << /F1 ${fontNum.F1} 0 R /F2 ${fontNum.F2} 0 R /F3 ${fontNum.F3} 0 R /F4 ${fontNum.F4} 0 R >> >> /Contents ${contentNum} 0 R >>`;
    objects[contentNum] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  objects[2] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${out.length} >>`;

  // Assemble as a latin1 string: every char is <= 0xFF (pdfStr guarantees it
  // for content streams, everything else is ASCII), so string length == byte
  // length and xref offsets stay correct.
  let pdf = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offsets = [0];
  const maxObj = objects.length - 1;
  for (let i = 1; i <= maxObj; i++) {
    if (!objects[i]) continue;
    offsets[i] = pdf.length;
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = pdf.length;
  pdf += `xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= maxObj; i++) {
    pdf += `${String(offsets[i] || 0).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${maxObj + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}

// ---------- tool ----------

const FORMATS = {
  docx: { ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  xlsx: { ext: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  pdf: { ext: 'pdf', mime: 'application/pdf' },
  csv: { ext: 'csv', mime: 'text/csv' },
  md: { ext: 'md', mime: 'text/markdown' },
  markdown: { ext: 'md', mime: 'text/markdown' },
  txt: { ext: 'txt', mime: 'text/plain' },
  text: { ext: 'txt', mime: 'text/plain' },
  html: { ext: 'html', mime: 'text/html' },
};

function safeFilename(name, ext) {
  let base = String(name || `dokumen.${ext}`).split(/[\\/]/).pop() || `dokumen.${ext}`;
  base = base.replace(/[^\w.\- ()\[\]]/g, '_').replace(/^\.+/, '') || `dokumen.${ext}`;
  if (!base.toLowerCase().endsWith(`.${ext}`)) base += `.${ext}`;
  return base.slice(0, 120);
}

registerTool({
  name: 'create_document',
  description: 'Create a real document file and make it downloadable for the user. Formats: docx (Word - content = markdown), xlsx (Excel - sheets=[{name,rows:[[...]]}] or content=CSV), pdf (content = markdown), csv/md/txt/html (content = raw text). Write the FULL document content in one call. Returns a downloadable file.',
  permission: 'sensitive',
  timeoutMs: 60000,
  parameters: {
    type: 'object',
    properties: {
      format: { type: 'string', required: true, maxLength: 20, description: 'docx | xlsx | pdf | csv | md | txt | html' },
      filename: { type: 'string', maxLength: 200, description: 'Output filename, e.g. "Skripsi Bab 1.docx"' },
      title: { type: 'string', maxLength: 300, description: 'Document title (docx/pdf)' },
      content: { type: 'string', maxLength: MAX_CONTENT, description: 'Markdown for docx/pdf; raw text for csv/md/txt/html; CSV text for xlsx without sheets' },
      sheets: { type: 'array', description: 'xlsx only: [{name:"Sheet1", rows:[["A","B"],[1,2]]}] - first row is the header' },
    },
  },
  handler: async ({ format, filename, title, content, sheets }, ctx) => {
    const key = String(format || '').toLowerCase();
    const spec = FORMATS[key];
    if (!spec) throw new Error(`Unsupported format "${format}". Use: ${Object.keys(FORMATS).join(', ')}`);
    const needsContent = ['docx', 'pdf', 'csv', 'md', 'markdown', 'txt', 'text', 'html'].includes(key)
      || (key === 'xlsx' && !Array.isArray(sheets));
    if (needsContent && !String(content ?? '').trim()) {
      throw new Error(`content is required for ${key} (markdown for docx/pdf, raw text for text formats, CSV for xlsx)`);
    }
    if (key === 'xlsx' && Array.isArray(sheets) && !sheets.length) {
      throw new Error('sheets must be a non-empty array for xlsx');
    }

    let buf;
    if (key === 'docx') buf = buildDocx(parseBlocks(content), title);
    else if (key === 'xlsx') {
      const sheetList = Array.isArray(sheets) && sheets.length
        ? sheets
        : [{ name: 'Sheet1', rows: parseCsv(String(content ?? '')) }];
      buf = buildXlsx(sheetList);
    } else if (key === 'pdf') buf = pdfRender(parseBlocks(content), title);
    else buf = Buffer.from(String(content ?? ''), 'utf8');

    const name = safeFilename(filename, spec.ext);
    const dir = exportDir(ctx.userId);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, name), buf);

    const rel = `@exports/${name}`;
    const downloadUrl = `/api/files/download?path=${encodeURIComponent(rel)}`;
    ctx.emit?.({ type: 'download', path: rel, name, size: buf.length, mime: spec.mime });
    return {
      ok: true,
      format: spec.ext,
      name,
      path: rel,
      size: buf.length,
      downloadUrl,
      note: 'File dibuat dan siap didownload user lewat tombol download di chat. Sebutkan nama file dalam jawaban akhir.',
    };
  },
});
