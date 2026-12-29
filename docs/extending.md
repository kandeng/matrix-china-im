# Adding a new IM platform

> **Status: stub.** Finalized at **M8.1** (DESIGN.md M8.1). v1 ships WeChat /
> WeCom / DingTalk; this is the documented extension path for future platforms.

## Minimal skeleton
1. **Pick a lane:** TypeScript (reuse `packages/core`, like WeCom/DingTalk) or
   Rust (reuse the WeChat core, `matrix-sdk-appservice`).
2. **Implement `RemoteAdapter`** (DESIGN.md Part F): inbound/outbound send,
   media, quoting, capability flags, error classification.
3. **Reserve identities:** a new AS `id`, a disjoint ghost namespace
   (`@<platform>_*`), and an AS port (DESIGN.md Part C table).
4. **Add AMSS fixtures** for any platform-specific semantics; both test runners
   must assert them (`docs/adapter-message-semantics.md`).
5. **Wire deployment:** a `deploy/systemd/<platform>-bridge.service`, an
   `deploy/env/<platform>.env.example`, and a synapse registration entry.
6. **Update** `README.md` (bridges table + Supported vs Experimental) and
   `THIRD_PARTY_NOTICES.txt` if you vendor or link new MIT code.

The core (portals, ghosts, mapping, dedup, outbox, media, control room, health,
registration) is **reused as-is** - a new platform is a thin adapter, not a fork.
