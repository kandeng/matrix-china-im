/**
 * Ported pacing (DESIGN.md Part N / D.3.1): human-like typing delay + daily send cap.
 * Deterministic: an injectable seeded RNG (mulberry32) keeps the conformance vectors
 * reproducible across TS and Rust.
 */
export interface PacingConfig {
  msPerChar: number;
  minDelayMs: number;
  maxDelayMs: number;
  dailyCap: number;
}

export const DEFAULT_PACING_CONFIG: PacingConfig = {
  msPerChar: 12,
  minDelayMs: 400,
  maxDelayMs: 8000,
  dailyCap: 500,
};

/** Small deterministic PRNG (seeded) so fixtures are reproducible. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Typing delay for a body of `chars`, jittered within [0.8, 1.2) of the clamped base. */
export function typingDelay(chars: number, cfg: PacingConfig, rng: () => number): number {
  const base = Math.min(cfg.maxDelayMs, Math.max(cfg.minDelayMs, chars * cfg.msPerChar));
  const factor = 0.8 + rng() * 0.4;
  return Math.floor(base * factor);
}

export type CapResult = { send: true } | { send: false; error: "SendCapError" };

/** Daily send cap gate (ERR-1 taxonomy: SendCapError). */
export function checkDailyCap(count: number, dailyCap: number): CapResult {
  return count >= dailyCap ? { send: false, error: "SendCapError" } : { send: true };
}
