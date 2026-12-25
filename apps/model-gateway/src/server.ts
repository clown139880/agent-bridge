/**
 * Model gateway HTTP surface (docs/model-gateway-design.zh.md §5): endpoints, auth, body
 * limits, /v1/models, /health, and per-request metadata logging. Plain Node http, no framework.
 */
import http from "node:http";
import https from "node:https";
import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { RegistryProtocol, ModelRegistry } from "@agent-bridge/model-registry";
import { authorize, type ClientKeySource } from "./auth.js";
import { Cooldowns } from "./cooldown.js";
import { badRequest, errorBody, methodNotAllowed, modelNotFoundError, notFound, payloadTooLarge, unauthorizedError } from "./errors.js";
import { parseAttribution } from "./attribution.js";
import { serveModelRequest } from "./proxy.js";
import type { ModelRequestLogRecord, RequestLogSink } from "./request-log.js";
import type { UpstreamKeys } from "./upstream-keys.js";

export interface GatewaySettings {
  /** Live registry accessor; undefined while no valid registry has been loaded. */
  registry: () => ModelRegistry | undefined;
  /** Client key source; undefined only with the explicit allow-anon loopback mode. */
  key: ClientKeySource | undefined;
  keys: UpstreamKeys;
  log: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void; error(obj: object, msg?: string): void; child(obj: object): unknown };
  version: string;
  cooldowns?: Cooldowns;
  httpAgent?: http.Agent;
  httpsAgent?: https.Agent;
  /** Optional JSONL metadata log (MODEL_GATEWAY_REQUEST_LOG); absent = no file. */
  requestLog?: RequestLogSink;
}

interface Endpoint {
  method: "GET" | "POST";
  protocol: RegistryProtocol;
  pathSuffix?: string;
}

const ENDPOINTS: Record<string, Endpoint> = {
  "/v1/responses": { method: "POST", protocol: "responses" },
  "/v1/messages": { method: "POST", protocol: "anthropic" },
  "/v1/messages/count_tokens": { method: "POST", protocol: "anthropic", pathSuffix: "/count_tokens" },
  "/v1/chat/completions": { method: "POST", protocol: "chat" },
  "/v1/models": { method: "GET", protocol: "chat" },
};

/** Fixed epoch so /v1/models ordering is stable across requests (design: stable, index-ordered). */
const MODELS_EPOCH = 1_700_000_000;

function sendJson(response: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const json = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(json), ...headers });
  response.end(json);
}

type BodyResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; tooLarge: boolean; clientGone?: boolean; error: ReturnType<typeof badRequest> | ReturnType<typeof payloadTooLarge> };

function readJsonBody(request: http.IncomingMessage, maxBytes: number): Promise<BodyResult> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value: BodyResult): void => {
      if (settled) return;
      settled = true;
      request.off("close", onGone);
      resolve(value);
    };
    // A client that disconnects mid-body leaves neither "end" nor "error" in time: settle as gone
    // and let the caller skip the response instead of holding the handler open.
    const onGone = (): void => settle({ ok: false, tooLarge: false, clientGone: true, error: badRequest("client disconnected") });
    request.once("close", onGone);
    const declared = Number(request.headers["content-length"] ?? "0");
    if (declared > maxBytes) {
      settle({ ok: false, tooLarge: true, error: payloadTooLarge(maxBytes) });
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    request.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        settle({ ok: false, tooLarge: true, error: payloadTooLarge(maxBytes) });
        return;
      }
      chunks.push(chunk);
    });
    request.on("error", () => settle({ ok: false, tooLarge: false, error: badRequest("unreadable request body") }));
    request.on("end", () => {
      request.off("close", onGone);
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value)) settle({ ok: false, tooLarge: false, error: badRequest("request body must be a JSON object") });
        else settle({ ok: true, value: value as Record<string, unknown> });
      } catch {
        settle({ ok: false, tooLarge: false, error: badRequest("request body is not valid JSON") });
      }
    });
  });
}

/** OpenAI-shaped model list over the registry's route keys (the names agents type). */
function modelsList(registry: ModelRegistry, url: URL): unknown {
  const ids = Object.keys(registry.routes).sort();
  const afterId = url.searchParams.get("after_id");
  const start = afterId ? Math.max(0, ids.indexOf(afterId) + 1) : 0;
  const limitParam = url.searchParams.get("limit");
  const limitRaw = limitParam === null ? Number.NaN : Number(limitParam);
  const limit = Number.isFinite(limitRaw) && limitRaw >= 0 ? Math.min(limitRaw, ids.length) : ids.length;
  const data = ids.slice(start, start + limit).map((id) => ({
    id,
    object: "model",
    created: MODELS_EPOCH,
    created_at: MODELS_EPOCH,
    owned_by: "agent-bridge",
    display_name: id,
  }));
  return { object: "list", data };
}

export function createGatewayServer(settings: GatewaySettings): http.Server {
  const cooldowns = settings.cooldowns ?? new Cooldowns();
  const httpAgent = settings.httpAgent ?? new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 1024 });
  const httpsAgent = settings.httpsAgent ?? new https.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 1024 });
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  loopDelay.enable();

  const server = http.createServer((request, response) => {
    void handle(settings, cooldowns, httpAgent, httpsAgent, loopDelay, request, response).catch((error) => {
      settings.log.error({ error, url: request.url }, "model gateway request crashed");
      if (!response.headersSent) sendJson(response, 500, errorBody("chat", { status: 500, type: "api_error", message: "internal gateway error" }));
      else response.destroy();
    });
  });
  // Long-lived SSE both ways: no total request cap; header timeouts only guard slow clients.
  server.requestTimeout = 0;
  server.keepAliveTimeout = 75_000;
  server.headersTimeout = 80_000;
  // Release everything a listening server could keep ref'd, so closing it lets a process exit.
  server.on("close", () => {
    loopDelay.disable();
    if (!settings.httpAgent) httpAgent.destroy();
    if (!settings.httpsAgent) httpsAgent.destroy();
  });
  return server;
}

async function handle(
  settings: GatewaySettings,
  cooldowns: Cooldowns,
  httpAgent: http.Agent,
  httpsAgent: https.Agent,
  loopDelay: ReturnType<typeof monitorEventLoopDelay>,
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  const started = Date.now();
  const url = new URL(request.url ?? "/", "http://gateway.local");
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;

  if (path === "/health") {
    sendJson(response, 200, {
      ok: true,
      service: "model-gateway",
      version: settings.version,
      rss_mb: Math.round((process.memoryUsage.rss() / 1048576) * 10) / 10,
      // Per-interval window: reset after each read so a burst long ago does not stain every later
      // reading (without this, percentiles are the process-lifetime histogram).
      event_loop_p99_ms: (() => { const p99 = Math.round((loopDelay.percentile(99) ?? 0) / 1e6 * 100) / 100; loopDelay.reset(); return p99; })(),
    });
    return;
  }

  const endpoint = ENDPOINTS[path];
  const requestId = randomUUID();
  const protocol: RegistryProtocol = endpoint?.protocol ?? "chat";
  const deny = (error: ReturnType<typeof unauthorizedError>): void => sendJson(response, error.status, errorBody(protocol, error));

  if (!endpoint) {
    deny(notFound(path));
    return;
  }
  if (endpoint.method !== request.method) {
    deny(methodNotAllowed());
    return;
  }
  if (settings.key && !authorize(request, settings.key)) {
    deny(unauthorizedError(protocol));
    return;
  }

  const registry = settings.registry();
  if (!registry) {
    deny({ status: 503, type: "api_error", code: "registry_unavailable", message: "no valid model registry is loaded" });
    return;
  }

  if (path === "/v1/models") {
    sendJson(response, 200, modelsList(registry, url));
    return;
  }

  const bodyResult = await readJsonBody(request, registry.defaults.max_body_bytes);
  if (!bodyResult.ok) {
    if (bodyResult.clientGone) return; // the peer is gone; there is nobody to answer
    if (bodyResult.tooLarge) {
      // The unread body would desync the keep-alive stream: answer, then close the connection.
      response.writeHead(bodyResult.error.status, { "content-type": "application/json", "connection": "close" });
      response.end(JSON.stringify(errorBody(protocol, bodyResult.error)), () => request.destroy());
      return;
    }
    deny(bodyResult.error);
    return;
  }
  const body = bodyResult.value;
  if (typeof body.model !== "string" || !body.model) {
    deny(badRequest("the request must carry a non-empty string `model`"));
    return;
  }

  const log = { info: (obj: object, msg?: string) => settings.log.info({ requestId, ...obj }, msg), warn: (obj: object, msg?: string) => settings.log.warn({ requestId, ...obj }, msg), error: (obj: object, msg?: string) => settings.log.error({ requestId, ...obj }, msg) };
  const attribution = parseAttribution(request.headers);
  const stream = request.headers.accept?.toString().includes("event-stream") || Boolean(body.stream);
  const outcome = await serveModelRequest(
    { registry, protocol: endpoint.protocol, pathSuffix: endpoint.pathSuffix, body, keys: settings.keys, cooldowns, httpAgent, httpsAgent, log },
    request,
    response,
  );
  if (!outcome.served && !response.headersSent && outcome.finalStatus === 404) {
    // No usable candidate for this model: answer in the request protocol's not-found shape.
    sendJson(response, 404, errorBody(endpoint.protocol, modelNotFoundError(String(body.model))));
    outcome.finalStatus = 404;
  }
  // A stream settles long after serveModelRequest returns: wait for the client response to
  // finish/close so the log line records the final status, abort flag and total duration.
  let clientAborted = outcome.clientAborted === true;
  if (outcome.settlement) {
    const settled = await outcome.settlement;
    clientAborted = settled.clientAborted;
    if (settled.error) {
      const lastAttempt = outcome.tries[outcome.tries.length - 1];
      if (lastAttempt && !lastAttempt.error) lastAttempt.error = settled.error;
    }
  } else {
    await responseSettled(response);
  }
  const finishedAt = Date.now();
  // Metadata-only request log: never the body, prompts, authorization or any key material.
  const record: ModelRequestLogRecord = {
    requestId,
    startedAt: started,
    finishedAt,
    endpoint: path,
    protocol: endpoint.protocol,
    requestedModel: String(body.model),
    sessionId: attribution.sessionId ?? null,
    nativeSessionId: attribution.nativeSessionId ?? null,
    attributionSource: attribution.attributionSource ?? null,
    servedProvider: outcome.servedProvider ?? null,
    servedModel: outcome.servedModel ?? null,
    finalStatus: outcome.finalStatus ?? null,
    stream,
    clientAborted,
    totalMs: finishedAt - started,
    tries: outcome.tries,
  };
  if (settings.requestLog) {
    try { settings.requestLog.write(record); } catch (error) {
      settings.log.warn({ error: error instanceof Error ? error.message : String(error) }, "model gateway request log write failed");
    }
  }
  settings.log.info({ ...record }, "model gateway request");
}

/** Resolves when a response has been handed off or its client vanished (guards against a stuck handler). */
function responseSettled(response: http.ServerResponse): Promise<void> {
  if (response.writableFinished || response.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, 60_000);
    timer.unref();
    function done(): void {
      clearTimeout(timer);
      response.off("finish", done);
      response.off("close", done);
      resolve();
    }
    response.once("finish", done);
    response.once("close", done);
  });
}
