import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, renameSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { AgentControlStore, ModelRequestStore, Store } from "../packages/database/src/index.js";
import { ModelRequestLogTailer } from "../apps/control-plane/src/model-request-log.js";
import {
  ModelUsageBackfill, buildModelUsagePayload, parseTokensApiLogItem, parseTokensApiStatusBilling,
} from "../apps/control-plane/src/model-usage.js";
import { AgentControlApi } from "../apps/control-plane/src/api/router.js";
import { BridgeRegistry } from "../apps/control-plane/src/bridge-registry.js";

const silentLog = { info() {}, warn() {}, error() {} };

interface Fixture {
  dir: string;
  store: Store;
  requests: ModelRequestStore;
  close(): void;
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "model-usage-"));
  const store = new Store(join(dir, "control-plane.sqlite"));
  store.upsertMachine({ id: "dev", name: "Workstation", platform: "linux", hostname: "dev.local", capabilities: ["claude-code", "pi"] });
  store.upsertMachine({ id: "dev2", name: "Other", platform: "linux", hostname: "dev2.local", capabilities: ["claude-code"] });
  const requests = new ModelRequestStore(store.db);
  return {
    dir, store, requests,
    close() { try { store.db.close(); } catch { /* already closed */ } rmSync(dir, { recursive: true, force: true }); },
  };
}

function count(f: Fixture, table: string): number {
  return Number((f.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

function writeLines(path: string, lines: unknown[]): void {
  writeFileSync(path, lines.map((line) => typeof line === "string" ? line : JSON.stringify(line)).join("\n") + "\n");
}

function baseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: "req-1",
    startedAt: 1000,
    finishedAt: 1100,
    endpoint: "/v1/responses",
    protocol: "responses",
    requestedModel: "primary",
    sessionId: "sess-1",
    nativeSessionId: null,
    attributionSource: "x-agent-bridge-session",
    servedProvider: "relay-a",
    servedModel: "ok",
    finalStatus: 200,
    stream: false,
    clientAborted: false,
    totalMs: 100,
    tries: [{ provider: "relay-a", model: "flaky", status: 503, ms: 5, cooldownMs: 40000, tokensApiRequestId: "oneapi-1" },
      { provider: "relay-a", model: "ok", status: 200, ms: 10, tokensApiRequestId: "oneapi-1" }],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// SQLite store + JSONL tailer
// ---------------------------------------------------------------------------

test("the tailer ingests JSONL incrementally, idempotently, skips bad lines and survives restart", async () => {
  const f = fixture();
  try {
    const path = join(f.dir, "requests.jsonl");
    writeLines(path, [
      baseRequest({ requestId: "req-1" }),
      "{not valid json",
      JSON.stringify({ endpoint: "/v1/responses" }), // no requestId
      baseRequest({ requestId: "req-2", startedAt: 2000, sessionId: null, attributionSource: null }),
    ]);
    const eventsBefore = count(f, "events");
    const changesBefore = count(f, "stream_changes");
    const tailer = new ModelRequestLogTailer({ path, store: f.requests, log: silentLog });
    assert.equal(await tailer.poll(), 2, "two valid lines are stored, bad lines are skipped with a warning");
    assert.equal(f.requests.sessionRows("sess-1").length, 1);
    assert.equal(count(f, "events"), eventsBefore, "tailing never writes session events");
    assert.equal(count(f, "stream_changes"), changesBefore, "tailing never triggers stream refreshes");

    // Re-reading the same file is idempotent by request_id.
    assert.equal(await tailer.poll(), 0);
    assert.equal(count(f, "model_requests"), 2);

    // A partial line is held until its newline arrives.
    const partial = JSON.stringify(baseRequest({ requestId: "req-3", startedAt: 3000 }));
    appendFileSync(path, partial);
    assert.equal(await tailer.poll(), 0, "an unterminated line is not ingested");
    appendFileSync(path, "\n");
    assert.equal(await tailer.poll(), 1);
    assert.equal(count(f, "model_requests"), 3);

    // A fresh tailer (Control Plane restart) resumes from the persisted offset.
    const restarted = new ModelRequestLogTailer({ path, store: f.requests, log: silentLog });
    assert.equal(await restarted.poll(), 0, "the cursor persisted in SQLite prevents re-reading");
    appendFileSync(path, JSON.stringify(baseRequest({ requestId: "req-4", startedAt: 4000 })) + "\n");
    assert.equal(await restarted.poll(), 1);
    assert.equal(count(f, "model_requests"), 4);

    // Truncation (same inode, size below the cursor) restarts from byte 0.
    writeLines(path, [baseRequest({ requestId: "req-4", servedModel: "updated", startedAt: 5000 })]);
    assert.equal(await restarted.poll(), 1);
    assert.equal(f.requests.sessionRows("sess-1").find((row) => row.requestId === "req-4")?.servedModel, "updated");

    // Rotation (a new inode at the same path) restarts from byte 0 too.
    renameSync(path, `${path}.1`);
    writeLines(path, [baseRequest({ requestId: "req-5", startedAt: 6000 })]);
    assert.equal(await restarted.poll(), 1);
    assert.equal(count(f, "model_requests"), 5);
  } finally { f.close(); }
});

test("the tailer resolves native session ids when unique and retries when they become resolvable", async () => {
  const f = fixture();
  try {
    f.store.createSession({ id: "sess-claude", machineId: "dev", agentType: "claude-code", projectName: "repo", projectPath: "/work/repo",
      matrixRoomId: "", matrixThreadId: null, nativeSessionId: "claude-native-1", status: "stopped", createdAt: 1, updatedAt: 1 });
    f.store.createSession({ id: "sess-dup-a", machineId: "dev", agentType: "claude-code", projectName: "repo", projectPath: "/work/repo",
      matrixRoomId: "", matrixThreadId: null, nativeSessionId: "claude-shared", status: "stopped", createdAt: 1, updatedAt: 1 });
    f.store.createSession({ id: "sess-dup-b", machineId: "dev2", agentType: "claude-code", projectName: "repo", projectPath: "/work/repo",
      matrixRoomId: "", matrixThreadId: null, nativeSessionId: "claude-shared", status: "stopped", createdAt: 1, updatedAt: 1 });

    const path = join(f.dir, "requests.jsonl");
    writeLines(path, [
      baseRequest({ requestId: "pub", sessionId: "sess-public", attributionSource: "x-agent-bridge-session" }),
      baseRequest({ requestId: "native-ok", sessionId: null, nativeSessionId: "claude-native-1", attributionSource: "claude-session-id" }),
      baseRequest({ requestId: "native-ambiguous", sessionId: null, nativeSessionId: "claude-shared", attributionSource: "claude-session-id" }),
      baseRequest({ requestId: "native-later", sessionId: null, nativeSessionId: "claude-native-later", attributionSource: "claude-session-id" }),
      baseRequest({ requestId: "unattributed", sessionId: null, nativeSessionId: null, attributionSource: null }),
    ]);
    const tailer = new ModelRequestLogTailer({ path, store: f.requests, log: silentLog });
    await tailer.poll();

    const byId = (id: string) => f.store.db.prepare("SELECT * FROM model_requests WHERE request_id=?").get(id) as Record<string, unknown>;
    assert.equal(byId("pub").session_id, "sess-public", "a public session id is trusted directly");
    assert.equal(byId("native-ok").session_id, "sess-claude", "a unique native id maps through sessions.native_session_id");
    assert.equal(byId("native-ok").native_session_id, "claude-native-1");
    assert.equal(byId("native-ambiguous").session_id, null, "an ambiguous native id is not guessed");
    assert.equal(byId("native-ambiguous").native_session_id, "claude-shared");
    assert.equal(byId("native-later").session_id, null, "an id with no session yet stays unmapped");
    assert.equal(byId("unattributed").session_id, null);
    assert.equal(byId("unattributed").native_session_id, null);

    // The Bridge creates the session later; the next poll maps the existing row without new log lines.
    f.store.createSession({ id: "sess-later", machineId: "dev", agentType: "claude-code", projectName: "repo", projectPath: "/work/repo",
      matrixRoomId: "", matrixThreadId: null, nativeSessionId: "claude-native-later", status: "stopped", createdAt: 1, updatedAt: 1 });
    assert.equal(await tailer.poll(), 0);
    assert.equal(byId("native-later").session_id, "sess-later");
    assert.equal(byId("native-ambiguous").session_id, null, "still ambiguous");
  } finally { f.close(); }
});

test("usageCandidates applies exponential retry backoff and the attempt limit", () => {
  const f = fixture();
  try {
    f.requests.upsertRequest(baseRequest({ requestId: "req-a" }) as never);
    f.requests.upsertRequest(baseRequest({ requestId: "req-b", startedAt: 2000 }) as never);
    assert.deepEqual(f.requests.usageCandidates(3, 10).map((row) => row.requestId).sort(), ["req-a", "req-b"]);
    const usage = { logs: [], totals: { inputTokens: 0, promptTokens: 0, completionTokens: 0, cacheTokens: 0, quota: 0, consumptionLogs: 0, errorLogs: 0 }, missing: ["oneapi-1"], fetchedAt: 1000 };
    f.requests.saveUsage("req-a", "pending", usage, 1, 1000);
    const due = (now: number) => f.requests.usageCandidates(3, 10, { now, baseMs: 1000, maxMs: 10_000 }).map((row) => row.requestId);
    assert.deepEqual(due(1500), ["req-b"], "req-a waits out its first backoff (baseMs)");
    assert.deepEqual(due(2000), ["req-b", "req-a"], "never-fetched rows sort ahead of retried ones");
    f.requests.saveUsage("req-a", "pending", usage, 2, 2000);
    assert.deepEqual(due(3500), ["req-b"], "second backoff is 2*baseMs");
    assert.ok(due(4000).includes("req-a"));
    f.requests.saveUsage("req-a", "partial", usage, 3, 4000);
    assert.ok(!f.requests.usageCandidates(3, 10).some((row) => row.requestId === "req-a"), "rows at max attempts stop retrying");
    f.requests.saveUsage("req-b", "unavailable", { ...usage, reason: "logs_not_found" }, 1, 1000);
    assert.equal(f.requests.usageCandidates(3, 10).length, 0, "unavailable rows are final");
  } finally { f.close(); }
});

// ---------------------------------------------------------------------------
// TokensAPI usage backfill (mock HTTP server)
// ---------------------------------------------------------------------------

interface MockLogServer {
  baseUrl: string;
  calls: Array<{ url: URL; authorization?: string; user?: string }>;
  handler: (url: URL) => { status?: number; body: unknown; delayMs?: number };
  close(): Promise<void>;
}

async function startLogServer(handler: MockLogServer["handler"]): Promise<MockLogServer> {
  const calls: MockLogServer["calls"] = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://tokenapi.test");
    calls.push({ url, authorization: request.headers.authorization, user: request.headers["new-api-user"] as string | undefined });
    const result = handler(url);
    const send = () => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(result.status ?? 200, { "content-type": "application/json" });
      response.end(JSON.stringify(result.body));
    };
    if (result.delayMs) setTimeout(send, result.delayMs).unref();
    else send();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    get handler() { return handler; },
    set handler(next) { handler = next; },
    close: () => new Promise<void>((resolve) => { server.close(); server.closeAllConnections(); resolve(); }),
  };
}

test("TokensAPI backfill paginates, parses consumption + error logs, aggregates attempts and hides secrets", async () => {
  const f = fixture();
  let server: MockLogServer | undefined;
  try {
    const consumption = {
      type: 2, request_id: "oneapi-1", model_name: "up-model", prompt_tokens: 10, completion_tokens: 4, cache_tokens: 2, quota: 7,
      other: JSON.stringify({ upstream_model_name: "upstream-model", requested_model: "primary", is_model_mapped: true }),
    };
    const errorLog = {
      type: 5, request_id: "oneapi-1", model_name: "up-model", content: "upstream channel failed",
      other: JSON.stringify({ status_code: 502, error_type: "upstream_error", error_code: "bad_gateway" }),
    };
    const secondPage = { type: 2, request_id: "oneapi-2", input_tokens: 5, output_tokens: 1, quota: 3, model_name: "m2", other: { requested_model: "simple" } };
    server = await startLogServer((url) => {
      const id = url.searchParams.get("request_id");
      const page = Number(url.searchParams.get("p") ?? "1");
      if (id === "oneapi-1") {
        return page === 1
          ? { body: { success: true, data: { items: [consumption], total: 2 } } }
          : { body: { success: true, data: { items: [errorLog], total: 2 } } };
      }
      if (id === "oneapi-2") return { body: { success: true, data: { items: [secondPage], total: 1 } } };
      return { body: { success: true, data: { items: [], total: 0 } } };
    });
    f.requests.upsertRequest(baseRequest({ requestId: "req-usage", tries: [
      { provider: "relay-a", model: "flaky", status: 503, ms: 5, tokensApiRequestId: "oneapi-1" },
      { provider: "relay-a", model: "ok", status: 200, ms: 10, tokensApiRequestId: "oneapi-2" },
    ] }) as never);
    const backfill = new ModelUsageBackfill({
      store: f.requests, baseUrl: server.baseUrl, accessToken: "test-access-token", userId: "42",
      pageSize: 1, maxPages: 5, maxAttempts: 3, retryBaseMs: 1000, retryMaxMs: 10_000, log: silentLog,
    });
    assert.equal(await backfill.runOnce(1000), 1);
    assert.equal(server.calls.every((call) => call.authorization === "Bearer test-access-token" && call.user === "42"), true);
    assert.equal(server.calls.filter((call) => call.url.searchParams.get("request_id") === "oneapi-1").length, 2, "page 1 and page 2 are fetched");
    assert.equal(server.calls.some((call) => call.url.searchParams.get("p") === "2"), true);

    let row = f.requests.sessionRows("sess-1")[0]!;
    assert.equal(row.usageStatus, "done");
    assert.equal(row.usageAttempts, 1);
    assert.equal(row.usageFetchedAt, 1000);
    assert.equal(row.usage?.logs.length, 3);
    const consumptionLog = row.usage!.logs.find((log) => log.type === 2 && log.tokensApiRequestId === "oneapi-1")!;
    assert.equal(consumptionLog.inputTokens, 10);
    assert.equal(consumptionLog.promptTokens, 10);
    assert.equal(consumptionLog.completionTokens, 4);
    assert.equal(consumptionLog.cacheTokens, 2);
    assert.equal(consumptionLog.quota, 7);
    assert.equal(consumptionLog.upstreamModelName, "upstream-model");
    assert.equal(consumptionLog.requestedModel, "primary");
    assert.equal(consumptionLog.isModelMapped, true);
    const error = row.usage!.logs.find((log) => log.type === 5)!;
    assert.equal(error.content, "upstream channel failed");
    assert.equal(error.status, "502");
    assert.equal(error.errorType, "upstream_error");
    assert.equal(error.errorCode, "bad_gateway");
    assert.deepEqual(row.usage!.totals, { inputTokens: 15, promptTokens: 10, completionTokens: 5, cacheTokens: 2, quota: 10, consumptionLogs: 2, errorLogs: 1 });
    assert.deepEqual(row.usage!.missing, []);
    assert.ok(!JSON.stringify(row).includes("test-access-token"), "the access token never reaches the database");
  } finally { await server?.close(); f.close(); }
});

test("TokensAPI backfill falls back to the token-scoped log endpoint using the API key", async () => {
  const f = fixture();
  let server: MockLogServer | undefined;
  try {
    let includeSecond = false;
    server = await startLogServer((url) => {
      const items = [
        { type: 2, request_id: "tk-1", model_name: "deepseek-v4.1-flash", input_tokens: 11, output_tokens: 2, quota: 8 },
        { type: 5, request_id: "tk-1", model_name: "gpt-6.3-astra", content: "status_code=500", other: { status_code: 500, error_type: "new_api_error" } },
        { type: 1, request_id: "tk-1", model_name: "ignored-non-billing-type" },
        ...(includeSecond ? [{ type: 2, request_id: "tk-2", input_tokens: 4, output_tokens: 1, quota: 2 }] : []),
      ];
      assert.equal(url.pathname, "/api/log/token");
      return { body: { success: true, data: items } };
    });
    f.requests.upsertRequest(baseRequest({ requestId: "req-token", tries: [
      { provider: "relay-a", model: "flaky", status: 500, tokensApiRequestId: "tk-1" },
      { provider: "relay-a", model: "ok", status: 200, tokensApiRequestId: "tk-2" },
    ] }) as never);
    const backfill = new ModelUsageBackfill({
      store: f.requests, baseUrl: server.baseUrl, apiKey: "test-api-key",
      tokenRefreshMs: 1000, maxAttempts: 2, retryBaseMs: 100, retryMaxMs: 1000, timeoutMs: 500, log: silentLog,
    });
    assert.equal(await backfill.runOnce(1000), 1);
    assert.equal(server.calls.length, 1, "one batched token log fetch for the whole tick");
    assert.equal(server.calls[0]!.authorization, "Bearer test-api-key");
    assert.equal(server.calls[0]!.user, undefined, "the token endpoint needs no user id header");
    let row = f.requests.sessionRows("sess-1")[0]!;
    assert.equal(row.usageStatus, "partial");
    assert.deepEqual(row.usage?.missing, ["tk-2"]);
    assert.equal(row.usage?.logs.length, 2, "billing types 2 and 5 are kept, type 1 is ignored");

    // While the cached list is fresh, a missing id waits instead of burning attempts.
    f.requests.upsertRequest(baseRequest({ requestId: "req-late", startedAt: 2000, tries: [
      { provider: "relay-a", model: "ok", status: 200, tokensApiRequestId: "tk-late" },
    ] }) as never);
    assert.equal(await backfill.runOnce(1100), 0);
    assert.equal(f.requests.sessionRows("sess-1").find((r) => r.requestId === "req-late")?.usageAttempts, 0,
      "a cache-window miss does not consume an attempt");
    includeSecond = true;
    assert.equal(await backfill.runOnce(3000), 2, "the refresh fetches once and processes both due rows");
    assert.equal(server.calls.length, 2, "the cached token log list refreshes after tokenRefreshMs");
    row = f.requests.sessionRows("sess-1").find((r) => r.requestId === "req-token")!;
    assert.equal(row.usageStatus, "done");
    assert.deepEqual(row.usage?.totals, { inputTokens: 15, promptTokens: 0, completionTokens: 3, cacheTokens: 0, quota: 10, consumptionLogs: 2, errorLogs: 1 });
    assert.ok(!JSON.stringify(row).includes("test-api-key"), "the API key never reaches the database");
  } finally { await server?.close(); f.close(); }
});

test("TokensAPI backfill retries with backoff, times out, marks unavailable and leaves unconfigured rows pending", async () => {
  const f = fixture();
  let server: MockLogServer | undefined;
  try {
    let mode: "error" | "ok" | "slow" = "error";
    server = await startLogServer((url) => {
      const id = url.searchParams.get("request_id");
      if (id === "flaky-fetch") {
        if (mode === "error") return { status: 500, body: { success: false, message: "boom" } };
        if (mode === "slow") return { delayMs: 500, body: { success: true, data: { items: [], total: 0 } } };
        return { body: { success: true, data: { items: [{ type: 2, request_id: id, input_tokens: 2, completion_tokens: 1, quota: 6 }], total: 1 } } };
      }
      return { body: { success: true, data: { items: [], total: 0 } } };
    });
    f.requests.upsertRequest(baseRequest({ requestId: "req-no-id", tries: [{ provider: "relay-a", model: "ok", error: "connect ECONNREFUSED" }] }) as never, 1);
    f.requests.upsertRequest(baseRequest({ requestId: "req-never", tries: [{ provider: "relay-a", model: "ok", status: 502, tokensApiRequestId: "never-found" }] }) as never, 1);
    f.requests.upsertRequest(baseRequest({ requestId: "req-flaky", tries: [{ provider: "relay-a", model: "ok", status: 200, tokensApiRequestId: "flaky-fetch" }] }) as never, 1);

    const backfill = new ModelUsageBackfill({
      store: f.requests, baseUrl: server.baseUrl, accessToken: "token-2", userId: "7",
      maxAttempts: 3, retryBaseMs: 1000, retryMaxMs: 10_000, timeoutMs: 120, maxRowsPerTick: 10, log: silentLog,
    });
    await backfill.runOnce(1000);
    const row = (id: string) => f.requests.sessionRows("sess-1").find((r) => r.requestId === id)!;

    assert.equal(row("req-no-id").usageStatus, "unavailable");
    assert.equal(row("req-no-id").usage?.reason, "no_tokens_api_request_id", "no upstream request id is an explicit unavailable, not zero usage");
    assert.equal(row("req-no-id").usageAttempts, 1);

    assert.equal(row("req-never").usageStatus, "pending");
    assert.deepEqual(row("req-never").usage?.missing, ["never-found"]);
    assert.equal(row("req-flaky").usageStatus, "pending");
    assert.equal(row("req-flaky").usage?.lastError, "http_500");
    assert.equal(row("req-flaky").usageAttempts, 1, "a failed fetch still counts as one attempt");

    // Inside the backoff window nothing is retried.
    assert.equal(await backfill.runOnce(1500), 0);

    // After the backoff: req-flaky times out (still pending, attempt 2) and req-never misses again.
    mode = "slow";
    await backfill.runOnce(2000);
    assert.equal(row("req-never").usageStatus, "pending");
    assert.equal(row("req-never").usageAttempts, 2);
    assert.equal(row("req-flaky").usageStatus, "pending");
    assert.equal(row("req-flaky").usage?.lastError, "timeout");
    assert.equal(row("req-flaky").usageAttempts, 2);

    // Third attempt: req-never hits maxAttempts and becomes explicitly unavailable; req-flaky succeeds.
    mode = "ok";
    await backfill.runOnce(5000);
    assert.equal(row("req-never").usageStatus, "unavailable");
    assert.equal(row("req-never").usage?.reason, "logs_not_found");
    assert.equal(row("req-never").usageAttempts, 3);
    assert.equal(row("req-flaky").usageStatus, "done");
    assert.equal(row("req-flaky").usage?.totals.quota, 6);
    assert.equal(row("req-flaky").usageAttempts, 3);

    // A fresh row fetches successfully in one pass.
    f.requests.upsertRequest(baseRequest({ requestId: "req-ok", tries: [{ provider: "relay-a", model: "ok", status: 200, tokensApiRequestId: "flaky-fetch" }] }) as never, 1);
    await backfill.runOnce(9000);
    assert.equal(row("req-ok").usageStatus, "done");
    assert.equal(row("req-ok").usage?.totals.quota, 6);

    // Without a token the backfill is disabled: rows stay pending, no request is sent, no error.
    const callsBefore = server.calls.length;
    const disabled = new ModelUsageBackfill({ store: f.requests, baseUrl: server.baseUrl, userId: "7", log: silentLog });
    f.requests.upsertRequest(baseRequest({ requestId: "req-disabled", tries: [{ provider: "relay-a", model: "ok", status: 200, tokensApiRequestId: "never-found" }] }) as never, 1);
    assert.equal(await disabled.runOnce(9000), 0);
    assert.equal(server.calls.length, callsBefore);
    assert.equal(row("req-disabled").usageStatus, "pending");
  } finally { await server?.close(); f.close(); }
});

test("token-scoped backfill resolves a whole batch in one tick regardless of maxRowsPerTick", async () => {
  const f = fixture();
  let server: MockLogServer | undefined;
  try {
    server = await startLogServer((url) => {
      assert.equal(url.pathname, "/api/log/token");
      const items = Array.from({ length: 30 }, (_, index) => ({
        type: 2, request_id: `batch-${index}`, input_tokens: 10, completion_tokens: 2, quota: 3, model_name: "deepseek-v4.1-flash",
      }));
      return { body: { success: true, data: items } };
    });
    for (let index = 0; index < 30; index += 1) {
      f.requests.upsertRequest(baseRequest({ requestId: `req-batch-${index}`, startedAt: 1000 + index,
        tries: [{ provider: "relay-a", model: "ok", status: 200, tokensApiRequestId: `batch-${index}` }] }) as never);
    }
    const backfill = new ModelUsageBackfill({
      store: f.requests, baseUrl: server.baseUrl, apiKey: "test-api-key",
      tokenRefreshMs: 1000, maxRowsPerTick: 20, maxAttempts: 3, retryBaseMs: 100, retryMaxMs: 1000, log: silentLog,
    });
    assert.equal(await backfill.runOnce(1000), 30, "the cached batch is not capped at maxRowsPerTick");
    assert.equal(server.calls.length, 1, "one HTTP call resolves all 30 rows");
    assert.equal(f.requests.sessionRows("sess-1").every((row) => row.usageStatus === "done"), true);
  } finally { await server?.close(); f.close(); }
});

test("access-token backfill resolves recent logs from one /api/log/self batch before exact lookups", async () => {
  const f = fixture();
  let server: MockLogServer | undefined;
  try {
    server = await startLogServer((url) => {
      assert.equal(url.pathname, "/api/log/self");
      const id = url.searchParams.get("request_id");
      if (id) return { status: 500, body: { success: false, message: "exact lookup should not be needed" } };
      return { body: { success: true, data: { items: [
        { type: 2, request_id: "recent-1", input_tokens: 10, completion_tokens: 2, quota: 3 },
        { type: 2, request_id: "recent-2", input_tokens: 20, completion_tokens: 4, quota: 6 },
      ], total: 2 } } };
    });
    for (const id of ["recent-1", "recent-2"]) {
      f.requests.upsertRequest(baseRequest({ requestId: `req-${id}`, tries: [
        { provider: "relay-a", model: "ok", status: 200, tokensApiRequestId: id },
      ] }) as never);
    }
    const backfill = new ModelUsageBackfill({
      store: f.requests, baseUrl: server.baseUrl, accessToken: "test-access-token", userId: "42",
      tokenRefreshMs: 1000, maxAttempts: 3, retryBaseMs: 100, retryMaxMs: 1000, log: silentLog,
    });
    assert.equal(await backfill.runOnce(1000), 2);
    assert.equal(server.calls.length, 1, "both rows resolve from the single recent page");
    assert.equal(server.calls[0]!.url.searchParams.get("request_id"), null);
    assert.equal(f.requests.sessionRows("sess-1").every((row) => row.usageStatus === "done"), true);
  } finally { await server?.close(); f.close(); }
});

test("parseTokensApiLogItem tolerates both string and object `other` payloads", () => {
  const fromString = parseTokensApiLogItem({
    type: 5, request_id: "r1", content: "err", other: JSON.stringify({ status: 429, error_type: "rate_limit", error_code: "too_many" }),
  }, "fallback");
  assert.equal(fromString?.tokensApiRequestId, "r1");
  assert.equal(fromString?.status, "429");
  assert.equal(fromString?.errorType, "rate_limit");
  assert.equal(fromString?.errorCode, "too_many");
  const fromObject = parseTokensApiLogItem({
    type: 2, prompt_tokens: "9", completion_tokens: 3, cache_write_tokens: 2,
    other: { input_tokens: 9, cache_tokens: 1, quota: 4 },
  }, "fallback");
  assert.equal(fromObject?.tokensApiRequestId, "fallback");
  assert.equal(fromObject?.inputTokens, 9);
  assert.equal(fromObject?.completionTokens, 3);
  assert.equal(fromObject?.cacheTokens, 3, "cache_tokens (read) + cache_write_tokens");
  assert.equal(fromObject?.quota, 4);
  assert.equal(parseTokensApiLogItem("garbage", "r"), undefined);
});

// ---------------------------------------------------------------------------
// Read-only API
// ---------------------------------------------------------------------------

async function startApi(f: Fixture, options: { backfillEnabled?: boolean; limit?: number; billing?: any } = {}) {
  const api = new AgentControlApi(f.store, new AgentControlStore(f.store.db, { actionsMs: 1000, attachmentsMs: 1000 }), new BridgeRegistry(), {
    readToken: "read-token", writeToken: "write-token",
    modelRequests: f.requests, modelUsageBackfillEnabled: options.backfillEnabled === true,
    modelBilling: () => options.billing,
    sseKeepaliveMs: 1000, ssePollMs: 1000, sseMaxBackpressure: 10, actionTimeoutMs: 1000,
  });
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://control.test");
    if (!url.pathname.startsWith("/api/v1/")) { response.writeHead(404); response.end(); return; }
    void api.handle(request, response).then((handled) => { if (!handled) { response.writeHead(404); response.end(); } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    get: (path: string, token: string | null = "read-token") => fetch(`${base}${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }),
    close: () => new Promise<void>((resolve) => { server.close(); server.closeAllConnections(); resolve(); }),
  };
}

test("GET /api/v1/sessions/:id/model-usage aggregates the session and returns metadata-only details", async () => {
  const f = fixture();
  let api: Awaited<ReturnType<typeof startApi>> | undefined;
  try {
    f.store.createSession({ id: "sess-1", machineId: "dev", agentType: "claude-code", projectName: "repo", projectPath: "/work/repo",
      matrixRoomId: "", matrixThreadId: null, nativeSessionId: "claude-native-1", status: "stopped", createdAt: 1, updatedAt: 1 });
    f.store.createSession({ id: "sess-2", machineId: "dev", agentType: "claude-code", projectName: "repo", projectPath: "/work/repo",
      matrixRoomId: "", matrixThreadId: null, nativeSessionId: "claude-native-2", status: "stopped", createdAt: 1, updatedAt: 1 });

    f.requests.upsertRequest(baseRequest({
      requestId: "req-fallback", startedAt: 1000, finishedAt: 1100, totalMs: 100, sessionId: "sess-1",
      requestedModel: "primary", servedProvider: "relay-a", servedModel: "ok",
      tries: [
        { provider: "relay-a", model: "flaky", status: 503, ms: 5, cooldownMs: 40000, tokensApiRequestId: "oneapi-1" },
        { provider: "relay-a", model: "ok", status: 200, ms: 10, tokensApiRequestId: "oneapi-2" },
      ],
    }) as never, 1);
    // Mapped through sessions.native_session_id (Claude's native header).
    f.requests.upsertRequest(baseRequest({
      requestId: "req-native", startedAt: 2000, finishedAt: 2050, totalMs: 50, sessionId: null, nativeSessionId: "claude-native-1",
      attributionSource: "claude-session-id", requestedModel: "simple", servedProvider: null, servedModel: null, finalStatus: 502,
      tries: [{ provider: "relay-broken", model: "heavy", error: "connect ECONNREFUSED", ms: 2 }],
    }) as never, 1);
    f.requests.upsertRequest(baseRequest({
      requestId: "req-cooldown", startedAt: 3000, finishedAt: 3010, totalMs: 10, sessionId: "sess-1",
      requestedModel: "primary", servedProvider: "relay-a", servedModel: "ok", attributionSource: "codex-turn-metadata",
      tries: [
        { provider: "relay-a", model: "flaky", skipped: "cooldown", cooldownTriggerRequestId: "oneapi-1" },
        { provider: "relay-a", model: "ok", status: 200, ms: 3, tokensApiRequestId: "oneapi-3" },
      ],
    }) as never, 1);
    f.requests.upsertRequest(baseRequest({
      requestId: "req-aborted", startedAt: 4000, finishedAt: 4200, totalMs: 200, stream: true, clientAborted: true,
      sessionId: "sess-1", servedProvider: "relay-a", servedModel: "other-model", requestedModel: "primary",
      tries: [{ provider: "relay-a", model: "other-model", status: 200, ms: 3 }],
    }) as never, 1);
    // Another session's traffic must not leak into this aggregate.
    f.requests.upsertRequest(baseRequest({ requestId: "req-other-session", sessionId: "sess-2", startedAt: 5000 }) as never, 1);

    const usage = (input: number, completion: number, cache: number, quota: number) => ({
      logs: [{ tokensApiRequestId: "oneapi-x", type: 2, inputTokens: input, promptTokens: input, completionTokens: completion, cacheTokens: cache, quota }],
      totals: { inputTokens: input, promptTokens: input, completionTokens: completion, cacheTokens: cache, quota, consumptionLogs: 1, errorLogs: 0 },
      missing: [], fetchedAt: 10,
    });
    f.requests.saveUsage("req-fallback", "done", usage(10, 5, 1, 9), 1, 10);
    f.requests.saveUsage("req-native", "unavailable", { logs: [], totals: { inputTokens: 0, promptTokens: 0, completionTokens: 0, cacheTokens: 0, quota: 0, consumptionLogs: 0, errorLogs: 0 }, missing: [], reason: "no_tokens_api_request_id", fetchedAt: 10 }, 1, 10);
    f.requests.saveUsage("req-cooldown", "done", usage(4, 2, 0, 3), 1, 10);
    // req-aborted stays pending (default).

    const billing = { displayType: "USD" as const, quotaPerUnit: 500000, usdToCurrency: 1, symbol: "$", fetchedAt: 10 };
    const server = await startApi(f, { backfillEnabled: true, billing });
    api = server;
    assert.equal((await server.get("/api/v1/sessions/sess-1/model-usage", null)).status, 401, "the API keeps its bearer-auth style");
    assert.equal((await server.get("/api/v1/sessions/sess-1/model-usage", "wrong")).status, 401);

    const response = await server.get("/api/v1/sessions/sess-1/model-usage?limit=2");
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, any>;
    assert.equal(body.sessionId, "sess-1");
    assert.deepEqual(body.billing, billing);
    const summary = body.summary;
    assert.equal(summary.requestCount, 4);
    assert.equal(summary.servedCount, 3);
    assert.equal(summary.failedCount, 1);
    assert.equal(summary.clientAbortedCount, 1);
    assert.equal(summary.fallbackCount, 1, "only the request with two real attempts fell back");
    assert.equal(summary.cooldownSkipCount, 1);
    assert.deepEqual(summary.actualModels, [
      { provider: "relay-a", model: "ok", count: 2 },
      { provider: "relay-a", model: "other-model", count: 1 },
    ]);
    assert.equal(summary.usage.status, "partial");
    assert.deepEqual(summary.usage.counts, { pending: 1, partial: 0, done: 2, unavailable: 1 });
    assert.equal(summary.usage.backfillEnabled, true);
    assert.equal(summary.usage.resolvedRequests, 2);
    assert.equal(summary.usage.totals.inputTokens, 14);
    assert.equal(summary.usage.totals.completionTokens, 7);
    assert.equal(summary.usage.totals.cacheTokens, 1);
    assert.equal(summary.usage.totals.quota, 12);

    assert.equal(body.requests.length, 2, "limit bounds the recent detail list");
    assert.deepEqual(body.requests.map((item: any) => item.requestId), ["req-aborted", "req-cooldown"]);
    const cooldown = body.requests.find((item: any) => item.requestId === "req-cooldown");
    const skipped = cooldown.attempts.find((attempt: any) => attempt.skipped === "cooldown");
    assert.equal(skipped.cooldownTriggerRequestId, "oneapi-1");
    assert.equal(cooldown.usage.status, "done");
    assert.equal(cooldown.usage.totals.quota, 3);
    assert.equal(cooldown.fallback, false, "a cooldown skip is not an upstream fallback");

    const all = await (await server.get("/api/v1/sessions/sess-1/model-usage?limit=100")).json() as Record<string, any>;
    const fallback = all.requests.find((item: any) => item.requestId === "req-fallback");
    assert.equal(fallback.fallback, true);
    assert.deepEqual(fallback.attempts.map((attempt: any) => attempt.tokensApiRequestId), ["oneapi-1", "oneapi-2"]);
    const native = all.requests.find((item: any) => item.requestId === "req-native");
    assert.equal(native.attributionSource, "claude-session-id", "the native mapping happened in the store");
    const text = JSON.stringify(body);
    for (const forbidden of ["authorization", "Bearer", "sk-fake", "\"messages\"", "\"prompt\":"]) {
      assert.ok(!text.includes(forbidden), `the model-usage API must not include ${forbidden}`);
    }

    const missing = await server.get("/api/v1/sessions/does-not-exist/model-usage");
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { error: { code: string } }).error.code, "session_not_found");
    assert.equal((await server.get("/api/v1/sessions/sess-1/model-usage?limit=0")).status, 400);
    assert.equal((await server.get("/api/v1/sessions/sess-1/model-usage?limit=101")).status, 400);
  } finally { await api?.close(); f.close(); }
});

test("summary counts a client-aborted request separately from an upstream failure", () => {
  const f = fixture();
  try {
    f.requests.upsertRequest(baseRequest({
      requestId: "req-aborted-before", sessionId: "sess-aborted",
      servedProvider: null, servedModel: null, finalStatus: null, clientAborted: true,
      tries: [{ provider: "relay-a", model: "ok" }],
    }) as never, 1);
    const payload = buildModelUsagePayload(f.requests, "sess-aborted", 20, true);
    assert.equal(payload.summary.requestCount, 1);
    assert.equal(payload.summary.servedCount, 0);
    assert.equal(payload.summary.failedCount, 0, "a client abort before an upstream answer is not an upstream failure");
    assert.equal(payload.summary.clientAbortedCount, 1);
  } finally { f.close(); }
});

test("parseTokensApiStatusBilling uses TokensAPI's own currency display settings", () => {
  const usd = parseTokensApiStatusBilling({ success: true, data: {
    quota_per_unit: 500000, quota_display_type: "USD", usd_exchange_rate: 7.3,
  } }, 123);
  assert.deepEqual(usd, { displayType: "USD", quotaPerUnit: 500000, usdToCurrency: 1, symbol: "$", fetchedAt: 123 });
  const cny = parseTokensApiStatusBilling({ data: {
    quota_per_unit: 500000, quota_display_type: "CNY", usd_exchange_rate: 7.3,
  } }, 123);
  assert.equal(cny?.displayType, "CNY");
  assert.equal(cny?.symbol, "¥");
  assert.equal(cny?.usdToCurrency, 7.3);
  const custom = parseTokensApiStatusBilling({ data: {
    quota_per_unit: 500000, quota_display_type: "CUSTOM", custom_currency_symbol: "€", custom_currency_exchange_rate: 2,
  } }, 123);
  assert.deepEqual(custom, { displayType: "CUSTOM", quotaPerUnit: 500000, usdToCurrency: 2, symbol: "€", fetchedAt: 123 });
  assert.equal(parseTokensApiStatusBilling({ data: { quota_per_unit: 500000, display_in_currency: false } })?.displayType, "TOKENS");
  assert.equal(parseTokensApiStatusBilling({ data: { quota_per_unit: 0 } }), undefined);
  assert.equal(parseTokensApiStatusBilling("garbage"), undefined);

  const f = fixture();
  try {
    const billing = { displayType: "USD" as const, quotaPerUnit: 500000, usdToCurrency: 1, symbol: "$", fetchedAt: 1 };
    const payload = buildModelUsagePayload(f.requests, "sess-billing", 20, true, billing);
    assert.deepEqual(payload.billing, billing);
  } finally { f.close(); }
});

test("model-usage summary reports honest empty and not-configured states", () => {
  const f = fixture();
  try {
    f.store.createSession({ id: "sess-empty", machineId: "dev", agentType: "pi", projectName: "repo", projectPath: "/work/repo",
      matrixRoomId: "", matrixThreadId: null, nativeSessionId: null, status: "stopped", createdAt: 1, updatedAt: 1 });
    const empty = buildModelUsagePayload(f.requests, "sess-empty", 20, false);
    assert.equal(empty.summary.requestCount, 0);
    assert.equal(empty.summary.usage.status, "none");
    assert.equal(empty.summary.usage.backfillEnabled, false);
    assert.deepEqual(empty.requests, []);

    f.requests.upsertRequest(baseRequest({ requestId: "req-pending", sessionId: "sess-empty", tries: [] }) as never, 1);
    const pending = buildModelUsagePayload(f.requests, "sess-empty", 20, false);
    assert.equal(pending.summary.usage.status, "pending");
    assert.equal(pending.summary.usage.counts.pending, 1);
    assert.equal(pending.summary.usage.backfillEnabled, false);
    assert.equal(pending.summary.usage.totals.quota, 0);
  } finally { f.close(); }
});
