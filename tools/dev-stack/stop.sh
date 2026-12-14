#!/usr/bin/env bash
# Stops everything start.sh (and test-repo.sh) started, and nothing else. The database and the stored files stay
# where they are; start.sh brings the same data back.
#
#   tools/dev-stack/stop.sh
set -euo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

check_tools
mkdir -p "$RUN"
stop_bg gateway gateway.mjs
stop_bg fake-anthropic fake-anthropic.mjs
stop_bg postgrest postgrest
stop_bg postgrest-test postgrest
stop_cluster
say "The local stack is stopped."
