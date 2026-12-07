// Bundles a test file together with the real apps/api sources, swapping in local stand-ins for
// libraries that can't be installed here. Our own code is compiled as-is (with decorators).
import { build } from '/opt/npm-tools/node_modules/esbuild/lib/main.js';
const [entry, out] = process.argv.slice(2);
const S = '/home/claude/harness/shims';
await build({
  entryPoints: [entry], outfile: out, bundle: true, platform: 'node', format: 'esm', target: 'node22',
  sourcemap: 'inline', logLevel: 'warning',
  tsconfigRaw: { compilerOptions: { experimentalDecorators: true, verbatimModuleSyntax: false } },
  alias: {
    '@nestjs/common': `${S}/nest-common.js`, '@nestjs/core': `${S}/nest-core.js`, '@nestjs/throttler': `${S}/throttler.js`,
    pg: `${S}/pg.js`, ioredis: `${S}/ioredis.js`, bullmq: `${S}/bullmq.js`, argon2: `${S}/argon2.js`, exceljs: `${S}/exceljs.js`,
    '@shiftly/shared': '/home/claude/shiftly/packages/shared/src/index.ts', zod: process.env.ZOD_PATH ?? '/opt/npm-tools/node_modules/zod/index.js',
  },
  external: ['@aws-sdk/*', 'xlsx', 'fastify'],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
