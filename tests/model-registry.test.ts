import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RegistryError,
  parseRegistry,
  providerSupports,
  resolveCandidates,
  watchRegistryFile,
} from "../packages/model-registry/src/index.js";

const VALID = `
version: 1
defaults:
  provider: relay-a
  fallback: [relay-a/backup]
providers:
  relay-a:
    base_url: https://relay.example.com/
    auth: bearer
    key_ref: env:RELAY_A_KEY
  relay-b:
    base_url: http://relay-b.internal:8000
    protocols: [chat]
    auth: x-api-key
    key_ref: env:RELAY_B_KEY
routes:
  model-a:
    - relay-a/model-a
    - relay-a/model-b
    - relay-b/model/c/deep
  claude-main: [relay-a/claude-main]
catalog:
  model-a:
    reasoning: true
    contextWindow: 262144
agents:
  codex-cli:
    model: model-a
  claude-code:
    model: claude-main
`;

test("a valid registry normalizes with defaults and stable revision", () => {
  const first = parseRegistry(VALID);
  assert.equal(first.registry.providers["relay-a"].base_url, "https://relay.example.com");
  assert.deepEqual(first.registry.providers["relay-a"].protocols, ["responses", "anthropic", "chat"]);
  assert.equal(first.registry.providers["relay-b"].auth, "x-api-key");
  assert.equal(first.registry.defaults.cooldown_ms, 60_000);
  assert.equal(first.registry.defaults.max_body_bytes, 67_108_864);
  // Key order and whitespace in YAML do not move the revision; content changes do.
  const reordered = parseRegistry(VALID.replace("routes:\n  model-a:", "routes:\n  model-a:"));
  assert.equal(reordered.revision, first.revision);
  const changed = parseRegistry(VALID.replace("model: model-a", "model: model-z"));
  assert.notEqual(changed.revision, first.revision);
});

test("candidate resolution: route, direct provider/model, defaults, and none", () => {
  const { registry } = parseRegistry(VALID);
  const routed = resolveCandidates(registry, "model-a");
  assert.equal(routed.source, "route");
  assert.deepEqual(routed.candidates.map((c) => c.key), ["relay-a/model-a", "relay-a/model-b", "relay-b/model/c/deep"]);
  const direct = resolveCandidates(registry, "relay-b/some/thing");
  assert.equal(direct.source, "direct");
  assert.deepEqual(direct.candidates.map((c) => c.key), ["relay-b/some/thing"]);
  const viaDefaults = resolveCandidates(registry, "unknown-model");
  assert.equal(viaDefaults.source, "defaults");
  assert.deepEqual(viaDefaults.candidates.map((c) => c.key), ["relay-a/unknown-model", "relay-a/backup"]);
  const noDefaults = parseRegistry(VALID.replace("  provider: relay-a\n", "").replace("  fallback: [relay-a/backup]\n", ""));
  assert.deepEqual(resolveCandidates(noDefaults.registry, "unknown-model"), { candidates: [], source: "none" });
});

test("protocol support is per provider", () => {
  const { registry } = parseRegistry(VALID);
  assert.equal(providerSupports(registry, "relay-b", "chat"), true);
  assert.equal(providerSupports(registry, "relay-b", "anthropic"), false);
  assert.equal(providerSupports(registry, "relay-a", "responses"), true);
});

test("invalid registries report every issue and never half-load", () => {
  assert.throws(() => parseRegistry("version: 2\n"), RegistryError);
  const bad = `
version: 1
providers:
  relay-a:
    base_url: https://relay.example.com?q=1
  relay_b:
    base_url: not a url
routes:
  model-a: [relay_b/x, relay_c/y, ghost]
agents:
  cursor: { model: "" }
  codex-cli: { model: "a b" }
`;
  try {
    parseRegistry(bad);
    assert.fail("expected RegistryError");
  } catch (error) {
    assert.ok(error instanceof RegistryError);
    const joined = error.issues.join("|");
    assert.match(joined, /base_url must not carry a query/);
    assert.match(joined, /provider id/);
    assert.match(joined, /undeclared provider/);
    assert.match(joined, /must be provider\/model/);
    assert.match(joined, /unknown agent/);
    assert.match(joined, /non-empty model name/);
  }
});

test("cooldown bounds are validated", () => {
  assert.throws(
    () => parseRegistry("version: 1\ndefaults: { cooldown_ms: 5000, max_cooldown_ms: 1000 }\n"),
    /max_cooldown_ms must be >= cooldown_ms/,
  );
});

test("a watcher keeps the last good registry when the file turns invalid, and swaps on a valid change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "model-registry-"));
  const file = join(dir, "registry.yaml");
  try {
    writeFileSync(file, VALID);
    const changes: string[] = [];
    const errors: unknown[] = [];
    const watcher = watchRegistryFile(file, {
      onChange: (_registry, revision) => changes.push(revision),
      onError: (error) => errors.push(error),
    }, 20);
    const initial = watcher.current();
    assert.ok(initial);
    assert.equal(changes.length, 1);

    writeFileSync(file, "version: not-a-number\n");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(errors.length, 1, "a persistently invalid file is reported once, not every poll");
    assert.equal(watcher.current()?.revision, initial?.revision, "invalid content must not replace memory");

    writeFileSync(file, "version: also-bad\n\x00broken");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(errors.length, 2, "changed error text is reported again");
    const sameAsBefore = errors.length;

    writeFileSync(file, VALID.replace("model: model-a\n", "model: model-b\n"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(watcher.current()?.revision !== initial?.revision, true);
    assert.equal(changes.length, 2, "the valid change lands exactly once");

    // Recovery with unchanged content after a new break: announced once, error de-duplicated again.
    const revisionNow = watcher.current()!.revision;
    writeFileSync(file, "version: still-bad\n");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const errorsAfterBreak = errors.length;
    assert.equal(errorsAfterBreak, sameAsBefore + 1, "one report for the identical repeated error");
    writeFileSync(file, VALID.replace("model: model-a\n", "model: model-b\n"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(changes.at(-1), revisionNow, "recovery re-announces the kept registry once");
    assert.equal(errors.length, errorsAfterBreak, "recovery itself is not an error");
    watcher.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
