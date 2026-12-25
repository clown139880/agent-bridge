/** Codex CLI config.toml management (docs/model-gateway-design.zh.md §7.2).
 *  Line-based edits keep comments and formatting; smol-toml parses the result to verify that
 *  nothing outside the managed keys changed. The file is never re-serialised wholesale. */
import fsp from "node:fs/promises";
import { parse } from "smol-toml";
import type { ModelConfigAgentResult, ModelConfigPushMessage } from "@agent-bridge/protocol";
import { atomicWrite, ensureBackup, readFileOrNull, readBackup } from "./fsx.js";
import { codexCompatCatalogPath, codexConfigPath } from "./paths.js";

export const CODEX_PROVIDER = "agent-bridge";

type CodexCatalogMetadata = NonNullable<ModelConfigPushMessage["catalog"]>[string];

export interface CodexDesired {
  model: string;
  gatewayUrl: string;
  gatewayKey: string;
  /** All routed model ids; advertised in the compatibility model catalog. */
  modelIds?: string[];
  /** Per-route capabilities from the registry. Missing fields use conservative defaults. */
  catalog?: Record<string, CodexCatalogMetadata>;
  /** The original config file was absent, so repeated applies must not create a false baseline backup. */
  baselineEmpty?: boolean;
}

const q = (value: string): string => JSON.stringify(value);
const DEFAULT_CONTEXT_WINDOW = 262_144;
const DEFAULT_TRUNCATION_TOKENS = 10_000;
const REASONING_LEVELS = [
  { effort: "low", description: "Fast responses with lighter reasoning" },
  { effort: "medium", description: "Balances speed and reasoning depth for everyday work" },
  { effort: "high", description: "Greater reasoning depth for complex problems" },
  { effort: "max", description: "Maximum reasoning depth for the hardest problems" },
];
const COMPAT_BASE_INSTRUCTIONS = `You are Codex, a coding agent collaborating with the user in a shared workspace.

Use the available function tools to inspect the workspace, run commands, edit files, and verify your work. Do not claim that you performed an action unless a tool result confirms it.

- Read the relevant code and repository instructions before editing.
- Use \`exec_command\` for shell commands. Use a dedicated \`apply_patch\` tool when one is available. If none is exposed, use the workspace's \`apply_patch\` command or another safe file-editing method through \`exec_command\`.
- Preserve unrelated user changes and do not discard work you did not create.
- Follow the sandbox and approval policy supplied by the client. Use the provided escalation path when an operation requires approval.
- Run focused tests and checks for the behavior you changed. Report any checks you could not run.
- Keep progress updates and final reports concise and grounded in observed results.`;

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

function positiveInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : undefined;
}

function inputModalities(meta: CodexCatalogMetadata | undefined): string[] {
  const declared = new Set(meta?.input ?? []);
  return ["text", "image", "audio"].filter((value) => value === "text" || declared.has(value));
}

/** Build a Codex model catalog that exposes standard function tools. Codex's built-in catalog marks
 *  its models `tool_mode: code_mode_only` (freeform JS exec); non-OpenAI fallback models behind a
 *  third-party Responses adapter cannot call that custom tool, so managed Codex models use this
 *  compatibility catalog. Capabilities come from registry metadata with conservative defaults. */
export function codexCatalogJson(desired: Pick<CodexDesired, "model" | "modelIds" | "catalog">): string {
  const ids = [...new Set([desired.model, ...(desired.modelIds ?? [])].filter((id) => typeof id === "string" && id.length > 0))];
  const models = ids.map((slug, index) => {
    const meta = desired.catalog?.[slug];
    const inputs = inputModalities(meta);
    const reasoning = meta?.reasoning !== false;
    const contextWindow = positiveInteger(meta?.contextWindow) ?? DEFAULT_CONTEXT_WINDOW;
    return {
      slug,
      display_name: slug,
      description: "Model routed through Agent Bridge",
      default_reasoning_level: reasoning ? "medium" : "none",
      supported_reasoning_levels: reasoning ? REASONING_LEVELS : [],
      shell_type: "unified_exec",
      visibility: "list",
      supported_in_api: true,
      priority: index,
      additional_speed_tiers: [],
      service_tiers: [],
      availability_nux: null,
      include_skills_usage_instructions: true,
      include_plugin_usage_instructions: true,
      include_apps_usage_instructions: true,
      default_reasoning_summary: "none",
      support_verbosity: true,
      default_verbosity: "low",
      truncation_policy: { mode: "tokens", limit: DEFAULT_TRUNCATION_TOKENS },
      supports_image_detail_original: inputs.includes("image"),
      context_window: contextWindow,
      max_context_window: contextWindow,
      comp_hash: "agent-bridge",
      effective_context_window_percent: 95,
      experimental_supported_tools: [],
      input_modalities: inputs,
      supports_search_tool: false,
      supports_experimental_context: false,
      use_responses_lite: false,
      supports_reasoning_effort_updates: false,
      node_repl_auto_review_required: false,
      node_repl_disabled: false,
      base_instructions: COMPAT_BASE_INSTRUCTIONS,
    };
  });
  return `${JSON.stringify({ models }, null, 2)}\n`;
}

async function readFileText(file: string): Promise<string | null> {
  return (await readFileOrNull(file))?.toString("utf8") ?? null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function writeExact(file: string, text: string | null): Promise<void> {
  if (text === null) await fsp.rm(file, { force: true });
  else await atomicWrite(file, Buffer.from(text, "utf8"), { mode: 0o600 });
}

/** Replace one file, verify the exact bytes, and restore the previous value on any failure. */
async function replaceVerified(file: string, next: string | null, fallback: string | null): Promise<string | null> {
  let failure: string | undefined;
  try {
    await writeExact(file, next);
    if ((await readFileText(file)) !== next) throw new Error("read-back verification failed");
    return null;
  } catch (error) {
    failure = errorMessage(error);
  }
  try {
    await writeExact(file, fallback);
    if ((await readFileText(file)) !== fallback) throw new Error("rollback read-back verification failed");
    return `write failed (${failure}); previous content restored`;
  } catch (error) {
    return `write failed (${failure}); rollback failed (${errorMessage(error)})`;
  }
}

interface FileReplacement {
  file: string;
  current: string | null;
  next: string | null;
}

/** Apply a small set of file replacements with compensating rollback if a later replacement fails. */
async function commitReplacements(replacements: FileReplacement[]): Promise<string | null> {
  const applied: FileReplacement[] = [];
  for (const replacement of replacements) {
    if (replacement.current === replacement.next) continue;
    const problem = await replaceVerified(replacement.file, replacement.next, replacement.current);
    if (problem) {
      const problems = [problem];
      for (const previous of applied.reverse()) {
        const rollback = await replaceVerified(previous.file, previous.current, previous.next);
        if (rollback) problems.push(`${previous.file}: ${rollback}`);
      }
      return problems.join(" | ");
    }
    applied.push(replacement);
  }
  return null;
}

/** Keep one baseline copy of a pre-existing catalog when the original Codex config referenced it. */
async function backupReferencedCatalog(configFile: string, catalogFile: string): Promise<void> {
  const backup = await readBackup(configFile);
  if (backup === null) return;
  const doc = splitDoc(backup.toString("utf8"));
  const lines = doc.body.length === 0 ? [] : doc.body.split(/\r\n|\n/);
  const parsed = parseToml(doc, lines);
  if (parsed.error) return;
  if (snapshot(parsed.parsed!).modelCatalogJson === catalogFile) await ensureBackup(catalogFile);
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
  const oldCatalog = await readFileText(catalogFile);
  const unchanged = current !== null && result.text === current && oldCatalog === catalogText;
  const backup = desired.baselineEmpty ? null : await ensureBackup(file);
  await backupReferencedCatalog(file, catalogFile);
  if (unchanged) return { agent: "codex-cli", status: "unchanged", changed: false, files: [file] };
  const problem = await commitReplacements([
    { file: catalogFile, current: oldCatalog, next: catalogText },
    { file, current, next: result.text },
  ]);
  if (problem) return failed(problem);
  const files = [file, catalogFile, ...(backup ? [backup] : [])];
  return { agent: "codex-cli", status: "applied", changed: true, restartRequired: process.platform === "win32", files };
}

export async function revertCodex(options: { baselineEmpty?: boolean } = {}): Promise<ModelConfigAgentResult> {
  const file = codexConfigPath();
  const current = (await readFileOrNull(file))?.toString("utf8") ?? null;
  let origin: Snapshot;
  if (options.baselineEmpty) {
    // The file did not exist when we first managed it: the baseline is “no managed keys at all”,
    // but anything the user added since then must survive — so strip fields, do not delete wholesale.
    origin = snapshot({});
  } else {
    const original = await readBackup(file);
    if (original === null) {
      if (current === null) return { agent: "codex-cli", status: "unchanged", changed: false };
      return failed("no baseline backup found; refusing to guess the original config");
    }
    const originDoc = splitDoc(original.toString("utf8"));
    const originLines = originDoc.body.length === 0 ? [] : originDoc.body.split(/\r\n|\n/);
    const originParsed = parseToml(originDoc, originLines);
    if (originParsed.error) return failed("the baseline backup is not valid TOML");
    origin = snapshot(originParsed.parsed!);
  }
  const catalogFile = codexCompatCatalogPath();
  const currentCatalog = await readFileText(catalogFile);
  let nextCatalog: string | null = null;
  if (origin.modelCatalogJson === catalogFile) {
    const catalogBackup = await readBackup(catalogFile);
    nextCatalog = catalogBackup?.toString("utf8") ?? null;
  }
  if (current === null) {
    const problem = await commitReplacements([{ file: catalogFile, current: currentCatalog, next: nextCatalog }]);
    if (problem) return failed(problem);
    if (currentCatalog === nextCatalog) return { agent: "codex-cli", status: "unchanged", changed: false };
    return { agent: "codex-cli", status: "reverted", changed: true, files: [catalogFile] };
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
  const leftover = parse(restored.text.replace(/\ufeff/, "").replace(/\r\n/g, "\n")) as Record<string, unknown>;
  const nextConfig = Object.keys(leftover).length === 0 ? null : restored.text;
  const problem = await commitReplacements([
    { file: catalogFile, current: currentCatalog, next: nextCatalog },
    { file, current, next: nextConfig },
  ]);
  if (problem) return failed(problem);
  if (nextConfig === current && nextCatalog === currentCatalog) {
    return { agent: "codex-cli", status: "unchanged", changed: false, files: [file] };
  }
  const files = [
    ...(nextConfig !== current ? [file] : []),
    ...(nextCatalog !== currentCatalog ? [catalogFile] : []),
  ];
  return { agent: "codex-cli", status: "reverted", changed: true, files };
}
