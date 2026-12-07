# syntax=docker/dockerfile:1
# One Dockerfile, two images: `--target api` (API, worker and migrations) and `--target web`.
# Build from the repository root. Fake data never goes into an image; secrets come at run time.
FROM node:22-bookworm-slim AS deps
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile

FROM deps AS build-api
RUN pnpm --filter @shiftly/api build

FROM deps AS build-web
ARG NEXT_PUBLIC_API_URL
RUN test -n "$NEXT_PUBLIC_API_URL" || (echo "NEXT_PUBLIC_API_URL build arg is required" && exit 1)
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @shiftly/web build

FROM node:22-bookworm-slim AS api
# psql/pg_dump 16 (must match the server) for migrations and backups; gnupg for encrypted backups.
RUN apt-get update && apt-get install -y --no-install-recommends bash ca-certificates curl gnupg \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update && apt-get install -y --no-install-recommends postgresql-client-16 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build-api --chown=node:node /app /app
ENV NODE_ENV=production
USER node
WORKDIR /app/apps/api
HEALTHCHECK --interval=30s --timeout=5s CMD curl -fsS http://localhost:4000/health || exit 1
CMD ["node", "dist/src/main.js"]

FROM node:22-bookworm-slim AS web
COPY --from=build-web --chown=node:node /app /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
USER node
WORKDIR /app/apps/web
CMD ["node", "node_modules/next/dist/bin/next", "start", "-p", "3000"]
