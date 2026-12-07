'use client';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { useApp } from '@/lib/providers';

export default function AppLayout({ children }: { children: ReactNode }) {
  const { t, prefs, setLocale, toggleTheme, api } = useApp();
  const path = usePathname();
  const nav = [
    { href: '/employees', label: t('nav.employees') },
    { href: '/employees/import', label: t('nav.import') },
  ];
  return (
    <div className="flex min-h-screen">
      <aside className="w-56 shrink-0 border-e border-border bg-surface p-4">
        <p className="mb-6 text-lg font-semibold">{t('app.name')}</p>
        <nav className="flex flex-col gap-1">
          {nav.map((n) => (
            <Link key={n.href} href={n.href} aria-current={path === n.href ? 'page' : undefined}
                  className={`rounded-md px-3 py-2 text-sm ${path === n.href ? 'bg-primary/10 font-medium text-primary' : 'hover:bg-bg'}`}>{n.label}</Link>
          ))}
        </nav>
      </aside>
      <div className="flex flex-1 flex-col">
        <header className="flex items-center justify-end gap-3 border-b border-border bg-surface px-6 py-3 text-sm">
          <button onClick={() => setLocale(prefs.locale === 'ar' ? 'en' : 'ar')} className="underline">{t('lang.switch')}</button>
          <button onClick={toggleTheme} aria-label={t('theme.toggle')} className="rounded-md border border-border p-1.5">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" /></svg>
          </button>
          <button onClick={async () => { await api.auth.logout(); window.location.href = '/login'; }}>{t('auth.logout')}</button>
        </header>
        <main className="flex-1 p-6">{children}</main>
      </div>
    </div>
  );
}
