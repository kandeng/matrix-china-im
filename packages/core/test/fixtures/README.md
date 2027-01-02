# Golden conformance fixtures (design01.md M.1)

Platform-agnostic input/expected pairs, each **tagged with its AMSS rule ID**
(`TS-*`, `QUOTE-*`, `MEDIA-*`, `TEXT-*`, `ID-*`, `DEDUP-*`, `ERR-*`, `CAP-*`,
`CARD-*`, `BACKFILL-*`, `NOTICE-*`, `PORTAL-STATE-*`, `SANITIZE-*`).

Published by the TS core (M1) and asserted by BOTH `vitest` (TS) and
`cargo test` (Rust) so the two cores stay behaviourally identical.
Default to small/synthetic blobs committed normally; git-LFS is a documented
fallback only (see .gitattributes, design01.md M.4).

_Populated at M1; the `backfill/`, `notice/`, and `portal-state/` families were
added at M7 (the shared `BACKFILL-*`/`NOTICE-*`/`PORTAL-STATE-*` consumer-relay
vectors asserted by TS, Rust, and the `dsh_movie` consumer contract-test)._
