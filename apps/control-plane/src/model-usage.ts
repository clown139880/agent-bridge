/**
 * Asynchronous TokensAPI usage backfill + the session model-usage API payload
 * (docs/model-gateway-design.zh.md §5.8/§5.9). The gateway records the upstream
 * X-Oneapi-Request-Id of every attempt; this service reads the existing new-api logs,
 * aggregates consumption (type 2) and error (type 5) logs, and stores the normalized result
 * in `model_requests`. Preferred mode uses the operator's personal access token
 * (`GET /api/log/self?request_id=...`, exact match). Without one it can fall back to the
 * existing token log endpoint (`GET /api/log/token`, recent logs of the API key), matched
 * locally by request_id. TokensAPI itself is not modified and credentials never reach disk.
 */
import { readFileSync } from "node:fs";
import {
  EMPTY_USAGE_TOTALS, type ModelRequestAttempt, type ModelRequestStore, type ModelRequestUsage, type ModelRequestUsageCandidate,
  type ModelRequestUsageLog, type ModelRequestUsageTotals, type ModelRequestUsageUpdate, type ModelRequestRow,
} from "@agent-bridge/database";

export type TokensApiQuotaDisplayType = "USD" | "CNY" | "TOKENS" | "CUSTOM";

/** TokensAPI's own currency display settings (from its public /api/status), never a local price table. */
export interface ModelUsageBilling {
  displayType: TokensApiQuotaDisplayType;
  quotaPerUnit: number;
  usdToCurrency: number;
  symbol: string;
  fetchedAt: number;
}

export function parseTokensApiStatusBilling(raw: unknown, fetchedAt = Date.now()): ModelUsageBilling | undefined {
  const payload = recordValue(raw);
  const data = recordValue(payload?.data) ?? payload;
  if (!data) return undefined;
  const quotaPerUnit = numberValue(data.quota_per_unit);
  if (quotaPerUnit === undefined || quotaPerUnit <= 0) return undefined;
  const rawType = stringValue(data.quota_display_type)?.toUpperCase();
  let displayType: TokensApiQuotaDisplayType | undefined;
  if (rawType === "USD" || rawType === "CNY" || rawType === "TOKENS" || rawType === "CUSTOM") {
    displayType = rawType;
  } else if (rawType === undefined && data.display_in_currency === false) {
    displayType = "TOKENS";
  }
  displayType ??= "USD";
  const usdExchange = numberValue(data.usd_exchange_rate) ?? 1;
  const customRate = numberValue(data.custom_currency_exchange_rate) ?? 1;
  const usdToCurrency = displayType === "CNY" ? usdExchange : displayType === "CUSTOM" ? customRate : 1;
  const symbol = displayType === "USD" ? "$"
    : displayType === "CNY" ? "¥"
      : displayType === "CUSTOM" ? (stringValue(data.custom_currency_symbol) || "¤") : "";
  return { displayType, quotaPerUnit, usdToCurrency, symbol, fetchedAt };
}

/** Polls TokensAPI's public /api/status for its quota display/currency settings (not a price table). */
export class TokensApiBilling {
  private value?: ModelUsageBilling;
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;
  private running = false;
  private lastError: string | undefined;
  private readonly timeoutMs: number;
  private readonly refreshMs: number;
  private readonly log: BackfillLog;

  constructor(private readonly options: { baseUrl: string; timeoutMs?: number; refreshMs?: number; log?: BackfillLog }) {
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.refreshMs = Math.max(30_000, options.refreshMs ?? 600_000);
    this.log = options.log ?? { info() {}, warn() {} };
  }

  current(): ModelUsageBilling | undefined { return this.value; }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(delayMs: number): void {
    clearTimeout(this.timer);
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.refresh().then(() => {
        // Retry sooner when we have no settings yet; once loaded, refresh slowly.
        this.schedule(this.value ? this.refreshMs : 60_000);
      });
    }, delayMs);
    this.timer.unref();
  }

  async refresh(now = Date.now()): Promise<ModelUsageBilling | undefined> {
    if (this.running) return this.value;
    this.running = true;
    try {
      const url = new URL(`${this.options.baseUrl.replace(/\/+$/, "")}/api/status`);
      const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(this.timeoutMs) });
      if (!response.ok) throw new Error(`http_${response.status}`);
      const billing = parseTokensApiStatusBilling(await response.json(), now);
      if (!billing) throw new Error("unexpected_response");
      this.value = billing;
      this.lastError = undefined;
      return billing;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.lastError !== message) {
        this.lastError = message;
        this.log.warn({ error: message }, "cannot read TokensAPI billing display settings; showing raw quota");
      }
      return this.value;
    } finally {
      this.running = false;
    }
  }
}

export interface TokensApiLogsOptions {
  baseUrl: string;
  accessToken?: string;
  accessTokenFile?: string;
  userId?: string;
  /** Fallback mode when no user access token is available: the token-scoped log endpoint. */
  apiKey?: string;
  apiKeyFile?: string;
  /** Minimum gap between token-scoped log fetches (new-api applies a critical rate limit). */
  tokenRefreshMs?: number;
  /** How often the public /api/status currency display settings are refreshed. */
  billingRefreshMs?: number;
  pollMs?: number;
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  pageSize?: number;
  maxPages?: number;
  maxRowsPerTick?: number;
}

export interface ModelUsageBackfillOptions extends TokensApiLogsOptions {
  store: ModelRequestStore;
  log?: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void };
}

interface BackfillLog { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void }

class TokensApiLogError extends Error {
  constructor(readonly code: string) { super(code); }
}

function candidateIds(candidate: ModelRequestUsageCandidate): string[] {
  return [...new Set(candidate.attempts
    .map((attempt) => attempt.tokensApiRequestId)
    .filter((id): id is string => typeof id === "string" && id.length > 0))];
}

function indexLogItems(items: unknown[], fallbackRequestId = ""): Map<string, ModelRequestUsageLog[]> {
  const grouped = new Map<string, ModelRequestUsageLog[]>();
  for (const item of items) {
    const parsed = parseTokensApiLogItem(item, fallbackRequestId);
    if (!parsed || !parsed.tokensApiRequestId || (parsed.type !== 2 && parsed.type !== 5)) continue;
    const list = grouped.get(parsed.tokensApiRequestId) ?? [];
    list.push(parsed);
    grouped.set(parsed.tokensApiRequestId, list);
  }
  for (const [id, logs] of grouped) grouped.set(id, dedupeLogs(logs));
  return grouped;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* not JSON */ }
  }
  return undefined;
}

/** Normalize one new-api `/api/log/self` item; only billing/error metadata is kept (never prompts). */
export function parseTokensApiLogItem(raw: unknown, fallbackRequestId: string): ModelRequestUsageLog | undefined {
  const row = recordValue(raw);
  if (!row) return undefined;
  const other = recordValue(row.other) ?? {};
  const type = numberValue(row.type) ?? 0;
  const tokensApiRequestId = stringValue(row.request_id) ?? fallbackRequestId;
  const promptTokens = numberValue(row.prompt_tokens) ?? numberValue(other.prompt_tokens);
  const inputTokens = numberValue(row.input_tokens) ?? promptTokens ?? numberValue(other.input_tokens);
  const completionTokens = numberValue(row.completion_tokens) ?? numberValue(row.output_tokens) ?? numberValue(other.completion_tokens);
  const cacheReadTokens = numberValue(row.cache_tokens) ?? numberValue(other.cache_tokens) ?? numberValue(other.cached_tokens);
  const cacheWriteTokens = numberValue(row.cache_write_tokens) ?? numberValue(other.cache_write_tokens)
    ?? numberValue(other.cache_creation_tokens);
  // new-api reports cache reads and writes separately; show one honest total in `cache`.
  const cacheTokens = cacheReadTokens !== undefined || cacheWriteTokens !== undefined
    ? (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) : undefined;
  const quota = numberValue(row.quota) ?? numberValue(other.quota);
  const statusCode = numberValue(other.status_code) ?? numberValue(other.status);
  const status = statusCode !== undefined ? String(statusCode) : stringValue(other.status);
  const content = typeof row.content === "string" && row.content.trim() ? row.content.trim().slice(0, 1000) : undefined;
  const log: ModelRequestUsageLog = { tokensApiRequestId, type };
  if (inputTokens !== undefined) log.inputTokens = inputTokens;
  if (promptTokens !== undefined) log.promptTokens = promptTokens;
  if (completionTokens !== undefined) log.completionTokens = completionTokens;
  if (cacheTokens !== undefined) log.cacheTokens = cacheTokens;
  if (quota !== undefined) log.quota = quota;
  const modelName = stringValue(row.model_name) ?? stringValue(other.model_name);
  const upstreamModelName = stringValue(other.upstream_model_name);
  const requestedModel = stringValue(other.requested_model);
  const isModelMapped = typeof other.is_model_mapped === "boolean" ? other.is_model_mapped : undefined;
  const errorType = stringValue(other.error_type);
  const errorCode = stringValue(other.error_code);
  if (modelName) log.modelName = modelName;
  if (upstreamModelName) log.upstreamModelName = upstreamModelName;
  if (requestedModel) log.requestedModel = requestedModel;
  if (isModelMapped !== undefined) log.isModelMapped = isModelMapped;
  if (content) log.content = content;
  if (status) log.status = status;
  if (errorType) log.errorType = errorType;
  if (errorCode) log.errorCode = errorCode;
  return log;
}

function addLogToTotals(totals: ModelRequestUsageTotals, log: ModelRequestUsageLog): void {
  totals.inputTokens += log.inputTokens ?? 0;
  totals.promptTokens += log.promptTokens ?? 0;
  totals.completionTokens += log.completionTokens ?? 0;
  totals.cacheTokens += log.cacheTokens ?? 0;
  totals.quota += log.quota ?? 0;
  if (log.type === 2) totals.consumptionLogs += 1;
  if (log.type === 5) totals.errorLogs += 1;
}

export function computeUsageTotals(logs: ModelRequestUsageLog[]): ModelRequestUsageTotals {
  const totals: ModelRequestUsageTotals = { ...EMPTY_USAGE_TOTALS };
  for (const log of logs) addLogToTotals(totals, log);
  return totals;
}

function logFingerprint(log: ModelRequestUsageLog): string {
  return [
    log.tokensApiRequestId, log.type, log.modelName ?? "", log.quota ?? "",
    log.inputTokens ?? "", log.completionTokens ?? "", log.cacheTokens ?? "",
    log.status ?? "", log.errorType ?? "", log.errorCode ?? "", log.content ?? "",
  ].join("\u0000");
}

function dedupeLogs(logs: ModelRequestUsageLog[]): ModelRequestUsageLog[] {
  const seen = new Set<string>();
  const out: ModelRequestUsageLog[] = [];
  for (const log of logs) {
    const key = logFingerprint(log);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(log);
  }
  return out;
}

export class ModelUsageBackfill {
  private readonly store: ModelRequestStore;
  private readonly log: BackfillLog;
  private readonly baseUrl: string;
  private readonly accessToken?: string;
  private readonly accessTokenFile?: string;
  private readonly apiKey?: string;
  private readonly apiKeyFile?: string;
  private readonly tokenRefreshMs: number;
  private readonly userId?: string;
  private readonly pollMs: number;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly pageSize: number;
  private readonly maxPages: number;
  private readonly maxRowsPerTick: number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = true;
  private lastTokenError: string | undefined;
  private warnedDisabled = false;
  private lastBatchError: string | undefined;
  private batchLogs?: { at: number; byId: Map<string, ModelRequestUsageLog[]> };
  private batchFailedAt: number | undefined;
  private selfBatchLogs?: { at: number; byId: Map<string, ModelRequestUsageLog[]> };
  private selfBatchFailedAt: number | undefined;

  constructor(options: ModelUsageBackfillOptions) {
    this.store = options.store;
    this.log = options.log ?? { info() {}, warn() {} };
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.accessToken = options.accessToken;
    this.accessTokenFile = options.accessTokenFile;
    this.apiKey = options.apiKey;
    this.apiKeyFile = options.apiKeyFile;
    this.tokenRefreshMs = Math.max(1_000, options.tokenRefreshMs ?? 70_000);
    this.userId = options.userId;
    this.pollMs = options.pollMs ?? 15_000;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 8);
    this.retryBaseMs = options.retryBaseMs ?? 30_000;
    this.retryMaxMs = options.retryMaxMs ?? 1_800_000;
    this.pageSize = Math.max(1, Math.min(options.pageSize ?? 100, 100));
    this.maxPages = Math.max(1, options.maxPages ?? 5);
    this.maxRowsPerTick = Math.max(1, options.maxRowsPerTick ?? 20);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.tick(), this.pollMs);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try { await this.runOnce(); }
    catch (error) { this.log.warn({ error: error instanceof Error ? error.message : String(error) }, "model usage backfill tick failed"); }
    finally { this.running = false; }
  }

  /** One bounded pass over due rows. Public so tests can step it deterministically. */
  async runOnce(now = Date.now()): Promise<number> {
    const token = this.resolveToken();
    const apiKey = token ? undefined : this.resolveApiKey();
    if (!token && !apiKey) {
      if (!this.warnedDisabled) {
        this.warnedDisabled = true;
        this.log.warn({}, "TokensAPI usage backfill is waiting: no access token or API key configured");
      }
      return 0;
    }
    const candidates = this.store.usageCandidates(this.maxAttempts, 500, { now, baseMs: this.retryBaseMs, maxMs: this.retryMaxMs });
    if (!candidates.length) return 0;

    // Both modes resolve candidates from one cached list of recent TokensAPI logs. The API-key
    // mode reads one /api/log/token response; the access-token mode reads one recent
    // /api/log/self page and only falls back to exact per-request lookups for ids not in it.
    let batch: { byId: Map<string, ModelRequestUsageLog[]>; fetched: boolean };
    if (!token) {
      try { batch = await this.tokenLogsIndex(apiKey!, now); }
      catch (error) {
        this.batchFailedAt = now;
        const code = error instanceof TokensApiLogError ? error.code : "fetch_failed";
        if (this.lastBatchError !== code) {
          this.lastBatchError = code;
          this.log.warn({ error: code }, "token-scoped TokensAPI log fetch failed; retrying later");
        }
        return 0;
      }
    } else {
      batch = await this.selfLogsIndex(token, now);
    }

    const updates: ModelRequestUsageUpdate[] = [];
    let networkRows = 0;
    for (const candidate of candidates) {
      const ids = candidateIds(candidate);
      const allLocal = ids.length === 0 || ids.every((id) => batch.byId.has(id));
      if (!token && !batch.fetched) {
        // Reusing a cached token-log list: do not burn retry attempts on logs that may
        // simply have been written after the cache was fetched; wait for the refresh.
        if (!allLocal) continue;
      }
      if (token && !allLocal) {
        if (networkRows >= this.maxRowsPerTick) continue;
        networkRows += 1;
      }
      const lookup = token
        ? async (id: string) => batch.byId.get(id) ?? this.fetchLogsForRequestId(id, token)
        : (id: string) => Promise.resolve(batch.byId.get(id) ?? []);
      updates.push(await this.buildCandidateUpdate(candidate, lookup, now));
    }
    this.store.saveUsages(updates);
    return updates.length;
  }

  private resolveToken(): string | undefined {
    const file = this.accessTokenFile;
    if (file) {
      try {
        const token = readFileSync(file, "utf8").trim();
        if (token) return token;
        this.noteTokenError("access token file is empty");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.noteTokenError(message);
      }
    }
    return this.accessToken?.trim() || undefined;
  }

  private resolveApiKey(): string | undefined {
    const file = this.apiKeyFile;
    if (file) {
      try {
        const key = readFileSync(file, "utf8").trim();
        if (key) return key;
        this.noteApiKeyError("API key file is empty");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.noteApiKeyError(message);
      }
    }
    return this.apiKey?.trim() || undefined;
  }

  private noteTokenError(message: string): void {
    if (message === this.lastTokenError) return;
    this.lastTokenError = message;
    this.log.warn({ error: message }, "cannot read TOKENSAPI_ACCESS_TOKEN_FILE; usage backfill waits");
  }

  private noteApiKeyError(message: string): void {
    const key = `api-key:${message}`;
    if (key === this.lastTokenError) return;
    this.lastTokenError = key;
    this.log.warn({ error: message }, "cannot read TOKENSAPI_API_KEY_FILE; usage backfill waits");
  }

  private async buildCandidateUpdate(
    candidate: ModelRequestUsageCandidate,
    logsForId: (id: string) => Promise<ModelRequestUsageLog[]>,
    now: number,
  ): Promise<ModelRequestUsageUpdate> {
    const attempts = candidate.usageAttempts + 1;
    const ids = candidateIds(candidate);
    if (!ids.length) {
      // A request that never reached TokensAPI (transport failure, local error) has no billing
      // log to find: say so instead of showing zero usage as a success.
      const usage: ModelRequestUsage = {
        logs: [], totals: { ...EMPTY_USAGE_TOTALS }, missing: [], reason: "no_tokens_api_request_id", fetchedAt: now,
      };
      return { requestId: candidate.requestId, status: "unavailable", usage, attempts, fetchedAt: now, now };
    }
    const byId = new Map<string, ModelRequestUsageLog[]>();
    for (const log of candidate.usage?.logs ?? []) {
      const list = byId.get(log.tokensApiRequestId) ?? [];
      list.push(log);
      byId.set(log.tokensApiRequestId, list);
    }
    let lastError: string | undefined;
    for (const id of ids) {
      try {
        const logs = await logsForId(id);
        if (logs.length > 0) byId.set(id, logs);
      } catch (error) {
        lastError = error instanceof TokensApiLogError ? error.code : "fetch_failed";
        break;
      }
    }
    const merged = dedupeLogs([...byId.values()].flat());
    const missing = ids.filter((id) => !merged.some((log) => log.tokensApiRequestId === id));
    const maxed = attempts >= this.maxAttempts;
    let status: string;
    let reason: string | undefined;
    if (missing.length === 0) status = "done";
    else if (maxed) {
      status = merged.length > 0 ? "partial" : "unavailable";
      reason = "logs_not_found";
    } else {
      status = merged.length > 0 ? "partial" : "pending";
    }
    const usage: ModelRequestUsage = {
      logs: merged,
      totals: computeUsageTotals(merged),
      missing,
      ...(reason ? { reason } : {}),
      ...(lastError ? { lastError } : {}),
      fetchedAt: now,
    };
    return { requestId: candidate.requestId, status, usage, attempts, fetchedAt: now, now };
  }

  private async fetchLogsForRequestId(requestId: string, token: string): Promise<ModelRequestUsageLog[]> {
    const base = this.baseUrl;
    const collected: ModelRequestUsageLog[] = [];
    for (let page = 1; page <= this.maxPages; page++) {
      const url = new URL(`${base}/api/log/self`);
      url.searchParams.set("request_id", requestId);
      url.searchParams.set("p", String(page));
      url.searchParams.set("page_size", String(this.pageSize));
      let response: Response;
      try {
        response = await fetch(url, {
          method: "GET",
          headers: {
            authorization: `Bearer ${token}`,
            ...(this.userId ? { "new-api-user": this.userId } : {}),
            accept: "application/json",
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : "";
        throw new TokensApiLogError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
      }
      if (!response.ok) throw new TokensApiLogError(`http_${response.status}`);
      let body: unknown;
      try { body = await response.json(); }
      catch { throw new TokensApiLogError("invalid_json"); }
      const payload = recordValue(body);
      if (!payload) throw new TokensApiLogError("unexpected_response");
      if (payload.success === false) throw new TokensApiLogError("api_error");
      const data = payload.data;
      const items = Array.isArray(data) ? data : recordValue(data)?.items;
      if (!Array.isArray(items)) throw new TokensApiLogError("unexpected_response");
      for (const item of items) {
        const parsed = parseTokensApiLogItem(item, requestId);
        if (parsed) collected.push(parsed);
      }
      const total = Array.isArray(data) ? undefined : numberValue(recordValue(data)?.total);
      if (items.length < this.pageSize) break;
      if (total !== undefined && page * this.pageSize >= total) break;
    }
    return dedupeLogs(collected);
  }

  /** Recent token logs keyed by request_id; one request at most per tokenRefreshMs. */
  private async tokenLogsIndex(apiKey: string, now: number): Promise<{ byId: Map<string, ModelRequestUsageLog[]>; fetched: boolean }> {
    if (this.batchLogs && now - this.batchLogs.at < this.tokenRefreshMs) {
      return { byId: this.batchLogs.byId, fetched: false };
    }
    if (this.batchFailedAt !== undefined && now - this.batchFailedAt < this.tokenRefreshMs) {
      return { byId: this.batchLogs?.byId ?? new Map(), fetched: false };
    }
    const byId = await this.fetchTokenLogs(apiKey);
    this.batchLogs = { at: now, byId };
    this.batchFailedAt = undefined;
    this.lastBatchError = undefined;
    return { byId, fetched: true };
  }

  private async fetchTokenLogs(apiKey: string): Promise<Map<string, ModelRequestUsageLog[]>> {
    const url = new URL(`${this.baseUrl}/api/log/token`);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      throw new TokensApiLogError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
    }
    if (!response.ok) throw new TokensApiLogError(`http_${response.status}`);
    let body: unknown;
    try { body = await response.json(); }
    catch { throw new TokensApiLogError("invalid_json"); }
    const payload = recordValue(body);
    if (!payload) throw new TokensApiLogError("unexpected_response");
    if (payload.success === false) throw new TokensApiLogError("api_error");
    const data = payload.data;
    const items = Array.isArray(data) ? data : recordValue(data)?.items;
    if (!Array.isArray(items)) throw new TokensApiLogError("unexpected_response");
    return indexLogItems(items);
  }

  /** Recent /api/log/self page keyed by request_id; a cache hit avoids per-request lookups. */
  private async selfLogsIndex(token: string, now: number): Promise<{ byId: Map<string, ModelRequestUsageLog[]>; fetched: boolean }> {
    if (this.selfBatchLogs && now - this.selfBatchLogs.at < this.tokenRefreshMs) {
      return { byId: this.selfBatchLogs.byId, fetched: false };
    }
    if (this.selfBatchFailedAt !== undefined && now - this.selfBatchFailedAt < this.tokenRefreshMs) {
      return { byId: this.selfBatchLogs?.byId ?? new Map(), fetched: false };
    }
    try {
      const byId = await this.fetchRecentSelfLogs(token);
      this.selfBatchLogs = { at: now, byId };
      this.selfBatchFailedAt = undefined;
      return { byId, fetched: true };
    } catch (error) {
      this.selfBatchFailedAt = now;
      const code = error instanceof TokensApiLogError ? error.code : "fetch_failed";
      if (this.lastBatchError !== `self:${code}`) {
        this.lastBatchError = `self:${code}`;
        this.log.warn({ error: code }, "recent TokensAPI self log fetch failed; falling back to exact lookups");
      }
      return { byId: this.selfBatchLogs?.byId ?? new Map(), fetched: false };
    }
  }

  private async fetchRecentSelfLogs(token: string): Promise<Map<string, ModelRequestUsageLog[]>> {
    const url = new URL(`${this.baseUrl}/api/log/self`);
    url.searchParams.set("p", "1");
    url.searchParams.set("page_size", String(this.pageSize));
    let response: Response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers: {
          authorization: `Bearer ${token}`,
          ...(this.userId ? { "new-api-user": this.userId } : {}),
          accept: "application/json",
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      throw new TokensApiLogError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
    }
    if (!response.ok) throw new TokensApiLogError(`http_${response.status}`);
    let body: unknown;
    try { body = await response.json(); }
    catch { throw new TokensApiLogError("invalid_json"); }
    const payload = recordValue(body);
    if (!payload) throw new TokensApiLogError("unexpected_response");
    if (payload.success === false) throw new TokensApiLogError("api_error");
    const data = payload.data;
    const items = Array.isArray(data) ? data : recordValue(data)?.items;
    if (!Array.isArray(items)) throw new TokensApiLogError("unexpected_response");
    return indexLogItems(items);
  }
}

// ---------------------------------------------------------------------------
// Read-only API payload (`GET /api/v1/sessions/:id/model-usage`)
// ---------------------------------------------------------------------------

export interface ModelUsageSummary {
  requestCount: number;
  servedCount: number;
  failedCount: number;
  clientAbortedCount: number;
  fallbackCount: number;
  cooldownSkipCount: number;
  actualModels: Array<{ provider: string | null; model: string; count: number }>;
  requestedModels: Array<{ model: string; count: number }>;
  usage: {
    status: "none" | "pending" | "partial" | "done" | "unavailable";
    counts: { pending: number; partial: number; done: number; unavailable: number };
    backfillEnabled: boolean;
    resolvedRequests: number;
    totals: ModelRequestUsageTotals;
  };
}

export interface ModelUsageRequestItem {
  requestId: string;
  endpoint: string | null;
  attributionSource: string | null;
  requestedModel: string | null;
  servedProvider: string | null;
  servedModel: string | null;
  finalStatus: number | null;
  stream: boolean;
  clientAborted: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  totalMs: number | null;
  fallback: boolean;
  attempts: ModelRequestAttempt[];
  usage: {
    status: string;
    attempts: number;
    fetchedAt: number | null;
    totals: ModelRequestUsageTotals | null;
    logs: ModelRequestUsageLog[];
    missing: string[];
    reason?: string;
    lastError?: string;
  };
}

export interface SessionModelUsagePayload {
  sessionId: string;
  summary: ModelUsageSummary;
  requests: ModelUsageRequestItem[];
  /** TokensAPI's own currency display settings, when readable; absent means show raw quota only. */
  billing?: ModelUsageBilling;
}

/** A request fell back when more than one candidate actually hit an upstream. */
export function isFallbackRow(attempts: ModelRequestAttempt[]): boolean {
  const tried = attempts.filter((attempt) => !attempt.skipped
    && (attempt.status !== undefined || attempt.error !== undefined || attempt.ms !== undefined));
  return tried.length > 1;
}

function usageStatusFor(counts: ModelUsageSummary["usage"]["counts"], total: number): ModelUsageSummary["usage"]["status"] {
  if (total === 0) return "none";
  if (counts.done === total) return "done";
  if (counts.pending === total) return "pending";
  if (counts.unavailable === total) return "unavailable";
  return "partial";
}

export function emptyModelUsagePayload(sessionId: string, backfillEnabled: boolean, billing?: ModelUsageBilling): SessionModelUsagePayload {
  return {
    sessionId,
    ...(billing ? { billing } : {}),
    summary: {
      requestCount: 0, servedCount: 0, failedCount: 0, clientAbortedCount: 0,
      fallbackCount: 0, cooldownSkipCount: 0, actualModels: [], requestedModels: [],
      usage: {
        status: "none", counts: { pending: 0, partial: 0, done: 0, unavailable: 0 },
        backfillEnabled, resolvedRequests: 0, totals: { ...EMPTY_USAGE_TOTALS },
      },
    },
    requests: [],
  };
}

function requestItem(row: ModelRequestRow): ModelUsageRequestItem {
  const logs = row.usage?.logs ?? [];
  return {
    requestId: row.requestId,
    endpoint: row.endpoint,
    attributionSource: row.attributionSource,
    requestedModel: row.requestedModel,
    servedProvider: row.servedProvider,
    servedModel: row.servedModel,
    finalStatus: row.finalStatus,
    stream: row.stream,
    clientAborted: row.clientAborted,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    totalMs: row.totalMs,
    fallback: isFallbackRow(row.attempts),
    attempts: row.attempts,
    usage: {
      status: row.usageStatus,
      attempts: row.usageAttempts,
      fetchedAt: row.usageFetchedAt,
      totals: logs.length > 0 ? computeUsageTotals(logs) : null,
      logs,
      missing: row.usage?.missing ?? [],
      ...(row.usage?.reason ? { reason: row.usage.reason } : {}),
      ...(row.usage?.lastError ? { lastError: row.usage.lastError } : {}),
    },
  };
}

export function buildModelUsagePayload(
  store: ModelRequestStore, sessionId: string, requestsLimit: number, backfillEnabled: boolean, billing?: ModelUsageBilling,
): SessionModelUsagePayload {
  const all = store.sessionRows(sessionId, 0);
  const counts = { pending: 0, partial: 0, done: 0, unavailable: 0 };
  const actual = new Map<string, { provider: string | null; model: string; count: number }>();
  const requested = new Map<string, number>();
  const allLogs: ModelRequestUsageLog[] = [];
  let servedCount = 0, failedCount = 0, clientAbortedCount = 0, fallbackCount = 0, cooldownSkipCount = 0, resolvedRequests = 0;
  for (const row of all) {
    if (row.servedModel) servedCount += 1;
    else if (!row.clientAborted) failedCount += 1;
    if (row.clientAborted) clientAbortedCount += 1;
    if (isFallbackRow(row.attempts)) fallbackCount += 1;
    cooldownSkipCount += row.attempts.filter((attempt) => attempt.skipped === "cooldown").length;
    if (row.usageStatus === "pending" || row.usageStatus === "partial" || row.usageStatus === "done" || row.usageStatus === "unavailable") {
      counts[row.usageStatus] += 1;
    } else {
      counts.pending += 1;
    }
    if (row.servedModel) {
      const key = `${row.servedProvider ?? ""}/${row.servedModel}`;
      const entry = actual.get(key) ?? { provider: row.servedProvider, model: row.servedModel, count: 0 };
      entry.count += 1;
      actual.set(key, entry);
    }
    if (row.requestedModel) requested.set(row.requestedModel, (requested.get(row.requestedModel) ?? 0) + 1);
    const logs = row.usage?.logs ?? [];
    if (logs.length > 0) {
      resolvedRequests += 1;
      allLogs.push(...logs);
    }
  }
  const recent = store.sessionRows(sessionId, requestsLimit).map(requestItem);
  return {
    sessionId,
    ...(billing ? { billing } : {}),
    summary: {
      requestCount: all.length,
      servedCount,
      failedCount,
      clientAbortedCount,
      fallbackCount,
      cooldownSkipCount,
      actualModels: [...actual.values()].sort((a, b) => b.count - a.count || a.model.localeCompare(b.model)),
      requestedModels: [...requested.entries()].map(([model, count]) => ({ model, count }))
        .sort((a, b) => b.count - a.count || a.model.localeCompare(b.model)),
      usage: {
        status: usageStatusFor(counts, all.length),
        counts,
        backfillEnabled,
        resolvedRequests,
        totals: computeUsageTotals(allLogs),
      },
    },
    requests: recent,
  };
}
