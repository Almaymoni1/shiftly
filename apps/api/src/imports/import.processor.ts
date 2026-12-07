// Runs in the worker process (src/worker.ts), never in the HTTP process.
//   validate: file → rows → mapping → validateEmployeeRow() → import_rows (preview)
//   commit:   preview rows → employees, in ONE transaction, recording every change for rollback

import { Injectable, Logger } from '@nestjs/common';
import {
  REQUIRED_EMPLOYEE_FIELDS, UPLOAD_LIMITS, findInFileDuplicates, headerSignature, isTemplateExampleRow, proposeMapping,
  validateEmployeeRow, type EmployeeField, type EmployeeRow, type Issue,
} from '@shiftly/shared';
import { DbService, type Tx } from '../db/db.service.ts';
import { KeyService } from '../security/key.service.ts';
import { StorageService } from '../storage/storage.service.ts';
import { readRows, type Cell } from '../excel/workbooks.ts';
import { inspectSpreadsheet } from './inspect.ts';
import { ImportsService, type ImportJob } from './imports.service.ts';

type Mapping = Record<string, EmployeeField | null>;   // column index → field

/** A failure the user can act on; its reason is shown in the preview. */
export class ImportFailure extends Error {
  readonly reason: 'too_many_rows' | 'file_unreadable' | 'no_header';
  constructor(reason: ImportFailure['reason']) { super(reason); this.reason = reason; }
}

@Injectable()
export class ImportProcessor {
  private readonly log = new Logger('imports');
  constructor(
    private readonly db: DbService,
    private readonly storage: StorageService,
    private readonly keys: KeyService,
    private readonly imports: ImportsService,
  ) {}

  async handle(job: ImportJob): Promise<void> {
    const ctx = { tenantId: job.tenantId, userId: job.userId };
    try {
      if (job.type === 'validate') await this.validate(ctx, job.batchId);
      else await this.commit(ctx, job.batchId);
    } catch (e) {
      this.log.error(`batch ${job.batchId} ${job.type} failed: ${(e as Error).message}`);
      const reason = e instanceof ImportFailure ? e.reason : 'internal_error';
      await this.db.withTenant(ctx, (tx) => tx.query(
        `UPDATE import_batches SET status = CASE WHEN status = 'committing' THEN 'ready' ELSE 'failed' END,
                failure_reason = $2 WHERE id = $1`, [job.batchId, reason]));
      if (!(e instanceof ImportFailure)) throw e;   // known user-facing failures are not retried
    }
  }

  private async validate(ctx: { tenantId: string; userId: string }, batchId: string) {
    const batch = await this.db.withTenant(ctx, async (tx) =>
      (await tx.query<{ file_key: string; mapping: Mapping | null }>('SELECT file_key, mapping FROM import_batches WHERE id = $1', [batchId])).rows[0]);
    if (!batch) return;
    const buf = await this.storage.get(batch.file_key).catch(() => { throw new ImportFailure('file_unreadable'); });
    const check = inspectSpreadsheet(buf);   // again: the stored object is re-checked, not trusted
    if (!check.ok) throw new ImportFailure('file_unreadable');
    const [header = [], ...data] = await readRows(buf, check.kind);
    if (header.length === 0) throw new ImportFailure('no_header');
    if (data.length > UPLOAD_LIMITS.maxRows) throw new ImportFailure('too_many_rows');
    const headers = header.map((h) => String(h ?? '').trim());

    await this.db.withTenant(ctx, async (tx) => {
      const signature = headerSignature(headers);
      let mapping = batch.mapping;
      if (!mapping) {
        const saved = (await tx.query<{ mapping: Mapping }>(
          "SELECT mapping FROM column_mappings WHERE kind = 'employees' AND signature = $1", [signature])).rows[0];
        mapping = saved?.mapping ?? Object.fromEntries(proposeMapping(headers).map((p) => [String(p.column), p.field]));
      } else {
        await tx.query(
          `INSERT INTO column_mappings (tenant_id, kind, signature, mapping) VALUES (app.current_tenant(), 'employees', $1, $2)
           ON CONFLICT (tenant_id, kind, signature) DO UPDATE SET mapping = EXCLUDED.mapping, updated_at = now()`,
          [signature, JSON.stringify(mapping)]);
      }
      await tx.query('UPDATE import_batches SET mapping = $2 WHERE id = $1', [batchId, JSON.stringify(mapping)]);
      await tx.query('DELETE FROM import_rows WHERE batch_id = $1', [batchId]);

      const mapped = new Set(Object.values(mapping));
      const missing = REQUIRED_EMPLOYEE_FIELDS.filter((f) => !mapped.has(f));
      if (missing.length) {   // the preview asks the user to map these columns
        await tx.query("UPDATE import_batches SET status = 'ready', row_count = $2, error_count = $2 WHERE id = $1", [batchId, data.length]);
        return;
      }

      const branchCodes = new Set((await tx.query<{ code: string }>('SELECT code FROM branches WHERE code IS NOT NULL AND archived_at IS NULL')).rows.map((r) => r.code));
      const existing = await this.existingKeys(tx);
      const results = data.map((cells, i) => {
        const raw = toRaw(cells, mapping!);
        return { rowNo: i + 2, raw, skip: isTemplateExampleRow(raw), ...validateEmployeeRow(raw, { branchCodes }) };
      }).filter((r) => !r.skip);

      for (const key of ['employee_no', 'email', 'phone'] as const) {
        for (const [value, idx] of findInFileDuplicates(results.map((r) => r.value), key)) {
          for (const i of idx) {
            const r = results[i]!;
            r.issues.push(dupIssue(key, value, idx.map((j) => results[j]!.rowNo).filter((n) => n !== r.rowNo)));
            r.status = 'error';
          }
        }
      }

      for (let i = 0; i < results.length; i += 500) {   // chunked multi-row insert
        const chunk = results.slice(i, i + 500);
        const values: unknown[] = [];
        const tuples = chunk.map((r, j) => {
          const matchId = (r.value.employee_no && existing.employee_no.get(r.value.employee_no))
            ?? (r.value.email && existing.email.get(r.value.email)) ?? (r.value.phone && existing.phone.get(r.value.phone)) ?? null;
          values.push(batchId, r.rowNo, JSON.stringify(r.raw), JSON.stringify(r.value), r.status, JSON.stringify(r.issues), matchId);
          const b = j * 7;
          return `(app.current_tenant(), $${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7})`;
        });
        await tx.query(`INSERT INTO import_rows (tenant_id, batch_id, row_no, raw, value, status, issues, match_id) VALUES ${tuples.join(',')}`, values);
      }
      await this.imports.recount(tx, batchId);
      await tx.query("UPDATE import_batches SET status = 'ready', failure_reason = NULL WHERE id = $1", [batchId]);
    });
  }

  private async commit(ctx: { tenantId: string; userId: string }, batchId: string) {
    await this.db.withTenant(ctx, async (tx) => {
      const b = (await tx.query<{ match_key: 'employee_no' | 'email' | 'phone'; duplicate_mode: 'update' | 'skip' | 'create'; status: string }>(
        'SELECT match_key, duplicate_mode, status FROM import_batches WHERE id = $1 FOR UPDATE', [batchId])).rows[0];
      if (!b || b.status !== 'committing') return;
      const cipher = await this.keys.forTenant(tx, ctx.tenantId);
      const existing = await this.existingKeys(tx);
      const branches = new Map((await tx.query<{ code: string; id: string }>('SELECT code, id FROM branches WHERE code IS NOT NULL')).rows.map((r) => [r.code, r.id]));
      const positions = new Map((await tx.query<{ name_ar: string; name_en: string | null; id: string }>('SELECT name_ar, name_en, id FROM positions')).rows
        .flatMap((p) => [[p.name_ar, p.id], ...(p.name_en ? [[p.name_en, p.id]] : [])] as Array<[string, string]>));
      const rows = (await tx.query<{ row_no: number; value: Partial<EmployeeRow> }>(
        "SELECT row_no, value FROM import_rows WHERE batch_id = $1 AND status <> 'error' ORDER BY row_no", [batchId])).rows;

      let written = 0, rejected = 0;
      for (const { row_no, value: v } of rows) {
        const key = v[b.match_key];
        const matchId = key ? existing[b.match_key].get(key) : undefined;
        if (matchId && b.duplicate_mode === 'skip') continue;
        // 'create' never invents a new employee number: an existing number is reported back.
        if (b.duplicate_mode === 'create' && v.employee_no && existing.employee_no.has(v.employee_no)) {
          await rejectRow(tx, batchId, row_no, 'employee_no', 'already_exists',
            'الرقم الوظيفي موجود مسبقاً؛ اختر «تحديث» أو «تخطّي» أو غيّر الرقم', 'Employee number already exists; choose update or skip, or change the number');
          rejected++;
          continue;
        }
        // One savepoint per row: a row that clashes with data changed since validation is
        // reported in the preview instead of failing the whole batch.
        await tx.query('SAVEPOINT row_sp');
        try {
          await this.writeRow(tx, batchId, v, b.duplicate_mode === 'update' ? matchId : undefined, cipher, branches, positions);
          await tx.query('RELEASE SAVEPOINT row_sp');
          written++;
        } catch (e) {
          await tx.query('ROLLBACK TO SAVEPOINT row_sp');
          const err = e as { code?: string; constraint?: string };
          if (err.code !== '23505' && err.code !== '23503') throw e;
          const field = err.constraint?.includes('email') ? 'email' : err.constraint?.includes('phone') ? 'phone'
            : err.constraint?.includes('nid') ? 'national_id' : 'employee_no';
          await rejectRow(tx, batchId, row_no, field, 'conflict',
            'القيمة مستخدمة لموظف آخر', 'This value is already used by another employee');
          rejected++;
        }
      }
      await this.imports.recount(tx, batchId);
      await tx.query("UPDATE import_batches SET status = 'committed', committed_at = now() WHERE id = $1", [batchId]);
      await tx.query('SELECT app.audit_event($1, $2, $3, $4)', ['import.commit', 'import_batches', batchId, JSON.stringify({ written, rejected })]);
    });
  }

  private async writeRow(
    tx: Tx, batchId: string, v: Partial<EmployeeRow>, updateId: string | undefined,
    cipher: Awaited<ReturnType<KeyService['forTenant']>>, branches: Map<string, string>, positions: Map<string, string>,
  ) {
    const enc = [
      v.national_id ? cipher.encrypt('national_id', v.national_id) : null,
      v.national_id ? cipher.blindIndex('national_id', v.national_id) : null,
      v.iban ? cipher.encrypt('iban', v.iban) : null,
      v.salary != null ? cipher.encrypt('salary', String(v.salary)) : null,
    ];
    let id: string, action: 'created' | 'updated', before: unknown = null;
    if (updateId) {
      before = (await tx.query('SELECT to_jsonb(e) AS j FROM employees e WHERE id = $1', [updateId])).rows[0]!.j;
      await tx.query(
        `UPDATE employees SET full_name_ar = $2, full_name_en = coalesce($3, full_name_en), email = coalesce($4, email),
                phone = coalesce($5, phone), hire_date = coalesce($6, hire_date),
                national_id_enc = coalesce($7, national_id_enc), national_id_hash = coalesce($8, national_id_hash),
                iban_enc = coalesce($9, iban_enc), salary_enc = coalesce($10, salary_enc)
          WHERE id = $1`,
        [updateId, v.full_name_ar, v.full_name_en ?? null, v.email ?? null, v.phone ?? null, v.hire_date ?? null, ...enc]);
      id = updateId; action = 'updated';
    } else {
      id = (await tx.query<{ id: string }>(
        `INSERT INTO employees (tenant_id, employee_no, full_name_ar, full_name_en, email, phone, hire_date,
                                national_id_enc, national_id_hash, iban_enc, salary_enc)
         VALUES (app.current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [v.employee_no, v.full_name_ar, v.full_name_en ?? null, v.email ?? null, v.phone ?? null, v.hire_date ?? null, ...enc])).rows[0]!.id;
      action = 'created';
    }
    const branchId = v.branch_code ? branches.get(v.branch_code) : undefined;
    if (branchId) {
      await tx.query(
        `INSERT INTO employee_assignments (tenant_id, employee_id, branch_id, position_id, is_primary)
         VALUES (app.current_tenant(), $1, $2, $3, NOT EXISTS (SELECT 1 FROM employee_assignments WHERE employee_id = $1))
         ON CONFLICT (tenant_id, employee_id, branch_id, position_id) DO NOTHING`,
        [id, branchId, v.position ? positions.get(v.position) ?? null : null]);
    }
    // after_at is copied inside SQL: a round trip through a JS Date would cut microseconds,
    // making every row look "edited after the import" and blocking the 72-hour rollback.
    await tx.query(
      `INSERT INTO import_changes (tenant_id, batch_id, entity, entity_id, action, before, after_at)
       SELECT app.current_tenant(), $1, 'employees', e.id, $3, $4, e.updated_at FROM employees e WHERE e.id = $2`,
      [batchId, id, action, before ? JSON.stringify(before) : null]);
  }

  private async existingKeys(tx: Tx) {
    const all = (await tx.query<{ id: string; employee_no: string; email: string | null; phone: string | null }>(
      'SELECT id, employee_no, email, phone FROM employees')).rows;
    return {
      employee_no: new Map(all.map((e) => [e.employee_no, e.id])),
      email: new Map(all.filter((e) => e.email).map((e) => [e.email!, e.id])),
      phone: new Map(all.filter((e) => e.phone).map((e) => [e.phone!, e.id])),
    };
  }
}

function toRaw(cells: Cell[], mapping: Mapping): Partial<Record<EmployeeField, unknown>> {
  const raw: Partial<Record<EmployeeField, unknown>> = {};
  for (const [col, field] of Object.entries(mapping)) if (field) raw[field] = cells[Number(col)] ?? null;
  return raw;
}

async function rejectRow(tx: Tx, batchId: string, rowNo: number, field: EmployeeField, code: string, ar: string, en: string) {
  const issue: Issue = { field, severity: 'error', code, ar, en };
  await tx.query(
    "UPDATE import_rows SET status = 'error', issues = issues || $3::jsonb WHERE batch_id = $1 AND row_no = $2",
    [batchId, rowNo, JSON.stringify([issue])]);
}

function dupIssue(field: 'employee_no' | 'email' | 'phone', value: string, otherRows: number[]): Issue {
  return {
    field, severity: 'error', code: 'duplicate_in_file',
    ar: `القيمة «${value}» مكررة في الصفوف ${otherRows.join('، ')}`,
    en: `Value "${value}" is repeated in rows ${otherRows.join(', ')}`,
  };
}
