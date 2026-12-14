#!/usr/bin/env bash
# Starts the local stand-in for the hosted services (no Docker): Postgres 16 with the app's schema, PostgREST in
# front of it, the gateway that makes the pair look like a Supabase project, and the fake Anthropic API.
# Safe to run again at any time: whatever is already running is left running, and the schema is applied again
# (which is how a change to supabase/schema.sql reaches the local database).
#
#   tools/dev-stack/start.sh
#
#   gateway (the "Supabase URL")   http://127.0.0.1:54321
#   Postgres                       127.0.0.1:54322   (user postgres, password postgres, database gtbills)
#   PostgREST                      http://127.0.0.1:54330
#   fake Anthropic                 http://127.0.0.1:54340
#
# The database, the stored files and the logs live outside the project (status.sh says where, lib.sh says why).
# See README.md for signing in, and lib.sh for the optional settings.
set -euo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

check_tools
make_dirs
if [ "$DATA_IN_PROJECT" -eq 1 ]; then
  say "NOTE: $DATA is inside the project, so \"npm run dev\" will rebuild every time the database writes a file. Expect slow pages and the odd failed request; leave DEV_STACK_DATA unset to avoid this."
fi
ensure_cluster

if ! db_exists "$DEV_DB"; then
  PSQL -d postgres -c "create database \"$DEV_DB\""
  say "Created the database \"$DEV_DB\"."
fi
apply_schema "$DEV_DB"
PSQL -d "$DEV_DB" --single-transaction -f "$STACK_DIR/seed.sql"
say "Applied tools/supabase_stub.sql, supabase/schema.sql and the two seeded staff members."

ensure_postgrest
start_postgrest postgrest "$DEV_PGRST_PORT" "$DEV_DB"

if ! running_pid gateway gateway.mjs >/dev/null; then
  if port_open "$DEV_GATEWAY_PORT"; then
    die "Port $DEV_GATEWAY_PORT is already in use by something else, so the gateway cannot start. Stop that program (a Supabase CLI stack uses the same port) and try again."
  fi
  start_bg gateway "$LOGS/gateway.log" node "$STACK_DIR/gateway.mjs"
  wait_for_http "http://127.0.0.1:$DEV_GATEWAY_PORT/auth/v1/health" 15 "The gateway" "$LOGS/gateway.log" || exit 1
  say "Started the gateway on http://127.0.0.1:$DEV_GATEWAY_PORT."
fi

if ! running_pid fake-anthropic fake-anthropic.mjs >/dev/null; then
  if port_open "$DEV_ANTHROPIC_PORT"; then
    die "Port $DEV_ANTHROPIC_PORT is already in use by something else, so the fake Anthropic API cannot start. Stop that program and try again."
  fi
  start_bg fake-anthropic "$LOGS/fake-anthropic.log" node "$STACK_DIR/fake-anthropic.mjs"
  wait_for_http "http://127.0.0.1:$DEV_ANTHROPIC_PORT/" 15 "The fake Anthropic API" "$LOGS/fake-anthropic.log" || exit 1
  say "Started the fake Anthropic API on http://127.0.0.1:$DEV_ANTHROPIC_PORT."
fi

cat <<EOF2

The local stack is running.
  Supabase URL      http://127.0.0.1:$DEV_GATEWAY_PORT   (keys: node tools/dev-stack/mint-session.mjs; they are already in .env.local.example)
  Sign in as        $DEV_ADMIN_EMAIL (admin) or $DEV_USER_EMAIL (user); the 6-digit code is always 000000
  Data and logs     $DATA   (logs in $LOGS)
  Stop / wipe       tools/dev-stack/stop.sh   tools/dev-stack/reset.sh
EOF2
