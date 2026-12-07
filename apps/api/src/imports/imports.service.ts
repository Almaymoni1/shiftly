import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Queue } from 'bullmq';
import {
  hasPermission, mask, validateEmployeeRow, type EmployeeField, type Issue, type Subject,
} from '@shiftly/shared';
import { DbService, type Tx } from '../db/db.service.ts';
import { StorageService, tenantKey } from '../storage/storage.service.ts';
import { employeeTemplate, errorReport } from '../excel/workbooks.ts';
import { inspectMessage, inspectSpreadsheet } from './inspect.ts';
import { MalwareScanner } from './malware-scanner.ts';

export const IMPORT_QUEUE = Symbol('IMPORT_QUEUE');
export type ImportJob =
  | { type: 'validate'; tenantId: string; userId: string; batchId: string }
  | { type: 'commit'; tenantId: string; userId: string; batchId: string };

const SENSITIVE_RAW: EmployeeField[] = ['national_id', 'iban', 'salary'];

/** BullMQ refuses custom job ids containing ':' (its own key separator). */
export const jobId = (...parts: Array<string | number>) => parts.join('-');

@Injectable()
export class ImportsService {
  constructor(
    private readonly db: DbService,
    private readonly storage: StorageService,
    private readonly scanner: MalwareScanner,
    @Inject(IMPORT_QUEUE) private readonly queue: Queue<ImportJob>,
  ) {}

  private ctx(s: Subject, meta: { ip?: string; requestId?: string } = {}) {
    return { tenantId: s.tenantId, userId: s.userId, ...meta };
  }

  async upload(s: Subject, file: { buffer: Buffer; filename: string }, meta: { ip?: string; requestId?: string }) {
    const check = inspectSpreadsheet(file.buffer);
    if (!check.ok) throw new UnprocessableEntityException({ code: `file_${check.reason}`, message: inspectMessage(check.reason) });
    const scan = await this.scanner.scan(file.buffer);
    if (!scan.clean) throw new UnprocessableEntityException({ code: 'file_malware', message: { ar: 'تم رفض الملف لاحتوائه على برمجية ضارة', en: 'The file was rejected by the malware scanner' } });

    const sha = createHash('sha256').update(file.buffer).digest();
    const safeName = file.filename.replace(/[^\p{L}\p{N} ._-]/gu, '_').slice(0, 120) || 'upload';
    const batch = await this.db.withTenant(this.ctx(s, meta), async (tx) => {
      const b = (await tx.query<{ id: string }>(
        `INSERT INTO import_batches (tenant_id, kind, status, file_name, file_key, file_sha256, created_by)
         VALUES (app.current_tenant(), 'employees', 'uploaded', $1, 'pending', $2, $3) RETURNING id`, [safeName, sha, s.userId])).rows[0]!;
      const key = tenantKey(s.tenantId, 'imports', b.id, `source.${check.kind}`);
      await this.storage.put(key, file.buffer, 'application/octet-stream');
      await tx.query("UPDATE import_batches SET file_key = $2, status = 'validating' WHERE id = $1", [b.id, key]);
      return b;
    });
    try {
      await this.queue.add('validate', { type: 'validate', tenantId: s.tenantId, userId: s.userId, batchId: batch.id },
        { jobId: jobId('validate', batch.id, Date.now()), attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: 100 });
    } catch (e) {
      // The queue is down: say so on the batch instead of leaving it "validating" forever.
      await this.db.withTenant(this.ctx(s, meta), (tx) => tx.query(
        "UPDATE import_batches SET status = 'failed', failure_reason = 'internal_error' WHERE id = $1 AND status = 'validating'", [batch.id]));
      throw e;
    }
    return { id: batch.id, status: 'validating' };
  }

  async get(s: Subject, id: string, q: { status?: 'ok' | 'warning' | 'error'; offset: number; limit: number }) {
    return this.db.withTenant(this.ctx(s), async (tx) => {
      const batch = (await tx.query(
        `SELECT id, kind, status, failure_reason, file_name, row_count, ok_count, warning_count, error_count, match_key, duplicate_mode,
                mapping, created_at, committed_at, committed_at + interval '72 hours' AS rollback_until, rolled_back_at
           FROM import_batches WHERE id = $1`, [id])).rows[0];
      if (!batch) throw new NotFoundException();
      const params: unknown[] = [id, q.limit, q.offset];
      const filter = q.status ? (params.push(q.status), `AND status = $${params.length}`) : '';
      const rows = (await tx.query(
        `SELECT row_no, raw, value, status, issues, match_id, edited FROM import_rows
          WHERE batch_id = $1 ${filter} ORDER BY row_no LIMIT $2 OFFSET $3`, params)).rows;
      const showSensitive = hasPermission(s, 'employee.sensitive.read');
      for (const r of rows) {
        if (showSensitive) continue;
        for (const f of SENSITIVE_RAW) {
          if (r.raw[f] != null) r.raw[f] = mask(String(r.raw[f]));
          if (r.value[f] != null) r.value[f] = f === 'salary' ? null : mask(String(r.value[f]));
        }
      }
      return { batch, rows };
    });
  }

  /** User corrected the column mapping in the preview: remember it and validate again. */
  async setMapping(s: Subject, id: string, mapping: Record<string, EmployeeField | null>) {
    const used = Object.values(mapping).filter((f): f is EmployeeField => !!f);
    if (new Set(used).size !== used.length) throw new BadRequestException({ code: 'duplicate_mapping' });
    await this.db.withTenant(this.ctx(s), async (tx) => {
      const b = await this.lockBatch(tx, id, ['ready', 'failed']);
      await tx.query("UPDATE import_batches SET mapping = $2, status = 'validating' WHERE id = $1", [b.id, JSON.stringify(mapping)]);
    });
    await this.queue.add('validate', { type: 'validate', tenantId: s.tenantId, userId: s.userId, batchId: id }, { attempts: 3 });
  }

  /** Inline cell edit in the preview: re-validated with exactly the same rules as the worker. */
  async editRow(s: Subject, id: string, rowNo: number, patch: Partial<Record<EmployeeField, string | number | null>>) {
    return this.db.withTenant(this.ctx(s), async (tx) => {
      await this.lockBatch(tx, id, ['ready']);
      const row = (await tx.query<{ raw: Record<string, unknown> }>('SELECT raw FROM import_rows WHERE batch_id = $1 AND row_no = $2', [id, rowNo])).rows[0];
      if (!row) throw new NotFoundException();
      const raw = { ...row.raw, ...patch };
      const branchCodes = new Set((await tx.query<{ code: string }>('SELECT code FROM branches WHERE code IS NOT NULL AND archived_at IS NULL')).rows.map((r) => r.code));
      const r = validateEmployeeRow(raw, { branchCodes });
      await tx.query(
        'UPDATE import_rows SET raw = $3, value = $4, status = $5, issues = $6, edited = true WHERE batch_id = $1 AND row_no = $2',
        [id, rowNo, JSON.stringify(raw), JSON.stringify(r.value), r.status, JSON.stringify(r.issues)]);
      await this.recount(tx, id);
      return r;
    });
  }

  async commit(s: Subject, id: string, opts: { matchKey: 'employee_no' | 'email' | 'phone'; duplicateMode: 'update' | 'skip' | 'create' }, meta: { ip?: string; requestId?: string }) {
    if (opts.duplicateMode === 'update' && !hasPermission(s, 'employee.write')) throw new ForbiddenException({ code: 'forbidden' });
    await this.db.withTenant(this.ctx(s, meta), async (tx) => {
      const b = await this.lockBatch(tx, id, ['ready']);
      // The file must not be a way around the form's rule: national ID / IBAN / salary need
      // employee.sensitive.write, whichever channel they arrive through.
      if (!hasPermission(s, 'employee.sensitive.write')) {
        const sensitive = (await tx.query(
          "SELECT 1 FROM import_rows WHERE batch_id = $1 AND status <> 'error' AND value ?| array['national_id','iban','salary'] LIMIT 1", [id])).rowCount;
        if (sensitive) throw new ForbiddenException({ code: 'sensitive_write_forbidden' });
      }
      const ok = (await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM import_rows WHERE batch_id = $1 AND status <> 'error'", [b.id])).rows[0]!.n;
      if (ok === 0) throw new ConflictException({ code: 'nothing_to_import' });
      await tx.query("UPDATE import_batches SET status = 'committing', match_key = $2, duplicate_mode = $3 WHERE id = $1", [id, opts.matchKey, opts.duplicateMode]);
    });
    try {
      await this.queue.add('commit', { type: 'commit', tenantId: s.tenantId, userId: s.userId, batchId: id }, { jobId: jobId('commit', id), attempts: 1 });
    } catch (e) {
      // Nothing was written yet: put the batch back to "ready" so the user can simply try again.
      await this.db.withTenant(this.ctx(s, meta), (tx) => tx.query(
        "UPDATE import_batches SET status = 'ready' WHERE id = $1 AND status = 'committing'", [id]));
      throw e;
    }
    return { status: 'committing' };
  }

  async rollback(s: Subject, id: string, force: boolean, meta: { ip?: string; requestId?: string }) {
    return this.db.withTenant(this.ctx(s, meta), async (tx) => {
      try {
        return (await tx.query('SELECT * FROM app.import_rollback($1, $2)', [id, force])).rows[0];
      } catch (e) {
        const err = e as { code?: string; message?: string };
        if (err.code === '40001') throw new ConflictException({ code: 'rollback_conflicts', message: err.message });
        if (err.code === '55000') throw new ConflictException({ code: 'rollback_not_allowed', message: err.message });
        if (err.code === 'P0002') throw new NotFoundException();
        throw e;
      }
    });
  }

  /** Rows for the rejected-rows report; sensitive cells masked unless the user may see them. */
  async errorRows(s: Subject, id: string, lang: 'ar' | 'en' = 'ar') {
    return this.db.withTenant(this.ctx(s), async (tx) => {
      const b = (await tx.query<{ mapping: Record<string, EmployeeField | null> | null }>('SELECT mapping FROM import_batches WHERE id = $1', [id])).rows[0];
      if (!b) throw new NotFoundException();
      const fields = Object.values(b.mapping ?? {}).filter((f): f is EmployeeField => !!f);
      const showSensitive = hasPermission(s, 'employee.sensitive.read');
      const rows = (await tx.query<{ raw: Record<string, unknown>; issues: Issue[] }>(
        "SELECT raw, issues FROM import_rows WHERE batch_id = $1 AND status = 'error' ORDER BY row_no", [id])).rows;
      return {
        fields,
        rows: rows.map((r) => ({
          cells: fields.map((f) => {
            const v = (r.raw[f] as string | number | null) ?? null;
            return v != null && !showSensitive && SENSITIVE_RAW.includes(f) ? mask(String(v)) : v;
          }),
          reasons: r.issues.filter((i) => i.severity === 'error').map((i) => (lang === 'ar' ? i.ar : i.en)),
        })),
      };
    });
  }

  async errorFile(s: Subject, id: string, lang: 'ar' | 'en'): Promise<Buffer> {
    const { fields, rows } = await this.errorRows(s, id, lang);
    return errorReport(lang, fields, rows);
  }

  async template(s: Subject, lang: 'ar' | 'en'): Promise<Buffer> {
    const lists = await this.db.withTenant(this.ctx(s), async (tx) => ({
      branchCodes: (await tx.query<{ code: string }>('SELECT code FROM branches WHERE code IS NOT NULL AND archived_at IS NULL ORDER BY code')).rows.map((r) => r.code),
      positions: (await tx.query<{ name: string }>(`SELECT ${lang === 'ar' ? 'name_ar' : 'coalesce(name_en, name_ar)'} AS name FROM positions ORDER BY 1`)).rows.map((r) => r.name),
    }));
    return employeeTemplate(lang, lists);
  }

  private async lockBatch(tx: Tx, id: string, allowed: string[]) {
    const b = (await tx.query<{ id: string; status: string }>('SELECT id, status FROM import_batches WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!b) throw new NotFoundException();
    if (!allowed.includes(b.status)) throw new ConflictException({ code: 'batch_state', status: b.status });
    return b;
  }

  async recount(tx: Tx, id: string) {
    await tx.query(
      `UPDATE import_batches b SET
         row_count = c.total, ok_count = c.ok, warning_count = c.warn, error_count = c.err
       FROM (SELECT count(*)::int AS total,
                    count(*) FILTER (WHERE status = 'ok')::int AS ok,
                    count(*) FILTER (WHERE status = 'warning')::int AS warn,
                    count(*) FILTER (WHERE status = 'error')::int AS err
               FROM import_rows WHERE batch_id = $1) c
       WHERE b.id = $1`, [id]);
  }
}
