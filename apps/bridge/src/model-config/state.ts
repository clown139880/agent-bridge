/** Bridge-side apply state (`state.json`), per docs/model-gateway-design.zh.md §7.1.
 *  Records file/backup paths and the revision applied — never the gateway key or config values. */
import fs from "node:fs";
import path from "node:path";
import type { ModelConfigAgent } from "@agent-bridge/protocol";
import { parseJson, serializeJson, atomicWrite } from "./fsx.js";
import { statePath } from "./paths.js";

export interface AgentState {
  file: string;
  /** Baseline backup path; absent when the file did not exist before we managed it. */
  backup?: string;
  /** Whether the file existed when we first managed it. */
  existed: boolean;
  revision: string;
  appliedAt: number;
  mode: "managed" | "reverted";
  /** Model applied (used for the Pi runtime default; informational elsewhere). */
  model?: string;
  /** Claude: env keys carrying the gateway token, chosen at first apply. */
  authFields?: string[];
}

export interface ModelConfigState {
  version: 1;
  agents: Partial<Record<ModelConfigAgent, AgentState>>;
}

export function emptyState(): ModelConfigState {
  return { version: 1, agents: {} };
}

/** Loads state.json; a corrupt file is preserved as .corrupt-<ts> and treated as empty. */
export function loadState(): ModelConfigState {
  const file = statePath();
  let raw: string;
  try { raw = fs.readFileSync(file, "utf8"); } catch { return emptyState(); }
  const parsed = parseJson(raw) as ModelConfigState | undefined;
  if (!parsed || parsed.version !== 1 || typeof parsed.agents !== "object" || parsed.agents === null) {
    try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch { /* keep it in place */ }
    return emptyState();
  }
  return parsed;
}

export class StateStore {
  private state: ModelConfigState;
  constructor(private readonly save = statePath()) {
    this.state = loadState();
  }

  get agents(): Partial<Record<ModelConfigAgent, AgentState>> {
    return this.state.agents;
  }

  get(agent: ModelConfigAgent): AgentState | undefined {
    return this.state.agents[agent];
  }

  async set(agent: ModelConfigAgent, value: AgentState): Promise<void> {
    this.state.agents[agent] = value;
    await this.flush();
  }

  private async flush(): Promise<void> {
    await atomicWrite(this.save, serializeJson(this.state), { mode: 0o600 });
  }
}
