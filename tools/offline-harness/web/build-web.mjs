import { build } from '/opt/npm-tools/node_modules/esbuild/lib/main.js';
const H = '/home/claude/harness/web', N = '/opt/npm-tools/node_modules';
await build({
  entryPoints: [`${H}/entry.tsx`], outfile: '/tmp/webdist/app.js', bundle: true, format: 'esm', platform: 'browser',
  jsx: 'automatic', sourcemap: true, logLevel: 'warning', nodePaths: [N],
  define: { 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(process.env.API_URL ?? 'http://localhost:3100'), 'process.env.NODE_ENV': '"development"' },
  alias: {
    'next/navigation': `${H}/next-navigation.js`, 'next/link': `${H}/next-link.jsx`, '@tanstack/react-query': `${H}/react-query.js`,
    '@shiftly/shared': '/home/claude/shiftly/packages/shared/src/index.ts', '@shiftly/i18n': '/home/claude/shiftly/packages/i18n/src/index.ts',
    '@shiftly/api-client': '/home/claude/shiftly/packages/api-client/src/index.ts',
    '@/lib/providers': '/home/claude/shiftly/apps/web/src/lib/providers.tsx', '@web': '/home/claude/shiftly/apps/web',
  },
});
console.log('web bundle built');
