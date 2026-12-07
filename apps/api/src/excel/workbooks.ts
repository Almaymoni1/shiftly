// Reading uploaded workbooks into rows, and writing the import template and the error report.
//   .xlsx → ExcelJS (streaming reader, bounded memory)
//   .xls  → SheetJS (ExcelJS cannot read the legacy format)
//   .csv  → our own parser (csv.ts), which handles Arabic encodings

import ExcelJS from 'exceljs';
import { Readable } from 'node:stream';
import { TEMPLATE_COLUMNS, UPLOAD_LIMITS, sanitizeForExport, type EmployeeField, type SpreadsheetKind } from '@shiftly/shared';
import { decodeCsv, parseCsv } from '../imports/csv.ts';

export type Cell = string | number | Date | null;

export async function readRows(buf: Buffer, kind: SpreadsheetKind): Promise<Cell[][]> {
  // Header + max rows + one extra: reading one row past the limit is how the caller knows the file
  // is too long, instead of silently importing only the first 50,000 rows.
  const limit = UPLOAD_LIMITS.maxRows + 2;
  if (kind === 'csv') return parseCsv(decodeCsv(buf), limit);
  if (kind === 'xls') {
    const XLSX = await import('xlsx');
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: true, cellFormula: true, cellHTML: false });
    const ws = wb.Sheets[wb.SheetNames[0]!]!;
    // Same rule as .xlsx: formula cells become "=…" text so the validator flags them; never evaluated.
    for (const [addr, cell] of Object.entries(ws)) {
      const c = cell as { f?: string; v?: unknown; t?: string };
      if (!addr.startsWith('!') && c && typeof c.f === 'string') { c.v = `=${c.f}`; c.t = 's'; }
    }
    return (XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null }) as Cell[][]).slice(0, limit);
  }
  const rows: Cell[][] = [];
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(bufferToStream(buf), {
    sharedStrings: 'cache', hyperlinks: 'ignore', styles: 'ignore', worksheets: 'emit', entries: 'emit',
  });
  for await (const sheet of reader) {
    for await (const row of sheet) {
      const values = (row.values as unknown[]).slice(1).map(cellValue);
      if (values.some((v) => v !== null && v !== '')) rows.push(values);
      if (rows.length >= limit) break;
    }
    break;   // first sheet only; the template keeps instructions on later sheets
  }
  return rows;
}

function cellValue(v: unknown): Cell {
  if (v == null) return null;
  if (typeof v === 'string' || typeof v === 'number' || v instanceof Date) return v;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'object') {
    const o = v as { result?: unknown; text?: unknown; richText?: Array<{ text: string }>; formula?: unknown };
    if (o.richText) return o.richText.map((r) => r.text).join('');
    if (o.text != null) return String(o.text);
    // A formula is never evaluated. We hand its text on (as "=…") so the import validator flags it
    // (formula_stripped) and the user sees a warning — instead of a silently empty or cached value.
    if (o.formula != null) return `=${String(o.formula)}`;
    if ((o as { sharedFormula?: unknown }).sharedFormula != null) return `=${String((o as { sharedFormula: unknown }).sharedFormula)}`;
  }
  return String(v);
}

function bufferToStream(buf: Buffer) {
  return Readable.from(buf);
}

// ---------------------------------------------------------------------------
// Template: Arabic + English headers, drop-down lists, an instructions sheet and examples.
// ---------------------------------------------------------------------------


export async function employeeTemplate(lang: 'ar' | 'en', lists: { branchCodes: string[]; positions: string[] }): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const rtl = lang === 'ar';
  const ws = wb.addWorksheet(rtl ? 'الموظفون' : 'Employees', { views: [{ state: 'frozen', ySplit: 1, rightToLeft: rtl }] });
  ws.columns = TEMPLATE_COLUMNS.map((c) => ({ header: `${rtl ? c.ar : c.en}${c.required ? ' *' : ''}`, key: c.field, width: c.width }));
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF4FF' } };
  TEMPLATE_COLUMNS.forEach((c, i) => { ws.getRow(1).getCell(i + 1).note = rtl ? c.note.ar : c.note.en; });
  ws.addRow(Object.fromEntries(TEMPLATE_COLUMNS.map((c) => [c.field, c.example])));
  ws.getRow(2).font = { italic: true, color: { argb: 'FF888888' } };

  // Hidden sheet holds the drop-down values, so lists of any length work.
  const lists_ = wb.addWorksheet('lists', { state: 'veryHidden' });
  lists.branchCodes.forEach((b, i) => { lists_.getCell(i + 1, 1).value = sanitizeForExport(b) as string; });
  lists.positions.forEach((p, i) => { lists_.getCell(i + 1, 2).value = sanitizeForExport(p) as string; });
  const col = (f: EmployeeField) => TEMPLATE_COLUMNS.findIndex((c) => c.field === f) + 1;
  for (let r = 2; r <= 2000; r++) {
    if (lists.branchCodes.length) ws.getCell(r, col('branch_code')).dataValidation = {
      type: 'list', allowBlank: true, formulae: [`lists!$A$1:$A$${lists.branchCodes.length}`],
      showErrorMessage: true, errorTitle: rtl ? 'فرع غير معروف' : 'Unknown branch', error: rtl ? 'اختر فرعاً من القائمة' : 'Pick a branch from the list',
    };
    if (lists.positions.length) ws.getCell(r, col('position')).dataValidation = {
      type: 'list', allowBlank: true, formulae: [`lists!$B$1:$B$${lists.positions.length}`],
    };
    ws.getCell(r, col('hire_date')).dataValidation = {
      type: 'date', operator: 'between', allowBlank: true, formulae: [new Date('1950-01-01'), new Date('2100-12-31')],
      showErrorMessage: true, error: rtl ? 'أدخل تاريخاً ميلادياً صحيحاً' : 'Enter a valid Gregorian date',
    };
    ws.getCell(r, col('hire_date')).numFmt = 'yyyy-mm-dd';
    for (const f of ['employee_no', 'phone', 'national_id', 'iban'] as const) ws.getCell(r, col(f)).numFmt = '@';   // keep leading zeros
  }

  const help = wb.addWorksheet(rtl ? 'التعليمات' : 'Instructions', { views: [{ rightToLeft: rtl }] });
  help.columns = [{ width: 28 }, { width: 70 }];
  const lines = rtl ? [
    ['كيف تستخدم القالب', ''],
    ['1', 'املأ ورقة «الموظفون» صفاً لكل موظف. احذف صف المثال الرمادي.'],
    ['2', 'الأعمدة المعلّمة بـ * إلزامية.'],
    ['3', 'الفرع والمسمى الوظيفي من القوائم المنسدلة.'],
    ['4', 'التاريخ ميلادي بصيغة سنة-شهر-يوم. يمكنك عرضه هجرياً داخل التطبيق.'],
    ['5', 'لا تضع صيغاً أو ماكرو في الملف؛ تُرفض الملفات التي تحتوي ماكرو.'],
    ['6', 'ستظهر لك معاينة قبل الحفظ، ويمكنك التراجع عن الاستيراد خلال 72 ساعة.'],
  ] : [
    ['How to use this template', ''],
    ['1', 'Fill the "Employees" sheet, one row per employee. Delete the grey example row.'],
    ['2', 'Columns marked * are required.'],
    ['3', 'Pick branch and position from the drop-down lists.'],
    ['4', 'Dates are Gregorian, yyyy-mm-dd. The app can display Hijri.'],
    ['5', 'No formulas or macros; files with macros are rejected.'],
    ['6', 'You will see a preview before saving, and can undo the import for 72 hours.'],
  ];
  lines.forEach((l) => help.addRow(l));
  help.getRow(1).font = { bold: true, size: 14 };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** Rejected rows only, original columns + a reason column, ready to fix and re-upload. */
export async function errorReport(lang: 'ar' | 'en', headers: string[], rows: Array<{ cells: Cell[]; reasons: string[] }>): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const rtl = lang === 'ar';
  const ws = wb.addWorksheet(rtl ? 'الصفوف المرفوضة' : 'Rejected rows', { views: [{ state: 'frozen', ySplit: 1, rightToLeft: rtl }] });
  ws.addRow([...headers, rtl ? 'سبب الرفض' : 'Reason']);
  ws.getRow(1).font = { bold: true };
  for (const r of rows) {
    const row = ws.addRow([...r.cells.map((c) => sanitizeForExport(c ?? '')), r.reasons.join(' • ')]);
    row.getCell(headers.length + 1).font = { color: { argb: 'FFB91C1C' } };
  }
  ws.columns.forEach((c: { width?: number }, i: number) => { c.width = i === headers.length ? 60 : 18; });
  return Buffer.from(await wb.xlsx.writeBuffer());
}
