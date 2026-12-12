#!/usr/bin/env bash
# Sends the Worker (running under "wrangler dev") a signed grow request, fires its cron, and shows
# where the sandbox ended up on the stand-in boat API. Start the two servers first:
#
#   node scripts/fake-boat-server.ts
#   cd worker && printf 'BOAT_API_KEY=boat_test_0123456789abcdefSECRETKEY\nTHESEUS_SECRET=dev-secret\nBOAT_API_BASE=http://127.0.0.1:8790/api/v1\n' > .dev.vars \
#     && npx wrangler dev --test-scheduled --port 8787
#   bash scripts/try-worker.sh
set -euo pipefail
cd "$(dirname "$0")/.."
WORKER=${WORKER:-http://127.0.0.1:8787}
BOAT=${BOAT:-http://127.0.0.1:8790/api/v1}
KEY=boat_test_0123456789abcdefSECRETKEY
size() { curl -sS "$BOAT/sandboxes/bx_demo0001" -H "Authorization: Bearer $KEY" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const b=JSON.parse(s).sandbox;console.log(b.state+" on "+b.type)})'; }

echo "health:          $(curl -sS "$WORKER/health")"
echo "before:          $(size)"
BODY='{"v":1,"id":"req_'$(date +%s)'","sandboxId":"bx_demo0001","direction":"grow","reason":"oom_kill","urgent":true,"at":'$(date +%s000)'}'
HEADERS=$(node -e 'import("./src/protocol.ts").then(async (p) => { const h = await p.signBody(await p.deriveSecret("dev-secret", "bx_demo0001"), process.argv[1]); console.log(Object.entries(h).map(([k, v]) => k + ": " + v).join("\n")); })' "$BODY")
ARGS=()
while IFS= read -r line; do ARGS+=(-H "$line"); done <<< "$HEADERS"
echo "unsigned request: $(curl -sS -X POST "$WORKER/request" -d "$BODY")"
echo "signed request:   $(curl -sS -X POST "$WORKER/request" "${ARGS[@]}" -d "$BODY")"
for i in 1 2 3 4 5 6; do
  sleep 2
  NOW=$(size)
  echo "after $((i * 2)) s:       $NOW"
  [ "$NOW" = "ready on default" ] && break
  # What the cron does every minute, fired by hand.
  curl -sS "$WORKER/__scheduled?cron=*+*+*+*+*" >/dev/null || true
done
echo "same request again: $(curl -sS -X POST "$WORKER/request" "${ARGS[@]}" -d "$BODY")"
