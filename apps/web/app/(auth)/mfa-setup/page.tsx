'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useApp } from '@/lib/providers';

// Shown when the API answers mfa_required: managers must enrol an authenticator before
// they can open company data. Enrolment upgrades the current session (no new sign-in).
export default function MfaSetupPage() {
  const { t, api } = useApp();
  const router = useRouter();
  const [setup, setSetup] = useState<{ otpauthUri: string; secret: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;   // once per page, even under React's double-invoked effects
    started.current = true;
    api.auth.setupTotp().then(setSetup, () => router.replace('/login'));
  }, [api, router]);

  async function confirm(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    try {
      const r = await api.auth.confirmTotp(String(new FormData(e.currentTarget).get('code')));
      router.replace((r as { tenantId?: string | null }).tenantId ? '/employees' : '/companies');
    } catch { setError(t('mfa.invalid')); }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 p-6">
      <h1 className="text-xl font-semibold">{t('mfa.setupTitle')}</h1>
      <p className="text-muted">{t('mfa.setupWhy')}</p>
      {setup && (
        <form onSubmit={confirm} className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-6">
          <p>{t('mfa.step1')}</p>
          <code className="ltr-value select-all rounded-md bg-bg p-3 text-center font-mono text-lg tracking-wider" aria-label="secret">
            {setup.secret.match(/.{1,4}/g)!.join(' ')}
          </code>
          <a href={setup.otpauthUri} className="text-center text-sm text-primary underline">{t('mfa.openApp')}</a>
          <label className="flex flex-col gap-1">{t('mfa.step2')}
            <input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required
                   className="ltr-value rounded-md border border-border bg-bg p-2 text-center text-xl tracking-widest" />
          </label>
          {error && <p role="alert" className="text-sm text-danger">{error}</p>}
          <button className="rounded-md bg-primary p-2 font-medium text-white">{t('mfa.confirm')}</button>
        </form>
      )}
    </main>
  );
}
