# M5/M6 live-smoke harness

A **reversible** acceptance harness that registers all three matrix-china-im
appservices against a real Synapse and drives the design01.md Part L / M5 + M6
acceptance sets end-to-end, then restores production state byte-for-byte.

This is the **manual / gated** live smoke required by design01.md M.4. It is
**NOT** part of default CI — CI stays offline + deterministic. Run it locally,
on purpose, against a Synapse you control.

```
WeChat   Rust  crates/wechat-bridge   AS id matrix-china-wechat   :9001   (personal-WeChat gate OFF)
WeCom    TS    packages/wecom         AS id matrix-china-wecom    :9002
DingTalk TS    packages/dingtalk      AS id matrix-china-dingtalk :9003
```

## ⚠️ Production-Synapse caution

`m5-setup.sh` **edits the live homeserver config and restarts the Synapse
service.** On this host that is the production instance:

- service: `dsh-synapse.service` (systemd `--user`), backed by `dsh-postgre.service`
- config: `/home/robot/synapse-data/homeserver.yaml`

The harness is designed to be reversible:

- setup backs the config up to `homeserver.yaml.m5bak` **once** (the pristine
  original is never overwritten on re-runs), then rebuilds the live config from
  that backup + an `app_service_config_files:` block;
- if Synapse fails to come back after the edit, setup **auto-restores** the
  backup and restarts;
- `m5-teardown.sh` restores the backup, restarts, verifies no
  `app_service_config_files` remains, then deletes the backup + generated
  registration files + harness `state/`.

Do **not** run setup against a homeserver you are not prepared to bounce.

## Prerequisites

- Built artifacts: `pnpm -r build` (TS `dist/`) and `cargo build -p matrix-china-wechat`.
  `m5-setup.sh` runs both for you.
- A running Synapse reachable at `HOMESERVER_URL` (default `http://127.0.0.1:8008`).
- `deploy/scripts/wait-for-synapse.sh` and `deploy/scripts/stop.sh` present.
- Node 24 (native TS type-stripping runs `smoke.ts` / `cleanup.ts` directly).
- **Admin token** (for the outbound / MXC-download / cleanup steps): either
  `export SYNAPSE_ADMIN_TOKEN=...` or write it to `deploy/harness/.admin-token`.
  Without it those steps are **SKIPPED, not failed**.

Both `.admin-token` and `state/` are gitignored — secrets never get committed.

## Run

```bash
# 1. Register appservices + bounce Synapse (REVERSIBLE; edits homeserver.yaml)
deploy/harness/m5-setup.sh

# 2. Provide an admin token (pick one)
echo -n '<admin-token>' > deploy/harness/.admin-token   # or: export SYNAPSE_ADMIN_TOKEN=...

# 3. Drive the live acceptance set
deploy/harness/m5-smoke.sh
#   → starts the Rust wechat-bridge on :9001 (gate OFF, /health 503 is the honest
#     gated posture and still means "receiver up"), boots WeCom + DingTalk
#     in-process on :9002/:9003 with the REAL bot-sdk live client + FAKE
#     transports, and asserts the M5 set against Synapse :8008.

# 4. Restore production Synapse + clean up test ghosts/rooms/users
deploy/harness/m5-teardown.sh
```

Optional diagnostics: `M5_TAP=1 deploy/harness/m5-smoke.sh` taps the WeCom
`AppserviceRunner.process` to log every received transaction (txn id, token
match, events, admit/drop report) — useful when a live push does not reach the
transport.

## What the smoke asserts (M5 acceptance set)

- **Transactions arrive** (`PUT /_matrix/app/v1/transactions/{txnId}`) and a
  replayed `txnId` is ignored (idempotent dedup).
- **Inbound**: portal created with the exact E.2 power-levels /
  history_visibility / join_rules + `im.matrix_china.portal` state; ghost
  provisioned (display_name / avatar); media upload → `mxc://` → `m.image`.
- **Outbound**: a Matrix message → G.2 filter + loop/echo guard (own ghost /
  AS-bot not re-forwarded) → MXC download → remote media upload.
- **Reliability**: retries / backoff / circuit-breaker observed on an injected
  transient failure.
- **M.3 cross-bridge**: disjoint namespaces, AS-token isolation, per-bridge txn
  routing, platform-scoped dedup, independent restart.

## What the smoke asserts (M6 acceptance set)

- **Control-room alias namespace** (I.11): each generated
  `registration-{wechat,wecom,dingtalk}.yaml` reserves the exclusive
  `#matrix-china-<label>-control.*` alias namespace, and the three namespaces are
  pairwise disjoint (`aliasNamespacesAreDisjoint`) - the reservation is what makes
  Synapse deliver an operator's `!`-command to the AS.
- **Control-room provisioning**: `buildControlRoomCreationRequest` creates a live
  control room with the canonical alias (`#matrix-china-wecom-control:localhost`
  resolves to it), AS-bot PL **100**, the operator admin raised to **>= minPlWrite**
  (50), `join_rules=invite`, `guest_access=forbidden`, and the platform room name.
  Requires an admin token (else SKIPPED, not failed).
- **`GET /health` (I.1)**: served on the loopback listener; the report's own
  `httpStatus` drives the 200/503 code.
- **`GET /metrics` (I.6 Tier-2)**: 200 with Prometheus content-type
  (`text/plain; version=0.0.4`) exposing the `matrix_china_` catalog with the
  `platform="wechat"` label (Prometheus enabled by default).

Last full run: **79 passed / 0 failed / 0 skipped** (64 M5 + 15 M6).

## Cleanup semantics

`cleanup.ts` (invoked by teardown) uses the Synapse admin API to delete the test
rooms, deactivate the tester users, and **leaves the ghosts active** — their MXIDs
are deterministic, so keeping them makes re-runs safe and idempotent. If no admin
token is available it prints the residual room / user ids for manual removal.

## Files

| File | Role |
|---|---|
| `m5-setup.sh` | build, generate registrations (0600), back up + edit `homeserver.yaml`, restart Synapse |
| `m5-smoke.sh` | start the Rust bridge on :9001, run `smoke.ts`, always kill the bridge |
| `m5-teardown.sh` | stop bridges, admin cleanup, restore `homeserver.yaml`, remove registrations + `state/` |
| `smoke.ts` | the live acceptance driver (Node 24 type-stripping, `// @ts-nocheck`) - M5 + M6 sets |
| `cleanup.ts` | admin-API cleanup of test rooms/users (ghosts kept active) |
| `lib/synapse.ts` | Synapse admin + client helpers (incl. `bridgeMetrics`, `directoryRoom`) |
| `lib/fakes.ts` | offline fake WeCom / DingTalk transports (media upload tracking, PNG fixtures) |
| `.admin-token` | **gitignored** admin token (or use `SYNAPSE_ADMIN_TOKEN`) |
| `state/` | **gitignored** runtime state (bridge state dir, logs, run records) |
