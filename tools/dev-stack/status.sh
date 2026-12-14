#!/usr/bin/env bash
# Says what is running. Exit code 0 when the whole stack is up, 1 when any part of it is not.
#
#   tools/dev-stack/status.sh
set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

check_tools
all_up=0
line() { printf '%-16s %-9s %s\n' "$1" "$2" "$3"; }

if pg_running && port_open "$DEV_PG_PORT"; then
  line "Postgres" "running" "127.0.0.1:$DEV_PG_PORT"
  if db_exists "$DEV_DB"; then
    staff="$(PSQL -d "$DEV_DB" -At -c "select count(*) from public.staff" 2>/dev/null || echo "?")"
    bills="$(PSQL -d "$DEV_DB" -At -c "select count(*) from public.bills" 2>/dev/null || echo "?")"
    line "  database" "ready" "$DEV_DB ($staff staff, $bills bills)"
  else
    line "  database" "missing" "$DEV_DB (run tools/dev-stack/start.sh)"
    all_up=1
  fi
else
  line "Postgres" "stopped" "127.0.0.1:$DEV_PG_PORT"
  all_up=1
fi

check() { # <label> <pid name> <marker> <url that answers 200> <address shown>
  if running_pid "$2" "$3" >/dev/null && [ "$(http_code "$4")" = "200" ]; then
    line "$1" "running" "$5"
  elif running_pid "$2" "$3" >/dev/null; then
    line "$1" "starting" "$5 (not answering yet; see $LOGS/$2.log)"
    all_up=1
  else
    line "$1" "stopped" "$5"
    all_up=1
  fi
}
check "PostgREST" postgrest postgrest "http://127.0.0.1:$DEV_PGRST_PORT/" "http://127.0.0.1:$DEV_PGRST_PORT"
check "Gateway" gateway gateway.mjs "http://127.0.0.1:$DEV_GATEWAY_PORT/auth/v1/health" "http://127.0.0.1:$DEV_GATEWAY_PORT (the Supabase URL)"
check "Fake Anthropic" fake-anthropic fake-anthropic.mjs "http://127.0.0.1:$DEV_ANTHROPIC_PORT/" "http://127.0.0.1:$DEV_ANTHROPIC_PORT"

line "Data folder" "" "$DATA"
line "Logs" "" "$LOGS"
if [ -d "$STORAGE_DIR" ]; then
  files="$(find "$STORAGE_DIR/objects" -type f 2>/dev/null | wc -l | tr -d ' ')"
  line "Stored files" "$files" "$STORAGE_DIR"
fi
exit "$all_up"
