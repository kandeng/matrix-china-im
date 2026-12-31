//! `SqliteMappingStore`: the durable, production [`MappingStore`] (DESIGN.md Part H).
//! A native Rust projection of `packages/core/src/sqlite-store.ts`.
//!
//! One SQLite file per bridge, WAL journalled, `synchronous=NORMAL`. Portal/ghost
//! creation is a single atomic statement (`INSERT OR IGNORE` / `ON CONFLICT`) so it
//! is idempotent and race-safe (ID-1/ID-2), matching the TypeScript store exactly.
//! `rusqlite` is built with the `bundled` feature so there is no system `libsqlite3`
//! dependency — the Rust analogue of better-sqlite3's prebuilt-binary approach.

use rusqlite::{params, Connection, OptionalExtension};

use crate::core::types::Platform;

use super::store::{
    Direction, EventMappingRow, GhostRow, MappingStore, OutboxEnqueue, OutboxRow, PortalRow,
    RemoteRef, SessionRow, StoreError, StoreResult,
};

/// The durable schema. Byte-for-byte the same tables/columns/indices/PKs as the
/// TypeScript `SCHEMA` constant so the two stores are interchangeable on disk.
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS portal_rooms (
  platform               TEXT NOT NULL,
  remote_conversation_id TEXT NOT NULL,
  matrix_room_id         TEXT NOT NULL,
  created_at             INTEGER NOT NULL,
  PRIMARY KEY (platform, remote_conversation_id)
);
CREATE INDEX IF NOT EXISTS idx_portal_rooms_room ON portal_rooms(matrix_room_id);
CREATE TABLE IF NOT EXISTS ghost_users (
  platform       TEXT NOT NULL,
  remote_user_id TEXT NOT NULL,
  matrix_user_id TEXT NOT NULL,
  display_name   TEXT NOT NULL,
  avatar_url     TEXT,
  updated_at     INTEGER NOT NULL,
  last_seen_at   INTEGER NOT NULL,
  PRIMARY KEY (platform, remote_user_id)
);
CREATE TABLE IF NOT EXISTS event_mapping (
  platform          TEXT NOT NULL,
  remote_message_id TEXT NOT NULL,
  matrix_event_id   TEXT NOT NULL,
  direction         TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  PRIMARY KEY (platform, remote_message_id)
);
CREATE INDEX IF NOT EXISTS idx_event_mapping_event ON event_mapping(matrix_event_id);
CREATE TABLE IF NOT EXISTS dedup (
  platform          TEXT NOT NULL,
  remote_message_id TEXT NOT NULL,
  direction         TEXT NOT NULL,
  seen_at           INTEGER NOT NULL,
  PRIMARY KEY (platform, remote_message_id, direction)
);
CREATE TABLE IF NOT EXISTS outbox (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  platform               TEXT NOT NULL,
  remote_conversation_id TEXT NOT NULL,
  payload_json           TEXT NOT NULL,
  attempts               INTEGER NOT NULL DEFAULT 0,
  next_attempt_at        INTEGER NOT NULL,
  created_at             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(next_attempt_at);
CREATE TABLE IF NOT EXISTS adapter_session (
  platform   TEXT NOT NULL,
  account_id TEXT NOT NULL,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (platform, account_id)
);
";

fn parse_platform(value: String) -> StoreResult<Platform> {
    Platform::parse(&value).ok_or(StoreError::InvalidPlatform(value))
}

/// The durable SQLite-backed [`MappingStore`]. The connection is closed on [`Drop`].
pub struct SqliteMappingStore {
    conn: Connection,
}

impl SqliteMappingStore {
    /// Open (creating if needed) the store at `path`. Use `":memory:"` for an
    /// ephemeral store (no WAL, matching the TypeScript `:memory:` special-case).
    pub fn open(path: &str) -> StoreResult<Self> {
        let conn = Connection::open(path)?;
        if path != ":memory:" {
            conn.pragma_update(None, "journal_mode", "WAL")?;
        }
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.execute_batch(SCHEMA)?;
        Ok(Self { conn })
    }

    /// An ephemeral in-memory store (test convenience; mirrors `new SqliteMappingStore(":memory:")`).
    pub fn in_memory() -> StoreResult<Self> {
        Self::open(":memory:")
    }
}

impl MappingStore for SqliteMappingStore {
    fn upsert_portal(&self, row: &PortalRow) -> StoreResult<PortalRow> {
        // Atomic ID-2 upsert: INSERT OR IGNORE then read back the winner, in one txn.
        let tx = self.conn.unchecked_transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO portal_rooms(platform, remote_conversation_id, matrix_room_id, created_at) VALUES (?,?,?,?)",
            params![row.platform.as_str(), row.remote_conversation_id, row.matrix_room_id, row.created_at],
        )?;
        let winner = tx
            .query_row(
                "SELECT platform, remote_conversation_id, matrix_room_id, created_at FROM portal_rooms WHERE platform=? AND remote_conversation_id=?",
                params![row.platform.as_str(), row.remote_conversation_id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                    ))
                },
            )
            .optional()?;
        tx.commit()?;
        // The platform column is bound from `row.platform.as_str()`, so the winner's
        // platform always equals `row.platform`; we keep the caller's enum directly.
        Ok(match winner {
            Some((_p, conv, room, created)) => PortalRow {
                platform: row.platform,
                remote_conversation_id: conv,
                matrix_room_id: room,
                created_at: created,
            },
            None => row.clone(),
        })
    }

    fn get_portal_by_remote(
        &self,
        platform: Platform,
        remote_conversation_id: &str,
    ) -> StoreResult<Option<PortalRow>> {
        let r = self
            .conn
            .prepare(
                "SELECT platform, remote_conversation_id, matrix_room_id, created_at FROM portal_rooms WHERE platform=? AND remote_conversation_id=?",
            )?
            .query_row(params![platform.as_str(), remote_conversation_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })
            .optional()?;
        match r {
            Some((p, conv, room, created)) => Ok(Some(PortalRow {
                platform: parse_platform(p)?,
                remote_conversation_id: conv,
                matrix_room_id: room,
                created_at: created,
            })),
            None => Ok(None),
        }
    }

    fn get_portal_by_room(&self, matrix_room_id: &str) -> StoreResult<Option<PortalRow>> {
        let r = self
            .conn
            .prepare(
                "SELECT platform, remote_conversation_id, matrix_room_id, created_at FROM portal_rooms WHERE matrix_room_id=? LIMIT 1",
            )?
            .query_row(params![matrix_room_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })
            .optional()?;
        match r {
            Some((p, conv, room, created)) => Ok(Some(PortalRow {
                platform: parse_platform(p)?,
                remote_conversation_id: conv,
                matrix_room_id: room,
                created_at: created,
            })),
            None => Ok(None),
        }
    }

    fn portal_count(&self) -> StoreResult<usize> {
        let n: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM portal_rooms", [], |r| r.get(0))?;
        Ok(n.max(0) as usize)
    }

    fn upsert_ghost(&self, row: &GhostRow) -> StoreResult<GhostRow> {
        self.conn.execute(
            "INSERT INTO ghost_users(platform, remote_user_id, matrix_user_id, display_name, avatar_url, updated_at, last_seen_at)
             VALUES (?,?,?,?,?,?,?)
             ON CONFLICT(platform, remote_user_id) DO UPDATE SET
               display_name=excluded.display_name,
               avatar_url=excluded.avatar_url,
               updated_at=excluded.updated_at,
               last_seen_at=excluded.last_seen_at",
            params![
                row.platform.as_str(),
                row.remote_user_id,
                row.matrix_user_id,
                row.display_name,
                row.avatar_url,
                row.updated_at,
                row.last_seen_at
            ],
        )?;
        Ok(self
            .get_ghost(row.platform, &row.remote_user_id)?
            .unwrap_or_else(|| row.clone()))
    }

    fn get_ghost(&self, platform: Platform, remote_user_id: &str) -> StoreResult<Option<GhostRow>> {
        let r = self
            .conn
            .prepare(
                "SELECT platform, remote_user_id, matrix_user_id, display_name, avatar_url, updated_at, last_seen_at FROM ghost_users WHERE platform=? AND remote_user_id=?",
            )?
            .query_row(params![platform.as_str(), remote_user_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, i64>(5)?,
                    r.get::<_, i64>(6)?,
                ))
            })
            .optional()?;
        match r {
            Some((p, uid, mxid, name, avatar, updated, seen)) => Ok(Some(GhostRow {
                platform: parse_platform(p)?,
                remote_user_id: uid,
                matrix_user_id: mxid,
                display_name: name,
                avatar_url: avatar,
                updated_at: updated,
                last_seen_at: seen,
            })),
            None => Ok(None),
        }
    }

    fn put_event_mapping(&self, row: &EventMappingRow) -> StoreResult<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO event_mapping(platform, remote_message_id, matrix_event_id, direction, created_at) VALUES (?,?,?,?,?)",
            params![
                row.platform.as_str(),
                row.remote_message_id,
                row.matrix_event_id,
                row.direction.as_str(),
                row.created_at
            ],
        )?;
        Ok(())
    }

    fn get_matrix_event_id(
        &self,
        platform: Platform,
        remote_message_id: &str,
    ) -> StoreResult<Option<String>> {
        let r = self
            .conn
            .prepare(
                "SELECT matrix_event_id FROM event_mapping WHERE platform=? AND remote_message_id=?",
            )?
            .query_row(params![platform.as_str(), remote_message_id], |r| {
                r.get::<_, String>(0)
            })
            .optional()?;
        Ok(r)
    }

    fn get_remote_message_id(&self, matrix_event_id: &str) -> StoreResult<Option<RemoteRef>> {
        let r = self
            .conn
            .prepare(
                "SELECT platform, remote_message_id FROM event_mapping WHERE matrix_event_id=? LIMIT 1",
            )?
            .query_row(params![matrix_event_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .optional()?;
        match r {
            Some((p, rid)) => Ok(Some(RemoteRef {
                platform: parse_platform(p)?,
                remote_message_id: rid,
            })),
            None => Ok(None),
        }
    }

    fn dedup_check(
        &self,
        platform: Platform,
        remote_message_id: &str,
        direction: Direction,
        now_ms: i64,
        ttl_ms: i64,
    ) -> StoreResult<bool> {
        let seen = self
            .conn
            .prepare(
                "SELECT seen_at FROM dedup WHERE platform=? AND remote_message_id=? AND direction=?",
            )?
            .query_row(
                params![platform.as_str(), remote_message_id, direction.as_str()],
                |r| r.get::<_, i64>(0),
            )
            .optional()?;
        Ok(match seen {
            Some(seen_at) => now_ms - seen_at <= ttl_ms,
            None => false,
        })
    }

    fn dedup_mark(
        &self,
        platform: Platform,
        remote_message_id: &str,
        direction: Direction,
        now_ms: i64,
    ) -> StoreResult<()> {
        self.conn.execute(
            "INSERT INTO dedup(platform, remote_message_id, direction, seen_at) VALUES (?,?,?,?)
             ON CONFLICT(platform, remote_message_id, direction) DO UPDATE SET seen_at=excluded.seen_at",
            params![platform.as_str(), remote_message_id, direction.as_str(), now_ms],
        )?;
        Ok(())
    }

    fn dedup_prune(&self, now_ms: i64, ttl_ms: i64) -> StoreResult<usize> {
        let n = self.conn.execute(
            "DELETE FROM dedup WHERE seen_at < ?",
            params![now_ms - ttl_ms],
        )?;
        Ok(n)
    }

    fn outbox_enqueue(&self, row: &OutboxEnqueue) -> StoreResult<i64> {
        self.conn.execute(
            "INSERT INTO outbox(platform, remote_conversation_id, payload_json, attempts, next_attempt_at, created_at) VALUES (?,?,?,0,?,?)",
            params![
                row.platform.as_str(),
                row.remote_conversation_id,
                row.payload_json,
                row.next_attempt_at,
                row.created_at
            ],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    fn outbox_due(&self, now_ms: i64, limit: usize) -> StoreResult<Vec<OutboxRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, platform, remote_conversation_id, payload_json, attempts, next_attempt_at, created_at FROM outbox WHERE next_attempt_at <= ? ORDER BY remote_conversation_id ASC, created_at ASC, id ASC LIMIT ?",
        )?;
        let rows = stmt
            .query_map(params![now_ms, limit as i64], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, i64>(5)?,
                    r.get::<_, i64>(6)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let mut out = Vec::with_capacity(rows.len());
        for (id, p, conv, payload, attempts, next, created) in rows {
            out.push(OutboxRow {
                id,
                platform: parse_platform(p)?,
                remote_conversation_id: conv,
                payload_json: payload,
                attempts,
                next_attempt_at: next,
                created_at: created,
            });
        }
        Ok(out)
    }

    fn outbox_update(&self, id: i64, attempts: i64, next_attempt_at: i64) -> StoreResult<()> {
        self.conn.execute(
            "UPDATE outbox SET attempts=?, next_attempt_at=? WHERE id=?",
            params![attempts, next_attempt_at, id],
        )?;
        Ok(())
    }

    fn outbox_remove(&self, id: i64) -> StoreResult<()> {
        self.conn
            .execute("DELETE FROM outbox WHERE id=?", params![id])?;
        Ok(())
    }

    fn outbox_requeue_failed(&self, now_ms: i64) -> StoreResult<usize> {
        let changed = self.conn.execute(
            "UPDATE outbox SET attempts=0, next_attempt_at=? WHERE attempts > 0",
            params![now_ms],
        )?;
        Ok(changed)
    }

    fn put_session(&self, row: &SessionRow) -> StoreResult<()> {
        self.conn.execute(
            "INSERT INTO adapter_session(platform, account_id, state_json, updated_at) VALUES (?,?,?,?)
             ON CONFLICT(platform, account_id) DO UPDATE SET state_json=excluded.state_json, updated_at=excluded.updated_at",
            params![row.platform.as_str(), row.account_id, row.state_json, row.updated_at],
        )?;
        Ok(())
    }

    fn get_session(&self, platform: Platform, account_id: &str) -> StoreResult<Option<SessionRow>> {
        let r = self
            .conn
            .prepare(
                "SELECT platform, account_id, state_json, updated_at FROM adapter_session WHERE platform=? AND account_id=?",
            )?
            .query_row(params![platform.as_str(), account_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })
            .optional()?;
        match r {
            Some((p, acct, state, updated)) => Ok(Some(SessionRow {
                platform: parse_platform(p)?,
                account_id: acct,
                state_json: state,
                updated_at: updated,
            })),
            None => Ok(None),
        }
    }
}
