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

---

# M6 - Operator control & observability

Landed at **M6** (DESIGN.md Part L / Part I). Every bridge (WeChat=Rust :9001,
WeCom=TS :9002, DingTalk=TS :9003) serves `GET /health` and (opt-in) `GET
/metrics` on its **existing loopback listener** - no new port is opened (I.9
single-host assumption). All three read the **same** operator env knobs from a
shared loader (`packages/core/src/operator-config.ts`, mirrored in
`crates/wechat-bridge/src/core/operator_config.rs`).

## Control room (I.11)

Operator `!`-commands are honored **only** inside the rooms listed in
`CONTROL_ROOM_IDS`, and **only** from senders who clear BOTH authz layers:

1. **Power-level gate** - the sender's PL in the control room must be >=
   `CONTROL_ROOM_MIN_PL_WRITE` (default **50**). Destructive commands would
   require `CONTROL_ROOM_MIN_PL_DESTRUCTIVE` (default **100**) - the M6 command
   set is non-destructive, so the PL-100 tier is a documented extension point
   (`!deactivate-ghost`, `!reset-portal`, `!config set` are NOT built).
2. **MXID allowlist** - the sender must appear in `CONTROL_ROOM_ADMINS`.

Any attempt failing either layer is **rejected** (an `m.notice` security reply),
**logged**, and counted in `matrix_china_control_room_unauthorized_total{reason}`.
Feedback is always an `m.notice` (never a plain message), and secrets are never
echoed back. The command set: `!status`, `!list-portals`, `!retry-failed`,
`!<platform> login`, `!help`.

The posture is **fail-closed**: with no `CONTROL_ROOM_IDS` set, no room is a
control room and every command is refused.

### Control-room alias namespace (registration requirement)

For Synapse to **deliver** an operator's `!status` to the appservice, the control
room's canonical alias must fall inside an alias namespace the AS reserves. Each
generated registration therefore reserves an **exclusive alias namespace**:

```yaml
namespaces:
  aliases:
    - exclusive: true
      regex: "#matrix-china-<label>-control.*"   # <label> = wechat_personal | wecom | dingtalk
```

The AS bot creates/owns the control room with that canonical alias
(`#matrix-china-<label>-control:<domain>`), at **PL 100**, invite-only
(`join_rules=invite`, `guest_access=forbidden`), inviting the
`CONTROL_ROOM_ADMINS` and raising each to >= `CONTROL_ROOM_MIN_PL_WRITE`. A
users-only namespace would NOT deliver the events - the alias reservation is what
makes control-room reception work. The three namespaces are pairwise disjoint
(`aliasNamespacesAreDisjoint`).

### Env knobs (shared by all three bridges)

| Env | Default | Meaning |
|---|---|---|
| `CONTROL_ROOM_IDS` | _(empty)_ | Comma-separated room ids treated as control rooms. Empty => fail-closed. |
| `CONTROL_ROOM_ADMINS` | _(empty)_ | Comma-separated operator MXIDs allowed to issue commands. |
| `CONTROL_ROOM_MIN_PL_WRITE` | `50` | Minimum power level to run non-destructive commands. |
| `CONTROL_ROOM_MIN_PL_DESTRUCTIVE` | `100` | Minimum PL reserved for (not-yet-built) destructive commands. |
| `METRICS_PROMETHEUS_ENABLED` | `true` | Serve `GET /metrics` (Prometheus text) on the loopback listener. |
| `HEALTH_STALL_THRESHOLD_MS` | `60000` | `lastEventAt` older than this **and** a failing probe => `stalled`. |

## `/health` (I.1)

`GET http://127.0.0.1:<port>/health` returns the operator-facing report; the
report's own `httpStatus` drives the response code (**200** ok / **503**
degraded|stalled). Silence alone is never a stall - an adapter is `stalled` only
when NOT connected / logged-out, OR `lastEventAt` is older than the threshold
**and** the probe is failing.

```json
{
  "status": "ok",
  "httpStatus": 200,
  "synapse": true,
  "ffmpeg": true,
  "adapters": {
    "wecom": { "status": "ok", "connected": true, "accounts": 1,
               "lastEventAt": null, "inflightJobs": null }
  }
}
```

The WeChat bridge with `ALLOW_PERSONAL_WECHAT=false` (production default) reports
the honest **gated** posture - the receiver is up, the personal-WeChat adapter is
not connected.

## `/metrics` (I.6 Tier-2, Prometheus text)

When `METRICS_PROMETHEUS_ENABLED=true`, `GET http://127.0.0.1:<port>/metrics`
returns `text/plain; version=0.0.4; charset=utf-8`. The exposition is
**hand-rolled and dependency-free** (zero-dep serializer in `packages/core`,
byte-mirrored in Rust and pinned by shared conformance fixtures), deterministic:
metrics in definition order, samples sorted by rendered label string, label names
sorted alphabetically.

Catalog (all carry `platform`; `messages_total` also `direction`; the failure /
security counters also `code` / `reason`):

| Metric | Type | Labels |
|---|---|---|
| `matrix_china_messages_total` | counter | `platform`, `direction` |
| `matrix_china_media_failures_total` | counter | `platform`, `code` |
| `matrix_china_thumbnail_failures_total` | counter | `platform` |
| `matrix_china_disconnects_total` | counter | `platform` |
| `matrix_china_dedup_dropped_total` | counter | `platform` |
| `matrix_china_outbox_retries_total` | counter | `platform` |
| `matrix_china_control_room_unauthorized_total` | counter | `platform`, `reason` |
| `matrix_china_connected` | gauge | `platform` |
| `matrix_china_outbox_depth` | gauge | `platform` |
| `matrix_china_inbound_queue_depth` | gauge | `platform` |
| `matrix_china_cursor_lag_seconds` | gauge | `platform` |
| `matrix_china_media_cache_bytes` | gauge | `platform` |

### Prometheus scrape config (loopback only)

The listeners bind loopback (I.9), so scrape from the same host:

```yaml
scrape_configs:
  - job_name: matrix-china
    static_configs:
      - targets: ["127.0.0.1:9001", "127.0.0.1:9002", "127.0.0.1:9003"]
        labels:
          group: matrix-china-im
    metrics_path: /metrics
    scheme: http
```

### Tier-1 (always-on structured-log counters)

Independent of any scrape, each bridge periodically emits a compact `k=v`
counter/gauge line into its structured log (`platform= messages_in=
messages_out= disconnects= dedup_dropped= outbox_retries= connected=`). The
free-form-label series (`media_failures{code}`,
`control_room_unauthorized{reason}`) are only in `/metrics`.

## Structured logs (I.3 / I.8)

Runtime logs are structured (pino-style in the TS boots; NDJSON in the Rust
bridge) and carry **remote + Matrix ids** for correlation. Secrets (AS/HS tokens,
platform credentials, QR payloads) are **redacted** at the logger boundary (I.3);
no secret ever reaches a log line or a control-room reply. Under systemd the
logs land in journald - rotation/retention are journald's job (I.8, `SystemMaxUse`
/ `MaxRetentionSec` in `journald.conf`); the bridges do not rotate their own
files.
