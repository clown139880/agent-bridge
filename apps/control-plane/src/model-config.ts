/**
 * Control Plane side of the central model gateway (docs/model-gateway-design.zh.md §6):
 * reads the same registry file as the gateway, computes the desired per-agent config, and
 * pushes it to online Bridges that advertise the `model-config` feature. Results are kept
 * in memory only (never the gateway key), with a slow resend for pending or failed ones.
 */
import { readFileSync } from "node:fs";
import pino from "pino";
import { watchRegistryFile, type ModelRegistry, type RegistryWatcher } from "@agent-bridge/model-registry";
import { MODEL_CONFIG_FEATURE, type BridgeToControlMessage, type ModelConfigAgent, type ModelConfigAgentResult, type ModelConfigPushMessage, type ModelConfigResultMessage } from "@agent-bridge/protocol";
import type { BridgeRegistry } from "./bridge-registry.js";

const log = pino({ name: "control-plane-model-config" });

export interface ModelConfigServiceOptions {
  /** Same file the gateway reads; push stays off while it is missing or invalid. */
  registryPath: string;
  gatewayUrl: string;
  /** Local gateway key; the file wins when both are given. */
  key?: string;
  keyFile?: string;
}

interface PendingPush {
  revision: string;
  pushedAt: number;
  confirmed: boolean;
  failed: boolean;
  lastPushAt: number;
}

interface MachineResult {
  revision: string;
  at: number;
  results: ModelConfigAgentResult[];
}

const PENDING_TIMEOUT_MS = 30_000;
const RETRY_INTERVAL_MS = 60_000;

export class ModelConfigService {
  private watcher: RegistryWatcher | undefined;
  private readonly pending = new Map<string, PendingPush>();
  private readonly latestResults = new Map<string, MachineResult>();
  private retryTimer: NodeJS.Timeout | undefined;
  private gatewayUrl: string;

  constructor(private readonly registry: BridgeRegistry, private readonly options: ModelConfigServiceOptions) {
    this.gatewayUrl = options.gatewayUrl.replace(/\/+$/, "");
  }

  /** Latest per-machine results (memory only, for operators and tests); the key is never stored. */
  status(): Array<{ machineId: string } & MachineResult> {
    return [...this.latestResults.entries()].map(([machineId, result]) => ({ machineId, ...result }));
  }

  start(): void {
    if (this.watcher) return;
    this.watcher = watchRegistryFile(this.options.registryPath, {
      onChange: (registry, revision) => {
        log.info({ revision }, "model registry loaded for config push");
        this.pushAll(registry, revision);
      },
      onError: (error) => log.error({ error: String(error) }, "model registry invalid; config push paused"),
    });
    this.retryTimer = setInterval(() => this.retryPending(), RETRY_INTERVAL_MS);
    this.retryTimer.unref();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = undefined;
    clearInterval(this.retryTimer);
  }

  /** A Bridge finished registering: offer the current desired state when it supports it. */
  bridgeRegistered(machineId: string, features: string[] | undefined): void {
    if (!features?.includes(MODEL_CONFIG_FEATURE)) return;
    const current = this.watcher?.current();
    if (current) this.push(machineId, current.registry, current.revision);
  }

  private pushAll(registry: ModelRegistry, revision: string): void {
    for (const bridge of this.registry.connections.values()) {
      if (bridge.features?.includes(MODEL_CONFIG_FEATURE)) this.push(bridge.machineId, registry, revision);
    }
  }

  private push(machineId: string, registry: ModelRegistry, revision: string): void {
    const gatewayKey = this.gatewayKey();
    if (!gatewayKey) return; // without the gateway key there is nothing to configure
    const message = this.buildPush(registry, revision, gatewayKey);
    if (!this.registry.send(machineId, message)) return;
    const now = Date.now();
    const existing = this.pending.get(machineId);
    const same = existing && existing.revision === revision;
    this.pending.set(machineId, {
      revision,
      pushedAt: same ? existing!.pushedAt : now,
      confirmed: false,
      failed: same ? existing!.failed : false,
      lastPushAt: now,
    });
    log.info({ machineId, revision, agents: Object.keys(message.agents) }, "model config pushed");
  }

  handleResult(machineId: string, message: ModelConfigResultMessage): void {
    const current = this.watcher?.current();
    if (!current || message.revision !== current.revision) {
      log.warn({ machineId, revision: message.revision, current: current?.revision }, "ignoring model config result for a stale revision");
      return;
    }
    this.latestResults.set(machineId, { revision: message.revision, at: message.at, results: message.results });
    const pending = this.pending.get(machineId);
    if (pending?.revision === message.revision) {
      pending.confirmed = true;
      pending.failed = message.results.some((result) => result.status === "failed");
    }
    const summary = message.results.map((result) => `${result.agent}=${result.status}`).join(" ");
    log.info({ machineId, revision: message.revision, summary }, "model config result");
    for (const result of message.results) {
      if (result.status === "failed") log.warn({ machineId, agent: result.agent, error: result.error }, "model config apply failed");
    }
  }

  private retryPending(): void {
    const current = this.watcher?.current();
    if (!current) return;
    const now = Date.now();
    for (const [machineId, state] of this.pending) {
      if (!this.supports(machineId)) continue;
      const stale = !state.confirmed && now - state.pushedAt > PENDING_TIMEOUT_MS;
      const failedRetry = state.confirmed && state.failed && now - state.lastPushAt > RETRY_INTERVAL_MS;
      if (stale || failedRetry) this.push(machineId, current.registry, current.revision);
    }
  }

  private supports(machineId: string): boolean {
    return [...this.registry.connections.values()].some((bridge) => bridge.machineId === machineId && bridge.features?.includes(MODEL_CONFIG_FEATURE));
  }

  private buildPush(registry: ModelRegistry, revision: string, gatewayKey: string): ModelConfigPushMessage {
    const message: ModelConfigPushMessage = {
      type: "model_config.push",
      revision,
      gatewayUrl: this.gatewayUrl,
      gatewayKey,
      agents: desiredAgents(registry),
      models: Object.keys(registry.routes).sort(),
    };
    const catalog = registry.catalog;
    if (catalog && Object.keys(catalog).length > 0) message.catalog = catalog;
    return message;
  }

  private gatewayKey(): string | undefined {
    if (this.options.keyFile) {
      try {
        const key = readFileSync(this.options.keyFile, "utf8").trim();
        if (key) return key;
        log.warn("MODEL_GATEWAY_KEY_FILE is empty; model config push is off");
        return undefined;
      } catch (error) {
        log.warn({ error: String(error) }, "cannot read MODEL_GATEWAY_KEY_FILE; model config push is off");
        return undefined;
      }
    }
    return this.options.key;
  }
}

const AGENT_KEYS = ["codex-cli", "claude-code", "pi"] as const;

/** registry.agents maps by agent key; an agent key with no model entry is not enabled. */
export function desiredAgents(registry: ModelRegistry): Partial<Record<ModelConfigAgent, { model: string }>> {
  const desired: Partial<Record<ModelConfigAgent, { model: string }>> = {};
  const agents = registry.agents as Partial<Record<string, { model?: string }>> | undefined;
  if (!agents) return desired;
  for (const key of AGENT_KEYS) {
    const model = agents[key]?.model;
    if (model) desired[key satisfies ModelConfigAgent] = { model };
  }
  return desired;
}
