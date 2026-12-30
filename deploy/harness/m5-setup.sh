#!/usr/bin/env bash
# M5 live-smoke SETUP (plan Task 4). Reversible.
#
#   1. Build the TS packages (dist/) + the Rust wechat-bridge binary.
#   2. Generate registration-{wechat,wecom,dingtalk}.yaml (0600) via each bridge's
#      own --generate-registration (tokens minted locally; urls point at :9001/2/3).
#   3. BACK UP /home/robot/synapse-data/homeserver.yaml -> homeserver.yaml.m5bak,
#      then rebuild the live config from the pristine backup + an
#      `app_service_config_files:` block (idempotent across re-runs).
#   4. systemctl --user restart dsh-synapse; wait for readiness; verify it loaded.
#
# Teardown (m5-teardown.sh) restores the backup and removes the generated files.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO"
SYNAPSE_DIR="$REPO/deploy/synapse"
HS_CONFIG="${M5_HS_CONFIG:-/home/robot/synapse-data/homeserver.yaml}"
HS_URL="${HOMESERVER_URL:-http://127.0.0.1:8008}"
WX_BIN="$REPO/target/debug/matrix-china-wechat"

echo "== [1/4] Build (pnpm -r build + cargo build) =="
pnpm -r build
cargo build -p matrix-china-wechat

echo "== [2/4] Generate appservice registrations (0600) =="
mkdir -p "$SYNAPSE_DIR"
node "$REPO/packages/wecom/dist/main.js"    --generate-registration --port 9002 > "$SYNAPSE_DIR/registration-wecom.yaml"
node "$REPO/packages/dingtalk/dist/main.js" --generate-registration --port 9003 > "$SYNAPSE_DIR/registration-dingtalk.yaml"
WECHAT_BIND_ADDR=127.0.0.1:9001 "$WX_BIN" --generate-registration "$SYNAPSE_DIR/registration-wechat.yaml"
chmod 0600 "$SYNAPSE_DIR"/registration-wecom.yaml "$SYNAPSE_DIR"/registration-dingtalk.yaml "$SYNAPSE_DIR"/registration-wechat.yaml
for f in wecom dingtalk wechat; do
  if ! grep -q 'as_token' "$SYNAPSE_DIR/registration-$f.yaml"; then
    echo "ERROR: registration-$f.yaml looks empty/invalid:"; cat "$SYNAPSE_DIR/registration-$f.yaml"; exit 1
  fi
done
echo "  generated:"; ls -l "$SYNAPSE_DIR"/registration-*.yaml

echo "== [3/4] Back up + edit homeserver.yaml =="
if [[ ! -f "$HS_CONFIG" ]]; then echo "ERROR: $HS_CONFIG not found"; exit 1; fi
if [[ ! -f "$HS_CONFIG.m5bak" ]]; then
  cp -p "$HS_CONFIG" "$HS_CONFIG.m5bak"
  echo "  backed up -> $HS_CONFIG.m5bak"
else
  echo "  backup already exists (keeping pristine original): $HS_CONFIG.m5bak"
fi
if grep -q 'app_service_config_files' "$HS_CONFIG.m5bak"; then
  echo "ERROR: pristine config already defines app_service_config_files;"
  echo "       merge the 3 registration paths manually. Aborting (no change made)."
  exit 1
fi
# Rebuild the live config from the pristine backup + our block (idempotent).
cp -p "$HS_CONFIG.m5bak" "$HS_CONFIG"
cat >> "$HS_CONFIG" <<EOF

# --- M5 live-smoke appservices (added by deploy/harness/m5-setup.sh; removed by m5-teardown.sh) ---
app_service_config_files:
  - $SYNAPSE_DIR/registration-wechat.yaml
  - $SYNAPSE_DIR/registration-wecom.yaml
  - $SYNAPSE_DIR/registration-dingtalk.yaml
EOF
echo "  appended app_service_config_files block."

echo "== [4/4] Restart Synapse + wait =="
systemctl --user restart dsh-synapse.service
sleep 2
if ! systemctl --user is-active --quiet dsh-synapse.service; then
  echo "ERROR: dsh-synapse failed to start after config edit. Restoring backup."
  journalctl --user -u dsh-synapse.service -n 30 --no-pager || true
  cp -p "$HS_CONFIG.m5bak" "$HS_CONFIG"
  systemctl --user restart dsh-synapse.service || true
  exit 1
fi
HOMESERVER_URL="$HS_URL" "$REPO/deploy/scripts/wait-for-synapse.sh" || true
echo -n "  /_matrix/client/versions -> "; curl -s -o /dev/null -w '%{http_code}\n' "$HS_URL/_matrix/client/versions"

echo
echo "SETUP complete. Next:"
echo "  1) provide an admin token:  echo -n '<token>' > deploy/harness/.admin-token   (or export SYNAPSE_ADMIN_TOKEN)"
echo "  2) run the smoke:           deploy/harness/m5-smoke.sh"
echo "  3) restore production:      deploy/harness/m5-teardown.sh"
