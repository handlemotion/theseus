#!/usr/bin/env bash
# Runs the built CLI's hook runner by hand, in a throwaway root, against the two hooks that are
# easy to get wrong: one that leaves a server running with the output pipe open, and one that hangs.
#
#   npm run build && bash scripts/try-hooks.sh
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(mktemp -d)
export THESEUS_ROOT="$ROOT"
THESEUS="node dist/theseus.mjs"
mkdir -p "$ROOT/etc/theseus/hooks/checkpoint.d" "$ROOT/etc/theseus/hooks/resume.d" "$ROOT/var/lib/theseus"
echo '{"policy":{"timeouts":{"hookSec":2,"checkpointSec":20}}}' > "$ROOT/etc/theseus/config.json"

cat > "$ROOT/etc/theseus/hooks/checkpoint.d/10-hangs" <<'EOF'
#!/bin/sh
echo "checkpoint hook: about to hang, with a child"
sleep 300 &
sleep 300
EOF
cat > "$ROOT/etc/theseus/hooks/resume.d/10-server" <<'EOF'
#!/bin/sh
echo "resume hook: starting a server that keeps stdout open ($THESEUS_FROM -> $THESEUS_TO, resized=$THESEUS_RESIZED)"
sleep 120 &
echo $! > "$THESEUS_STATE_DIR/server.pid"
EOF
chmod +x "$ROOT"/etc/theseus/hooks/*/*

OP='{"opId":"op_try","direction":"grow","from":"small","to":"default","reason":"manual"}'
echo "== checkpoint: a hook that hangs past hookSec (2 s) with a child process"
START=$(date +%s.%N)
echo "$OP" | $THESEUS hook checkpoint
echo "   took $(echo "$(date +%s.%N) - $START" | bc) s; sleep processes left from the hook: $(pgrep -f 'sleep 300' | wc -l)"

echo "== resume: a hook that leaves a server holding the output pipe"
START=$(date +%s.%N)
echo '{"resized":true}' | $THESEUS hook resume
SERVER=$(cat "$ROOT/var/lib/theseus/server.pid")
echo "   took $(echo "$(date +%s.%N) - $START" | bc) s; the server it started is $(kill -0 "$SERVER" 2>/dev/null && echo still running || echo gone)"
kill "$SERVER" 2>/dev/null || true

echo "== resume again: nothing pending, so nothing runs"
echo '{}' | $THESEUS hook resume
rm -rf "$ROOT"
