import { build } from '/opt/npm-tools/node_modules/esbuild/lib/main.js';
const M = '/home/claude/shiftly/apps/mobile';
const r = await build({
  entryPoints: [`${M}/app/_layout.tsx`, `${M}/app/login.tsx`, `${M}/app/(tabs)/_layout.tsx`, `${M}/app/(tabs)/index.tsx`],
  outdir: '/tmp/mobile-check', bundle: true, format: 'esm', jsx: 'automatic', write: false, logLevel: 'error',
  external: ['react', 'react/*', 'react-native', 'expo-*', '@shopify/*', '@tanstack/*'],
  alias: { '@shiftly/shared': '/home/claude/shiftly/packages/shared/src/index.ts', '@shiftly/i18n': '/home/claude/shiftly/packages/i18n/src/index.ts', '@shiftly/api-client': '/home/claude/shiftly/packages/api-client/src/index.ts' },
  metafile: true,
});
const own = Object.keys(r.metafile.inputs).filter((f) => f.includes('shiftly'));
console.log(`mobile: ${own.length} of our files compiled, imports resolved, ${r.errors.length} errors`);
