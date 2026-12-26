/**
 * Session-level model gateway observability (docs/model-gateway-design.zh.md §5.7/§5.8).
 * The Control Plane tails the gateway's JSONL metadata log into `model_requests` (idempotent by
 * request_id), maps Claude native ids through `sessions.native_session_id`, and stores the
 * asynchronous TokensAPI usage backfill result. Nothing here writes session events or stream changes.
 */
import type { DatabaseSync } from "node:sqlite";

export interface ModelRequestAttempt {
  provider: string;
  model: string;
  status?: number;
  ms?: number;
  error?: string;
  skipped?: "protocol" | "cooldown";
  cooldownMs?: number;
  cooldownTriggerRequestId?: string;
  tokensApiRequestId?: string;
}

/** One normalized TokensAPI log entry (type 2 = consumption, type 5 = error). */
export interface ModelRequestUsageLog {
  tokensApiRequestId: string;
  type: number;
  inputTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  cacheTokens?: number;
  quota?: number;
  modelName?: string;
  upstreamModelName?: string;
  requestedModel?: string;
  isModelMapped?: boolean;
  content?: string;
  status?: string;
  errorType?: string;
  errorCode?: string;
}

export interface ModelRequestUsageTotals {
  inputTokens: number;
  promptTokens: number;
  completionTokens: number;
  cacheTokens: number;
  quota: number;
  consumptionLogs: number;
  errorLogs: number;
}

export interface ModelRequestUsage {
  logs: ModelRequestUsageLog[];
  totals: ModelRequestUsageTotals;
  /** TokensAPI request ids with no matching log yet (or after the final attempt). */
  missing: string[];
  reason?: string;
  lastError?: string;
  fetchedAt?: number;
}

export const EMPTY_USAGE_TOTALS: ModelRequestUsageTotals = {
  inputTokens: 0, promptTokens: 0, completionTokens: 0, cacheTokens: 0, quota: 0, consumptionLogs: 0, errorLogs: 0,
};

/** A validated line from the gateway JSONL log. */
export interface ModelRequestLogInput {
  requestId: string;
  endpoint?: string | null;
  requestedModel?: string | null;
  sessionId?: string | null;
  nativeSessionId?: string | null;
  attributionSource?: string | null;
  servedProvider?: string | null;
  servedModel?: string | null;
  finalStatus?: number | null;
  clientAborted?: boolean;
  stream?: boolean;
  startedAt?: number | null;
  finishedAt?: number | null;
  totalMs?: number | null;
  tries?: ModelRequestAttempt[];
}

export interface ModelRequestRow {
  requestId: string;
  sessionId: string | null;
  nativeSessionId: string | null;
  attributionSource: string | null;
  endpoint: string | null;
  requestedModel: string | null;
  servedProvider: string | null;
  servedModel: string | null;
  finalStatus: number | null;
  clientAborted: boolean;
  stream: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  totalMs: number | null;
  attempts: ModelRequestAttempt[];
  usage: ModelRequestUsage | null;
  usageStatus: string;
  usageAttempts: number;
  usageFetchedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ModelRequestUsageCandidate {
  requestId: string;
  attempts: ModelRequestAttempt[];
  usageStatus: string;
  usageAttempts: number;
  usageFetchedAt: number | null;
  usage: ModelRequestUsage | null;
}

export interface ModelRequestUsageUpdate {
  requestId: string;
  status: string;
  usage: ModelRequestUsage;
  attempts: number;
  fetchedAt: number;
  now?: number;
}

export interface ModelRequestLogCursor { inode: string | null; offset: number }

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || !value) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.length ? value : null;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Epoch milliseconds from a number or an ISO-8601 string (the gateway writes numbers). */
function timestampNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function mapRow(row: Record<string, unknown>): ModelRequestRow {
  return {
    requestId: String(row.request_id),
    sessionId: nullableString(row.session_id),
    nativeSessionId: nullableString(row.native_session_id),
    attributionSource: nullableString(row.attribution_source),
    endpoint: nullableString(row.endpoint),
    requestedModel: nullableString(row.requested_model),
    servedProvider: nullableString(row.served_provider),
    servedModel: nullableString(row.served_model),
    finalStatus: nullableNumber(row.final_status),
    clientAborted: Number(row.client_aborted) === 1,
    stream: Number(row.stream) === 1,
    startedAt: nullableNumber(row.started_at),
    finishedAt: nullableNumber(row.finished_at),
    totalMs: nullableNumber(row.total_ms),
    attempts: parseJson<ModelRequestAttempt[]>(row.attempts_json, []),
    usage: parseJson<ModelRequestUsage | null>(row.usage_json, null),
    usageStatus: String(row.usage_status ?? "pending"),
    usageAttempts: Number(row.usage_attempts ?? 0),
    usageFetchedAt: nullableNumber(row.usage_fetched_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class ModelRequestStore {
  constructor(private readonly db: DatabaseSync) {}

  /** The session id when exactly one session owns this native id; none or ambiguous stays null. */
  uniqueSessionByNative(nativeSessionId: string): string | null {
    const rows = this.db.prepare("SELECT id FROM sessions WHERE native_session_id=?").all(nativeSessionId) as Array<{ id: string }>;
    return rows.length === 1 ? String(rows[0]!.id) : null;
  }

  /**
   * Insert or update one gateway request by request_id. Re-reading a rotated log is idempotent and
   * never resets usage backfill state; a public session id is trusted, a native id is mapped only
   * when exactly one session has it. Unmapped native ids are retried by resolveNativeSessions().
   */
  upsertRequest(input: ModelRequestLogInput, now = Date.now()): void {
    const native = nullableString(input.nativeSessionId);
    const sessionId = nullableString(input.sessionId) ?? (native ? this.uniqueSessionByNative(native) : null);
    this.db.prepare(`
      INSERT INTO model_requests (
        request_id, session_id, native_session_id, attribution_source, endpoint, requested_model,
        served_provider, served_model, final_status, client_aborted, stream, started_at, finished_at, total_ms,
        attempts_json, usage_status, usage_attempts, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',0,?,?)
      ON CONFLICT(request_id) DO UPDATE SET
        session_id=COALESCE(excluded.session_id, model_requests.session_id),
        native_session_id=COALESCE(excluded.native_session_id, model_requests.native_session_id),
        attribution_source=COALESCE(excluded.attribution_source, model_requests.attribution_source),
        endpoint=COALESCE(excluded.endpoint, model_requests.endpoint),
        requested_model=COALESCE(excluded.requested_model, model_requests.requested_model),
        served_provider=COALESCE(excluded.served_provider, model_requests.served_provider),
        served_model=COALESCE(excluded.served_model, model_requests.served_model),
        final_status=COALESCE(excluded.final_status, model_requests.final_status),
        client_aborted=excluded.client_aborted,
        stream=excluded.stream,
        started_at=COALESCE(excluded.started_at, model_requests.started_at),
        finished_at=COALESCE(excluded.finished_at, model_requests.finished_at),
        total_ms=COALESCE(excluded.total_ms, model_requests.total_ms),
        attempts_json=excluded.attempts_json,
        updated_at=excluded.updated_at
    `).run(
      input.requestId,
      sessionId,
      native,
      nullableString(input.attributionSource),
      nullableString(input.endpoint),
      nullableString(input.requestedModel),
      nullableString(input.servedProvider),
      nullableString(input.servedModel),
      nullableNumber(input.finalStatus),
      input.clientAborted ? 1 : 0,
      input.stream ? 1 : 0,
      timestampNumber(input.startedAt),
      timestampNumber(input.finishedAt),
      nullableNumber(input.totalMs),
      JSON.stringify(input.tries ?? []),
      now,
      now,
    );
  }

  /** Retry resolving native session ids that were unknown or ambiguous earlier. Returns rows changed. */
  resolveNativeSessions(now = Date.now()): number {
    const result = this.db.prepare(`
      UPDATE model_requests
      SET session_id = (SELECT s.id FROM sessions s WHERE s.native_session_id = model_requests.native_session_id),
          updated_at = ?
      WHERE session_id IS NULL AND native_session_id IS NOT NULL
        AND (SELECT COUNT(*) FROM sessions s WHERE s.native_session_id = model_requests.native_session_id) = 1
    `).run(now);
    return Number(result.changes ?? 0);
  }

  getLogCursor(path: string): ModelRequestLogCursor | undefined {
    const row = this.db.prepare("SELECT inode, offset FROM model_request_log_cursor WHERE path=?").get(path) as
      { inode: string | null; offset: number } | undefined;
    return row ? { inode: row.inode === null ? null : String(row.inode), offset: Number(row.offset) } : undefined;
  }

  setLogCursor(path: string, inode: string | null, offset: number, now = Date.now()): void {
    this.db.prepare(`
      INSERT INTO model_request_log_cursor (path, inode, offset, updated_at) VALUES (?,?,?,?)
      ON CONFLICT(path) DO UPDATE SET inode=excluded.inode, offset=excluded.offset, updated_at=excluded.updated_at
    `).run(path, inode, offset, now);
  }

  /**
   * Rows the usage backfill may try again (pending/partial and below the attempt limit).
   * With `due`, rows still inside their exponential retry backoff are skipped so a burst of
   * retries cannot starve fresh rows behind them.
   */
  usageCandidates(maxAttempts: number, limit: number, due?: { now: number; baseMs: number; maxMs: number }): ModelRequestUsageCandidate[] {
    const dueFilter = due
      ? `AND (usage_fetched_at IS NULL OR usage_attempts = 0
          OR usage_fetched_at + MIN(?, ? * (1 << MIN(usage_attempts - 1, 20))) <= ?)`
      : "";
    const params: number[] = [maxAttempts];
    if (due) params.push(due.maxMs, due.baseMs, due.now);
    params.push(limit);
    const rows = this.db.prepare(`
      SELECT request_id, attempts_json, usage_status, usage_attempts, usage_fetched_at, usage_json
      FROM model_requests
      WHERE (usage_status='pending' OR usage_status='partial') AND usage_attempts < ?
      ${dueFilter}
      ORDER BY COALESCE(usage_fetched_at, 0) ASC, updated_at ASC, request_id ASC
      LIMIT ?
    `).all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      requestId: String(row.request_id),
      attempts: parseJson<ModelRequestAttempt[]>(row.attempts_json, []),
      usageStatus: String(row.usage_status ?? "pending"),
      usageAttempts: Number(row.usage_attempts ?? 0),
      usageFetchedAt: nullableNumber(row.usage_fetched_at),
      usage: parseJson<ModelRequestUsage | null>(row.usage_json, null),
    }));
  }

  saveUsage(requestId: string, status: string, usage: ModelRequestUsage, attempts: number, fetchedAt: number, now = Date.now()): void {
    this.saveUsages([{ requestId, status, usage, attempts, fetchedAt, now }]);
  }

  /** Write one usage-backfill batch in a single SQLite transaction (one fsync for all rows). */
  saveUsages(updates: ModelRequestUsageUpdate[]): void {
    if (!updates.length) return;
    const statement = this.db.prepare(`
      UPDATE model_requests SET usage_status=?, usage_json=?, usage_attempts=?, usage_fetched_at=?, updated_at=?
      WHERE request_id=?
    `);
    const inTransaction = this.db.isTransaction;
    if (!inTransaction) this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const update of updates) {
        statement.run(update.status, JSON.stringify(update.usage), update.attempts, update.fetchedAt,
          update.now ?? update.fetchedAt, update.requestId);
      }
      if (!inTransaction) this.db.exec("COMMIT");
    } catch (error) {
      if (!inTransaction) { try { this.db.exec("ROLLBACK"); } catch { /* ignore */ } }
      throw error;
    }
  }

  /** Newest requests for one session; limit=0 returns every row (summary aggregation). */
  sessionRows(sessionId: string, limit = 0): ModelRequestRow[] {
    const rows = this.db.prepare(`
      SELECT * FROM model_requests WHERE session_id=?
      ORDER BY COALESCE(started_at, created_at) DESC, request_id DESC
      ${limit > 0 ? "LIMIT ?" : ""}
    `).all(...(limit > 0 ? [sessionId, limit] : [sessionId])) as Array<Record<string, unknown>>;
    return rows.map(mapRow);
  }
}
