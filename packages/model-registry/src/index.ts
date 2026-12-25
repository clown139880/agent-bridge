/**
 * Central model routing table (docs/model-gateway-design.zh.md §4): YAML parsing, validation,
 * a stable `revision` (SHA-256 of the canonical form), candidate resolution, and a shared
 * file watcher used by both the model gateway and the Control Plane.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";

export const REGISTRY_PROTOCOLS = ["responses", "anthropic", "chat"] as const;
export type RegistryProtocol = (typeof REGISTRY_PROTOCOLS)[number];
export type RegistryAuth = "bearer" | "x-api-key" | "none";
export type RegistryAgent = "codex-cli" | "claude-code" | "pi";
export const REGISTRY_AGENTS: RegistryAgent[] = ["codex-cli", "claude-code", "pi"];

export interface RegistryProvider {
  base_url: string;
  protocols: RegistryProtocol[];
  auth: RegistryAuth;
  key_ref?: string;
}

export interface RegistryDefaults {
  provider?: string;
  fallback: string[];
  cooldown_ms: number;
  max_cooldown_ms: number;
  first_byte_timeout_ms: number;
  idle_timeout_ms: number;
  max_body_bytes: number;
}

export interface RegistryCatalogEntry {
  reasoning?: boolean;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
}

export interface ModelRegistry {
  version: 1;
  defaults: RegistryDefaults;
  providers: Record<string, RegistryProvider>;
  routes: Record<string, string[]>;
  catalog: Record<string, RegistryCatalogEntry>;
  agents: Partial<Record<RegistryAgent, { model: string }>>;
}

/** One routing target: forward `model` to `provider`. `key` is `provider/model`, shared with cooldown state. */
export interface RegistryCandidate {
  provider: string;
  model: string;
  key: string;
}

export class RegistryError extends Error {
  constructor(readonly issues: string[]) {
    super(`model registry invalid: ${issues.join("; ")}`);
    this.name = "RegistryError";
  }
}

const DEFAULTS: Omit<RegistryDefaults, "provider"> = {
  fallback: [],
  cooldown_ms: 60_000,
  max_cooldown_ms: 300_000,
  first_byte_timeout_ms: 300_000,
  idle_timeout_ms: 300_000,
  max_body_bytes: 67_108_864,
};

/** Split a `provider/model` candidate at the first slash (the model may contain slashes). */
export function parseCandidate(text: string): { provider: string; model: string } | undefined {
  if (typeof text !== "string") return undefined;
  const at = text.indexOf("/");
  if (at <= 0 || at === text.length - 1) return undefined;
  return { provider: text.slice(0, at), model: text.slice(at + 1) };
}

function candidateKey(provider: string, model: string): RegistryCandidate {
  return { provider, model, key: `${provider}/${model}` };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInt(issues: string[], where: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    issues.push(`${where} must be a positive integer`);
    return fallback;
  }
  return value;
}

function checkBaseUrl(issues: string[], where: string, value: unknown): string {
  if (typeof value !== "string" || !value) {
    issues.push(`${where}.base_url must be a non-empty string`);
    return "";
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    issues.push(`${where}.base_url must be an absolute URL`);
    return value;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") issues.push(`${where}.base_url must be http(s)`);
  if (url.search || url.hash) issues.push(`${where}.base_url must not carry a query or fragment`);
  if (url.username || url.password) issues.push(`${where}.base_url must not embed credentials`);
  return value;
}

const KEY_REF = /^(?:env:[A-Za-z_][A-Za-z0-9_]*|openbao:[^#\s]+#[^#\s]+)$/;

function checkKeyRef(issues: string[], where: string, auth: RegistryAuth, value: unknown): void {
  if (auth === "none") return;
  if (typeof value !== "string" || !KEY_REF.test(value)) {
    issues.push(`${where}.key_ref must be env:NAME or openbao:<path>#<FIELD> when auth is not none`);
  }
}

/** Parse and validate registry YAML. Throws RegistryError listing every issue found. */
export function parseRegistry(text: string): { registry: ModelRegistry; revision: string } {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    throw new RegistryError([`YAML: ${error instanceof Error ? error.message : String(error)}`]);
  }
  const issues: string[] = [];
  if (!isRecord(raw)) throw new RegistryError(["top level must be a mapping"]);
  // An empty YAML section (`defaults:` with nothing under it) reads back as null; treat it as absent.
  for (const key of ["defaults", "providers", "routes", "catalog", "agents"] as const) if (raw[key] === null) delete raw[key];
  if (raw.version !== 1) issues.push("version must be 1");

  const providers: Record<string, RegistryProvider> = {};
  if (raw.providers !== undefined && !isRecord(raw.providers)) issues.push("providers must be a mapping");
  else if (raw.providers) {
    for (const [id, value] of Object.entries(raw.providers)) {
      const where = `providers.${id}`;
      if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) issues.push(`${where}: provider id must be lowercase letters, digits and dashes`);
      if (!isRecord(value)) { issues.push(`${where} must be a mapping`); continue; }
      checkBaseUrl(issues, where, value.base_url);
      const protocols: RegistryProtocol[] = [];
      if (value.protocols !== undefined) {
        if (!Array.isArray(value.protocols) || !value.protocols.length) issues.push(`${where}.protocols must be a non-empty list`);
        else for (const p of value.protocols) {
          if ((REGISTRY_PROTOCOLS as readonly string[]).includes(String(p))) protocols.push(p as RegistryProtocol);
          else issues.push(`${where}.protocols: unknown protocol ${String(p)}`);
        }
      } else protocols.push(...REGISTRY_PROTOCOLS);
      const auth = value.auth === undefined ? "bearer" : value.auth;
      if (auth !== "bearer" && auth !== "x-api-key" && auth !== "none") issues.push(`${where}.auth must be bearer|x-api-key|none`);
      checkKeyRef(issues, where, auth as RegistryAuth, value.key_ref);
      if (issues.some((issue) => issue.startsWith(where))) continue;
      providers[id] = {
        base_url: String(value.base_url).replace(/\/+$/, ""),
        protocols,
        auth: auth as RegistryAuth,
        ...(auth !== "none" ? { key_ref: String(value.key_ref) } : {}),
      };
    }
  }

  const routes: Record<string, string[]> = {};
  if (raw.routes !== undefined && !isRecord(raw.routes)) issues.push("routes must be a mapping");
  else if (raw.routes) {
    for (const [model, value] of Object.entries(raw.routes)) {
      const where = `routes.${model}`;
      if (!model || /\s/.test(model)) { issues.push(`${where}: model name must be a non-empty name without spaces`); continue; }
      const list = typeof value === "string" ? [value] : value;
      if (!Array.isArray(list) || !list.length) { issues.push(`${where} must be a non-empty candidate list`); continue; }
      const candidates: string[] = [];
      let bad = false;
      for (const item of list) {
        const parsed = parseCandidate(String(item));
        if (!parsed) { issues.push(`${where}: candidate "${String(item)}" must be provider/model`); bad = true; continue; }
        if (!providers[parsed.provider]) { issues.push(`${where}: candidate references undeclared provider ${parsed.provider}`); bad = true; continue; }
        candidates.push(`${parsed.provider}/${parsed.model}`);
      }
      if (!bad && candidates.length) routes[model] = candidates;
    }
  }

  let defaults: RegistryDefaults;
  {
    const d = raw.defaults;
    if (d !== undefined && !isRecord(d)) { issues.push("defaults must be a mapping"); defaults = { ...DEFAULTS, fallback: [] }; }
    else {
      const record = (d ?? {}) as Record<string, unknown>;
      const cooldown = positiveInt(issues, "defaults.cooldown_ms", record.cooldown_ms, DEFAULTS.cooldown_ms);
      const maxCooldown = positiveInt(issues, "defaults.max_cooldown_ms", record.max_cooldown_ms, DEFAULTS.max_cooldown_ms);
      if (record.max_cooldown_ms !== undefined && cooldown && maxCooldown < cooldown) issues.push("defaults.max_cooldown_ms must be >= cooldown_ms");
      const fallback: string[] = [];
      if (record.fallback !== undefined) {
        if (!Array.isArray(record.fallback)) issues.push("defaults.fallback must be a list");
        else for (const item of record.fallback) {
          const parsed = parseCandidate(String(item));
          if (!parsed) issues.push(`defaults.fallback: "${String(item)}" must be provider/model`);
          else if (!providers[parsed.provider]) issues.push(`defaults.fallback references undeclared provider ${parsed.provider}`);
          else fallback.push(`${parsed.provider}/${parsed.model}`);
        }
      }
      let provider: string | undefined;
      if (record.provider !== undefined) {
        if (typeof record.provider !== "string" || !providers[record.provider]) issues.push(`defaults.provider must name a declared provider`);
        else provider = record.provider;
      }
      defaults = {
        ...(provider ? { provider } : {}),
        fallback,
        cooldown_ms: cooldown,
        max_cooldown_ms: Math.max(maxCooldown, cooldown),
        first_byte_timeout_ms: positiveInt(issues, "defaults.first_byte_timeout_ms", record.first_byte_timeout_ms, DEFAULTS.first_byte_timeout_ms),
        idle_timeout_ms: positiveInt(issues, "defaults.idle_timeout_ms", record.idle_timeout_ms, DEFAULTS.idle_timeout_ms),
        max_body_bytes: positiveInt(issues, "defaults.max_body_bytes", record.max_body_bytes, DEFAULTS.max_body_bytes),
      };
    }
  }

  const catalog: Record<string, RegistryCatalogEntry> = {};
  if (raw.catalog !== undefined && !isRecord(raw.catalog)) issues.push("catalog must be a mapping");
  else if (raw.catalog) {
    for (const [model, value] of Object.entries(raw.catalog)) {
      const where = `catalog.${model}`;
      if (!isRecord(value)) { issues.push(`${where} must be a mapping`); continue; }
      const entry: RegistryCatalogEntry = {};
      if (value.reasoning !== undefined) {
        if (typeof value.reasoning !== "boolean") issues.push(`${where}.reasoning must be a boolean`);
        else entry.reasoning = value.reasoning;
      }
      if (value.input !== undefined) {
        if (!Array.isArray(value.input) || value.input.some((item) => typeof item !== "string")) issues.push(`${where}.input must be a list of strings`);
        else entry.input = value.input as string[];
      }
      for (const field of ["contextWindow", "maxTokens"] as const) {
        if (value[field] !== undefined) {
          if (typeof value[field] !== "number" || !Number.isInteger(value[field]) || (value[field] as number) <= 0) issues.push(`${where}.${field} must be a positive integer`);
          else entry[field] = value[field] as number;
        }
      }
      catalog[model] = entry;
    }
  }

  const agents: ModelRegistry["agents"] = {};
  if (raw.agents !== undefined && !isRecord(raw.agents)) issues.push("agents must be a mapping");
  else if (raw.agents) {
    for (const [name, value] of Object.entries(raw.agents)) {
      const where = `agents.${name}`;
      if (!(REGISTRY_AGENTS as readonly string[]).includes(name)) { issues.push(`${where}: unknown agent (expected ${REGISTRY_AGENTS.join("|")})`); continue; }
      if (!isRecord(value) || typeof value.model !== "string" || !value.model || /\s/.test(value.model)) { issues.push(`${where}.model must be a non-empty model name`); continue; }
      agents[name as RegistryAgent] = { model: value.model };
    }
  }

  if (issues.length) throw new RegistryError(issues);
  const registry: ModelRegistry = { version: 1, defaults, providers, routes, catalog, agents };
  return { registry, revision: registryRevision(registry) };
}

/** Deterministic canonical JSON (sorted keys) so the revision only changes with the routing meaning. */
export function canonicalRegistry(registry: ModelRegistry): string {
  const sorted = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sorted);
    if (isRecord(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
    return value;
  };
  return JSON.stringify(sorted({
    version: registry.version,
    defaults: registry.defaults,
    providers: registry.providers,
    routes: registry.routes,
    catalog: registry.catalog,
    agents: registry.agents,
  }));
}

/** SHA-256 of the canonical registry; sent as `revision` and compared for hot reloads. */
export function registryRevision(registry: ModelRegistry): string {
  return createHash("sha256").update(canonicalRegistry(registry)).digest("hex");
}

export interface CandidateResolution {
  /** Ordered fallback chain (protocol filtering is the caller's job). Empty when nothing matched. */
  candidates: RegistryCandidate[];
  source: "route" | "direct" | "defaults" | "none";
}

/** Resolve the fallback chain for a requested model name (design §4.1 resolution order). */
export function resolveCandidates(registry: ModelRegistry, model: string): CandidateResolution {
  const route = registry.routes[model];
  if (route) return { candidates: route.map((item) => { const p = parseCandidate(item)!; return candidateKey(p.provider, p.model); }), source: "route" };
  const direct = parseCandidate(model);
  if (direct && registry.providers[direct.provider]) return { candidates: [candidateKey(direct.provider, direct.model)], source: "direct" };
  if (registry.defaults.provider) {
    const fallbacks = registry.defaults.fallback.map((item) => { const p = parseCandidate(item)!; return candidateKey(p.provider, p.model); });
    return { candidates: [candidateKey(registry.defaults.provider, model), ...fallbacks], source: "defaults" };
  }
  return { candidates: [], source: "none" };
}

export function providerSupports(registry: ModelRegistry, provider: string, protocol: RegistryProtocol): boolean {
  return registry.providers[provider]?.protocols.includes(protocol) ?? false;
}

export function loadRegistryFromFile(path: string): { registry: ModelRegistry; revision: string } {
  return parseRegistry(readFileSync(path, "utf8"));
}

/**
 * Poll a registry file (1 s by default). A file that fails validation never replaces the last good
 * registry: the callback reports the error and the previous registry stays in memory (design §4.2).
 */
export interface RegistryWatcher {
  /** Current good registry, or undefined before the first successful load. */
  current(): { registry: ModelRegistry; revision: string } | undefined;
  close(): void;
}

export function watchRegistryFile(
  path: string,
  handlers: {
    onChange: (registry: ModelRegistry, revision: string) => void;
    onError: (error: unknown) => void;
    /** Initial load is delivered through onChange too (or onError when invalid). */
    eager?: boolean;
  },
  intervalMs = 1_000,
): RegistryWatcher {
  let current: { registry: ModelRegistry; revision: string } | undefined;
  // While a file stays invalid the poll runs every second: report an error text only when it
  // actually changes, and announce recovery once when the file becomes valid again (design §4.2).
  let lastError = "";
  const check = (): void => {
    let next: { registry: ModelRegistry; revision: string };
    try {
      next = loadRegistryFromFile(path);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastError) handlers.onError(error);
      lastError = message;
      return;
    }
    if (lastError !== "") {
      lastError = "";
      // Recovered with the kept-last-good registry still current: announce it once.
      if (current && current.revision === next.revision) return handlers.onChange(next.registry, next.revision);
    }
    if (current && current.revision === next.revision) return;
    const first = !current;
    current = next;
    if (!first || handlers.eager !== false) handlers.onChange(next.registry, next.revision);
  };
  check();
  const timer = setInterval(check, intervalMs);
  timer.unref();
  return {
    current: () => current,
    close: () => clearInterval(timer),
  };
}
