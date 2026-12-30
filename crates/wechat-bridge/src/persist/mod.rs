//! Durable persistence layer (DESIGN.md Part H). A native Rust projection of the
//! TypeScript `packages/core` persistence modules (`store.ts`, `sqlite-store.ts`,
//! `dedup.ts`, `outbox.ts`) plus the WeChat-only durable custody journal.
//!
//! Behavioural parity with the TypeScript store is enforced by `tests/persist.rs`,
//! which mirrors `packages/core/test/sqlite-store.test.ts` and `outbox.test.ts`.
//!
//! - [`store`] — the [`MappingStore`](store::MappingStore) contract + row types.
//! - [`sqlite`] — the durable [`SqliteMappingStore`](sqlite::SqliteMappingStore)
//!   (WAL, `synchronous=NORMAL`, atomic idempotent upserts, restart-durable).
//! - [`dedup`] — two-layer dedup (DEDUP-1/2 via the store) + the bridge-replay
//!   txnId LRU (DEDUP-3) + sha256 send idempotency keys (DEDUP-4).
//! - [`outbox`] — per-conversation FIFO outbox with backoff + circuit-breaker.
//! - [`journal`] — the replay-safe custody journal (`custody.jsonl`, dir `0700`,
//!   file `0600`, fsync + atomic tmp-rename), mirroring the `core.mjs` `Journal`.

pub mod dedup;
pub mod journal;
pub mod outbox;
pub mod sqlite;
pub mod store;

pub use dedup::{send_idempotency_key, Deduper, TxnDeduper, DEFAULT_DEDUP_CONFIG};
pub use journal::{CustodyEntry, CustodyJournal, CustodyState};
pub use outbox::{backoff_delay, CircuitBreaker, Outbox, OutboxConfig, DEFAULT_OUTBOX_CONFIG};
pub use sqlite::SqliteMappingStore;
pub use store::{
    Direction, EventMappingRow, GhostRow, MappingStore, OutboxEnqueue, OutboxRow, PortalRow,
    RemoteRef, SessionRow, StoreError, StoreResult,
};
