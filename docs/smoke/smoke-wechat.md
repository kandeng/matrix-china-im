# wechat bridge - live smoke test

> **Status: stub.** Completed at **M8.1** (DESIGN.md M.2).
> **EXPERIMENTAL / ban risk:** use a **dedicated disposable** account only,
> with ALLOW_PERSONAL_WECHAT=true in a lab env (SECURITY.md).

## Checklist
- [ ] Registration generated (--generate-registration), wired into homeserver.yaml, Synapse restarted.
- [ ] Bridge starts; /health returns ok; wait-for-synapse.sh gate passed.
- [ ] QR/login on a disposable account; inbound 1:1 text -> portal room (SANITIZE-*).
- [ ] Outbound Matrix text -> platform delivery.
- [ ] Media both directions (FFmpeg transcode; MEDIA-*).
- [ ] Quote/reply mapping (m.relates_to; QUOTE-*).
- [ ] Group message + mention-gating (CAP-*).
- [ ] Dedup on reconnect/replay (DEDUP-*).
- [ ] Backfill non-actionable (BACKFILL-*); m.notice ignored by consumer (NOTICE-*).
- [ ] Portal-state event emitted per EMIT_PORTAL_STATE (PORTAL-STATE-*).
- [ ] Fail-closed on bad config (EX_CONFIG=78); stop.sh sweeps the port (I.5).
- [ ] allow_personal_wechat=false disables the platform entirely (Part N).
