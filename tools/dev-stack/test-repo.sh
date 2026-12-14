#!/usr/bin/env bash
# Runs the repository contract tests (tests/repo/supabase.test.ts) against a real Postgres and a real PostgREST.
#
# Those tests EMPTY EVERY TABLE before each test, the staff list included, so they never go near the development
# database. This script gives them a database of their own in the same local cluster:
#   1. drops "gtbills_test" if it is there, creates it fresh, applies tools/supabase_stub.sql and supabase/schema.sql
#   2. starts a second PostgREST for it on 127.0.0.1:54331
#   3. runs: TEST_SUPABASE_URL=http://127.0.0.1:54331 TEST_SUPABASE_SERVICE_KEY=<local service key> npx vitest run tests/repo/supabase.test.ts
#   4. stops that PostgREST and drops the database again
# The development database (gtbills, PostgREST on 54330, gateway on 54321) is not touched and can stay running.
#
#   tools/dev-stack/test-repo.sh                 run the tests
#   tools/dev-stack/test-repo.sh --keep          leave the test database and its PostgREST up afterwards, to look around
#   tools/dev-stack/test-repo.sh -- -t "locks"   anything after -- goes to vitest
#
# Exit code: vitest's own.
set -euo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

KEEP=0
VITEST_ARGS=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --keep) KEEP=1 ;;
    -h|--help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --) shift; VITEST_ARGS=("$@"); break ;;
    *) die "Unknown option: $1 (try --help)" ;;
  esac
  shift
done

# Belt and braces: this script drops the database it is pointed at.
[ "$DEV_TEST_DB" != "$DEV_DB" ] || die "DEV_TEST_DB and DEV_DB are the same database ($DEV_DB). The tests would empty the development database; fix dev.env."
case "$DEV_TEST_DB" in *test*) ;; *) die "DEV_TEST_DB ($DEV_TEST_DB) must have \"test\" in its name, because this script drops it." ;; esac

check_tools
make_dirs
ensure_cluster
ensure_postgrest

cleanup() {
  status=$?
  if [ "$KEEP" -eq 1 ]; then
    say ""
    say "Left running: the test database \"$DEV_TEST_DB\" and its PostgREST on http://127.0.0.1:$DEV_TEST_PGRST_PORT (tools/dev-stack/stop.sh stops it)."
  else
    stop_bg postgrest-test postgrest >/dev/null
    PSQL -d postgres -c "drop database if exists \"$DEV_TEST_DB\" with (force)" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT

stop_bg postgrest-test postgrest >/dev/null
PSQL -d postgres -c "drop database if exists \"$DEV_TEST_DB\" with (force)"
PSQL -d postgres -c "create database \"$DEV_TEST_DB\""
apply_schema "$DEV_TEST_DB"
say "Created the test database \"$DEV_TEST_DB\" with tools/supabase_stub.sql and supabase/schema.sql."
start_postgrest postgrest-test "$DEV_TEST_PGRST_PORT" "$DEV_TEST_DB"

cd "$ROOT"
set +e
TEST_SUPABASE_URL="http://127.0.0.1:$DEV_TEST_PGRST_PORT" \
TEST_SUPABASE_SERVICE_KEY="$(node "$STACK_DIR/mint-session.mjs" --service-key)" \
  npx vitest run tests/repo/supabase.test.ts ${VITEST_ARGS[@]+"${VITEST_ARGS[@]}"}
status=$?
set -e
exit "$status"
