'use client';
import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { ApiError } from '@shiftly/api-client';
import { useApp } from '@/lib/providers';

export default function LoginPage() {
  const { t, api, prefs, setLocale } = useApp();
  const router = useRouter();
  const [ticket, setTicket] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function afterSignIn(tenantId: string | null | undefined) {
    router.replace(tenantId ? '/employees' : '/companies');
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true); setError(null);
    try {
      if (ticket) {
        const r = await api.auth.verifyMfa(ticket, String(f.get('code')));
        return afterSignIn(r.tenantId);
      }
      const r = await api.auth.login(String(f.get('login')), String(f.get('password')));
      if (r.mfaRequired && r.ticket) return setTicket(r.ticket);
      return afterSignIn(r.tenantId);
    } catch (err) {
      setError(!(err instanceof ApiError) ? t('common.networkError') : err.code === 'locked' ? t('auth.locked') : t('auth.invalid'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center gap-6 p-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">{t('app.name')}</h1>
        <button type="button" className="text-sm text-primary underline" onClick={() => setLocale(prefs.locale === 'ar' ? 'en' : 'ar')}>{t('lang.switch')}</button>
      </div>
      <form onSubmit={onSubmit} className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-6" noValidate>
        <h2 className="text-lg font-medium">{ticket ? t('auth.mfaTitle') : t('auth.login')}</h2>
        {ticket ? (
          <label className="flex flex-col gap-1 text-sm">
            {t('auth.mfaHint')}
            <input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required autoFocus
                   className="ltr-value rounded-md border border-border bg-bg p-2 text-center text-xl tracking-widest" />
          </label>
        ) : (
          <>
            <label className="flex flex-col gap-1 text-sm">{t('auth.loginField')}
              <input name="login" autoComplete="username" required className="ltr-value rounded-md border border-border bg-bg p-2" />
            </label>
            <label className="flex flex-col gap-1 text-sm">{t('auth.password')}
              <input name="password" type="password" autoComplete="current-password" required className="rounded-md border border-border bg-bg p-2" />
            </label>
          </>
        )}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <button disabled={busy} className="rounded-md bg-primary p-2 font-medium text-white disabled:opacity-60">
          {busy ? t('common.loading') : t('auth.login')}
        </button>
      </form>
    </main>
  );
}
