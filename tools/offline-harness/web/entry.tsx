// Browser entry: mounts the REAL pages from apps/web with the REAL Providers. Stands in for
// Next's router and root layout (server-side cookie reading → done here from document.cookie).
import { createRoot } from 'react-dom/client';
import { dir } from '@shiftly/i18n';
import { Providers } from '@web/src/lib/providers';
import AppLayout from '@web/app/(app)/layout';
import LoginPage from '@web/app/(auth)/login/page';
import EmployeesPage from '@web/app/(app)/employees/page';
import ImportPage from '@web/app/(app)/employees/import/page';
import CompaniesPage from '@web/app/(auth)/companies/page';
import MfaSetupPage from '@web/app/(auth)/mfa-setup/page';

const cookie = (k: string) => document.cookie.split('; ').find((c) => c.startsWith(k + '='))?.split('=')[1];
const locale = cookie('locale') === 'en' ? 'en' : 'ar';
const theme = cookie('theme') === 'dark' ? 'dark' : 'light';
document.documentElement.lang = locale;
document.documentElement.dir = dir(locale);
document.documentElement.classList.toggle('dark', theme === 'dark');

const path = location.pathname;
const page = path === '/login' ? <LoginPage /> : path === '/companies' ? <CompaniesPage /> : path === '/mfa-setup' ? <MfaSetupPage />
  : <AppLayout>{path === '/employees/import' ? <ImportPage /> : <EmployeesPage />}</AppLayout>;
createRoot(document.getElementById('root')!).render(<Providers initialLocale={locale} initialTheme={theme}>{page}</Providers>);
