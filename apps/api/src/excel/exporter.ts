// Excel export with the formatting the prompt asks for: right-to-left sheet for Arabic,
// frozen header row, sensible column widths, typed dates and SAR amounts, and every text
// cell passed through sanitizeForExport() against formula injection.
//
// Password-protected export: ExcelJS cannot write an encrypted .xlsx (sheet "protection" is
// trivially removable and is NOT encryption). We therefore wrap the workbook in an AES-256
// encrypted ZIP, which Windows/macOS/7-Zip open with the password. This is the one decision
// in this file that may change: if you prefer native Office encryption, a small worker step
// with `msoffcrypto-tool` can replace it.

import { Injectable } from '@nestjs/common';
import ExcelJS from 'exceljs';
import { sanitizeForExport } from '@shiftly/shared';

export interface ExportColumn {
  key: string;
  ar: string;
  en: string;
  width?: number;
  type?: 'text' | 'date' | 'sar' | 'number';
  sensitive?: boolean;
}

export interface ExportFile { body: Buffer; ext: 'xlsx' | 'zip'; contentType: string }

@Injectable()
export class ExcelExporter {
  async workbook(opts: {
    sheetName: string;
    lang: 'ar' | 'en';
    columns: ExportColumn[];
    rows: Record<string, unknown>[];
    password?: string | undefined;
  }): Promise<ExportFile> {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Shiftly';
    wb.created = new Date();
    const ws = wb.addWorksheet(opts.sheetName.slice(0, 31), {
      views: [{ state: 'frozen', ySplit: 1, rightToLeft: opts.lang === 'ar' }],
    });
    ws.columns = opts.columns.map((c) => ({
      header: opts.lang === 'ar' ? c.ar : c.en,
      key: c.key,
      width: c.width ?? 18,
      style: c.type === 'date' ? { numFmt: 'yyyy-mm-dd' } : c.type === 'sar' ? { numFmt: '#,##0.00 "ر.س"' } : {},
    }));
    const header = ws.getRow(1);
    header.font = { bold: true, name: 'Arial' };
    header.alignment = { vertical: 'middle', horizontal: opts.lang === 'ar' ? 'right' : 'left' };
    header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF4FF' } };

    for (const r of opts.rows) {
      const values: Record<string, unknown> = {};
      for (const c of opts.columns) {
        let v = r[c.key];
        if (c.type === 'date' && typeof v === 'string') v = new Date(`${v}T00:00:00Z`);
        if ((c.type === 'sar' || c.type === 'number') && typeof v === 'string' && v !== '') v = Number(v);
        values[c.key] = sanitizeForExport(v ?? '');
      }
      ws.addRow(values);
    }
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: opts.columns.length } };

    const xlsx = Buffer.from(await wb.xlsx.writeBuffer());
    if (!opts.password) {
      return { body: xlsx, ext: 'xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
    }
    const { encryptedZip } = await import('./encrypted-zip.ts');
    return { body: await encryptedZip(`${opts.sheetName}.xlsx`, xlsx, opts.password), ext: 'zip', contentType: 'application/zip' };
  }
}
