/**
 * Gateway environment configuration (docs/model-gateway-design.zh.md §5.1). Values only —
 * the key itself never appears here beyond the literal from the environment/file.
 */
import { readFileSync } from "node:fs";
import { fileKey, literalKey, type ClientKeySource } from "./auth.js";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export interface GatewayConfig {
  host: string;
  port: number;
  registryPath: string;
  key: ClientKeySource | undefined;
  openbao?: { address: string; tokenFile: string; mount?: string };
  /** Optional JSONL request metadata log (MODEL_GATEWAY_REQUEST_LOG); undefined = no file. */
  requestLogPath?: string;
  version: string;
}

function packageVersion(): string {
  for (const path of ["../package.json", "../../../apps/model-gateway/package.json"]) {
    try {
      return String(JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")).version ?? "unknown");
    } catch { /* next */ }
  }
  return "unknown";
}

/** Throws with a fatal reason when the environment is not deployable. */
export function gatewayConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const host = env.MODEL_GATEWAY_HOST ?? "0.0.0.0";
  const port = Number(env.MODEL_GATEWAY_PORT ?? "8788");
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error("MODEL_GATEWAY_PORT must be a valid port");
  const registryPath = env.MODEL_REGISTRY;
  if (!registryPath) throw new Error("MODEL_REGISTRY is required");
  let key: ClientKeySource | undefined;
  if (env.MODEL_GATEWAY_KEY_FILE) key = fileKey(env.MODEL_GATEWAY_KEY_FILE);
  else if (env.MODEL_GATEWAY_KEY) key = literalKey(env.MODEL_GATEWAY_KEY);
  if (!key) {
    if (env.MODEL_GATEWAY_ALLOW_ANON !== "true") throw new Error("MODEL_GATEWAY_KEY or MODEL_GATEWAY_KEY_FILE is required (set MODEL_GATEWAY_ALLOW_ANON=true for loopback tests only)");
    if (!LOOPBACK.has(host)) throw new Error("MODEL_GATEWAY_ALLOW_ANON only permits binding to loopback");
  }
  const openbao = env.OPENBAO_ADDR && env.OPENBAO_TOKEN_FILE
    ? { address: env.OPENBAO_ADDR, tokenFile: env.OPENBAO_TOKEN_FILE, mount: env.OPENBAO_KV_MOUNT }
    : undefined;
  return {
    host,
    port,
    registryPath,
    key,
    openbao,
    requestLogPath: env.MODEL_GATEWAY_REQUEST_LOG?.trim() || undefined,
    version: env.MODEL_GATEWAY_VERSION || packageVersion(),
  };
}
