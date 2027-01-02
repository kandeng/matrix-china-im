//! Ported pacing (design.md Part N / D.3.1): human-like typing delay + daily send
//! cap. Deterministic: an injectable seeded RNG (mulberry32) keeps the
//! conformance vectors reproducible across TS and Rust.
//! Mirrors `packages/core/src/pacing.ts`.

use serde::Serialize;

/// Pacing configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PacingConfig {
    pub ms_per_char: i64,
    pub min_delay_ms: i64,
    pub max_delay_ms: i64,
    pub daily_cap: i64,
}

/// Default pacing configuration.
pub const DEFAULT_PACING_CONFIG: PacingConfig = PacingConfig {
    ms_per_char: 12,
    min_delay_ms: 400,
    max_delay_ms: 8000,
    daily_cap: 500,
};

/// Small deterministic PRNG (mulberry32) — bit-identical to the TS closure.
#[derive(Debug, Clone)]
pub struct Mulberry32 {
    a: u32,
}

impl Mulberry32 {
    /// Seed a new generator (equivalent to `mulberry32(seed)` in TS).
    pub fn new(seed: u32) -> Self {
        Self { a: seed }
    }

    /// Next raw 32-bit state output (the `(t ^ (t >>> 14)) >>> 0` value).
    pub fn next_u32(&mut self) -> u32 {
        self.a = self.a.wrapping_add(0x6d2b_79f5);
        let a = self.a;
        let mut t = (a ^ (a >> 15)).wrapping_mul(1 | a);
        t = (t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t))) ^ t;
        t ^ (t >> 14)
    }

    /// Next value in `[0, 1)` (equivalent to the TS generator's return).
    pub fn next_f64(&mut self) -> f64 {
        self.next_u32() as f64 / 4_294_967_296.0
    }
}

/// Typing delay for a body of `chars`, jittered within `[0.8, 1.2)` of the clamped base.
pub fn typing_delay(chars: i64, cfg: &PacingConfig, rng: &mut Mulberry32) -> i64 {
    let base = cfg
        .max_delay_ms
        .min(cfg.min_delay_ms.max(chars * cfg.ms_per_char));
    let factor = 0.8 + rng.next_f64() * 0.4;
    ((base as f64) * factor).floor() as i64
}

/// Daily send cap verdict (ERR-1 taxonomy: `SendCapError`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum CapResult {
    Send { send: bool },
    Block { send: bool, error: &'static str },
}

/// Daily send cap gate.
pub fn check_daily_cap(count: i64, daily_cap: i64) -> CapResult {
    if count >= daily_cap {
        CapResult::Block {
            send: false,
            error: "SendCapError",
        }
    } else {
        CapResult::Send { send: true }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delay_within_band() {
        let cfg = PacingConfig {
            ms_per_char: 10,
            min_delay_ms: 200,
            max_delay_ms: 5000,
            daily_cap: 500,
        };
        let mut rng = Mulberry32::new(1);
        let d = typing_delay(100, &cfg, &mut rng);
        assert!((800..=1200).contains(&d), "delay {d} out of band");
    }

    #[test]
    fn cap_gate() {
        assert_eq!(check_daily_cap(99, 100), CapResult::Send { send: true });
        assert_eq!(
            check_daily_cap(100, 100),
            CapResult::Block {
                send: false,
                error: "SendCapError"
            }
        );
    }
}
