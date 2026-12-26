import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { beforeEach, afterEach } from "node:test";
import { PiAdapter } from "../apps/bridge/src/pi/pi-adapter.js";
import type { BridgeToControlMessage } from "../packages/protocol/src/index.js";

const MOCK_PI = fileURLToPath(new URL("./fixtures/mock-pi.mjs", import.meta.url));
const MODELS = [
  { provider: "mock", id: "model-a", name: "Model A", reasoning: true },
  { provider: "mock", id: "model-b", name: "Model B", reasoning: false },
];

let logPath: string;
let emitMessages: BridgeToControlMessage[];
const adapters: PiAdapter[] = [];

beforeEach(() => {
  logPath = join(tmpdir(), `mock-pi-${Date.now()}-${Math.random().toString(16).slice(2)}.log`);
  emitMessages = [];
  process.env.PI_MOCK_LOG = logPath;
  process.env.PI_MOCK_MODELS = JSON.stringify(MODELS);
});
afterEach(() => {
  for (const adapter of adapters.splice(0)) adapter.stop();
  rmSync(logPath, { force: true });
  delete process.env.PI_MOCK_LOG;
  delete process.env.PI_MOCK_MODELS;
  delete process.env.PI_MOCK_ERROR;
  delete process.env.PI_MOCK_MISSING_SESSION;
});

function makeAdapter(model?: string): PiAdapter {
  const adapter = new PiAdapter(
    { command: MOCK_PI, provider: "mock", model, sessionDir: tmpdir(), allowedRoots: [tmpdir()] },
    (m) => emitMessages.push(m),
  );
  adapters.push(adapter);
  return adapter;
}

function readCommands(): Array<Record<string, unknown>> {
  return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

async function waitFor(predicate: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("models() surfaces the pi available-model catalog from get_available_models", async () => {
  const adapter = makeAdapter();
  const models = await adapter.models();
  assert.equal(models.length, 2);
  assert.deepEqual(models.map((m) => m.id), ["mock/model-a", "mock/model-b"]);
  assert.equal(models[0].displayName, "Model A");
  assert.equal(models[0].defaultReasoningEffort, "medium");
  assert.equal(models[1].supportedReasoningEfforts, undefined);
});

test("submitTurnAction switches model mid-session when a different model is supplied", async () => {
  const adapter = makeAdapter("model-a");
  const sessionId = await adapter.startSession("run-1", tmpdir());
  await adapter.submitTurnAction("turn-2", sessionId, "continue", "start_turn", undefined, "mock/model-b");
  await waitFor(() => emitMessages.some((m) => m.type === "agent.completed"));
  const setModel = readCommands().find((c) => c.type === "set_model");
  assert.ok(setModel, "expected a set_model command");
  assert.equal(setModel.provider, "mock");
  assert.equal(setModel.modelId, "model-b");
});

test("submitTurnAction does not send set_model when the model is unchanged", async () => {
  const adapter = makeAdapter("model-a");
  const sessionId = await adapter.startSession("run-1", tmpdir());
  await adapter.submitTurnAction("turn-2", sessionId, "continue", "start_turn", undefined, "model-a");
  await waitFor(() => emitMessages.some((m) => m.type === "agent.completed"));
  assert.ok(!readCommands().some((c) => c.type === "set_model"));
});

test("the same model id under another provider is a switch, not unchanged", async () => {
  const adapter = makeAdapter("model-a");
  const sessionId = await adapter.startSession("run-1", tmpdir());
  await adapter.submitTurnAction("turn-2", sessionId, "continue", "start_turn", undefined, "other/model-a");
  await waitFor(() => emitMessages.some((m) => m.type === "agent.completed"));
  const setModel = readCommands().find((c) => c.type === "set_model");
  assert.equal(setModel?.provider, "other");
  assert.equal(setModel?.modelId, "model-a");
});

test("a resumed session with no requested model lets pi restore the model its session last used", async () => {
  const adapter = makeAdapter("model-a");
  await adapter.startSession("run-2", tmpdir(), undefined, { sessionId: "pi-public", nativeSessionId: "01a0f3d5-73e7-7749-aca6-5582af00e732" });
  const launch = readCommands().find((c) => c.type === "launch") as Record<string, unknown>;
  assert.equal(launch.provider, "", "no --provider: the configured default would override the session's own model");
  assert.equal(launch.model, "");
  await adapter.resumeSession("pi-asked", tmpdir(), "01a0f3d5-73e7-7749-aca6-5582af00e733", "mock/model-b");
  const asked = readCommands().filter((c) => c.type === "launch")[1] as Record<string, unknown>;
  assert.deepEqual([asked.provider, asked.model], ["mock", "model-b"], "a requested model still goes on the command line");
});

test("a resumed session uses the managed gateway default instead of restoring an old provider", async () => {
  const adapter = new PiAdapter(
    { command: MOCK_PI, provider: "mock", model: "model-a", sessionDir: tmpdir(), allowedRoots: [tmpdir()],
      modelConfigDefault: () => ({ provider: "agent-bridge", model: "deepseek-v4.1-flash" }) },
    (m) => emitMessages.push(m),
  );
  adapters.push(adapter);
  await adapter.resumeSession("pi-old", tmpdir(), "01a0f3d5-73e7-7749-aca6-5582af00e733");
  const launch = readCommands().find((c) => c.type === "launch") as Record<string, unknown>;
  assert.deepEqual([launch.provider, launch.model], ["agent-bridge", "deepseek-v4.1-flash"]);
  assert.equal(launch.session, "01a0f3d5-73e7-7749-aca6-5582af00e733");
});

test("every pi launch loads the attribution extension, even without MCP config", async () => {
  const adapter = makeAdapter("model-a");
  await adapter.startSession("run-attr", tmpdir());
  const launch = readCommands().find((c) => c.type === "launch") as { extensions?: string[] } | undefined;
  assert.ok(launch, "expected a launch record");
  assert.ok(Array.isArray(launch.extensions), "the mock pi records --extension flags");
  assert.ok(launch.extensions.some((path) => path.endsWith("agent-bridge-attribution.ts")),
    "session attribution is loaded unconditionally");
  assert.ok(!launch.extensions.some((path) => path.endsWith("agent-bridge-mcp.ts")),
    "the MCP extension still needs its control URL/token");
});

test("startSession with a model launches pi and records the session", async () => {
  const adapter = makeAdapter();
  const sessionId = await adapter.startSession("run-1", tmpdir(), undefined, undefined, "mock/model-b");
  assert.ok(sessionId.startsWith("pi-"));
  assert.equal(emitMessages.filter((m) => m.type === "session.discovered").length, 1);
  assert.equal(adapter.stateSnapshot().sessions.length, 1);
});

test("startSession with a provider-qualified model uses the prefix as the launch provider", async () => {
  const adapter = makeAdapter("model-a");
  await adapter.startSession("run-1", tmpdir(), undefined, undefined, "other/model-x");
  const launch = readCommands().find((c) => c.type === "launch") as Record<string, unknown>;
  assert.ok(launch, "expected a launch record");
  assert.equal(launch.provider, "other");
  assert.equal(launch.model, "model-x");
});

test("startSession with a bare model keeps the adapter-configured provider", async () => {
  const adapter = makeAdapter("model-a");
  const sessionId = await adapter.startSession("run-1", tmpdir(), undefined, undefined, "model-a");
  assert.ok(sessionId.startsWith("pi-"));
  const launch = readCommands().find((c) => c.type === "launch") as Record<string, unknown>;
  assert.equal(launch.provider, "mock");
  assert.equal(launch.model, "model-a");
});

test("a settled turn whose final assistant message errored is reported as failed", async () => {
  process.env.PI_MOCK_ERROR = "503 model_not_found: no channel for modeldeck/qwen3.8-27b";
  const adapter = makeAdapter("model-a");
  const sessionId = await adapter.startSession("run-1", tmpdir());
  await adapter.submitTurnAction("turn-2", sessionId, "continue", "start_turn");
  await waitFor(() => emitMessages.some((m) => m.type === "agent.failed"));
  const failed = emitMessages.find((m) => m.type === "agent.failed") as { summary: string };
  assert.ok(failed, "expected an agent.failed event");
  assert.equal(failed.summary, "503 model_not_found: no channel for modeldeck/qwen3.8-27b");
  assert.ok(!emitMessages.some((m) => m.type === "agent.completed"), "must not report completed on an errored settle");
});

test("a settled turn with a clean assistant stopReason is reported as completed", async () => {
  const adapter = makeAdapter("model-a");
  const sessionId = await adapter.startSession("run-1", tmpdir());
  await adapter.submitTurnAction("turn-2", sessionId, "continue", "start_turn");
  await waitFor(() => emitMessages.some((m) => m.type === "agent.completed"));
  assert.ok(!emitMessages.some((m) => m.type === "agent.failed"));
});

const PI_UUID = "01a0f3d5-73e7-7749-aca6-5582af00e732";

test("resuming a pi session passes pi its own uuid and keeps reporting under the public id", async () => {
  const adapter = makeAdapter();
  const sessionId = await adapter.startSession("run-2", tmpdir(), undefined,
    { sessionId: "pi-public", nativeSessionId: PI_UUID });
  assert.equal(sessionId, "pi-public");
  const launch = readCommands().find((c) => c.type === "launch") as Record<string, unknown>;
  assert.equal(launch.session, PI_UUID);
  const discovered = emitMessages.find((m) => m.type === "session.discovered");
  assert.equal(discovered?.type === "session.discovered" ? discovered.nativeSessionId : "", PI_UUID);
});

test("a pi public id is never handed to pi as the session to resume", async () => {
  const adapter = makeAdapter();
  await adapter.startSession("run-2", tmpdir(), undefined, { sessionId: "pi-public", nativeSessionId: "pi-public" });
  await adapter.resumeSession("pi-other", tmpdir(), "pi-other");
  const launches = readCommands().filter((c) => c.type === "launch");
  assert.deepEqual(launches.map((launch) => launch.session), [undefined, undefined]);
});

test("a pi session that cannot be resumed fails the launch at once with pi's own reason", async () => {
  process.env.PI_MOCK_MISSING_SESSION = PI_UUID;
  const adapter = makeAdapter();
  const started = Date.now();
  await assert.rejects(adapter.startSession("run-2", tmpdir(), "continue", { sessionId: "pi-public", nativeSessionId: PI_UUID }),
    /No session found matching/);
  assert.ok(Date.now() - started < 5_000, "must not wait out the init timeout");
  assert.equal(adapter.stateSnapshot().sessions.length, 0);
});
