//! I.5 PID-file helpers (design.md Part I.5, M8) — a native Rust projection of
//! `packages/core/src/pid-file.ts`.
//!
//! `deploy/scripts/stop.sh` must never kill on a port number alone: a freed port
//! can be grabbed by an unrelated process. The PID file is the primary identity
//! anchor — each bridge publishes `$XDG_RUNTIME_DIR/matrix-china/<bridge>.pid`
//! on start (systemd pre-creates the dir via `RuntimeDirectory=matrix-china`),
//! and stop.sh re-verifies `/proc/<pid>/cmdline` + ownership before signalling
//! (PID-reuse guard). The port sweep is only the fallback for hand-started
//! processes that wrote no PID file.
//!
//! Degrade-safe by design: an unset `XDG_RUNTIME_DIR`, an unwritable dir, or a
//! PID file held by a LIVE different process never aborts the boot — the bridge
//! starts without a PID file and stop.sh falls back to the identity-gated sweep.

use std::fs;
use std::path::{Path, PathBuf};

/// Runtime dir name under `$XDG_RUNTIME_DIR` (matches `RuntimeDirectory=matrix-china`).
pub const PID_DIR_NAME: &str = "matrix-china";

/// A held PID file. Removing the file is idempotent: it happens iff the file
/// still records THIS handle's pid, so a successor's file is never deleted. The
/// file is also removed on [`Drop`] so an early return cannot leak it.
pub struct PidFileHandle {
    pub path: PathBuf,
    pub pid: u32,
}

impl PidFileHandle {
    /// Explicitly release (remove the PID file iff it still records our pid).
    pub fn release(self) {
        // `Drop` does the work; taking `self` by value ends the lifetime here.
    }
}

impl Drop for PidFileHandle {
    fn drop(&mut self) {
        release_pid_file(&self.path, self.pid);
    }
}

/// The PID dir for a given `$XDG_RUNTIME_DIR` value (`None` when unset/empty).
pub fn pid_file_dir(xdg_runtime_dir: Option<&str>) -> Option<PathBuf> {
    match xdg_runtime_dir {
        Some(xdg) if !xdg.is_empty() => Some(Path::new(xdg).join(PID_DIR_NAME)),
        _ => None,
    }
}

/// The PID file path for one bridge (`<dir>/<bridge>.pid`).
pub fn pid_file_path(dir: &Path, bridge: &str) -> PathBuf {
    dir.join(format!("{bridge}.pid"))
}

/// Read a PID file; `None` when absent, unreadable, or not a positive integer.
pub fn read_pid_file(path: &Path) -> Option<u32> {
    let text = fs::read_to_string(path).ok()?;
    let n: u32 = text.trim().parse().ok()?;
    if n > 0 {
        Some(n)
    } else {
        None
    }
}

/// Liveness probe via `/proc/<pid>` (Linux). `false` for dead/nonexistent pids.
pub fn pid_alive(pid: u32) -> bool {
    Path::new("/proc").join(pid.to_string()).exists()
}

/// Acquire `<dir>/<bridge>.pid` (dir 0700, file 0600). A stale file (holder dead)
/// is taken over; a file held by a LIVE different pid is NEVER overwritten (two
/// bridges must not share one identity anchor). Returns `None` on any
/// refusal/failure — the caller logs and boots without a PID file.
pub fn acquire_pid_file_in(
    dir: &Path,
    bridge: &str,
    pid: u32,
    log: Option<&dyn Fn(&str)>,
) -> Option<PidFileHandle> {
    let path = pid_file_path(dir, bridge);
    if let Err(err) = create_dir_0700(dir) {
        if let Some(f) = log {
            f(&format!(
                "pid file acquire failed ({}): {err}",
                path.display()
            ));
        }
        return None;
    }
    if let Some(existing) = read_pid_file(&path) {
        if existing != pid && pid_alive(existing) {
            if let Some(f) = log {
                f(&format!(
                    "pid file {} held by live pid {existing}; booting without it",
                    path.display()
                ));
            }
            return None;
        }
    }
    if let Err(err) = write_pid_file_0600(&path, pid) {
        if let Some(f) = log {
            f(&format!(
                "pid file acquire failed ({}): {err}",
                path.display()
            ));
        }
        return None;
    }
    Some(PidFileHandle { path, pid })
}

/// Env-resolving wrapper of [`acquire_pid_file_in`] for bridge boots. Reads
/// `$XDG_RUNTIME_DIR`; degrade-safe (never aborts the caller).
pub fn acquire_pid_file(
    bridge: &str,
    pid: u32,
    log: Option<&dyn Fn(&str)>,
) -> Option<PidFileHandle> {
    match pid_file_dir(std::env::var("XDG_RUNTIME_DIR").ok().as_deref()) {
        Some(dir) => acquire_pid_file_in(&dir, bridge, pid, log),
        None => {
            if let Some(f) = log {
                f("XDG_RUNTIME_DIR unset; no pid file (stop.sh falls back to the identity-gated port sweep)");
            }
            None
        }
    }
}

/// Remove a PID file iff it still records `pid` (never delete a successor's).
pub fn release_pid_file(path: &Path, pid: u32) {
    if read_pid_file(path) == Some(pid) {
        let _ = fs::remove_file(path);
    }
}

/// `mkdir -p` with mode 0700, then a best-effort chmod (the dir may pre-exist
/// with systemd's `RuntimeDirectoryMode`).
#[cfg(unix)]
fn create_dir_0700(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    Ok(())
}

/// Write `pid\n` to `path`, creating/truncating with mode 0600.
#[cfg(unix)]
fn write_pid_file_0600(path: &Path, pid: u32) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    writeln!(file, "{pid}")?;
    Ok(())
}

#[cfg(not(unix))]
fn create_dir_0700(dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dir)
}

#[cfg(not(unix))]
fn write_pid_file_0600(path: &Path, pid: u32) -> std::io::Result<()> {
    fs::write(path, format!("{pid}\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A pid far beyond `pid_max`; `/proc/<pid>` never exists → treated as dead.
    const DEAD_PID: u32 = 99_999_999;

    #[test]
    fn dir_and_path_resolution() {
        assert_eq!(pid_file_dir(None), None);
        assert_eq!(pid_file_dir(Some("")), None);
        let dir = pid_file_dir(Some("/run/user/1000")).expect("some");
        assert_eq!(dir, Path::new("/run/user/1000/matrix-china"));
        assert_eq!(
            pid_file_path(&dir, "wechat-bridge"),
            Path::new("/run/user/1000/matrix-china/wechat-bridge.pid")
        );
    }

    #[test]
    fn acquire_read_release_roundtrip() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(PID_DIR_NAME);
        let pid = std::process::id();
        let handle = acquire_pid_file_in(&dir, "wechat-bridge", pid, None).expect("acquired");
        assert_eq!(read_pid_file(&handle.path), Some(pid));
        assert!(handle.path.exists());
        let path = handle.path.clone();
        handle.release();
        assert!(!path.exists());
    }

    #[test]
    fn refuses_live_holder_and_leaves_it_untouched() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(PID_DIR_NAME);
        fs::create_dir_all(&dir).unwrap();
        let path = pid_file_path(&dir, "wechat-bridge");
        // Our own pid is alive; a different bridge must not steal the anchor.
        let live = std::process::id();
        fs::write(&path, format!("{live}\n")).unwrap();

        let logged = std::cell::RefCell::new(String::new());
        let log = |m: &str| logged.borrow_mut().push_str(m);
        let other = if live == 1 { 2 } else { live - 1 };
        let result = acquire_pid_file_in(&dir, "wechat-bridge", other, Some(&log));
        assert!(result.is_none(), "must refuse a live holder");
        assert!(
            logged.borrow().contains("held by live pid"),
            "logs: {}",
            logged.borrow()
        );
        assert_eq!(read_pid_file(&path), Some(live), "original untouched");
    }

    #[test]
    fn takes_over_a_stale_file() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(PID_DIR_NAME);
        fs::create_dir_all(&dir).unwrap();
        let path = pid_file_path(&dir, "wechat-bridge");
        fs::write(&path, format!("{DEAD_PID}\n")).unwrap();

        let pid = std::process::id();
        let handle = acquire_pid_file_in(&dir, "wechat-bridge", pid, None).expect("takeover");
        assert_eq!(read_pid_file(&path), Some(pid));
        assert_eq!(handle.pid, pid);
    }

    #[test]
    fn release_never_deletes_a_successors_file() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(PID_DIR_NAME);
        let pid = std::process::id();
        let handle = acquire_pid_file_in(&dir, "wechat-bridge", pid, None).expect("acquired");
        // A successor rewrites the file with its own pid while we still hold it.
        let successor = DEAD_PID;
        fs::write(&handle.path, format!("{successor}\n")).unwrap();
        handle.release();
        assert_eq!(
            read_pid_file(&pid_file_path(&dir, "wechat-bridge")),
            Some(successor),
            "successor's file must survive our release"
        );
    }

    #[test]
    fn read_pid_file_rejects_malformed() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("x.pid");
        fs::write(&p, "abc\n").unwrap();
        assert_eq!(read_pid_file(&p), None);
        fs::write(&p, "0\n").unwrap();
        assert_eq!(read_pid_file(&p), None);
        fs::write(&p, "-5\n").unwrap();
        assert_eq!(read_pid_file(&p), None);
        assert_eq!(read_pid_file(&tmp.path().join("missing.pid")), None);
    }

    #[test]
    fn pid_alive_matches_proc() {
        assert!(pid_alive(std::process::id()));
        assert!(!pid_alive(DEAD_PID));
    }
}
