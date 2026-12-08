#!/bin/sh
# The deny-all check (`bun run egress [run-dir]`): the scenario under the observer, in a user + network namespace of
# its own (`unshare -rn`, no root needed). Records go to the run directory (a new temporary one by default).
# EGRESS_IDLE_SECONDS sets the idle phase (330 s by default), IMPACTD_BIN a compiled binary to check.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
run=${1:-$(mktemp -d "${TMPDIR:-/tmp}/impactd-egress-XXXXXX")}
bun=$(command -v bun)
echo "egress: records in $run"
exec unshare -rn python3 -I "$here/observe.py" "$run" --selftest "$bun" "$here/selftest.ts" -- "$bun" "$here/scenario.ts"
