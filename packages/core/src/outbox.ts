/**
 * Per-conversation FIFO outbox with retry/backoff + circuit-breaker (DESIGN.md G.2 step 7,
 * AMSS ERR-2/ERR-3). Deterministic: the clock and RNG are injected.
 */
import type { Platform, SendResult } from "./types.js";
import type { MappingStore } from "./store.js";
import type { BridgeMetrics } from "./metrics.js";

export interface OutboxConfig {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  breakerThreshold: number;
  breakerCooldownMs: number;
}

export const DEFAULT_OUTBOX_CONFIG: OutboxConfig = {
  maxAttempts: 5,
  baseDelayMs: 500,
  maxDelayMs: 60_000,
  breakerThreshold: 5,
  breakerCooldownMs: 30_000,
};

/** Exponential backoff with jitter; capped at maxDelayMs. attempts is 1-based. */
export function backoffDelay(attempts: number, cfg: OutboxConfig, rng: () => number): number {
  const exp = Math.min(cfg.maxDelayMs, cfg.baseDelayMs * Math.pow(2, Math.max(0, attempts - 1)));
  const factor = 0.5 + rng() * 0.5; // [0.5, 1.0)
  return Math.floor(exp * factor);
}

export interface BreakerConfig {
  threshold: number;
  cooldownMs: number;
}

export class CircuitBreaker {
  private failures = 0;
  private openedAt: number | null = null;
  constructor(private cfg: BreakerConfig) {}
  allow(nowMs: number): boolean {
    if (this.openedAt === null) return true;
    return nowMs - this.openedAt >= this.cfg.cooldownMs; // half-open after cooldown
  }
  onSuccess(): void {
    this.failures = 0;
    this.openedAt = null;
  }
  onFailure(nowMs: number): void {
    this.failures++;
    if (this.failures >= this.cfg.threshold) this.openedAt = nowMs;
  }
}

export class Outbox {
  private breakers = new Map<string, CircuitBreaker>();
  constructor(
    private store: MappingStore,
    private cfg: OutboxConfig = DEFAULT_OUTBOX_CONFIG,
    private now: () => number = () => Date.now(),
    private rng: () => number = Math.random,
    private metrics?: BridgeMetrics,
  ) {}

  enqueue(platform: Platform, remoteConversationId: string, payloadJson: string): number {
    const t = this.now();
    return this.store.outboxEnqueue({ platform, remoteConversationId, payloadJson, createdAt: t, nextAttemptAt: t });
  }

  private breaker(convId: string): CircuitBreaker {
    let b = this.breakers.get(convId);
    if (!b) {
      b = new CircuitBreaker({ threshold: this.cfg.breakerThreshold, cooldownMs: this.cfg.breakerCooldownMs });
      this.breakers.set(convId, b);
    }
    return b;
  }

  /** Drain due rows FIFO; retry retriable failures with backoff, drop terminal ones. */
  async drain(sender: (payload: unknown) => Promise<SendResult>): Promise<void> {
    const due = this.store.outboxDue(this.now(), 100);
    for (const row of due) {
      const br = this.breaker(row.remoteConversationId);
      if (!br.allow(this.now())) continue; // ERR-3 circuit open
      let payload: unknown;
      try {
        payload = JSON.parse(row.payloadJson);
      } catch {
        this.store.outboxRemove(row.id);
        continue;
      }
      const res = await sender(payload);
      if (res.ok) {
        this.store.outboxRemove(row.id);
        br.onSuccess();
        continue;
      }
      br.onFailure(this.now());
      const attempts = row.attempts + 1;
      if (!res.retriable || attempts >= this.cfg.maxAttempts) {
        this.store.outboxRemove(row.id); // terminal: clean reject surfaces via caller
      } else {
        const delay = backoffDelay(attempts, this.cfg, this.rng);
        this.store.outboxUpdate(row.id, attempts, this.now() + delay);
        this.metrics?.outboxRetry();
      }
    }
  }
}
