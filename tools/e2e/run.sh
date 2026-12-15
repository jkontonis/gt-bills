#!/usr/bin/env bash
# The browser run: G&T Bills worked through in Chromium the way office staff use it, from a cold start.
#
#   tools/e2e/run.sh                 everything below, then every scenario in tools/e2e/scenarios, in name order
#   tools/e2e/run.sh A3 A4           only the scenarios whose names start with these (the earlier ones they lean on
#                                    still run first: see main.mjs)
#   npm run e2e                      the same as tools/e2e/run.sh
#
# What it does, on ports of its own (tools/e2e/e2e.env), so a development stack on the usual ports can stay up:
#   1. writes the sample documents dated today (make-fixtures.mjs --date <today in Melbourne> --out <run folder>), so
#      no check depends on the day it runs, and points the fake reader at them
#   2. a fresh local stack (tools/dev-stack/reset.sh --hard: a new database cluster in its own data folder)
#   3. the pretend Reckon, with an empty company file
#   4. next build, then next start (a production build), pointed at the three of them
#   5. node tools/e2e/main.mjs: one line per check, PASS or FAIL with the reason
#   6. stops everything it started, whatever happened, and exits non-zero if any check failed
#
# Needs: what the local stack needs (tools/dev-stack/README.md), and Playwright with Chromium (require('playwright')).
# It builds into .next, as `npm run build` does. `npm run dev` may be left running in this folder: since Next 16 it keeps
# its own files in .next/dev, which a build leaves alone (but see E2E_NEXT_DEV).
#
# Optional settings (environment variables):
#   E2E_DATA        the stack's data folder (default /var/tmp/gt-bills-dev-e2e as root, else
#                   ~/.local/state/gt-bills-dev-e2e). Wiped at the start of every run.
#   E2E_OUT         logs, screenshots and the dated sample documents (default <E2E_DATA>-out). A new or empty folder
#                   outside the project, or one an earlier run made: each run deletes what the last one wrote there
#                   (tools/e2e/out-folder.sh), and a folder that holds anything else is refused.
#   E2E_SKIP_BUILD  1: use the build already in .next. Only safe when the last build was made by this script and no
#                   source has changed since.
#   E2E_HEADED      1: show the browser (needs a display).
#   E2E_NEXT_DEV    1: run the app with next dev instead of a production build, to get React's full error messages
#                   (a hydration error then says which element differed). Slower, and timings differ from production.
#                   next dev keeps its files in .next/dev and leaves the production build in .next as it was. Next lets
#                   only one next dev run in a folder, so stop `npm run dev` first ("Another next dev server is already
#                   running" in the app's log).
#   E2E_KEEP        1: leave the stack, the pretend Reckon and the app running after the scenarios, with what they
#                   left behind, until this script is stopped (Ctrl+C, or a TERM signal to it). For looking at the
#                   screens by hand, or for running one scenario again with
#                   `node tools/e2e/main.mjs --only B3` (run.sh prints the settings that needs).
set -euo pipefail

E2E_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$E2E_DIR/../.." && pwd)"
CALLED_FROM="$PWD"
cd "$ROOT"
# shellcheck source=tools/e2e/out-folder.sh
. "$E2E_DIR/out-folder.sh"

export DEV_STACK_ENV="$E2E_DIR/e2e.env"
if [ -z "${E2E_DATA:-}" ]; then
  if [ "$(id -u)" -eq 0 ]; then E2E_DATA=/var/tmp/gt-bills-dev-e2e; else E2E_DATA="${XDG_STATE_HOME:-$HOME/.local/state}/gt-bills-dev-e2e"; fi
fi
# reset.sh --hard only deletes a folder whose name says it belongs to the stack
case "$E2E_DATA" in
  */gt-bills-dev*) ;;
  *) echo "E2E_DATA must be a folder named gt-bills-dev-<something> (reset.sh --hard wipes it), not $E2E_DATA" >&2; exit 2 ;;
esac
export DEV_STACK_DATA="$E2E_DATA"
OUT="${E2E_OUT:-$E2E_DATA-out}"

set -a
# shellcheck disable=SC1090
. "$DEV_STACK_ENV"
set +a
APP_URL="http://localhost:$E2E_APP_PORT"
RECKON_URL="http://127.0.0.1:$E2E_RECKON_PORT"

port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for port in "$E2E_APP_PORT" "$E2E_RECKON_PORT"; do
  if port_open "$port"; then echo "Port $port is already in use. Stop whatever is on it (an earlier run that was cut off?) and run this again." >&2; exit 2; fi
done

# checked (never $HOME, /tmp, the project or a folder holding someone's files), then emptied of an earlier run's output
OUT="$(prepare_out "$OUT" "$ROOT" "$CALLED_FROM")" || exit 2
APP_PID=""
MOCK_PID=""

# stops one process this script started, with everything it started in turn (each was started in a group of its own)
stop_group() {
  local pid="$1" i
  [ -n "$pid" ] || return 0
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || return 0
  for ((i = 0; i < 50; i++)); do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.1
  done
  kill -KILL -- "-$pid" 2>/dev/null || true
}

cleanup() {
  local code=$?
  trap - EXIT INT TERM
  stop_group "$APP_PID"
  stop_group "$MOCK_PID"
  bash "$ROOT/tools/dev-stack/stop.sh" >>"$OUT/logs/stack.log" 2>&1 || echo "The local stack did not stop cleanly: see $OUT/logs/stack.log" >&2
  echo "Stopped everything this run started. Logs and screenshots: $OUT"
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

wait_http() { # <url> <seconds> <what> <log>
  local i
  for ((i = 0; i < $2 * 5; i++)); do
    [ "$(curl -s -o /dev/null -m 5 --noproxy '*' -w '%{http_code}' "$1" 2>/dev/null || true)" = "200" ] && return 0
    sleep 0.2
  done
  echo "$3 did not answer within $2 seconds. The end of its log ($4):" >&2
  tail -n 30 "$4" >&2 || true
  return 1
}

# --- 1. the sample documents, dated today ----------------------------------------------------------------------------
TODAY="$(TZ=Australia/Melbourne date +%F)"
node tools/dev-stack/make-fixtures.mjs --date "$TODAY" --out "$OUT/fixtures" >"$OUT/logs/fixtures.log"
export FAKE_ANTHROPIC_FIXTURES="$OUT/fixtures"
# a reading takes a second and a half, so "Reading" is on screen long enough to be seen, as it is with the real reader
export FAKE_ANTHROPIC_DELAY_MS="${FAKE_ANTHROPIC_DELAY_MS:-1500}"
export E2E_FIXTURES="$OUT/fixtures" E2E_OUT="$OUT"
echo "Sample documents dated around $TODAY in $OUT/fixtures"

# --- 2. a fresh stack --------------------------------------------------------------------------------------------------
echo "Starting a fresh local stack (data in $E2E_DATA)"
bash tools/dev-stack/reset.sh --hard >"$OUT/logs/stack.log" 2>&1 || { tail -n 30 "$OUT/logs/stack.log" >&2; exit 1; }

# --- 3. the pretend Reckon ---------------------------------------------------------------------------------------------
PORT="$E2E_RECKON_PORT" RECKON_REDIRECT_URI="$APP_URL/api/reckon/callback" \
  setsid "$ROOT/node_modules/.bin/tsx" tools/mock-reckon.ts >"$OUT/logs/mock-reckon.log" 2>&1 </dev/null &
MOCK_PID=$!
wait_http "$RECKON_URL/__mock/company" 30 "The pretend Reckon" "$OUT/logs/mock-reckon.log"

# --- 4. the app, as a production build ---------------------------------------------------------------------------------
# Everything from .env.local.example, then the addresses of this run's stack. Each is set here, on purpose: Next.js lets a
# variable already in the shell win over .env files, and this shell may hold the real Anthropic address.
app_env() {
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/.env.local.example"
  set +a
  export NEXT_PUBLIC_SUPABASE_URL="http://127.0.0.1:$DEV_GATEWAY_PORT"
  export ANTHROPIC_BASE_URL="http://127.0.0.1:$DEV_ANTHROPIC_PORT" ANTHROPIC_API_KEY=dev
  export RECKON_API_BASE="$RECKON_URL/RAH" RECKON_IDENTITY_BASE="$RECKON_URL" RECKON_REDIRECT_URI="$APP_URL/api/reckon/callback"
  export NEXT_TELEMETRY_DISABLED=1
}
if [ "${E2E_NEXT_DEV:-0}" = "1" ]; then
  echo "Running the app with next dev (E2E_NEXT_DEV=1)"
  (app_env; exec setsid "$ROOT/node_modules/.bin/next" dev -p "$E2E_APP_PORT") >"$OUT/logs/app.log" 2>&1 </dev/null &
else
  if [ "${E2E_SKIP_BUILD:-0}" = "1" ] && [ -f .next/BUILD_ID ]; then
    echo "Using the build already in .next (E2E_SKIP_BUILD=1)"
  else
    echo "Building the app (about a minute)"
    (app_env; "$ROOT/node_modules/.bin/next" build) >"$OUT/logs/build.log" 2>&1 || { tail -n 40 "$OUT/logs/build.log" >&2; exit 1; }
  fi
  (app_env; exec setsid "$ROOT/node_modules/.bin/next" start -p "$E2E_APP_PORT") >"$OUT/logs/app.log" 2>&1 </dev/null &
fi
APP_PID=$!
wait_http "$APP_URL/login" 60 "The app" "$OUT/logs/app.log"

# --- 5. the scenarios --------------------------------------------------------------------------------------------------
export E2E_APP_URL="$APP_URL" E2E_RECKON_URL="$RECKON_URL"
set +e
node "$E2E_DIR/main.mjs" "$@"
RESULT=$?
set -e
if [ "${E2E_KEEP:-0}" = "1" ]; then
  echo "E2E_KEEP=1: everything is still running (app $APP_URL, pretend Reckon $RECKON_URL). Stop this script to stop it all."
  echo "To run scenarios again against it: E2E_APP_URL=$APP_URL E2E_RECKON_URL=$RECKON_URL E2E_FIXTURES=$OUT/fixtures E2E_OUT=$OUT DEV_STACK_ENV=$DEV_STACK_ENV DEV_STACK_DATA=$DEV_STACK_DATA node tools/e2e/main.mjs --only <id>"
  while :; do sleep 5; done
fi
exit "$RESULT"
