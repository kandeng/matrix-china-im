# dingtalk bridge - live smoke test

> **Status: stub.** Completed at **M8.1** (DESIGN.md M.2).

## Checklist
- [ ] Registration generated (--generate-registration), wired into homeserver.yaml, Synapse restarted.
- [ ] Bridge starts; /health returns ok; wait-for-synapse.sh gate passed.
- [ ] Inbound 1:1 text -> portal room, correct ghost/display name (SANITIZE-*).
- [ ] Outbound Matrix text -> platform delivery.
- [ ] Media both directions (FFmpeg transcode; MEDIA-*).
- [ ] Quote/reply mapping (m.relates_to; QUOTE-*).
- [ ] Group message + mention-gating (CAP-*).
- [ ] Dedup on reconnect/replay (DEDUP-*).
- [ ] Backfill non-actionable (BACKFILL-*); m.notice ignored by consumer (NOTICE-*).
- [ ] Portal-state event emitted per EMIT_PORTAL_STATE (PORTAL-STATE-*).
- [ ] Fail-closed on bad config (EX_CONFIG=78); stop.sh sweeps the port (I.5).
