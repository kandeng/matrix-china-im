//! The QR-login PNG lifecycle (DESIGN.md D.3.1 — ephemeral, single-use).
//!
//! The QR is a short-lived login-credential surface, so its on-disk PNG is treated
//! like the custody journal: directory `0700`, file `0600`, never logged/committed.
//! Rules implemented here:
//! - `write` a fresh PNG (0600) with `generated_at`/`expires_at` (`wechat_qr_ttl_sec`),
//!   deleting any stale PNG first (regenerate-fresh);
//! - `delete` the PNG IMMEDIATELY on the backend's scan/login/fail event;
//! - `janitor` removes any PNG older than the TTL (on `!wechat login`, startup, tick);
//! - `!wechat login` never serves a stale QR — a live, unexpired, unscanned QR MAY be
//!   re-posted idempotently ([`QrState::is_live`]), otherwise regenerate fresh.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use super::backend::QrEvent;

/// QR TTL configuration (`wechat_qr_ttl_sec`, ~180s).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QrConfig {
    pub ttl_ms: i64,
}

/// The default QR TTL (180s).
pub const DEFAULT_QR_CONFIG: QrConfig = QrConfig { ttl_ms: 180_000 };

/// The tracked lifecycle state of the current QR (mirrored to `adapter_session`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QrState {
    pub generated_at: i64,
    pub expires_at: i64,
    pub scanned: bool,
}

impl QrState {
    /// A fresh, unscanned state valid for `ttl_ms` from `now_ms`.
    pub fn new(now_ms: i64, cfg: &QrConfig) -> Self {
        Self {
            generated_at: now_ms,
            expires_at: now_ms + cfg.ttl_ms,
            scanned: false, // starts unscanned
        }
    }

    /// Live = not scanned and not yet expired. Only a live QR may be re-posted.
    pub fn is_live(&self, now_ms: i64) -> bool {
        !self.scanned && now_ms < self.expires_at
    }

    /// Whole milliseconds until expiry (0 once expired).
    pub fn remaining_ms(&self, now_ms: i64) -> i64 {
        (self.expires_at - now_ms).max(0)
    }
}

/// The action the adapter should take after applying a [`QrEvent`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QrAction {
    /// Nothing changed.
    None,
    /// A fresh QR was written — surface/post it (with `remaining_ms` as the hint).
    Surface(QrState),
    /// The QR was consumed/failed/expired — the PNG is deleted; stop surfacing it.
    Deleted,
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

fn mtime_ms(path: &Path) -> Option<i64> {
    fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(SystemTime::UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

/// Manages the `qr-login.png` file (0600) and its lifecycle.
pub struct QrLoginStore {
    path: PathBuf,
}

impl QrLoginStore {
    /// A store for the PNG at `path` (e.g. `<bridge-state>/qr-login.png`).
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn exists(&self) -> bool {
        self.path.exists()
    }

    /// Read the current PNG bytes, if any (for idempotently re-posting a live QR).
    pub fn read_png(&self) -> std::io::Result<Option<Vec<u8>>> {
        if !self.path.exists() {
            return Ok(None);
        }
        fs::read(&self.path).map(Some)
    }

    /// Write a FRESH QR PNG at 0600 (parent dir 0700), deleting any stale PNG
    /// first. Returns the new tracked state.
    pub fn write(&self, png: &[u8], now_ms: i64, cfg: &QrConfig) -> std::io::Result<QrState> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
            let _ = set_mode(parent, 0o700);
        }
        // Regenerate-fresh: never append to / reuse a stale PNG.
        let _ = self.delete()?;
        {
            #[cfg(unix)]
            let mut file = {
                use std::os::unix::fs::OpenOptionsExt;
                OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .mode(0o600)
                    .open(&self.path)?
            };
            #[cfg(not(unix))]
            let mut file = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&self.path)?;
            file.write_all(png)?;
            file.flush()?;
        }
        // Belt-and-suspenders: assert 0600 even if the file pre-existed.
        set_mode(&self.path, 0o600)?;
        Ok(QrState::new(now_ms, cfg))
    }

    /// Delete the PNG immediately (idempotent). Returns true if a file was removed.
    pub fn delete(&self) -> std::io::Result<bool> {
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// Apply a backend [`QrEvent`]: `Generated` writes a fresh PNG; `Scanned` /
    /// `LoginSuccess` / `Failed` delete it immediately (single-use).
    pub fn handle_event(
        &self,
        ev: &QrEvent,
        now_ms: i64,
        cfg: &QrConfig,
    ) -> std::io::Result<QrAction> {
        match ev {
            QrEvent::Generated { png, .. } => {
                let state = self.write(png, now_ms, cfg)?;
                Ok(QrAction::Surface(state))
            }
            QrEvent::Scanned | QrEvent::LoginSuccess { .. } | QrEvent::Failed { .. } => {
                self.delete()?;
                Ok(QrAction::Deleted)
            }
        }
    }

    /// Remove the PNG if its mtime is older than the TTL (or its mtime is
    /// unreadable). Runs on `!wechat login`, startup, and a periodic tick.
    /// `now_ms` should be the real wall clock (mtime-based).
    pub fn janitor(&self, now_ms: i64, cfg: &QrConfig) -> std::io::Result<bool> {
        if !self.path.exists() {
            return Ok(false);
        }
        let expired = match mtime_ms(&self.path) {
            Some(m) => now_ms.saturating_sub(m) >= cfg.ttl_ms,
            None => true,
        };
        if expired {
            self.delete()
        } else {
            Ok(false)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn real_now_ms() -> i64 {
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
    }

    #[test]
    fn state_liveness_and_remaining() {
        let cfg = QrConfig { ttl_ms: 180_000 };
        let s = QrState::new(1_000, &cfg);
        assert!(!s.scanned);
        assert_eq!(s.expires_at, 181_000);
        assert!(s.is_live(1_000));
        assert!(s.is_live(180_999));
        assert!(!s.is_live(181_000));
        assert_eq!(s.remaining_ms(1_000), 180_000);
        assert_eq!(s.remaining_ms(200_000), 0);
        let scanned = QrState { scanned: true, ..s };
        assert!(!scanned.is_live(1_000));
    }

    #[test]
    fn write_creates_0600_png_and_returns_state() {
        let dir = tempfile::tempdir().unwrap();
        let store = QrLoginStore::new(dir.path().join("qr-login.png"));
        let state = store
            .write(b"png-bytes", 5_000, &DEFAULT_QR_CONFIG)
            .unwrap();
        assert_eq!(state.generated_at, 5_000);
        assert!(store.exists());
        assert_eq!(store.read_png().unwrap().unwrap(), b"png-bytes");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(store.path()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn write_replaces_a_stale_png() {
        let dir = tempfile::tempdir().unwrap();
        let store = QrLoginStore::new(dir.path().join("qr-login.png"));
        store.write(b"old", 1, &DEFAULT_QR_CONFIG).unwrap();
        store.write(b"new-fresh", 2, &DEFAULT_QR_CONFIG).unwrap();
        assert_eq!(store.read_png().unwrap().unwrap(), b"new-fresh");
    }

    #[test]
    fn handle_event_writes_then_deletes_on_scan() {
        let dir = tempfile::tempdir().unwrap();
        let store = QrLoginStore::new(dir.path().join("qr-login.png"));
        let action = store
            .handle_event(
                &QrEvent::Generated {
                    png: b"qr".to_vec(),
                    expires_in_ms: 180_000,
                },
                10,
                &DEFAULT_QR_CONFIG,
            )
            .unwrap();
        assert!(matches!(action, QrAction::Surface(_)));
        assert!(store.exists());

        let deleted = store
            .handle_event(&QrEvent::Scanned, 11, &DEFAULT_QR_CONFIG)
            .unwrap();
        assert_eq!(deleted, QrAction::Deleted);
        assert!(!store.exists());
        // Delete is idempotent.
        assert_eq!(
            store
                .handle_event(
                    &QrEvent::Failed { reason: "x".into() },
                    12,
                    &DEFAULT_QR_CONFIG
                )
                .unwrap(),
            QrAction::Deleted
        );
    }

    #[test]
    fn janitor_removes_only_expired_png() {
        let dir = tempfile::tempdir().unwrap();
        let store = QrLoginStore::new(dir.path().join("qr-login.png"));
        store
            .write(b"qr", real_now_ms(), &DEFAULT_QR_CONFIG)
            .unwrap();

        // Fresh (age ~0 < TTL) → kept.
        assert!(!store.janitor(real_now_ms(), &DEFAULT_QR_CONFIG).unwrap());
        assert!(store.exists());

        // Far future (age > TTL) → removed.
        let cfg = QrConfig { ttl_ms: 1_000 };
        assert!(store.janitor(real_now_ms() + 5_000, &cfg).unwrap());
        assert!(!store.exists());

        // Missing file → no-op false.
        assert!(!store.janitor(real_now_ms(), &DEFAULT_QR_CONFIG).unwrap());
    }
}
