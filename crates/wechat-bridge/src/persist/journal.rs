//! The durable custody journal (design.md Part H, D7 replay-safety). WeChat is the
//! only bridge that relies on a durable custody journal: `custody.jsonl` records the
//! lifecycle of every outbound send so a crash/restart never loses or double-sends a
//! message. Mirrors the `core.mjs` `Journal` permission/durability rules:
//!
//! - directory `0700`, file `0600` (never world-readable);
//! - every append is flushed + `fsync`'d before it is considered durable;
//! - compaction rewrites via a temp file + **atomic rename** (+ dir `fsync`), so a
//!   crash mid-rewrite leaves either the old or the new file, never a torn one;
//! - replay tolerates a torn trailing line (a partial append before a crash).

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::core::types::Platform;

/// Lifecycle state of a custodied outbound send.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CustodyState {
    /// Accepted from Matrix, persisted, not yet handed to the backend.
    Queued,
    /// Handed to the backend / accepted by the remote.
    Sent,
    /// Confirmed durable on the remote (echo/ack observed).
    Acked,
    /// Terminally failed (will not be retried).
    Failed,
}

/// One journal line. `idempotency_key` is the DEDUP-4 key that makes replay safe:
/// on restart the bridge skips any send whose key already reached `Sent`/`Acked`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustodyEntry {
    pub seq: u64,
    pub ts: i64,
    pub state: CustodyState,
    pub platform: Platform,
    pub remote_conversation_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_message_id: Option<String>,
    pub idempotency_key: String,
}

/// The append-only custody journal at `<dir>/custody.jsonl`.
pub struct CustodyJournal {
    dir: PathBuf,
    path: PathBuf,
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32) -> std::io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn create_file_0600(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(path)
}

#[cfg(not(unix))]
fn create_file_0600(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().create(true).append(true).open(path)
}

impl CustodyJournal {
    /// Open (creating if needed) the journal rooted at `dir`. The directory is
    /// created `0700` and `custody.jsonl` is created `0600`.
    pub fn open(dir: impl Into<PathBuf>) -> std::io::Result<Self> {
        let dir = dir.into();
        fs::create_dir_all(&dir)?;
        set_mode(&dir, 0o700)?;
        let path = dir.join("custody.jsonl");
        // Create with 0600 if absent, then force the mode in case it pre-existed.
        create_file_0600(&path)?;
        set_mode(&path, 0o600)?;
        Ok(Self { dir, path })
    }

    /// The journal file path (`<dir>/custody.jsonl`).
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Append one entry durably (write line → flush → `fsync`).
    pub fn append(&self, entry: &CustodyEntry) -> std::io::Result<()> {
        let mut line = serde_json::to_vec(entry)?;
        line.push(b'\n');
        let mut file = create_file_0600(&self.path)?;
        file.write_all(&line)?;
        file.flush()?;
        file.sync_all()?;
        Ok(())
    }

    /// Replay all durable entries, tolerating a torn trailing line (partial append
    /// before a crash). Unparseable lines are skipped, never fatal.
    pub fn replay(&self) -> std::io::Result<Vec<CustodyEntry>> {
        if !self.path.exists() {
            return Ok(Vec::new());
        }
        let file = File::open(&self.path)?;
        let reader = BufReader::new(file);
        let mut out = Vec::new();
        for line in reader.lines() {
            let line = line?;
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(entry) = serde_json::from_str::<CustodyEntry>(trimmed) {
                out.push(entry);
            }
            // A line that fails to parse is a torn tail; skip it (replay-safe).
        }
        Ok(out)
    }

    /// The set of idempotency keys that already reached `Sent`/`Acked`. On restart
    /// the bridge MUST skip these so a replayed send is not effected twice (D7).
    pub fn completed_keys(&self) -> std::io::Result<HashSet<String>> {
        let mut keys = HashSet::new();
        for entry in self.replay()? {
            if matches!(entry.state, CustodyState::Sent | CustodyState::Acked) {
                keys.insert(entry.idempotency_key);
            }
        }
        Ok(keys)
    }

    /// `true` if `idempotency_key` was already sent/acked (replay → no-op).
    pub fn is_already_sent(&self, idempotency_key: &str) -> std::io::Result<bool> {
        Ok(self.completed_keys()?.contains(idempotency_key))
    }

    /// The next monotonic sequence number (max existing `seq` + 1; `0` if empty).
    pub fn next_seq(&self) -> std::io::Result<u64> {
        Ok(self
            .replay()?
            .iter()
            .map(|e| e.seq)
            .max()
            .map(|m| m + 1)
            .unwrap_or(0))
    }

    /// Compaction: atomically rewrite the journal to exactly `entries` (write a
    /// `0600` temp file → `fsync` → rename over the target → `fsync` the dir), so a
    /// crash leaves either the old or the new file, never a torn one.
    pub fn checkpoint(&self, entries: &[CustodyEntry]) -> std::io::Result<()> {
        let tmp = self.dir.join("custody.jsonl.tmp");
        {
            let mut file = create_file_0600(&tmp)?;
            // create_file_0600 opens in append mode; truncate any stale tmp first.
            file.set_len(0)?;
            for entry in entries {
                let mut line = serde_json::to_vec(entry)?;
                line.push(b'\n');
                file.write_all(&line)?;
            }
            file.flush()?;
            file.sync_all()?;
        }
        set_mode(&tmp, 0o600)?;
        fs::rename(&tmp, &self.path)?;
        // fsync the directory so the rename itself is durable.
        if let Ok(dir) = File::open(&self.dir) {
            let _ = dir.sync_all();
        }
        Ok(())
    }
}
