/**
 * agent-model-gateway entrypoint (docs/model-gateway-design.zh.md): a standalone process on HAL
 * that fronts upstream relays for Codex/Claude/Pi with same-protocol passthrough and fallback.
 */
import pino from "pino";
import { gatewayConfig } from "./config.js";
import { createGatewayServer } from "./server.js";
import { RequestLog } from "./request-log.js";
import { UpstreamKeys } from "./upstream-keys.js";
import { watchRegistryFile } from "@agent-bridge/model-registry";

const log = pino({ name: "model-gateway" });

const config = gatewayConfig();
const watcher = watchRegistryFile(config.registryPath, {
  onChange: (registry, revision) => log.info({ revision, providers: Object.keys(registry.providers).length, routes: Object.keys(registry.routes).length }, "model registry loaded"),
  onError: (error) => log.error({ error: String(error) }, "model registry invalid; keeping the previous one"),
});
// A missing/invalid registry at boot is fatal: systemd restarts us once the file is fixed (§4.2).
if (!watcher.current()) {
  watcher.close();
  log.error({ path: config.registryPath }, "MODEL_REGISTRY is missing or invalid; refusing to start");
  process.exit(1);
}

const requestLog = new RequestLog(config.requestLogPath, log);
const server = createGatewayServer({
  registry: () => watcher.current()?.registry,
  key: config.key,
  keys: new UpstreamKeys(config.openbao),
  log,
  version: config.version,
  requestLog,
});

server.listen(config.port, config.host, () => {
  log.info({ host: config.host, port: config.port, version: config.version, anonymous: !config.key,
    requestLog: config.requestLogPath ?? null }, "model gateway listening");
});

let stopping = false;
const stop = (signal: string): void => {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, "model gateway shutting down");
  watcher.close();
  server.close();
  server.closeIdleConnections();
  // Give active streams a short grace inside systemd's TimeoutStopSec, then hard-close.
  const exit = (): void => { void requestLog.close().finally(() => process.exit(0)); };
  const timer = setTimeout(() => {
    server.closeAllConnections();
    exit();
  }, 10_000);
  timer.unref();
  server.on("close", exit);
};
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
