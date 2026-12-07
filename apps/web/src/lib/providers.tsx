'use client';
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiClient, type TokenStore } from '@shiftly/api-client';
import { dir, t as translate, type Calendar, type Locale, type MessageKey, type Numerals, type Prefs } from '@shiftly/i18n';

// Web token storage: access token in memory only (not localStorage, so an XSS can't lift a
// long-lived credential); the refresh token is an HttpOnly cookie set by the API.
let accessToken: string | null = null;
const webTokens: TokenStore = {
  getAccess: () => accessToken, setAccess: (v) => { accessToken = v; },
  getRefresh: () => null, setRefresh: () => undefined,
};

interface AppCtx {
  prefs: Prefs;
  setLocale(l: Locale): void;
  setCalendar(c: Calendar): void;
  setNumerals(n: Numerals): void;
  theme: 'light' | 'dark';
  toggleTheme(): void;
  t(key: MessageKey, vars?: Record<string, string | number>): string;
  api: ApiClient;
}
const Ctx = createContext<AppCtx | null>(null);
export const useApp = () => { const c = useContext(Ctx); if (!c) throw new Error('Providers missing'); return c; };

export function Providers({ children, initialLocale, initialTheme }: { children: ReactNode; initialLocale: Locale; initialTheme: 'light' | 'dark' }) {
  const [prefs, setPrefs] = useState<Prefs>({ locale: initialLocale, calendar: 'gregory', numerals: 'latn' });
  const [theme, setTheme] = useState(initialTheme);
  const [qc] = useState(() => new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: 1 } } }));
  const api = useMemo(() => new ApiClient({
    baseUrl: process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000',
    tokens: webTokens, client: 'web', locale: () => prefs.locale,
    onSignedOut: () => { window.location.href = '/login'; },
    onActionRequired: (code) => {
      const target = code === 'mfa_required' ? '/mfa-setup' : '/companies';
      if (window.location.pathname !== target) window.location.href = target;
    },
  }), [prefs.locale]);

  const value: AppCtx = {
    prefs, theme, api,
    setLocale: (l) => {
      document.cookie = `locale=${l}; path=/; max-age=31536000; samesite=lax`;
      document.documentElement.lang = l;
      document.documentElement.dir = dir(l);      // switch without reloading
      setPrefs((p) => ({ ...p, locale: l }));
    },
    setCalendar: (calendar) => setPrefs((p) => ({ ...p, calendar })),
    setNumerals: (numerals) => setPrefs((p) => ({ ...p, numerals })),
    toggleTheme: () => setTheme((th) => {
      const next = th === 'dark' ? 'light' : 'dark';
      document.documentElement.classList.toggle('dark', next === 'dark');
      document.cookie = `theme=${next}; path=/; max-age=31536000; samesite=lax`;
      return next;
    }),
    t: (key, vars) => translate(prefs, key, vars),
  };
  return <QueryClientProvider client={qc}><Ctx.Provider value={value}>{children}</Ctx.Provider></QueryClientProvider>;
}
