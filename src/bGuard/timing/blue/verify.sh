#!/bin/sh
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
work=$(mktemp -d "$here/.proof.XXXXXXXX")
trap 'rm -rf "$work"' EXIT HUP INT TERM
export TMPDIR="$work" CLANG_MODULE_CACHE_PATH="$work/.modules" PYTHONDONTWRITEBYTECODE=1
cd "$work"
node "$here/law.mjs" >law.txt
printf '%s  law.txt\n' 60568701626af8e67ac15ebb22022c563a734e10a4576455f03b47701d3de593 | shasum -a 256 -c -
c++ -O3 -std=c++20 -UNDEBUG "$here/probe.cpp" -o probe
./probe >probes
python3 "$here/oracle.py" probes
c++ -O3 -std=c++20 -UNDEBUG "$here/mini.cpp" -o mini
python3 "$here/mini.py" --emit >mini-forecast
./mini <mini-forecast >mini-out
python3 "$here/mini.py" mini-out
c++ -O3 -std=c++20 -UNDEBUG "$here/verify.cpp" -o verify
./verify >grid
python3 "$here/summarize.py" grid thresholds.ts
cmp thresholds.ts "$here/thresholds.ts"
node "$here/test.mjs" grid
