'use client';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatDate, type MessageKey } from '@shiftly/i18n';
import { TEMPLATE_COLUMNS, type Issue } from '@shiftly/shared';
import { useApp } from '@/lib/providers';

type Row = { row_no: number; raw: Record<string, unknown>; value: Record<string, unknown>; status: 'ok' | 'warning' | 'error'; issues: Issue[] };
const STATUS_STYLE = { ok: 'bg-ok/10 text-ok', warning: 'bg-warn/10 text-warn', error: 'bg-danger/10 text-danger' } as const;
const FIELDS = ['employee_no', 'full_name_ar', 'phone', 'email', 'branch_code', 'hire_date'] as const;
const LABEL = Object.fromEntries(TEMPLATE_COLUMNS.map((c) => [c.field, c]));

function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

// Upload → automatic checks → colour-coded preview with inline fixes → choose duplicate handling
// → save → (72 h) undo. Every check here is the same function the server runs.
export default function ImportPage() {
  const { t, api, prefs } = useApp();
  const qc = useQueryClient();
  const [batchId, setBatchId] = useState<string | null>(null);
  const [filter, setFilter] = useState<'error' | 'warning' | 'ok' | undefined>();
  const [matchKey, setMatchKey] = useState('employee_no');
  const [duplicateMode, setDuplicateMode] = useState('update');
  const [error, setError] = useState<string | null>(null);

  const batch = useQuery({
    queryKey: ['import', batchId, filter],
    enabled: !!batchId,
    queryFn: () => api.imports.get(batchId!, { status: filter, limit: 200 }),
    refetchInterval: (q) => (['validating', 'committing'].includes(String(q.state.data?.batch.status)) ? 1500 : false),
  });
  const b = batch.data?.batch as Record<string, string | number | null> | undefined;
  const rows = (batch.data?.rows ?? []) as Row[];

  async function onFile(file: File) {
    setError(null);
    try { setBatchId((await api.imports.upload(file, file.name)).id); }
    catch (e) { setError((e as { body?: { message?: { ar: string; en: string } } }).body?.message?.[prefs.locale] ?? String(e)); }
  }

  async function editCell(row: number, field: string, value: string) {
    await api.imports.editRow(batchId!, row, { [field]: value });
    await qc.invalidateQueries({ queryKey: ['import', batchId] });
  }

  return (
    <section className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold">{t('nav.import')}</h1>
        <button className="ms-auto rounded-md border border-border px-3 py-2 text-sm"
                onClick={async () => download(await api.imports.template(prefs.locale), `employees-template-${prefs.locale}.xlsx`)}>{t('import.download')}</button>
      </div>

      {!batchId && (
        <label className="flex cursor-pointer flex-col items-center gap-2 rounded-lg border-2 border-dashed border-border bg-surface p-10 text-center">
          <span className="font-medium">{t('import.upload')}</span>
          <span className="text-sm text-muted">.xlsx · .xls · .csv — 20 MB / 50,000</span>
          <input type="file" accept=".xlsx,.xls,.csv" className="sr-only" onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])} />
        </label>
      )}
      {error && <p role="alert" className="rounded-md bg-danger/10 p-3 text-danger">{error}</p>}

      {b && b.status === 'validating' && <p aria-live="polite">{t('import.validating')}</p>}
      {b && b.status === 'failed' && (
        <div role="alert" className="flex items-center gap-3 rounded-lg bg-danger/10 p-4 text-danger">
          <span>{t(`import.failed.${String(b.failure_reason ?? 'internal_error')}` as MessageKey)}</span>
          <button className="ms-auto underline" onClick={() => setBatchId(null)}>{t('import.upload')}</button>
        </div>
      )}

      {b && b.status !== 'validating' && b.status !== 'failed' && (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm" role="tablist">
            <span className="me-2">{t('import.summary', { ok: Number(b.ok_count), warning: Number(b.warning_count), error: Number(b.error_count) })}</span>
            {([undefined, 'error', 'warning', 'ok'] as const).map((s) => (
              <button key={s ?? 'all'} role="tab" aria-selected={filter === s} onClick={() => setFilter(s)}
                      className={`rounded-full border border-border px-3 py-1 ${filter === s ? 'bg-primary text-white' : ''}`}>
                {s ? t(`import.${s}`) : t('import.all')}
              </button>
            ))}
            {Number(b.error_count) > 0 && (
              <button className="ms-auto underline" onClick={async () => download(await api.imports.errors(batchId!, prefs.locale), 'rejected-rows.xlsx')}>{t('import.errorsFile')}</button>
            )}
          </div>

          <div className="max-h-[55vh] overflow-auto rounded-lg border border-border bg-surface">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-surface">
                <tr className="border-b border-border text-start">
                  <th className="p-2 text-start">#</th>
                  {FIELDS.map((f) => <th key={f} className="p-2 text-start">{LABEL[f] ? LABEL[f][prefs.locale] : f}</th>)}
                  <th className="p-2 text-start" />
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.row_no} className={`border-b border-border ${STATUS_STYLE[r.status]}`}>
                    <td className="p-2">{r.row_no}</td>
                    {FIELDS.map((f) => {
                      const issue = r.issues.find((i) => i.field === f);
                      return (
                        <td key={f} className="p-1">
                          <input dir="auto" aria-label={`${LABEL[f]?.[prefs.locale] ?? f} — ${r.row_no}`} defaultValue={String(r.raw[f] ?? '')} aria-invalid={issue?.severity === 'error'}
                                 title={issue ? issue[prefs.locale] : undefined}
                                 onBlur={(e) => e.target.value !== String(r.raw[f] ?? '') && b.status === 'ready' && editCell(r.row_no, f, e.target.value)}
                                 className={`w-full rounded border bg-transparent p-1 ${issue?.severity === 'error' ? 'border-danger' : issue ? 'border-warn' : 'border-transparent'}`} />
                        </td>
                      );
                    })}
                    <td className="p-2 text-xs">{r.issues.map((i) => i[prefs.locale]).join(' • ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {b.status === 'ready' && (
            <div className="flex flex-wrap items-end gap-4 rounded-lg border border-border bg-surface p-4 text-sm">
              <label className="flex flex-col gap-1">{t('import.matchBy')}
                <select value={matchKey} onChange={(e) => setMatchKey(e.target.value)} className="rounded border border-border bg-bg p-2">
                  <option value="employee_no">employee_no</option><option value="email">email</option><option value="phone">phone</option>
                </select>
              </label>
              <label className="flex flex-col gap-1">{t('import.duplicates')}
                <select value={duplicateMode} onChange={(e) => setDuplicateMode(e.target.value)} className="rounded border border-border bg-bg p-2">
                  <option value="update">{t('import.dup.update')}</option>
                  <option value="skip">{t('import.dup.skip')}</option>
                  <option value="create">{t('import.dup.create')}</option>
                </select>
              </label>
              <button className="ms-auto rounded-md bg-primary px-4 py-2 font-medium text-white"
                      onClick={async () => { setError(null); try { await api.imports.commit(batchId!, { matchKey, duplicateMode }); } catch (e) { setError((e as { body?: { message?: { ar: string; en: string } } }).body?.message?.[prefs.locale] ?? t('common.networkError')); } await batch.refetch(); }}>
                {t('import.commit', { count: Number(b.ok_count) + Number(b.warning_count) })}
              </button>
            </div>
          )}

          {b.status === 'committed' && b.rollback_until && (
            <div className="flex items-center gap-4 rounded-lg bg-ok/10 p-4 text-sm">
              <span>{t('import.rollbackUntil', { date: formatDate(prefs, String(b.rollback_until)) })}</span>
              <button className="ms-auto underline" onClick={async () => { await api.imports.rollback(batchId!); await batch.refetch(); }}>{t('import.rollback')}</button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
