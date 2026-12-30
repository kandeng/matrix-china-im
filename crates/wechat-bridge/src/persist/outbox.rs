//! Per-conversation FIFO outbox with retry/backoff + circuit-breaker (DESIGN.md
//! G.2 step 7, AMSS ERR-2/ERR-3). A native Rust projection of
//! `packages/core/src/outbox.ts`. Deterministic: the clock (`now_ms`) and RNG are
//! injected, exactly as the TypeScript `Outbox` injects `now`/`rng`.

use std::collections::HashMap;

use crate::core::types::SendResult;

use super::store::{MappingStore, OutboxEnqueue, StoreResult};

/// Outbox retry/backoff + circuit-breaker config.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutboxConfig {
    pub max_attempts: i64,
    pub base_delay_ms: i64,
    pub max_delay_ms: i64,
    pub breaker_threshold: i64,
    pub breaker_cooldown_ms: i64,
}

/// Matches `DEFAULT_OUTBOX_CONFIG` in `outbox.ts`.
pub const DEFAULT_OUTBOX_CONFIG: OutboxConfig = OutboxConfig {
    max_attempts: 5,
    base_delay_ms: 500,
    max_delay_ms: 60_000,
    breaker_threshold: 5,
    breaker_cooldown_ms: 30_000,
};

/// Circuit-breaker config (ERR-3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BreakerConfig {
    pub threshold: i64,
    pub cooldown_ms: i64,
}

/// Exponential backoff with jitter, capped at `max_delay_ms`. `attempts` is 1-based.
///
/// Mirrors `backoffDelay` in `outbox.ts`:
/// `floor(min(maxDelay, base * 2^(attempts-1)) * (0.5 + rng()*0.5))`.
pub fn backoff_delay<F>(attempts: i64, cfg: &OutboxConfig, rng: &mut F) -> i64
where
    F: FnMut() -> f64,
{
    let exp = (attempts - 1).max(0) as u32;
    let raw = cfg.base_delay_ms as f64 * 2f64.powi(exp as i32);
    let capped = raw.min(cfg.max_delay_ms as f64);
    let factor = 0.5 + rng() * 0.5; // [0.5, 1.0)
    (capped * factor).floor() as i64
}

/// Per-conversation circuit breaker (ERR-3): opens after `threshold` consecutive
/// failures, half-opens after `cooldown_ms`. Mirrors the TypeScript `CircuitBreaker`.
pub struct CircuitBreaker {
    cfg: BreakerConfig,
    failures: i64,
    opened_at: Option<i64>,
}

impl CircuitBreaker {
    pub fn new(cfg: BreakerConfig) -> Self {
        Self {
            cfg,
            failures: 0,
            opened_at: None,
        }
    }

    /// `true` when a send may be attempted (closed, or half-open after cooldown).
    pub fn allow(&self, now_ms: i64) -> bool {
        match self.opened_at {
            None => true,
            Some(opened) => now_ms - opened >= self.cfg.cooldown_ms,
        }
    }

    pub fn on_success(&mut self) {
        self.failures = 0;
        self.opened_at = None;
    }

    pub fn on_failure(&mut self, now_ms: i64) {
        self.failures += 1;
        if self.failures >= self.cfg.threshold {
            self.opened_at = Some(now_ms);
        }
    }
}

/// The FIFO outbox: enqueues payloads and drains due rows with retry/backoff +
/// per-conversation circuit-breakers. Mirrors the TypeScript `Outbox`.
pub struct Outbox<'a> {
    store: &'a dyn MappingStore,
    cfg: OutboxConfig,
    breakers: HashMap<String, CircuitBreaker>,
}

impl<'a> Outbox<'a> {
    pub fn new(store: &'a dyn MappingStore) -> Self {
        Self::with_config(store, DEFAULT_OUTBOX_CONFIG)
    }

    pub fn with_config(store: &'a dyn MappingStore, cfg: OutboxConfig) -> Self {
        Self {
            store,
            cfg,
            breakers: HashMap::new(),
        }
    }

    /// Enqueue a payload for `remote_conversation_id`, due immediately at `now_ms`.
    /// Returns the new row id.
    pub fn enqueue(
        &self,
        platform: crate::core::types::Platform,
        remote_conversation_id: &str,
        payload_json: &str,
        now_ms: i64,
    ) -> StoreResult<i64> {
        self.store.outbox_enqueue(&OutboxEnqueue {
            platform,
            remote_conversation_id: remote_conversation_id.to_string(),
            payload_json: payload_json.to_string(),
            created_at: now_ms,
            next_attempt_at: now_ms,
        })
    }

    fn breaker(&mut self, conv_id: &str) -> &mut CircuitBreaker {
        let cfg = BreakerConfig {
            threshold: self.cfg.breaker_threshold,
            cooldown_ms: self.cfg.breaker_cooldown_ms,
        };
        self.breakers
            .entry(conv_id.to_string())
            .or_insert_with(|| CircuitBreaker::new(cfg))
    }

    /// Drain due rows FIFO; retry retriable failures with backoff, drop terminal
    /// ones. `sender` is synchronous here (the async transport lands with the
    /// adapter in Batch D/E); `rng` is injected for deterministic jitter.
    /// Mirrors `Outbox.drain`.
    pub fn drain<F, R>(&mut self, now_ms: i64, rng: &mut R, sender: &F) -> StoreResult<()>
    where
        F: Fn(serde_json::Value) -> SendResult,
        R: FnMut() -> f64,
    {
        let due = self.store.outbox_due(now_ms, 100)?;
        for row in due {
            // ERR-3: skip rows whose conversation breaker is open.
            if !self.breaker(&row.remote_conversation_id).allow(now_ms) {
                continue;
            }
            let payload: serde_json::Value = match serde_json::from_str(&row.payload_json) {
                Ok(v) => v,
                Err(_) => {
                    // Malformed payload: drop it (cannot ever succeed).
                    self.store.outbox_remove(row.id)?;
                    continue;
                }
            };
            let res = sender(payload);
            if res.ok {
                self.store.outbox_remove(row.id)?;
                self.breaker(&row.remote_conversation_id).on_success();
                continue;
            }
            self.breaker(&row.remote_conversation_id).on_failure(now_ms);
            let attempts = row.attempts + 1;
            if !res.retriable || attempts >= self.cfg.max_attempts {
                // Terminal: clean reject surfaces via the caller.
                self.store.outbox_remove(row.id)?;
            } else {
                let delay = backoff_delay(attempts, &self.cfg, rng);
                self.store.outbox_update(row.id, attempts, now_ms + delay)?;
            }
        }
        Ok(())
    }
}
