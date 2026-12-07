# Offline test harness

Used to test Phase 1 in a sandbox where `pnpm install` was blocked. It runs **our real code**
(apps/api/src, apps/web pages, packages/*) and replaces only third-party libraries that could
not be installed with small local stand-ins in `shims/`:

| Missing library | Stand-in | What that means |
| --- | --- | --- |
| `pg` | `shims/pg.js` — real PostgreSQL wire protocol, same value conversions as node-postgres | SQL, RLS and grants are exercised for real |
| NestJS (`@nestjs/common`, `core`) | no-op decorators + metadata store read by `Reflector` | the real `AuthGuard` runs; Nest DI, pipes and HTTP layer do not |
| `ioredis`, `bullmq` | in-memory | MFA tickets and job queue logic run; Redis itself does not |
| `argon2` | scrypt with the same hash format | **password hashing algorithm is not Argon2 in these tests** |
| `exceljs`, SheetJS | not available | .xlsx/.xls reading and writing are **not** covered here (CSV is) |
| Next.js, react-query | tiny router + query stand-ins | the real page components render in Chromium; Next's server features do not |

Scripts expect to live in `/home/claude/harness` (copy them there) and point at `/opt/npm-tools` (TypeScript, esbuild, React, Playwright, Tailwind 4 found in that
sandbox) and a Postgres on `/tmp/pg:55432`. Once dependencies install normally, prefer the real
stack: `pnpm test`, then Playwright against `next dev` + the Nest API.

- `api-integration.test.ts` — 16 end-to-end scenarios on the real services and database.
- `validation.test.ts` — every request schema with the real zod (formats, limits, mass-assignment).
- `import-edge.test.ts` — empty/huge/over-limit files, mapping errors, failure reasons, 10,000-row timing.
- `perf.test.ts` — p50/p95 of the employee API with 5,000 employees; phone search; manager loops.
- `web/flows.test.mjs` — manager without MFA guided through setup; multi-company chooser.
- `security-attacks.test.ts` — 19 attacks (MFA brute force, races, permission bypass, data leaks, audit forgery, injection, …); each must be blocked.
- `web/browser.test.mjs` — Chromium walkthrough: Arabic sign-in with MFA, 604-employee list,
  search, Excel/CSV import preview → inline fixes → commit → undo, dark mode, English, sign-out.
- `run-browser.sh` — full cycle (start Postgres, rebuild DB, seed, start server, run browser test).
