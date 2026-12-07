import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SecretStore } from "../apps/control-plane/src/secrets.js";

test("a refused token is reported once per window, and again when it recovers", async () => {
  const tokenFile = join(mkdtempSync(join(tmpdir(), "secrets-")), "token");
  writeFileSync(tokenFile, "t\n");
  const original = globalThis.fetch;
  let status = 403, clock = 0;
  globalThis.fetch = (async () => status === 200 ? Response.json({ data: { data: { KEY: "v" } } }) : new Response("no", { status })) as typeof fetch;
  const reports: string[] = [];
  const store = new SecretStore({ address: "http://bao", tokenFile, cacheMs: 0, repeatMs: 1_000 }, () => clock);
  store.onAuth = (state, detail) => reports.push(`${state} ${detail}`);
  try {
    await assert.rejects(store.read("shared/a"));
    await assert.rejects(store.read("shared/b"));
    assert.deepEqual(reports, ["refused secret shared/a: HTTP 403"]);
    clock = 1_000;
    await assert.rejects(store.read("shared/a"));
    assert.equal(reports.length, 2);
    status = 404;
    await assert.rejects(store.read("shared/missing"));
    assert.equal(reports.length, 2, "a missing path is not a refused token");
    status = 200;
    assert.deepEqual(await store.read("shared/a"), { KEY: "v" });
    await store.read("shared/b");
    assert.deepEqual(reports.slice(2), ["recovered refused since 1970-01-01T00:00:00.000Z"]);
  } finally {
    globalThis.fetch = original;
  }
});
