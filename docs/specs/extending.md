# Adding a new IM platform

> **Status: complete (M8).** v1 ships WeChat / WeCom / DingTalk; this is the
> documented extension path for future platforms (design01.md Part F, M.1). The core
> (portals, ghosts, mapping, dedup, outbox, media, control room, health,
> registration) is **reused as-is** — a new platform is a **thin adapter, not a
> fork**.

## Minimal skeleton
1. **Pick a lane:** TypeScript (reuse `packages/core`, like WeCom/DingTalk) or
   Rust (reuse the WeChat core, `matrix-sdk-appservice`). The two cores are
   behaviourally identical — they assert the **same** golden AMSS fixtures
   (`packages/core/test/fixtures/`), so a new platform inherits cross-language
   conformance for free.
2. **Implement `RemoteAdapter`** (design01.md Part F): inbound/outbound send,
   media, quoting, capability flags, error classification.
3. **Reserve identities:** a new AS `id`, a disjoint ghost namespace
   (`@<platform>_*`), an exclusive control-room **alias** namespace
   (`#matrix-china-<label>-control.*`), and an AS port (design01.md Part C table).
   `packages/core/src/registration.ts` (`generateRegistration`) derives all of
   these from the `Platform` spelling — add the platform there and in
   `packages/core/src/types.ts` (+ the Rust `Platform` enum in
   `crates/wechat-bridge/src/core/types.rs`), keeping the namespaces pairwise
   disjoint (`aliasNamespacesAreDisjoint`).
4. **Add AMSS fixtures** for any platform-specific semantics under
   `packages/core/test/fixtures/<family>/`; both test runners must assert them
   (TS `conformance.test.ts` `loadFamily`, Rust `conformance.rs` `load_family`).
   Rule families are catalogued in `docs/specs/adapter-message-semantics.md`.
5. **Wire deployment:** a `deploy/systemd/<platform>-bridge.service`, an
   `deploy/env/<platform>.env.example` (`0600` real file), a
   `deploy/scripts/stop.sh` entry (PID-file pattern + port), and a Synapse
   registration entry (`docs/operation/deployment-ops.md#synapse-homeserveryaml-wiring-part-e`).
6. **Add a smoke checklist** `docs/smoke/smoke-<platform>.md` (copy the common
   operational block) and link it from `docs/smoke/README.md`.
7. **Update** the root `README.md` (bridges table + Supported vs Experimental),
   `docs/README.md`, and `THIRD_PARTY_NOTICES.txt` if you vendor or link new MIT
   code.

## Metrics & health
A new platform automatically gets the shared metrics catalog
(`matrix_china_*{platform="<label>"}`) and the `/health` posture — bind the
`platform` label at boot (TS `createBridgeRegistry`, Rust `create_bridge_registry`)
and seed `matrix_china_connected` to the honest value. No new port is opened;
`/metrics` and `/health` ride the existing loopback listener (I.6/I.9).

## Guardrails
- **Fail-closed config (I.10):** validate at startup, `exit(EX_CONFIG=78)` on any
  invalid value; keep `RestartPreventExitStatus=78` in the unit.
- **Secrets (I.3):** per-bridge `0600` env, gitignored, redacted at the logger
  boundary.
- **Loop-guard + dedup:** route inbound through the shared pipeline so DEDUP-1/3/5
  and the echo guard apply unchanged.
- **Gated platforms:** anything ToS/ban-risky (like personal WeChat) stays behind
  an explicit `ALLOW_*` flag defaulting **off** (Part N).

The core is reused as-is — a new platform is a thin adapter, not a fork.
