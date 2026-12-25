/**
 * Retry classification for upstream failures (docs/model-gateway-design.zh.md §5.4).
 * Only an upstream error response (a non-2xx HTTP answer received before any response byte
 * reaches the client) may trigger fallback and cooldown, and only by HTTP status: response
 * bodies are never inspected for keywords. Transport failures, DNS errors and timeouts are
 * not retried against another model (they answer a synthesized 502/504 instead).
 */

export const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);

/** Whether an upstream HTTP status is a retryable upstream error (may fall back and cool down). */
export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUSES.has(status);
}

/** Parse an HTTP `Retry-After` (seconds or HTTP-date) into milliseconds, clamped to [0, maxMs]. */
export function retryAfterMs(value: string | undefined, nowMs: number, maxMs: number): number | undefined {
  if (!value) return undefined;
  let ms: number | undefined;
  if (/^\d+$/.test(value.trim())) ms = Number(value.trim()) * 1000;
  else {
    const at = Date.parse(value);
    if (!Number.isNaN(at)) ms = at - nowMs;
  }
  if (ms === undefined) return undefined;
  return Math.min(Math.max(ms, 0), maxMs);
}
