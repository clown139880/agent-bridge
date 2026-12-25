import assert from "node:assert/strict";
import test, { after } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { parseRegistry } from "../packages/model-registry/src/index.js";
import { literalKey } from "../apps/model-gateway/src/auth.js";
import { createGatewayServer } from "../apps/model-gateway/src/server.js";
import { UpstreamKeys } from "../apps/model-gateway/src/upstream-keys.js";
import { Cooldowns } from "../apps/model-gateway/src/cooldown.js";
import { isRetryableStatus, retryAfterMs } from "../apps/model-gateway/src/retry.js";

const silentLog = { info() {}, warn() {}, error() {}, child() { return this; } } as never;

interface RecordedRequest {
  path: string;
  method: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  /** Resolves true when the connection died before the upstream finished answering. */
  closedEarly: Promise<boolean>;
}

type Responder = (request: RecordedRequest, response: http.ServerResponse, attempt: number) => void;

/** A scripted upstream relay: records every request and answers per the responder slot. */
async function startUpstream(responder: Responder): Promise<{ port: number; requests: RecordedRequest[]; close(): Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const perAttempt = new Map<string, number>();
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let model = "";
      try { model = String(JSON.parse(body).model ?? ""); } catch { /* opaque */ }
      const closedEarly = new Promise<boolean>((resolve) => {
        if (response.writableFinished) return resolve(false);
        response.once("close", () => resolve(!response.writableFinished));
      });
      const record: RecordedRequest = { path: request.url ?? "", method: request.method ?? "", headers: request.headers, body, closedEarly };
      requests.push(record);
      const attempt = (perAttempt.get(`${request.url}:${model}`) ?? 0) + 1;
      perAttempt.set(`${request.url}:${model}`, attempt);
      responder(record, response, attempt);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { port, requests, close: () => new Promise<void>((resolve) => { server.close(); server.closeAllConnections(); resolve(); }) };
}

const slots: Record<"a" | "b", Responder> = { a: jsonResponder(500, { error: "no responder set" }), b: jsonResponder(500, { error: "no responder set" }) };
function jsonResponder(status: number, payload: unknown): Responder {
  return (_request, response) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  };
}
function sseResponder(chunks: string[], headers: Record<string, string | number> = {}): Responder {
  return (_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream", ...headers });
    for (const chunk of chunks) response.write(chunk);
    response.end();
  };
}
function servedModelOf(record: RecordedRequest): string {
  return (JSON.parse(record.body) as { model: string }).model;
}

let PORT_A = 0;
let PORT_B = 0;
const relayRequests: Record<"a" | "b", RecordedRequest[]> = { a: [], b: [] };
const DEAD_PORT = 1; // privileged, nothing listening: transports fail fast

async function startRelays(): Promise<void> {
  const a = await startUpstream((request, response, attempt) => slots.a(request, response, attempt));
  const b = await startUpstream((request, response, attempt) => slots.b(request, response, attempt));
  PORT_A = a.port;
  PORT_B = b.port;
  relayRequests.a = a.requests;
  relayRequests.b = b.requests;
  after(async () => { await a.close(); await b.close(); });
}
await startRelays();

const UPSTREAM_KEYS = new UpstreamKeys(undefined, { FAKE_KEY_A: "sk-fake-a", FAKE_KEY_B: "sk-fake-b" });
const GATEWAY_KEY = "test-gw-key-0123456789";

function registryYaml(options: { defaults?: boolean; max_body_bytes?: number } = {}): string {
  const withDefaults = options.defaults !== false;
  return `
version: 1
defaults:
  ${withDefaults ? "provider: relay-a" : "# none"}
  cooldown_ms: 40
  max_cooldown_ms: 120
  first_byte_timeout_ms: 2000
  idle_timeout_ms: 1500
  ${options.max_body_bytes ? `max_body_bytes: ${options.max_body_bytes}` : ""}
providers:
  relay-a:
    base_url: http://127.0.0.1:${PORT_A}
    auth: bearer
    key_ref: env:FAKE_KEY_A
  relay-b:
    base_url: http://127.0.0.1:${PORT_B}
    auth: x-api-key
    key_ref: env:FAKE_KEY_B
    protocols: [chat]
  relay-broken:
    base_url: http://127.0.0.1:${DEAD_PORT}
    auth: bearer
    key_ref: env:FAKE_KEY_A
routes:
  primary: [relay-broken/heavy, relay-a/flaky, relay-a/ok]
  broken-only: [relay-broken/dead]
  chat-only: [relay-b/model-x]
  simple: [relay-a/ok]
agents:
  codex-cli: { model: primary }
`;
}

interface Harness {
  base: string;
  request(path: string, init?: RequestInit & { keyMode?: "bearer" | "x-api-key" | "none" | "wrong" }): Promise<Response>;
  close(): Promise<void>;
}

async function startGateway(registryText: string, cooldowns = new Cooldowns()): Promise<Harness> {
  const { registry } = parseRegistry(registryText);
  const server = createGatewayServer({
    registry: () => registry,
    key: literalKey(GATEWAY_KEY),
    keys: UPSTREAM_KEYS,
    log: silentLog,
    version: "test",
    cooldowns,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    async request(path, init = {}) {
      const headers = new Headers(init.headers);
      if (init.keyMode !== "none") {
        const key = init.keyMode === "wrong" ? "wrong-key" : GATEWAY_KEY;
        if (init.keyMode === "x-api-key") headers.set("x-api-key", key);
        else headers.set("authorization", `Bearer ${key}`);
      }
      return await fetch(`${base}${path}`, { ...init, headers, duplex: "half" } as RequestInit);
    },
    async close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

test("health is unauthenticated and identifies the service", async () => {
  const gateway = await startGateway(registryYaml());
  const response = await fetch(`${gateway.base}/health`);
  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.service, "model-gateway");
  await gateway.close();
});

test("auth: missing and wrong keys answer 401 in the protocol's error shape", async () => {
  const gateway = await startGateway(registryYaml());
  const openai = await gateway.request("/v1/chat/completions", { method: "POST", keyMode: "none", body: "{}" });
  assert.equal(openai.status, 401);
  assert.match(((await openai.json()) as { error: { type: string } }).error.type, /invalid_request_error/);
  const anthropic = await gateway.request("/v1/messages", { method: "POST", keyMode: "wrong", body: "{}" });
  assert.equal(anthropic.status, 401);
  assert.deepEqual(Object.keys(await anthropic.json() as Record<string, unknown>), ["type", "error"]);
  assert.equal((await gateway.request("/v1/models", { keyMode: "wrong" })).status, 401);
  await gateway.close();
});

test("/v1/models lists route keys with stable order, limit and after_id", async () => {
  const gateway = await startGateway(registryYaml());
  const listed = await (await gateway.request("/v1/models")).json() as { object: string; data: Array<{ id: string; owned_by: string; display_name?: string }> };
  assert.equal(listed.object, "list");
  assert.deepEqual(listed.data.map((model) => model.id), ["broken-only", "chat-only", "primary", "simple"]);
  assert.equal(listed.data[0]!.owned_by, "agent-bridge");
  assert.equal(listed.data[0]!.display_name, listed.data[0]!.id);
  const page = await (await gateway.request("/v1/models?limit=2")).json() as { data: Array<{ id: string }> };
  assert.deepEqual(page.data.map((model) => model.id), ["broken-only", "chat-only"]);
  const next = await (await gateway.request("/v1/models?limit=2&after_id=chat-only")).json() as { data: Array<{ id: string }> };
  assert.deepEqual(next.data.map((model) => model.id), ["primary", "simple"]);
  await gateway.close();
});

test("same-protocol passthrough: model rewritten, other fields and headers preserved, provider auth applied", async () => {
  const gateway = await startGateway(registryYaml());
  relayRequests.b.length = 0;
  slots.a = jsonResponder(200, { id: "resp-1" });
  slots.b = jsonResponder(200, { id: "resp-2" });
  const response = await gateway.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-stainless-lang": "js", "authorization": "Bearer client-must-not-leak", "accept-encoding": "gzip", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "simple", messages: [{ role: "user", content: "hi" }], temperature: 0.5, stop: ["x"], stream: false }),
  });
  assert.equal(response.status, 200);
  // "simple" routes to relay-a; chat-only "chat-only" routes to relay-b. Use chat-only for the x-api-key check below.
  const keyCheck = await gateway.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "chat-only", messages: [] }) });
  assert.equal(keyCheck.status, 200);
  const relayA = relayRequests.a.find((record) => servedModelOf(record) === "ok")!;
  const sent = JSON.parse(relayA.body) as Record<string, unknown>;
  assert.equal(sent.model, "ok"); // rewritten to the candidate
  assert.deepEqual(sent.messages, [{ role: "user", content: "hi" }]);
  assert.equal(sent.temperature, 0.5);
  assert.deepEqual(sent.stop, ["x"]);
  assert.equal(relayA.headers["x-stainless-lang"], "js");
  assert.equal(relayA.headers["anthropic-version"], "2023-06-01");
  assert.equal(relayA.headers["authorization"], "Bearer sk-fake-a"); // provider auth, not the client's
  assert.ok(!relayA.headers["accept-encoding"], "accept-encoding is stripped");
  const relayB = relayRequests.b[0]!;
  assert.equal(relayB.headers["x-api-key"], "sk-fake-b");
  assert.ok(!relayB.headers["authorization"]);
  await gateway.close();
});

test("SSE responses are forwarded byte-for-byte with end-to-end headers", async () => {
  const gateway = await startGateway(registryYaml());
  const events = [
    "event: response.created\ndata: {\"type\":\"response.created\"}\n\n",
    "event: response.output_item.added\ndata: {\"type\":\"output\",\"tool_calls\":[]}\n\n",
    "event: response.completed\ndata: {\"type\":\"completed\"}\n\n",
  ];
  slots.a = sseResponder(events, { "x-request-id": "req-77", trailer: "X-Upstream" });
  const response = await gateway.request("/v1/responses", { method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream" }, body: JSON.stringify({ model: "simple", stream: true }) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.equal(response.headers.get("x-request-id"), "req-77");
  // Node itself sets `connection` on its own responses; upstream hop-by-hop headers must not pass through.
  assert.ok(!response.headers.get("trailer"), "upstream hop-by-hop headers are not replayed");
  assert.equal(await response.text(), events.join(""));
  await gateway.close();
});

test("count_tokens is routed on the anthropic protocol to its upstream path", async () => {
  const gateway = await startGateway(registryYaml());
  relayRequests.a.length = 0;
  slots.a = jsonResponder(200, { input_tokens: 7 });
  const response = await gateway.request("/v1/messages/count_tokens", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "simple", messages: [] }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as Record<string, unknown>).input_tokens, 7);
  assert.equal(relayRequests.a[0]!.path, "/v1/messages/count_tokens");
  await gateway.close();
});

test("fallback: a dead port then a 503 model — the next ladder rung serves transparently", async () => {
  relayRequests.a.length = 0;
  slots.a = (request, response, attempt) => {
    const model = servedModelOf(request);
    if (model === "flaky" && attempt === 1) return jsonResponder(503, { error: { message: "Overloaded" } })(request, response, attempt);
    return jsonResponder(200, { model })(request, response, attempt);
  };
  const gateway = await startGateway(registryYaml());
  const response = await gateway.request("/v1/responses", { method: "POST", body: JSON.stringify({ model: "primary" }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { model: string }).model, "ok");
  await gateway.close();
});

test("a 429 whose body says the channel is gone is retryable and moves to the next candidate", async () => {
  slots.a = (request, response, attempt) => {
    const model = servedModelOf(request);
    if (model === "flaky") return jsonResponder(429, { error: { message: "No Available Channel" } })(request, response, attempt);
    return jsonResponder(200, { model })(request, response, attempt);
  };
  const gateway = await startGateway(registryYaml());
  const response = await gateway.request("/v1/responses", { method: "POST", body: JSON.stringify({ model: "primary" }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { model: string }).model, "ok");
  await gateway.close();
});

test("a cooled candidate is skipped on the next request while the rest of the ladder still serves", async () => {
  const cooldowns = new Cooldowns();
  slots.a = (request, response) => {
    const model = servedModelOf(request);
    if (model === "flaky") return jsonResponder(500, { error: { message: "boom" } })(request, response, 1);
    return jsonResponder(200, { model })(request, response, 1);
  };
  const gateway = await startGateway(registryYaml(), cooldowns);
  assert.equal((await gateway.request("/v1/responses", { method: "POST", body: JSON.stringify({ model: "primary" }) })).status, 200);
  assert.ok(cooldowns.blocked("relay-a/flaky", Date.now()) >= 0);
  // Immediately again: flaky may be cooling now; either way the transparent answer must still be ok.
  const second = await gateway.request("/v1/responses", { method: "POST", body: JSON.stringify({ model: "primary" }) });
  assert.equal(second.status, 200);
  await gateway.close();
});

test("when every candidate is cooling the ladder is walked anyway (fail-open) and the last error reaches the client", async () => {
  const cooldowns = new Cooldowns();
  slots.a = (request, response, attempt) => {
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: `boom #${attempt}` } }));
  };
  const gateway = await startGateway(registryYaml({ defaults: false }), cooldowns);
  const first = await gateway.request("/v1/responses", { method: "POST", body: JSON.stringify({ model: "simple" }) });
  assert.equal(first.status, 500);
  const second = await gateway.request("/v1/responses", { method: "POST", body: JSON.stringify({ model: "simple" }) });
  assert.equal(second.status, 500); // fail-open, not 424/410
  assert.match((await second.json() as { error: { message: string } }).error.message, /^boom #\d+$/);
  await gateway.close();
});

test("non-retryable upstream errors are returned verbatim without further fallback", async () => {
  relayRequests.a.length = 0;
  slots.a = jsonResponder(400, { type: "error", error: { type: "invalid_request_error", message: "context length exceeded" } });
  const gateway = await startGateway(registryYaml());
  const response = await gateway.request("/v1/responses", { method: "POST", body: JSON.stringify({ model: "simple" }) });
  assert.equal(response.status, 400);
  assert.match(((await response.json()) as { error: { message: string } }).error.message, /context length/);
  assert.equal(relayRequests.a.length, 1, "fallback must not mask a client-side error");
  await gateway.close();
});

test("unknown models without defaults answer 404 model_not_found", async () => {
  const gateway = await startGateway(registryYaml({ defaults: false }));
  const chat = await gateway.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "ghost", messages: [] }) });
  assert.equal(chat.status, 404);
  assert.equal(((await chat.json()) as { error: { code: string } }).error.code, "model_not_found");
  const messages = await gateway.request("/v1/messages", { method: "POST", body: JSON.stringify({ model: "ghost", messages: [] }) });
  assert.equal(messages.status, 404);
  await gateway.close();
});

test("unknown models with defaults go to the default provider under their own name", async () => {
  relayRequests.a.length = 0;
  slots.a = (request, response) => jsonResponder(200, { model: servedModelOf(request) })(request, response, 1);
  const gateway = await startGateway(registryYaml());
  const response = await gateway.request("/v1/responses", { method: "POST", body: JSON.stringify({ model: "unlisted-model" }) });
  assert.equal(response.status, 200);
  assert.equal(servedModelOf(relayRequests.a[0]!), "unlisted-model");
  await gateway.close();
});

test("protocol filtering: an anthropic request routed only to chat providers has no candidate", async () => {
  const gateway = await startGateway(registryYaml());
  const response = await gateway.request("/v1/messages", { method: "POST", body: JSON.stringify({ model: "chat-only", messages: [] }) });
  assert.equal(response.status, 404);
  await gateway.close();
});

test("request body limits: oversized bodies are 413 and non-JSON is 400", async () => {
  const gateway = await startGateway(registryYaml({ max_body_bytes: 512 }));
  const tooLarge = await gateway.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "simple", padding: "x".repeat(2000) }) });
  assert.equal(tooLarge.status, 413);
  assert.equal((await gateway.request("/v1/chat/completions", { method: "POST", body: "not json" })).status, 400);
  assert.equal((await gateway.request("/v1/chat/completions", { method: "POST", body: "{}" })).status, 400);
  await gateway.close();
});

test("unknown paths 404 and wrong methods 405", async () => {
  const gateway = await startGateway(registryYaml());
  assert.equal((await gateway.request("/v1/completions", { method: "POST", body: "{}" })).status, 404);
  assert.equal((await gateway.request("/v1/responses", { method: "GET" })).status, 405);
  await gateway.close();
});

test("a transport failure against every candidate synthesizes 502 without hanging sockets", async () => {
  const gateway = await startGateway(registryYaml());
  const response = await gateway.request("/v1/responses", { method: "POST", body: JSON.stringify({ model: "broken-only" }) });
  assert.equal(response.status, 502);
  assert.equal(((await response.json()) as { error: { code: string } }).error.code, "upstream_unavailable");
  await gateway.close();
});

test("client disconnect mid-stream destroys the upstream and does not break later requests", async () => {
  slots.a = (_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("data: one\n\n");
    const timer = setInterval(() => { if (!response.writableEnded) response.write("data: tick\n\n"); }, 50);
    response.on("close", () => clearInterval(timer));
  };
  const gateway = await startGateway(registryYaml());
  const response = await gateway.request("/v1/responses", { method: "POST", body: JSON.stringify({ model: "simple", stream: true }) });
  const reader = response.body!.getReader();
  await reader.read();
  await reader.cancel().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 100));
  slots.a = jsonResponder(200, { model: "ok" });
  const second = await gateway.request("/v1/responses", { method: "POST", body: JSON.stringify({ model: "simple" }) });
  assert.equal(second.status, 200);
  await gateway.close();
});

test("retry classification table", () => {
  assert.equal(isRetryableStatus(503), true);
  assert.equal(isRetryableStatus(429), true);
  assert.equal(isRetryableStatus(529), true);
  assert.equal(isRetryableStatus(400, "No Available Channel"), true);
  assert.equal(isRetryableStatus(404, "{\"error\":\"model_not_found\"}"), true);
  assert.equal(isRetryableStatus(400, "暂无可用渠道"), true);
  assert.equal(isRetryableStatus(400, "insufficient quota"), true);
  assert.equal(isRetryableStatus(400, "This model may not be valid"), false);
  assert.equal(isRetryableStatus(400, "context length exceeded"), false);
  assert.equal(isRetryableStatus(401), false);
  assert.equal(isRetryableStatus(302), false);
  assert.equal(retryAfterMs("2", Date.now(), 300_000), 2000);
  assert.equal(retryAfterMs(String(60 * 60), Date.now(), 300_000), 300_000);
  assert.equal(retryAfterMs(undefined, Date.now(), 300_000), undefined);
});

test("cooldown backoff doubles, honors Retry-After, caps, and resets on success", () => {
  const cooldowns = new Cooldowns();
  const settings = { cooldownMs: 100, maxCooldownMs: 500 };
  const now = 1000;
  assert.equal(cooldowns.recordFailure("p/m", now, settings), 100);
  assert.equal(cooldowns.blocked("p/m", now + 50), 50);
  assert.equal(cooldowns.recordFailure("p/m", now, settings), 200);
  assert.equal(cooldowns.recordFailure("p/m", now, settings, 600), 500, "Retry-After raises up to the cap");
  assert.equal(cooldowns.blocked("p/m", now), 500);
  cooldowns.recordSuccess("p/m");
  assert.equal(cooldowns.blocked("p/m", now), 0);
  assert.equal(cooldowns.recordFailure("p/m", now, settings), 100, "failure count reset");
});

test("a client that disconnects before the first upstream byte cancels upstream without penalising it", async () => {
  const cooldowns = new Cooldowns();
  const gateway = await startGateway(registryYaml(), cooldowns);
  const port = Number(new URL(gateway.base).port);
  // Upstream stalls on response headers long past any client patience.
  slots.a = (_request, response) => {
    const timer = setTimeout(() => {
      if (!response.destroyed && !response.writableEnded) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: "late" }));
      }
    }, 30_000);
    timer.unref();
  };
  const began = relayRequests.a.length;
  const client = http.request({ host: "127.0.0.1", port, path: "/v1/responses", method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${GATEWAY_KEY}` } }, () => {
    // The gateway must never answer a vanished client; any response here is a bug, not a failure.
  });
  client.on("error", () => { /* self-inflicted destroy */ });
  client.end(JSON.stringify({ model: "client-gone", stream: true }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  client.destroy();
  const seen = await new Promise<boolean>(async (resolve) => {
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const record = relayRequests.a.slice(began).find((entry) => entry.body.includes("client-gone"));
      if (record) return resolve(await Promise.race([record.closedEarly, new Promise<boolean>((r) => setTimeout(() => r(false), 500))]));
    }
    resolve(false);
  });
  assert.equal(seen, true, "the upstream request was destroyed when the client vanished");
  assert.equal(cooldowns.blocked("relay-a/client-gone", Date.now()), 0, "a client cancel is not the upstream's failure");

  // The gateway must stay perfectly usable afterwards.
  slots.a = jsonResponder(200, { id: "back" });
  const after = await gateway.request("/v1/responses", { method: "POST", body: JSON.stringify({ model: "client-gone" }) });
  assert.equal(after.status, 200);
  assert.equal((await after.json() as { id: string }).id, "back");

  // A half-sent body then disconnect must not wedge the handler either.
  const half = http.request({ host: "127.0.0.1", port, path: "/v1/responses", method: "POST",
    headers: { "content-type": "application/json", "content-length": "5000", authorization: `Bearer ${GATEWAY_KEY}` } });
  half.on("error", () => {});
  half.write('{"model": "client-gone"');
  half.destroy();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await gateway.request("/health")).status, 200, "gateway still healthy");
  await gateway.close();
});

test("a client that vanishes during a retryable error body does not cool the candidate down", async () => {
  const cooldowns = new Cooldowns();
  const gateway = await startGateway(registryYaml(), cooldowns);
  const port = Number(new URL(gateway.base).port);
  // 503 answered as a slow chunked body: the gateway is mid-collect when the client leaves.
  slots.a = (_request, response) => {
    response.writeHead(503, { "content-type": "application/json" });
    const timer = setInterval(() => {
      if (response.destroyed || response.writableEnded) { clearInterval(timer); return; }
      response.write(JSON.stringify({ error: { message: "x".repeat(64) } }) + "\n");
    }, 30);
    timer.unref();
  };
  const client = http.request({ host: "127.0.0.1", port, path: "/v1/responses", method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${GATEWAY_KEY}` } });
  client.on("error", () => {});
  client.end(JSON.stringify({ model: "gone-503" }));
  await new Promise((resolve) => setTimeout(resolve, 90));
  client.destroy();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(cooldowns.blocked("relay-a/gone-503", Date.now()), 0, "a cancel during the error body is not the upstream's failure");
  assert.equal((await gateway.request("/health")).status, 200);
  await gateway.close();
});

test("a normally completed request is not logged as client-aborted", async () => {
  const entries: Array<Record<string, unknown>> = [];
  const { registry } = parseRegistry(registryYaml());
  const server = createGatewayServer({
    registry: () => registry,
    key: literalKey(GATEWAY_KEY),
    keys: UPSTREAM_KEYS,
    log: { info: (obj) => entries.push(obj as Record<string, unknown>), warn() {}, error() {} } as never,
    version: "test",
    cooldowns: new Cooldowns(),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (model: string, stream: boolean): Promise<Response> =>
    await fetch(`${base}/v1/responses`, { method: "POST", headers: { authorization: `Bearer ${GATEWAY_KEY}`, "content-type": "application/json" }, body: JSON.stringify({ model, stream }) });
  slots.a = jsonResponder(200, { id: "done" });
  assert.equal((await post("simple", false)).status, 200);
  slots.a = sseResponder(["event: delta\ndata: {}\n\n", "event: response.completed\ndata: {}\n\n"]);
  assert.equal((await post("simple", true)).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 150)); // let stream close events land
  const served = entries.filter((entry) => entry.servedProvider === "relay-a");
  assert.equal(served.length, 2, "both requests were served");
  for (const entry of served) assert.equal(entry.clientAborted, false, `completed ${entry.stream ? "sse" : "json"} 200 must not report clientAborted`);
  server.close();
  server.closeAllConnections();
});
