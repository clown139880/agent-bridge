/**
 * Model gateway load test (docs/model-gateway-design.zh.md §10.3).
 *
 * Nothing shares the gateway's event loop: the gateway, the fake upstream and the load client
 * each run in their own Node process. The parent only starts/stops children and samples the
 * gateway's /health (RSS and a per-interval event-loop p99) concurrently with the traffic.
 * Scenarios: SSE and non-streaming, at each concurrency level (default 100 and 500). Any failed
 * request means a non-zero exit.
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
import { createInterface } from "node:readline";

const MODE = process.env.LT_MODE;
const KEY = "load-test-key-0123456";
const EVENTS = Number(process.env.EVENTS ?? 5);
const GAP_MS = Number(process.env.GAP_MS ?? 20);
const repoRoot = join(import.meta.dirname, "..", "..", "..");
const tsxArgs = ["--conditions=source", "--import", "tsx", join(repoRoot, "apps/model-gateway/scripts/load-test.ts")];

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = http.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const p = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(p));
    });
  });
}
function waitFor(stream: NodeJS.ReadableStream, pattern: string, line: (msg: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: stream });
    rl.on("line", (text) => {
      if (text.startsWith(pattern)) { const value = text.slice(pattern.length); settle(() => resolve(value)); rl.close(); }
      else line(text);
    });
    let done = false;
    const settle = (fn: () => void): void => { if (!done) { done = true; fn(); } };
    rl.on("close", () => settle(() => reject(new Error(`child closed without ${pattern}`))));
  });
}
function waitHealth(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return (async () => {
    for (;;) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error("gateway process did not become healthy");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
}

if (MODE === "upstream") {
  // Fake upstream: answers both protocols opaquely; announces its port, exits when stdin closes.
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      let stream = false;
      try { stream = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean }).stream === true; } catch { /* opaque */ }
      if (!stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: "resp_load", object: "response", status: "completed" }));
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
  server.listen(0, "127.0.0.1", () => console.log(`PORT ${String((server.address() as AddressInfo).port)}`));
  process.stdin.resume();
  process.stdin.on("end", () => { server.closeAllConnections(); process.exit(0); });
  process.exit = process.exit; // keep alive via stdin
} else if (MODE === "client") {
  // Load client: PORT, GATEWAY, SCENARIO(stream|json), CONCURRENCY env; announces RESULT then exits.
  const upstreamPort = Number(process.env.PORT);
  const gatewayPort = Number(process.env.GATEWAY);
  const stream = process.env.SCENARIO === "stream";
  const concurrency = Number(process.env.CONCURRENCY);
  interface Sample { ttfb: number; total: number; error?: string }
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency, maxFreeSockets: concurrency });
  const one = (): Promise<Sample> => {
    const start = Date.now();
    return new Promise<Sample>((resolve) => {
      const request = http.request({
        host: "127.0.0.1", port: gatewayPort, path: "/v1/responses", method: "POST", agent,
        headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
      }, (response) => {
        let ttfb = -1;
        let bytes = 0;
        response.on("data", (chunk) => { if (ttfb < 0) ttfb = Date.now() - start; bytes += chunk.length; });
        response.on("end", () => resolve({ ttfb, total: Date.now() - start, ...(bytes < 20 ? { error: `short body ${bytes}` } : {}) }));
        response.on("error", (error) => resolve({ ttfb, total: Date.now() - start, error: String(error) }));
      });
      request.on("error", (error) => resolve({ ttfb: -1, total: Date.now() - start, error: String(error) }));
      request.end(JSON.stringify({ model: "load", stream }));
    });
  };
  const began = Date.now();
  const samples = await Promise.all(Array.from({ length: concurrency }, one));
  const ok = samples.filter((sample) => !sample.error);
  const pct = (values: number[], p: number): number => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
  };
  for (const failure of samples.filter((s) => s.error).slice(0, 3)) console.error("  sample error:", failure.error);
  agent.destroy();
  console.log(`RESULT ${JSON.stringify({ ok: ok.length, total: samples.length, wall: Date.now() - began,
    ttfb_p50: pct(ok.map((s) => s.ttfb), 50), ttfb_p99: pct(ok.map((s) => s.ttfb), 99),
    total_p50: pct(ok.map((s) => s.total), 50), total_p99: pct(ok.map((s) => s.total), 99) })}`);
} else {
  // Parent: wires the three processes together and samples /health while traffic runs.
  const dir = mkdtempSync(join(tmpdir(), "model-gw-load-"));
  const keyPath = join(dir, "gateway.key");
  writeFileSync(keyPath, KEY + "\n");
  chmodSync(keyPath, 0o600);
  const upstream = spawn(process.execPath, tsxArgs, { env: { ...process.env, LT_MODE: "upstream" }, stdio: ["pipe", "pipe", "inherit"] });
  const upstreamPort = Number(await waitFor(upstream.stdout!, "PORT ", (m) => console.error(m)));
  const registryPath = join(dir, "registry.yaml");
  writeFileSync(registryPath, `
version: 1
defaults: { provider: fake }
providers:
  fake: { base_url: http://127.0.0.1:${upstreamPort}, auth: bearer, key_ref: env:FAKE_UPSTREAM_KEY }
routes:
  load: [fake/model]
`);
  const gatewayPort = await freePort();
  const gateway = spawn(process.execPath, tsxArgs.slice(0, 3).concat(join(repoRoot, "apps/model-gateway/src/index.ts")),
    { cwd: repoRoot, env: { ...process.env, MODEL_GATEWAY_HOST: "127.0.0.1", MODEL_GATEWAY_PORT: String(gatewayPort), MODEL_GATEWAY_KEY_FILE: keyPath, MODEL_REGISTRY: registryPath, FAKE_UPSTREAM_KEY: "upstream-key", MODEL_GATEWAY_VERSION: "load-test" }, stdio: ["ignore", "ignore", "inherit"] });
  let totalErrors = 0;
  try {
    await waitHealth(gatewayPort, 20_000);
    const levels = process.argv.slice(2).map(Number).filter(Number.isFinite);
    const RUNS = levels.length > 0 ? levels : [100, 500];
    for (const scenario of ["stream", "json"] as const) {
      for (const concurrency of RUNS) {
        // Sample the gateway's own view while the traffic child runs (p99 resets per read).
        const peak = { rss: 0, loop: 0 };
        let sampling = true;
        const sampler = (async () => {
          while (sampling) {
            try {
              const h = await (await fetch(`http://127.0.0.1:${gatewayPort}/health`)).json() as { rss_mb: number; event_loop_p99_ms: number };
              peak.rss = Math.max(peak.rss, h.rss_mb);
              peak.loop = Math.max(peak.loop, h.event_loop_p99_ms);
            } catch { /* sampler races the process */ }
            await new Promise((resolve) => setTimeout(resolve, 40));
          }
        })();
        const client = spawn(process.execPath, tsxArgs, {
          env: { ...process.env, LT_MODE: "client", PORT: String(upstreamPort), GATEWAY: String(gatewayPort), SCENARIO: scenario, CONCURRENCY: String(concurrency) },
          stdio: ["ignore", "pipe", "inherit"],
        });
        const out = await waitFor(client.stdout!, "RESULT ", (m) => console.error(m));
        sampling = false;
        await sampler;
        const r = JSON.parse(out) as { ok: number; total: number; wall: number; ttfb_p50: number; ttfb_p99: number; total_p50: number; total_p99: number };
        totalErrors += r.total - r.ok;
        console.log(`mode=${scenario === "stream" ? "sse" : "json"} concurrency=${concurrency} ok=${r.ok}/${r.total} errors=${r.total - r.ok}`
          + ` ttfb p50=${r.ttfb_p50}ms p99=${r.ttfb_p99}ms total p50=${r.total_p50}ms p99=${r.total_p99}ms wall=${r.wall}ms`
          + ` gateway peak rss=${peak.rss}MB loop_p99=${peak.loop}ms`);
      }
    }
  } finally {
    gateway.kill("SIGTERM");
    upstream.stdin?.end();
    await Promise.all([new Promise((resolve) => upstream.once("exit", resolve)), new Promise((resolve) => gateway.once("exit", resolve))]);
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(totalErrors === 0 ? "load test finished: no errors" : `load test finished: ${totalErrors} FAILED requests`);
  process.exit(totalErrors === 0 ? 0 : 1);
}
