//! `MappingStore` contract (design.md Part H). A native Rust projection of
//! `packages/core/src/store.ts`. The durable SQLite implementation lives in
//! [`super::sqlite`]; this module fixes the row shapes and the trait every
//! backend must satisfy (atomic + idempotent upserts, per-conversation FIFO).

use serde::{Deserialize, Serialize};

use crate::core::types::Platform;

/// Direction of an event mapping / dedup key (AMSS DEDUP-1/2). `"in"` is an
/// inbound remote event; `"out"` is the platform's echo of our own send.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Direction {
    #[serde(rename = "in")]
    In,
    #[serde(rename = "out")]
    Out,
}

impl Direction {
    /// The stable SQL/wire string (`"in"` / `"out"`).
    pub fn as_str(self) -> &'static str {
        match self {
            Direction::In => "in",
            Direction::Out => "out",
        }
    }

    /// Parse the SQL/wire string back into a [`Direction`].
    pub fn parse(value: &str) -> Option<Direction> {
        match value {
            "in" => Some(Direction::In),
            "out" => Some(Direction::Out),
            _ => None,
        }
    }
}

/// `portal_rooms` row (ID-4: `remote_conversation_id ↔ matrix_room_id` bijection).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortalRow {
    pub platform: Platform,
    pub remote_conversation_id: String,
    pub matrix_room_id: String,
    pub created_at: i64,
}

/// `ghost_users` row (ID-4: `remote_user_id ↔ ghost MXID` bijection).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GhostRow {
    pub platform: Platform,
    pub remote_user_id: String,
    pub matrix_user_id: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub updated_at: i64,
    pub last_seen_at: i64,
}

/// `event_mapping` row (QUOTE-1/QUOTE-3 reply reverse-map).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventMappingRow {
    pub platform: Platform,
    pub remote_message_id: String,
    pub matrix_event_id: String,
    pub direction: Direction,
    pub created_at: i64,
}

/// Reverse-map lookup result (QUOTE-3): `matrix_event_id → (platform, remote id)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRef {
    pub platform: Platform,
    pub remote_message_id: String,
}

/// `outbox` enqueue request (per-conversation FIFO, ERR-2 retry/backoff).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxEnqueue {
    pub platform: Platform,
    pub remote_conversation_id: String,
    pub payload_json: String,
    pub created_at: i64,
    pub next_attempt_at: i64,
}

/// `outbox` row (an [`OutboxEnqueue`] plus its server-assigned id + attempt count).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxRow {
    pub id: i64,
    pub platform: Platform,
    pub remote_conversation_id: String,
    pub payload_json: String,
    pub attempts: i64,
    pub next_attempt_at: i64,
    pub created_at: i64,
}

/// `adapter_session` row (durable adapter cursor, last-writer-wins).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRow {
    pub platform: Platform,
    pub account_id: String,
    pub state_json: String,
    pub updated_at: i64,
}

/// Errors surfaced by a [`MappingStore`] / journal operation.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid platform string: {0:?}")]
    InvalidPlatform(String),
    #[error("invalid direction string: {0:?}")]
    InvalidDirection(String),
}

/// Convenience alias for [`MappingStore`] results.
pub type StoreResult<T> = Result<T, StoreError>;

/// The durable mapping store contract (design.md Part H). Mirrors the TypeScript
/// `MappingStore` interface exactly; `close()` is omitted because the Rust
/// implementation releases the SQLite handle on [`Drop`].
pub trait MappingStore {
    /// Atomic + idempotent portal upsert (ID-2): first writer wins, the persisted
    /// row is read back and returned.
    fn upsert_portal(&self, row: &PortalRow) -> StoreResult<PortalRow>;
    fn get_portal_by_remote(
        &self,
        platform: Platform,
        remote_conversation_id: &str,
    ) -> StoreResult<Option<PortalRow>>;
    fn get_portal_by_room(&self, matrix_room_id: &str) -> StoreResult<Option<PortalRow>>;
    fn portal_count(&self) -> StoreResult<usize>;

    /// Atomic + idempotent ghost upsert (ID-1): keeps the first `matrix_user_id`,
    /// refreshes profile fields, returns the persisted row.
    fn upsert_ghost(&self, row: &GhostRow) -> StoreResult<GhostRow>;
    fn get_ghost(&self, platform: Platform, remote_user_id: &str) -> StoreResult<Option<GhostRow>>;

    fn put_event_mapping(&self, row: &EventMappingRow) -> StoreResult<()>;
    /// QUOTE-1: `remote_message_id → matrix_event_id`.
    fn get_matrix_event_id(
        &self,
        platform: Platform,
        remote_message_id: &str,
    ) -> StoreResult<Option<String>>;
    /// QUOTE-3: `matrix_event_id → (platform, remote_message_id)`.
    fn get_remote_message_id(&self, matrix_event_id: &str) -> StoreResult<Option<RemoteRef>>;

    /// DEDUP-1/2: is `(platform, remote_message_id, direction)` seen within TTL?
    fn dedup_check(
        &self,
        platform: Platform,
        remote_message_id: &str,
        direction: Direction,
        now_ms: i64,
        ttl_ms: i64,
    ) -> StoreResult<bool>;
    fn dedup_mark(
        &self,
        platform: Platform,
        remote_message_id: &str,
        direction: Direction,
        now_ms: i64,
    ) -> StoreResult<()>;
    /// DEDUP-5: prune rows older than TTL; returns the number deleted.
    fn dedup_prune(&self, now_ms: i64, ttl_ms: i64) -> StoreResult<usize>;

    fn outbox_enqueue(&self, row: &OutboxEnqueue) -> StoreResult<i64>;
    /// Due rows, per-conversation FIFO (`remote_conversation_id, created_at, id`).
    fn outbox_due(&self, now_ms: i64, limit: usize) -> StoreResult<Vec<OutboxRow>>;
    fn outbox_update(&self, id: i64, attempts: i64, next_attempt_at: i64) -> StoreResult<()>;
    fn outbox_remove(&self, id: i64) -> StoreResult<()>;
    /// M6/I.11 `!retry-failed`: reset `attempts=0` and re-due every row that has
    /// already failed at least once; returns how many rows were re-queued.
    fn outbox_requeue_failed(&self, now_ms: i64) -> StoreResult<usize>;

    fn put_session(&self, row: &SessionRow) -> StoreResult<()>;
    fn get_session(&self, platform: Platform, account_id: &str) -> StoreResult<Option<SessionRow>>;
}
