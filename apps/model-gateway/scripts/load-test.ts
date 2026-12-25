/**
 * Model gateway load test (docs/model-gateway-design.zh.md §10.3): starts a fake upstream that
 * answers /v1/responses with a small SSE stream, runs the gateway in-process, then drives 100 and
 * 500 concurrent keep-alive clients. Reports TTFB / stream duration percentiles, error counts and
 * the gateway's own RSS + event-loop p99 from /health. Run: node --conditions=source --import tsx
 * apps/model-gateway/scripts/load-test.ts [concurrency,...]
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { parseRegistry } from "@agent-bridge/model-registry";
import { literalKey } from "../src/auth.js";
import { createGatewayServer } from "../src/server.js";
import { UpstreamKeys } from "../src/upstream-keys.js";

const silentLog = { info() {}, warn() {}, error() {}, child() { return this; } } as never;

const EVENTS = 5;
const GAP_MS = Number(process.env.GAP_MS ?? 20);

const upstream = http.createServer((request, response) => {
  request.on("data", () => {});
  request.on("end", () => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    let sent = 0;
    const tick = (): void => {
      if (sent >= EVENTS) { response.end("event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n"); return; }
      response.write(`event: delta\ndata: {"n":${sent}}\n\n`);
      sent += 1;
      setTimeout(tick, GAP_MS);
    };
    tick();
  });
});
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamPort = (upstream.address() as AddressInfo).port;

const gateway = createGatewayServer({
  registry: () => parseRegistry(`
version: 1
defaults: { provider: fake }
providers:
  fake: { base_url: http://127.0.0.1:${upstreamPort}, auth: bearer, key_ref: env:LOAD_KEY }
routes:
  load: [fake/model]
`).registry,
  key: literalKey("load-key"),
  keys: new UpstreamKeys(undefined, { LOAD_KEY: "upstream-key" }),
  log: silentLog,
  version: "load-test",
});
await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
const gatewayPort = (gateway.address() as AddressInfo).port;

interface Sample { ttfb: number; total: number; error?: string }

async function oneRequest(agent: http.Agent, model: string): Promise<Sample> {
  const start = Date.now();
  return await new Promise<Sample>((resolve) => {
    const request = http.request({ host: "127.0.0.1", port: gatewayPort, path: "/v1/responses", method: "POST",
      agent, headers: { "content-type": "application/json", authorization: "Bearer load-test-key" } }, (response) => {
      let ttfb = -1;
      let bytes = 0;
      response.on("data", (chunk) => { if (ttfb < 0) ttfb = Date.now() - start; bytes += chunk.length; });
      response.on("end", () => resolve({ ttfb, total: Date.now() - start, ...(bytes < 50 ? { error: `short body ${bytes}` } : {}) }));
      response.on("error", (error) => resolve({ ttfb, total: Date.now() - start, error: String(error) }));
    });
    request.on("error", (error) => resolve({ ttfb: -1, total: Date.now() - start, error: String(error) }));
    request.end(JSON.stringify({ model, stream: true }));
  });
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
}

const levels = process.argv.slice(2).map(Number).filter(Number.isFinite);
const RUNS = levels.length > 0 ? levels : [100, 500];
for (const concurrency of RUNS) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency, maxFreeSockets: concurrency });
  const began = Date.now();
  const samples = await Promise.all(Array.from({ length: concurrency }, (_, i) => oneRequest(agent, i % 5 === 0 ? "load" : "unlisted-" + i)));
  const ok = samples.filter((sample) => !sample.error);
  const health = await (await fetch(`http://127.0.0.1:${gatewayPort}/health`)).json() as { rss_mb: number; event_loop_p99_ms: number };
  console.log(`concurrency=${concurrency} ok=${ok.length}/${samples.length} errors=${samples.length - ok.length}`
    + ` ttfb p50=${percentile(ok.map((s) => s.ttfb), 50)}ms p99=${percentile(ok.map((s) => s.ttfb), 99)}ms`
    + ` total p50=${percentile(ok.map((s) => s.total), 50)}ms p99=${percentile(ok.map((s) => s.total), 99)}ms`
    + ` wall=${Date.now() - began}ms gateway rss=${health.rss_mb}MB loop_p99=${health.event_loop_p99_ms}ms`);
  for (const failure of samples.filter((s) => s.error).slice(0, 3)) console.log("  sample error:", failure.error);
  agent.destroy();
}

gateway.close();
gateway.closeAllConnections();
upstream.close();
upstream.closeAllConnections();
console.log("load test finished");
