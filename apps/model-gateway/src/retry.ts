/**
 * Retry classification for upstream failures (docs/model-gateway-design.zh.md §5.4).
 * Statuses that are always retryable, plus body patterns that make an otherwise
 * non-retryable status (400/404) mean "this channel/model is unavailable".
 */

export const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);

/** Lowercased substrings that mark an unavailable model/channel (relays answer 400/404 with these). */
export const UNAVAILABLE_PATTERNS: readonly string[] = [
  "no available channel",
  "no available group",
  "暂无可用渠道",
  "无可用渠道",
  "暂无可用",
  "model_not_found",
  "model not found",
  "does not exist",
  "unsupported model",
  "not supported by this deployment",
  "insufficient quota",
  "quota exceeded",
  "rate limit",
  "overloaded",
  "all available backends are unavailable",
];

/** Body text patterns of ordinary request problems; they never mean "unavailable". */
const EXPLICIT_NOT_RETRYABLE: readonly string[] = [
  "context length",
  "context_length_exceeded",
  "max_tokens",
  "invalid_request_error",
  "prompt is too long",
];

/**
 * Decide whether a non-2xx upstream response may be retried with the next candidate.
 * `bodyText` is the (already bounded) error body decoded as UTF-8; pass "" when unknown.
 */
export function isRetryableStatus(status: number, bodyText = ""): boolean {
  if (RETRYABLE_STATUSES.has(status)) return true;
  if (status >= 300 && status < 400) return false;
  const lower = bodyText.toLowerCase();
  if (!lower) return false;
  // A body that is clearly a parameter validation problem (e.g. context length) stays non-retryable
  // even when it incidentally matches an availability pattern.
  if (EXPLICIT_NOT_RETRYABLE.some((pattern) => lower.includes(pattern))) return false;
  return UNAVAILABLE_PATTERNS.some((pattern) => lower.includes(pattern));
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
