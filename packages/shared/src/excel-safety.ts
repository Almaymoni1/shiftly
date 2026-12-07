// Spreadsheet safety rules shared by import (API worker) and export (API + offline mobile export).
// OWASP CSV/formula injection: a cell that starts with = + - @ TAB or CR can run as a formula
// when the file is opened. We neutralize those on the way out AND on the way in.

const DANGEROUS_START = /^[=+\-@\t\r]/;

/** Export: text cells that could be read as a formula get a leading apostrophe. */
export function sanitizeForExport(value: unknown): unknown {
  if (typeof value !== 'string') return value;   // real numbers/dates are written as typed cells
  return DANGEROUS_START.test(value) ? `'${value}` : value;
}

export interface ImportCellCheck {
  value: string;
  flagged: boolean;   // true = the original looked like a formula; show a warning in the preview
}

/**
 * Import: strip the formula trigger so the text is stored literally. A phone "+9665…" is a
 * legitimate case, so we keep the text and only flag it; validators decide what is valid.
 */
export function sanitizeOnImport(raw: string): ImportCellCheck {
  const value = raw.replace(/\u0000/g, '').trim();
  if (!DANGEROUS_START.test(value)) return { value, flagged: false };
  const looksLikePhone = /^\+\d[\d\s-]{6,}$/.test(value);
  const looksLikeNegativeNumber = /^-\d+(\.\d+)?$/.test(value);
  if (looksLikePhone || looksLikeNegativeNumber) return { value, flagged: false };
  return { value: value.replace(/^[=+\-@\t\r]+/, '').trim(), flagged: true };
}

/** Upload limits. Checked in the API before the file is parsed, and again inside the worker. */
export const UPLOAD_LIMITS = {
  maxBytes: 20 * 1024 * 1024,
  maxRows: 50_000,
  maxColumns: 200,
  maxUncompressedBytes: 200 * 1024 * 1024,   // zip-bomb guard for .xlsx
  maxCompressionRatio: 100,
} as const;

export type SpreadsheetKind = 'xlsx' | 'xls' | 'csv';

/**
 * Identify a file by its first bytes, never by its extension or the browser's MIME type.
 * .xlsx is a ZIP (PK\x03\x04); .xls is OLE2 (D0 CF 11 E0); CSV is text without NUL bytes.
 * A macro-enabled workbook (.xlsm) is also a ZIP — the worker rejects it by finding
 * xl/vbaProject.bin inside, see apps/api/src/imports/inspect.ts.
 */
export function sniffSpreadsheet(head: Uint8Array): SpreadsheetKind | null {
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return 'xlsx';
  if (head.length >= 8 && head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0) return 'xls';
  const sample = head.subarray(0, Math.min(head.length, 4096));
  if (sample.length > 0 && !sample.includes(0)) return 'csv';
  return null;
}
