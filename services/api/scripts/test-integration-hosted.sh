#!/usr/bin/env bash
# Run integration specs against hosted Postgres (Supabase) using disposable databases.
# Works from any git worktree. Credentials come from the main checkout's services/api/.env
# (override with INTEGRATION_ENV_FILE). TLS is verified against DB_SSL_CA_FILE.
#
#   services/api/scripts/test-integration-hosted.sh test/foo.integration.spec.ts [jest args...]
#
# Never prints credentials. Each spec creates and drops its own database.
set -euo pipefail
API_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MAIN_CHECKOUT="$(git -C "$API_DIR" worktree list --porcelain | sed -n '1s/^worktree //p')"
ENV_FILE="${INTEGRATION_ENV_FILE:-$MAIN_CHECKOUT/services/api/.env}"
[ -f "$ENV_FILE" ] || { echo "No env file at $ENV_FILE (set INTEGRATION_ENV_FILE)" >&2; exit 2; }
set -a; . "$ENV_FILE"; set +a
# Tests run on code defaults, not on the developer's pilot switches in .env; a spec that needs a
# switch sets it itself. (A .env with CALENDAR_REMINDER_EDGES_ENABLED=true made 08:00 reminder
# tests fail whenever they ran at night.)
unset CALENDAR_REMINDER_EDGES_ENABLED ANALYTICS_ENABLED ANALYTICS_HASH_KEY MIN_AGE_ENFORCEMENT_ENABLED \
  RETENTION_PURGE_ENABLED EMAIL_PROVIDER RESEND_API_KEY EMAIL_SENDER
: "${DATABASE_URL:?DATABASE_URL missing in env file}"
eval "$(node -e 'const u=new URL(process.env.DATABASE_URL);const q=s=>"\x27"+s.replace(/\x27/g,"\x27\\\x27\x27")+"\x27";console.log(`H=${q(u.hostname)};P=${q(u.port||"5432")};USR=${q(decodeURIComponent(u.username))};PW=${q(decodeURIComponent(u.password))}`)')"
cd "$API_DIR"
env -u DATABASE_URL -u DB_SSL_CA_FILE -u AUTH_DEV_LOGIN_ENABLED -u MALWARE_SCAN_DEV_HEURISTIC_ONLY \
  NODE_ENV=test DB_HOST="$H" DB_PORT="$P" DB_USER="$USR" DB_PASSWORD="$PW" DB_POOL_MAX=4 \
  NODE_EXTRA_CA_CERTS="${DB_SSL_CA_FILE:-}" PGSSLMODE="${DB_SSL_CA_FILE:+verify-full}" REDIS_URL="${REDIS_URL:-}" \
  npx jest -c test/jest-integration.json --runInBand "$@" 2>&1 | sed -E 's#(postgres(ql)?|rediss?)://[^ ]+#<url>#g'
