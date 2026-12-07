import type { ReactNode } from 'react';
import { IBM_Plex_Sans_Arabic } from 'next/font/google';
import { cookies } from 'next/headers';
import { dir, type Locale } from '@shiftly/i18n';
import { Providers } from '@/lib/providers';
import './globals.css';

const plex = IBM_Plex_Sans_Arabic({ subsets: ['arabic', 'latin'], weight: ['400', '500', '600', '700'], variable: '--font-sans', display: 'swap' });

export const metadata = { title: 'Shiftly' };

// The language and theme are read on the server, so the first paint is already RTL and in the
// right theme (no flash, no reload). Switching language later updates dir/lang in place.
export default async function RootLayout({ children }: { children: ReactNode }) {
  const c = await cookies();
  const locale = (c.get('locale')?.value === 'en' ? 'en' : 'ar') as Locale;
  const theme = c.get('theme')?.value === 'dark' ? 'dark' : '';
  return (
    <html lang={locale} dir={dir(locale)} className={`${plex.variable} ${theme}`}>
      <body className="min-h-screen font-sans antialiased">
        <Providers initialLocale={locale} initialTheme={theme ? 'dark' : 'light'}>{children}</Providers>
      </body>
    </html>
  );
}
