import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { createControlWeb } from "../apps/control-plane/src/web/app.js";
import { ControlClient, ApiError } from "../apps/control-center/src/api/client.js";
import { consumeStream, SseParser, StreamLimitError } from "../apps/control-center/src/api/stream.js";
import { ControlState, type DetailCache, type DetailStore } from "../apps/control-center/src/state.js";
import { projectEntry, type EntryView } from "../packages/transcript/src/index.js";
import type { Envelope, Session, SessionEvent, Snapshot } from "../apps/control-center/src/api/types.js";
import { takeShare } from "../apps/control-center/src/native/uctw.js";

const event = (id: string, type = "session.event.appended", data: unknown = { eventId: id, cursor: `e:${id}`, sessionId: "s", type: "message.completed", payload: { text: id } }): Envelope =>
  ({ cursor: `c:${id}:0`, eventId: id, type, sessionId: "s", resource: { kind: "session", id: "s" }, data });
const frame = (e: Envelope) => `id: ${e.cursor}\nevent: bridge.event\ndata: ${JSON.stringify(e)}\n\n`;
const session: Session = { sessionId: "s", workerId: "claude@test", machineId: "test", agent: "claude-code", title: "Test",
  promptSummary: null, projectName: "repo", workspace: "/repo", status: "idle", activeTurnId: null, createdAt: 1, updatedAt: 2,
  pendingApprovalCount: 0, pendingUserInputCount: 0, capabilities: ["session-actions", "turn-interrupt", "turn-steer"] };
const snapshot: Snapshot = { sessions: [session], workers: [{ id: "claude@test", name: "Test worker", status: "online", capabilities: session.capabilities!, workspaces: ["/repo"] }],
  approvals: [], userInput: [], streamCursor: "c:0:0", truncated: { sessions: false } };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const flush = () => new Promise<void>(r => setTimeout(r, 15));
/** A one-message turn as the view API serves it. */
const viewEntry = (id: string, anchor: number, rev: number): EntryView => ({ ...projectEntry({ key: `t:${id}`, superseded: false,
  events: [{ seq: anchor, eventId: id, cursor: `e:${anchor}`, sessionId: "s", type: "message.completed", turnId: id, timestamp: anchor, payload: { role: "assistant", text: id } }] }), rev });
const emptyView = { projectionVersion: 1, viewRevision: 0, orderingEpoch: 0, rawHigh: 0, entries: [], entriesBefore: null, streamCursor: "c:0:0" };

test("web routes constrain SPA fallback, traversal, caching, missing build and security headers", async (t) => {
  await mkdir(resolve(".runtime/tests"), { recursive: true });
  const directory = await mkdtemp(resolve(".runtime/tests/web-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(resolve(directory, "assets"));
  await writeFile(resolve(directory, "index.html"), "<!doctype html><title>test shell</title>");
  await writeFile(resolve(directory, "assets/test-abc.js"), "console.log('test')");
  const app = createControlWeb(directory);
  for (const path of ["/control/login", "/control/sessions", "/control/sessions/s", "/control/sessions/a%2Fb%3Ac", "/control/new"]) {
    const response = await app.request(path);
    assert.equal(response.status, 200); assert.match(await response.text(), /test shell/);
    assert.match(response.headers.get("content-security-policy")!, /connect-src 'self'/);
    assert.match(response.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  }
  assert.equal((await app.request("/control/login")).headers.get("cache-control"), "no-store");
  const asset = await app.request("/control/assets/test-abc.js");
  assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.match(asset.headers.get("content-type")!, /javascript/);
  for (const path of ["/api/v1/sessions", "/control/assets/missing.js", "/control/unknown", "/control/%2e%2e%2fpackage.json", "/control/%5cpackage.json"]) {
    assert.equal((await app.request(path, { headers: { accept: "text/html" } })).status, 404, path);
  }
  assert.equal((await app.request("/control/sessions", { method: "POST" })).status, 404);
  assert.equal(await (await app.request("/control/sessions", { method: "HEAD" })).text(), "");
  assert.equal((await createControlWeb(resolve(directory, "not-built")).request("/control/sessions")).status, 503);
});

test("SSE parser handles split CRLF, UTF text, comments, retry and multi-line data without partial acknowledgement", () => {
  const events: Envelope[] = [], retries: number[] = [];
  const parser = new SseParser(e => events.push(e), ms => retries.push(ms));
  parser.push(": keepalive\r"); parser.push("\nretry: 3000\r\n\r\n");
  const e = event("1"), source = `id: ${e.cursor}\r\nevent: bridge.event\r\ndata: {\r\ndata: ${JSON.stringify(e).slice(1)}\r\n\r\n`;
  for (const char of source.slice(0, -1)) parser.push(char);
  assert.equal(events.length, 0);
  parser.push("\n"); assert.deepEqual(events, [e]); assert.deepEqual(retries, [3000]);
  parser.push(frame(event("2")).slice(0, -1)); assert.equal(events.length, 1);
  parser.push("\n"); assert.equal(events.length, 2);
  assert.throws(() => new SseParser(() => {}, () => {}, 20).push("data: " + "x".repeat(21)), StreamLimitError);
});

test("HTTP credentials stay in headers and writes replay the same idempotency key", async t => {
  const calls: { url: string; headers: Headers; body: string }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, headers: new Headers(init.headers), body: String(init.body ?? "") });
    return json({ actionId: "a", status: "accepted" });
  });
  const client = new ControlClient("memory-only-secret", () => {});
  await client.post("/sessions/s/interrupt", { expectedTurnId: "t" }, "stable-key");
  await client.post("/sessions/s/interrupt", { expectedTurnId: "t" }, "stable-key");
  assert.equal(calls[0].headers.get("authorization"), "Bearer memory-only-secret");
  assert.equal(calls[0].headers.get("idempotency-key"), calls[1].headers.get("idempotency-key"));
  assert.equal(calls[0].body, calls[1].body); assert.ok(!calls.some(c => c.url.includes("secret")));
  client.dispose();
});

test("stream decoder preserves split UTF-8 and refuses an oversized unapplied queue", async () => {
  const e = event("1", "session.event.appended", { text: "跨块中文" });
  const bytes = new TextEncoder().encode(frame(e));
  const split = bytes.findIndex(v => v > 127) + 1, received: Envelope[] = [];
  const response = new Response(new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, split)); c.enqueue(bytes.slice(split)); c.close(); } }));
  await assert.rejects(consumeStream(response, new AbortController().signal, e => received.push(e), () => {}), /连接中断/);
  assert.deepEqual(received, [e]);
  const burst = new TextEncoder().encode(Array.from({ length: 501 }, (_, i) => frame(event(String(i)))).join(""));
  const large = new Response(new ReadableStream({ start(c) { c.enqueue(burst); c.close(); } }));
  let applied = 0;
  await assert.rejects(consumeStream(large, new AbortController().signal, () => applied++, () => {}), StreamLimitError);
  assert.equal(applied, 0, "unapplied cursors must remain available for replay");
});

function fixture(t: test.TestContext, options: { live?: boolean; store?: DetailStore; history?: () => unknown; write?: (init: RequestInit) => Response | Promise<Response>; detail?: () => Promise<Response>; action?: () => Promise<Response> } = {}) {
  let wire: ReadableStreamDefaultController<Uint8Array> | undefined;
  let streamCalls = 0, cancels = 0, current = { ...session, ...(options.live ? { status: "active", activeTurnId: "t1" } : {}) };
  const view = { rev: 1, raw: 1, epoch: 0, entries: [viewEntry("history", 1, 1)] };
  const requests: { path: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    requests.push({ path, init });
    if (path === "/api/v1/stream") {
      streamCalls++;
      return new Response(new ReadableStream<Uint8Array>({ start(c) { wire = c; }, cancel() { cancels++; } }), { headers: { "content-type": "text/event-stream" } });
    }
    if (init.method === "POST") return options.write ? options.write(init) : json({ actionId: "a", kind: "submit_turn", status: "succeeded", sessionId: "s", turnId: "new-turn" });
    if (path.includes("/snapshot")) return json({ ...snapshot, sessions: [current] });
    const query = new URL(path, "http://x").searchParams, since = Number(query.get("since")), after = Number(query.get("rawAfter"));
    const changes = () => ({ projectionVersion: 1, fromRevision: since, toRevision: view.rev, hasMore: false, orderingEpoch: view.epoch,
      entries: view.entries.filter(e => e.rev > since), removed: [], raw: { after, through: view.raw, count: view.raw - after }, streamCursor: "c:0:0" });
    const page = () => options.history?.() ?? { projectionVersion: 1, viewRevision: view.rev, orderingEpoch: view.epoch, rawHigh: view.raw,
      entries: view.entries, entriesBefore: null, streamCursor: "c:0:0" };
    if (path.startsWith("/api/v1/sessions/s/detail?")) {
      const read = options.detail ? await (await options.detail()).json() : current;
      return json({ session: read, approvals: [], userInput: [], workers: snapshot.workers, streamCursor: "c:5:0",
        ...(query.has("since") ? { changes: changes() } : { view: page() }) });
    }
    if (path.includes("/view/changes")) return json(changes());
    if (path.includes("/view")) return json(page());
    if (path.startsWith("/api/v1/sessions?")) return json({ data: [current], hasMore: false, nextCursor: null });
    if (path === "/api/v1/workers") return json({ workers: snapshot.workers });
    if (path.startsWith("/api/v1/actions/")) return options.action ? options.action() : json({ actionId: "a", kind: "submit_turn", status: "accepted", sessionId: "s" });
    return json({ data: [], hasMore: false, nextCursor: null });
  });
  const state = new ControlState("test-token", true, snapshot, () => {}, () => {}, "/api/v1", options.store);
  t.after(() => state.dispose());
  const emit = (e: Envelope) => wire!.enqueue(new TextEncoder().encode(frame(e)));
  return { state, requests, view, setSession: (s: Partial<Session>) => { current = { ...current, ...s }; }, emit,
    /** The server records a new turn and announces the session's new view revision. */
    write: (id: string, cursor = id) => {
      view.rev++; view.raw++; view.entries.push(viewEntry(id, view.raw, view.rev));
      emit(event(cursor, "session.updated", { ...current, viewRevision: view.rev }));
    },
    stats: () => ({ streamCalls, cancels }) };
}

test("active detail follows view revisions with changes, keeps pending, and stops all streaming while hidden", async t => {
  const f = fixture(t, { live: true });
  await f.state.open({ page: "detail", id: "s" });
  f.write("1"); f.emit(event("2", "approval.upserted", { id: "p", sessionId: "s", status: "pending", summary: "Approve" }));
  await flush(); assert.deepEqual(f.state.snapshot().entries.map(e => e.key), ["t:history", "t:1"]); assert.equal(f.state.snapshot().approvals.length, 1);
  assert.equal(f.state.snapshot().rawAdded, 1);
  f.emit(event("3", "session.updated", { ...session, status: "active", activeTurnId: "t1", viewRevision: f.view.rev })); await flush();
  assert.equal(f.state.snapshot().entries.length, 2); assert.equal(f.state.snapshot().rawAdded, 1, "a repeated revision fetches nothing new");
  f.state.setVisible(false); await flush(); assert.equal(f.stats().cancels, 1);
  assert.equal(f.state.snapshot().connection, "后台已暂停");
  f.state.setVisible(true); await flush(); assert.equal(f.stats().streamCalls, 2);
  const streamRequests = f.requests.filter(v => v.path === "/api/v1/stream");
  assert.equal(new Headers(streamRequests[1].init.headers).get("last-event-id"), "c:3:0");
});

test("returning to a loaded detail (navigation or foreground) shows it at once and only catches up", async t => {
  const f = fixture(t, { live: true });
  await f.state.open({ page: "detail", id: "s" });
  f.write("1"); await flush();
  assert.deepEqual(f.state.snapshot().entries.map(e => e.key), ["t:history", "t:1"]);
  await f.state.open({ page: "sessions" });
  const back = f.state.open({ page: "detail", id: "s" });
  // Synchronously after navigating back: cached content, no page-wide loading state.
  let view = f.state.snapshot();
  assert.equal(view.loading, false); assert.equal(view.syncing, true); assert.equal(view.session?.sessionId, "s");
  assert.deepEqual(view.entries.map(e => e.key), ["t:history", "t:1"]);
  await back; view = f.state.snapshot();
  assert.equal(view.syncing, false); assert.deepEqual(view.entries.map(e => e.key), ["t:history", "t:1"]);
  assert.equal(f.requests.filter(r => /\/detail\?limit=/.test(r.path)).length, 1, "a held conversation catches up through changes");
  f.state.setVisible(false); f.state.setVisible(true);
  view = f.state.snapshot();
  assert.equal(view.loading, false); assert.equal(view.syncing, true); assert.equal(view.entries.length, 2);
  await flush(); assert.equal(f.state.snapshot().syncing, false); assert.equal(f.state.snapshot().entries.length, 2);
});

test("recent details persist through the store and a cache from another ordering reloads the latest page", async t => {
  const saved: DetailCache[][] = [];
  const cached: DetailCache = { session, approvals: [], inputs: [], savedAt: Date.now(), view: { projectionVersion: 1, viewRevision: 1,
    orderingEpoch: 0, rawHigh: 1, entries: [viewEntry("a", 1, 1), viewEntry("b", 2, 1)], entriesBefore: "v:0:1" } };
  const f = fixture(t, { store: { entries: [cached], save: v => saved.push(v) } });
  f.view.epoch = 1; f.view.rev = 7; f.view.entries = [viewEntry("x", 5, 6), viewEntry("y", 6, 7)];
  const opening = f.state.open({ page: "detail", id: "s" });
  assert.deepEqual(f.state.snapshot().entries.map(e => e.key), ["t:a", "t:b"], "restored before any request answers");
  assert.equal(f.state.snapshot().loading, false); assert.equal(f.state.snapshot().historyMore, true);
  await opening; await flush();
  assert.deepEqual(f.state.snapshot().entries.map(e => e.key), ["t:x", "t:y"], "a changed order never patches the cached entries");
  assert.equal(f.state.snapshot().rawAdded, 0);
  await f.state.open({ page: "sessions" });
  assert.deepEqual(saved.at(-1)!.map(c => c.view.entries.map(e => e.key)), [["t:x", "t:y"]]);
  assert.equal(saved.at(-1)![0].view.orderingEpoch, 1);
});

test("details cached by an earlier version (raw events, no view) never break opening a conversation", async t => {
  const legacy = { session, events: [event("a").data], approvals: [], inputs: [], before: null, historyMore: false, savedAt: Date.now() } as unknown as DetailCache;
  const saved: DetailCache[][] = [];
  const f = fixture(t, { store: { entries: [legacy], save: v => saved.push(v) } });
  await f.state.open({ page: "detail", id: "s" }); await flush();
  assert.equal(f.state.snapshot().error, ""); assert.deepEqual(f.state.snapshot().entries.map(e => e.key), ["t:history"]);
  await f.state.open({ page: "sessions" });
  await f.state.open({ page: "detail", id: "s" }); await flush();
  assert.equal(f.state.snapshot().route.id, "s"); assert.equal(f.state.snapshot().error, "");
  assert.ok(saved.at(-1)!.every(c => Array.isArray(c.view.entries)));
});

test("a streamed session update never drops the capabilities the detail read returned", async t => {
  const f = fixture(t);
  await f.state.open({ page: "detail", id: "s" }); await flush();
  assert.ok(f.state.snapshot().session?.capabilities?.includes("session-actions"));
  f.emit(event("cap", "session.updated", { ...session, capabilities: [], status: "idle", viewRevision: 1 })); await flush();
  assert.ok(f.state.snapshot().session?.capabilities?.includes("session-actions"), "the stream's empty placeholder must not disable sending");
});

test("the UCTW bridge rings for new requests and finished turns, and its absence or failure is harmless", async t => {
  const calls: string[] = [];
  const g = globalThis as unknown as { window?: unknown };
  t.after(() => { delete g.window; });
  g.window = { uctw: { version: () => 1, info: () => "{}", haptic: (k: string) => calls.push(`haptic:${k}`), sound: (k: string) => calls.push(`sound:${k}`) } };
  const f = fixture(t, { live: true });
  await f.state.open({ page: "detail", id: "s" });
  f.emit(event("p1", "approval.upserted", { id: "p", sessionId: "s", status: "pending" }));
  f.emit(event("p2", "approval.upserted", { id: "p", sessionId: "s", status: "pending" }));
  f.emit(event("t", "session.event.appended", { eventId: "t", cursor: "e:t", sessionId: "s", type: "turn.completed", payload: {} }));
  await flush();
  assert.deepEqual(calls, ["sound:approval", "haptic:warning", "sound:done", "haptic:success"]);
  g.window = { uctw: { version: () => 1, sound: () => { throw new Error("gone"); }, haptic: () => {} } };
  f.emit(event("f", "session.event.appended", { eventId: "f", cursor: "e:f", sessionId: "s", type: "turn.failed", payload: {} }));
  await flush(); assert.equal(f.state.snapshot().error, "");
});

test("UCTW v2 shares: parsed defensively, filled into a sendable detail (never sent), otherwise held for the picker", async t => {
  const g = globalThis as unknown as { window?: unknown };
  t.after(() => { delete g.window; });
  const ref = (id: string) => ({ id, filename: `${id}.png`, mimeType: "image/png", size: 3 });
  let pending = "";
  const bridge = (version: number) => ({ version: () => version, info: () => "{}", haptic: () => {}, sound: () => {},
    takeShare: () => { const v = pending; pending = ""; return v; } });
  g.window = { uctw: bridge(1) }; pending = JSON.stringify({ text: "hi", attachments: [] });
  assert.equal(takeShare(), undefined, "v1 apps never hand out shares"); assert.ok(pending, "and the share stays with the app");
  g.window = { uctw: bridge(2) };
  assert.deepEqual(takeShare(), { text: "hi", attachments: [] }); assert.equal(takeShare(), undefined, "taken once");
  pending = "{broken"; assert.equal(takeShare(), undefined);
  pending = JSON.stringify({ text: "", attachments: [ref("a"), { id: 1 }, null] }); assert.deepEqual(takeShare(), { text: "", attachments: [ref("a")] });

  const f = fixture(t);
  await f.state.open({ page: "detail", id: "s" });
  f.state.setDraft("s", "已有草稿");
  f.state.receiveShare({ text: "https://example.com", attachments: Array.from({ length: 10 }, (_, i) => ref(`r${i}`)) });
  let view = f.state.snapshot();
  assert.equal(view.share, undefined); assert.equal(view.drafts.s, "已有草稿\n\nhttps://example.com");
  assert.equal(view.uploads.s.length, 8); assert.ok(view.uploads.s.every(u => u.status === "ready" && u.ref));
  assert.match(view.error, /只保留了前 8 张/);
  assert.ok(!f.requests.some(r => r.init.method === "POST"), "a share is never sent automatically");

  await f.state.open({ page: "sessions" });
  f.state.receiveShare({ text: "第一段", attachments: [ref("x")] }); f.state.receiveShare({ text: "第二段", attachments: [] });
  view = f.state.snapshot();
  assert.deepEqual(view.share, { text: "第一段\n\n第二段", attachments: [ref("x")] }, "shares wait for the picker and accumulate");
  f.state.applyShare("new");
  view = f.state.snapshot();
  assert.equal(view.share, undefined); assert.equal(view.drafts.new, "第一段\n\n第二段"); assert.deepEqual(view.uploads.new.map(u => u.ref?.id), ["x"]);
});

test("opening, returning to and following a detail each wait on one request", async t => {
  const f = fixture(t, { live: true });
  await f.state.open({ page: "detail", id: "s" }); await flush();
  const paths = () => f.requests.map(r => r.path.replace(/\?.*/, ""));
  assert.deepEqual(paths(), ["/api/v1/sessions/s/detail", "/api/v1/stream"], "one read, then the stream from its cursor");
  assert.equal(new Headers(f.requests[1].init.headers).get("last-event-id"), "c:5:0");
  assert.deepEqual(f.state.snapshot().entries.map(e => e.key), ["t:history"]);
  f.requests.length = 0; f.write("1"); await flush();
  assert.deepEqual(paths(), ["/api/v1/sessions/s/view/changes"]);
  assert.deepEqual(f.state.snapshot().entries.map(e => e.key), ["t:history", "t:1"]);
  f.state.setVisible(false); f.requests.length = 0;
  f.view.rev++; f.view.raw++; f.view.entries.push(viewEntry("2", f.view.raw, f.view.rev)); f.setSession({ viewRevision: f.view.rev });
  f.state.setVisible(true); await flush();
  assert.deepEqual(paths().sort(), ["/api/v1/sessions/s/detail", "/api/v1/stream"], "back in front: the stream resumes beside one read");
  assert.match(f.requests.find(r => r.path.includes("/detail"))!.path, /since=2&rawAfter=2/);
  assert.deepEqual(f.state.snapshot().entries.map(e => e.key), ["t:history", "t:1", "t:2"]);
  assert.equal(f.state.snapshot().rawAdded, 1);
});

test("GET baseline never overwrites newer SSE status or loses pending fetched before a concurrent session update", async t => {
  let complete!: (r: Response) => void, hold = false;
  const f = fixture(t, { detail: () => hold ? new Promise(resolve => { complete = resolve; }) : Promise.resolve(json(session)) });
  await f.state.open({ page: "detail", id: "s" }); await flush();
  hold = true;
  const opening = f.state.refresh(); await flush();
  f.emit(event("1", "session.updated", { ...session, status: "active", activeTurnId: "t1" }));
  f.emit(event("2", "approval.upserted", { id: "p", sessionId: "s", status: "pending" })); await flush();
  complete(json(session)); await opening;
  assert.equal(f.state.snapshot().session?.status, "active"); assert.equal(f.state.snapshot().approvals.length, 1);
});

test("a visible idle detail stays subscribed: an external client may report idle and keep writing", async t => {
  const f = fixture(t);
  await f.state.open({ page: "detail", id: "s" }); await flush();
  assert.equal(f.stats().cancels, 0);
  f.write("late"); await flush();
  assert.deepEqual(f.state.snapshot().entries.map(e => e.key), ["t:history", "t:late"]);
  f.state.setDraft("s", "Hello");
  await f.state.submit("/sessions/s/turns", { input: "Hello", delivery: "start_turn" }, "s"); await flush();
  assert.equal(f.state.snapshot().intent?.receipt?.status, "succeeded");
  assert.equal(f.stats().cancels, 0);
  f.setSession({ status: "active", activeTurnId: "new-turn" });
  f.emit(event("2", "session.updated", { ...session, status: "active", activeTurnId: "new-turn" })); await flush();
  f.setSession({ status: "idle", activeTurnId: null });
  f.emit(event("3", "session.updated", session)); await flush();
  assert.equal(f.stats().cancels, 0); assert.equal(f.state.snapshot().drafts.s, "");
  f.state.setVisible(false); await flush(); assert.equal(f.stats().cancels, 1, "only leaving the page closes it");
});

test("a reconcile answer older than action.updated cannot undo the action's result", async t => {
  let answer!: (r: Response) => void;
  const accepted = { actionId: "a", kind: "submit_turn", status: "accepted", sessionId: "s" };
  const f = fixture(t, { live: true, write: () => json(accepted, 202),
    action: () => new Promise(resolve => { answer = resolve; }) });
  await f.state.open({ page: "detail", id: "s" });
  const submitting = f.state.submit("/sessions/s/turns", { input: "more", delivery: "steer", expectedTurnId: "t1" }, "s");
  await flush(); // POST answered "accepted"; the reconcile GET is in flight
  f.emit(event("9", "action.updated", { ...accepted, status: "succeeded" })); await flush();
  assert.equal(f.state.snapshot().intent?.receipt?.status, "succeeded");
  answer(json(accepted)); await submitting; await flush();
  assert.equal(f.state.snapshot().intent?.receipt?.status, "succeeded");
});

test("uncertain POST retries preserve the body/key; turn conflict refreshes without issuing another interrupt", async t => {
  let writes = 0;
  const f = fixture(t, { live: true, write: () => {
    if (++writes === 1) throw new TypeError("Connection lost");
    return json({ error: { code: "turn_changed", message: "changed" } }, 409);
  } });
  await f.state.open({ page: "detail", id: "s" });
  await f.state.submit("/sessions/s/interrupt", { expectedTurnId: "t1" });
  assert.equal(f.state.snapshot().intent?.uncertain, true);
  await f.state.retry();
  const posts = f.requests.filter(r => r.init.method === "POST");
  assert.equal(posts.length, 2); assert.equal(posts[0].init.body, posts[1].init.body);
  assert.equal(new Headers(posts[0].init.headers).get("idempotency-key"), new Headers(posts[1].init.headers).get("idempotency-key"));
  assert.equal(f.state.snapshot().intent?.uncertain, false); assert.match(f.state.snapshot().intent?.error ?? "", /turn 已变化/);
  assert.equal(writes, 2);
});

test("uploads are sent as refs, cleared only after the turn succeeds, and the model catalog is fetched once", async t => {
  const f = fixture(t);
  t.mock.method(URL, "createObjectURL", () => "blob:preview"); t.mock.method(URL, "revokeObjectURL", () => {});
  const original = globalThis.fetch as unknown as (path: string, init: RequestInit) => Promise<Response>;
  let catalogCalls = 0;
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    if (path === "/api/v1/attachments") {
      const body = JSON.parse(String(init.body));
      assert.equal(new Headers(init.headers).get("idempotency-key"), null);
      return json({ id: "sha", filename: body.filename, mimeType: body.mimeType, size: 3 }, 201);
    }
    if (path.endsWith("/models")) { catalogCalls++; return json({ models: [{ id: "m", model: "m", displayName: "M" }] }); }
    return original(path, init);
  });
  await f.state.open({ page: "detail", id: "s" });
  f.state.addFiles("s", [new File(["png"], "a.png", { type: "image/png" }), new File(["x"], "a.txt", { type: "text/plain" }), new File(["x"], "a.svg", { type: "image/svg+xml" })]);
  await flush();
  assert.deepEqual(f.state.snapshot().uploads.s.map(u => u.status), ["ready", "ready", "error"]);
  assert.equal(f.state.snapshot().uploads.s[1].preview, "");
  await Promise.all([f.state.loadModels("claude@test"), f.state.loadModels("claude@test")]);
  assert.equal(catalogCalls, 1); assert.equal(f.state.snapshot().models["claude@test"].models[0].model, "m");
  const refs = f.state.snapshot().uploads.s.filter(u => u.status === "ready").map(u => u.ref!);
  f.state.setDraft("s", "看图");
  await f.state.submit("/sessions/s/turns", { input: "看图", delivery: "start_turn", model: "m", attachments: refs }, "s"); await flush();
  const post = f.requests.find(r => r.path === "/api/v1/sessions/s/turns")!;
  assert.deepEqual(JSON.parse(String(post.init.body)).attachments, refs);
  assert.deepEqual(f.state.snapshot().uploads.s.map(u => u.status), ["error"], "sent uploads clear; rejected ones stay visible");
  assert.equal(f.state.snapshot().drafts.s, "");
});

test("approval decisions and answers go through the tracked action flow", async t => {
  const f = fixture(t, { write: () => json({ actionId: "a", kind: "resolve_approval", status: "succeeded", sessionId: "s", turnId: null }) });
  await f.state.open({ page: "detail", id: "s" });
  await f.state.submit("/approvals/p%201/decision", { choice: "allow" });
  const post = f.requests.find(r => r.init.method === "POST")!;
  assert.equal(post.path, "/api/v1/approvals/p%201/decision"); assert.deepEqual(JSON.parse(String(post.init.body)), { choice: "allow" });
  assert.ok(new Headers(post.init.headers).get("idempotency-key"));
  assert.equal(f.state.snapshot().intent?.receipt?.status, "succeeded");
});

test("read mode refuses writes without probing server permission", async t => {
  let calls = 0; t.mock.method(globalThis, "fetch", async () => { calls++; return json({}); });
  const state = new ControlState("read", false, snapshot, () => {}, () => {}); t.after(() => state.dispose());
  await state.submit("/sessions", { workerId: "claude@test", workspace: "/repo" }); assert.equal(calls, 0);
});

test("unauthorized response invalidates authentication, forbidden remains a scope error", async t => {
  let logout = 0; const client = new ControlClient("read", () => logout++); t.after(() => client.dispose());
  t.mock.method(globalThis, "fetch", async () => json({ error: { code: "forbidden", message: "write required" } }, 403));
  await assert.rejects(client.post("/sessions/s/interrupt", {}, "a"), (e: ApiError) => e.status === 403);
  assert.equal(logout, 0);
  t.mock.method(globalThis, "fetch", async () => json({ error: { code: "unauthorized", message: "expired" } }, 401));
  await assert.rejects(client.request("/workers"), ApiError); assert.equal(logout, 1);
});

test("stale-build check compares the running entry with the served one", async () => {
  const { entryOf, newerBuild } = await import("../apps/control-center/src/build.js");
  const html = (name: string) => `<!doctype html><script type="module" crossorigin src="/control/assets/${name}.js"></script>`;
  assert.equal(entryOf(html("index-new")), "/control/assets/index-new.js");
  assert.equal(entryOf("<title>dev</title><script type=\"module\" src=\"/src/main.tsx\"></script>"), undefined);
  const serve = (body: string, status = 200) => (async () => new Response(body, { status })) as typeof fetch;
  assert.equal(await newerBuild("/control/assets/index-old.js", serve(html("index-new"))), true);
  assert.equal(await newerBuild("/control/assets/index-new.js", serve(html("index-new"))), false);
  assert.equal(await newerBuild("/control/assets/index-old.js", serve(html("index-new"), 503)), false);
  assert.equal(await newerBuild("/control/assets/index-old.js", (async () => { throw new TypeError("redirect"); }) as typeof fetch), false);
});

test("installable app: manifest and service worker are served with their types and allowed by the CSP", async (t) => {
  await mkdir(resolve(".runtime/tests"), { recursive: true });
  const directory = await mkdtemp(resolve(".runtime/tests/pwa-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(resolve(directory, "index.html"), "<!doctype html><title>shell</title>");
  await writeFile(resolve(directory, "manifest.webmanifest"), "{}");
  await writeFile(resolve(directory, "sw.js"), "self.addEventListener('fetch', () => {});");
  const app = createControlWeb(directory);
  const manifest = await app.request("/control/manifest.webmanifest");
  assert.equal(manifest.status, 200);
  assert.match(manifest.headers.get("content-type")!, /^application\/manifest\+json/);
  const worker = await app.request("/control/sw.js");
  assert.match(worker.headers.get("content-type")!, /javascript/);
  assert.equal(worker.headers.get("cache-control"), "no-cache");
  const csp = (await app.request("/control/sessions")).headers.get("content-security-policy")!;
  assert.match(csp, /manifest-src 'self'/); assert.match(csp, /worker-src 'self'/);
});

test("agent markdown renders GFM and CJK emphasis but keeps raw HTML as text", async () => {
  const { createElement, renderToStaticMarkup } = await import("../apps/control-center/test/render.js");
  const { MessageText } = await import("../apps/control-center/src/markdown.js");
  const html = renderToStaticMarkup(createElement(MessageText, { markdown: true,
    text: "<img src=x onerror=alert(1)> **结论。**后文 [a](https://example.com)\n\n| x |\n|---|\n| 1 |" }));
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img/);
  assert.match(html, /<strong>结论。<\/strong>后文/);
  assert.match(html, /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">/);
  assert.match(html, /<table>/);
  const plain = renderToStaticMarkup(createElement(MessageText, { markdown: false, text: "**as typed**" }));
  assert.match(plain, /\*\*as typed\*\*/);
});

test("agent markdown links addresses in inline code, next to CJK text and bare hosts, but not file names", async () => {
  const { createElement, renderToStaticMarkup } = await import("../apps/control-center/test/render.js");
  const { MessageText } = await import("../apps/control-center/src/markdown.js");
  const render = (text: string) => renderToStaticMarkup(createElement(MessageText, { markdown: true, text }));
  const a = (href: string, inner: string) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
  assert.equal(render("`https://ignis.example.com/` 和 `http://192.168.5.44:3002` 和 `dive.example.com`"), `<div class="message-text markdown"><p>`
    + `${a("https://ignis.example.com/", "<code>https://ignis.example.com/</code>")} 和 ${a("http://192.168.5.44:3002", "<code>http://192.168.5.44:3002</code>")}`
    + ` 和 ${a("https://dive.example.com", "<code>dive.example.com</code>")}</p></div>`);
  assert.match(render("见https://example.com/a。"), new RegExp(`<p>见${a("https://example.com/a", "https://example.com/a")}。</p>`));
  assert.match(render("地址：https://x.y/z，然后（https://x.y/w）"),
    new RegExp(`<p>地址：${a("https://x.y/z", "https://x.y/z")}，然后（${a("https://x.y/w", "https://x.y/w")}）</p>`.replace(/[()]/g, "\\$&")));
  assert.match(render("dive.example.com、jellyfin.example.com/web；192.168.5.44:3002。"), new RegExp(`<p>${a("https://dive.example.com", "dive.example.com")}、`
    + `${a("https://jellyfin.example.com/web", "jellyfin.example.com/web")}；${a("http://192.168.5.44:3002", "192.168.5.44:3002")}。</p>`));
  assert.match(render("(see https://a.com/x), www.foo.com and https://a.com/wiki/Foo_(bar)."), new RegExp(`\\(see ${a("https://a.com/x", "https://a.com/x")}\\), `
    + `${a("https://www.foo.com", "www.foo.com")} and ${a("https://a.com/wiki/Foo_(bar)", "https://a.com/wiki/Foo_(bar)")}.`.replace(/_\(bar\)/g, "_\\(bar\\)")));
  for (const text of ["v1.2.3 1.2.3 markdown.tsx package.json README.md foo.com.json 999.1.1.1", "`markdown.tsx` `v1.2.3` `see https://a.com`", "```\nhttps://a.com\n```"])
    assert.doesNotMatch(render(text), /<a /, text);
  const plain = renderToStaticMarkup(createElement(MessageText, { markdown: false,
    text: "**出片** 🖼️ a.pnghttps://files.example.com/sd/x/a.png\n见192.168.5.44:3002。" }));
  assert.equal(plain, `<div class="message-text">**出片** 🖼️ a.png<a class="message-link" href="https://files.example.com/sd/x/a.png" target="_blank" rel="noopener noreferrer">`
    + `https://files.example.com/sd/x/a.png</a>\n见<a class="message-link" href="http://192.168.5.44:3002" target="_blank" rel="noopener noreferrer">192.168.5.44:3002</a>。</div>`);
});

test("the list asks for prompt order and shows the snapshot in it until the first page arrives", async t => {
  const older = { ...session, sessionId: "older", createdAt: 1, lastPromptAt: 50, updatedAt: 900 };
  const newer = { ...session, sessionId: "newer", createdAt: 2, lastPromptAt: 80, updatedAt: 100 };
  const unprompted = { ...session, sessionId: "unprompted", createdAt: 60, lastPromptAt: null, updatedAt: 60 };
  const state = new ControlState("test-token", true, { ...snapshot, sessions: [older, unprompted, newer] }, () => {}, () => {}, "/api/v1");
  t.after(() => state.dispose());
  assert.deepEqual(state.snapshot().sessions.map(s => s.sessionId), ["newer", "unprompted", "older"]);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (path: string) => {
    requests.push(path);
    return path.startsWith("/api/v1/workers") ? json({ workers: snapshot.workers }) : json({ data: [], hasMore: false, nextCursor: null });
  });
  await state.loadList(false);
  assert.match(requests.find(p => p.startsWith("/api/v1/sessions?"))!, /sort=lastPromptAt&order=desc/);
});

test("agent and machine identity: brand marks and a stable machine hue outside the green band", async () => {
  const { createElement, renderToStaticMarkup } = await import("../apps/control-center/test/render.js");
  const { agentKind, machineHue, Origin } = await import("../apps/control-center/src/identity.js");
  assert.equal(agentKind("claude-code"), "claude");
  assert.equal(agentKind("codex-cli"), "codex");
  assert.equal(agentKind(undefined, "pi@hal"), "pi");
  assert.equal(machineHue("hal"), machineHue("hal"));
  for (const id of ["hal", "dev-wsl", "macbook", "a", "b", "c"]) {
    const hue = Number(machineHue(id).match(/^hsl\((\d+)/)![1]);
    assert.ok(hue < 80 || hue >= 170, `${id} → ${hue}`);
  }
  const html = renderToStaticMarkup(createElement(Origin, { agent: "codex-cli", machineId: "hal" }, "repo"));
  assert.match(html, /aria-label="Codex"/);
  assert.match(html, /class="machine-chip" style="--machine-hue:hsl\(/);
  assert.match(html, />repo</);
});

test("unread badges count Agent replies since this device last showed the session, and none for never-opened ones", async t => {
  const saved: Array<Record<string, number>> = [];
  const store: DetailStore = { entries: [], save() {}, reads: { s: 3 }, saveReads: r => saved.push(r) };
  const listed = { ...session, messageCount: 5 }, other = { ...session, sessionId: "never", messageCount: 9 };
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path.startsWith("/api/v1/sessions/s/detail?")) return json({ session: { ...listed, messageCount: 6 }, approvals: [], userInput: [],
      workers: snapshot.workers, streamCursor: "c:0:0", view: emptyView });
    if (path.includes("/snapshot")) return json({ ...snapshot, sessions: [listed, other] });
    if (path.startsWith("/api/v1/workers")) return json({ workers: snapshot.workers });
    if (path.includes("/view")) return json(emptyView);
    return json({ data: [], hasMore: false, nextCursor: null });
  });
  const state = new ControlState("test-token", true, { ...snapshot, sessions: [listed, other] }, () => {}, () => {}, "/api/v1", store);
  t.after(() => state.dispose());
  const { unreadCount } = await import("../apps/control-center/src/state.js");
  assert.equal(unreadCount(state.snapshot(), listed), 2);
  assert.equal(unreadCount(state.snapshot(), other), 0);
  await state.open({ page: "detail", id: "s" });
  assert.equal(state.snapshot().reads.s, 6);
  assert.deepEqual(saved.at(-1), { s: 6 });
  assert.equal(unreadCount(state.snapshot(), { ...listed, messageCount: 6 }), 0);
  // Hidden, new replies stay unread.
  state.setVisible(false);
  (state as unknown as { patch(v: object): void }).patch({ session: { ...listed, messageCount: 8 } });
  assert.equal(state.snapshot().reads.s, 6);
});

test("Enter sends from a hardware keyboard and adds a line from an on-screen one", async () => {
  const { submitsOnEnter } = await import("../apps/control-center/src/keys.js");
  const key = { key: "Enter", code: "Enter", keyCode: 13, isComposing: false, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
  assert.equal(submitsOnEnter(key, false), true);
  assert.equal(submitsOnEnter({ ...key, code: "NumpadEnter" }, false), true);
  assert.equal(submitsOnEnter({ ...key, shiftKey: true }, false), false);
  assert.equal(submitsOnEnter({ ...key, code: "" }, false), false, "on-screen keyboards send no key code");
  assert.equal(submitsOnEnter(key, true), false, "an on-screen keyboard is showing");
  assert.equal(submitsOnEnter({ ...key, code: "", ctrlKey: true }, true), true);
  assert.equal(submitsOnEnter({ ...key, metaKey: true }, false), true);
  assert.equal(submitsOnEnter({ ...key, isComposing: true }, false), false);
  assert.equal(submitsOnEnter({ ...key, keyCode: 229 }, false), false);
  assert.equal(submitsOnEnter({ ...key, altKey: true }, false), false);
  assert.equal(submitsOnEnter({ ...key, key: "a", code: "KeyA" }, false), false);
});

test("the model usage panel shows honest sync states and metadata without misleading zeros", async () => {
  const { createElement, renderToStaticMarkup } = await import("../apps/control-center/test/render.js");
  const { ModelUsageView, ModelUsageBarView } = await import("../apps/control-center/src/model-usage.js");
  const render = (props: { data?: unknown; error?: string }) => renderToStaticMarkup(createElement(ModelUsageView as never, props as never));
  const renderBar = (props: { data?: unknown; error?: string }) => renderToStaticMarkup(createElement(ModelUsageBarView as never, props as never));
  const totals = { inputTokens: 14, promptTokens: 10, completionTokens: 7, cacheTokens: 1, quota: 12, consumptionLogs: 2, errorLogs: 0 };
  const baseSummary = {
    requestCount: 2, servedCount: 1, failedCount: 1, clientAbortedCount: 0, fallbackCount: 1, cooldownSkipCount: 1,
    actualModels: [{ provider: "relay-a", model: "ok", count: 1 }],
    requestedModels: [{ model: "primary", count: 2 }],
  };
  const data = (usage: Record<string, unknown>, requests: unknown[]) => ({
    sessionId: "s",
    summary: { ...baseSummary, usage: { counts: { pending: 0, partial: 0, done: 0, unavailable: 0 }, backfillEnabled: true, resolvedRequests: 0, totals, ...usage } },
    requests,
  });

  assert.match(render({}), /正在读取/);
  assert.match(render({ error: "加载失败" }), /加载失败/);
  const empty = {
    sessionId: "s",
    summary: { requestCount: 0, servedCount: 0, failedCount: 0, clientAbortedCount: 0, fallbackCount: 0, cooldownSkipCount: 0,
      actualModels: [], requestedModels: [],
      usage: { status: "none", counts: { pending: 0, partial: 0, done: 0, unavailable: 0 }, backfillEnabled: false, resolvedRequests: 0, totals } },
    requests: [],
  };
  assert.match(render({ data: empty }), /暂无模型请求/);

  const pending = render({ data: data({ status: "pending", resolvedRequests: 0 }, []) });
  assert.match(pending, /同步中/);
  assert.doesNotMatch(pending, /输入 0|quota 0/, "a pending summary must not print zero totals as if they were synced");

  const unavailable = render({ data: data({ status: "unavailable", resolvedRequests: 0 }, []) });
  assert.match(unavailable, /暂无计费记录/);
  assert.doesNotMatch(unavailable, /输入 0|quota 0/);

  const notConfigured = render({ data: data({ status: "pending", backfillEnabled: false, resolvedRequests: 0 }, []) });
  assert.match(notConfigured, /未配置计费同步/);

  const withLogs = render({
    data: data({ status: "done", resolvedRequests: 2 }, [
      {
        requestId: "req-1", endpoint: "/v1/responses", attributionSource: "x-agent-bridge-session", requestedModel: "primary",
        servedProvider: "relay-a", servedModel: "ok", finalStatus: 200, stream: false, clientAborted: false,
        startedAt: 1000, finishedAt: 1100, totalMs: 100, fallback: true,
        attempts: [
          { provider: "relay-a", model: "flaky", status: 503, ms: 5, cooldownMs: 40000, tokensApiRequestId: "oneapi-1" },
          { provider: "relay-a", model: "ok", status: 200, ms: 10, tokensApiRequestId: "oneapi-2" },
        ],
        usage: { status: "done", attempts: 1, fetchedAt: 2000, totals, missing: [], logs: [
          { tokensApiRequestId: "oneapi-2", type: 2, modelName: "ok", upstreamModelName: "deepseek-upstream", quota: 12 },
        ] },
      },
      {
        requestId: "req-2", endpoint: "/v1/responses", attributionSource: "codex-turn-metadata", requestedModel: "primary",
        servedProvider: "relay-a", servedModel: "ok", finalStatus: 200, stream: false, clientAborted: false,
        startedAt: 2000, finishedAt: 2010, totalMs: 10, fallback: false,
        attempts: [
          { provider: "relay-a", model: "flaky", skipped: "cooldown", cooldownTriggerRequestId: "oneapi-1" },
          { provider: "relay-a", model: "ok", status: 200, ms: 3 },
        ],
        usage: { status: "done", attempts: 1, fetchedAt: 2000, totals: null, logs: [], missing: [] },
      },
    ]),
  });
  assert.match(withLogs, /模型与用量/);
  assert.match(withLogs, /2 次请求/);
  assert.match(withLogs, /已同步/);
  assert.match(withLogs, /fallback/);
  assert.match(withLogs, /冷却跳过/);
  assert.match(withLogs, /触发请求 oneapi-1/);
  assert.match(withLogs, /TokensAPI.*oneapi-1/);
  assert.match(withLogs, /primary → ok/);
  assert.match(withLogs, /输入.*14/);
  assert.match(withLogs, /quota.*12/);
  assert.match(withLogs, /TokensAPI 上游模型 deepseek-upstream/);
  const bar = renderBar({ data: data({ status: "pending", backfillEnabled: false, resolvedRequests: 0 }, []) });
  assert.match(bar, /实际 ok · 2 次/);
  assert.doesNotMatch(bar, /×1/);
  assert.match(bar, /fallback 1/);
  assert.match(bar, /未配置计费同步/);

  const billing = { displayType: "USD", quotaPerUnit: 500000, usdToCurrency: 1, symbol: "$", fetchedAt: 1 };
  const large = render({
    data: {
      ...data({ status: "done", resolvedRequests: 2 }, []),
      billing,
      summary: {
        ...baseSummary,
        usage: {
          status: "done", counts: { pending: 0, partial: 0, done: 2, unavailable: 0 }, backfillEnabled: true,
          resolvedRequests: 2,
          totals: { inputTokens: 8_980_467, promptTokens: 8_980_467, completionTokens: 37_372, cacheTokens: 8_814_144, quota: 135_514, consumptionLogs: 53, errorLogs: 0 },
        },
      },
    },
  });
  assert.match(large, /8\.98M/);
  assert.match(large, /37\.4K/);
  assert.match(large, /8\.81M/);
  assert.match(large, /98\.1%/);
  assert.match(large, /\$0\.271/);
  assert.match(large, />花费</);
  assert.doesNotMatch(large, />quota</);
  const tiny = render({ data: { ...data({ status: "done", resolvedRequests: 2 }, []), billing } });
  assert.match(tiny, /\$0\.000024/);
  const cny = render({
    data: {
      ...data({ status: "done", resolvedRequests: 2 }, []),
      billing: { ...billing, displayType: "CNY", usdToCurrency: 7.3, symbol: "¥" },
      summary: {
        ...baseSummary,
        usage: {
          status: "done", counts: { pending: 0, partial: 0, done: 2, unavailable: 0 }, backfillEnabled: true, resolvedRequests: 2,
          totals: { inputTokens: 1000, promptTokens: 1000, completionTokens: 100, cacheTokens: 500, quota: 500000, consumptionLogs: 1, errorLogs: 0 },
        },
      },
    },
  });
  assert.match(cny, /¥7\.3/);
  assert.match(cny, /50\.0%/);
});
