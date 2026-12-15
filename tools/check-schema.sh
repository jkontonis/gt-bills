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
#   PGBIN                folder holding initdb, pg_ctl, psql and pg_dump (found by tools/find-postgres.sh if not set)
#   CHECK_SCHEMA_PORT    port number used to name the unix socket (default 54329; nothing listens on TCP)
#   CHECK_SCHEMA_USER    OS user that runs Postgres when this script is run as root (default postgres);
#                        initdb and postgres refuse to run as root
#   CHECK_SCHEMA_LOCALE  locale the throwaway database is created in. By default a UTF-8 locale is looked for
#                        (C.UTF-8, then en_US.UTF-8, then en_AU.UTF-8), because a Supabase project runs in one and
#                        that is what makes lower() fold accented letters; plain "C" is the last resort, and then
#                        the checks on accented text are skipped and the script says so.
set -euo pipefail

KEEP=0
for arg in "$@"; do
  case "$arg" in
    --keep) KEEP=1 ;;
    -h|--help) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck disable=SC1091
. "$ROOT/tools/find-postgres.sh"
PGBIN="$(find_pgbin)"
PORT="${CHECK_SCHEMA_PORT:-54329}"
OS_USER="${CHECK_SCHEMA_USER:-postgres}"
DB="gt_bills_check"

if [ -z "$PGBIN" ]; then
  { echo "Cannot find PostgreSQL."; pgbin_missing_hint; } >&2
  exit 2
fi
for tool in initdb pg_ctl psql pg_dump; do
  if [ ! -x "$PGBIN/$tool" ]; then
    { echo "Cannot find $tool in $PGBIN."; pgbin_missing_hint; } >&2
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

# The locale decides what lower() does with letters outside A to Z, and so whether "ÄB-9" and "äb-9" are the same
# Ref No. to the duplicate check. A UTF-8 locale folds them, as the real database does; plain "C" does not.
# locale -a spells the same locale "C.utf8" on one machine and "C.UTF-8" on another, hence the tidy-up before comparing.
DB_LOCALE="${CHECK_SCHEMA_LOCALE:-}"
if [ -z "$DB_LOCALE" ]; then
  installed="$(locale -a 2>/dev/null || true)"
  for want in C.UTF-8 en_US.UTF-8 en_AU.UTF-8; do
    found="$(printf '%s\n' "$installed" | awk -v want="$want" '
      function tidy(s) { s = tolower(s); gsub(/-/, "", s); return s }
      tidy($0) == tidy(want) { print; exit }')"
    if [ -n "$found" ]; then DB_LOCALE="$found"; break; fi
  done
fi
LOCALE_NOTE=""
if [ -z "$DB_LOCALE" ]; then
  DB_LOCALE="C"
  LOCALE_NOTE="NOTE: no UTF-8 locale is installed on this machine, so the database was created in locale C, where lower()
      only folds A to Z. Matching of accented text whatever its case was NOT checked (the real database does fold it).
      Install a UTF-8 locale, or set CHECK_SCHEMA_LOCALE, to check it."
fi

echo "Starting a throwaway Postgres in $WORK (locale $DB_LOCALE)"
as_pg "$PGBIN/initdb" -D "$WORK/data" --username=postgres --auth=trust --encoding=UTF8 --locale="$DB_LOCALE" >"$WORK/initdb.log" 2>&1 \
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
skipped=0
for file in "$ROOT"/tools/sql/*.sql; do
  name="$(basename "$file")"
  before="$("${PSQL[@]}" -d "$DB" -At -c "select case when to_regclass('gt_test.passed') is null then 0 else (select case when is_called then last_value else 0 end from gt_test.passed) end" 2>/dev/null || echo 0)"
  if "${PSQL[@]}" -d "$DB" -f "$file" >"$WORK/$name.out" 2>&1; then
    after="$("${PSQL[@]}" -d "$DB" -At -c "select case when is_called then last_value else 0 end from gt_test.passed")"
    printf 'ok    %-34s %4d checks\n' "$name" "$((after - before))"
    # a file may skip checks this database cannot run (it raises a warning starting SKIPPED): never let that pass unseen
    if grep -q 'SKIPPED' "$WORK/$name.out"; then
      skipped=1
      grep 'SKIPPED' "$WORK/$name.out" | sed 's/^/      /'
    fi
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

# --- supabase/cron.sql -------------------------------------------------------------------------------------------
# The throwaway Postgres has neither pg_cron nor pg_net, so cron.sql runs against stand-ins (tools/cron_stub.sql)
# with its two "create extension" lines left out. Each run fills in the placeholders the way a person would before
# pasting it into the SQL editor, and runs it as one transaction, as the editor does.
echo "Applying tools/cron_stub.sql (stand-ins for pg_cron and pg_net)"
"${PSQL[@]}" -d "$DB" --single-transaction -f "$ROOT/tools/cron_stub.sql"

# cron.sql with only the jobs' own lines filled in (never the comments): $1 the tick job's address, $2 the secret
# in both jobs, $3 the sync job's address (default: the same as the tick job's).
fill_cron_sql() {
  awk -v tick="$1" -v secret="$2" -v sync="${3:-$1}" '
    /^create extension if not exists pg_(cron|net);/ { next }
    /cron\.schedule\(.gt-bills-tick/ { addr = tick }
    /cron\.schedule\(.gt-bills-sync/ { addr = sync }
    /^[ \t]*url := .https:\/\/YOUR-SITE-URL\/api\/cron.,$/ { sub(/https:\/\/YOUR-SITE-URL/, addr) }
    /^[ \t]*headers := .*"Bearer CRON_SECRET"/ { sub(/CRON_SECRET/, secret) }
    { print }' "$ROOT/supabase/cron.sql"
}
cron_state() {
  "${PSQL[@]}" -d "$DB" -At -c "select jobname || ' ' || schedule || ' ' || md5(command) from cron.job order by jobname" \
                             -c "select count(*) from net.http_request_queue"
}
cron_ok=0
cron_failed=0
CRON_SECRET_OK="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" # the shape openssl rand -hex 32 makes
GOOD_SITE="https://bills.gtchickens.com"

# Accepted: the custom domain and a 64-character secret. Run twice: the second run must leave the same two jobs.
for run in first second; do
  fill_cron_sql "$GOOD_SITE" "$CRON_SECRET_OK" >"$WORK/cron-good.sql"
  if ! "${PSQL[@]}" -d "$DB" --single-transaction -f "$WORK/cron-good.sql" >"$WORK/cron-good.out" 2>&1; then
    echo "FAIL  cron.sql with the custom domain and a proper secret was refused ($run run):" >&2
    sed 's/^/      /' "$WORK/cron-good.out" >&2
    cron_failed=1
  fi
done
got="$("${PSQL[@]}" -d "$DB" -At -F '|' -c "
  select count(*),
         count(*) filter (where command like '%url := ''$GOOD_SITE/api/cron''%'
                            and command like '%\"Authorization\": \"Bearer $CRON_SECRET_OK\"%'),
         string_agg(jobname || ' ' || schedule, ', ' order by jobname)
  from cron.job")"
want="2|2|gt-bills-sync 5 19,20 * * *, gt-bills-tick */5 * * * *"
if [ "$got" = "$want" ]; then
  echo "ok    cron.sql runs twice with the custom domain, leaving the two jobs with its address and secret"
  cron_ok=$((cron_ok + 1))
else
  echo "FAIL  cron.sql jobs after two runs: got \"$got\", wanted \"$want\"" >&2
  cron_failed=1
fi
got="$("${PSQL[@]}" -d "$DB" -At -F '|' -c "
  select count(*), min(url), min(headers->>'Authorization'), min(body::text), min(timeout_milliseconds)
  from net.http_request_queue")"
want="2|$GOOD_SITE/api/cron|Bearer $CRON_SECRET_OK|{\"job\": \"tick\"}|60000"
if [ "$got" = "$want" ]; then
  echo "ok    cron.sql sends one tick call to the custom domain, with the secret, each time it runs"
  cron_ok=$((cron_ok + 1))
else
  echo "FAIL  cron.sql's own tick call: got \"$got\", wanted \"$want\"" >&2
  cron_failed=1
fi

# Refused: each must stop with the message given, and leave the jobs and the calls exactly as they were.
cron_refused() { # description, expected message (grep -E), tick address, secret, [sync address]
  local what="$1" message="$2"
  shift 2
  local before after
  before="$(cron_state)"
  fill_cron_sql "$@" >"$WORK/cron-bad.sql"
  if "${PSQL[@]}" -d "$DB" --single-transaction -f "$WORK/cron-bad.sql" >"$WORK/cron-bad.out" 2>&1; then
    echo "FAIL  cron.sql ran with $what; it must refuse" >&2
    cron_failed=1
    return
  fi
  after="$(cron_state)"
  if ! grep -Eq "$message" "$WORK/cron-bad.out"; then
    echo "FAIL  cron.sql refused $what, but not with the message wanted ($message):" >&2
    sed 's/^/      /' "$WORK/cron-bad.out" >&2
    cron_failed=1
  elif [ "$before" != "$after" ]; then
    echo "FAIL  cron.sql refused $what, but changed the jobs or sent a call" >&2
    cron_failed=1
  else
    printf 'ok    cron.sql refuses %s\n' "$what"
    cron_ok=$((cron_ok + 1))
  fi
}
cron_refused "the production .vercel.app address" "is a \.vercel\.app address.*Use https://bills\.gtchickens\.com" \
  "https://gt-bills.vercel.app" "$CRON_SECRET_OK"
cron_refused "a preview .vercel.app address" "is a \.vercel\.app address" \
  "https://gt-bills-git-main-gtchickens.vercel.app" "$CRON_SECRET_OK"
cron_refused "the address placeholder left in" "Replace https://YOUR-SITE-URL in both jobs" \
  "https://YOUR-SITE-URL" "$CRON_SECRET_OK"
cron_refused "an address with a slash on the end" "with no slash on the end" \
  "$GOOD_SITE/" "$CRON_SECRET_OK"
cron_refused "an http:// address" "must be https://" \
  "http://bills.gtchickens.com" "$CRON_SECRET_OK"
cron_refused "the secret placeholder left in" "Replace CRON_SECRET in both jobs" \
  "$GOOD_SITE" "CRON_SECRET"
cron_refused "a short secret" "openssl rand -hex 32" \
  "$GOOD_SITE" "secret123"
cron_refused "a different address in each job" "different address or secret" \
  "$GOOD_SITE" "$CRON_SECRET_OK" "https://other.gtchickens.com"

# A person may fill the placeholders with "Replace All" in an editor, which also rewrites every other place the words
# appear (the notes at the top included). The closing check must still accept the right values, and a refusal must
# never show the secret that was typed.
replace_all_cron_sql() { # $1 what replaces YOUR-SITE-URL (the domain, without https://), $2 what replaces CRON_SECRET
  sed -e '/^create extension if not exists pg_cron;/d' -e '/^create extension if not exists pg_net;/d' \
      -e "s#YOUR-SITE-URL#$1#g" -e "s#CRON_SECRET#$2#g" "$ROOT/supabase/cron.sql"
}
replace_all_cron_sql "${GOOD_SITE#https://}" "$CRON_SECRET_OK" >"$WORK/cron-replace-all.sql"
if ! "${PSQL[@]}" -d "$DB" --single-transaction -f "$WORK/cron-replace-all.sql" >"$WORK/cron-replace-all.out" 2>&1; then
  echo "FAIL  cron.sql filled in with Replace All was refused:" >&2
  sed 's/^/      /' "$WORK/cron-replace-all.out" >&2
  cron_failed=1
else
  got="$("${PSQL[@]}" -d "$DB" -At -F '|' -c "
    select count(*) filter (where command like '%url := ''$GOOD_SITE/api/cron''%'
                              and command like '%\"Authorization\": \"Bearer $CRON_SECRET_OK\"%')
    from cron.job")"
  if [ "$got" = "2" ]; then
    echo "ok    cron.sql filled in with Replace All is accepted, and both jobs hold the address and the secret"
    cron_ok=$((cron_ok + 1))
  else
    echo "FAIL  cron.sql filled in with Replace All: $got of the 2 jobs hold the address and the secret" >&2
    cron_failed=1
  fi
fi
SHORT_SECRET="notlongenough42"
replace_all_cron_sql "${GOOD_SITE#https://}" "$SHORT_SECRET" >"$WORK/cron-replace-all-bad.sql"
before="$(cron_state)"
if "${PSQL[@]}" -d "$DB" --single-transaction -f "$WORK/cron-replace-all-bad.sql" >"$WORK/cron-replace-all-bad.out" 2>&1; then
  echo "FAIL  cron.sql filled in with Replace All and a short secret ran; it must refuse" >&2
  cron_failed=1
elif ! grep -q "openssl rand -hex 32" "$WORK/cron-replace-all-bad.out"; then
  echo "FAIL  cron.sql filled in with Replace All and a short secret was refused, but not by the secret check:" >&2
  sed 's/^/      /' "$WORK/cron-replace-all-bad.out" >&2
  cron_failed=1
elif grep -q "$SHORT_SECRET" "$WORK/cron-replace-all-bad.out"; then
  echo "FAIL  cron.sql's refusal shows the secret that was typed" >&2
  cron_failed=1
elif [ "$before" != "$(cron_state)" ]; then
  echo "FAIL  cron.sql filled in with Replace All and a short secret changed the jobs or sent a call" >&2
  cron_failed=1
else
  echo "ok    cron.sql filled in with Replace All refuses a short secret without showing it"
  cron_ok=$((cron_ok + 1))
fi

if [ "$cron_failed" -ne 0 ]; then
  echo "cron.sql checks FAILED." >&2
  exit 1
fi
echo "ok    cron.sql: $cron_ok checks"

total="$("${PSQL[@]}" -d "$DB" -At -c "select case when is_called then last_value else 0 end from gt_test.passed")"
"${PSQL[@]}" -d "$DB" -c "drop schema if exists gt_test cascade"
if [ "$skipped" -ne 0 ]; then
  echo "All schema checks that could run passed ($total checks). Some were SKIPPED: see above."
else
  echo "All schema checks passed ($total checks)."
fi
if [ -n "$LOCALE_NOTE" ]; then
  echo "$LOCALE_NOTE"
fi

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
