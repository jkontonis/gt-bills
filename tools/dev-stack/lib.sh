# Shared by the dev-stack scripts (start.sh, stop.sh, reset.sh, status.sh, test-repo.sh). Source it; do not run it.
#
# Optional settings (environment variables):
#   PGBIN              folder holding initdb, pg_ctl and psql (found by tools/find-postgres.sh when not set:
#                      /usr/lib/postgresql/16/bin, Homebrew's postgresql@16, Postgres.app, then pg_config)
#   DEV_STACK_PG_USER  OS user that runs Postgres when the scripts are run as root (default postgres);
#                      initdb and postgres refuse to run as root
#   DEV_STACK_DATA     where the database, stored files, logs and pid files live. The default is outside the project:
#                      ~/.local/state/gt-bills-dev-stack, or /var/tmp/gt-bills-dev-stack when run as root.
#                      tools/dev-stack/status.sh prints the folder in use.
#   POSTGREST_BIN      a PostgREST you already have; nothing is downloaded then. On a Mac, Homebrew's postgrest
#                      (brew install postgrest) is used without setting this: the macOS download from PostgREST's
#                      releases page needs a library a Mac does not have, and stops with "Abort trap: 6".
#   POSTGREST_ARCHIVE  a postgrest-<version>-....tar.xz you already downloaded; it is unpacked instead of downloading
#   DEV_STACK_ENV      another settings file to read instead of tools/dev-stack/dev.env, for a second copy of the stack
#                      on other ports (tools/e2e/e2e.env is one). Copy dev.env and change the ports; give the copy its
#                      own DEV_STACK_DATA too, or the two copies share one database folder. The Node programs
#                      (lib.mjs) read the same file.

STACK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$STACK_DIR/../.." && pwd)"
# The data lives outside the project on purpose. "next dev" rebuilds the app whenever any file under the project
# changes, the database's own files, the logs and the stored uploads included, and a page or API call that arrives in
# the middle of a rebuild can fail with an HTTP 500. (lib.mjs has the same rule for the Node scripts.)
default_data_dir() {
  if [ "$(id -u)" -eq 0 ]; then
    printf '/var/tmp/gt-bills-dev-stack\n' # root's home folder is closed to the user that runs Postgres
  else
    printf '%s/gt-bills-dev-stack\n' "${XDG_STATE_HOME:-$HOME/.local/state}"
  fi
}
DATA="${DEV_STACK_DATA:-$(default_data_dir)}"
case "$DATA/" in
  "$ROOT"/*) DATA_IN_PROJECT=1 ;;
  *) DATA_IN_PROJECT=0 ;;
esac
BIN="$STACK_DIR/.bin"
LOGS="$DATA/logs"
RUN="$DATA/run"
PGDATA_DIR="$DATA/pg"
STORAGE_DIR="$DATA/storage"

# The settings file: dev.env, or the copy DEV_STACK_ENV names (a second stack on other ports). Its values win over
# variables of the same name already in the environment, so an exported DEV_GATEWAY_PORT does not move one port alone.
DEV_ENV_FILE="${DEV_STACK_ENV:-$STACK_DIR/dev.env}"
[ -f "$DEV_ENV_FILE" ] || { printf 'DEV_STACK_ENV is set to %s, which is not a file.\n' "$DEV_ENV_FILE" >&2; exit 1; }
DEV_ENV_FILE="$(cd "$(dirname "$DEV_ENV_FILE")" && pwd)/$(basename "$DEV_ENV_FILE")"
set -a
# shellcheck disable=SC1090
. "$DEV_ENV_FILE"
set +a
export DEV_STACK_DATA="$DATA"
# the Node programs these scripts start (gateway.mjs, fake-anthropic.mjs) read the same file
export DEV_STACK_ENV="$DEV_ENV_FILE"

# shellcheck disable=SC1091
. "$ROOT/tools/find-postgres.sh"
PGBIN="$(find_pgbin)"
OS_USER="${DEV_STACK_PG_USER:-postgres}"

say() { printf '%s\n' "$*"; }
die() { printf '%s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------------------------------------------------
# What must be on the machine
# ---------------------------------------------------------------------------------------------------------------------
check_tools() {
  [ -n "$PGBIN" ] || die "Cannot find PostgreSQL. $(pgbin_missing_hint)"
  local tool
  for tool in initdb pg_ctl psql; do
    [ -x "$PGBIN/$tool" ] || die "Cannot find $tool in $PGBIN. $(pgbin_missing_hint)"
  done
  export PGBIN
  command -v node >/dev/null 2>&1 || die "Cannot find node. Install Node.js 20.9 or later."
  # Next.js 16 will not start on anything older
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 20 || (a === 20 && b >= 9) ? 0 : 1)' ||
    die "This Node.js is $(node --version), and the app needs 20.9 or later. Install a newer one (on a Mac: brew upgrade node)."
  command -v curl >/dev/null 2>&1 || die "Cannot find curl, which these scripts use to check that each service answers."
}

# initdb and postgres will not run as root: hand those to the postgres OS user (as tools/check-schema.sh does).
as_pg() { "$@"; }
if [ "$(id -u)" -eq 0 ]; then
  id "$OS_USER" >/dev/null 2>&1 || die "Running as root, and there is no \"$OS_USER\" user to run Postgres as. Set DEV_STACK_PG_USER."
  if command -v runuser >/dev/null 2>&1; then
    as_pg() { runuser -u "$OS_USER" -- "$@"; }
  else
    as_pg() { su -s /bin/sh "$OS_USER" -c "$(printf '%q ' "$@")"; }
  fi
fi

# psql as the superuser, over TCP on 127.0.0.1 (the cluster has no unix socket, so no path-length limits apply).
# "already exists, skipping" notices are expected every time the schema is applied again: only show warnings and errors.
PSQL() {
  PGPASSWORD="$DEV_PG_PASSWORD" PGOPTIONS="-c client_min_messages=warning" \
    "$PGBIN/psql" -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$DEV_PG_PORT" -U postgres "$@"
}

# ---------------------------------------------------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------------------------------------------------
port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# http_code <url>: the HTTP status, or 000 when nothing answers. Never goes through a proxy.
http_code() { curl -s -o /dev/null -m 5 --noproxy '*' -w '%{http_code}' "$1" 2>/dev/null || true; }

# wait_for_http <url> <seconds> <what> <log file>
wait_for_http() {
  local url="$1" seconds="$2" what="$3" log="$4" i
  for ((i = 0; i < seconds * 5; i++)); do
    [ "$(http_code "$url")" = "200" ] && return 0
    sleep 0.2
  done
  printf '%s did not start within %s seconds. The end of its log (%s):\n' "$what" "$seconds" "$log" >&2
  tail -n 25 "$log" >&2 || true
  return 1
}

pid_file() { printf '%s/%s.pid' "$RUN" "$1"; }

# running_pid <name> <marker>: prints the pid when the service this stack started is still alive. The marker is a
# piece of its command line, so a pid number that has since been handed to some other program is never mistaken for it.
running_pid() {
  local file pid
  file="$(pid_file "$1")"
  [ -f "$file" ] || return 1
  pid="$(cat "$file" 2>/dev/null || true)"
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  kill -0 "$pid" 2>/dev/null || return 1
  if [ -r "/proc/$pid/cmdline" ]; then
    tr '\0' ' ' <"/proc/$pid/cmdline" | grep -q -- "$2" || return 1
  else
    ps -p "$pid" -o command= 2>/dev/null | grep -q -- "$2" || return 1
  fi
  printf '%s\n' "$pid"
}

# start_bg <name> <log file> <command...>: runs the command detached from this terminal and notes its pid.
start_bg() {
  local name="$1" log="$2"
  shift 2
  if command -v setsid >/dev/null 2>&1; then
    setsid nohup "$@" >>"$log" 2>&1 </dev/null &
  else
    nohup "$@" >>"$log" 2>&1 </dev/null &
  fi
  printf '%s\n' "$!" >"$(pid_file "$name")"
}

# stop_bg <name> <marker>: stops a service this stack started, and only that one.
stop_bg() {
  local pid i
  if pid="$(running_pid "$1" "$2")"; then
    kill "$pid" 2>/dev/null || true
    for ((i = 0; i < 50; i++)); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi
    say "Stopped $1."
  fi
  rm -f "$(pid_file "$1")"
}

make_dirs() {
  mkdir -p "$DATA"
  # /var/tmp is shared: never write into a folder somebody else made there
  [ -O "$DATA" ] || die "$DATA belongs to another user. Set DEV_STACK_DATA to a folder of your own."
  # uploads can be real invoices: other people on this machine may pass through (Postgres has to) but not look
  if [ "$(id -u)" -eq 0 ]; then chmod 711 "$DATA"; else chmod 700 "$DATA"; fi
  mkdir -p "$LOGS" "$RUN" "$STORAGE_DIR" "$BIN"
  chmod 700 "$STORAGE_DIR"
}

# ---------------------------------------------------------------------------------------------------------------------
# Postgres
# ---------------------------------------------------------------------------------------------------------------------
pg_running() { [ -f "$PGDATA_DIR/PG_VERSION" ] && as_pg "$PGBIN/pg_ctl" -D "$PGDATA_DIR" status >/dev/null 2>&1; }

# A UTF-8 locale, as a Supabase project has: it is what makes lower() fold accented letters (see tools/check-schema.sh).
pick_locale() {
  local installed want found
  installed="$(locale -a 2>/dev/null || true)"
  for want in C.UTF-8 en_US.UTF-8 en_AU.UTF-8; do
    found="$(printf '%s\n' "$installed" | awk -v want="$want" '
      function tidy(s) { s = tolower(s); gsub(/-/, "", s); return s }
      tidy($0) == tidy(want) { print; exit }')"
    if [ -n "$found" ]; then printf '%s\n' "$found"; return; fi
  done
  printf 'C\n'
}

ensure_cluster() {
  if [ ! -f "$PGDATA_DIR/PG_VERSION" ]; then
    local locale pwfile
    locale="$(pick_locale)"
    mkdir -p "$PGDATA_DIR"
    chmod 700 "$PGDATA_DIR"
    pwfile="$DATA/initdb-password.txt"
    printf '%s\n' "$DEV_PG_PASSWORD" >"$pwfile"
    if [ "$(id -u)" -eq 0 ]; then chown "$OS_USER" "$PGDATA_DIR" "$pwfile"; fi
    if ! as_pg test -w "$PGDATA_DIR"; then
      rm -f "$pwfile"
      die "The \"$OS_USER\" user cannot reach $PGDATA_DIR. Set DEV_STACK_DATA to a folder it can reach (for example /var/tmp/gt-bills-dev-stack)."
    fi
    say "Creating the local database cluster in $PGDATA_DIR (locale $locale)"
    if [ "$locale" = "C" ]; then
      say "NOTE: no UTF-8 locale is installed, so the cluster is in locale C, where lower() only folds A to Z (a real Supabase database folds accented letters too)."
    fi
    as_pg "$PGBIN/initdb" -D "$PGDATA_DIR" --username=postgres --pwfile="$pwfile" \
      --auth-local=scram-sha-256 --auth-host=scram-sha-256 --encoding=UTF8 --locale="$locale" >"$LOGS/initdb.log" 2>&1 \
      || { rm -f "$pwfile"; cat "$LOGS/initdb.log" >&2; die "initdb failed."; }
    rm -f "$pwfile"
    # 127.0.0.1 only, no unix socket. Times in UTC, as on Supabase. The last three trade crash-safety for speed, which
    # is the right trade for a database that reset.sh can rebuild in seconds.
    as_pg tee -a "$PGDATA_DIR/postgresql.conf" >/dev/null <<EOF

# --- gt-bills dev stack (tools/dev-stack/lib.sh) ---
listen_addresses = '127.0.0.1'
port = $DEV_PG_PORT
unix_socket_directories = ''
timezone = 'UTC'
log_timezone = 'UTC'
max_connections = 60
fsync = off
synchronous_commit = off
full_page_writes = off
EOF
  fi

  if pg_running; then
    return 0
  fi
  if port_open "$DEV_PG_PORT"; then
    die "Port $DEV_PG_PORT is already in use by something else, so the local Postgres cannot start. Stop that program (a Supabase CLI stack uses the same port) and try again."
  fi
  touch "$LOGS/postgres.log"
  if [ "$(id -u)" -eq 0 ]; then chown "$OS_USER" "$LOGS/postgres.log"; fi
  as_pg "$PGBIN/pg_ctl" -D "$PGDATA_DIR" -l "$LOGS/postgres.log" -w start >/dev/null \
    || { tail -n 25 "$LOGS/postgres.log" >&2; die "Postgres did not start. See $LOGS/postgres.log."; }
  say "Started Postgres on 127.0.0.1:$DEV_PG_PORT."
}

stop_cluster() {
  if pg_running; then
    as_pg "$PGBIN/pg_ctl" -D "$PGDATA_DIR" -m fast -w stop >/dev/null
    say "Stopped Postgres."
  fi
}

db_exists() { [ "$(PSQL -d postgres -At -v name="$1" <<<"select 1 from pg_database where datname = :'name'")" = "1" ]; }

# apply_schema <database>: the Supabase stand-in, then the app's schema, each as one transaction (the way the
# Supabase SQL editor runs a pasted script). Both files are read from disk every time, so a changed schema is picked
# up by simply running start.sh again.
apply_schema() {
  local db="$1"
  PSQL -d "$db" --single-transaction -f "$ROOT/tools/supabase_stub.sql"
  PSQL -d "$db" --single-transaction -f "$ROOT/supabase/schema.sql"
  # The stand-in makes "authenticator" without a password (it was written for a unix socket); PostgREST comes in over TCP.
  PSQL -d "$db" -v pw="$DEV_AUTHENTICATOR_PASSWORD" <<<"alter role authenticator with login password :'pw';"
}

# ---------------------------------------------------------------------------------------------------------------------
# PostgREST
# ---------------------------------------------------------------------------------------------------------------------
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi
}

# Sets POSTGREST_BIN, then checks that it starts on this machine (see check_postgrest_runs).
ensure_postgrest() {
  find_postgrest
  check_postgrest_runs
}

# A PostgREST that cannot start (on a Mac, the release download stops with "Abort trap: 6" because it needs PostgreSQL's
# client library where a Mac does not have it) would otherwise only show up as "PostgREST did not answer" after a wait.
check_postgrest_runs() {
  # In a subshell that does not hand itself over to PostgREST ("; exit"), so a crash does not also print "Aborted".
  if ("$POSTGREST_BIN" --version; exit $?) >/dev/null 2>&1; then
    return 0
  fi
  if [ "$(uname -s)" = "Darwin" ]; then
    die "PostgREST ($POSTGREST_BIN) does not start on this Mac. Install it with Homebrew, then run this again (no setting is needed afterwards):
  brew install postgrest"
  fi
  die "PostgREST ($POSTGREST_BIN) does not start on this machine. Install PostgREST yourself and set POSTGREST_BIN to it."
}

# Sets POSTGREST_BIN: the one you named; on a Mac, Homebrew's; otherwise the pinned release, downloaded into
# tools/dev-stack/.bin the first time.
find_postgrest() {
  if [ -n "${POSTGREST_BIN:-}" ]; then
    [ -x "$POSTGREST_BIN" ] || die "POSTGREST_BIN is set to $POSTGREST_BIN, which is not a program that can be run."
    return 0
  fi
  if [ "$(uname -s)" = "Darwin" ]; then
    # Homebrew's build links the client library it needs; the release download does not start on a Mac without it.
    local found
    for found in "$(command -v postgrest 2>/dev/null)" /opt/homebrew/bin/postgrest /usr/local/bin/postgrest; do
      if [ -n "$found" ] && [ -x "$found" ]; then
        POSTGREST_BIN="$found"
        return 0
      fi
    done
    die "PostgREST is not installed. On a Mac, install it with Homebrew, then run this again (no setting is needed afterwards):
  brew install postgrest"
  fi
  POSTGREST_BIN="$BIN/postgrest-$POSTGREST_VERSION/postgrest"
  [ -x "$POSTGREST_BIN" ] && return 0

  # Asset names as PostgREST publishes them. Only the Linux x86-64 one has been tried (and has a pinned checksum).
  local asset want_sha=""
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) asset="postgrest-$POSTGREST_VERSION-linux-static-x86-64.tar.xz"; want_sha="${POSTGREST_SHA256_LINUX_X86_64:-}" ;;
    Linux-aarch64|Linux-arm64) asset="postgrest-$POSTGREST_VERSION-ubuntu-aarch64.tar.xz" ;;
    Darwin-arm64) asset="postgrest-$POSTGREST_VERSION-macos-aarch64.tar.xz" ;;
    Darwin-x86_64) asset="postgrest-$POSTGREST_VERSION-macos-x86-64.tar.xz" ;;
    *) die "There is no PostgREST download for this kind of machine ($(uname -s) $(uname -m)). Install PostgREST yourself and set POSTGREST_BIN to it." ;;
  esac

  local work archive
  work="$(mktemp -d "$BIN/fetch.XXXXXX")"
  if [ -n "${POSTGREST_ARCHIVE:-}" ]; then
    [ -f "$POSTGREST_ARCHIVE" ] || die "POSTGREST_ARCHIVE is set to $POSTGREST_ARCHIVE, which is not a file."
    archive="$POSTGREST_ARCHIVE"
    say "Unpacking PostgREST $POSTGREST_VERSION from $archive"
  else
    archive="$work/$asset"
    local url="https://github.com/PostgREST/postgrest/releases/download/$POSTGREST_VERSION/$asset"
    say "Downloading PostgREST $POSTGREST_VERSION (about 4 MB) from $url"
    curl -fL --retry 2 -sS -o "$archive" "$url" \
      || { rm -rf "$work"; die "The download failed. Check the internet connection, or download $url yourself and set POSTGREST_ARCHIVE to the file."; }
  fi

  if [ -n "$want_sha" ]; then
    local got_sha
    got_sha="$(sha256_of "$archive")"
    if [ "$got_sha" != "$want_sha" ]; then
      rm -rf "$work"
      die "The PostgREST archive is not the file this stack was pinned to (sha256 $got_sha, expected $want_sha). Nothing was unpacked. If you changed POSTGREST_VERSION, update the checksum in dev.env as well."
    fi
  fi

  # The archive is a download: it is unpacked into a new empty folder of its own, and only if it holds exactly the
  # one file a PostgREST release holds.
  local listing
  listing="$(tar -tJf "$archive")" || { rm -rf "$work"; die "Could not read the PostgREST archive (tar and xz are needed)."; }
  if [ "$listing" != "postgrest" ]; then
    rm -rf "$work"
    die "The PostgREST archive does not hold what a release holds (expected the one file \"postgrest\"). Nothing was unpacked."
  fi
  mkdir "$work/unpacked"
  tar -xJf "$archive" -C "$work/unpacked" --no-same-owner # as root, tar would otherwise keep the owner named in the download
  mkdir -p "$BIN/postgrest-$POSTGREST_VERSION"
  mv "$work/unpacked/postgrest" "$POSTGREST_BIN"
  chmod 755 "$POSTGREST_BIN"
  rm -rf "$work"
  say "PostgREST $POSTGREST_VERSION is in $POSTGREST_BIN"
}

# start_postgrest <name> <port> <database>
# Settings follow a hosted Supabase project: the "public" schema only, anonymous requests run as "anon", role taken
# from the token's "role" claim, and at most 1000 rows per request (Supabase's default "Max rows").
start_postgrest() {
  local name="$1" port="$2" db="$3"
  if running_pid "$name" postgrest >/dev/null; then
    # already running: have it read the schema again, in case schema.sql changed
    PSQL -d "$db" -c "notify pgrst, 'reload schema'"
    return 0
  fi
  if port_open "$port"; then
    die "Port $port is already in use by something else, so PostgREST cannot start. Stop that program and try again."
  fi
  start_bg "$name" "$LOGS/$name.log" env \
    PGRST_DB_URI="postgres://authenticator:$DEV_AUTHENTICATOR_PASSWORD@127.0.0.1:$DEV_PG_PORT/$db" \
    PGRST_DB_SCHEMAS=public \
    PGRST_DB_ANON_ROLE=anon \
    PGRST_DB_MAX_ROWS=1000 \
    PGRST_DB_POOL=10 \
    PGRST_JWT_SECRET="$DEV_JWT_SECRET" \
    PGRST_SERVER_HOST=127.0.0.1 \
    PGRST_SERVER_PORT="$port" \
    PGRST_LOG_LEVEL=warn \
    "$POSTGREST_BIN"
  wait_for_http "http://127.0.0.1:$port/" 30 "PostgREST ($name)" "$LOGS/$name.log" || exit 1
  say "Started PostgREST on 127.0.0.1:$port (database $db)."
}
