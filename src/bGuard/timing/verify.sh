#!/bin/sh
set -eu
cd "$(dirname "$0")"
export BASE="$(cd ../../.. && pwd -P)"
export PYTHONDONTWRITEBYTECODE=1
node generate.mjs --check
node --test --test-concurrency=1 stoppingUpper.test.mjs
cd yellow
tmp=$(mktemp -d "${TMPDIR:-.}/verify-timing.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
export CLANG_MODULE_CACHE_PATH="$tmp/cache"
node model.mjs "$tmp"
cmp model.ts "$tmp/model.ts"
cmp stop.tsv "$tmp/stop.tsv"
python3 audit.py "$tmp" pins
node audit-stop.mjs "$tmp"
"${CXX:-c++}" -std=c++20 -O3 -UNDEBUG audit.cpp -o "$tmp/audit"
"$tmp/audit" "$tmp" >"$tmp/probes"
python3 audit.py "$tmp" probe
"${CXX:-c++}" -std=c++20 -O3 -UNDEBUG audit-tight.cpp -o "$tmp/audit-tight"
"$tmp/audit-tight" "$tmp" >"$tmp/probes-tight"
node audit-tight.mjs "$tmp"
"${CXX:-c++}" -std=c++20 -O3 -UNDEBUG proof.cpp -o "$tmp/proof"
"$tmp/proof" "$tmp" >"$tmp/margins.tsv"
python3 audit.py "$tmp" export
cmp yellowByPieces.ts "$tmp/yellowByPieces.ts"
cmp margins.tsv "$tmp/margins.tsv"
node pack.mjs "$tmp"
cmp yellowBands.ts "$tmp/yellowBands.ts"
printf '%s\n' 'All regenerated tables match.'
