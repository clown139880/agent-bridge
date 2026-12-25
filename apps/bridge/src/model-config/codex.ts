/** Codex CLI config.toml management (docs/model-gateway-design.zh.md §7.2).
 *  Line-based edits keep comments and formatting; smol-toml parses the result to verify that
 *  nothing outside the managed keys changed. The file is never re-serialised wholesale. */
import { parse } from "smol-toml";
import type { ModelConfigAgentResult } from "@agent-bridge/protocol";
import { atomicWrite, ensureBackup, readFileOrNull, readBackup } from "./fsx.js";
import { codexCompatCatalogPath, codexConfigPath } from "./paths.js";

export const CODEX_PROVIDER = "agent-bridge";

export interface CodexDesired {
  model: string;
  gatewayUrl: string;
  gatewayKey: string;
  /** All routed model ids; advertised in the compatibility model catalog. */
  modelIds?: string[];
}

const q = (value: string): string => JSON.stringify(value);

/** What the managed keys should become. Omitted values are removed; `table: null` removes the provider table. */
interface Plan {
  model?: string;
  modelProvider?: string;
  table: string[] | null;
  /** active-profile overrides */
  profileModel?: string;
  profileProvider?: string;
  /** Compatibility model catalog path (managed top-level key). */
  modelCatalogJson?: string;
  /** apply mode: sync model_provider only when the profile already carries it (never add). */
  profileProviderOnlyIfExists?: boolean;
}

interface Doc { bom: boolean; eol: string; body: string }

function splitDoc(text: string): Doc {
  const bom = text.startsWith("\ufeff");
  const body = bom ? text.slice(1) : text;
  return { bom, eol: body.includes("\r\n") ? "\r\n" : "\n", body };
}

/** [start, end) of a top-level dotted table section (header line inclusive of managed comment? no: header only). */
function sectionRange(lines: string[], path: string): [number, number] | null {
  for (let i = 0; i < lines.length; i++) {
    const m = /^\[\s*([^\]]+?)\s*\]\s*$/.exec(lines[i]!);
    if (!m || m[1]!.replace(/\s+/g, "") !== path) continue;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) if (/^\[/.test(lines[j]!)) { end = j; break; }
    return [i, end];
  }
  return null;
}

function topKeyRange(lines: string[]): [number, number] {
  const firstTable = lines.findIndex((line) => /^\[/.test(line));
  return [0, firstTable === -1 ? lines.length : firstTable];
}

/** Set `key = "value"` inside [start,end); delete the line when value is undefined; insert at `insertAt` (top-level) when allowed. */
/** Keep a trailing ` # comment` when replacing an assignment line (quotes respected). */
function trailingComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "#") return ` ${line.slice(i)}`;
  }
  return "";
}

function setKey(lines: string[], start: number, end: number, key: string, value: string | undefined, insertAt?: number): string[] {
  const re = new RegExp(`^${key}\\s*=`);
  const index = lines.findIndex((line, i) => i >= start && i < end && re.test(line));
  if (value === undefined) return index === -1 ? lines : [...lines.slice(0, index), ...lines.slice(index + 1)];
  if (index === -1) return insertAt === undefined ? lines : [...lines.slice(0, insertAt), `${key} = ${q(value)}`, ...lines.slice(insertAt)];
  const line = `${key} = ${q(value)}${trailingComment(lines[index]!)}`;
  return [...lines.slice(0, index), line, ...lines.slice(index + 1)];
}

function managedTable(desired: CodexDesired): string[] {
  return [
    "# Managed by Agent Bridge model-config",
    `[model_providers.${CODEX_PROVIDER}]`,
    'name = "Agent Bridge"',
    `base_url = ${q(`${desired.gatewayUrl.replace(/\/+$/, "")}/v1`)}`,
    'wire_api = "responses"',
    "requires_openai_auth = false",
    `http_headers = { Authorization = ${q(`Bearer ${desired.gatewayKey}`)} }`,
  ];
}

interface Snapshot {
  model?: string;
  modelProvider?: string;
  profile?: string;
  profileModel?: string;
  profileModelProvider?: string;
  modelCatalogJson?: string;
  hasTable: boolean;
  rest: string;
}

/** Parse result with every managed key removed (kept as JSON text) plus their values. */
function snapshot(parsed: Record<string, unknown>): Snapshot {
  const rest: Record<string, unknown> = { ...parsed };
  const snap: Snapshot = { hasTable: false, rest: "" };
  if (typeof rest.model === "string") snap.model = rest.model;
  delete rest.model;
  if (typeof rest.model_provider === "string") snap.modelProvider = rest.model_provider;
  delete rest.model_provider;
  if (typeof rest.model_catalog_json === "string") snap.modelCatalogJson = rest.model_catalog_json;
  delete rest.model_catalog_json;
  const providers = rest.model_providers;
  if (providers && typeof providers === "object" && !Array.isArray(providers)) {
    const copy = { ...(providers as Record<string, unknown>) };
    snap.hasTable = copy[CODEX_PROVIDER] !== undefined;
    delete copy[CODEX_PROVIDER];
    if (Object.keys(copy).length > 0) rest.model_providers = copy; else delete rest.model_providers;
  } else delete rest.model_providers;
  if (typeof rest.profile === "string") snap.profile = rest.profile;
  const profiles = rest.profiles;
  if (snap.profile && profiles && typeof profiles === "object") {
    const active = (profiles as Record<string, unknown>)[snap.profile];
    if (active && typeof active === "object") {
      const inner = { ...(active as Record<string, unknown>) };
      if (typeof inner.model === "string") snap.profileModel = inner.model;
      delete inner.model;
      if (typeof inner.model_provider === "string") snap.profileModelProvider = inner.model_provider;
      delete inner.model_provider;
      rest.profiles = { ...(profiles as Record<string, unknown>), [snap.profile]: inner };
    }
  }
  snap.rest = JSON.stringify(rest);
  return snap;
}

function parseToml(doc: Doc, original: string[]): { parsed?: Record<string, unknown>; error?: string } {
  if (original.length === 0) return { parsed: {} };
  try {
    return { parsed: parse(doc.body.replace(/\r\n/g, "\n")) as Record<string, unknown> };
  } catch {
    return { error: "config.toml is not valid TOML; refusing to edit" };
  }
}

export type CodexEdit = { text: string } | { error: string };

/** Apply a plan to `current`. Refuses unparseable files, inline model_providers tables, and any
 *  change that would alter unrelated settings. */
export function editCodexText(current: string | null, plan: Plan | null): CodexEdit {
  const doc = current === null ? { bom: false, eol: "\n", body: "" } : splitDoc(current);
  const original = doc.body.length === 0 ? [] : doc.body.split(/\r\n|\n/);
  const parsed = parseToml(doc, original);
  if (parsed.error) return { error: parsed.error };
  const before = snapshot(parsed.parsed!);
  const providersHeader = original.some((line) => /^\[\s*model_providers([\s.\]]|$)/.test(line));
  if (typeof parsed.parsed!.model_providers === "object" && parsed.parsed!.model_providers !== null && !providersHeader) {
    return { error: "model_providers is written as an inline table; refusing to edit" };
  }
  const remove = plan === null;
  const p: Plan = plan ?? { table: null };

  let lines = original;
  lines = setKey(lines, ...topKeyRange(lines), "model", p.model, topKeyRange(lines)[1]);
  lines = setKey(lines, ...topKeyRange(lines), "model_provider", p.modelProvider, topKeyRange(lines)[1]);
  if (!remove) lines = setKey(lines, ...topKeyRange(lines), "model_catalog_json", p.modelCatalogJson, topKeyRange(lines)[1]);
  else lines = setKey(lines, ...topKeyRange(lines), "model_catalog_json", p.modelCatalogJson, p.modelCatalogJson !== undefined ? topKeyRange(lines)[1] : undefined);
  const profileName = before.profile;
  if (profileName) {
    const profile = sectionRange(lines, `profiles.${profileName}`);
    if (profile) {
      lines = setKey(lines, profile[0], profile[1], "model", p.profileModel);
      if (p.profileProviderOnlyIfExists) {
        if (lines.slice(profile[0], profile[1]).some((line) => /^model_provider\s*=/.test(line))) {
          lines = setKey(lines, profile[0], profile[1], "model_provider", CODEX_PROVIDER);
        }
      } else {
        lines = setKey(lines, profile[0], profile[1], "model_provider", p.profileProvider);
      }
    } else if (!remove) {
      return { error: `active profile [profiles.${profileName}] is not a plain section; refusing to edit` };
    }
  }
  const table = sectionRange(lines, "model_providers.agent-bridge");
  if (p.table) {
    if (table) {
      // Replace the whole managed block, including our leading comment line.
      let start = table[0];
      while (start > 0 && /^#\s*Managed by Agent Bridge/.test(lines[start - 1]!)) start--;
      lines = [...lines.slice(0, start), ...p.table, ...lines.slice(table[1])];
    } else {
      lines = [...lines, ...(lines.length > 0 && lines[lines.length - 1] !== "" ? [""] : []), ...p.table];
    }
  } else if (remove || before.hasTable) {
    if (table) {
      let start = table[0];
      while (start > 0 && /^#\s*Managed by Agent Bridge/.test(lines[start - 1]!)) start--;
      lines = [...lines.slice(0, start), ...lines.slice(table[1])];
      while (lines.length > 1 && lines[lines.length - 1] === "" && lines[lines.length - 2] === "") lines.pop();
    }
  }

  let body = lines.join(doc.eol);
  if (body.length > 0 && !body.endsWith("\n")) body += doc.eol;
  const text = `${doc.bom ? "\ufeff" : ""}${body}`;

  try {
    const after = snapshot(parse(text.replace(/\ufeff/, "").replace(/\r\n/g, "\n")) as Record<string, unknown>);
    if (after.rest !== before.rest) return { error: "refusing to write: unrelated settings would change" };
    if (p.table && (after.model !== p.model || after.modelProvider !== CODEX_PROVIDER || !after.hasTable)) {
      return { error: "managed fields did not reach the expected state" };
    }
    if (p.modelCatalogJson !== undefined && after.modelCatalogJson !== p.modelCatalogJson) {
      return { error: "model_catalog_json did not reach the expected state" };
    }
    if (remove && after.hasTable) return { error: "managed provider table could not be removed" };
  } catch {
    return { error: "refusing to write: the managed result is not valid TOML" };
  }
  return { text };
}

function failed(error: string): ModelConfigAgentResult {
  return { agent: "codex-cli", status: "failed", error };
}

/** Build a Codex model catalog that exposes standard function tools. Codex's built-in catalog marks
 *  its models `tool_mode: code_mode_only` (freeform JS exec); non-OpenAI fallback models behind a
 *  third-party Responses adapter cannot call that custom tool, so managed Codex models use this
 *  compatibility catalog. */
export function codexCatalogJson(desired: Pick<CodexDesired, "model" | "modelIds">): string {
  const ids = [...new Set([desired.model, ...(desired.modelIds ?? [])].filter((id) => typeof id === "string" && id.length > 0))];
  const models = ids.map((slug, index) => ({
    slug,
    display_name: slug,
    description: "Model routed through Agent Bridge",
    default_reasoning_level: "medium",
    supported_reasoning_levels: [
      { effort: "low", description: "Fast responses with lighter reasoning" },
      { effort: "medium", description: "Balances speed and reasoning depth for everyday work" },
      { effort: "high", description: "Greater reasoning depth for complex problems" },
      { effort: "max", description: "Maximum reasoning depth for the hardest problems" },
    ],
    shell_type: "unified_exec",
    visibility: "list",
    supported_in_api: true,
    priority: index,
    additional_speed_tiers: ["fast"],
    service_tiers: [{ id: "priority", name: "Fast", description: "Priority service tier" }],
    availability_nux: null,
    include_skills_usage_instructions: true,
    include_plugin_usage_instructions: true,
    include_apps_usage_instructions: true,
    default_reasoning_summary: "none",
    support_verbosity: true,
    default_verbosity: "low",
    web_search_tool_type: "text_and_image",
    truncation_policy: { mode: "tokens", limit: 10000 },
    supports_image_detail_original: true,
    context_window: 272000,
    max_context_window: 272000,
    comp_hash: "agent-bridge",
    effective_context_window_percent: 95,
    experimental_supported_tools: [],
    input_modalities: ["text", "image"],
    supports_search_tool: true,
    supports_experimental_context: false,
    use_responses_lite: false,
    supports_reasoning_effort_updates: false,
    node_repl_auto_review_required: false,
    node_repl_disabled: false,
    base_instructions: "You are Codex, a coding agent. Use the available function tools to inspect and modify the workspace.",
  }));
  return `${JSON.stringify({ models }, null, 2)}\n`;
}

async function writeVerified(file: string, text: string, fallback: string | null): Promise<string | null> {
  await atomicWrite(file, Buffer.from(text, "utf8"), { mode: 0o600 });
  const readBack = await readFileOrNull(file);
  if (readBack?.toString("utf8") === text) return null;
  if (fallback !== null) await atomicWrite(file, Buffer.from(fallback, "utf8"), { mode: 0o600 });
  return "read-back verification failed; previous content restored";
}

export async function applyCodex(desired: CodexDesired): Promise<ModelConfigAgentResult> {
  const file = codexConfigPath();
  const current = (await readFileOrNull(file))?.toString("utf8") ?? null;
  const catalogFile = codexCompatCatalogPath();
  const catalogText = codexCatalogJson(desired);
  const plan: Plan = {
    model: desired.model,
    modelProvider: CODEX_PROVIDER,
    table: managedTable(desired),
    profileModel: desired.model,
    profileProviderOnlyIfExists: true,
    modelCatalogJson: catalogFile,
  };
  const result = editCodexText(current, plan);
  if ("error" in result) return failed(result.error);
  const oldCatalog = (await readFileOrNull(catalogFile))?.toString("utf8") ?? null;
  if (current !== null && result.text === current && oldCatalog === catalogText) {
    return { agent: "codex-cli", status: "unchanged", changed: false, files: [file] };
  }
  await atomicWrite(catalogFile, Buffer.from(catalogText, "utf8"), { mode: 0o600 });
  if ((await readFileOrNull(catalogFile))?.toString("utf8") !== catalogText) {
    return failed("model catalog read-back verification failed; previous content restored");
  }
  const backup = await ensureBackup(file);
  const problem = await writeVerified(file, result.text, current);
  if (problem) return failed(problem);
  const files = backup ? [file, catalogFile, backup] : [file, catalogFile];
  return { agent: "codex-cli", status: "applied", changed: true, restartRequired: process.platform === "win32", files };
}

export async function revertCodex(options: { baselineEmpty?: boolean } = {}): Promise<ModelConfigAgentResult> {
  const file = codexConfigPath();
  const current = (await readFileOrNull(file))?.toString("utf8") ?? null;
  if (current === null) return { agent: "codex-cli", status: "unchanged", changed: false };
  let origin: Snapshot;
  if (options.baselineEmpty) {
    // The file did not exist when we first managed it: the baseline is “no managed keys at all”,
    // but anything the user added since then must survive — so strip fields, do not delete wholesale.
    origin = snapshot({});
  } else {
    const original = await readBackup(file);
    if (original === null) return failed("no baseline backup found; refusing to guess the original config");
    const originDoc = splitDoc(original.toString("utf8"));
    const originLines = originDoc.body.length === 0 ? [] : originDoc.body.split(/\r\n|\n/);
    const originParsed = parseToml(originDoc, originLines);
    if (originParsed.error) return failed("the baseline backup is not valid TOML");
    origin = snapshot(originParsed.parsed!);
  }
  // Restore the original managed-key values (or drop keys the backup never had).
  const restorePlan: Plan = {
    model: origin.model,
    modelProvider: origin.modelProvider,
    table: null,
    profileModel: origin.profileModel,
    profileProvider: origin.profileModelProvider,
    modelCatalogJson: origin.modelCatalogJson,
  };
  const restored = editCodexText(current, restorePlan);
  if ("error" in restored) return failed(restored.error);
  const fsp = await import("node:fs/promises");
  const cleanupCatalog = async (): Promise<void> => {
    if (origin.modelCatalogJson !== codexCompatCatalogPath()) await fsp.rm(codexCompatCatalogPath(), { force: true }).catch(() => undefined);
  };
  if (restored.text === current) {
    await cleanupCatalog();
    return { agent: "codex-cli", status: "unchanged", changed: false, files: [file] };
  }
  const leftover = parse(restored.text.replace(/\ufeff/, "").replace(/\r\n/g, "\n")) as Record<string, unknown>;
  if (Object.keys(leftover).length === 0) {
    // Nothing but managed settings was in here; the file's baseline was absence, so delete it.
    await fsp.rm(file, { force: true });
    await cleanupCatalog();
    return { agent: "codex-cli", status: "reverted", changed: true, files: [file] };
  }
  const problem = await writeVerified(file, restored.text, current);
  if (problem) return failed(problem);
  await cleanupCatalog();
  return { agent: "codex-cli", status: "reverted", changed: true, files: [file] };
}
