#!/bin/sh
# Run every suite a release needs and keep the logs under the tree's fingerprint (Prompt XXXV; docs/RELEASE.md).
#
#   sh tools/release/verify.sh [unit] [e2e] [e2e-prod] [records] [bench]     (no argument: all of them, in that order)
#
# Each log ends with "exit <status>". tools/release/gates.mjs reads them only for the fingerprint they were written under, so a later change to
# the code makes them not count. Long: the unit suite and the per-fixture records each take tens of minutes here.
set -u
cd "$(dirname "$0")/../.."
fp=$(node -e 'import("./tools/release/lib.mjs").then((m) => console.log(m.fingerprint()))')
dir=".release/logs/$fp"
mkdir -p "$dir"
want="${*:-unit e2e e2e-prod records bench}"
run() { name="$1"; shift; echo "[$fp] $name: $*"; { "$@"; echo "exit $?"; } > "$dir/$name.log" 2>&1; tail -n 1 "$dir/$name.log"; }
for s in $want; do
  case "$s" in
    unit) run unit npm test ;;
    e2e) run e2e npm run test:e2e ;;
    e2e-prod) node tools/release/build.mjs --quiet && run e2e-prod env QS_E2E_SITE_ROOT=.release/site node --test --test-concurrency=1 tests/e2e/ui.e2e.mjs ;;
    records) run records node tools/regress/records.mjs --check ;;
    bench) run bench node tools/compare/bench.mjs --check ;;
    *) echo "unknown suite $s"; exit 2 ;;
  esac
done
now=$(node -e 'import("./tools/release/lib.mjs").then((m) => console.log(m.fingerprint()))')
[ "$now" = "$fp" ] || echo "WARNING: the tree changed while the suites ran ($fp -> $now); these logs will not count."
