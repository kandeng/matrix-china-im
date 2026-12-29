#!/usr/bin/env bash
# Safe stop (DESIGN.md I.5): stop the systemd user units, then sweep any lingering
# bridge listeners on the AS ports. `systemctl --user stop` can be a no-op for
# hand-started processes (cgroup scope), so the port sweep is the reliable backstop.
set -uo pipefail
PORTS=(9001 9002 9003)
for u in wechat-bridge wecom-bridge dingtalk-bridge; do
  systemctl --user stop "${u}.service" 2>/dev/null || true
done
for p in "${PORTS[@]}"; do
  pids="$( (ss -lptnH "sport = :${p}" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u) || true )"
  for pid in $pids; do
    echo "[stop] killing lingering listener pid=${pid} on :${p}"
    kill "$pid" 2>/dev/null || true
  done
done
echo "[stop] done"
