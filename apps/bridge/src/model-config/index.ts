/**
 * model-config dispatch (docs/model-gateway-design.zh.md §7): serialised handling of
 * `model_config.push`, per-agent apply/revert against the state ledger, and the Pi runtime default.
 */
import fs from "node:fs";
import type { ModelConfigAgent, ModelConfigAgentResult, ModelConfigPushMessage, ModelConfigResultMessage } from "@agent-bridge/protocol";
import { codexConfigPath, claudeSettingsPath, piModelsPath } from "./paths.js";
import { StateStore, type AgentState } from "./state.js";
import { applyCodex, CODEX_PROVIDER, revertCodex } from "./codex.js";
import { applyClaude, revertClaude } from "./claude.js";
import { applyPi, revertPi, PI_PROVIDER } from "./pi.js";

export const MODEL_CONFIG_AGENTS: readonly ModelConfigAgent[] = ["codex-cli", "claude-code", "pi"];

interface Logger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}

export interface ModelConfigOptions {
  log?: Logger;
  /** Called after every handled push with the new Pi runtime default (null = adapter defaults). */
  onPiDefault?: (defaultModel: { provider: string; model: string } | null) => void;
}

function targetFile(agent: ModelConfigAgent): string {
  if (agent === "codex-cli") return codexConfigPath();
  if (agent === "claude-code") return claudeSettingsPath();
  return piModelsPath();
}

export class ModelConfigManager {
  private readonly state = new StateStore();
  private readonly log: Logger;
  /** Serialise pushes: two interleaved rewrite cycles could tear a file. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ModelConfigOptions = {}) {
    this.log = options.log ?? { info: () => {}, warn: () => {} };
  }

  /** Runtime default for freshly launched Pi sessions while the gateway manages Pi (design §7.4). */
  piDefault(): { provider: string; model: string } | undefined {
    const record = this.state.get("pi");
    if (record?.mode === "managed" && record.model) return { provider: PI_PROVIDER, model: record.model };
    return undefined;
  }

  /** Managed Codex provider/model used to override persisted thread metadata on resume. */
  codexDefault(): { provider: string; model: string } | undefined {
    const record = this.state.get("codex-cli");
    if (record?.mode === "managed" && record.model) return { provider: CODEX_PROVIDER, model: record.model };
    return undefined;
  }

  handlePush(push: ModelConfigPushMessage): Promise<ModelConfigResultMessage> {
    const run = this.queue.then(() => this.process(push));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async process(push: ModelConfigPushMessage): Promise<ModelConfigResultMessage> {
    const results: ModelConfigAgentResult[] = [];
    if (!push.gatewayUrl || !push.gatewayKey) {
      for (const agent of MODEL_CONFIG_AGENTS) results.push({ agent, status: "failed", error: "push carries no gateway URL or key" });
      return { type: "model_config.result", revision: push.revision, at: Date.now(), results };
    }
    for (const agent of MODEL_CONFIG_AGENTS) {
      try {
        results.push(await this.processAgent(agent, push));
      } catch (error) {
        results.push({ agent, status: "failed", error: error instanceof Error ? error.message : String(error) });
      }
    }
    this.options.onPiDefault?.(this.piDefault() ?? null);
    return { type: "model_config.result", revision: push.revision, at: Date.now(), results };
  }

  private async processAgent(agent: ModelConfigAgent, push: ModelConfigPushMessage): Promise<ModelConfigAgentResult> {
    const desired = push.agents[agent];
    const previous = this.state.get(agent);
    if (!desired) {
      if (!previous || previous.mode === "reverted") return { agent, status: "unchanged", changed: false };
      const result = await this.revertAgent(agent, previous);
      if (result.status !== "failed") {
        await this.state.set(agent, { ...previous, mode: "reverted", revision: push.revision, appliedAt: Date.now() });
      }
      return result;
    }

    const file = targetFile(agent);
    // Baseline “file existed when we first touched it” is judged at apply time, fresh after a revert.
    const existed = fs.existsSync(file);
    const baselineExisted = previous?.mode === "managed" ? previous.existed : existed;
    const env = { model: desired.model, gatewayUrl: push.gatewayUrl.replace(/\/+$/, ""), gatewayKey: push.gatewayKey };
    let result: ModelConfigAgentResult;
    let authFields: string[] | undefined;
    if (agent === "codex-cli") {
      result = await applyCodex({ ...env, modelIds: push.models ?? [], catalog: push.catalog, baselineEmpty: !baselineExisted });
    } else if (agent === "claude-code") {
      const outcome = await applyClaude(env, previous?.mode === "managed" ? previous.authFields : undefined);
      result = outcome.result;
      authFields = outcome.authFields;
    } else {
      result = await applyPi({ ...env, modelIds: [...(push.models ?? []), ...Object.keys(push.catalog ?? {})], catalog: push.catalog });
    }
    if (result.status !== "failed") {
      const record: AgentState = {
        file,
        backup: result.files?.find((f) => f.endsWith(".agent-bridge.bak")) ?? previous?.backup,
        existed: baselineExisted,
        revision: push.revision,
        appliedAt: Date.now(),
        mode: "managed",
        model: env.model,
        ...(authFields ? { authFields } : {}),
      };
      await this.state.set(agent, record);
    }
    return result;
  }

  private async revertAgent(agent: ModelConfigAgent, previous: AgentState): Promise<ModelConfigAgentResult> {
    const baselineEmpty = previous.existed === false;
    if (agent === "codex-cli") return await revertCodex({ baselineEmpty });
    if (agent === "claude-code") return await revertClaude(previous.authFields ?? [], { baselineEmpty });
    return await revertPi({ baselineEmpty });
  }

  /** Local CLI restore: revert every agent we currently manage (or just the named subset). */
  async restore(agents?: ModelConfigAgent[]): Promise<ModelConfigAgentResult[]> {
    const results: ModelConfigAgentResult[] = [];
    for (const agent of MODEL_CONFIG_AGENTS) {
      if (agents && !agents.includes(agent)) continue;
      const record = this.state.get(agent);
      if (!record || record.mode === "reverted") { results.push({ agent, status: "unchanged", changed: false }); continue; }
      const result = await this.revertAgent(agent, record);
      if (result.status !== "failed") {
        await this.state.set(agent, { ...record, mode: "reverted", appliedAt: Date.now() });
      }
      results.push(result);
    }
    this.options.onPiDefault?.(this.piDefault() ?? null);
    this.log.info({ results }, "model-config restore finished");
    return results;
  }
}
