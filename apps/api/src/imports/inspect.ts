// First line of defence for uploaded spreadsheets, before any parser touches the file.
// Reads only the ZIP central directory (no decompression), so a hostile file costs nothing.
//
// Rejects: unknown file types, macro-enabled workbooks (even renamed to .xlsx), external links
// and embedded objects, zip bombs (huge declared size or extreme compression ratio),
// encrypted entries, and files over the size limit. Malware scanning (ClamAV) runs after this.

import { UPLOAD_LIMITS, sniffSpreadsheet, type SpreadsheetKind } from '@shiftly/shared';

export type InspectFailure =
  | 'empty' | 'too_large' | 'unknown_type' | 'macro' | 'external_content' | 'zip_bomb' | 'encrypted' | 'corrupt' | 'too_many_entries';

export type InspectResult = { ok: true; kind: SpreadsheetKind } | { ok: false; reason: InspectFailure; detail?: string };

const MESSAGES: Record<InspectFailure, { ar: string; en: string }> = {
  empty: { ar: 'الملف فارغ', en: 'The file is empty' },
  too_large: { ar: 'حجم الملف أكبر من الحد المسموح (20 ميجابايت)', en: 'The file is larger than the 20 MB limit' },
  unknown_type: { ar: 'نوع الملف غير مدعوم؛ استخدم xlsx أو xls أو csv', en: 'Unsupported file type; use xlsx, xls or csv' },
  macro: { ar: 'الملف يحتوي على ماكرو ولا يمكن قبوله؛ احفظه بصيغة xlsx عادية', en: 'The file contains macros; save it as a regular .xlsx' },
  external_content: { ar: 'الملف يحتوي على روابط أو كائنات خارجية', en: 'The file contains external links or embedded objects' },
  zip_bomb: { ar: 'الملف مضغوط بشكل غير طبيعي ولا يمكن قبوله', en: 'The file is abnormally compressed and was rejected' },
  encrypted: { ar: 'الملف محمي بكلمة مرور؛ أزل الحماية ثم ارفعه', en: 'The file is password-protected; remove the password and upload again' },
  corrupt: { ar: 'الملف تالف أو غير مكتمل', en: 'The file is damaged or incomplete' },
  too_many_entries: { ar: 'بنية الملف غير طبيعية', en: 'The file structure is abnormal' },
};
export const inspectMessage = (r: InspectFailure) => MESSAGES[r];

const FORBIDDEN_PARTS: Array<[RegExp, InspectFailure]> = [
  [/(^|\/)vbaProject\.bin$/i, 'macro'],
  [/^xl\/macrosheets\//i, 'macro'],
  [/^xl\/externalLinks\//i, 'external_content'],
  [/^xl\/embeddings\//i, 'external_content'],
  [/^xl\/activeX\//i, 'external_content'],
  [/^xl\/connections\.xml$/i, 'external_content'],
];

export function inspectSpreadsheet(buf: Buffer): InspectResult {
  if (buf.length === 0) return { ok: false, reason: 'empty' };
  if (buf.length > UPLOAD_LIMITS.maxBytes) return { ok: false, reason: 'too_large' };
  const kind = sniffSpreadsheet(buf.subarray(0, 4096));
  if (!kind) return { ok: false, reason: 'unknown_type' };
  if (kind === 'xls') return inspectOle(buf);
  if (kind === 'csv') return { ok: true, kind };
  return inspectZip(buf);
}

function inspectZip(buf: Buffer): InspectResult {
  // End-of-central-directory record: last 22 bytes + up to 64 KiB comment.
  const min = Math.max(0, buf.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return { ok: false, reason: 'corrupt', detail: 'no end of central directory' };
  const entries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (entries === 0xffff || cdOffset === 0xffffffff) return { ok: false, reason: 'zip_bomb', detail: 'zip64 not accepted' };
  if (entries > 10_000) return { ok: false, reason: 'too_many_entries' };
  if (cdOffset + cdSize > buf.length) return { ok: false, reason: 'corrupt', detail: 'central directory out of range' };

  let p = cdOffset, total = 0, sawWorkbook = false;
  for (let n = 0; n < entries; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return { ok: false, reason: 'corrupt', detail: 'bad central header' };
    const flags = buf.readUInt16LE(p + 8);
    const compressed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (flags & 0x1) return { ok: false, reason: 'encrypted' };
    for (const [re, reason] of FORBIDDEN_PARTS) if (re.test(name)) return { ok: false, reason, detail: name };
    if (name === 'xl/workbook.xml') sawWorkbook = true;
    total += size;
    if (total > UPLOAD_LIMITS.maxUncompressedBytes) return { ok: false, reason: 'zip_bomb', detail: 'total size' };
    if (size > 1024 * 1024 && compressed > 0 && size / compressed > UPLOAD_LIMITS.maxCompressionRatio) {
      return { ok: false, reason: 'zip_bomb', detail: `${name} ratio ${Math.round(size / compressed)}` };
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  if (!sawWorkbook) return { ok: false, reason: 'unknown_type', detail: 'zip without xl/workbook.xml' };
  return { ok: true, kind: 'xlsx' };
}

/** Legacy .xls (OLE2): reject if the compound file contains a VBA storage. */
function inspectOle(buf: Buffer): InspectResult {
  const utf16 = (s: string) => Buffer.from(s, 'utf16le');
  if (buf.includes(utf16('_VBA_PROJECT'))) return { ok: false, reason: 'macro' };
  if (buf.includes(utf16('EncryptionInfo')) || buf.includes(utf16('FilePass'))) return { ok: false, reason: 'encrypted' };
  return { ok: true, kind: 'xls' };
}
