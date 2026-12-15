# The browser run's output folder (E2E_OUT): checked, then emptied of what an earlier run left, before anything is
# written to it. Sourced by tools/e2e/run.sh; tests/tools/e2e-out-folder.test.ts runs it against folders of its own.
#
#   prepare_out <folder> <project root> <the caller's working folder>
#
# On success it prints the folder as a full path (a relative one is taken from the caller's working folder) and leaves
# it holding a marker file and empty shots/ and logs/ folders. It refuses (prints why on stderr, returns 2, deletes and
# writes nothing) when the folder:
#   - is inside the project (a write there makes a running next dev rebuild), or holds the project;
#   - is not a folder;
#   - already holds anything, unless an earlier run made it (the marker file says so, or for a run from before the
#     marker, only a run's own entries are there): E2E_OUT=$HOME or /tmp is refused instead of wiped.
# Even in a folder an earlier run made, only what a run writes is deleted (the entries in E2E_OUT_ENTRIES and the
# hydration-* copies), so anything a person put there beside them stays.

E2E_OUT_MARKER=".gt-bills-e2e-out"
E2E_OUT_ENTRIES="shots logs fixtures photos"

# A run from before the marker file: it wrote logs/fixtures.log first, and nothing but a run's own entries is there.
made_by_an_older_run() {
  local out="$1" f name known entry
  [ -f "$out/logs/fixtures.log" ] || return 1
  for f in "$out"/* "$out"/.[!.]* "$out"/..?*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    name="${f##*/}"
    case "$name" in hydration-*) continue ;; esac
    known=0
    for entry in $E2E_OUT_ENTRIES; do [ "$name" = "$entry" ] && known=1; done
    [ "$known" = 1 ] || return 1
  done
  return 0
}

prepare_out() {
  local given="$1" root="$2" from="$3" out entry f listing trimmed
  if [ -z "$given" ]; then echo "E2E_OUT is empty" >&2; return 2; fi
  # a full path with no "." or ".." parts, so that the checks below compare like with like
  out="$(cd "$from" && node -e 'process.stdout.write(require("path").resolve(process.argv[1]))' "$given")" || return 2
  root="$(node -e 'process.stdout.write(require("path").resolve(process.argv[1]))' "$root")" || return 2
  case "$out/" in "$root"/*) echo "E2E_OUT must be outside the project (a write inside it makes a running next dev rebuild): $out" >&2; return 2 ;; esac
  trimmed="${out%/}" # "/" becomes "", so that the pattern below is "/*"
  case "$root/" in "$trimmed"/*) echo "E2E_OUT must not be a folder that holds the project: $out" >&2; return 2 ;; esac
  if [ -e "$out" ] || [ -L "$out" ]; then
    if [ ! -d "$out" ]; then echo "E2E_OUT is not a folder: $out" >&2; return 2; fi
    listing="$(ls -A "$out")" || { echo "Cannot look inside E2E_OUT: $out" >&2; return 2; }
    if [ ! -f "$out/$E2E_OUT_MARKER" ] && [ -n "$listing" ] && ! made_by_an_older_run "$out"; then
      echo "E2E_OUT already holds files that this script did not write, and each run empties it: $out. Choose a new or empty folder." >&2
      return 2
    fi
  fi
  mkdir -p "$out" || return 2
  : >"$out/$E2E_OUT_MARKER" || return 2
  for entry in $E2E_OUT_ENTRIES; do rm -rf "${out:?}/$entry"; done
  for f in "$out"/hydration-*; do
    if [ -f "$f" ]; then rm -f "$f"; fi
  done
  mkdir -p "$out/shots" "$out/logs" || return 2
  printf '%s\n' "$out"
}
