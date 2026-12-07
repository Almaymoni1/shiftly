'use client';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useApp } from '@/lib/providers';

// For people who work for more than one company: pick which one to open.
export default function CompaniesPage() {
  const { t, api } = useApp();
  const router = useRouter();
  const [list, setList] = useState<Array<{ tenant_id: string; tenant_name: string; role_key: string }> | null>(null);
  useEffect(() => { api.companies.mine().then(setList, () => setList([])); }, [api]);
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 p-6">
      <h1 className="text-xl font-semibold">{t('companies.choose')}</h1>
      {list === null ? <p>{t('common.loading')}</p> : list.length === 0 ? <p className="text-muted">{t('companies.none')}</p> : (
        <ul className="flex flex-col gap-2">
          {list.map((c) => (
            <li key={c.tenant_id}>
              <button className="w-full rounded-lg border border-border bg-surface p-4 text-start hover:border-primary"
                      onClick={async () => { await api.auth.switchTenant(c.tenant_id); router.replace('/employees'); }}>
                <span className="block font-medium">{c.tenant_name}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
