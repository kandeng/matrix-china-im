# dingtalk bridge — live smoke test

> **Status: complete (M8), operator manual-phase.** DingTalk uses the **official
> Stream API** (outbound-connected — no public webhook required). Run against a
> live DingTalk app + a throwaway Synapse (`../operation/deployment-ops.md`, `README.md`
> common operational block).

## 1. Wiring
- [ ] Registration generated (`--generate-registration`), `0600`, wired into
      `homeserver.yaml` (`app_service_config_files`), tokens reconciled, Synapse restarted.
- [ ] `DINGTALK_APP_KEY`/`DINGTALK_APP_SECRET` set in `deploy/env/dingtalk.env` (`0600`).
- [ ] Bridge starts; `check-deps.sh` + `wait-for-synapse.sh` gates passed; the Stream
      connection establishes (no inbound port needed); `curl 127.0.0.1:9003/health` returns ok.

## 2. Platform semantics (AMSS)
- [ ] Inbound 1:1 text → portal room, correct ghost/display name (SANITIZE-*).
- [ ] Outbound Matrix text → platform delivery.
- [ ] Media both directions (FFmpeg transcode; MEDIA-*).
- [ ] Quote/reply mapping (`m.relates_to`; QUOTE-*).
- [ ] Group message + mention-gating (CAP-*).
- [ ] Dedup on reconnect/replay (DEDUP-*); Stream reconnect resumes without duplicates.
- [ ] Backfill non-actionable (BACKFILL-*); `m.notice` ignored by the consumer (NOTICE-*).
- [ ] Portal-state event emitted per `EMIT_PORTAL_STATE` (PORTAL-STATE-*).

## 3. Operational (see `README.md` common block for detail)
- [ ] **systemd lifecycle:** start/stop/status; `EX_CONFIG=78` on bad config, no crash-loop.
- [ ] **Safe stop / port sweep (I.5):** `stop.sh --dry-run`; PID-file identity stop; a
      foreign holder on `:9003` is **refused** (loud WARN), never killed.
- [ ] **Reconnect pull:** drop network/restart Synapse mid-chat, restore → Stream reconnects,
      replay deduped, no duplicate portal, outbox FIFO preserved.
- [ ] **Oversized-media reject:** over-limit media rejected (`m.notice`), counted in
      `matrix_china_media_failures_total{code}`.
- [ ] **Duplicate / echo burst:** replayed `txnId` rejected (`duplicate_txn`); own
      ghosts/AS-bot/`m.notice` echo storm fully loop-guarded.
- [ ] **Control room (I.11):** `!status`, `!list-portals`, `!retry-failed`, `!dingtalk login`,
      `!help` from an allowlisted operator; unauthorized attempts refused + counted.
- [ ] **`/health` + `/metrics` (I.1/I.6):** honest posture; Prometheus text on `:9003`.
- [ ] **Backup / restore drill (I.7):** `sqlite3 .backup` → stop → restore → start; mappings survive.
