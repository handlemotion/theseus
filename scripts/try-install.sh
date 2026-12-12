#!/usr/bin/env bash
# Installs the agent on this machine in dry-run mode, uses the in-sandbox commands, and removes it
# again. Meant for a boat sandbox you do not mind touching: it writes a systemd unit.
#
#   npm run build && bash scripts/try-install.sh
set -euo pipefail
cd "$(dirname "$0")/.."
CONFIG=$(printf '{"sandboxId":"%s","policy":{"dryRun":true,"shrink":{"afterIdleMin":1}}}' "${BOAT_ID:-bx_local0001}" | base64 -w0)
sudo env "PATH=$PATH" THESEUS_CONFIG_B64="$CONFIG" node dist/theseus.mjs setup
trap 'sudo theseus setup --remove' EXIT
sleep 5
PID=$(systemctl show theseus -p MainPID --value)
echo "== the service: $(systemctl is-active theseus), $(grep VmRSS /proc/$PID/status | tr -s '\t ' ' '), oom_score_adj $(cat /proc/$PID/oom_score_adj), $(systemctl show theseus -p MemoryMin)"
echo "== theseus status"; theseus status
echo "== theseus hold 5, then status"; theseus hold 5; sleep 3; theseus status | grep -E "hold|shrink"; theseus release
echo "== theseus run (big enough already, runs here)"; theseus run -- sh -c 'echo "hello from a tracked job"; exit 3' || echo "   exit code $?"
echo "== theseus run --min-gb 64 (no boat size is that big)"; theseus run --min-gb 64 -- true || echo "   exit code $?"
echo "== theseus run --min-gb 12 (needs large; this sandbox may only grow to default)"; theseus run --min-gb 12 -- true || echo "   exit code $?"
sleep 5
echo "== theseus jobs"; theseus jobs
echo "== theseus grow (the agent is in dry-run mode)"; theseus grow
sudo sh -c 'rm -f /var/lib/theseus/jobs/job_*'
echo "== waiting 65 s for the idle rule"; sleep 65
sudo journalctl -u theseus -n 6 --no-pager -o cat
