/** Pi models.json management (docs/model-gateway-design.zh.md §7.4).
 *  Maintains providers.agent-bridge only; other providers keep their content and order. */
import type { ModelConfigAgentResult } from "@agent-bridge/protocol";
import { atomicWrite, ensureBackup, parseJson, readFileOrNull, readBackup, serializeJson } from "./fsx.js";
import { piModelsPath } from "./paths.js";
import fsp from "node:fs/promises";
const fsp_rm = (f: string) => fsp.rm(f, { force: true });

export const PI_PROVIDER = "agent-bridge";

export interface PiDesired {
  model: string;
  gatewayUrl: string;
  gatewayKey: string;
  /** ids to advertise: all registry routes plus the Pi default model */
  modelIds: string[];
  catalog?: Record<string, { reasoning?: boolean; input?: string[]; contextWindow?: number; maxTokens?: number }>;
}

interface PiModelEntry {
  id: string;
  name: string;
  reasoning?: boolean;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  [key: string]: unknown;
}

const FALLBACK_META = { reasoning: true, input: ["text"], contextWindow: 262144, maxTokens: 32768 };

function entryMeta(id: string, desired: PiDesired, existing: Record<string, unknown>): PiModelEntry {
  let meta: Record<string, unknown> = {};
  // reuse metadata of an entry with the same id under another provider in the current file
  for (const [, provider] of Object.entries(existing)) {
    if (!provider || typeof provider !== "object") continue;
    const models = (provider as { models?: unknown }).models;
    if (!Array.isArray(models)) continue;
    const match = models.find((m) => m && typeof m === "object" && (m as { id?: unknown }).id === id) as PiModelEntry | undefined;
    if (match) {
      const { id: _drop, name: _name, ...rest } = match;
      void _drop; void _name;
      meta = rest;
      break;
    }
  }
  const fromCatalog = desired.catalog?.[id];
  if (fromCatalog && Object.keys(fromCatalog).length > 0) meta = { ...meta, ...fromCatalog };
  if (!("contextWindow" in meta)) meta = { ...FALLBACK_META, ...meta };
  return { id, name: id, ...meta };
}

function failed(error: string): ModelConfigAgentResult {
  return { agent: "pi", status: "failed", error };
}

function readModelsFile(text: string): { json: Record<string, unknown>; providers: Record<string, unknown> } | string {
  const parsed = parseJson(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "models.json is not a JSON object";
  const json = parsed as Record<string, unknown>;
  if (json.providers !== undefined && (typeof json.providers !== "object" || json.providers === null || Array.isArray(json.providers))) {
    return "models.json has a `providers` that is not an object";
  }
  return { json, providers: (json.providers ?? {}) as Record<string, unknown> };
}

export async function applyPi(desired: PiDesired): Promise<ModelConfigAgentResult> {
  const file = piModelsPath();
  const current = (await readFileOrNull(file))?.toString("utf8") ?? null;
  const read = readModelsFile(current ?? '{"providers":{}}');
  if (typeof read === "string") return failed(read);

  const ids = [...new Set([...desired.modelIds, desired.model])];
  const previousProvider = read.providers[PI_PROVIDER];
  const models = ids.map((id) => entryMeta(id, desired, read.providers));
  const provider: Record<string, unknown> = {
    baseUrl: `${desired.gatewayUrl.replace(/\/+$/, "")}/v1`,
    api: "openai-completions",
    apiKey: desired.gatewayKey,
    models,
  };
  // keep unknown fields the operator added to our provider block, refresh the managed ones
  const next = serializeJson({
    ...read.json,
    providers: { ...read.providers, [PI_PROVIDER]: { ...(typeof previousProvider === "object" && previousProvider !== null ? previousProvider as Record<string, unknown> : {}), ...provider } },
  });
  if (current !== null && next === current) return { agent: "pi", status: "unchanged", changed: false, files: [file] };
  const backup = await ensureBackup(file);
  await atomicWrite(file, Buffer.from(next, "utf8"), { mode: 0o600 });
  if ((await readFileOrNull(file))?.toString("utf8") !== next) {
    if (current !== null) await atomicWrite(file, Buffer.from(current, "utf8"), { mode: 0o600 });
    return failed("read-back verification failed; previous content restored");
  }
  return { agent: "pi", status: "applied", changed: true, files: backup ? [file, backup] : [file] };
}

/** Restore providers.agent-bridge from the baseline (delete it when the baseline had none). */
export async function revertPi(options: { baselineEmpty?: boolean } = {}): Promise<ModelConfigAgentResult> {
  const file = piModelsPath();
  const current = (await readFileOrNull(file))?.toString("utf8") ?? null;
  if (current === null) return { agent: "pi", status: "unchanged", changed: false };
  let baselineProvider: unknown;
  let baselineHasProvider = false;
  if (!options.baselineEmpty) {
    const backup = await readBackup(file);
    if (backup === null) return failed("no baseline backup found; refusing to guess the original models.json");
    const originalRead = readModelsFile(backup.toString("utf8"));
    if (typeof originalRead === "string") return failed(`baseline backup is unusable: ${originalRead}`);
    baselineHasProvider = Object.prototype.hasOwnProperty.call(originalRead.providers, PI_PROVIDER);
    baselineProvider = originalRead.providers[PI_PROVIDER];
  }
  const currentRead = readModelsFile(current);
  if (typeof currentRead === "string") return failed(currentRead);

  // Restore the provider exactly as the baseline had it (or drop ours); providers the user
  // added since stay untouched.
  const providers = { ...currentRead.providers };
  if (baselineHasProvider) providers[PI_PROVIDER] = baselineProvider;
  else delete providers[PI_PROVIDER];
  const json = { ...currentRead.json };
  if (Object.keys(providers).length === 0) delete json.providers;
  else json.providers = providers;
  if (Object.keys(json).length === 0) {
    await fsp_rm(file);
    return { agent: "pi", status: "reverted", changed: true, files: [file] };
  }
  const next = serializeJson(json);
  if (next === current) return { agent: "pi", status: "unchanged", changed: false, files: [file] };
  await atomicWrite(file, Buffer.from(next, "utf8"), { mode: 0o600 });
  if ((await readFileOrNull(file))?.toString("utf8") !== next) {
    await atomicWrite(file, Buffer.from(current, "utf8"), { mode: 0o600 });
    return failed("read-back verification failed; previous content restored");
  }
  return { agent: "pi", status: "reverted", changed: true, files: [file] };
}
