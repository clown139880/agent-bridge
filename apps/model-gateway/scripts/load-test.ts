/**
 * Model gateway load test (docs/model-gateway-design.zh.md §10.3).
 *
 * The gateway runs as its OWN process (the real entrypoint, watcher and all) so the measured RSS
 * and event-loop lag are the gateway's, not this script's. A fake upstream that serves both SSE
 * and non-streaming JSON runs in this process. Scenarios: streaming and non-streaming, each at
 * the given concurrency levels (default 100 and 500). Any failed request means a non-zero exit.
 *
 * Run:  node --conditions=source --import tsx apps/model-gateway/scripts/load-test.ts [concurrency,...]
 * Env:  GAP_MS (SSE event gap, default 20), EVENTS (SSE events, default 5)
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EVENTS = Number(process.env.EVENTS ?? 5);
const GAP_MS = Number(process.env.GAP_MS ?? 20);
const KEY = "load-test-agent-key";

// The fake upstream answers both protocols opaquely: stream requested → tiny SSE, else one JSON.
const upstream = http.createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    let stream = false;
    try { stream = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean }).stream === true; } catch { /* opaque */ }
    if (!stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: "resp_load", object: "response", status: "completed", usage: { input_tokens: 1, output_tokens: 1 } }));
      return;
    }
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

const dir = mkdtempSync(join(tmpdir(), "model-gw-load-"));
const registryPath = join(dir, "registry.yaml");
writeFileSync(registryPath, `
version: 1
defaults: { provider: fake }
providers:
  fake: { base_url: http://127.0.0.1:${upstreamPort}, auth: bearer, key_ref: env:FAKE_UPSTREAM_KEY }
routes:
  load: [fake/model]
`);
const keyPath = join(dir, "gateway.key");
writeFileSync(keyPath, KEY + "\n");
chmodSync(keyPath, 0o600);

// A free port for the gateway child (reserve, release, reuse).
const port = await new Promise<number>((resolve) => {
  const probe = http.createServer();
  probe.listen(0, "127.0.0.1", () => {
    const p = (probe.address() as AddressInfo).port;
    probe.close(() => resolve(p));
  });
});

const repoRoot = join(import.meta.dirname, "..", "..", "..");
const gateway: ChildProcess = spawn(process.execPath,
  ["--conditions=source", "--import", "tsx", join(repoRoot, "apps/model-gateway/src/index.ts")],
  { cwd: repoRoot, env: { ...process.env, MODEL_GATEWAY_HOST: "127.0.0.1", MODEL_GATEWAY_PORT: String(port), MODEL_GATEWAY_KEY_FILE: keyPath, MODEL_REGISTRY: registryPath, FAKE_UPSTREAM_KEY: "upstream-key", MODEL_GATEWAY_VERSION: "load-test" }, stdio: ["ignore", "ignore", "inherit"] });

async function waitForHealth(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error("gateway process did not become healthy");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
await waitForHealth(15_000);

interface Sample { ttfb: number; total: number; error?: string }

async function oneRequest(agent: http.Agent, model: string, stream: boolean): Promise<Sample> {
  const start = Date.now();
  return await new Promise<Sample>((resolve) => {
    const request = http.request({
      host: "127.0.0.1", port, path: "/v1/responses", method: "POST", agent,
      headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
    }, (response) => {
      let ttfb = -1;
      let bytes = 0;
      response.on("data", (chunk) => { if (ttfb < 0) ttfb = Date.now() - start; bytes += chunk.length; });
      response.on("end", () => resolve({ ttfb, total: Date.now() - start, ...(bytes < 20 ? { error: `short body ${bytes}` } : {}) }));
      response.on("error", (error) => resolve({ ttfb, total: Date.now() - start, error: String(error) }));
    });
    request.on("error", (error) => resolve({ ttfb: -1, total: Date.now() - start, error: String(error) }));
    request.end(JSON.stringify({ model, stream }));
  });
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
}

const levels = process.argv.slice(2).map(Number).filter(Number.isFinite);
const RUNS = levels.length > 0 ? levels : [100, 500];
let totalErrors = 0;
for (const stream of [true, false]) {
  for (const concurrency of RUNS) {
    const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency, maxFreeSockets: concurrency });
    const began = Date.now();
    const samples = await Promise.all(Array.from({ length: concurrency }, (_, i) => oneRequest(agent, i % 5 === 0 ? "load" : "unlisted-" + i, stream)));
    const ok = samples.filter((sample) => !sample.error);
    totalErrors += samples.length - ok.length;
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json() as { rss_mb: number; event_loop_p99_ms: number };
    console.log(`mode=${stream ? "sse" : "json"} concurrency=${concurrency} ok=${ok.length}/${samples.length} errors=${samples.length - ok.length}`
      + ` ttfb p50=${percentile(ok.map((s) => s.ttfb), 50)}ms p99=${percentile(ok.map((s) => s.ttfb), 99)}ms`
      + ` total p50=${percentile(ok.map((s) => s.total), 50)}ms p99=${percentile(ok.map((s) => s.total), 99)}ms`
      + ` wall=${Date.now() - began}ms gateway rss=${health.rss_mb}MB loop_p99=${health.event_loop_p99_ms}ms`);
    for (const failure of samples.filter((s) => s.error).slice(0, 3)) console.log("  sample error:", failure.error);
    agent.destroy();
  }
}

gateway.kill("SIGTERM");
await new Promise((resolve) => gateway.once("exit", resolve));
upstream.close();
upstream.closeAllConnections();
rmSync(dir, { recursive: true, force: true });
console.log(totalErrors === 0 ? "load test finished: no errors" : `load test finished: ${totalErrors} FAILED requests`);
process.exit(totalErrors === 0 ? 0 : 1);
