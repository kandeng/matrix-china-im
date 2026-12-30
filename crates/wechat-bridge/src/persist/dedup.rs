//! AMSS `DEDUP-*`: two-layer dedup (adapter echo + bridge replay) + send idempotency.
//! A native Rust projection of `packages/core/src/dedup.ts`, extended with the
//! in-process txnId LRU that realises DEDUP-3 (appservice transaction replay).

use std::collections::{HashMap, VecDeque};

use sha2::{Digest, Sha256};

use crate::core::types::Platform;

use super::store::{Direction, MappingStore, StoreResult};

/// Dedup TTL config (DEDUP-1/2/5).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DedupConfig {
    pub ttl_ms: i64,
}

/// 24h TTL, matching `DEFAULT_DEDUP_CONFIG` in `dedup.ts`.
pub const DEFAULT_DEDUP_CONFIG: DedupConfig = DedupConfig {
    ttl_ms: 24 * 60 * 60 * 1000,
};

/// The two TTL-backed dedup layers (DEDUP-1 inbound replay, DEDUP-2 adapter echo),
/// backed by any [`MappingStore`]. Mirrors the TypeScript `Deduper`.
pub struct Deduper<'a> {
    store: &'a dyn MappingStore,
    cfg: DedupConfig,
}

impl<'a> Deduper<'a> {
    pub fn new(store: &'a dyn MappingStore) -> Self {
        Self {
            store,
            cfg: DEFAULT_DEDUP_CONFIG,
        }
    }

    pub fn with_config(store: &'a dyn MappingStore, cfg: DedupConfig) -> Self {
        Self { store, cfg }
    }

    /// DEDUP-1: inbound replay within TTL.
    pub fn is_inbound_duplicate(
        &self,
        platform: Platform,
        remote_message_id: &str,
        now_ms: i64,
    ) -> StoreResult<bool> {
        self.store.dedup_check(
            platform,
            remote_message_id,
            Direction::In,
            now_ms,
            self.cfg.ttl_ms,
        )
    }

    pub fn mark_inbound(
        &self,
        platform: Platform,
        remote_message_id: &str,
        now_ms: i64,
    ) -> StoreResult<()> {
        self.store
            .dedup_mark(platform, remote_message_id, Direction::In, now_ms)
    }

    /// DEDUP-2: swallow the platform's echo of our own outbound send.
    pub fn is_own_echo(
        &self,
        platform: Platform,
        remote_message_id: &str,
        now_ms: i64,
    ) -> StoreResult<bool> {
        self.store.dedup_check(
            platform,
            remote_message_id,
            Direction::Out,
            now_ms,
            self.cfg.ttl_ms,
        )
    }

    pub fn mark_outbound_echo(
        &self,
        platform: Platform,
        remote_message_id: &str,
        now_ms: i64,
    ) -> StoreResult<()> {
        self.store
            .dedup_mark(platform, remote_message_id, Direction::Out, now_ms)
    }

    /// DEDUP-5: TTL prune; returns the number of rows removed.
    pub fn prune(&self, now_ms: i64) -> StoreResult<usize> {
        self.store.dedup_prune(now_ms, self.cfg.ttl_ms)
    }
}

/// DEDUP-4: `sha256(scope + peerId + logicalId)` send idempotency key (lowercase hex).
///
/// Byte-for-byte parity with `createHash("sha256").update(scope + peerId + logicalId)`
/// in `dedup.ts` (UTF-8 concatenation, no separators).
pub fn send_idempotency_key(scope: &str, peer_id: &str, logical_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(scope.as_bytes());
    hasher.update(peer_id.as_bytes());
    hasher.update(logical_id.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// DEDUP-3 (bridge-replay layer): a bounded LRU of seen appservice `txnId`s.
///
/// Appservice transaction replays (same `txnId`) MUST be idempotent: the second
/// delivery produces no additional remote send. This is the in-process layer-2
/// guard; it is intentionally *not* durable (a restart re-accepts a txnId, which
/// is safe because the durable `dedup` table + idempotency key still suppress the
/// duplicate remote effect). Mirrors an LRU set: oldest entries evict at capacity.
pub struct TxnDeduper {
    cap: usize,
    order: VecDeque<String>,
    seen: HashMap<String, ()>,
}

impl TxnDeduper {
    /// Create an LRU holding at most `cap` txnIds (`cap == 0` disables retention).
    pub fn new(cap: usize) -> Self {
        Self {
            cap,
            order: VecDeque::new(),
            seen: HashMap::new(),
        }
    }

    /// Returns `true` if `txn_id` was already seen (a replay → caller MUST no-op);
    /// otherwise records it (evicting the oldest entry past capacity) and returns
    /// `false`.
    pub fn is_duplicate_and_mark(&mut self, txn_id: &str) -> bool {
        if self.seen.contains_key(txn_id) {
            return true;
        }
        if self.cap == 0 {
            // Retention disabled: nothing recorded, so nothing is ever a duplicate.
            return false;
        }
        self.seen.insert(txn_id.to_string(), ());
        self.order.push_back(txn_id.to_string());
        while self.order.len() > self.cap {
            if let Some(oldest) = self.order.pop_front() {
                self.seen.remove(&oldest);
            }
        }
        false
    }

    /// Number of txnIds currently retained.
    pub fn len(&self) -> usize {
        self.seen.len()
    }

    /// Whether the LRU retains nothing.
    pub fn is_empty(&self) -> bool {
        self.seen.is_empty()
    }
}
