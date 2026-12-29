# Adapter Message Semantics Spec (AMSS)

> **Status: stub.** Authored FIRST at **M1** (DESIGN.md Part F.2 / Part L). This is
> the **normative** contract that keeps the TS core and the Rust core behaviourally
> identical. Until authored here, the authoritative definition lives in
> [`DESIGN.md`](DESIGN.md) Part F.

The AMSS is expressed as **rule-ID families**, each asserted by the golden
conformance fixtures (`packages/core/test/fixtures/`, DESIGN.md M.1) under BOTH
`vitest` (TS) and `cargo test` (Rust):

| Family | Concern |
|---|---|
| `TS-*` | timestamp / ordering |
| `QUOTE-*` | quote & reply mapping (`m.relates_to`) |
| `MEDIA-*` | media/MXC upload, transcode (FFmpeg), expiry |
| `TEXT-*` | text formatting / markdown |
| `ID-*` | identity & ghost/portal id derivation |
| `DEDUP-*` | two-layer dedup (event id + platform msg id, TTL) |
| `ERR-*` | error classification & fail-closed behaviour |
| `CAP-*` | capability negotiation / degradation |
| `CARD-*` | platform card messages |
| `BACKFILL-*` | history backfill (non-actionable) |
| `NOTICE-*` | `m.notice` semantics (consumer must ignore) |
| `PORTAL-STATE-*` | `im.matrix_china.portal` state event (schema in DESIGN.md E.2) |
| `SANITIZE-*` | id/display-name sanitization (G.3) |

_Add rule definitions, invariants, and fixture tags here at M1._
