/** model-config module tests (docs/model-gateway-design.zh.md §7). Every test isolates the
 *  user config trees behind CODEX_HOME / CLAUDE_HOME / PI_CODING_AGENT_DIR / AGENT_BRIDGE_MODEL_CONFIG_DIR. */
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelConfigPushMessage } from "@agent-bridge/protocol";
import { ModelConfigManager } from "../apps/bridge/src/model-config/index.js";
import { CODEX_PROVIDER } from "../apps/bridge/src/model-config/codex.js";
import { PI_PROVIDER } from "../apps/bridge/src/model-config/pi.js";

const KEY = "gateway-secret-key";

function sandbox(): { dir: string; env: NodeJS.ProcessEnv; cleanup(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-config-"));
  const env = { ...process.env };
  process.env.CODEX_HOME = path.join(dir, "codex");
  process.env.CLAUDE_HOME = path.join(dir, "claude");
  process.env.PI_CODING_AGENT_DIR = path.join(dir, "pi");
  process.env.AGENT_BRIDGE_MODEL_CONFIG_DIR = path.join(dir, "state");
  return {
    dir,
    env,
    cleanup() {
      Object.assign(process.env, { CODEX_HOME: env.CODEX_HOME, CLAUDE_HOME: env.CLAUDE_HOME, PI_CODING_AGENT_DIR: env.PI_CODING_AGENT_DIR, AGENT_BRIDGE_MODEL_CONFIG_DIR: env.AGENT_BRIDGE_MODEL_CONFIG_DIR });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function push(agents: ModelConfigPushMessage["agents"], extra: Partial<ModelConfigPushMessage> = {}): ModelConfigPushMessage {
  return { type: "model_config.push", revision: "rev-1", gatewayUrl: "http://gw.lan:8788/", gatewayKey: KEY, agents, ...extra };
}

const codexFile = (dir: string) => path.join(dir, "codex", "config.toml");
const claudeFile = (dir: string) => path.join(dir, "claude", "settings.json");
const piFile = (dir: string) => path.join(dir, "pi", "models.json");

test("codex: apply rewrites managed keys, keeps comments and foreign providers", async () => {
  const box = sandbox();
  fs.mkdirSync(path.dirname(codexFile(box.dir)), { recursive: true });
  fs.writeFileSync(codexFile(box.dir), `# my codex
model = "old-model"
model_provider = "openai"
profile = "work"

[profiles.work]
model = "old-model"

notify = ["~/hooks/notify.sh"]   # keep this comment

[model_providers.other]
base_url = "http://other/v1"
`);
  const manager = new ModelConfigManager();
  const result = await manager.handlePush(push({ "codex-cli": { model: "fast" } }));
  const codex = result.results.find((r) => r.agent === "codex-cli")!;
  assert.equal(codex.status, "applied");
  const text = fs.readFileSync(codexFile(box.dir), "utf8");
  assert.match(text, /^model = "fast"$/m);
  assert.match(text, new RegExp(`^model_provider = "${CODEX_PROVIDER}"$`, "m"));
  assert.ok(text.includes("# my codex"), "comments survive");
  assert.ok(text.includes("keep this comment"), "trailing comments survive");
  assert.ok(text.includes('[model_providers.other]'), "foreign provider survives");
  assert.ok(text.includes("notify ="), "unrelated keys survive");
  // managed table with the literal bearer header and /v1 base url, profile override synced
  assert.ok(text.includes(`base_url = "http://gw.lan:8788/v1"`));
  assert.ok(text.includes(`http_headers = { Authorization = "Bearer ${KEY}" }`));
  assert.match(text, /^\[profiles\.work\]\nmodel = "fast"$/m);
  assert.ok(!/\[profiles\.work\][^[]*model_provider/.test(text), "profile model_provider not added when absent");
  // idempotent second push
  const again = await manager.handlePush(push({ "codex-cli": { model: "fast" } }));
  assert.equal(again.results.find((r) => r.agent === "codex-cli")!.status, "unchanged");
  box.cleanup();
});

test("codex: drift is re-applied and revert keeps later user edits", async () => {
  const box = sandbox();
  fs.mkdirSync(path.dirname(codexFile(box.dir)), { recursive: true });
  const original = `model = "mine"\n\n[features]\nhash = true\n`;
  fs.writeFileSync(codexFile(box.dir), original);
  const manager = new ModelConfigManager();
  await manager.handlePush(push({ "codex-cli": { model: "fast" } }));
  // user hand-switches the model back
  fs.writeFileSync(codexFile(box.dir), fs.readFileSync(codexFile(box.dir), "utf8").replace('model = "fast"', 'model = "mine"'));
  const reapply = await manager.handlePush(push({ "codex-cli": { model: "fast" } }));
  assert.equal(reapply.results.find((r) => r.agent === "codex-cli")!.status, "applied", "drift detected by content compare");
  // user changes something unrelated, then the agent drops out of the registry
  fs.appendFileSync(codexFile(box.dir), '\n[model_providers.other]\nbase_url = "http://x/v1"\n');
  const reverted = await manager.handlePush(push({}));
  const codex = reverted.results.find((r) => r.agent === "codex-cli")!;
  assert.equal(codex.status, "reverted");
  const text = fs.readFileSync(codexFile(box.dir), "utf8");
  assert.ok(text.includes('model = "mine"'), "original top-level model restored");
  assert.ok(!text.includes("agent-bridge"), "managed provider table removed");
  assert.ok(text.includes("[model_providers.other]"), "user's later unrelated addition preserved");
  box.cleanup();
});

test("codex: invalid TOML fails without touching the file", async () => {
  const box = sandbox();
  fs.mkdirSync(path.dirname(codexFile(box.dir)), { recursive: true });
  fs.writeFileSync(codexFile(box.dir), "model = [unclosed\n");
  const manager = new ModelConfigManager();
  const result = await manager.handlePush(push({ "codex-cli": { model: "fast" } }));
  const codex = result.results.find((r) => r.agent === "codex-cli")!;
  assert.equal(codex.status, "failed");
  assert.equal(fs.readFileSync(codexFile(box.dir), "utf8"), "model = [unclosed\n");
  box.cleanup();
});

test("claude: reuses the existing auth field and leaves everything else alone", async () => {
  const box = sandbox();
  fs.mkdirSync(path.dirname(claudeFile(box.dir)), { recursive: true });
  fs.writeFileSync(claudeFile(box.dir), JSON.stringify({
    env: { ANTHROPIC_AUTH_TOKEN: "old-token", ANTHROPIC_DEFAULT_OPUS_MODEL: "opus-x" },
    permissions: { allow: ["Bash"] },
    model: "user-choice",
  }, null, 2));
  const manager = new ModelConfigManager();
  const result = await manager.handlePush(push({ "claude-code": { model: "sonnet" } }));
  assert.equal(result.results.find((r) => r.agent === "claude-code")!.status, "applied");
  const json = JSON.parse(fs.readFileSync(claudeFile(box.dir), "utf8"));
  assert.equal(json.env.ANTHROPIC_BASE_URL, "http://gw.lan:8788", "no /v1 suffix for the Claude SDK");
  assert.equal(json.env.ANTHROPIC_AUTH_TOKEN, KEY);
  assert.equal(json.env.ANTHROPIC_API_KEY, undefined, "the other auth field stays absent");
  assert.equal(json.env.ANTHROPIC_MODEL, "sonnet");
  assert.equal(json.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "opus-x");
  assert.deepEqual(json.permissions, { allow: ["Bash"] });
  assert.equal(json.model, "user-choice");
  // drop → revert restores the pre-management token
  const reverted = await manager.handlePush(push({}));
  assert.equal(reverted.results.find((r) => r.agent === "claude-code")!.status, "reverted");
  const back = JSON.parse(fs.readFileSync(claudeFile(box.dir), "utf8"));
  assert.equal(back.env.ANTHROPIC_AUTH_TOKEN, "old-token");
  assert.equal(back.env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(back.env.ANTHROPIC_MODEL, undefined);
  box.cleanup();
});

test("claude: creates settings.json when missing and prefers an existing API key field", async () => {
  const box = sandbox();
  const manager = new ModelConfigManager();
  const result = await manager.handlePush(push({ "claude-code": { model: "sonnet" } }));
  assert.equal(result.results.find((r) => r.agent === "claude-code")!.status, "applied");
  let json = JSON.parse(fs.readFileSync(claudeFile(box.dir), "utf8"));
  assert.equal(json.env.ANTHROPIC_AUTH_TOKEN, KEY, "fresh file starts the auth-token field");
  await manager.handlePush(push({}));

  fs.rmSync(claudeFile(box.dir), { force: true });
  fs.writeFileSync(claudeFile(box.dir), JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-old" } }));
  const manager2 = new ModelConfigManager();
  await manager2.handlePush(push({ "claude-code": { model: "sonnet" } }));
  json = JSON.parse(fs.readFileSync(claudeFile(box.dir), "utf8"));
  assert.equal(json.env.ANTHROPIC_API_KEY, KEY, "an existing API_KEY field is reused, no auth token added");
  assert.equal(json.env.ANTHROPIC_AUTH_TOKEN, undefined);
  await manager2.handlePush(push({}));
  assert.equal(JSON.parse(fs.readFileSync(claudeFile(box.dir), "utf8")).env.ANTHROPIC_API_KEY, "sk-old");
  box.cleanup();
});

test("claude: malformed JSON is refused without a rewrite", async () => {
  const box = sandbox();
  fs.mkdirSync(path.dirname(claudeFile(box.dir)), { recursive: true });
  fs.writeFileSync(claudeFile(box.dir), "{oops");
  const manager = new ModelConfigManager();
  const result = await manager.handlePush(push({ "claude-code": { model: "sonnet" } }));
  assert.equal(result.results.find((r) => r.agent === "claude-code")!.status, "failed");
  assert.equal(fs.readFileSync(claudeFile(box.dir), "utf8"), "{oops");
  box.cleanup();
});

test("pi: providers.agent-bridge is merged from routes and catalog, revert removes it", async () => {
  const box = sandbox();
  fs.mkdirSync(path.dirname(piFile(box.dir)), { recursive: true });
  fs.writeFileSync(piFile(box.dir), JSON.stringify({
    providers: {
      tokensapi: { baseUrl: "http://t/v1", models: [{ id: "qwen4-35b-a3b", name: "Qwen", reasoning: true, input: ["text"], contextWindow: 131072, maxTokens: 8192 }] },
    },
  }, null, 2));
  const manager = new ModelConfigManager();
  const result = await manager.handlePush(push(
    { pi: { model: "qwen4" } },
    { catalog: { qwen4: { reasoning: true, input: ["text"], contextWindow: 262144, maxTokens: 8192 }, "claude-sonnet": {} } },
  ));
  assert.equal(result.results.find((r) => r.agent === "pi")!.status, "applied");
  const json = JSON.parse(fs.readFileSync(piFile(box.dir), "utf8"));
  assert.ok(json.providers.tokensapi, "foreign providers untouched");
  const provider = json.providers[PI_PROVIDER];
  assert.equal(provider.baseUrl, "http://gw.lan:8788/v1");
  assert.equal(provider.api, "openai-completions");
  assert.equal(provider.apiKey, KEY);
  assert.deepEqual(provider.models.map((m: { id: string }) => m.id), ["qwen4", "claude-sonnet"], "catalog ids, default model deduped");
  assert.deepEqual(provider.models[0].contextWindow, 262144);
  assert.deepEqual(provider.models[1].contextWindow, 262144, "routes without metadata get the defaults");
  assert.deepEqual(manager.piDefault(), { provider: PI_PROVIDER, model: "qwen4" });
  await manager.handlePush(push({}));
  const back = JSON.parse(fs.readFileSync(piFile(box.dir), "utf8"));
  assert.equal(back.providers[PI_PROVIDER], undefined, "provider absent from the baseline is deleted");
  assert.deepEqual(back.providers.tokensapi, json.providers.tokensapi);
  assert.equal(manager.piDefault(), undefined);
  box.cleanup();
});

test("pi: same-id metadata is reused from another provider when the catalog lacks it", async () => {
  const box = sandbox();
  fs.mkdirSync(path.dirname(piFile(box.dir)), { recursive: true });
  fs.writeFileSync(piFile(box.dir), JSON.stringify({
    providers: { other: { models: [{ id: "shared", name: "S", contextWindow: 9999, maxTokens: 42 }] } },
  }));
  const manager = new ModelConfigManager();
  await manager.handlePush(push({ pi: { model: "shared" } }, { catalog: { shared: {} } }));
  const entry = JSON.parse(fs.readFileSync(piFile(box.dir), "utf8")).providers[PI_PROVIDER].models[0];
  assert.deepEqual(entry.contextWindow, 9999, "an empty catalog entry defers to the same-id entry");
  await manager.handlePush(push({ pi: { model: "shared" } }, { catalog: { otherRoute: {} } }));
  const after = JSON.parse(fs.readFileSync(piFile(box.dir), "utf8")).providers[PI_PROVIDER].models;
  const shared = after.find((m: { id: string }) => m.id === "shared");
  assert.deepEqual(shared.contextWindow, 9999, "no catalog entry at all falls back to the same-id entry");
  box.cleanup();
});

test("state and results: revision is tracked and no secret leaks into state or files list", async () => {
  const box = sandbox();
  const manager = new ModelConfigManager();
  const result = await manager.handlePush(push({ "codex-cli": { model: "fast" }, "claude-code": { model: "sonnet" }, pi: { model: "qwen4" } }));
  assert.equal(result.type, "model_config.result");
  assert.equal(result.revision, "rev-1");
  assert.deepEqual(result.results.map((r) => r.agent).sort(), ["claude-code", "codex-cli", "pi"]);
  assert.ok(result.results.every((r) => r.status === "applied"));
  const state = fs.readFileSync(path.join(box.dir, "state", "state.json"), "utf8");
  assert.ok(!state.includes(KEY), "the gateway key never enters state.json");
  for (const r of result.results) assert.ok(!r.files?.some((f) => f.includes(KEY)));
  assert.ok(fs.existsSync(codexFile(box.dir) + ".agent-bridge.bak") === false, "created files get no backup");
  // a fresh manager (process restart) still reports the pi default from disk state
  assert.deepEqual(new ModelConfigManager().piDefault(), { provider: PI_PROVIDER, model: "qwen4" });
  box.cleanup();
});

test("restore(): CLI path reverts every managed agent and survives a missing backup", async () => {
  const box = sandbox();
  fs.mkdirSync(path.dirname(codexFile(box.dir)), { recursive: true });
  fs.writeFileSync(codexFile(box.dir), 'model = "plain"\n');
  const manager = new ModelConfigManager();
  await manager.handlePush(push({ "codex-cli": { model: "fast" }, "claude-code": { model: "sonnet" } }));
  fs.rmSync(codexFile(box.dir) + ".agent-bridge.bak");
  const results = await manager.restore();
  const codex = results.find((r) => r.agent === "codex-cli")!;
  assert.equal(codex.status, "failed", "no backup = refuse to guess");
  assert.match(fs.readFileSync(codexFile(box.dir), "utf8"), /agent-bridge/, "file left intact on refusal");
  // claude's file was created by us (baseline “absent”) → revert deletes it
  assert.equal(results.find((r) => r.agent === "claude-code")!.status, "reverted");
  assert.equal(fs.existsSync(claudeFile(box.dir)), false);
  box.cleanup();
});
