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


test("codex: compat catalog maps route capabilities, disables undeclared services, and restores baseline catalog path", async () => {
  const box = sandbox();
  fs.mkdirSync(path.dirname(codexFile(box.dir)), { recursive: true });
  fs.writeFileSync(codexFile(box.dir), 'model = "mine"\nmodel_provider = "openai"\nmodel_catalog_json = "/custom/user-catalog.json"\n');
  const manager = new ModelConfigManager();
  const routes = ["fast", "backup", "text-default"];
  const catalogPatch = {
    fast: { reasoning: true, input: ["text", "image"], contextWindow: 100000, maxTokens: 8000 },
    backup: { reasoning: false, input: ["text"], contextWindow: 64000, maxTokens: 4096 },
    "catalog-only": { contextWindow: 4096 },
  };
  const result = await manager.handlePush(push({ "codex-cli": { model: "fast" } }, { models: routes, catalog: catalogPatch }));
  assert.equal(result.results.find((r) => r.agent === "codex-cli")!.status, "applied");
  const catalogFile = path.join(box.dir, "state", "codex-model-catalog.json");
  assert.equal(fs.statSync(catalogFile).mode & 0o777, 0o600, "catalog is private like other managed files");
  const catalog = JSON.parse(fs.readFileSync(catalogFile, "utf8"));
  assert.deepEqual(catalog.models.map((m: any) => m.slug), ["fast", "backup", "text-default"], "route ids only, with the default first");
  const fast = catalog.models.find((m: any) => m.slug === "fast");
  assert.equal(fast.context_window, 100000);
  assert.equal(fast.max_context_window, 100000);
  assert.deepEqual(fast.input_modalities, ["text", "image"]);
  assert.equal(fast.default_reasoning_level, "medium");
  assert.deepEqual(fast.supported_reasoning_levels.map((level: any) => level.effort), ["low", "medium", "high", "max"]);
  const backup = catalog.models.find((m: any) => m.slug === "backup");
  assert.equal(backup.context_window, 64000);
  assert.deepEqual(backup.input_modalities, ["text"]);
  assert.equal(backup.default_reasoning_level, "none");
  assert.deepEqual(backup.supported_reasoning_levels, []);
  const defaults = catalog.models.find((m: any) => m.slug === "text-default");
  assert.equal(defaults.context_window, 262144);
  assert.deepEqual(defaults.input_modalities, ["text"]);
  for (const model of catalog.models) {
    assert.equal("tool_mode" in model, false, "no code-mode-only tool restriction");
    assert.equal("apply_patch_tool_type" in model, false, "no freeform grammar patch tool");
    assert.equal(model.supports_search_tool, false, "registry metadata does not declare search support");
    assert.deepEqual(model.additional_speed_tiers, []);
    assert.deepEqual(model.service_tiers, []);
    assert.match(model.base_instructions, /exec_command/);
    assert.match(model.base_instructions, /apply_patch/);
    assert.match(model.base_instructions, /sandbox and approval/);
  }
  const text = fs.readFileSync(codexFile(box.dir), "utf8");
  assert.match(text, new RegExp(`^model_catalog_json = ${JSON.stringify(catalogFile).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  const again = await manager.handlePush(push({ "codex-cli": { model: "fast" } }, { models: routes, catalog: catalogPatch }));
  assert.equal(again.results.find((r) => r.agent === "codex-cli")!.status, "unchanged");
  const reverted = await manager.handlePush(push({}));
  assert.equal(reverted.results.find((r) => r.agent === "codex-cli")!.status, "reverted");
  const back = fs.readFileSync(codexFile(box.dir), "utf8");
  assert.ok(back.includes('model = "mine"'));
  assert.ok(back.includes('model_provider = "openai"'));
  assert.ok(back.includes('model_catalog_json = "/custom/user-catalog.json"'));
  assert.equal(fs.existsSync(catalogFile), false, "managed catalog removed on revert");
  box.cleanup();
});

test("codex: a config write failure rolls back the already-written catalog", async () => {
  const box = sandbox();
  fs.mkdirSync(path.dirname(codexFile(box.dir)), { recursive: true });
  fs.writeFileSync(codexFile(box.dir), 'model = "mine"\n');
  const catalogFile = path.join(box.dir, "state", "codex-model-catalog.json");
  fs.mkdirSync(path.dirname(catalogFile), { recursive: true });
  fs.writeFileSync(catalogFile, '{"sentinel":"before"}\n');
  const originalRename = fs.promises.rename;
  let failConfigRename = true;
  fs.promises.rename = async (oldPath, newPath) => {
    if (failConfigRename && String(newPath) === codexFile(box.dir)) {
      failConfigRename = false;
      throw Object.assign(new Error("injected config rename failure"), { code: "EIO" });
    }
    return await originalRename(oldPath, newPath);
  };
  try {
    const result = await new ModelConfigManager().handlePush(push({ "codex-cli": { model: "fast" } }, { models: ["fast"] }));
    const codex = result.results.find((r) => r.agent === "codex-cli")!;
    assert.equal(codex.status, "failed");
    assert.match(codex.error ?? "", /previous content restored/);
  } finally {
    fs.promises.rename = originalRename;
  }
  assert.equal(fs.readFileSync(codexFile(box.dir), "utf8"), 'model = "mine"\n');
  assert.equal(fs.readFileSync(catalogFile, "utf8"), '{"sentinel":"before"}\n');
  box.cleanup();
});

test("codex: revert restores a pre-existing catalog referenced by the baseline config", async () => {
  const box = sandbox();
  fs.mkdirSync(path.dirname(codexFile(box.dir)), { recursive: true });
  const catalogFile = path.join(box.dir, "state", "codex-model-catalog.json");
  fs.mkdirSync(path.dirname(catalogFile), { recursive: true });
  const originalCatalog = '{"models":[{"slug":"user-model"}]}\n';
  fs.writeFileSync(catalogFile, originalCatalog);
  fs.writeFileSync(codexFile(box.dir), `model = "mine"\nmodel_provider = "openai"\nmodel_catalog_json = ${JSON.stringify(catalogFile)}\n`);
  const manager = new ModelConfigManager();
  await manager.handlePush(push({ "codex-cli": { model: "fast" } }, { models: ["fast"] }));
  assert.notEqual(fs.readFileSync(catalogFile, "utf8"), originalCatalog);
  const reverted = await manager.handlePush(push({}));
  assert.equal(reverted.results.find((r) => r.agent === "codex-cli")!.status, "reverted");
  assert.equal(fs.readFileSync(catalogFile, "utf8"), originalCatalog);
  assert.match(fs.readFileSync(codexFile(box.dir), "utf8"), new RegExp(`^model_catalog_json = ${JSON.stringify(catalogFile).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  box.cleanup();
});

test("codex: revert removes the generated catalog when the user deleted config.toml after apply", async () => {
  const box = sandbox();
  const manager = new ModelConfigManager();
  await manager.handlePush(push({ "codex-cli": { model: "fast" } }, { models: ["fast"] }));
  const catalogFile = path.join(box.dir, "state", "codex-model-catalog.json");
  assert.equal(fs.existsSync(catalogFile), true);
  fs.rmSync(codexFile(box.dir), { force: true });
  const reverted = await manager.handlePush(push({}));
  const codex = reverted.results.find((r) => r.agent === "codex-cli")!;
  assert.equal(codex.status, "reverted");
  assert.equal(codex.changed, true);
  assert.equal(fs.existsSync(catalogFile), false);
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
  assert.equal(manager.codexDefault(), undefined, "unrelated agents keep their existing defaults");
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
  assert.deepEqual(manager.codexDefault(), { provider: "agent-bridge", model: "fast" });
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

test("applied files tighten to mode 0600 because they carry the gateway key", { skip: process.platform === "win32" }, async () => {
  const box = sandbox();
  for (const [file, content] of [
    [codexFile(box.dir), 'model = "old"\n'],
    [claudeFile(box.dir), JSON.stringify({ env: { OTHER: "1" } })],
    [piFile(box.dir), JSON.stringify({ providers: {} })],
  ] as Array<[string, string]>) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    fs.chmodSync(file, 0o644);
  }
  const manager = new ModelConfigManager();
  const result = await manager.handlePush(push({ "codex-cli": { model: "fast" }, "claude-code": { model: "sonnet" }, pi: { model: "m1" } }, { models: ["m1"] }));
  assert.ok(result.results.every((r) => r.status === "applied"));
  for (const file of [codexFile(box.dir), claudeFile(box.dir), piFile(box.dir)]) {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, `${path.basename(file)} must be 0600 after apply`);
  }
  box.cleanup();
});

test("codex: reverting a file we created strips only managed fields and keeps user config added later", async () => {
  const box = sandbox();
  const manager = new ModelConfigManager();
  assert.equal((await manager.handlePush(push({ "codex-cli": { model: "fast" } }))).results[0]!.status, "applied");
  assert.equal((await manager.handlePush(push({ "codex-cli": { model: "fast" } }))).results[0]!.status, "unchanged");
  assert.ok(!fs.existsSync(codexFile(box.dir) + ".agent-bridge.bak"), "a created file has no baseline backup");
  // A user-added table plus a key that is top-level in TOML terms (it must precede any table header).
  fs.appendFileSync(codexFile(box.dir), '\n[model_providers.mine]\nbase_url = "http://mine/v1"\n');
  const withTable = fs.readFileSync(codexFile(box.dir), "utf8").replace("# Managed by Agent Bridge model-config", 'approval_policy = "on-request" # mine\n\n# Managed by Agent Bridge model-config');
  fs.writeFileSync(codexFile(box.dir), withTable);
  const revert = await manager.handlePush(push({}));
  assert.equal(revert.results.find((r) => r.agent === "codex-cli")!.status, "reverted");
  assert.ok(fs.existsSync(codexFile(box.dir)), "user content keeps the file alive");
  const text = fs.readFileSync(codexFile(box.dir), "utf8");
  assert.ok(text.includes('approval_policy = "on-request" # mine'), "user keys before a new table survive");
  assert.ok(text.includes("[model_providers.mine]"), "later user tables survive");
  assert.ok(!text.includes("agent-bridge"), "managed provider table is gone");
  assert.doesNotMatch(text, /^model\s*=/m);
  assert.doesNotMatch(text, /^model_provider\s*=/m);
  box.cleanup();
});

test("codex: reverting a created file with nothing left deletes it", async () => {
  const box = sandbox();
  const manager = new ModelConfigManager();
  await manager.handlePush(push({ "codex-cli": { model: "fast" } }));
  assert.equal((await manager.handlePush(push({}))).results[0]!.status, "reverted");
  assert.equal(fs.existsSync(codexFile(box.dir)), false, "baseline was absence, nothing user-owned remains");
  box.cleanup();
});

test("claude: reverting a file we created keeps user keys added after apply", async () => {
  const box = sandbox();
  const manager = new ModelConfigManager();
  await manager.handlePush(push({ "claude-code": { model: "sonnet" } }));
  const file = claudeFile(box.dir);
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  json.permissions = { allow: ["Bash(git:*)"] };
  json.env.MY_VAR = "keep";
  fs.writeFileSync(file, JSON.stringify(json));
  assert.equal((await manager.handlePush(push({}))).results.find((r) => r.agent === "claude-code")!.status, "reverted");
  assert.ok(fs.existsSync(file), "unrelated content keeps the file");
  const back = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(back.permissions, { allow: ["Bash(git:*)"] });
  assert.equal(back.env.MY_VAR, "keep");
  assert.equal(back.env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(back.env.ANTHROPIC_AUTH_TOKEN, undefined);
  box.cleanup();
});

test("pi: reverting a file we created keeps user providers added after apply", async () => {
  const box = sandbox();
  const manager = new ModelConfigManager();
  await manager.handlePush(push({ pi: { model: "m1" } }, { models: ["m1"] }));
  const file = piFile(box.dir);
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  json.providers.mine = { baseUrl: "http://mine/v1", models: [{ id: "x" }] };
  fs.writeFileSync(file, JSON.stringify(json));
  assert.equal((await manager.handlePush(push({}))).results.find((r) => r.agent === "pi")!.status, "reverted");
  assert.ok(fs.existsSync(file), "the user provider keeps the file alive");
  const back = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.ok(back.providers.mine);
  assert.equal(back.providers[PI_PROVIDER], undefined);
  box.cleanup();
});

test("pi: revert restores a baseline providers.agent-bridge verbatim, not the gateway values", async () => {
  const box = sandbox();
  fs.mkdirSync(path.dirname(piFile(box.dir)), { recursive: true });
  const legacy = { baseUrl: "http://manual:1234/v1", apiKey: "manual-key", models: [{ id: "legacy", contextWindow: 1024 }] };
  fs.writeFileSync(piFile(box.dir), JSON.stringify({ providers: { tokensapi: { models: [{ id: "t" }] }, [PI_PROVIDER]: legacy } }, null, 2));
  const manager = new ModelConfigManager();
  await manager.handlePush(push({ pi: { model: "m1" } }, { models: ["m1"] }));
  const managed = JSON.parse(fs.readFileSync(piFile(box.dir), "utf8")).providers[PI_PROVIDER];
  assert.equal(managed.baseUrl, "http://gw.lan:8788/v1", "apply rewrote the provider");
  await manager.handlePush(push({}));
  const back = JSON.parse(fs.readFileSync(piFile(box.dir), "utf8"));
  assert.deepEqual(back.providers[PI_PROVIDER], legacy, "revert puts the baseline provider back object-for-object");
  assert.deepEqual(back.providers.tokensapi, { models: [{ id: "t" }] });
  box.cleanup();
});

test("pi: models.json advertises every pushed route id, not just catalog entries", async () => {
  const box = sandbox();
  const manager = new ModelConfigManager();
  await manager.handlePush(push(
    { pi: { model: "default-model" } },
    { models: ["route-b", "route-a"], catalog: { "route-a": { contextWindow: 1234 } } },
  ));
  const models = JSON.parse(fs.readFileSync(piFile(box.dir), "utf8")).providers[PI_PROVIDER].models;
  const ids = models.map((m: { id: string }) => m.id);
  assert.ok(ids.includes("route-a") && ids.includes("route-b"), "all route keys advertised");
  assert.ok(ids.includes("default-model"), "the default model is advertised even off-routes");
  assert.equal(models.find((m: { id: string }) => m.id === "route-a").contextWindow, 1234);
  assert.equal(models.find((m: { id: string }) => m.id === "route-b").contextWindow, 262144, "no catalog entry → defaults");
  box.cleanup();
});

test("codex: replacing managed assignment lines keeps their trailing comments", async () => {
  const box = sandbox();
  fs.mkdirSync(path.dirname(codexFile(box.dir)), { recursive: true });
  fs.writeFileSync(codexFile(box.dir), 'model = "old" # pick carefully\nmodel_provider = "openai" # native\nnotify = ["/x"] # has # hash inside\n');
  const manager = new ModelConfigManager();
  await manager.handlePush(push({ "codex-cli": { model: "fast" } }));
  const text = fs.readFileSync(codexFile(box.dir), "utf8");
  assert.match(text, /^model = "fast" # pick carefully$/m);
  assert.match(text, /^model_provider = "agent-bridge" # native$/m);
  assert.ok(text.includes('# has # hash inside'), "hashes inside strings are not comments");
  box.cleanup();
});
