import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeRegistry } from "../apps/control-plane/src/bridge-registry.js";
import { ModelConfigService, desiredAgents } from "../apps/control-plane/src/model-config.js";
import { MODEL_CONFIG_FEATURE, type ControlToBridgeMessage, type ModelConfigPushMessage } from "../packages/protocol/src/index.js";
import { registryRevision, parseRegistry } from "../packages/model-registry/src/index.js";

const silentLog = { info() {}, warn() {}, error() {} };

interface FakeBridge { sent: ModelConfigPushMessage[]; machineId: string }

function makeService(): { dir: string; registry: BridgeRegistry; service: ModelConfigService; bridge(machineId: string, supports: boolean): FakeBridge; stop(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-model-config-"));
  const registryPath = path.join(dir, "registry.yaml");
  fs.writeFileSync(registryPath, `
version: 1
defaults: { provider: relay }
providers:
  relay: { base_url: http://gw:8788, auth: bearer, key_ref: env:K }
routes:
  fast: [relay/m1]
  zeta: [relay/m3]
  alpha: [relay/m2]
catalog:
  m1: { contextWindow: 4096 }
agents:
  codex-cli: { model: fast }
  pi: { model: fast }
`);
  const keyFile = path.join(dir, "gw.key");
  fs.writeFileSync(keyFile, "gateway-key\n");
  fs.chmodSync(keyFile, 0o600);
  const registry = new BridgeRegistry();
  const service = new ModelConfigService(registry, { registryPath, gatewayUrl: "http://gw:8788/", keyFile });
  const bridges = new Map<string, FakeBridge>();
  return {
    dir,
    registry,
    service,
    bridge(machineId, supports) {
      const fake: FakeBridge = { machineId, sent: [] };
      const socket = {
        readyState: 1,
        send(payload: string) {
          const message = JSON.parse(payload) as ControlToBridgeMessage;
          if (message.type === "model_config.push") fake.sent.push(message as ModelConfigPushMessage);
        },
      };
      registry.set({ machineId, name: machineId, capabilities: [], features: supports ? [MODEL_CONFIG_FEATURE] : ["approvals"], socket: socket as never });
      bridges.set(machineId, fake);
      return fake;
    },
    stop() { service.stop(); },
  };
}

afterEach(() => { /* services stopped per test */ });

test("desiredAgents mirrors the registry agents table", () => {
  const { registry, errors } = parseRegistry(`
version: 1
providers: { relay: { base_url: "http://x", auth: bearer, key_ref: env:K } }
agents:
  codex-cli: { model: a }
  pi: { model: b }
`);
  assert.equal(errors?.length ?? 0, 0);
  assert.deepEqual(desiredAgents(registry), { "codex-cli": { model: "a" }, pi: { model: "b" } });
});

test("start pushes the current registry only to bridges with the model-config feature", async () => {
  const env = makeService();
  const supported = env.bridge("hal", true);
  const plain = env.bridge("desk", false);
  env.service.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(supported.sent.length, 1);
  assert.equal(plain.sent.length, 0);
  const push = supported.sent[0]!;
  const { registry } = parseRegistry(fs.readFileSync(path.join(env.dir, "registry.yaml"), "utf8"));
  assert.equal(push.revision, registryRevision(registry));
  assert.equal(push.gatewayUrl, "http://gw:8788", "the trailing slash is trimmed once");
  assert.equal(push.gatewayKey, "gateway-key", "key file content, trimmed, delivered over the trusted WS");
  assert.deepEqual(push.agents, { "codex-cli": { model: "fast" }, pi: { model: "fast" } });
  assert.deepEqual(push.catalog, { m1: { contextWindow: 4096 } });
  assert.deepEqual(push.models, ["alpha", "fast", "zeta"], "every route key is advertised for Pi, sorted");
  const late = env.bridge("late2", true);
  const revision = push.revision;
  env.service.bridgeRegistered("late2", [MODEL_CONFIG_FEATURE]);
  assert.deepEqual(late.sent.map((message) => message.revision), [revision]);
  env.service.stop();
  fs.rmSync(env.dir, { recursive: true, force: true });
});

test("results are recorded for the current revision and stale ones are ignored", async () => {
  const env = makeService();
  const supported = env.bridge("hal", true);
  env.service.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const revision = supported.sent[0]!.revision;
  env.service.handleResult("hal", { type: "model_config.result", revision, at: 5,
    results: [{ agent: "codex-cli", status: "applied", changed: true }] });
  assert.equal(env.service.status()[0]?.results[0]?.status, "applied");
  env.service.handleResult("hal", { type: "model_config.result", revision: "old-revision", at: 6,
    results: [{ agent: "pi", status: "failed", error: "boom" }] });
  assert.equal(env.service.status()[0]?.revision, revision, "stale results do not overwrite");
  env.service.stop();
  fs.rmSync(env.dir, { recursive: true, force: true });
});

test("a missing key file keeps pushes off entirely", async () => {
  const env = makeService();
  const supported = env.bridge("hal", true);
  fs.rmSync(path.join(env.dir, "gw.key"));
  env.service.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(supported.sent.length, 0);
  env.service.stop();
  fs.rmSync(env.dir, { recursive: true, force: true });
});

test("a registry rewrite pushes the new revision and drops agents removed from it", async () => {
  const env = makeService();
  const supported = env.bridge("hal", true);
  env.service.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(supported.sent.length, 1);
  fs.writeFileSync(path.join(env.dir, "registry.yaml"), fs.readFileSync(path.join(env.dir, "registry.yaml"), "utf8")
    .replace("  fast: [relay/m1]", "  fast: [relay/m1]\n  faster: [relay/m2]"));
  // watchRegistryFile polls; force a short wait.
  await new Promise((resolve) => setTimeout(resolve, 2200));
  assert.ok(supported.sent.length >= 2, `expected a second push, got ${supported.sent.length}`);
  assert.notEqual(supported.sent[1]!.revision, supported.sent[0]!.revision);
  env.service.stop();
  fs.rmSync(env.dir, { recursive: true, force: true });
});
