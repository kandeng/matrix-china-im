# Vendored upstream provenance & re-sync log (DESIGN.md D.2.1)

This directory holds **MIT-derived transport source** copied from `openclaw-china`
(Moltbot). Only the WeCom + DingTalk **transport** is kept; the openclaw/Moltbot
plugin shell is stripped. Original MIT copyright headers are retained on every
copied file; attribution is recorded in `/THIRD_PARTY_NOTICES.txt`.

> `agent-wechat` (personal-WeChat) is **NOT** vendored - it is consumed as crates.io
> dependencies by `crates/wechat-bridge` (see `docs/wechat-crates-pins.md`).

## Forked upstream
| Field | Value |
|---|---|
| Upstream repo | _to be recorded at M2/M3 extraction_ |
| Forked SHA / tag | _TBD_ |
| Date forked | _TBD_ |
| License | MIT |
| Kept paths | `openclaw-china/{dingtalk,wecom}/` transport only |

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
| _none yet_ | - | - | - | vendoring happens at M2/M3 |
