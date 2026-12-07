import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { I18nManager } from 'react-native';
import { getLocales } from 'expo-localization';
import { router } from 'expo-router';
import { t as translate, type Locale, type MessageKey, type Prefs } from '@shiftly/i18n';
import { createApi } from './session';

const Ctx = createContext<{ prefs: Prefs; setLocale(l: Locale): void; t(k: MessageKey, v?: Record<string, string | number>): string; api: ReturnType<typeof createApi> } | null>(null);
export const useApp = () => { const c = useContext(Ctx); if (!c) throw new Error('AppProvider missing'); return c; };

export function AppProvider({ children }: { children: ReactNode }) {
  const device = getLocales()[0]?.languageCode === 'en' ? 'en' : 'ar';
  const [prefs, setPrefs] = useState<Prefs>({ locale: device, calendar: 'gregory', numerals: 'latn' });
  // React Native flips layouts natively when RTL is on — the UI is mirrored by the platform,
  // not by hand. Changing direction needs an app restart on RN, which we trigger with expo-updates.
  I18nManager.allowRTL(true);
  if (I18nManager.isRTL !== (prefs.locale === 'ar')) I18nManager.forceRTL(prefs.locale === 'ar');
  const api = useMemo(() => createApi(() => prefs.locale, () => router.replace('/login')), [prefs.locale]);
  const value = {
    prefs, api,
    setLocale: async (l: Locale) => {
      setPrefs((p) => ({ ...p, locale: l }));
      I18nManager.forceRTL(l === 'ar');
      const Updates = await import('expo-updates');
      await Updates.reloadAsync();
    },
    t: (k: MessageKey, v?: Record<string, string | number>) => translate(prefs, k, v),
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
