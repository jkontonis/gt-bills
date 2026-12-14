#!/usr/bin/env bash
# Checks supabase/schema.sql without a Supabase project.
#
# It starts a throwaway Postgres 16 in a temporary folder, applies tools/supabase_stub.sql (a stand-in for the parts
# of Supabase the schema leans on), applies supabase/schema.sql TWICE (it must be safe to run again, and the second
# run must change nothing), then runs every check in tools/sql/*.sql. The checks are plpgsql blocks that raise on
# the first thing that is wrong. Exit code 0 means everything passed.
#
#   tools/check-schema.sh           run the checks, then delete the throwaway database
#   tools/check-schema.sh --keep    run the checks and leave the database running (for a local PostgREST);
#                                   it prints how to connect and how to stop it
#
# Settings (all optional):
#   PGBIN              folder holding initdb, pg_ctl, psql and pg_dump (default /usr/lib/postgresql/16/bin)
#   CHECK_SCHEMA_PORT  port number used to name the unix socket (default 54329; nothing listens on TCP)
#   CHECK_SCHEMA_USER  OS user that runs Postgres when this script is run as root (default postgres);
#                      initdb and postgres refuse to run as root
set -euo pipefail

KEEP=0
for arg in "$@"; do
  case "$arg" in
    --keep) KEEP=1 ;;
    -h|--help) sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="${PGBIN:-/usr/lib/postgresql/16/bin}"
PORT="${CHECK_SCHEMA_PORT:-54329}"
OS_USER="${CHECK_SCHEMA_USER:-postgres}"
DB="gt_bills_check"

if [ ! -x "$PGBIN/initdb" ] && command -v pg_config >/dev/null 2>&1; then
  PGBIN="$(pg_config --bindir)"
fi
for tool in initdb pg_ctl psql pg_dump; do
  if [ ! -x "$PGBIN/$tool" ]; then
    echo "Cannot find $tool in $PGBIN. Install Postgres 16, or set PGBIN to the folder that holds it." >&2
    exit 2
  fi
done

# initdb and postgres will not run as root: hand those two to the postgres OS user.
as_pg() { "$@"; }
if [ "$(id -u)" -eq 0 ]; then
  if ! id "$OS_USER" >/dev/null 2>&1; then
    echo "Running as root, and there is no \"$OS_USER\" user to run Postgres as. Set CHECK_SCHEMA_USER." >&2
    exit 2
  fi
  if command -v runuser >/dev/null 2>&1; then
    as_pg() { runuser -u "$OS_USER" -- "$@"; }
  else
    as_pg() { su -s /bin/sh "$OS_USER" -c "$(printf '%q ' "$@")"; }
  fi
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/gt-bills-schema.XXXXXX")"
STARTED=0
cleanup() {
  status=$?
  if [ "$KEEP" -eq 1 ] && [ "$status" -eq 0 ]; then
    return
  fi
  if [ "$STARTED" -eq 1 ]; then
    as_pg "$PGBIN/pg_ctl" -D "$WORK/data" -m immediate -w stop >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

if [ "$(id -u)" -eq 0 ]; then
  chown "$OS_USER" "$WORK"
fi
chmod 700 "$WORK"
if ! as_pg test -w "$WORK"; then
  echo "The \"$OS_USER\" user cannot write to $WORK. Set TMPDIR to a folder it can reach (for example /tmp)." >&2
  exit 2
fi

echo "Starting a throwaway Postgres in $WORK"
as_pg "$PGBIN/initdb" -D "$WORK/data" --username=postgres --auth=trust --encoding=UTF8 --locale=C >"$WORK/initdb.log" 2>&1 \
  || { cat "$WORK/initdb.log" >&2; exit 1; }
# unix socket only (listen_addresses is empty), so nothing is reachable from the network
as_pg "$PGBIN/pg_ctl" -D "$WORK/data" -l "$WORK/postgres.log" -w \
  -o "-c listen_addresses='' -c unix_socket_directories='$WORK' -c port=$PORT -c fsync=off" start >/dev/null \
  || { cat "$WORK/postgres.log" >&2; exit 1; }
STARTED=1

# "already exists, skipping" notices are expected on a re-run; only warnings and errors are worth reading
export PGOPTIONS="-c client_min_messages=warning"
PSQL=("$PGBIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres)
dump_schema() {
  # (recent pg_dump versions wrap the dump in \restrict / \unrestrict lines carrying a random key: not part of the schema)
  "$PGBIN/pg_dump" -h "$WORK" -p "$PORT" -U postgres --schema-only --schema=public --schema=storage --schema=auth "$DB" \
    | grep -v -E '^\\(un)?restrict '
  # row-level security rules, privileges and the two seeded rows are part of what must not drift either
  "${PSQL[@]}" -d "$DB" -At -c "select 'bucket', b.* from storage.buckets b order by id" \
                             -c "select 'settings', s.* from public.app_settings s" \
                             -c "select 'connection', c.id, c.consecutive_errors from public.reckon_connection c"
}

"${PSQL[@]}" -d postgres -c "create database $DB"

echo "Applying tools/supabase_stub.sql"
"${PSQL[@]}" -d "$DB" --single-transaction -f "$ROOT/tools/supabase_stub.sql"

# The Supabase SQL editor runs a pasted script as one transaction; --single-transaction does the same here.
echo "Applying supabase/schema.sql (first time)"
"${PSQL[@]}" -d "$DB" --single-transaction -f "$ROOT/supabase/schema.sql"
dump_schema >"$WORK/after-first.sql"

echo "Applying supabase/schema.sql (second time)"
"${PSQL[@]}" -d "$DB" --single-transaction -f "$ROOT/supabase/schema.sql"
dump_schema >"$WORK/after-second.sql"

if ! diff -u "$WORK/after-first.sql" "$WORK/after-second.sql" >"$WORK/rerun.diff"; then
  echo "FAILED: running schema.sql a second time changed the database:" >&2
  cat "$WORK/rerun.diff" >&2
  exit 1
fi
echo "ok    schema.sql applies twice and the second run changes nothing"

failed=0
for file in "$ROOT"/tools/sql/*.sql; do
  name="$(basename "$file")"
  before="$("${PSQL[@]}" -d "$DB" -At -c "select case when to_regclass('gt_test.passed') is null then 0 else (select case when is_called then last_value else 0 end from gt_test.passed) end" 2>/dev/null || echo 0)"
  if "${PSQL[@]}" -d "$DB" -f "$file" >"$WORK/$name.out" 2>&1; then
    after="$("${PSQL[@]}" -d "$DB" -At -c "select case when is_called then last_value else 0 end from gt_test.passed")"
    printf 'ok    %-34s %4d checks\n' "$name" "$((after - before))"
  else
    failed=1
    printf 'FAIL  %s\n' "$name" >&2
    sed 's/^/      /' "$WORK/$name.out" >&2
  fi
done

if [ "$failed" -ne 0 ]; then
  echo "Schema checks FAILED." >&2
  exit 1
fi

total="$("${PSQL[@]}" -d "$DB" -At -c "select case when is_called then last_value else 0 end from gt_test.passed")"
"${PSQL[@]}" -d "$DB" -c "drop schema if exists gt_test cascade"
echo "All schema checks passed ($total checks)."

if [ "$KEEP" -eq 1 ]; then
  cat <<EOF

The database is still running:
  psql:       $PGBIN/psql -h $WORK -p $PORT -U postgres $DB
  PostgREST:  db-uri = "postgres://authenticator@/$DB?host=$WORK&port=$PORT"
              db-schemas = "public"   db-anon-role = "anon"
Stop it and delete it with:
  $(if [ "$(id -u)" -eq 0 ]; then printf 'runuser -u %s -- ' "$OS_USER"; fi)$PGBIN/pg_ctl -D $WORK/data -m fast stop && rm -rf $WORK
EOF
fi
