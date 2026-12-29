# Deployment & operations

> **Status: stub.** Completed at **M8.1** (DESIGN.md I.2-I.9). The systemd units,
> env templates, and helper scripts already exist under [`../deploy/`](../deploy/).

| Topic | Ref | Where |
|---|---|---|
| systemd user units + target | I.2 | `deploy/systemd/` |
| Synapse readiness gate (`ExecStartPre`) | I.2 | `deploy/scripts/wait-for-synapse.sh` |
| Secrets handling (0600 env, gitignored, log redaction) | I.3 | `deploy/env/*.env.example` |
| FFmpeg dependency | I.4 | `deploy/scripts/check-deps.sh` |
| Safe stop (port sweep) | I.5 | `deploy/scripts/stop.sh` |
| Metrics (Prometheus) | I.6 | bridge `METRICS_PROMETHEUS_ENABLED` |
| Backup (SQLite mapping store) | I.7 | _M8.1_ |
| Log rotation (journald) | I.8 | _M8.1_ |
| Single-host loopback assumption | I.9 | `deploy/docker-compose.yml` |
| Fail-closed exit codes (EX_CONFIG=78) | I.10 | systemd `RestartPreventExitStatus` |
| Control room | I.11 | `CONTROL_ROOM_*` env |

_Note: `systemctl --user` services need `loginctl enable-linger` to survive SSH
disconnect. `systemctl --user stop` is a no-op for hand-started processes - use
`deploy/scripts/stop.sh` (port sweep) as the reliable backstop._
