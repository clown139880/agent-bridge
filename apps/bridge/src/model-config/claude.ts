/** Claude Code settings.json management (docs/model-gateway-design.zh.md §7.3).
 *  Only `env.ANTHROPIC_BASE_URL`, the auth token fields and `env.ANTHROPIC_MODEL` are managed. */
import fsp from "node:fs/promises";
import type { ModelConfigAgentResult } from "@agent-bridge/protocol";
import { atomicWrite, ensureBackup, parseJson, readFileOrNull, readBackup, serializeJson } from "./fsx.js";
import { claudeSettingsPath } from "./paths.js";

export interface ClaudeDesired {
  model: string;
  gatewayUrl: string;
  gatewayKey: string;
}

const AUTH_TOKEN = "ANTHROPIC_AUTH_TOKEN";
const API_KEY = "ANTHROPIC_API_KEY";
export const CLAUDE_MANAGED_KEYS = ["ANTHROPIC_BASE_URL", AUTH_TOKEN, API_KEY, "ANTHROPIC_MODEL"] as const;

interface SettingsShape {
  json: Record<string, unknown>;
  env: Record<string, unknown>;
}

function readSettings(text: string): SettingsShape | string {
  const parsed = parseJson(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "settings.json is not a JSON object";
  const json = parsed as Record<string, unknown>;
  if (json.env !== undefined && (typeof json.env !== "object" || json.env === null || Array.isArray(json.env))) {
    return "settings.json has an `env` that is not an object";
  }
  const env = (json.env ?? {}) as Record<string, unknown>;
  return { json: { ...json, env }, env };
}

/**
 * Which token fields carry the gateway key. Once we manage the file the choice is frozen in the
 * state ledger (§7.3 “记录原字段存在情况以便还原”); before that, prefer an existing
 * ANTHROPIC_AUTH_TOKEN, then ANTHROPIC_API_KEY, else create ANTHROPIC_AUTH_TOKEN.
 */
export function chooseAuthFields(env: Record<string, unknown>, previously?: string[]): string[] {
  if (previously && previously.length > 0) {
    const still = previously.filter((field) => field === AUTH_TOKEN || field === API_KEY);
    if (still.length > 0) return still;
  }
  const fields: string[] = [];
  if (typeof env[AUTH_TOKEN] === "string") fields.push(AUTH_TOKEN);
  if (typeof env[API_KEY] === "string") fields.push(API_KEY);
  return fields.length > 0 ? fields : [AUTH_TOKEN];
}

function managedEnv(desired: ClaudeDesired, fields: string[]): Record<string, unknown> {
  const patch: Record<string, unknown> = {
    ANTHROPIC_BASE_URL: desired.gatewayUrl.replace(/\/+$/, ""),
    ANTHROPIC_MODEL: desired.model,
  };
  for (const field of fields) patch[field] = desired.gatewayKey;
  return patch;
}

function failed(error: string): ModelConfigAgentResult {
  return { agent: "claude-code", status: "failed", error };
}

export interface ClaudeApplyOutcome {
  result: ModelConfigAgentResult;
  /** env keys we manage, for the state ledger */
  authFields?: string[];
}

export async function applyClaude(desired: ClaudeDesired, previousAuthFields?: string[]): Promise<ClaudeApplyOutcome> {
  const file = claudeSettingsPath();
  const current = (await readFileOrNull(file))?.toString("utf8") ?? null;
  const read = readSettings(current ?? "{}");
  if (typeof read === "string") return { result: failed(read) };
  const fields = chooseAuthFields(read.env, previousAuthFields);
  const patch = managedEnv(desired, fields);
  const nextEnv = { ...read.env, ...patch };
  const next = serializeJson({ ...read.json, env: nextEnv });
  if (current !== null && next === current) return { result: { agent: "claude-code", status: "unchanged", changed: false, files: [file] }, authFields: fields };
  const backup = await ensureBackup(file);
  await atomicWrite(file, Buffer.from(next, "utf8"), { mode: 0o600 });
  if ((await readFileOrNull(file))?.toString("utf8") !== next) {
    if (current !== null) await atomicWrite(file, Buffer.from(current, "utf8"), { mode: 0o600 });
    return { result: failed("read-back verification failed; previous content restored") };
  }
  return {
    result: { agent: "claude-code", status: "applied", changed: true, restartRequired: true, files: backup ? [file, backup] : [file] },
    authFields: fields,
  };
}

/** Restore managed keys to their baseline values (drop the ones we added); keep everything else. */
export async function revertClaude(managedFields: string[], options: { baselineEmpty?: boolean } = {}): Promise<ModelConfigAgentResult> {
  const file = claudeSettingsPath();
  const current = (await readFileOrNull(file))?.toString("utf8") ?? null;
  if (current === null) return { agent: "claude-code", status: "unchanged", changed: false };
  let baselineEnv: Record<string, unknown> = {};
  if (!options.baselineEmpty) {
    const backup = await readBackup(file);
    if (backup === null) return failed("no baseline backup found; refusing to guess the original settings");
    const originalRead = readSettings(backup.toString("utf8"));
    if (typeof originalRead === "string") return failed(`baseline backup is unusable: ${originalRead}`);
    baselineEnv = originalRead.env;
  }
  const currentRead = readSettings(current);
  if (typeof currentRead === "string") return failed(currentRead);

  // Strip/restore only the managed keys; everything the user added since stays.
  const env: Record<string, unknown> = { ...currentRead.env };
  for (const key of [...CLAUDE_MANAGED_KEYS, ...managedFields.filter((f) => f === AUTH_TOKEN || f === API_KEY)]) {
    if (Object.prototype.hasOwnProperty.call(baselineEnv, key)) env[key] = baselineEnv[key];
    else delete env[key];
  }
  if (Object.keys(env).length === 0) delete currentRead.json.env;
  else currentRead.json.env = env;
  if (Object.keys(currentRead.json).length === 0) {
    // Only our managed content was ever in this file; its baseline was absence.
    await fsp.rm(file, { force: true });
    return { agent: "claude-code", status: "reverted", changed: true, files: [file] };
  }
  const next = serializeJson(currentRead.json);
  if (next === current) return { agent: "claude-code", status: "unchanged", changed: false, files: [file] };
  await atomicWrite(file, Buffer.from(next, "utf8"), { mode: 0o600 });
  if ((await readFileOrNull(file))?.toString("utf8") !== next) {
    // Same rule as apply: never leave a half-written file behind.
    await atomicWrite(file, Buffer.from(current, "utf8"), { mode: 0o600 });
    return failed("read-back verification failed; previous content restored");
  }
  return { agent: "claude-code", status: "reverted", changed: true, files: [file] };
}

