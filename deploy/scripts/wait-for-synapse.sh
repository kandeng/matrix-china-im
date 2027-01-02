#!/usr/bin/env bash
# ExecStartPre gate (design.md I.2): wait for Synapse before starting the bridge.
# The bridge also retries in-process, so this is a best-effort readiness gate,
# not a hard dependency (never blocks startup forever).
set -euo pipefail
HS_URL="${HOMESERVER_URL:-http://127.0.0.1:8008}"
TRIES="${SYNAPSE_WAIT_TRIES:-30}"
DELAY="${SYNAPSE_WAIT_DELAY:-2}"
for i in $(seq 1 "$TRIES"); do
  if curl -fsS "${HS_URL}/health" >/dev/null 2>&1 \
     || curl -fsS "${HS_URL}/_matrix/client/versions" >/dev/null 2>&1; then
    echo "[wait-for-synapse] Synapse ready at ${HS_URL} (attempt ${i}/${TRIES})"
    exit 0
  fi
  echo "[wait-for-synapse] waiting for Synapse at ${HS_URL} (${i}/${TRIES})..."
  sleep "$DELAY"
done
echo "[wait-for-synapse] Synapse not ready after ${TRIES} tries; starting anyway (bridge retries in-process - I.2)"
exit 0
