//! The `media-cache/` eviction janitor (design.md D.3.1 — bounded, identity-gated).
//!
//! agent-wechat's `media-cache/` may grow unbounded, so the bridge runs a janitor
//! (hourly + on startup) enforcing `wechat_media_cache_max_bytes` and/or
//! `wechat_media_cache_max_age_sec`, evicting **oldest-first** until under the cap.
//! It is **identity-gated** (like the I.5 stop-sweep): it only ever scans/deletes
//! files under the configured `media-cache/` subtree — NEVER `profile/`,
//! `credentials/`, or the `jobs/`/`events/` journal — and skips files modified
//! within `wechat_media_cache_grace_sec` (~300s) to avoid racing an in-flight
//! download/upload. `max_bytes: 0` disables the janitor (defer to upstream).
//!
//! The eviction PLAN is pure ([`MediaCacheJanitor::plan_eviction`]) and unit-tested
//! with synthetic clocks; [`MediaCacheJanitor::run`] applies it to the real tree.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// Janitor configuration (the `wechat_media_cache_*` knobs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MediaCacheConfig {
    /// `wechat_media_cache_max_bytes`; `0` disables the janitor entirely.
    pub max_bytes: u64,
    /// `wechat_media_cache_max_age_sec`; `None` = no age-based eviction.
    pub max_age_sec: Option<u64>,
    /// `wechat_media_cache_grace_sec`; never evict a file newer than this (~300s).
    pub grace_sec: u64,
}

/// The default janitor config: 512 MiB cap, 7-day max age, 300s grace.
pub const DEFAULT_MEDIA_CACHE_CONFIG: MediaCacheConfig = MediaCacheConfig {
    max_bytes: 512 * 1024 * 1024,
    max_age_sec: Some(7 * 24 * 3600),
    grace_sec: 300,
};

/// One cache file: its path, size, and mtime (ms since epoch).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CacheEntry {
    pub path: PathBuf,
    pub size: u64,
    pub mtime_ms: i64,
}

/// Outcome of a [`MediaCacheJanitor::run`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct EvictionReport {
    pub scanned: usize,
    pub evicted: usize,
    pub freed_bytes: u64,
}

fn mtime_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The identity-gated `media-cache/` janitor.
pub struct MediaCacheJanitor {
    dir: PathBuf,
}

impl MediaCacheJanitor {
    /// A janitor scoped to `dir` (the `media-cache/` subtree — never anything else).
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Recursively enumerate regular files under the scoped dir.
    pub fn scan(&self) -> std::io::Result<Vec<CacheEntry>> {
        let mut out = Vec::new();
        self.scan_into(&self.dir, &mut out)?;
        Ok(out)
    }

    fn scan_into(&self, dir: &Path, out: &mut Vec<CacheEntry>) -> std::io::Result<()> {
        if !dir.exists() {
            return Ok(());
        }
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            let ft = entry.file_type()?;
            if ft.is_dir() {
                self.scan_into(&path, out)?;
            } else if ft.is_file() {
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                let mtime = mtime_ms(&path);
                out.push(CacheEntry {
                    path,
                    size,
                    mtime_ms: mtime,
                });
            }
            // Symlinks and other non-regular entries are ignored (identity-gated).
        }
        Ok(())
    }

    /// The PURE eviction plan: which entries to delete, oldest-first, given `now_ms`.
    ///
    /// 1. `max_bytes == 0` → disabled (empty plan).
    /// 2. Grace-protected files (`now - mtime < grace`) are NEVER evicted (but still
    ///    count toward the total size).
    /// 3. Age-based: evict eligible files older than `max_age_sec`.
    /// 4. Size-based: evict remaining eligible files oldest-first until the running
    ///    total (all files minus evicted) is `<= max_bytes`.
    pub fn plan_eviction(
        entries: &[CacheEntry],
        now_ms: i64,
        cfg: &MediaCacheConfig,
    ) -> Vec<PathBuf> {
        if cfg.max_bytes == 0 {
            return Vec::new();
        }
        let grace_ms = cfg.grace_sec.saturating_mul(1000) as i64;
        let age_ms = cfg.max_age_ms();

        // Eligible = not grace-protected.
        let mut eligible: Vec<&CacheEntry> = entries
            .iter()
            .filter(|e| now_ms.saturating_sub(e.mtime_ms) >= grace_ms)
            .collect();
        // Oldest-first for deterministic eviction.
        eligible.sort_by_key(|e| e.mtime_ms);

        let mut total: u64 = entries.iter().map(|e| e.size).sum();
        let mut plan: Vec<PathBuf> = Vec::new();
        let mut evicted = vec![false; eligible.len()];

        // 3. Age-based eviction (oldest-first order already established).
        if let Some(max_age) = age_ms {
            for (i, e) in eligible.iter().enumerate() {
                if now_ms.saturating_sub(e.mtime_ms) >= max_age {
                    total = total.saturating_sub(e.size);
                    evicted[i] = true;
                    plan.push(e.path.clone());
                }
            }
        }

        // 4. Size-based eviction over the remaining eligible set, oldest-first.
        for (i, e) in eligible.iter().enumerate() {
            if total <= cfg.max_bytes {
                break;
            }
            if evicted[i] {
                continue;
            }
            total = total.saturating_sub(e.size);
            evicted[i] = true;
            plan.push(e.path.clone());
        }

        plan
    }

    /// Scan + plan + delete. Only files under the scoped dir are ever removed.
    pub fn run(&self, now_ms: i64, cfg: &MediaCacheConfig) -> std::io::Result<EvictionReport> {
        let entries = self.scan()?;
        let plan = Self::plan_eviction(&entries, now_ms, cfg);
        let mut report = EvictionReport {
            scanned: entries.len(),
            evicted: 0,
            freed_bytes: 0,
        };
        for path in &plan {
            // Identity-gate: refuse to delete anything outside the scoped subtree.
            if !path.starts_with(&self.dir) {
                continue;
            }
            let size = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
            match fs::remove_file(path) {
                Ok(()) => {
                    report.evicted += 1;
                    report.freed_bytes += size;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
        }
        Ok(report)
    }
}

impl MediaCacheConfig {
    /// The max age in ms, if configured.
    fn max_age_ms(&self) -> Option<i64> {
        self.max_age_sec.map(|s| s.saturating_mul(1000) as i64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, size: u64, mtime_ms: i64) -> CacheEntry {
        CacheEntry {
            path: PathBuf::from(format!("/cache/{name}")),
            size,
            mtime_ms,
        }
    }

    const NOW: i64 = 1_000_000_000;

    #[test]
    fn disabled_when_max_bytes_zero() {
        let entries = vec![entry("a", 10, NOW - 999_999)];
        let cfg = MediaCacheConfig {
            max_bytes: 0,
            max_age_sec: Some(1),
            grace_sec: 0,
        };
        assert!(MediaCacheJanitor::plan_eviction(&entries, NOW, &cfg).is_empty());
    }

    #[test]
    fn grace_protects_recent_files() {
        // A file modified 10s ago with a 300s grace is never evicted, even if the
        // size cap would otherwise demand it.
        let entries = vec![entry("fresh", 1000, NOW - 10_000)];
        let cfg = MediaCacheConfig {
            max_bytes: 1,
            max_age_sec: None,
            grace_sec: 300,
        };
        assert!(MediaCacheJanitor::plan_eviction(&entries, NOW, &cfg).is_empty());
    }

    #[test]
    fn age_based_eviction() {
        let entries = vec![
            entry("old", 10, NOW - 8_000_000), // 8000s old
            entry("new", 10, NOW - 1_000),     // 1s old
        ];
        let cfg = MediaCacheConfig {
            max_bytes: 1_000_000, // size cap not binding
            max_age_sec: Some(3600),
            grace_sec: 0,
        };
        let plan = MediaCacheJanitor::plan_eviction(&entries, NOW, &cfg);
        assert_eq!(plan, vec![PathBuf::from("/cache/old")]);
    }

    #[test]
    fn size_based_eviction_is_oldest_first_until_under_cap() {
        let entries = vec![
            entry("newest", 100, NOW - 1_000),
            entry("middle", 100, NOW - 50_000),
            entry("oldest", 100, NOW - 90_000),
        ];
        // total 300, cap 150 → must free >=150 → evict oldest(100)+middle(100)=200.
        let cfg = MediaCacheConfig {
            max_bytes: 150,
            max_age_sec: None,
            grace_sec: 0,
        };
        let plan = MediaCacheJanitor::plan_eviction(&entries, NOW, &cfg);
        assert_eq!(
            plan,
            vec![
                PathBuf::from("/cache/oldest"),
                PathBuf::from("/cache/middle")
            ]
        );
    }

    #[test]
    fn grace_files_count_toward_total_but_are_not_evicted() {
        let entries = vec![
            entry("protected", 200, NOW - 1_000),   // within grace (1s old)
            entry("evictable", 200, NOW - 900_000), // outside grace (900s old)
        ];
        // total 400, cap 250 → must free 150, but only the old file is eligible.
        let cfg = MediaCacheConfig {
            max_bytes: 250,
            max_age_sec: None,
            grace_sec: 300,
        };
        let plan = MediaCacheJanitor::plan_eviction(&entries, NOW, &cfg);
        assert_eq!(plan, vec![PathBuf::from("/cache/evictable")]);
    }

    #[test]
    fn run_deletes_planned_files_under_the_scoped_dir() {
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("media-cache");
        fs::create_dir_all(&cache).unwrap();
        fs::write(cache.join("a.bin"), vec![0u8; 100]).unwrap();
        fs::write(cache.join("b.bin"), vec![0u8; 100]).unwrap();

        let janitor = MediaCacheJanitor::new(&cache);
        assert_eq!(janitor.scan().unwrap().len(), 2);

        // grace 0 + max_age 0 → every file is age-eligible → all evicted.
        let cfg = MediaCacheConfig {
            max_bytes: 1,
            max_age_sec: Some(0),
            grace_sec: 0,
        };
        let now = mtime_ms(&cache.join("a.bin")) + 1_000;
        let report = janitor.run(now, &cfg).unwrap();
        assert_eq!(report.scanned, 2);
        assert_eq!(report.evicted, 2);
        assert_eq!(report.freed_bytes, 200);
        assert!(!cache.join("a.bin").exists());
        assert!(!cache.join("b.bin").exists());
    }
}
