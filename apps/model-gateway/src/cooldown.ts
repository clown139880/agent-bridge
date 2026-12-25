/**
 * In-memory cooldown state per candidate (`provider/model`, design §5.4). Never persisted:
 * a restart starts with a clean slate. Exponential backoff capped at max_cooldown_ms,
 * raised by Retry-After, cleared by one 2xx response. Each entry remembers the TokensAPI
 * request id of the error response that triggered it so later skipped attempts can name it.
 */

interface Entry { failures: number; until: number; triggerRequestId?: string }

export interface CooldownSettings { cooldownMs: number; maxCooldownMs: number }
export interface CooldownInfo { remainingMs: number; triggerRequestId?: string }

export class Cooldowns {
  private readonly entries = new Map<string, Entry>();

  /** Remaining wait and the triggering TokensAPI request id, or undefined when the candidate may be tried. */
  info(key: string, now: number): CooldownInfo | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const remaining = entry.until - now;
    if (remaining <= 0) { this.entries.delete(key); return undefined; }
    return { remainingMs: remaining, ...(entry.triggerRequestId ? { triggerRequestId: entry.triggerRequestId } : {}) };
  }

  /** Milliseconds this candidate must still wait; 0 when it may be tried. */
  blocked(key: string, now: number): number {
    return this.info(key, now)?.remainingMs ?? 0;
  }

  /** Record one retryable failure; returns the applied cooldown in ms. */
  recordFailure(key: string, now: number, settings: CooldownSettings, retryAfterOverrideMs?: number, triggerRequestId?: string): number {
    const entry = this.entries.get(key) ?? { failures: 0, until: 0 };
    entry.failures += 1;
    const backoff = Math.min(settings.maxCooldownMs, settings.cooldownMs * 2 ** (entry.failures - 1));
    const cooldown = Math.min(settings.maxCooldownMs, retryAfterOverrideMs !== undefined ? Math.max(backoff, retryAfterOverrideMs) : backoff);
    entry.until = now + cooldown;
    if (triggerRequestId) entry.triggerRequestId = triggerRequestId;
    else delete entry.triggerRequestId;
    this.entries.set(key, entry);
    return cooldown;
  }

  /** A 2xx upstream response header clears the candidate's failure history outright. */
  recordSuccess(key: string): void {
    this.entries.delete(key);
  }

  size(): number {
    return this.entries.size;
  }
}
