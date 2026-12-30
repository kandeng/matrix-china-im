#!/usr/bin/env bash
# M5 live-smoke RUNNER (plan Task 4). Assumes m5-setup.sh already ran.
#
#   - Starts the Rust wechat-bridge binary detached on :9001 (tokens grepped from
#     registration-wechat.yaml; personal-WeChat gate stays OFF), so the smoke can
#     exercise its transaction receiver over HTTP.
#   - Runs deploy/harness/smoke.ts (Node 24 type-stripping): the WeCom + DingTalk
#     runtimes boot IN-PROCESS on :9002/:9003 with the REAL bot-sdk live client +
#     FAKE transports, and drive the full M5 acceptance set against Synapse :8008.
#   - Always kills the wechat binary; exits with the smoke driver's exit code.
#
# Admin token: export SYNAPSE_ADMIN_TOKEN or write deploy/harness/.admin-token.
# Without it, the outbound / MXC-download / cleanup steps are SKIPPED (not failed).
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO"
SYNAPSE_DIR="$REPO/deploy/synapse"
HARNESS="$REPO/deploy/harness"
WX_BIN="$REPO/target/debug/matrix-china-wechat"
WX_REG="$SYNAPSE_DIR/registration-wechat.yaml"

if [[ ! -f "$WX_REG" ]]; then
  echo "ERROR: $WX_REG missing — run deploy/harness/m5-setup.sh first."; exit 1
fi

yaml_token() { grep -E "^$1:" "$2" | head -1 | sed -E 's/^[^:]+:[[:space:]]*"?([^"]*)"?[[:space:]]*$/\1/'; }
WX_HS="$(yaml_token hs_token "$WX_REG")"
WX_AS="$(yaml_token as_token "$WX_REG")"
if [[ -z "$WX_HS" || -z "$WX_AS" ]]; then echo "ERROR: could not parse wechat tokens"; exit 1; fi

echo "== Starting Rust wechat-bridge on :9001 (personal-WeChat gate OFF) =="
mkdir -p "$HARNESS/state/wechat"
WECHAT_HS_TOKEN="$WX_HS" \
WECHAT_AS_TOKEN="$WX_AS" \
WECHAT_HOMESERVER="localhost" \
WECHAT_BIND_ADDR="127.0.0.1:9001" \
WECHAT_STATE_DIR="$HARNESS/state/wechat" \
  "$WX_BIN" > "$HARNESS/state/wechat.log" 2>&1 &
WX_PID=$!

cleanup() {
  if kill -0 "$WX_PID" 2>/dev/null; then
    echo "== Stopping wechat-bridge (pid $WX_PID) =="
    kill "$WX_PID" 2>/dev/null || true
    wait "$WX_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

# Wait for :9001 to respond. NOTE: with the personal-WeChat gate OFF the honest
# /health posture is `stalled` → 503 (see main.rs health()), so ANY HTTP status
# (not just 2xx) means the receiver is up. Do not use curl -f here.
for _ in $(seq 1 40); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:9001/health" 2>/dev/null || echo 000)"
  if [[ "$code" != "000" ]]; then break; fi
  sleep 0.25
done
echo "  wechat /health -> ${code:-000} (503 = gated-off honest posture, bridge up)"

echo "== Running M5 live smoke driver =="
node "$HARNESS/smoke.ts"
CODE=$?

exit "$CODE"
