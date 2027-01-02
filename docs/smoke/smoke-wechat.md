# wechat bridge — live smoke test

> **Status: complete (M8), operator manual-phase.** Run against a **live**
> disposable account + a throwaway Synapse. **EXPERIMENTAL / ban risk:** personal
> WeChat uses an UNOFFICIAL protocol; live use risks a ToS violation and a
> **permanent ACCOUNT BAN**. Use a **dedicated disposable** account only, in a lab
> env (`../usage.md#9-security`, `../operation/deployment-ops.md#personal-wechat-opt-in-experimental`).

## 0. Opt-in gate (must pass before any live test)
- [ ] `ALLOW_PERSONAL_WECHAT=true` set in `deploy/env/wechat.env` (`0600`); a
      **disposable** account is prepared (never a primary/personal one).
- [ ] Startup **warning banner** observed:
      `personal WeChat uses an UNOFFICIAL protocol; live use risks a ToS violation and ACCOUNT BAN.`
      and `allow_personal_wechat = ON: a live backend MAY be attached (operator accepted the risk).`
- [ ] (For a live Matrix client) `WECHAT_MATRIX_LIVE=1` set; otherwise the boot stays offline.
- [ ] With `ALLOW_PERSONAL_WECHAT=false`, the platform is **entirely disabled** and
      `/health` reports the honest **gated** posture (`matrix_china_connected{platform="wechat_personal"}` = 0).

## 1. Wiring
- [ ] Registration generated (`--generate-registration`), `0600`, wired into
      `homeserver.yaml` (`app_service_config_files`), tokens reconciled, Synapse restarted.
- [ ] Bridge starts; `wait-for-synapse.sh` gate passed; `curl 127.0.0.1:9001/health` returns ok.

## 2. Platform semantics (AMSS)
- [ ] QR/login on the disposable account; inbound 1:1 text → portal room (SANITIZE-*).
- [ ] Outbound Matrix text → platform delivery.
- [ ] Media both directions (FFmpeg transcode; SILK voice decode `#277`; MEDIA-*).
- [ ] Quote/reply mapping (`m.relates_to`; QUOTE-*).
- [ ] Group message + mention-gating (`WECHAT_REQUIRE_MENTION`; CAP-*).
- [ ] Dedup on reconnect/replay (DEDUP-*).
- [ ] Backfill non-actionable (BACKFILL-*); `m.notice` ignored by the consumer (NOTICE-*).
- [ ] Portal-state event emitted per `EMIT_PORTAL_STATE` (PORTAL-STATE-*).

## 3. Operational (see `README.md` common block for detail)
- [ ] **systemd lifecycle:** start/stop/status; `EX_CONFIG=78` on bad config, no crash-loop.
- [ ] **Safe stop / port sweep (I.5):** `stop.sh --dry-run`; PID-file identity stop; a
      foreign holder on `:9001` is **refused** (loud WARN), never killed.
- [ ] **Reconnect pull:** drop network/restart Synapse mid-chat, restore → replay deduped,
      no duplicate portal, outbox FIFO preserved, catch-up cursor survives.
- [ ] **Oversized-media reject:** over-limit media rejected (`m.notice`), counted in
      `matrix_china_media_failures_total{code}`.
- [ ] **Duplicate / echo burst:** replayed `txnId` rejected (`duplicate_txn`); own
      ghosts/AS-bot/`m.notice` echo storm fully loop-guarded.
- [ ] **Control room (I.11):** `!status`, `!list-portals`, `!retry-failed`, `!wechat login`,
      `!help` from an allowlisted operator; unauthorized attempts refused + counted.
- [ ] **`/health` + `/metrics` (I.1/I.6):** honest posture; Prometheus text on `:9001`.
- [ ] **Backup / restore drill (I.7):** `sqlite3 .backup` → stop → restore → start; mappings
      survive. **WeChat caveat:** the SQLCipher profile is **device-bound** — same-host
      restore only; a host move = fresh QR re-login (then optionally restore the portable DB).
- [ ] After the test: set `ALLOW_PERSONAL_WECHAT=false`, log out the disposable account.
