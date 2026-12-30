#!/usr/bin/env bash
# M5 live-smoke TEARDOWN (plan Task 4). Restores production Synapse + cleans up.
#
#   1. Stop any bridge processes (systemd units + lingering :9001/2/3 listeners).
#   2. Admin-API cleanup of the test ghosts / rooms / users recorded by smoke.ts
#      (deploy/harness/cleanup.ts) — only when an admin token is available; else it
#      prints the residual ids for manual removal.
#   3. RESTORE /home/robot/synapse-data/homeserver.yaml from the .m5bak backup,
#      restart dsh-synapse, wait for readiness, then drop the backup.
#   4. Remove the generated registration files + harness state dir (secrets hygiene).
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO"
SYNAPSE_DIR="$REPO/deploy/synapse"
HARNESS="$REPO/deploy/harness"
HS_CONFIG="${M5_HS_CONFIG:-/home/robot/synapse-data/homeserver.yaml}"
HS_URL="${HOMESERVER_URL:-http://127.0.0.1:8008}"

echo "== [1/4] Stop bridges =="
"$REPO/deploy/scripts/stop.sh" || true
pkill -f 'target/debug/matrix-china-wechat' 2>/dev/null || true
pkill -f 'deploy/harness/smoke.ts' 2>/dev/null || true

echo "== [2/4] Admin cleanup of test ghosts/rooms/users =="
node "$HARNESS/cleanup.ts" || echo "  (cleanup reported an error; continuing)"

echo "== [3/4] Restore homeserver.yaml + restart Synapse =="
if [[ -f "$HS_CONFIG.m5bak" ]]; then
  cp -p "$HS_CONFIG.m5bak" "$HS_CONFIG"
  rm -f "$HS_CONFIG.m5bak"
  systemctl --user restart dsh-synapse.service
  sleep 2
  if systemctl --user is-active --quiet dsh-synapse.service; then
    echo "  restored + dsh-synapse active."
  else
    echo "  WARNING: dsh-synapse not active after restore — inspect manually."
    journalctl --user -u dsh-synapse.service -n 20 --no-pager || true
  fi
  HOMESERVER_URL="$HS_URL" "$REPO/deploy/scripts/wait-for-synapse.sh" || true
  echo -n "  /_matrix/client/versions -> "; curl -s -o /dev/null -w '%{http_code}\n' "$HS_URL/_matrix/client/versions"
  if grep -q 'app_service_config_files' "$HS_CONFIG"; then
    echo "  WARNING: app_service_config_files still present in $HS_CONFIG"
  else
    echo "  confirmed: no app_service_config_files in restored config."
  fi
else
  echo "  no backup found at $HS_CONFIG.m5bak — leaving config untouched."
fi

echo "== [4/4] Remove generated registrations + state =="
rm -f "$SYNAPSE_DIR"/registration-wecom.yaml "$SYNAPSE_DIR"/registration-dingtalk.yaml "$SYNAPSE_DIR"/registration-wechat.yaml
rm -rf "$HARNESS/state"
echo "  removed registrations + state dir (kept .admin-token if present)."

echo
echo "TEARDOWN complete. Production Synapse config restored."
