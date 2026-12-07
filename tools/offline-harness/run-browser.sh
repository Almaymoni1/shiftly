#!/usr/bin/env bash
# Full browser test cycle, safe to rerun after a restart.
set -e
H=/home/claude/harness
pkill -f /tmp/server.mjs 2>/dev/null || true
if ! pg_isready -h /tmp/pg -p 55432 -q; then
  rm -f /tmp/pg/data/postmaster.pid
  su postgres -c "/usr/lib/postgresql/16/bin/pg_ctl -D /tmp/pg/data -o '-p 55432 -k /tmp/pg -c listen_addresses=' -l /tmp/pg/log start" >/dev/null
  sleep 2
fi
[ -s /tmp/kek ] || openssl rand -base64 32 > /tmp/kek
export DEV_KEK_BASE64=$(cat /tmp/kek)
(cd /home/claude/shiftly && PGHOST=/tmp/pg PGPORT=55432 PGUSER=owner bash db/tests/run.sh | tail -1)
mkdir -p /tmp/harness-run /tmp/shots /tmp/webdist
node $H/build.mjs $H/web/setup.ts /tmp/setup.mjs && node /tmp/setup.mjs
node $H/build.mjs $H/web/server.ts /tmp/server.mjs
node $H/css.mjs /tmp/web.css >/dev/null && node $H/web/build-web.mjs
nohup node /tmp/server.mjs > /tmp/server.log 2>&1 &
sleep 2
cd $H/web && timeout 150 node browser.test.mjs && timeout 120 node flows.test.mjs
