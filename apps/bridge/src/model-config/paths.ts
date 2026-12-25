/** Target paths for the model-config module (docs/model-gateway-design.zh.md §7.1). */
import os from "node:os";
import path from "node:path";

export function codexConfigPath(): string {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "config.toml");
}

export function claudeSettingsPath(): string {
  // Same resolution as the Claude adapter's `claudeHome`, so tests can isolate with CLAUDE_HOME.
  return path.join(process.env.CLAUDE_HOME || path.join(os.homedir(), ".claude"), "settings.json");
}

export function piModelsPath(): string {
  const dir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  return path.join(dir, "models.json");
}

/** Bridge-owned state directory (never inside a user config file). */
export function modelConfigDir(): string {
  return process.env.AGENT_BRIDGE_MODEL_CONFIG_DIR || path.join(os.homedir(), ".agent-bridge", "model-config");
}

/** Generated Codex model catalog for gateway-managed models (standard function tools, no code-mode-only). */
export function codexCompatCatalogPath(): string {
  return path.join(modelConfigDir(), "codex-model-catalog.json");
}

export function statePath(): string {
  return path.join(modelConfigDir(), "state.json");
}

/** Baseline backup next to the target file, created once before the first managed change (§7.1). */
export function backupPath(target: string): string {
  return `${target}.agent-bridge.bak`;
}
