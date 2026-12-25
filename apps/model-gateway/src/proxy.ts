/**
 * Upstream forwarding with the fallback ladder (docs/model-gateway-design.zh.md §5.3/§5.4).
 * The gateway never buffers or rewrites responses: once an upstream answers 2xx its status,
 * end-to-end headers and raw bytes go straight to the client (pipe with backpressure).
 *
 * Fallback and cooldown happen only for retryable HTTP error responses from the upstream
 * (received before anything was written to the client). Transport failures, DNS errors and
 * timeouts answer a synthesized 502/504 and never try another model or cool one down.
 */
import http from "node:http";
import https from "node:https";
import { resolveCandidates, type ModelRegistry, type RegistryCandidate, type RegistryProtocol } from "@agent-bridge/model-registry";
import type { Cooldowns } from "./cooldown.js";
import { isRetryableStatus, retryAfterMs } from "./retry.js";
import { upstreamUnavailable, type GatewayError } from "./errors.js";
import type { UpstreamKeys } from "./upstream-keys.js";
import type { ModelAttemptRecord } from "./request-log.js";

/** Never forwarded from the client: hop-by-hop, credentials, framing, and internal attribution headers. */
const CLIENT_HEADER_DENY = new Set([
  "authorization", "proxy-authorization", "x-api-key", "host", "content-length",
  "connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer",
  "accept-encoding",
]);

/** Response headers that must not be replayed; content-length is kept only on 2xx passthrough. */
const HOP_BY_HOP_RESPONSE = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
  "transfer-encoding", "upgrade",
]);

const MAX_ERROR_BODY = 1_048_576; // 1 MiB
/** A client that closes right after reading the terminal SSE event is not an aborted request. */
const CLIENT_CLOSE_GRACE_MS = 150;

export const PROTOCOL_PATHS: Record<RegistryProtocol, string> = {
  responses: "/v1/responses",
  anthropic: "/v1/messages",
  chat: "/v1/chat/completions",
};

export type AttemptLog = ModelAttemptRecord;

/** How the response actually ended after a 2xx stream was handed to the client. */
export interface StreamSettlement {
  clientAborted: boolean;
  error?: string;
}

export interface ForwardOutcome {
  served: boolean;
  servedProvider?: string;
  servedModel?: string;
  finalStatus?: number;
  clientAborted?: boolean;
  tries: AttemptLog[];
  /** Present when a 2xx response is piping to the client; resolves once the client response settled. */
  settlement?: Promise<StreamSettlement>;
}

export interface ForwardDeps {
  registry: ModelRegistry;
  protocol: RegistryProtocol;
  /** Extra path for anthropic count_tokens ("/count_tokens"), appended to the protocol path. */
  pathSuffix?: string;
  /** Parsed request object; the top-level `model` is swapped per candidate before serializing. */
  body: Record<string, unknown>;
  keys: UpstreamKeys;
  cooldowns: Cooldowns;
  httpAgent: http.Agent;
  httpsAgent: https.Agent;
  log: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void; error(obj: object, msg?: string): void };
}

interface UpstreamFailure {
  /** Discriminant helper: a failure is by definition not served. */
  served?: never;
  /** The client went away while we waited on this upstream; never counts against it. */
  clientCancelled?: boolean;
  retryable: boolean;
  status?: number;
  statusText?: string;
  headers?: http.IncomingHttpHeaders;
  body?: Buffer;
  bodyTruncated?: boolean;
  transportError?: string;
  timedOut?: boolean;
  retryAfterMs?: number;
}

function upstreamPath(baseUrl: string, protocol: RegistryProtocol, pathSuffix: string | undefined): string {
  const url = new URL(baseUrl);
  return `${url.pathname.replace(/\/+$/, "")}${PROTOCOL_PATHS[protocol]}${pathSuffix ?? ""}`;
}

function forwardedRequestHeaders(clientHeaders: http.IncomingHttpHeaders, bodyLength: number): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(clientHeaders)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (CLIENT_HEADER_DENY.has(lower) || lower.startsWith("proxy-") || lower.startsWith("x-agent-bridge-")) continue;
    headers[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  headers["content-length"] = String(bodyLength);
  return headers;
}

function endToEndResponseHeaders(headers: http.IncomingHttpHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP_RESPONSE.has(name)) continue;
    out[name] = value as string | string[];
  }
  return out;
}

/** The TokensAPI request id header (case-insensitive in Node), if the upstream sent one. */
function tokensApiRequestId(headers: http.IncomingHttpHeaders): string | undefined {
  const value = headers["x-oneapi-request-id"];
  if (Array.isArray(value)) {
    for (const item of value) { const trimmed = item.trim(); if (trimmed) return trimmed; }
    return undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/**
 * One upstream attempt. Resolves `{ served: true }` once 2xx response headers were written to the client
 * (the stream then runs on its own), or a failure record for a non-2xx / transport error.
 */
function attemptUpstream(
  deps: ForwardDeps,
  candidate: RegistryCandidate,
  key: string | undefined,
  clientRequest: http.IncomingMessage,
  clientResponse: http.ServerResponse,
  aborted: { value: boolean },
  client: { gone: { value: boolean }; request?: http.ClientRequest },
  attempt: AttemptLog,
): Promise<{ served: true; settlement: Promise<StreamSettlement> } | UpstreamFailure> {
  const { registry, protocol } = deps;
  const provider = registry.providers[candidate.provider];
  const body = Buffer.from(JSON.stringify({ ...deps.body, model: candidate.model }), "utf8");
  const url = new URL(provider.base_url);
  const transport = url.protocol === "https:" ? https : http;
  const firstByteMs = registry.defaults.first_byte_timeout_ms;
  const idleMs = registry.defaults.idle_timeout_ms;
  return new Promise<{ served: true; settlement: Promise<StreamSettlement> } | UpstreamFailure>((resolve) => {
    let settled = false;
    const finish = (value: { served: true; settlement: Promise<StreamSettlement> } | UpstreamFailure): void => {
      if (settled) return;
      settled = true;
      if (client.request === request) client.request = undefined;
      attempt.ms = Date.now() - started;
      resolve(value);
    };
    const started = Date.now();
    const request = transport.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port ? Number(url.port) : undefined,
      path: upstreamPath(provider.base_url, protocol, deps.pathSuffix),
      method: "POST",
      agent: url.protocol === "https:" ? deps.httpsAgent : deps.httpAgent,
    }, (response) => {
      request.setTimeout(0); // the first-byte timer is done; stream idleness is tracked separately
      const oneapiId = tokensApiRequestId(response.headers);
      if (oneapiId) attempt.tokensApiRequestId = oneapiId;
      if (client.gone.value) {
        // The client vanished before we wrote the headers; nobody is waiting on this stream.
        response.destroy();
        return finish({ retryable: false, clientCancelled: true });
      }
      const status = response.statusCode ?? 0;
      attempt.status = status;
      if (status >= 200 && status < 300) {
        clientResponse.writeHead(status, endToEndResponseHeaders(response.headers));
        let idleTimer: NodeJS.Timeout | undefined;
        let closeGraceTimer: NodeJS.Timeout | undefined;
        let streamSettled = false;
        let resolveSettlement!: (value: StreamSettlement) => void;
        const settlement = new Promise<StreamSettlement>((resolveDone) => { resolveSettlement = resolveDone; });
        const settleStream = (value: StreamSettlement): void => {
          if (streamSettled) return;
          streamSettled = true;
          clearTimeout(idleTimer);
          clearTimeout(closeGraceTimer);
          resolveSettlement(value);
        };
        const armIdle = (): void => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            attempt.error = "stream_idle_timeout";
            deps.log.warn({ attempt, served: true }, "model gateway stream idle timeout");
            // Settle before destroying: the close listener below must not label this a client abort.
            settleStream({ clientAborted: false, error: "stream_idle_timeout" });
            response.destroy();
            clientResponse.destroy();
          }, idleMs);
          idleTimer.unref();
        };
        armIdle();
        response.on("data", armIdle);
        response.on("end", () => {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        });
        response.on("error", (error) => {
          clearTimeout(idleTimer);
          attempt.error = `stream_error: ${error.message}`;
          settleStream({ clientAborted: false, error: attempt.error });
          clientResponse.destroy();
        });
        clientResponse.once("finish", () => settleStream({ clientAborted: false }));
        const onClientClose = (): void => {
          clearTimeout(idleTimer);
          idleTimer = undefined;
          if (clientResponse.writableEnded) { settleStream({ clientAborted: false }); return; }
          // pi and other SSE clients stop reading at the terminal event and close before the
          // upstream sends FIN. Stop writing to the dead response and give the upstream a short
          // grace to finish; if it ends, the answer was complete and this is not a client abort.
          response.unpipe(clientResponse);
          if (response.readableEnded || response.complete) { settleStream({ clientAborted: false }); return; }
          const abortNow = (): void => {
            aborted.value = true;
            response.destroy();
            settleStream({ clientAborted: true, ...(attempt.error ? { error: attempt.error } : {}) });
          };
          if (response.destroyed) { abortNow(); return; }
          response.resume();
          response.once("end", () => settleStream({ clientAborted: false }));
          closeGraceTimer = setTimeout(abortNow, CLIENT_CLOSE_GRACE_MS);
          closeGraceTimer.unref();
        };
        clientResponse.once("close", onClientClose);
        response.pipe(clientResponse);
        if (client.request === request) client.request = undefined; // the serve path owns cancellation now
        finish({ served: true, settlement }); // served; the stream settles on its own
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      let truncated = false;
      const collect = (): void => {
        const errorBody = Buffer.concat(chunks);
        finish({
          // Retryable by HTTP status alone; the response body is never inspected for keywords.
          retryable: isRetryableStatus(status),
          status,
          statusText: response.statusMessage ?? "",
          headers: response.headers,
          body: errorBody,
          bodyTruncated: truncated,
          retryAfterMs: retryAfterMs(response.headers["retry-after"] as string | undefined, Date.now(), registry.defaults.max_cooldown_ms),
        });
      };
      response.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_ERROR_BODY) {
          truncated = true;
          // destroy() emits neither "end" nor (without an error) "error"; settle before closing.
          collect();
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", collect);
      response.on("close", () => { if (!response.complete) collect(); });
      response.on("error", () => finish({ retryable: isRetryableStatus(status), status, transportError: "upstream error body unreadable" }));
    });
    request.setTimeout(firstByteMs, () => {
      request.destroy(new Error(`first byte timeout after ${firstByteMs}ms`));
    });
    request.on("error", (error) => {
      // A client abort is not the upstream's fault and must not cool it down or write a response.
      if (client.gone.value) return finish({ retryable: false, clientCancelled: true });
      const timedOut = /timeout/i.test(error.message);
      // No upstream response headers arrived: a transport failure, never a model fallback.
      if (!attempt.status) attempt.error = timedOut ? "timeout" : error.message;
      finish({ retryable: false, transportError: error.message, timedOut });
    });
    for (const [name, value] of Object.entries(forwardedRequestHeaders(clientRequest.headers, body.length))) request.setHeader(name, value);
    switch (provider.auth) {
      case "bearer": if (key) request.setHeader("authorization", `Bearer ${key}`); break;
      case "x-api-key": if (key) request.setHeader("x-api-key", key); break;
      case "none": break;
    }
    client.request = request;
    if (client.gone.value) request.destroy(new Error("client closed")); // vanished while we set up
    request.end(body);
  });
}

/** Replay a bounded upstream error body to the client, with protocol-consistent headers. */
function replayUpstreamError(clientResponse: http.ServerResponse, failure: UpstreamFailure, fallbackProtocolBody: unknown): void {
  const headers: Record<string, string> = {};
  const contentType = failure.headers?.["content-type"];
  if (typeof contentType === "string") headers["content-type"] = contentType;
  const requestId = failure.headers?.["x-request-id"] ?? failure.headers?.["request-id"];
  if (typeof requestId === "string") headers["x-request-id"] = requestId;
  if (typeof failure.headers?.["retry-after"] === "string") headers["retry-after"] = failure.headers["retry-after"];
  if (failure.bodyTruncated || !failure.body) {
    clientResponse.writeHead(failure.status && failure.status >= 400 ? failure.status : 502, { "content-type": "application/json" });
    clientResponse.end(JSON.stringify(fallbackProtocolBody));
    return;
  }
  clientResponse.writeHead(failure.status ?? 502, failure.statusText, headers);
  clientResponse.end(failure.body);
}

/**
 * Serve one model request: resolve the ladder, skip cooled-down candidates (fail-open when all
 * are cooling), try each in order, and write exactly one response. Returns metadata for logging.
 */
export async function serveModelRequest(
  deps: ForwardDeps,
  clientRequest: http.IncomingMessage,
  clientResponse: http.ServerResponse,
): Promise<ForwardOutcome> {
  const { registry, protocol } = deps;
  const requestedModel = String(deps.body.model);
  const tries: AttemptLog[] = [];
  const chain = resolveCandidates(registry, requestedModel).candidates;
  const usable: RegistryCandidate[] = [];
  for (const candidate of chain) {
    if (!registry.providers[candidate.provider]) { tries.push({ provider: candidate.provider, model: candidate.model, skipped: "protocol" }); continue; }
    if (!registry.providers[candidate.provider].protocols.includes(protocol)) {
      tries.push({ provider: candidate.provider, model: candidate.model, skipped: "protocol" });
      continue;
    }
    usable.push(candidate);
  }
  if (!usable.length) {
    return { served: false, finalStatus: 404, clientAborted: false, tries };
  }
  const now = Date.now();
  const cooling = new Map<RegistryCandidate, { remainingMs: number; triggerRequestId?: string }>();
  for (const candidate of usable) {
    const info = deps.cooldowns.info(candidate.key, now);
    if (info) cooling.set(candidate, info);
  }
  // All cooling: fail open and walk the full chain, so a total outage still tries the real upstreams.
  const allCooling = cooling.size === usable.length;
  const attempts = allCooling ? usable : usable.filter((candidate) => !cooling.has(candidate));
  for (const candidate of usable) {
    if (attempts.includes(candidate)) continue;
    const info = cooling.get(candidate);
    tries.push({
      provider: candidate.provider,
      model: candidate.model,
      skipped: "cooldown",
      ...(info?.triggerRequestId ? { cooldownTriggerRequestId: info.triggerRequestId } : {}),
    });
  }

  const aborted = { value: false };
  let servedFlag = false;
  const client: { gone: { value: boolean }; request?: http.ClientRequest } = { gone: aborted, request: undefined };
  // The client can vanish while we wait for upstream response headers (before the 2xx serve path
  // installs its own close handler): destroy the in-flight upstream request and stop writing.
  const onClientGone = (): void => {
    // A fast small response can finish and close before the await chain records servedFlag:
    // a response whose writes all completed is a normal end, not a cancellation.
    if (servedFlag || clientResponse.writableEnded || clientResponse.writableFinished) return;
    aborted.value = true;
    client.request?.destroy(new Error("client closed"));
  };
  clientResponse.once("close", onClientGone);
  clientRequest.once("aborted", onClientGone);
  let lastFailure: UpstreamFailure | undefined;
  for (const candidate of attempts) {
    if (aborted.value) break;
    const attempt: AttemptLog = { provider: candidate.provider, model: candidate.model };
    tries.push(attempt);
    const provider = registry.providers[candidate.provider];
    let key: string | undefined;
    if (provider.auth !== "none" && provider.key_ref) {
      try {
        key = await deps.keys.resolve(provider.key_ref);
      } catch {
        // Local key-resolution trouble: fail this candidate without poisoning its cooldown.
        attempt.error = "key_unavailable";
        continue;
      }
    }
    const result = await attemptUpstream(deps, candidate, key, clientRequest, clientResponse, aborted, client, attempt);
    if (result.served) {
      servedFlag = true;
      deps.cooldowns.recordSuccess(candidate.key);
      return { served: true, servedProvider: candidate.provider, servedModel: candidate.model,
        finalStatus: attempt.status, clientAborted: aborted.value, tries, settlement: result.settlement };
    }
    if (result.clientCancelled) return { served: false, clientAborted: true, tries };
    lastFailure = result;
    if (result.status === undefined && result.transportError !== undefined) {
      // Transport failure (network, DNS, TLS, timeout): no fallback and no cooldown, synthesized 502/504.
      if (aborted.value) return { served: false, clientAborted: true, tries };
      const synthesized = upstreamUnavailable("upstream unreachable", result.timedOut === true);
      if (!clientResponse.headersSent && !aborted.value) {
        clientResponse.writeHead(synthesized.status, { "content-type": "application/json" });
        clientResponse.end(JSON.stringify(protocolErrorBody(deps.protocol, synthesized)));
      }
      return { served: false, finalStatus: synthesized.status, clientAborted: aborted.value, tries };
    }
    if (result.retryable) {
      // The client can vanish while we collect the error body; that is not the upstream's failure.
      if (aborted.value) return { served: false, clientAborted: true, tries };
      attempt.cooldownMs = deps.cooldowns.recordFailure(candidate.key, Date.now(),
        { cooldownMs: registry.defaults.cooldown_ms, maxCooldownMs: registry.defaults.max_cooldown_ms },
        result.retryAfterMs, attempt.tokensApiRequestId);
      continue;
    }
    // Non-retryable upstream answer: the client error is the answer, fallback would only hide it.
    attempt.error = "non_retryable";
    if (!clientResponse.headersSent && !aborted.value) replayUpstreamError(clientResponse, result, errorFallbackBody(deps));
    return { served: false, finalStatus: result.status, clientAborted: aborted.value, tries };
  }

  if (aborted.value) return { served: false, clientAborted: true, tries };
  if (lastFailure && !lastFailure.transportError && !lastFailure.bodyTruncated && lastFailure.body) {
    // The last candidate's real error is the most useful answer; replay it verbatim.
    if (!clientResponse.headersSent) replayUpstreamError(clientResponse, lastFailure, errorFallbackBody(deps));
    return { served: false, finalStatus: lastFailure.status, clientAborted: false, tries };
  }
  const synthesized = upstreamUnavailable(
    lastFailure?.transportError ? "upstream unreachable" : "no upstream served this model",
    false,
  );
  if (!clientResponse.headersSent && !aborted.value) {
    clientResponse.writeHead(synthesized.status, { "content-type": "application/json" });
    clientResponse.end(JSON.stringify(protocolErrorBody(deps.protocol, synthesized)));
  }
  return { served: false, finalStatus: synthesized.status, clientAborted: aborted.value, tries };
}

function protocolErrorBody(protocol: RegistryProtocol, error: GatewayError): unknown {
  if (protocol === "anthropic") return { type: "error", error: { type: error.type, message: error.message } };
  return { error: { message: error.message, type: error.type, code: error.code ?? null } };
}
function errorFallbackBody(deps: ForwardDeps): unknown {
  return protocolErrorBody(deps.protocol, upstreamUnavailable("upstream error", false));
}
