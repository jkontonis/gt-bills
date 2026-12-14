#!/usr/bin/env bash
# Wipes the local database and the locally stored files, then starts the stack again with a fresh database:
# the schema, and the two seeded staff members, and nothing else.
#
#   tools/dev-stack/reset.sh           drop and rebuild the database, delete the stored files
#   tools/dev-stack/reset.sh --hard    delete the stack's whole data folder first (the Postgres cluster too)
set -euo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

HARD=0
for arg in "$@"; do
  case "$arg" in
    --hard) HARD=1 ;;
    -h|--help) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unknown option: $arg (try --help)" ;;
  esac
done

check_tools
mkdir -p "$RUN"
# whatever holds a connection to the database has to go first
stop_bg gateway gateway.mjs
stop_bg postgrest postgrest
stop_bg postgrest-test postgrest

if [ "$HARD" -eq 1 ]; then
  stop_bg fake-anthropic fake-anthropic.mjs
  stop_cluster
  case "$DATA" in
    */.data|*/gt-bills-dev*) rm -rf "$DATA" ;;
    *) die "Refusing to delete $DATA: it does not look like this stack's data folder. Delete it yourself if it is." ;;
  esac
  say "Deleted $DATA."
else
  make_dirs
  ensure_cluster
  PSQL -d postgres -c "drop database if exists \"$DEV_DB\" with (force)"
  say "Dropped the database \"$DEV_DB\"."
  # only ever the folder this stack made
  if [ -d "$STORAGE_DIR" ]; then
    rm -rf "${STORAGE_DIR:?}"/*
    say "Deleted the stored files."
  fi
fi

exec "$STACK_DIR/start.sh"
