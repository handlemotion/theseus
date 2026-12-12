#!/usr/bin/env bash
# Records the pressure traces in test/traces from real kernel data. Each run puts scripts/hog.mjs
# in its own memory-limited cgroup (so the machine itself is never at risk) and samples that
# cgroup's pressure, memory and OOM counters twice a second. Needs root for systemd-run.
#
#   npm run build && sudo bash scripts/record-traces.sh
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=test/traces
THESEUS="node dist/theseus.mjs"
NODE=$(command -v node)
mkdir -p "$OUT"

record() { # name memoryMax swapMax hog-args...
  local name=$1 max=$2 swap=$3; shift 3
  local cg="/sys/fs/cgroup/theseus-trace-$name-$$"
  echo "== $name (memory.max $max, swap.max $swap): hog $*"
  mkdir "$cg"
  echo "$max" > "$cg/memory.max"
  echo "$swap" > "$cg/memory.swap.max"
  ( echo "$BASHPID" > "$cg/cgroup.procs"; exec "$NODE" --expose-gc scripts/hog.mjs "$@" >/dev/null 2>&1 ) &
  local hog=$!
  $THESEUS record --interval 0.5 --cgroup "$cg" --out "$OUT/$name.jsonl" &
  local rec=$!
  # The machine's own view of the same seconds, for the "a container thrashes, the machine is fine" case.
  $THESEUS record --interval 0.5 --out "$OUT/$name.machine.jsonl" &
  local machine=$!
  wait "$hog" 2>/dev/null || true
  sleep 4 # keep sampling after the hog is gone, so the kill itself is in the trace
  kill "$rec" "$machine" 2>/dev/null || true
  wait "$rec" "$machine" 2>/dev/null || true
  rmdir "$cg"
  echo "   $(wc -l < "$OUT/$name.jsonl") samples, oom kills: $(tail -1 "$OUT/$name.jsonl" | sed 's/.*"oomKills":\([0-9]*\).*/\1/')"
}

# 1. A process grows until the kernel kills it: 50 MB/s into 1 GB of RAM plus 256 MB of swap.
record oom-ramp 1G 256M --rate 50 --max 4000 --hold 5
# 2. The same with no swap at all, and faster: the steepest case.
record oom-fast-noswap 1G 0 --rate 150 --max 4000 --hold 5
# 3. Climbs to about 93% and stays there. No kill, but no room left either.
record plateau-93 1G 0 --rate 60 --max 880 --hold 30
# 4. Build-like bursts to about 60% of the limit, three times. Should never trigger anything.
record sawtooth-60 1G 256M --rate 80 --max 560 --hold 6 --sawtooth --cycles 3
rm -f "$OUT"/plateau-93.machine.jsonl "$OUT"/sawtooth-60.machine.jsonl "$OUT"/oom-fast-noswap.machine.jsonl

# 5. This machine, left alone for 90 s: the "idle after the work is done" case.
echo "== idle-machine: 90 s of the machine at rest"
$THESEUS record --interval 1 --seconds 90 --out "$OUT/idle-machine.jsonl"
echo done
