# Deployment & operations

> **Status: complete (M8).** This is the operator runbook for the three bridges
> (WeChat=Rust `:9001`, WeCom=TS `:9002`, DingTalk=TS `:9003`). It covers DESIGN.md
> **I.2-I.10**: install, secrets/permissions, FFmpeg, safe stop, metrics, backup &
> restore, log rotation, the single-host loopback assumption, and full Synapse
> wiring. The units, env templates, and helper scripts live under
> [`../deploy/`](../deploy/). The M6 operator-control sections (control room,
> `/health`, `/metrics`, Prometheus scrape, structured logs) follow below.
>
> **systemd is the only supported deployment path in v1.** Container images are
> deferred (see [I.9](#i9-single-host-loopback--docker-deferred)).
>
> **For a from-scratch host install** (prerequisites/toolchains, PostgreSQL, optional
> Caddy, Synapse, Element Web, and the bridges' first-time systemd setup + uninstall)
> see [`INSTALLATION.md`](INSTALLATION.md). This runbook is the day-2 operator reference.

| Topic | Ref | Where |
|---|---|---|
| Install runbook (user units + linger) | I.2 | [below](#install-runbook-systemd--user) |
| System-service conversion (boot-time) | I.2 | [below](#converting-to-a-system-service-boot-at-multi-user) |
| Synapse readiness gate (`ExecStartPre`) | I.2 | `deploy/scripts/wait-for-synapse.sh` |
| Secrets handling (0600 env, gitignored, log redaction) | I.3 | `deploy/env/*.env.example` |
| FFmpeg dependency | I.4 | `deploy/scripts/check-deps.sh` |
| Safe stop (PID-file identity + port sweep) | I.5 | `deploy/scripts/stop.sh` |
| Metrics (Prometheus) | I.6 | bridge `METRICS_PROMETHEUS_ENABLED` |
| Backup / restore / upgrade (SQLCipher caveat) | I.7 | [below](#i7-backup-restore--upgrade) |
| Log rotation (journald) | I.8 | [below](#i8-log-rotation-journald) |
| Single-host loopback + Docker-deferred | I.9 | [below](#i9-single-host-loopback--docker-deferred) |
| Fail-closed config (`EX_CONFIG=78`, `--check-config`) | I.10 | systemd `RestartPreventExitStatus` |
| Control room | I.11 | `CONTROL_ROOM_*` env (M6 section below) |
| Synapse `homeserver.yaml` wiring | Part E | [below](#synapse-homeserveryaml-wiring-part-e) |
| Personal-WeChat opt-in (EXPERIMENTAL) | Part N | [below](#personal-wechat-opt-in-experimental) |

## Install runbook (systemd `--user`)

The units run in the **user** scope by default (frozen DESIGN I.2). Prerequisites:
Ubuntu 22.04, `node` on `/usr/bin/node` (TS bridges), a built Rust binary
(`crates/wechat-bridge/target/release/matrix-china-wechat`), `ffmpeg`, and a
reachable Synapse at `http://127.0.0.1:8008`.

1. **Build.** `pnpm install && pnpm -r build` (produces `packages/*/dist/main.js`);
   `cargo build --release -p matrix-china-wechat` (produces the Rust binary).
2. **Install FFmpeg (I.4).** `sudo apt-get install -y ffmpeg`; confirm with
   `deploy/scripts/check-deps.sh` (also wired as an `ExecStartPre`).
3. **Create the env files (I.3).** For each bridge copy the template and lock it
   down; fill in the real secrets:
   ```bash
   cd ~/matrix-china-im/deploy/env
   for b in wechat wecom dingtalk; do
     cp "$b.env.example" "$b.env"; chmod 0600 "$b.env"
   done
   chmod 0700 ~/matrix-china-im/deploy/env
   ```
   Set `DOMAIN`, the platform credentials, and reconcile `AS_TOKEN`/`HS_TOKEN`
   with the generated registrations (next step).
4. **Generate the registrations + wire Synapse** — see
   [Synapse homeserver.yaml wiring](#synapse-homeserveryaml-wiring-part-e).
5. **Install the units.**
   ```bash
   mkdir -p ~/.config/systemd/user
   cp ~/matrix-china-im/deploy/systemd/*.service \
      ~/matrix-china-im/deploy/systemd/im-bridges.target \
      ~/.config/systemd/user/
   systemctl --user daemon-reload
   ```
6. **Enable linger** so `--user` units survive SSH disconnect and start at boot:
   ```bash
   loginctl enable-linger "$USER"
   ```
7. **Start.** Any subset is fine (the target is a convenience, not a coupling —
   no `After=`/`Wants=` between bridges):
   ```bash
   systemctl --user start im-bridges.target          # all three
   systemctl --user start wecom-bridge.service        # or just one
   systemctl --user enable im-bridges.target           # start on boot
   ```
8. **Verify.** `systemctl --user status <bridge>`, then
   `curl -s http://127.0.0.1:9002/health` (and `:9001`/`:9003`).
   `journalctl --user -u wecom-bridge -f` tails the structured log.

`systemctl --user stop` is a **no-op for hand-started processes** — use
[`deploy/scripts/stop.sh`](#i5-safe-stop-stopsh) as the reliable backstop.

## Converting to a system service (boot at `multi-user`)

To run the bridges at boot **without** a logged-in user (server deploy), convert
each unit to the **system** scope. Copy the units to `/etc/systemd/system/` and
apply these deltas (the `%h`/`--user` assumptions become explicit):

```ini
# /etc/systemd/system/wecom-bridge.service  (system scope)
[Unit]
Description=matrix-china-wecom bridge (WeCom, official API)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=matrix-china                      # dedicated, unprivileged service user
Group=matrix-china
# Replace %h with the service user's home (or an absolute install prefix).
EnvironmentFile=/home/matrix-china/matrix-china-im/deploy/env/wecom.env
# I.2/I.5: the PID dir; StateDirectory gives the bridge a 0700 state root.
RuntimeDirectory=matrix-china
RuntimeDirectoryMode=0700
StateDirectory=matrix-china-wechat      # 0700, owned by User= (SQLite/state_dir)
ExecStartPre=/home/matrix-china/matrix-china-im/deploy/scripts/check-deps.sh
ExecStartPre=/home/matrix-china/matrix-china-im/deploy/scripts/wait-for-synapse.sh
ExecStart=/usr/bin/node /home/matrix-china/matrix-china-im/packages/wecom/dist/main.js --registration ${REGISTRATION_PATH}
Restart=on-failure
RestartSec=3
RestartPreventExitStatus=78
StandardOutput=journal
StandardError=journal
SyslogIdentifier=wecom-bridge

[Install]
WantedBy=multi-user.target              # NOT default.target
```

Conversion checklist:
- `User=`/`Group=` a **dedicated unprivileged** user; chown the install tree, the
  env dir (`0700`), and each `*.env` (`0600`) to it.
- Replace every `%h` with an absolute path (there is no user home expansion the
  same way under a system unit unless `User=` has a home).
- `StateDirectory=` (systemd-managed `0700` under `/var/lib/`) replaces the
  `./state` default — point `WECHAT_STATE_DIR` / `--store` at it.
- `WantedBy=multi-user.target`; enable with `sudo systemctl enable --now
  wecom-bridge`. Linger is irrelevant at system scope.
- Keep `RestartPreventExitStatus=78` (I.10) and the two `ExecStartPre` gates.
- The `im-bridges.target` mirrors the same change (`WantedBy=multi-user.target`).

## I.3 Secrets & file permissions

- **Per-bridge isolated env files; never one shared `.env`.** Each unit has its
  own `EnvironmentFile=` (`wechat.env`, `wecom.env`, `dingtalk.env`) because the
  secret classes differ (DingTalk AppKey/Secret vs WeCom corp/AES/token vs WeChat
  profile keys) plus each appservice's own `as_token`/`hs_token`.
- **Permissions:** env/secret files `0600`, their directory `0700`, owned by the
  service user. `registration.yaml` (holds `as_token`/`hs_token`) is `0600`,
  generated, and **gitignored** — never commit it. The WeChat
  `~/.local/share/agent-wechat/` tree stays `0700`/`0600` (D.3.1).
- Prefer systemd `LoadCredentialEncrypted=` (systemd ≥ 250) for AS tokens; else
  `EnvironmentFile=` at `0600`.
- **Log redaction is mandatory:** the logger boundary redacts `*token*`,
  `*secret*`, `*key*`, `*password*`, and QR payloads; no secret ever reaches a log
  line or a control-room reply. Commit only `*.env.example` with placeholders.

## I.4 Runtime dependencies (FFmpeg)

- `ffmpeg`/`ffprobe` are required by **every** transcoding bridge (TS
  `fluent-ffmpeg`, Rust `tokio::process::Command("ffmpeg")`) and are a **hard**
  dependency for WeChat SILK voice notes.
- Install `sudo apt-get install -y ffmpeg`; ensure it is on the **service user's**
  `PATH` (systemd `Environment=PATH=…` or an absolute path).
- `ExecStartPre=deploy/scripts/check-deps.sh` verifies it. On a missing binary the
  bridge does **not** crash — `/health` reports `ffmpeg:false` and transcode
  degrades to pass-through where no transcode is needed.

## I.5 Safe stop (`stop.sh`)

Because `systemctl --user stop` is a no-op for hand-started processes,
`deploy/scripts/stop.sh` is the reliable backstop. It **never kills on a port
number alone**:

1. **PID file is the primary identity anchor.** Each bridge writes
   `$XDG_RUNTIME_DIR/matrix-china/<bridge>.pid` on boot (systemd pre-creates the
   dir via `RuntimeDirectory=matrix-china`). `stop.sh` reads it and **re-verifies
   `/proc/<pid>/cmdline` still matches** the expected bridge **and** that the
   process is owned by the current user (PID-reuse guard) before signalling.
2. **Port sweep is fallback only** (hand-started procs that wrote no PID file):
   `ss -lptnH 'sport = :900X'`, gated by the **same** identity check.
3. **Identity gate — foreign holders are never killed.** A live holder whose
   cmdline does not match the bridge is FOREIGN → **skip + loud WARN**
   (`"port 9001 held by PID X — not a bridge; refusing to kill"`).
4. **Signal ladder:** `SIGTERM` → wait `STOP_GRACE_SEC` (default 10, lets the
   WeChat bridge flush its custody journal/outbox per D.3.1) → `SIGKILL` only if
   still alive. Never lead with SIGKILL (breaks replay-safety).
5. `--dry-run` reports intended actions without signalling; every decision is
   logged (`[stop] …`).

```bash
deploy/scripts/stop.sh --dry-run    # preview
STOP_GRACE_SEC=15 deploy/scripts/stop.sh
```

## I.7 Backup / restore / upgrade

**Back up (per bridge):**
1. The **SQLite mapping DB** via **`sqlite3 <db> ".backup <dest>"`** — online and
   consistent. **Never** raw-copy a live DB (torn-write risk). The TS bridges take
   the path from `--store` (default `:memory:` — set a real path in production);
   the Rust bridge uses `WECHAT_STATE_DIR`.
2. **`registration.yaml`** (`as_token`/`hs_token`, `0600`) — re-generable, but
   keeping the tokens avoids re-registration churn in Synapse.
3. The **env/secret files** via the operator's secret store.
4. **WeChat only:** the `~/.local/share/agent-wechat/` tree (SQLCipher profile +
   credentials + custody journal).

**When:** before **every** upgrade (crate/npm/version bump) and any Part H schema
migration, plus a daily schedule. Quiesce or use the online `.backup`.

> **WeChat SQLCipher device-binding caveat (critical).** The profile DB is
> WeChat-for-Linux-compatible and **device-bound** — it **cannot be restored onto
> a different machine** (WeChat sees a new device → re-login/kick). A
> WeChat-profile backup is therefore **same-host restore only** (rollback after a
> failed upgrade), **not** a lift-and-shift; **migrating hosts = a fresh QR
> re-login**. The bridge **SQLite mapping DB is portable**, so a host move =
> re-login WeChat, then optionally restore the DB to preserve room/ghost mappings.

**Restore:** stop bridge → restore SQLite → restore `registration.yaml` + env →
(WeChat same-host) restore the agent-wechat tree at `0700`/`0600` → start →
verify `/health`. Replay-safety (D7 custody journal + dedup) makes restore
dup/loss-safe within the journal window. **Not backed up:** the Synapse media
store/MXC (non-goal, F.3), the regenerable `media-cache`, temp files.

**Upgrade runbook:** (1) read the `CHANGELOG`/migration note for the target
version (K.1); (2) **back up** (above) — mandatory; (3) `systemctl --user stop
<bridge>` (or `stop.sh`); (4) swap the binary/bundle; (5) apply any schema
migration; (6) `--check-config` (I.10) then start; (7) verify `/health` + the M.2
smoke subset. **Rollback:** stop → restore the pre-upgrade backup → start the
previous version. **Personal-WeChat:** the device-bound SQLCipher profile means a
same-host upgrade preserves the session, but a rollback that touched the profile
may force a **QR re-login**; never move the profile to a different host.

## I.8 Log rotation (journald)

- **Default — journald (recommended).** pino/NDJSON → stdout; the unit sets
  `StandardOutput=journal`. journald rotates via `/etc/systemd/journald.conf`
  (`SystemMaxUse=` e.g. 500M-1G, `MaxRetentionSec=` e.g. 2wk-1mo,
  `Compress=yes`). `--user` units log to the *user* journal → `loginctl
  enable-linger` keeps it persistent. Query `journalctl --user -u wechat-bridge
  -f`; vacuum with `journalctl --user --vacuum-size=500M`.
- The bridges do **not** rotate their own files. NDJSON is byte/line-safe to
  rotate (no multi-line records); **no pretty-print in production**; level via
  `LOG_LEVEL` (default `info`).
- **Alternative — file + logrotate:** if you redirect to a file, use
  `copytruncate` (the bridge holds the FD open and won't reopen on rename), or
  implement reopen-on-SIGHUP + `create` + `postrotate kill -HUP`.

## I.9 Single-host loopback + Docker-deferred

- **v1 assumes a single host over loopback:** bridges bind `127.0.0.1:900X`,
  Synapse is at `127.0.0.1:8008`, `/metrics` and `/health` are loopback-only. No
  bridge port is network-exposed (I.6 binding). Several items are "non-issues on
  loopback" (e.g. `#304 root-on-loopback`) precisely because nothing is exposed.
- **Multi-host (bridge ≠ Synapse host) is a NON-GOAL for v1.** If pursued later:
  bind `0.0.0.0:900X` + a reachable **HTTPS** registration `url`, TLS in front
  (Caddy/nginx), strong rotating `as_token`/`hs_token` as network-bearer
  credentials, firewall the transaction port to the Synapse host, mandatory
  NTP/chrony (AMSS TS-* +60s skew rejection), tuned MXC timeouts, and a
  threat-model re-eval (the exposed port becomes a real surface).
- **Docker is deferred.** [`../deploy/docker-compose.yml`](../deploy/docker-compose.yml)
  keeps its skeleton for reference, but **no images/Dockerfiles ship in v1** and
  **systemd is the supported deployment path**. Do not deploy via compose until
  the images are produced and tested in a later milestone.

## Synapse `homeserver.yaml` wiring (Part E)

Each bridge is a Synapse **appservice** with its **own** `registration.yaml`.
Generate all three, lock them down, and point Synapse at them.

1. **Generate the registrations** (offline; mints random `as_token`/`hs_token`):
   ```bash
   # WeChat (Rust) — writes the file at the given path
   crates/wechat-bridge/target/release/matrix-china-wechat \
     --generate-registration deploy/synapse/registration-wechat.yaml
   # WeCom / DingTalk (TS) — print YAML, redirect to the 0600 path
   node packages/wecom/dist/main.js    --generate-registration > deploy/synapse/registration-wecom.yaml
   node packages/dingtalk/dist/main.js --generate-registration > deploy/synapse/registration-dingtalk.yaml
   chmod 0600 deploy/synapse/registration-*.yaml
   ```
2. **Reconcile the tokens.** Copy each registration's `as_token`/`hs_token` into
   the matching `deploy/env/<bridge>.env` (`AS_TOKEN`/`HS_TOKEN`) so the bridge
   and Synapse agree.
3. **Point Synapse at all three** in `homeserver.yaml` (see
   [`../deploy/synapse/homeserver.yaml.snippet`](../deploy/synapse/homeserver.yaml.snippet)):
   ```yaml
   app_service_config_files:
     - /home/robot/matrix-china-im/deploy/synapse/registration-wechat.yaml
     - /home/robot/matrix-china-im/deploy/synapse/registration-wecom.yaml
     - /home/robot/matrix-china-im/deploy/synapse/registration-dingtalk.yaml
   ```
4. **Restart Synapse** (`sudo systemctl restart matrix-synapse`). Registration is
   idempotent (PUT-by-id), so a Synapse restart never wedges a bridge; `/health`
   reports `synapse:false` until connected.

**Namespace table** (exclusive + pairwise-disjoint, as Synapse requires — each
registration also reserves an exclusive **alias** namespace for its control room;
see the M6 control-room section below):

| Bridge | AS `id` | users namespace | `url` | Bot MXID (`localhost`) |
|---|---|---|---|---|
| WeChat | `matrix-china-wechat` | `@wechat_.*` | `http://127.0.0.1:9001` | `@matrix-china-wechat:localhost` |
| WeCom | `matrix-china-wecom` | `@wecom_.*` | `http://127.0.0.1:9002` | `@matrix-china-wecom:localhost` |
| DingTalk | `matrix-china-dingtalk` | `@dingtalk_.*` | `http://127.0.0.1:9003` | `@matrix-china-dingtalk:localhost` |

> Replace `localhost` with your real `server_name`/`DOMAIN`. Registrations are
> `0600` and **gitignored** — never commit them (`deploy/synapse/README.md`).

## Personal-WeChat opt-in (EXPERIMENTAL)

Personal WeChat has **no official API**; it uses an unofficial protocol whose live
use risks a **Terms-of-Service violation** and a **permanent ACCOUNT BAN**. It is
therefore **PERMANENTLY gated** behind `ALLOW_PERSONAL_WECHAT` (default **off**)
and is never production-ready in v1. The gate is enforced in code
(`crates/wechat-bridge/src/config.rs` `assert_live_allowed`, exercised in tests).

**Operator procedure to opt in (lab only):**
1. Use a **dedicated disposable** WeChat account — never a personal/primary one.
2. Set `ALLOW_PERSONAL_WECHAT=true` in `deploy/env/wechat.env` (`0600`).
3. Start the bridge and **read the startup warning banner** (verbatim):
   ```
   matrix-china-wechat: personal-WeChat Matrix bridge (EXPERIMENTAL).
     personal WeChat uses an UNOFFICIAL protocol; live use risks a ToS violation and ACCOUNT BAN.
     allow_personal_wechat = ON: a live backend MAY be attached (operator accepted the risk).
   ```
   With the gate **off** the banner instead reads:
   `allow_personal_wechat = OFF (default): OFFLINE/synthetic only; NO live WeChat backend attached.`
4. A live, Synapse-backed client additionally requires an explicit
   `WECHAT_MATRIX_LIVE=1`; without it the boot stays fully offline.
5. **Gated `/health` posture:** with `ALLOW_PERSONAL_WECHAT=false` (production
   default) `/health` reports the honest **gated** posture — the receiver is up,
   the personal-WeChat adapter is **not** connected, and
   `matrix_china_connected{platform="wechat_personal"}` is seeded to `0`.
6. Log in via the QR flow (`!wechat login` in the control room, or the
   `qr-login.png` in the state dir) on the disposable account.

Live smoke steps for the gated platform are in
[`smoke/smoke-wechat.md`](smoke/smoke-wechat.md). Setting the flag back to `false`
disables the platform entirely (Part N).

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
