import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { CodexAppServerAdapter } from "../apps/bridge/src/app-server.js";
import type { BridgeToControlMessage } from "../packages/protocol/src/index.js";

function rolloutLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

test("a failed initial App Server connection is retried without restarting Bridge", async () => {
  const adapter = new CodexAppServerAdapter({
    command: "codex",
    url: "ws://127.0.0.1:4500",
    allowedRoots: [process.cwd()],
    manageServer: true,
    reconnectMs: 10,
  }, () => {});
  let attempts = 0;
  const internals = adapter as unknown as {
    startInternal(): Promise<void>;
    readyPromise?: Promise<void>;
  };
  internals.startInternal = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("App Server did not become ready");
  };

  await assert.rejects(adapter.start(), /did not become ready/);
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(attempts, 2);
  assert.ok(internals.readyPromise);
  await internals.readyPromise;
  adapter.stop();
});

test("input resumes a persisted thread before starting a turn", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex",
    url: "ws://127.0.0.1:4500",
    allowedRoots: [process.cwd()],
    manageServer: false,
    reconnectMs: 3_000,
  }, () => {});
  const internals = adapter as unknown as {
    readyPromise: Promise<void>;
    socket: { readyState: number; close(): void };
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  internals.readyPromise = Promise.resolve();
  internals.socket = { readyState: 1, close() {} };
  internals.request = async (method, params) => {
    calls.push({ method, params });
    if (method === "thread/resume") {
      return {
        thread: {
          id: "persisted-thread",
          cwd: process.cwd(),
          status: { type: "idle" },
        },
      };
    }
    return {};
  };

  await adapter.input("persisted-thread", "continue");

  assert.deepEqual(calls.map((call) => call.method), ["thread/resume", "turn/start"]);
  assert.deepEqual(calls[1]?.params, {
    threadId: "persisted-thread",
    input: [{ type: "text", text: "continue", text_elements: [] }],
  });
});

test("resuming a persisted thread overrides its saved provider and model with the managed gateway ones", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex", url: "ws://127.0.0.1:4500", allowedRoots: [process.cwd()],
    manageServer: false, reconnectMs: 3_000,
    modelConfigDefault: () => ({ provider: "agent-bridge", model: "gpt-6.3-astra" }),
  }, () => {});
  const internals = adapter as unknown as {
    readyPromise: Promise<void>;
    socket: { readyState: number; close(): void };
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  internals.readyPromise = Promise.resolve();
  internals.socket = { readyState: 1, close() {} };
  internals.request = async (method, params) => {
    calls.push({ method, params });
    if (method === "thread/loaded/list") return { data: [] };
    if (method === "thread/resume") {
      return { thread: { id: "old-thread", cwd: process.cwd(), status: { type: "idle" } }, modelProvider: "agent-bridge" };
    }
    return {};
  };

  await adapter.input("old-thread", "continue");

  assert.deepEqual(calls[0], {
    method: "thread/resume",
    params: { threadId: "old-thread", model: "gpt-6.3-astra", modelProvider: "agent-bridge" },
  });
});

test("resumeSession revives a persisted thread after a Bridge restart with the managed provider override", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex", url: "ws://127.0.0.1:4500", allowedRoots: [process.cwd()],
    manageServer: false, reconnectMs: 3_000,
    modelConfigDefault: () => ({ provider: "agent-bridge", model: "gpt-6.3-astra" }),
  }, () => {});
  const internals = adapter as unknown as {
    readyPromise: Promise<void>;
    socket: { readyState: number; close(): void };
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  internals.readyPromise = Promise.resolve();
  internals.socket = { readyState: 1, close() {} };
  internals.request = async (method, params) => {
    calls.push({ method, params });
    if (method === "thread/loaded/list") return { data: [] };
    if (method === "thread/resume") {
      return { thread: { id: "old-thread", cwd: process.cwd(), status: { type: "idle" } }, modelProvider: "agent-bridge" };
    }
    return {};
  };

  await adapter.resumeSession("old-thread", process.cwd(), "old-thread");

  assert.deepEqual(calls, [
    { method: "thread/loaded/list", params: {} },
    { method: "thread/resume", params: { threadId: "old-thread", model: "gpt-6.3-astra", modelProvider: "agent-bridge" } },
  ]);
});

test("a new run can resume a persisted thread and start its prompt as the next turn", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const emitted: BridgeToControlMessage[] = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex", url: "ws://127.0.0.1:4500", allowedRoots: [process.cwd()],
    manageServer: false, reconnectMs: 3_000,
  }, (message) => emitted.push(message));
  const internals = adapter as unknown as {
    readyPromise: Promise<void>;
    socket: { readyState: number; close(): void };
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  internals.readyPromise = Promise.resolve();
  internals.socket = { readyState: 1, close() {} };
  internals.request = async (method, params) => {
    calls.push({ method, params });
    if (method === "thread/resume") {
      return { thread: { id: "persisted-thread", cwd: process.cwd(), status: { type: "idle" } } };
    }
    return {};
  };

  await adapter.startSession("run-2", process.cwd(), "What did I ask you to remember?", { sessionId: "persisted-thread" }, "deepseek-chat");

  assert.deepEqual(calls.map((call) => call.method), ["thread/resume", "turn/start"]);
  assert.deepEqual(calls[1]?.params, {
    threadId: "persisted-thread",
    input: [{ type: "text", text: "What did I ask you to remember?", text_elements: [] }],
    model: "deepseek-chat",
  });
  assert.ok(emitted.some((message) => message.type === "session.discovered"
    && message.requestId === "run-2" && message.sessionId === "persisted-thread"));
});

test("a restored active thread is included in the authoritative heartbeat snapshot", async () => {
  const adapter = new CodexAppServerAdapter({
    command: "codex", url: "ws://127.0.0.1:4500", allowedRoots: [process.cwd()],
    manageServer: false, reconnectMs: 3_000,
  }, () => {});
  const internals = adapter as unknown as {
    readyPromise: Promise<void>;
    socket: { readyState: number; close(): void };
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  internals.readyPromise = Promise.resolve();
  internals.socket = { readyState: 1, close() {} };
  internals.request = async (method) => method === "thread/resume"
    ? { thread: { id: "active-thread", cwd: process.cwd(), status: { type: "active" } } }
    : {};

  await adapter.input("active-thread", "continue");

  assert.deepEqual(adapter.sessionActivity().activeSessionIds, ["active-thread"]);
});

test("history hydration preserves each Codex turn time", async () => {
  const emitted: BridgeToControlMessage[] = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex", url: "ws://127.0.0.1:4500", allowedRoots: [process.cwd()],
    manageServer: false, reconnectMs: 3_000,
  }, (message) => emitted.push(message));
  const internals = adapter as unknown as {
    hydrateThreadHistory(thread: { id: string; cwd: string; createdAt: number; updatedAt: number }): Promise<void>;
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  internals.request = async () => ({ thread: { turns: [{ id: "old-turn", status: "completed",
    startedAt: 120, completedAt: 150,
    items: [
      { id: "old-prompt", type: "userMessage", content: [{ type: "text", text: "Old question" }] },
      { id: "old-message", type: "agentMessage", text: "Old answer" },
    ] }] } });

  await internals.hydrateThreadHistory({ id: "history-thread", cwd: process.cwd(), createdAt: 100, updatedAt: 200 });

  const history = emitted.filter((message) => message.type === "session.event");
  assert.equal(history.length, 3);
  assert.deepEqual(history.map((message) => message.timestamp), [120_000, 150_000, 150_000]);
});

test("history hydration reuses the live canonical item event ids", async () => {
  const emitted: BridgeToControlMessage[] = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex", url: "ws://127.0.0.1:4500", allowedRoots: [process.cwd()],
    manageServer: false, reconnectMs: 3_000,
  }, (message) => emitted.push(message));
  const internals = adapter as unknown as {
    hydrateThreadHistory(thread: { id: string; cwd: string; createdAt: number; updatedAt: number }): Promise<void>;
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  internals.request = async () => ({ thread: { turns: [{ id: "turn-1", status: "completed", items: [
    { id: "message-1", type: "agentMessage", text: "answer" },
    { id: "command-1", type: "commandExecution", command: "pwd", status: "completed", exitCode: 0 },
    { id: "files-1", type: "fileChange", changes: [{ path: "a.ts" }] },
  ] }] } });

  await internals.hydrateThreadHistory({ id: "thread-1", cwd: process.cwd(), createdAt: 100, updatedAt: 200 });

  assert.deepEqual(emitted.filter((message) => message.type === "session.event").map((message) => message.eventId), [
    "app-server:thread-1:message-1:message",
    "app-server:thread-1:command-1:command",
    "app-server:thread-1:files-1:file-change",
    "app-server:thread-1:turn-1:terminal:structured",
  ]);
});

test("restoration only discovers unique threads inside the allowed roots", async () => {
  const root = join(tmpdir(), `agent-bridge-inventory-${randomUUID()}`);
  const allowed = join(root, "allowed");
  const outside = join(root, "outside");
  mkdirSync(allowed, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const emitted: BridgeToControlMessage[] = [];
  const reads: string[] = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex", url: "ws://127.0.0.1:4500", allowedRoots: [allowed],
    manageServer: false, reconnectMs: 3_000,
  }, (message) => emitted.push(message));
  const internals = adapter as unknown as {
    restoreLoadedThreads(): Promise<void>;
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  internals.request = async (method, params) => {
    if (method === "thread/list") return { data: [
      { id: "allowed-thread", cwd: allowed, status: { type: "idle" } },
      { id: "allowed-thread", cwd: allowed, status: { type: "idle" } },
      { id: "outside-thread", cwd: outside, status: { type: "idle" } },
    ], nextCursor: null };
    if (method === "thread/loaded/list") return { data: [] };
    if (method === "thread/read") {
      reads.push(String(params.threadId));
      return { thread: { id: params.threadId, status: { type: "idle" }, turns: [] } };
    }
    return {};
  };

  try {
    await internals.restoreLoadedThreads();
    assert.deepEqual(reads, ["allowed-thread"], "only the active-turn check reads it: history waits for the Control Plane's backfill");
    assert.equal(emitted.filter((message) => message.type === "session.discovered").length, 1);
    assert.equal(emitted.some((message) => "sessionId" in message
      && message.sessionId === "outside-thread"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Guardian reviews, other subagents and ephemeral threads are not discovered as sessions", async () => {
  const emitted: BridgeToControlMessage[] = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex", url: "ws://127.0.0.1:4500", allowedRoots: [process.cwd()],
    manageServer: false, reconnectMs: 3_000,
  }, (message) => emitted.push(message));
  const internals = adapter as unknown as {
    handleNotification(method: string, params: Record<string, unknown>): Promise<void>;
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  const thread = (id: string, extra: Record<string, unknown> = {}) => ({ id, cwd: process.cwd(), status: { type: "idle" }, ...extra });
  const subscriptions: string[] = [];
  internals.request = async (method, params) => {
    if (method === "thread/resume") subscriptions.push(String(params.threadId));
    return { thread: { ...thread(String(params.threadId)), turns: [] } };
  };
  for (const t of [
    thread("guardian", { source: { subAgent: { other: "guardian" } }, threadSource: "guardian_review" }),
    thread("spawned", { parentThreadId: "parent", source: { subAgent: { thread_spawn: { depth: 1, parent_thread_id: "parent" } } } }),
    thread("title", { ephemeral: true, source: "vscode" }),
    thread("conversation", { ephemeral: false, source: "vscode", threadSource: "user" }),
  ]) await internals.handleNotification("thread/started", { thread: t });
  assert.deepEqual([...new Set(emitted.flatMap(m => "sessionId" in m ? [m.sessionId] : []))], ["conversation"]);
  assert.deepEqual(subscriptions, ["conversation"]);
});

test("concurrent subscriptions share one resume and ignore its thread/started echo", async () => {
  const adapter = new CodexAppServerAdapter({ command: "codex", url: "ws://127.0.0.1:4500",
    allowedRoots: [process.cwd()], manageServer: false, reconnectMs: 3_000 }, () => {});
  const internals = adapter as unknown as {
    ensureThreadSubscribed(id: string): Promise<unknown>;
    handleNotification(method: string, params: Record<string, unknown>): Promise<void>;
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
    subscribedThreads: Set<string>;
  };
  let resolve!: (value: unknown) => void, resumes = 0;
  const thread = { id: "external", cwd: process.cwd(), status: { type: "idle" } };
  internals.request = async (method) => {
    assert.equal(method, "thread/resume");
    resumes++;
    return new Promise(r => { resolve = r; });
  };
  const first = internals.ensureThreadSubscribed(thread.id);
  const second = internals.ensureThreadSubscribed(thread.id);
  await internals.handleNotification("thread/started", { thread });
  assert.equal(resumes, 1);
  assert.equal(internals.subscribedThreads.has(thread.id), false);
  resolve({ thread });
  await Promise.all([first, second]);
  assert.equal(internals.subscribedThreads.has(thread.id), true);
});

test("an external thread subscription failure retries on activity reconciliation", async () => {
  const emitted: BridgeToControlMessage[] = [];
  const adapter = new CodexAppServerAdapter({ command: "codex", url: "ws://127.0.0.1:4500",
    allowedRoots: [process.cwd()], manageServer: false, reconnectMs: 3_000 }, m => emitted.push(m));
  const internals = adapter as unknown as {
    readyPromise: Promise<void>;
    socket: { readyState: number; close(): void };
    handleNotification(method: string, params: Record<string, unknown>): Promise<void>;
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
    subscribedThreads: Set<string>;
  };
  internals.readyPromise = Promise.resolve();
  internals.socket = { readyState: 1, close() {} };
  const thread = { id: "external", cwd: process.cwd(), status: { type: "active" },
    turns: [{ id: "running", status: "inProgress", startedAt: 100 }] };
  let resumes = 0;
  internals.request = async (method) => {
    if (method === "thread/resume" && ++resumes === 1) throw new Error("temporary subscription failure");
    return { thread };
  };
  await internals.handleNotification("thread/started", { thread });
  assert.equal(internals.subscribedThreads.has(thread.id), false);
  await adapter.reconcileActivity();
  await adapter.reconcileActivity();
  assert.equal(resumes, 2);
  assert.equal(internals.subscribedThreads.has(thread.id), true);
  const starts = emitted.filter(m => m.type === "session.event" && m.eventType === "turn.started");
  assert.equal(starts.length, 1);
  assert.equal(starts[0]?.type === "session.event" && starts[0].turnId, "running");
  assert.equal(starts[0]?.timestamp, 100_000);
});

test("a stale active read cannot revive a turn that completed while reconciliation was pending", async () => {
  const emitted: BridgeToControlMessage[] = [];
  const adapter = new CodexAppServerAdapter({ command: "codex", url: "ws://127.0.0.1:4500",
    allowedRoots: [process.cwd()], manageServer: false, reconnectMs: 3_000 }, m => emitted.push(m));
  const internals = adapter as unknown as {
    handleNotification(method: string, params: Record<string, unknown>): Promise<void>;
    syncActiveTurns(ids: Iterable<string>): Promise<void>;
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
    threadsById: Map<string, unknown>;
    activeTurns: Map<string, string>;
    activeThreads: Set<string>;
  };
  internals.threadsById.set("external", { id: "external", cwd: process.cwd() });
  internals.request = async () => {
    await internals.handleNotification("turn/started", { threadId: "external", turn: { id: "quick", status: "inProgress" } });
    await internals.handleNotification("turn/completed", { threadId: "external", turn: { id: "quick", status: "completed", items: [] } });
    return { thread: { id: "external", status: { type: "active" }, turns: [{ id: "quick", status: "inProgress" }] } };
  };
  await internals.syncActiveTurns(["external"]);
  assert.equal(internals.activeTurns.has("external"), false);
  assert.equal(internals.activeThreads.has("external"), false);
  assert.deepEqual(emitted.flatMap(m => m.type === "session.event" ? [m.eventType] : []), ["turn.started", "turn.completed"]);
});

test("reconnect synchronizes active turns after completion notifications were lost", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex", url: "ws://127.0.0.1:4500", allowedRoots: [process.cwd()],
    manageServer: false, reconnectMs: 3_000,
  }, () => {});
  const internals = adapter as unknown as {
    readyPromise: Promise<void>;
    socket: { readyState: number; close(): void };
    activeTurns: Map<string, string>;
    activeThreads: Set<string>;
    subscribedThreads: Set<string>;
    threadsById: Map<string, { id: string; cwd: string }>;
    restoreLoadedThreads(): Promise<void>;
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  internals.readyPromise = Promise.resolve();
  internals.socket = { readyState: 1, close() {} };
  for (const threadId of ["idle-thread", "changed-thread", "deleted-thread"]) {
    internals.activeTurns.set(threadId, `stale-${threadId}`);
    internals.activeThreads.add(threadId);
    internals.subscribedThreads.add(threadId);
    internals.threadsById.set(threadId, { id: threadId, cwd: process.cwd() });
  }
  internals.request = async (method, params) => {
    calls.push({ method, params });
    if (method === "thread/list") return { data: [], nextCursor: null };
    if (method === "thread/loaded/list") return { data: [] };
    if (method === "thread/read") {
      if (params.threadId === "idle-thread") {
        return { thread: { id: "idle-thread", cwd: process.cwd(), status: { type: "idle" }, turns: [
          { id: "stale-idle-thread", status: "interrupted" },
        ] } };
      }
      if (params.threadId === "changed-thread") {
        return { thread: { id: "changed-thread", cwd: process.cwd(), status: { type: "active" }, turns: [
          { id: "stale-changed-thread", status: "interrupted" },
          { id: "current-turn", status: "inProgress" },
        ] } };
      }
      throw new Error("thread not found");
    }
    return {};
  };

  await internals.restoreLoadedThreads();

  assert.equal(internals.activeTurns.has("idle-thread"), false);
  assert.equal(internals.activeThreads.has("idle-thread"), false);
  assert.equal(internals.activeTurns.get("changed-thread"), "current-turn");
  assert.equal(internals.activeThreads.has("changed-thread"), true);
  assert.equal(internals.activeTurns.has("deleted-thread"), false);
  assert.equal(internals.activeThreads.has("deleted-thread"), false);
  assert.deepEqual(calls.filter((call) => call.method === "thread/read").map((call) => call.params), [
    { threadId: "idle-thread", includeTurns: true },
    { threadId: "changed-thread", includeTurns: true },
    { threadId: "deleted-thread", includeTurns: true },
  ]);

  await adapter.submitTurnAction("new-turn", "idle-thread", "continue", "auto");
  await adapter.submitTurnAction("steer", "changed-thread", "more", "auto", "current-turn");
  assert.ok(calls.some((call) => call.method === "turn/start" && call.params.threadId === "idle-thread"));
  assert.ok(calls.some((call) => call.method === "turn/steer"
    && call.params.threadId === "changed-thread" && call.params.expectedTurnId === "current-turn"));
});

test("periodic activity reconciliation recovers a lost terminal notification", async () => {
  const emitted: BridgeToControlMessage[] = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex", url: "ws://127.0.0.1:4500", allowedRoots: [process.cwd()],
    manageServer: false, reconnectMs: 3_000,
  }, (message) => emitted.push(message));
  const internals = adapter as unknown as {
    readyPromise: Promise<void>;
    socket: { readyState: number; close(): void };
    activeTurns: Map<string, string>;
    activeThreads: Set<string>;
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  internals.readyPromise = Promise.resolve();
  internals.socket = { readyState: 1, close() {} };
  internals.activeTurns.set("thread", "turn");
  internals.activeThreads.add("thread");
  internals.request = async (method) => {
    assert.equal(method, "thread/read");
    return { thread: { id: "thread", cwd: process.cwd(), status: { type: "idle" }, turns: [
      { id: "turn", status: "completed", durationMs: 123, items: [] },
    ] } };
  };

  await adapter.reconcileActivity();

  assert.equal(internals.activeTurns.has("thread"), false);
  assert.equal(internals.activeThreads.has("thread"), false);
  assert.ok(emitted.some((message) => message.type === "agent.completed"));
  assert.ok(emitted.some((message) => message.type === "session.event"
    && message.eventType === "turn.completed"));
});

test("subsequent input does not resume an already subscribed thread again", async () => {
  const methods: string[] = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex",
    url: "ws://127.0.0.1:4500",
    allowedRoots: [process.cwd()],
    manageServer: false,
    reconnectMs: 3_000,
  }, () => {});
  const internals = adapter as unknown as {
    readyPromise: Promise<void>;
    socket: { readyState: number; close(): void };
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  internals.readyPromise = Promise.resolve();
  internals.socket = { readyState: 1, close() {} };
  internals.request = async (method) => {
    methods.push(method);
    if (method === "thread/resume") {
      return { thread: { id: "persisted-thread", cwd: process.cwd(), status: { type: "idle" } } };
    }
    return {};
  };

  await adapter.input("persisted-thread", "first");
  await adapter.input("persisted-thread", "second");

  assert.deepEqual(methods, ["thread/resume", "turn/start", "turn/start"]);
});

test("session action serializes steer and enforces expectedTurnId", async () => {
  const calls:Array<{method:string;params:Record<string,unknown>}>=[],emitted:BridgeToControlMessage[]=[];
  const adapter=new CodexAppServerAdapter({command:"codex",url:"ws://127.0.0.1:4500",allowedRoots:[process.cwd()],
    manageServer:false,reconnectMs:3000},message=>emitted.push(message));
  const internals=adapter as unknown as {readyPromise:Promise<void>;socket:{readyState:number;close():void};
    request(method:string,params:Record<string,unknown>):Promise<unknown>;activeTurns:Map<string,string>;
    subscribedThreads:Set<string>;threadsById:Map<string,{id:string;cwd:string}>};
  internals.readyPromise=Promise.resolve();internals.socket={readyState:1,close(){}};
  internals.activeTurns.set("thread","turn-current");internals.subscribedThreads.add("thread");
  internals.threadsById.set("thread",{id:"thread",cwd:process.cwd()});
  internals.request=async(method,params)=>{calls.push({method,params});return {};};
  await assert.rejects(adapter.submitTurnAction("a1","thread","stale","auto","turn-old"),
    (error:any)=>error.code==="turn_changed");
  const result=await adapter.submitTurnAction("a2","thread","continue","auto","turn-current");
  assert.equal(result.resolvedAction,"steer");assert.equal(calls[0]?.method,"turn/steer");
  assert.equal(emitted.some(message=>message.type==="session.event"&&message.eventType==="message.completed"),false);
  await assert.rejects(adapter.submitTurnAction("a3","thread","switch","auto","turn-current","deepseek-chat"),
    (error:any)=>error.code==="model_not_applicable");
});

test("turn events retain the rerouted model through completion", async () => {
  const emitted:BridgeToControlMessage[]=[];
  const adapter=new CodexAppServerAdapter({command:"codex",url:"ws://127.0.0.1:4500",allowedRoots:[process.cwd()],
    manageServer:false,reconnectMs:3000},message=>emitted.push(message));
  const internals=adapter as unknown as {handleNotification(method:string,params:Record<string,unknown>):Promise<void>;
    pendingTurnModels:Map<string,string>};
  internals.pendingTurnModels.set("thread","deepseek-chat");
  await internals.handleNotification("turn/started",{threadId:"thread",turn:{id:"turn-1",status:"inProgress"}});
  await internals.handleNotification("model/rerouted",{threadId:"thread",turnId:"turn-1",fromModel:"deepseek-chat",
    toModel:"deepseek-v3",reason:"fallback"});
  await internals.handleNotification("turn/completed",{threadId:"thread",turn:{id:"turn-1",status:"completed",items:[]}});
  const events=emitted.filter((message):message is Extract<BridgeToControlMessage,{type:"session.event"}>=>message.type==="session.event");
  assert.equal(events.find(event=>event.eventType==="turn.started")?.payload.model,"deepseek-chat");
  assert.deepEqual(events.find(event=>event.eventType==="model.rerouted")?.payload,
    {model:"deepseek-v3",fromModel:"deepseek-chat",toModel:"deepseek-v3",reason:"fallback"});
  assert.equal(events.find(event=>event.eventType==="turn.completed")?.payload.model,"deepseek-v3");
  assert.equal(events.find(event=>event.eventType==="model.rerouted")?.turnId,"turn-1");
});

test("App Server token deltas are not forwarded and turn completion replays user and assistant messages with an explicit turn", async () => {
  const emitted: BridgeToControlMessage[] = [];
  const adapter = new CodexAppServerAdapter({ command: "codex", url: "ws://127.0.0.1:4500",
    allowedRoots: [process.cwd()], manageServer: false, reconnectMs: 3_000 }, message => emitted.push(message));
  const internals = adapter as unknown as { handleNotification(method: string, params: Record<string, unknown>): Promise<void> };
  await internals.handleNotification("turn/started", { threadId: "thread", turn: { id: "turn-live", status: "inProgress" } });
  await internals.handleNotification("item/agentMessage/delta", {
    threadId: "thread", turnId: "turn-live", itemId: "answer", delta: "Hel",
  });
  await internals.handleNotification("item/reasoning/summaryTextDelta", {
    threadId: "thread", turnId: "turn-live", itemId: "thought", summaryIndex: 0, delta: "Checking",
  });
  await internals.handleNotification("turn/completed", { threadId: "thread", turn: { id: "turn-live", status: "completed",
    items: [
      { id: "question", type: "userMessage", content: [{ type: "text", text: "First prompt" }] },
      { id: "answer", type: "agentMessage", text: "Hello" },
    ] } });
  assert.equal(emitted.some(message => JSON.stringify(message).includes("Checking")), false);
  const messages = emitted.filter((message): message is Extract<BridgeToControlMessage, { type: "session.event" }> =>
    message.type === "session.event" && message.eventType === "message.completed");
  assert.deepEqual(messages.map(message => ({ turnId: message.turnId, role: message.payload.role, text: message.payload.text })), [
    { turnId: "turn-live", role: "user", text: "First prompt" },
    { turnId: "turn-live", role: "assistant", text: "Hello" },
  ]);
});

test("thread updates merge cached metadata and rediscover the session", async () => {
  const emitted: BridgeToControlMessage[] = [];
  const adapter = new CodexAppServerAdapter({ command: "codex", url: "ws://127.0.0.1:4500",
    allowedRoots: [process.cwd()], manageServer: false, reconnectMs: 3_000 }, (message) => emitted.push(message));
  const internals = adapter as unknown as {
    handleNotification(method: string, params: Record<string, unknown>): Promise<void>;
    threadsById: Map<string, { id: string; cwd: string; name?: string; updatedAt?: number }>;
  };
  internals.threadsById.set("thread-title", { id: "thread-title", cwd: process.cwd(), name: "Old", updatedAt: 1 });

  await internals.handleNotification("thread/updated", {
    thread: { id: "thread-title", name: "Generated title", updatedAt: 2 },
  });

  assert.equal(internals.threadsById.get("thread-title")?.updatedAt, 2);
  assert.ok(emitted.some((message) => message.type === "session.discovered"
    && message.sessionId === "thread-title" && message.title === "Generated title"));
});

test("Matrix input resumes a completed Desktop thread in its mapped project directory", async () => {
  const root = join(tmpdir(), `agent-bridge-resume-${randomUUID()}`);
  const project = join(root, "project");
  const sessions = join(root, ".codex", "sessions");
  const rollout = join(sessions, "rollout-desktop.jsonl");
  mkdirSync(project, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  writeFileSync(rollout, [
    rolloutLine({ type: "session_meta", payload: { id: "desktop-thread", cwd: project, originator: "Codex Desktop" } }),
    rolloutLine({ type: "event_msg", payload: { type: "task_started", turn_id: "desktop-turn" } }),
    rolloutLine({ type: "event_msg", payload: { type: "task_complete", turn_id: "desktop-turn" } }),
  ].join(""));

  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex",
    url: "ws://127.0.0.1:4500",
    allowedRoots: [root],
    manageServer: false,
    reconnectMs: 3_000,
    desktopHome: join(root, ".codex"),
  }, () => {});
  const internals = adapter as unknown as {
    readyPromise: Promise<void>;
    socket: { readyState: number; close(): void };
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  internals.readyPromise = Promise.resolve();
  internals.socket = { readyState: 1, close() {} };
  internals.request = async (method, params) => {
    calls.push({ method, params });
    if (method === "thread/resume") {
      return { thread: { id: "desktop-thread", cwd: project, status: { type: "idle" } } };
    }
    return {};
  };

  await adapter.input("desktop-thread", "continue in Matrix");

  assert.deepEqual(calls.map((call) => call.method), ["thread/resume", "turn/start"]);
  assert.deepEqual(calls[1]?.params, {
    threadId: "desktop-thread",
    input: [{ type: "text", text: "continue in Matrix", text_elements: [] }],
    cwd: project,
  });
  adapter.stop();
  rmSync(root, { recursive: true, force: true });
});

test("Matrix cannot take over a Desktop thread while its current turn is active", async () => {
  const root = join(tmpdir(), `agent-bridge-active-${randomUUID()}`);
  const project = join(root, "project");
  const sessions = join(root, ".codex", "sessions");
  const rollout = join(sessions, "rollout-desktop.jsonl");
  mkdirSync(project, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  writeFileSync(rollout,
    rolloutLine({ type: "session_meta", payload: { id: "desktop-thread", cwd: project, originator: "Codex Desktop" } }),
  );

  const calls: string[] = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex",
    url: "ws://127.0.0.1:4500",
    allowedRoots: [root],
    manageServer: false,
    reconnectMs: 3_000,
    desktopHome: join(root, ".codex"),
  }, () => {});
  const internals = adapter as unknown as {
    readyPromise: Promise<void>;
    socket: { readyState: number; close(): void };
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  internals.readyPromise = Promise.resolve();
  internals.socket = { readyState: 1, close() {} };
  internals.request = async (method) => {
    calls.push(method);
    return {};
  };
  appendFileSync(rollout,
    rolloutLine({ type: "event_msg", payload: { type: "task_started", turn_id: "active-turn" } }),
  );

  await assert.rejects(
    adapter.input("desktop-thread", "please continue"),
    /Codex Desktop is still running this session/,
  );
  assert.deepEqual(calls, []);
  adapter.stop();
  rmSync(root, { recursive: true, force: true });
});

test("resuming an already idle thread does not replay its previous completed turn", async () => {
  const adapter = new CodexAppServerAdapter({
    command: "codex",
    url: "ws://127.0.0.1:4500",
    allowedRoots: [process.cwd()],
    manageServer: false,
    reconnectMs: 3_000,
  }, () => {});
  let syncCount = 0;
  const internals = adapter as unknown as {
    activeThreads: Set<string>;
    handleNotification(method: string, params: Record<string, unknown>): Promise<void>;
    syncLatestCompletedTurn(threadId: string): Promise<void>;
  };
  internals.syncLatestCompletedTurn = async () => { syncCount += 1; };

  await internals.handleNotification("thread/status/changed", {
    threadId: "persisted-thread",
    status: { type: "idle" },
  });
  assert.equal(syncCount, 0);

  internals.activeThreads.add("persisted-thread");
  await internals.handleNotification("thread/status/changed", {
    threadId: "persisted-thread",
    status: { type: "idle" },
  });
  assert.equal(syncCount, 1);
});

test("an idle-read race never replays an older completed turn", async () => {
  const emitted: BridgeToControlMessage[] = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex",
    url: "ws://127.0.0.1:4500",
    allowedRoots: [process.cwd()],
    manageServer: false,
    reconnectMs: 3_000,
  }, (message) => emitted.push(message));
  let resolveRead!: (value: unknown) => void;
  let markReadStarted!: () => void;
  const readStarted = new Promise<void>((resolve) => { markReadStarted = resolve; });
  const internals = adapter as unknown as {
    activeThreads: Set<string>;
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
    handleNotification(method: string, params: Record<string, unknown>): Promise<void>;
  };
  internals.request = async () => new Promise((resolve) => {
    resolveRead = resolve;
    markReadStarted();
  });
  internals.activeThreads.add("thread-1");

  const idleNotification = internals.handleNotification("thread/status/changed", {
    threadId: "thread-1",
    status: { type: "idle" },
  });
  await readStarted;
  await internals.handleNotification("turn/completed", {
    threadId: "thread-1",
    turn: {
      id: "new-turn",
      status: "completed",
      items: [{ type: "agentMessage", text: "new reply" }],
    },
  });
  resolveRead({
    thread: {
      turns: [
        { id: "old-turn", status: "completed", items: [{ type: "agentMessage", text: "old reply" }] },
        { id: "new-turn", status: "completed", items: [{ type: "agentMessage", text: "new reply" }] },
      ],
    },
  });
  await idleNotification;

  const completed = emitted.filter((message) => message.type === "agent.completed");
  assert.equal(completed.length, 1);
  assert.equal(completed[0] && "summary" in completed[0] ? completed[0].summary : undefined, "new reply");
});

test("a late real-time completion does not duplicate an idle-read completion", async () => {
  const emitted: BridgeToControlMessage[] = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex",
    url: "ws://127.0.0.1:4500",
    allowedRoots: [process.cwd()],
    manageServer: false,
    reconnectMs: 3_000,
  }, (message) => emitted.push(message));
  const turn = {
    id: "turn-1",
    status: "completed" as const,
    items: [{ type: "agentMessage", text: "only once" }],
  };
  const internals = adapter as unknown as {
    activeThreads: Set<string>;
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
    handleNotification(method: string, params: Record<string, unknown>): Promise<void>;
  };
  internals.request = async () => ({ thread: { turns: [turn] } });
  internals.activeThreads.add("thread-1");

  await internals.handleNotification("thread/status/changed", {
    threadId: "thread-1",
    status: { type: "idle" },
  });
  await internals.handleNotification("turn/completed", { threadId: "thread-1", turn });

  const completed = emitted.filter((message) => message.type === "agent.completed");
  assert.equal(completed.length, 1);
  assert.equal(completed[0] && "eventId" in completed[0] ? completed[0].eventId : undefined,
    "app-server:thread-1:turn-1:terminal");
});

test("a Desktop turn on a Bridge-subscribed thread still streams, while Bridge-run turns stay suppressed", async () => {
  const root = join(tmpdir(), `agent-bridge-desktop-stream-${randomUUID()}`);
  const project = join(root, "project");
  const sessions = join(root, ".codex", "sessions");
  const rollout = join(sessions, "rollout-desktop.jsonl");
  mkdirSync(project, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  writeFileSync(rollout,
    rolloutLine({ type: "session_meta", payload: { id: "desktop-thread", cwd: project, originator: "Codex Desktop" } }));
  const emitted: BridgeToControlMessage[] = [];
  const adapter = new CodexAppServerAdapter({
    command: "codex", url: "ws://127.0.0.1:4500", allowedRoots: [root], manageServer: false,
    reconnectMs: 3_000, desktopHome: join(root, ".codex"), desktopScanIntervalMs: 60_000,
  }, (message) => emitted.push(message));
  const internals = adapter as unknown as {
    subscribedThreads: Set<string>;
    desktopScanner: { start(): Promise<void>; refresh(): Promise<void>; stop(): void };
    setActiveTurn(threadId: string, turnId: string): void;
    activeTurns: Map<string, string>;
  };
  await internals.desktopScanner.start();
  internals.subscribedThreads.add("desktop-thread");
  // The Bridge ran bridge-turn and has already seen it complete.
  internals.setActiveTurn("desktop-thread", "bridge-turn");
  internals.activeTurns.delete("desktop-thread");
  const turn = (turnId: string) => [
    rolloutLine({ type: "event_msg", payload: { type: "task_started", turn_id: turnId } }),
    rolloutLine({ type: "event_msg", payload: { type: "item_completed", turn_id: turnId,
      item: { type: "CommandExecution", id: `${turnId}-exec`, command: ["ls"], status: "completed", exit_code: 0 },
      completed_at_ms: 1_000 } }),
  ].join("");
  appendFileSync(rollout, turn("bridge-turn")
    + rolloutLine({ type: "event_msg", payload: { type: "task_complete", turn_id: "bridge-turn" } })
    + turn("desktop-turn"));
  await internals.desktopScanner.refresh();

  const events = emitted.flatMap((message) => message.type === "session.event" ? [message.eventId] : []);
  assert.deepEqual(events, [
    "app-server:desktop-thread:desktop-turn:started",
    "app-server:desktop-thread:desktop-turn-exec:command",
  ]);
  assert.ok(!emitted.some((message) => message.type === "agent.completed"));
  internals.desktopScanner.stop();
  rmSync(root, { recursive: true, force: true });
});

test("migrateCodexRolloutProvider rewrites only the session_meta provider line", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { migrateCodexRolloutProvider, migrateCodexThreadProvider } = await import("../apps/bridge/src/codex-rollout.js");
  const { DatabaseSync } = await import("node:sqlite");
  const root = mkdtempSync(join(tmpdir(), "codex-rollout-"));
  try {
    const dir = join(root, "2026", "11", "23");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "rollout-2026-11-23T09-20-37-old-thread.jsonl");
    const meta = { timestamp: "2026-11-23T01:20:37.905Z", type: "session_meta", payload: { id: "old-thread", model_provider: "newapi", cli_version: "0.163.0" } };
    const rest = `${JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.2-astra" } })}\n${JSON.stringify({ type: "response_item", payload: { text: "中文内容保留" } })}\n`;
    writeFileSync(file, `${JSON.stringify(meta)}\n${rest}`);
    const result = migrateCodexRolloutProvider("old-thread", "agent-bridge", { sessionsDir: root });
    assert.equal(result.changed, true);
    assert.equal(result.previous, "newapi");
    const lines = readFileSync(file, "utf8").split("\n");
    assert.equal(JSON.parse(lines[0]).payload.model_provider, "agent-bridge");
    assert.equal(`${lines.slice(1).join("\n")}`, rest);
    assert.equal(migrateCodexRolloutProvider("old-thread", "agent-bridge", { sessionsDir: root }).changed, false);
    const db = new DatabaseSync(join(root, "state_5.sqlite"));
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, model_provider TEXT NOT NULL)");
    db.prepare("INSERT INTO threads (id, model_provider) VALUES (?, ?)").run("old-thread", "newapi");
    db.close();
    assert.equal(migrateCodexThreadProvider("old-thread", "agent-bridge", { codexHome: root }), true);
    assert.equal(migrateCodexThreadProvider("old-thread", "agent-bridge", { codexHome: root }), false);
    const check = new DatabaseSync(join(root, "state_5.sqlite"), { readOnly: true });
    assert.equal((check.prepare("SELECT model_provider FROM threads WHERE id = ?").get("old-thread") as { model_provider: string }).model_provider, "agent-bridge");
    check.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
