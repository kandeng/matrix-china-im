# Vendored upstream provenance & re-sync log (design01.md D.2.1)

This directory holds **MIT-derived transport source** copied from `openclaw-china`
(Moltbot). Only the WeCom + DingTalk **transport** is kept; the openclaw/Moltbot
plugin shell is stripped. Original MIT copyright headers are retained on every
copied file; attribution is recorded in `/THIRD_PARTY_NOTICES.txt`.

> `agent-wechat` (personal-WeChat) is **NOT** vendored - it is consumed as crates.io
> dependencies by `crates/wechat-bridge` (see `docs/build/wechat-crates-pins.md`).

## Forked upstream
| Field | Value |
|---|---|
| Upstream repo | https://github.com/BytePioneer-AI/openclaw-china.git (`openclaw-china`, Moltbot) |
| Forked SHA / tag | package version `2026.3.9-1` (local source snapshot; upstream git SHA not recorded in the snapshot) |
| Date forked | 2026-08-09 (DingTalk, M2) |
| License | MIT |
| Kept paths | DingTalk: transport derived into `packages/dingtalk/src/` (thin adapter). WeCom: `openclaw-china/wecom/` transport only (M3, pending). |

## Re-sync procedure (gated PR)
1. Fetch the new upstream tag/SHA.
2. Diff against the vendored copy; classify changes (transport vs Moltbot shell).
3. Overwrite the KEEP set; re-apply the local seams (config rewire, logger, classifyError).
4. Update this provenance table + `THIRD_PARTY_NOTICES.txt`.
5. Run the full test suite (TS vitest + conformance fixtures).
6. Merge. **Security advisories (GHSA) use this same path, expedited.**

## Re-sync log
| Date | From SHA/tag | To SHA/tag | Reason | Notes |
|---|---|---|---|---|
| 2026-08-09 | - | 2026.3.9-1 | M2 DingTalk extraction | Transport ported into `packages/dingtalk/src/` as a thin `RemoteAdapter` on `@matrix-china-im/core`. Moltbot shell (`channel.ts`, `runtime.ts`, `onboarding.ts`, `index.ts`, `openclaw.plugin.json`) and the `@openclaw-china/shared` + zod deps are NOT carried over; generic semantics (sanitize, ids, timestamps, media gating/failure, group admission, card normalization, dedup, outbox) are routed through core per AMSS. Each ported file retains an MIT attribution header. |
