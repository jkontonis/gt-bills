# Finds the folder holding PostgreSQL's programs (initdb, pg_ctl, psql, pg_dump). Source it; do not run it.
# Used by tools/check-schema.sh and tools/dev-stack/lib.sh.
#
# find_pgbin prints the folder, or nothing when none is found. It looks, in this order, at:
#   1. PGBIN, when it is set (a folder you chose wins over everything else)
#   2. /usr/lib/postgresql/16/bin, where Debian and Ubuntu put PostgreSQL 16
#   3. Homebrew's postgresql@16 (brew install postgresql@16), found with brew or at its usual place
#      on an Apple-silicon or Intel Mac, so a new Terminal window needs no PGBIN
#   4. Postgres.app's version 16
#   5. pg_config --bindir, then wherever initdb is on the PATH
find_pgbin() {
  local dir
  if [ -n "${PGBIN:-}" ]; then
    printf '%s\n' "$PGBIN"
    return 0
  fi
  local candidates=(/usr/lib/postgresql/16/bin)
  if command -v brew >/dev/null 2>&1; then
    dir="$(brew --prefix postgresql@16 2>/dev/null)" && [ -n "$dir" ] && candidates+=("$dir/bin")
  fi
  candidates+=(
    /opt/homebrew/opt/postgresql@16/bin
    /usr/local/opt/postgresql@16/bin
    /Applications/Postgres.app/Contents/Versions/16/bin
  )
  if command -v pg_config >/dev/null 2>&1; then
    dir="$(pg_config --bindir 2>/dev/null)" && [ -n "$dir" ] && candidates+=("$dir")
  fi
  if command -v initdb >/dev/null 2>&1; then
    candidates+=("$(dirname "$(command -v initdb)")")
  fi
  for dir in "${candidates[@]}"; do
    if [ -x "$dir/initdb" ]; then
      printf '%s\n' "$dir"
      return 0
    fi
  done
  return 0
}

# What to tell someone who has no PostgreSQL the scripts can find.
pgbin_missing_hint() {
  if [ "$(uname -s)" = "Darwin" ]; then
    printf 'On a Mac, install it with Homebrew: brew install postgresql@16\n'
  else
    printf 'Install PostgreSQL 16 (on Debian or Ubuntu: apt-get install postgresql-16).\n'
  fi
  printf 'Or set PGBIN to the folder that holds initdb, pg_ctl and psql.\n'
}
