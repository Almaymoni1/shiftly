import { Injectable, Logger, NotFoundException, ConflictException, ForbiddenException } from '@nestjs/common';
import {
  can, hasPermission, mask, scopeFilter, normalizeDigits, type Permission, type ScopeFilter, type Subject,
} from '@shiftly/shared';
import { DbService, type Tx } from '../db/db.service.ts';
import { KeyService } from '../security/key.service.ts';
import type { TenantCipher } from '../security/field-crypto.ts';

export interface EmployeeInput {
  employeeNo: string;
  fullNameAr: string;
  fullNameEn?: string | null | undefined;
  email?: string | null | undefined;
  phone?: string | null | undefined;
  hireDate?: string | null | undefined;
  departmentId?: string | null | undefined;
  managerId?: string | null | undefined;
  nationalId?: string | null | undefined;
  iban?: string | null | undefined;
  salary?: number | null | undefined;
  ramadanReducedHours?: boolean | undefined;
  assignments?: Array<{ branchId: string; positionId?: string | null | undefined; isPrimary?: boolean | undefined }> | undefined;
}

export interface ListQuery { q?: string | undefined; branchId?: string | undefined; status?: string | undefined; cursor?: string | undefined; limit: number }

/** Turns a ScopeFilter into SQL, so lists and exports never include rows can() would refuse. */
export function scopeWhere(f: ScopeFilter, params: unknown[]): string {
  const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
  switch (f.kind) {
    case 'all': return 'TRUE';
    case 'none': return 'FALSE';
    case 'self': return f.employeeId ? `e.id = ${p(f.employeeId)}` : 'FALSE';
    case 'branches':
      return `(EXISTS (SELECT 1 FROM employee_assignments a WHERE a.employee_id = e.id AND a.branch_id = ANY(${p(f.branchIds)}::uuid[]))`
        + (f.orEmployeeId ? ` OR e.id = ${p(f.orEmployeeId)})` : ')');
    case 'departments':
      return `(e.department_id = ANY(${p(f.departmentIds)}::uuid[])` + (f.orEmployeeId ? ` OR e.id = ${p(f.orEmployeeId)})` : ')');
  }
}

const BASE_COLS = `e.id, e.employee_no, e.full_name_ar, e.full_name_en, e.email, e.phone, e.department_id, e.manager_id,
  e.hire_date, e.status, e.ramadan_reduced_hours, e.membership_id, e.created_at, e.updated_at,
  e.national_id_enc, e.iban_enc, e.salary_enc,
  coalesce((SELECT json_agg(json_build_object('branchId', a.branch_id, 'positionId', a.position_id, 'isPrimary', a.is_primary))
            FROM employee_assignments a WHERE a.employee_id = e.id), '[]') AS assignments`;

@Injectable()
export class EmployeesService {
  private readonly log = new Logger('employees');
  constructor(private readonly db: DbService, private readonly keys: KeyService) {}

  private ctx(s: Subject, extra: { ip?: string; requestId?: string } = {}) {
    return { tenantId: s.tenantId, userId: s.userId, ...extra };
  }

  /** Sensitive fields: decrypted for holders of employee.sensitive.read, masked otherwise. */
  present(row: Record<string, unknown>, s: Subject, cipher: TenantCipher | null) {
    const { national_id_enc, iban_enc, salary_enc, ...rest } = row as Record<string, Buffer | null | unknown>;
    const full = cipher && hasPermission(s, 'employee.sensitive.read');
    const dec = (field: 'national_id' | 'iban' | 'salary', v: unknown) => {
      if (!(v instanceof Buffer) || !cipher) return null;
      let plain: string;
      try {
        plain = cipher.decrypt(field, v);
      } catch {
        // One damaged value must not take down the whole list; it shows as empty and is logged.
        this.log.error(`employee ${String(rest.id)}: ${field} could not be decrypted`);
        return null;
      }
      if (full) return field === 'salary' ? Number(plain) : plain;
      return field === 'salary' ? null : mask(plain);
    };
    return { ...rest, national_id: dec('national_id', national_id_enc), iban: dec('iban', iban_enc), salary: dec('salary', salary_enc) };
  }

  async list(s: Subject, q: ListQuery, permission: Permission = 'employee.read') {
    return this.db.withTenant(this.ctx(s), async (tx) => {
      const params: unknown[] = [];
      const where = [scopeWhere(scopeFilter(s, permission), params)];
      if (q.q) {
        params.push(`%${normalizeDigits(q.q).replace(/[%_\\]/g, '\\$&')}%`);
        const i = params.length;
        // Phones are stored as +9665…; people type 05…, 5…, 9665… or part of it. Match on the digits
        // after the country code / trunk zero, so every form finds the same employee.
        const digits = normalizeDigits(q.q).replace(/[\s\-()+]/g, '');
        let phoneCond = '';
        if (/^\d{4,15}$/.test(digits)) {
          params.push(`%${digits.replace(/^(00966|966|0)/, '')}%`);
          phoneCond = ` OR e.phone LIKE $${params.length}`;
        }
        where.push(`(e.full_name_ar ILIKE $${i} OR e.full_name_en ILIKE $${i} OR e.employee_no ILIKE $${i} OR e.phone ILIKE $${i} OR e.email::text ILIKE $${i}${phoneCond})`);
      }
      if (q.branchId) { params.push(q.branchId); where.push(`EXISTS (SELECT 1 FROM employee_assignments a WHERE a.employee_id = e.id AND a.branch_id = $${params.length})`); }
      if (q.status) { params.push(q.status); where.push(`e.status = $${params.length}`); }
      // Keyset pagination on employee_no (unique per company): stable, meaningful order, fast at any depth.
      if (q.cursor) { params.push(q.cursor); where.push(`e.employee_no > $${params.length}`); }
      params.push(q.limit + 1);
      const rows = (await tx.query(`SELECT ${BASE_COLS} FROM employees e WHERE ${where.join(' AND ')} ORDER BY e.employee_no LIMIT $${params.length}`, params)).rows;
      const cipher = await this.keys.forTenant(tx, s.tenantId);
      const page = rows.slice(0, q.limit);
      return {
        items: page.map((r) => this.present(r, s, cipher)),
        nextCursor: rows.length > q.limit ? (page.at(-1)!.employee_no as string) : null,
      };
    });
  }

  async get(s: Subject, id: string) {
    return this.db.withTenant(this.ctx(s), async (tx) => {
      const row = await this.loadVisible(tx, s, id, 'employee.read');
      return this.present(row, s, await this.keys.forTenant(tx, s.tenantId));
    });
  }

  async create(s: Subject, input: EmployeeInput, meta: { ip?: string; requestId?: string }) {
    this.assertSensitiveWrite(s, input);
    if (s.scope === 'branch' && !s.permissions.includes('*') && !(input.assignments ?? []).length) {
      throw new ForbiddenException({ code: 'branch_out_of_scope' });   // a branch manager's new hire must be in their branch
    }
    this.assertScopeOfChange(s, input);
    return this.db.withTenant(this.ctx(s, meta), async (tx) => {
      const cipher = await this.keys.forTenant(tx, s.tenantId);
      try {
        const id = (await tx.query<{ id: string }>(
          `INSERT INTO employees (tenant_id, employee_no, full_name_ar, full_name_en, email, phone, hire_date, department_id, manager_id,
                                  national_id_enc, national_id_hash, iban_enc, salary_enc, ramadan_reduced_hours)
           VALUES (app.current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, coalesce($13, false)) RETURNING id`,
          [input.employeeNo, input.fullNameAr, input.fullNameEn ?? null, input.email ?? null, input.phone ?? null, input.hireDate ?? null,
           input.departmentId ?? null, input.managerId ?? null, ...this.sensitive(cipher, input), input.ramadanReducedHours ?? null])).rows[0]!.id;
        await this.replaceAssignments(tx, id, input.assignments ?? []);
        return this.present((await tx.query(`SELECT ${BASE_COLS} FROM employees e WHERE e.id = $1`, [id])).rows[0], s, cipher);
      } catch (e) { throw this.mapUniqueError(e); }
    });
  }

  async update(s: Subject, id: string, input: Partial<EmployeeInput>, meta: { ip?: string; requestId?: string }) {
    this.assertSensitiveWrite(s, input);
    this.assertScopeOfChange(s, input);
    return this.db.withTenant(this.ctx(s, meta), async (tx) => {
      await this.loadVisible(tx, s, id, 'employee.write');
      if (input.managerId) await this.assertNoManagerCycle(tx, id, input.managerId);
      const cipher = await this.keys.forTenant(tx, s.tenantId);
      const [nidEnc, nidHash, ibanEnc, salaryEnc] = this.sensitive(cipher, input);
      try {
        await tx.query(
          `UPDATE employees SET
             employee_no = coalesce($2, employee_no), full_name_ar = coalesce($3, full_name_ar),
             full_name_en = CASE WHEN $4::boolean THEN $5 ELSE full_name_en END,
             email = CASE WHEN $6::boolean THEN $7 ELSE email END, phone = CASE WHEN $8::boolean THEN $9 ELSE phone END,
             hire_date = coalesce($10, hire_date), department_id = coalesce($11, department_id), manager_id = coalesce($12, manager_id),
             national_id_enc = CASE WHEN $13::boolean THEN $14 ELSE national_id_enc END,
             national_id_hash = CASE WHEN $13::boolean THEN $15 ELSE national_id_hash END,
             iban_enc = CASE WHEN $16::boolean THEN $17 ELSE iban_enc END,
             salary_enc = CASE WHEN $18::boolean THEN $19 ELSE salary_enc END,
             ramadan_reduced_hours = coalesce($20, ramadan_reduced_hours)
           WHERE id = $1`,
          [id, input.employeeNo ?? null, input.fullNameAr ?? null,
           'fullNameEn' in input, input.fullNameEn ?? null, 'email' in input, input.email ?? null, 'phone' in input, input.phone ?? null,
           input.hireDate ?? null, input.departmentId ?? null, input.managerId ?? null,
           'nationalId' in input, nidEnc, nidHash, 'iban' in input, ibanEnc, 'salary' in input, salaryEnc,
           input.ramadanReducedHours ?? null]);
      } catch (e) { throw this.mapUniqueError(e); }
      if (input.assignments) await this.replaceAssignments(tx, id, input.assignments);
      return this.present((await tx.query(`SELECT ${BASE_COLS} FROM employees e WHERE e.id = $1`, [id])).rows[0], s, cipher);
    });
  }

  /** End of service: kept for history, payroll and the legal retention period. */
  async terminate(s: Subject, id: string, meta: { ip?: string; requestId?: string }) {
    await this.db.withTenant(this.ctx(s, meta), async (tx) => {
      await this.loadVisible(tx, s, id, 'employee.write');
      await tx.query("UPDATE employees SET status = 'terminated' WHERE id = $1", [id]);
      // Access ends with employment: the guard reads membership status on every request.
      await tx.query("UPDATE memberships SET status = 'disabled' WHERE id = (SELECT membership_id FROM employees WHERE id = $1)", [id]);
    });
  }

  // ---------------------------------------------------------------------------

  private async loadVisible(tx: Tx, s: Subject, id: string, p: Permission) {
    const row = (await tx.query(`SELECT ${BASE_COLS} FROM employees e WHERE e.id = $1`, [id])).rows[0];
    if (!row) throw new NotFoundException();
    const branchIds = (row.assignments as Array<{ branchId: string }>).map((a) => a.branchId);
    // 404, not 403: don't confirm that a record exists outside the caller's scope.
    if (!can(s, p, { tenantId: s.tenantId, branchIds, departmentId: row.department_id, employeeId: row.id })) throw new NotFoundException();
    return row;
  }

  /** Walks up from the proposed manager; meeting the employee means the change would create a loop. */
  private async assertNoManagerCycle(tx: Tx, employeeId: string, managerId: string) {
    if (employeeId === managerId) throw new ConflictException({ code: 'manager_cycle' });
    const loop = await tx.query(
      `WITH RECURSIVE up(id, depth) AS (
         SELECT manager_id, 1 FROM employees WHERE id = $1
         UNION ALL
         SELECT e.manager_id, up.depth + 1 FROM employees e JOIN up ON e.id = up.id WHERE up.depth < 100
       ) SELECT 1 FROM up WHERE id = $2 LIMIT 1`, [managerId, employeeId]);
    if (loop.rowCount) throw new ConflictException({ code: 'manager_cycle' });
  }

  /** Scoped managers may only place people in their own branches / departments. */
  private assertScopeOfChange(s: Subject, input: Partial<EmployeeInput>) {
    if (s.permissions.includes('*') || s.scope === 'tenant') return;
    if (input.assignments && s.scope === 'branch' && !input.assignments.every((a) => s.branchIds.includes(a.branchId))) {
      throw new ForbiddenException({ code: 'branch_out_of_scope' });
    }
    if (input.assignments && s.scope !== 'branch') throw new ForbiddenException({ code: 'branch_out_of_scope' });
    if (input.departmentId && s.scope === 'department' && !s.departmentIds.includes(input.departmentId)) {
      throw new ForbiddenException({ code: 'department_out_of_scope' });
    }
  }

  private assertSensitiveWrite(s: Subject, input: Partial<EmployeeInput>) {
    if ((input.nationalId !== undefined || input.iban !== undefined || input.salary !== undefined) && !hasPermission(s, 'employee.sensitive.write')) {
      throw new ForbiddenException({ code: 'sensitive_write_forbidden' });
    }
  }

  private sensitive(c: TenantCipher, i: Partial<EmployeeInput>): [Buffer | null, Buffer | null, Buffer | null, Buffer | null] {
    return [
      i.nationalId ? c.encrypt('national_id', i.nationalId) : null,
      i.nationalId ? c.blindIndex('national_id', i.nationalId) : null,
      i.iban ? c.encrypt('iban', i.iban) : null,
      i.salary != null ? c.encrypt('salary', String(i.salary)) : null,
    ];
  }

  private async replaceAssignments(tx: Tx, employeeId: string, list: NonNullable<EmployeeInput['assignments']>) {
    await tx.query('DELETE FROM employee_assignments WHERE employee_id = $1', [employeeId]);
    for (const a of list) {
      await tx.query(
        `INSERT INTO employee_assignments (tenant_id, employee_id, branch_id, position_id, is_primary)
         VALUES (app.current_tenant(), $1, $2, $3, $4)`, [employeeId, a.branchId, a.positionId ?? null, a.isPrimary ?? false]);
    }
  }

  private mapUniqueError(e: unknown) {
    const err = e as { code?: string; constraint?: string };
    if (err.code === '23505') {
      const field = err.constraint?.includes('email') ? 'email' : err.constraint?.includes('phone') ? 'phone'
        : err.constraint?.includes('nid') ? 'national_id' : 'employee_no';
      return new ConflictException({ code: 'duplicate', field });
    }
    if (err.code === '23503') return new NotFoundException({ code: 'reference_not_found' });   // e.g. a branch of another company
    return e;
  }
}
