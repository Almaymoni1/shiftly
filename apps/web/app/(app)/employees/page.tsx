'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { formatDate } from '@shiftly/i18n';
import { useApp } from '@/lib/providers';

// Virtualised list: only the ~20 visible rows are in the DOM, so 5,000 employees scroll at 60fps.
// Pages of 100 load as you scroll (keyset pagination on the API).
export default function EmployeesPage() {
  const { t, api, prefs } = useApp();
  const [q, setQ] = useState('');
  const query = useInfiniteQuery({
    queryKey: ['employees', q],
    queryFn: ({ pageParam }) => api.employees.list({ q: q || undefined, cursor: pageParam, limit: 100 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
  const parent = useRef<HTMLDivElement>(null);
  const v = useVirtualizer({ count: rows.length, getScrollElement: () => parent.current, estimateSize: () => 48, overscan: 10 });
  const items = v.getVirtualItems();
  const lastIndex = items.at(-1)?.index ?? -1;
  useEffect(() => {
    if (lastIndex >= rows.length - 20 && query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage();
  }, [lastIndex, rows.length, query]);

  async function exportExcel() {
    const blob = await api.employees.export({ q: q || undefined, lang: prefs.locale });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `employees-${new Date().toISOString().slice(0, 10)}.xlsx`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  return (
    <section className="flex h-full flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold">{t('nav.employees')}</h1>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('employees.search')} aria-label={t('employees.search')}
               className="ms-auto w-72 rounded-md border border-border bg-surface p-2 text-sm" />
        <button onClick={exportExcel} className="rounded-md border border-border px-3 py-2 text-sm">{t('employees.export')}</button>
      </div>
      {query.isError ? (
        <div role="alert" className="flex items-center gap-3 rounded-lg bg-danger/10 p-4 text-danger">
          <span>{t('common.networkError')}</span>
          <button onClick={() => query.refetch()} className="ms-auto underline">{t('common.retry')}</button>
        </div>
      ) : query.isLoading ? <p>{t('common.loading')}</p> : rows.length === 0 ? <p className="text-muted">{t('employees.empty')}</p> : (
        <div ref={parent} className="h-[70vh] overflow-auto rounded-lg border border-border bg-surface" role="table" aria-rowcount={rows.length}>
          <div style={{ height: v.getTotalSize(), position: 'relative' }}>
            {items.map((it) => {
              const e = rows[it.index]!;
              return (
                <div key={String(e.id)} role="row" className="absolute inset-x-0 grid grid-cols-[8rem_1fr_10rem_9rem] items-center gap-3 border-b border-border px-4 text-sm"
                     style={{ height: it.size, transform: `translateY(${it.start}px)` }}>
                  <span role="cell" className="ltr-value text-muted">{String(e.employee_no)}</span>
                  <span role="cell" className="font-medium">{String(prefs.locale === 'en' && e.full_name_en ? e.full_name_en : e.full_name_ar)}</span>
                  <span role="cell" className="ltr-value">{String(e.phone ?? '')}</span>
                  <span role="cell" className="text-muted">{e.hire_date ? formatDate(prefs, String(e.hire_date).slice(0, 10)) : ''}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
