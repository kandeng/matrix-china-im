# Live smoke-test checklists (design01.md M.2)

> **Status: complete (M8).** These are the **operator manual-phase** checklists.
> M8 acceptance is **offline gates only** (CI green); the live systemd + Synapse
> smoke below is run by the operator against a **live platform account** and a
> **throwaway Synapse** before any publication. **Nothing here is published to the
> Matrix community until this manual phase passes.**

## Scope

Per-bridge functional + operational verification:

- [`smoke-wechat.md`](smoke-wechat.md) — **EXPERIMENTAL**; dedicated disposable
  account only, behind `ALLOW_PERSONAL_WECHAT=true` in a lab env (`../usage.md#9-security`).
- [`smoke-wecom.md`](smoke-wecom.md) — WeCom, official API.
- [`smoke-dingtalk.md`](smoke-dingtalk.md) — DingTalk, official Stream API.

## Common operational block (all three bridges)

Every per-bridge checklist ends with the same **operational** section. Run it once
per bridge you deploy:

- **systemd lifecycle** — `systemctl --user start|stop|status <bridge>`;
  `im-bridges.target` starts the subset you enable; `loginctl enable-linger`
  survives logout; a bad config exits `EX_CONFIG=78` and does **not** crash-loop
  (`RestartPreventExitStatus=78`).
- **Safe stop / port sweep (I.5)** — `deploy/scripts/stop.sh --dry-run` previews;
  the real run stops via the **PID file** (identity-verified) and only falls back
  to a port sweep; a **foreign** holder on `:900X` is **refused** (loud WARN), never
  killed.
- **Reconnect pull** — drop the network (or restart Synapse) mid-conversation, then
  restore: the adapter reconnects, the replayed backlog is **deduped**
  (`matrix_china_dedup_dropped_total` climbs), no portal is duplicated, and the
  outbox drains in FIFO order.
- **Oversized-media reject** — send media over `MEDIA_MAX_SIZE_BYTES`: it is
  **rejected** with an `m.notice` and counted in
  `matrix_china_media_failures_total{code}`; nothing partial is relayed.
- **Duplicate / echo burst** — replay a transaction id and flood the room with the
  bridge's own ghosts / AS-bot / `m.notice`: admission is **exactly-once**
  (`{admitted, skipped}`), the txn deduper rejects the replayed `txnId`
  (`duplicate_txn`), and no echo is re-relayed.
- **Control room (I.11)** — from an allowlisted operator at PL ≥
  `CONTROL_ROOM_MIN_PL_WRITE` inside `CONTROL_ROOM_IDS`, `!status`,
  `!list-portals`, `!retry-failed`, `!<platform> login`, `!help` all work; a
  non-admin / wrong-room / low-PL attempt is **refused** (`m.notice`) and counted
  in `matrix_china_control_room_unauthorized_total{reason}`.
- **`/health` + `/metrics` (I.1/I.6)** — `curl 127.0.0.1:900X/health` returns the
  honest posture (`200` ok / `503` degraded|stalled); `/metrics` returns Prometheus
  text on the same loopback listener.
- **Backup / restore drill (I.7)** — `sqlite3 <db> ".backup <dest>"`, stop, restore,
  start: mappings survive, replay-safety keeps it dup/loss-safe. (WeChat: the
  SQLCipher profile is **device-bound** — same-host restore only.)

Full procedures: [`../operation/deployment-ops.md`](../operation/deployment-ops.md).
