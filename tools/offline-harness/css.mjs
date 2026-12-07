// Builds the web CSS with the Tailwind 4 API available here, using the same tokens as
// apps/web/tailwind.config.ts (the project itself pins Tailwind 3; this is test-only).
import { compile } from '/opt/npm-tools/node_modules/tailwindcss/dist/lib.mjs';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
const TW = '/opt/npm-tools/node_modules/tailwindcss';
const files = []; const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(f) && files.push(p); } };
walk('/home/claude/shiftly/apps/web/app'); walk('/home/claude/shiftly/apps/web/src');
const candidates = new Set(files.flatMap((f) => readFileSync(f, 'utf8').match(/[a-z0-9!:[\]\/.%#_-]+/gi) ?? []));
const globals = readFileSync('/home/claude/shiftly/apps/web/app/globals.css', 'utf8').replace(/@tailwind \w+;\n/g, '');
const input = `@import "tailwindcss";
@custom-variant dark (&:where(.dark, .dark *));
@theme {
  --font-sans: system-ui, "Noto Sans Arabic", "Segoe UI", sans-serif;
  --color-bg: rgb(var(--bg)); --color-surface: rgb(var(--surface)); --color-border: rgb(var(--border));
  --color-text: rgb(var(--text)); --color-muted: rgb(var(--muted)); --color-primary: rgb(var(--primary));
  --color-ok: rgb(var(--ok)); --color-warn: rgb(var(--warn)); --color-danger: rgb(var(--danger));
  --radius-lg: 0.75rem;
}
${globals}`;
const compiler = await compile(input, {
  base: TW,
  loadStylesheet: async (id, base) => {
    const p = id === 'tailwindcss' ? join(TW, 'index.css') : join(base, id.replace(/^tailwindcss\//, ''));
    return { path: p, base: dirname(p), content: readFileSync(p, 'utf8') };
  },
});
writeFileSync(process.argv[2], compiler.build([...candidates]));
console.log('css', readFileSync(process.argv[2]).length, 'bytes from', files.length, 'files');
