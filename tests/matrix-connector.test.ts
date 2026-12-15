import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { MatrixConnector } from "../apps/matrix-connector/src/connector.js";
import { ControlError } from "../apps/matrix-connector/src/control.js";
import { approvalParts, codeBlock, command, footer, message, withoutMention } from "../apps/matrix-connector/src/render.js";

// save() writes `${stateFile}.tmp` and renames it over stateFile, so it must never point at a shared path such as /dev/null.
const stateDir = mkdtempSync(join(tmpdir(), "matrix-connector-test-"));
after(() => rmSync(stateDir, { recursive: true, force: true }));
const config = { homeserver: "https://m.example", userId: "@bot:example.org", allowedUsers: ["@me:example.org"],
  controlUrl: "http://cp", controlToken: "t", stateFile: join(stateDir, "state.json") };
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

function harness() {
  const sent: Array<{ roomId: string; type: string; content: any; eventId: string }> = [];
  const calls: Array<{ method: string; path: string; body?: any; key?: string }> = [];
  const sessions = new Map<string, { activeTurnId: string | null }>();
  const bindings = new Map<string, string | null>();
  const notices: any[] = [];
  let created = 0, eventIds = 0;
  const matrix = { async send(roomId: string, type: string, content: any) { const eventId = `$out${++eventIds}`; sent.push({ roomId, type, content, eventId }); return eventId; },
    async typing() {}, async download() { return Buffer.from("png"); },
    async redact(roomId: string, eventId: string) { sent.push({ roomId, type: "redaction", content: { redacts: eventId }, eventId: `$red${++eventIds}` }); } };
  const control = {
    async call(method: string, path: string, body?: any, key?: string) {
      calls.push({ method, path, body, key });
      const conversation = /^\/conversations\/matrix\/([^/?]+)(?:\?threadId=(.*))?$/.exec(path);
      if (conversation && method === "GET") {
        const threadId = decodeURIComponent(conversation[2] ?? "");
        return { sessionId: bindings.get(threadId) ?? null, agent: "pi", scope: { id: "repo-app", title: "App" },
          target: { workerId: "pi@hal", workspace: "/root/app" } };
      }
      if (conversation && method === "PUT") { bindings.set(body.threadId, body.sessionId); return { agent: body.agent ?? "pi" }; }
      if (path === "/sessions") { const id = `s${++created}`; sessions.set(id, { activeTurnId: "t1" }); return { status: "succeeded", sessionId: id }; }
      const session = /^\/sessions\/([^/]+)(?:\/(turns|interrupt))?$/.exec(path);
      if (session && !session[2]) return { agent: "pi", machineId: "hal", workspace: "/root/app", ...sessions.get(session[1]!) };
      if (session?.[2] === "interrupt") { sessions.get(session[1]!)!.activeTurnId = null; return { status: "succeeded" }; }
      if (session?.[2] === "turns") {
        if (sessions.get(session[1]!)!.activeTurnId && body.delivery === "start_turn") throw new ControlError(409, "turn_already_active", "busy");
        if (sessions.get(session[1]!)!.activeTurnId && body.model) throw new ControlError(409, "model_not_applicable", "steering");
        if (sessions.get(session[1]!)!.activeTurnId) return { status: "succeeded", resolvedAction: "steer" };
        sessions.get(session[1]!)!.activeTurnId = "t2"; return { status: "succeeded", resolvedAction: "start_turn" };
      }
      if (path === "/attachments") return { id: "att1", size: 3 };
      if (path === "/transcriptions") return { text: body.content === Buffer.from("png").toString("base64") ? "帮我看看日志" : "" };
      if (path === "/workers/pi%40hal/models") return { models: [{ id: "tokensapi/deepseek-v4-flash", model: "deepseek-v4-flash", isDefault: true },
        { id: "modeldeck/qwen3.8-27b", model: "qwen3.8-27b" }, { id: "modeldeck/qwen3.8-27b-uncensored", model: "qwen3.8-27b-uncensored" }] };
      if (path.startsWith("/notices?")) return { data: notices.filter((row) => path.includes("undelivered=1") ? !row.deliveredAt : row.deliveredAt) };
      return { status: "succeeded" };
    },
    async settle(action: any) { return action; },
  };
  const connector = new MatrixConnector(config, matrix as any, control as any) as any;
  const text = (body: string, extra: any = {}, sender = "@me:example.org") =>
    connector.receive("!room:example.org", { event_id: `$in${++eventIds}`, sender, type: "m.room.message", content: { msgtype: "m.text", body, ...extra } });
  return { connector, sent, calls, sessions, bindings, notices, text };
}

test("single line breaks stay line breaks, so a URL on its own line is not glued to the text above", () => {
  const { formatted_body } = message("🖼️ a.png\nhttps://files.example.com/a.png\n\n```\nx\ny\n```");
  assert.match(String(formatted_body), /^<p>🖼️ a.png<br \/><a href="https:\/\/files.example.com\/a.png">https:\/\/files.example.com\/a.png<\/a><\/p>\n<pre><code>x\ny\n<\/code><\/pre>/);
});

test("commands and mention text parse like the client sends them", () => {
  assert.deepEqual(command("!new claude"), { name: "new", args: ["claude"] });
  assert.deepEqual(command("!new claude opus 4.5\n帮我看看\n日志"), { name: "new", args: ["claude", "opus", "4.5"], rest: "帮我看看\n日志" });
  assert.deepEqual(command("!new\n内容"), { name: "new", args: [], rest: "内容" }, "a line after `!new` is the message, not its arguments");
  assert.deepEqual(command("/bind repo-app hal:/root/app"), { name: "bind", args: ["repo-app", "hal:/root/app"] });
  assert.equal(command("new idea"), undefined);
  assert.equal(withoutMention("Megumi: 看一下", "@bot:example.org", "Megumi"), "看一下");
});

test("a room keeps one session; a message joins its running turn; ⏹ under the user's messages stops it; others are ignored", async () => {
  const h = harness();
  h.text("第一条"); await tick();
  const create = h.calls.find((call) => call.path === "/sessions")!;
  assert.deepEqual(create.body, { workerId: "pi@hal", workspace: "/root/app", input: "第一条", memoryScope: "repo-app" });
  assert.equal(h.bindings.get(""), "s1");
  h.connector.project({ cursor: "c", type: "session.event.appended", sessionId: "s1", data: { type: "turn.started", turnId: "t1", payload: {} } });
  await tick();
  const offers = () => h.sent.filter((item) => item.type === "m.reaction" && item.content["m.relates_to"].key === "⏹️");
  assert.deepEqual(offers().map((item) => item.content["m.relates_to"].event_id), ["$in1"], "the turn's ⏹ sits under the message that started it");

  h.text("再补一句"); await tick();
  const order = h.calls.filter((call) => call.method === "POST").map((call) => call.path);
  assert.deepEqual(order, ["/sessions", "/sessions/s1/turns"], "no interrupt: the message joins the running turn");
  assert.equal(h.calls.find((call) => call.path === "/sessions/s1/turns")!.body.delivery, "auto");
  assert.equal(offers().length, 2, "a message that joins the turn gets its own ⏹");

  const target = offers()[1]!.content["m.relates_to"].event_id;
  h.connector.receive("!room:example.org", { event_id: "$tap", sender: "@me:example.org", type: "m.reaction",
    content: { "m.relates_to": { rel_type: "m.annotation", event_id: target, key: "⏹" } } });
  await tick();
  assert.ok(h.calls.some((call) => call.path === "/sessions/s1/interrupt"), "tapping ⏹ (with or without U+FE0F) stops the turn");
  assert.ok(h.sent.some((item) => item.content.body === "已停止。"));

  h.connector.project({ cursor: "c", type: "session.event.appended", sessionId: "s1", data: { type: "turn.interrupted", turnId: "t1", payload: {} } });
  await tick();
  const withdrawn = h.sent.filter((item) => item.type === "redaction").map((item) => item.content.redacts);
  assert.deepEqual(withdrawn.sort(), offers().map((item) => item.eventId).sort(), "the ended turn's ⏹ are taken back");

  h.text("别人的消息", {}, "@stranger:example.org"); await tick();
  assert.equal(h.calls.filter((call) => call.method === "POST" && call.path.endsWith("/turns")).length, 1);
});

test("@ in the main timeline opens a parallel session answered in a thread; output goes only to the bound place", async () => {
  const h = harness();
  h.text("主线"); await tick();
  h.text("@bot:example.org 另起一个", { "m.mentions": { user_ids: ["@bot:example.org"] } }); await tick();
  const threadId = [...h.bindings.keys()].find((id) => id !== "")!;
  assert.equal(h.bindings.get(threadId), "s2"); assert.equal(h.bindings.get(""), "s1");
  assert.equal(h.calls.filter((call) => call.path === "/sessions")[1]!.body.input, "另起一个");

  const event = (sessionId: string, type: string, payload: any) => h.connector.project({ cursor: "c", type: "session.event.appended", sessionId,
    data: { type, turnId: "t", payload } });
  event("s2", "message.completed", { role: "assistant", text: "线程里的答复" });
  event("s2", "turn.completed", {});
  event("unbound", "turn.completed", { summary: "不该出现" });
  await tick();
  const replies = h.sent.filter((item) => item.type === "m.room.message");
  assert.equal(replies.length, 1);
  assert.match(replies[0]!.content.body, /^线程里的答复\n\n— pi/);
  assert.equal(replies[0]!.content["m.relates_to"].event_id, threadId);
});

test("@ with !new and lines after it opens a thread on the named agent and model and sends the lines at once", async () => {
  const h = harness();
  h.text("@bot:example.org !new pi qwen uncensored\n帮我看看日志", { "m.mentions": { user_ids: ["@bot:example.org"] } }); await tick();
  const put = h.calls.find((call) => call.method === "PUT")!;
  assert.equal(put.body.agent, "pi");
  assert.ok(put.body.threadId, "the agent is the thread's, not the main timeline's");
  const create = h.calls.find((call) => call.path === "/sessions")!;
  assert.equal(create.body.input, "帮我看看日志");
  assert.equal(create.body.model, "modeldeck/qwen3.8-27b-uncensored");
  assert.equal(h.bindings.get(put.body.threadId), "s1");
  assert.match(h.sent.find((item) => item.type === "m.room.message")!.content.body, /^好的，用 pi 开新会话，模型 modeldeck\/qwen3\.8-27b-uncensored。/);

  // A model that is not settled holds the message back rather than send it on another model.
  h.text("@bot:example.org !new qwen\n另一件事", { "m.mentions": { user_ids: ["@bot:example.org"] } }); await tick();
  assert.equal(h.calls.filter((call) => call.path === "/sessions").length, 1);
  assert.match(h.sent.filter((item) => item.type === "m.room.message").at(-1)!.content.body, /后面的内容没有发出/);
});

test("an approval is asked in its conversation and answered with the offered option by reaction", async () => {
  const h = harness();
  h.text("开始"); await tick();
  h.connector.project({ cursor: "c", type: "approval.upserted", sessionId: "s1",
    data: { id: "ap1", status: "pending", summary: "Run ls", choices: ["allow", "deny"] } });
  await tick();
  const prompt = h.sent.find((item) => item.content.body?.includes("Run ls"))!;
  assert.match(prompt.content.body, /1️⃣ 允许/);
  const promptId = prompt.eventId;
  h.connector.receive("!room:example.org", { event_id: "$r1", sender: "@me:example.org", type: "m.reaction",
    content: { "m.relates_to": { rel_type: "m.annotation", event_id: promptId, key: "2️⃣" } } });
  await tick();
  const decision = h.calls.find((call) => call.path === "/approvals/ap1/decision")!;
  assert.deepEqual(decision.body, { choice: "deny" });
  assert.equal(h.calls.filter((call) => call.path.endsWith("/turns")).length, 0, "an answer is not a new task");
});

test("an approval shows its command in a code block; once decided the message is edited down to one line", async () => {
  const h = harness();
  h.text("开始"); await tick();
  const long = "cd /root/app && pnpm exec tsx scripts/migrate.ts --from 2026-10-01 --to 2026-11-01 --dry-run | tee /tmp/out.log";
  h.connector.project({ cursor: "c", type: "approval.upserted", sessionId: "s1",
    data: { id: "ap3", status: "pending", summary: `$ ${long}`, choices: ["allow", "deny"] } });
  await tick();
  const prompt = h.sent.find((item) => item.content.body?.includes("需要审批"))!;
  assert.match(prompt.content.body, /\*\*需要审批\*\*：Bash\n\n```sh\n/);
  assert.match(prompt.content.formatted_body, /<pre><code class="language-sh">cd \/root\/app/);
  h.text("1", { "m.relates_to": { "m.in_reply_to": { event_id: prompt.eventId } } }); await tick();
  h.connector.project({ cursor: "c", type: "approval.upserted", sessionId: "s1", data: { id: "ap3", status: "accepted" } });
  await tick();
  const edit = h.sent.find((item) => item.content["m.relates_to"]?.rel_type === "m.replace")!;
  assert.equal(edit.content["m.relates_to"].event_id, prompt.eventId);
  assert.equal(edit.content["m.new_content"].body, "✅ 已允许　审批：Bash");
  assert.doesNotMatch(edit.content["m.new_content"].formatted_body, /<pre>/);
  assert.deepEqual(approvalParts("Command approval required\nCommand: ls\nDirectory: /tmp"), { title: "Command approval required", detail: "Command: ls\nDirectory: /tmp" });
  assert.deepEqual(approvalParts("Write /root/app/a.ts"), { title: "Write /root/app/a.ts", detail: "" });
  assert.equal(codeBlock("a ``` b"), "````\na ``` b\n````");
});

test("attachments wait for the next text and go with it", async () => {
  const h = harness();
  h.connector.receive("!room:example.org", { event_id: "$img", sender: "@me:example.org", type: "m.room.message",
    content: { msgtype: "m.image", body: "a.png", url: "mxc://example.org/a", info: { mimetype: "image/png" } } });
  await tick();
  assert.equal(h.calls.filter((call) => call.path === "/sessions").length, 0);
  h.text("看看这张图"); await tick();
  assert.deepEqual(h.calls.find((call) => call.path === "/sessions")!.body.attachments, [{ id: "att1", filename: "a.png", mimeType: "image/png", size: 3 }]);
});

test("a voice message is transcribed, shown, and goes on as the words said", async () => {
  const h = harness();
  h.connector.receive("!room:example.org", { event_id: "$voice", sender: "@me:example.org", type: "m.room.message",
    content: { msgtype: "m.audio", body: "Voice message.ogg", url: "mxc://example.org/v", info: { mimetype: "audio/ogg; codecs=opus" } } });
  h.text("再补一句"); await tick();
  const asr = h.calls.find((call) => call.path === "/transcriptions")!;
  assert.deepEqual([asr.body.mimeType, asr.body.filename], ["audio/ogg", "Voice message.ogg"]);
  assert.ok(h.sent.some((item) => item.content.body === "🎙️ 帮我看看日志"), "the room sees what was heard");
  assert.equal(h.calls.find((call) => call.path === "/sessions")!.body.input, "（语音转写，可能有听错的字）帮我看看日志");
  assert.equal(h.calls.find((call) => call.path === "/sessions/s1/turns")!.body.input, "再补一句", "the text after it keeps its place");
});

test("invites from allowed people are accepted even on the baseline sync; a joined room's history is skipped", async () => {
  const h = harness();
  const joined: string[] = [];
  h.connector.matrix.join = async (roomId: string) => { joined.push(roomId); };
  const invite = (sender: string) => ({ invite_state: { events: [{ type: "m.room.member", state_key: "@bot:example.org", sender, content: { membership: "invite" } }] } });
  await h.connector.ingest({ next_batch: "1", rooms: { invite: { "!a:x": invite("@me:example.org"), "!b:x": invite("@stranger:example.org") },
    join: { "!room:example.org": { timeline: { events: [{ event_id: "$old", sender: "@me:example.org", type: "m.room.message", content: { msgtype: "m.text", body: "历史" } }] } } } } }, true);
  assert.deepEqual(joined, ["!a:x"]);
  await h.connector.ingest({ next_batch: "2", rooms: { join: { "!room:example.org": { timeline: { events: [
    { event_id: "$before", sender: "@me:example.org", type: "m.room.message", content: { msgtype: "m.text", body: "加入前" } },
    { event_id: "$join", sender: "@bot:example.org", type: "m.room.member", state_key: "@bot:example.org", content: { membership: "join" } },
    { event_id: "$after", sender: "@me:example.org", type: "m.room.message", content: { msgtype: "m.text", body: "加入后" } }] } } } } });
  await tick();
  assert.deepEqual(h.calls.filter((call) => call.path === "/sessions").map((call) => call.body.input), ["加入后"]);
});

test("a notice is posted once and reported; one that speaks for a session opens a thread bound to it", async () => {
  const h = harness();
  const notice = (id: string, extra: any = {}) => ({ id, connector: "matrix", roomId: "!room:example.org", threadId: "", text: `通知 ${id}`,
    sessionId: null, createdAt: Date.now(), deliveredAt: null, ...extra });
  h.connector.project({ cursor: "c1", type: "notice.upserted", sessionId: null, data: notice("n1") });
  h.connector.project({ cursor: "c2", type: "notice.upserted", sessionId: null, data: notice("n1") });
  h.connector.project({ cursor: "c3", type: "notice.upserted", sessionId: null, data: notice("n0", { deliveredAt: 1 }) });
  h.connector.project({ cursor: "c4", type: "notice.upserted", sessionId: null, data: notice("w", { connector: "wechat" }) });
  await tick();
  assert.deepEqual(h.sent.map((item) => item.content.body), ["通知 n1"]);
  assert.deepEqual(h.calls.find((call) => call.path === "/notices/n1")?.body, { eventId: h.sent[0]!.eventId });

  h.connector.project({ cursor: "c5", type: "notice.upserted", sessionId: "run1", data: notice("n2", { sessionId: "run1" }) });
  await tick();
  const root = h.sent.at(-1)!.eventId;
  assert.equal(h.bindings.get(root), "run1");
  h.connector.project({ cursor: "c6", type: "session.event.appended", sessionId: "run1", data: { type: "message.completed", turnId: "t", payload: { role: "assistant", text: "接着处理" } } });
  h.connector.project({ cursor: "c7", type: "session.event.appended", sessionId: "run1", data: { type: "turn.completed", turnId: "t", payload: {} } });
  await tick();
  assert.equal(h.sent.at(-1)!.content["m.relates_to"].event_id, root, "the run's later answers stay in its thread");
});

test("an automation's notice is its result: the thread it opens does not repeat the run's finished reply", async () => {
  const h = harness();
  const event = (cursor: string, type: string, payload: any, turnId = "t1") =>
    h.connector.project({ cursor, type: "session.event.appended", sessionId: "run2", data: { type, turnId, payload } });
  // The run's session reports before any room knows it: its events wait unbound.
  event("c1", "turn.started", {});
  event("c2", "message.completed", { role: "assistant", text: "今日速递" });
  event("c3", "turn.completed", {});
  // A turn after the result (one still running when the notice goes out) does go on in the thread.
  event("c4", "turn.started", {}, "t2");
  event("c5", "message.completed", { role: "assistant", text: "后续" }, "t2");
  await tick(); await tick();
  h.connector.project({ cursor: "c6", type: "notice.upserted", sessionId: "run2", data: { id: "n9", connector: "matrix", roomId: "!room:example.org",
    threadId: "", text: "今日速递", sessionId: "run2", createdAt: Date.now(), deliveredAt: null } });
  await tick();
  event("c7", "turn.completed", {}, "t2");
  await tick(); await tick();
  const bodies = h.sent.filter((item) => item.type === "m.room.message").map((item) => item.content.body.split("\n\n—")[0]);
  assert.deepEqual(bodies, ["今日速递", "后续"]);
});

test("notices the room got since the last message go with the next one", async () => {
  const h = harness();
  h.notices.push({ id: "n1", connector: "matrix", roomId: "!room:example.org", threadId: "", text: "🧺 洗衣机快洗完了，要不要开烘干机？",
    sessionId: null, createdAt: Date.now(), deliveredAt: Date.now() });
  h.text("要"); await tick();
  const input = h.calls.find((call) => call.path === "/sessions")!.body.input as string;
  assert.match(input, /^\[房间里新近的通知\]/);
  assert.match(input, /洗衣机快洗完了/);
  assert.match(input, /用户消息：\n要$/);
  assert.ok(h.calls.some((call) => call.path.startsWith("/notices?") && call.path.includes("threadId=&")));
});

test("a reply carries a footer naming the agent, where it ran and how long it took", async () => {
  assert.equal(footer({ agent: "claude-code", machineId: "hal", workspace: "/root/agent-bridge" }, 0, 83_000), "Claude · hal:~/agent-bridge · 1m23s");
  assert.equal(footer({ agent: "pi", machineId: "hal", workspace: "/srv/x", model: "deepseek-v4-flash" }), "pi · deepseek-v4-flash · hal:/srv/x");
  const h = harness();
  h.text("开始"); await tick();
  const event = (type: string, payload: any) => h.connector.project({ cursor: "c", type: "session.event.appended", sessionId: "s1", data: { type, turnId: "t", payload } });
  event("turn.started", {}); event("message.completed", { role: "assistant", text: "好了" }); event("turn.completed", {});
  await tick(); await tick();
  const reply = h.sent.filter((item) => item.type === "m.room.message").at(-1)!;
  assert.match(reply.content.body, /^好了\n\n— pi · hal:~\/app · \d+s$/);
  assert.match(reply.content.formatted_body, /<sub>pi · hal:~\/app · \d+s<\/sub>/);
});

test("an approval comes with its choices as reactions; they are taken back once resolved, and a late answer is told so", async () => {
  const h = harness();
  h.text("开始"); await tick();
  h.connector.project({ cursor: "c", type: "approval.upserted", sessionId: "s1", data: { id: "ap2", status: "pending", summary: "Run ls", choices: ["allow", "deny"] } });
  await tick();
  const prompt = h.sent.find((item) => item.content.body?.includes("Run ls"))!;
  const offered = h.sent.filter((item) => item.type === "m.reaction" && item.content["m.relates_to"].event_id === prompt.eventId);
  assert.deepEqual(offered.map((item) => item.content["m.relates_to"].key), ["1️⃣", "2️⃣"]);
  // The approval expired (the agent restarted) before anyone answered.
  h.connector.project({ cursor: "c", type: "approval.upserted", sessionId: "s1", data: { id: "ap2", status: "expired" } });
  await tick();
  assert.deepEqual(h.sent.filter((item) => item.type === "redaction").map((item) => item.content.redacts).sort(), offered.map((item) => item.eventId).sort());
  assert.match(h.sent.filter((item) => item.type === "m.room.message").at(-1)!.content.body, /已失效/);
  h.connector.receive("!room:example.org", { event_id: "$late", sender: "@me:example.org", type: "m.reaction",
    content: { "m.relates_to": { rel_type: "m.annotation", event_id: prompt.eventId, key: "1\u20e3" } } });
  await tick();
  assert.equal(h.calls.filter((call) => call.path === "/approvals/ap2/decision").length, 0);
  assert.match(h.sent.filter((item) => item.type === "m.room.message").at(-1)!.content.body, /已经失效/);
});

test("!model picks a model from the worker's catalog; it goes with the next turn that starts, not one the message joins", async () => {
  assert.deepEqual(command("!model modeldeck/qwen3.8-27b"), { name: "model", args: ["modeldeck/qwen3.8-27b"] });
  const h = harness();
  const said = () => h.sent.filter((item) => item.type === "m.room.message").at(-1)!.content.body as string;
  h.text("!model"); await tick();
  assert.match(said(), /模型：agent 默认/);
  assert.match(said(), /`tokensapi\/deepseek-v4-flash`（默认）/);

  h.text("!model qwen3.8-27b-uncensored"); await tick();
  assert.match(said(), /下一条消息起用 modeldeck\/qwen3\.8-27b-uncensored/, "a bare id matching one entry resolves to it");
  h.text("!model qwen3.8"); await tick();
  assert.match(said(), /`qwen3\.8` 匹配到 2 个模型，选一个：/, "several matches are listed to pick from");
  assert.doesNotMatch(said(), /deepseek/);
  h.text("!model nothing"); await tick();
  assert.match(said(), /没有找到模型/);
  h.text("!model FLASH"); await tick();
  assert.match(said(), /下一条消息起用 tokensapi\/deepseek-v4-flash/, "one match by its words is taken");
  h.text("!model qwen uncensored"); await tick();
  assert.match(said(), /下一条消息起用 modeldeck\/qwen3\.8-27b-uncensored/);

  h.text("第一条"); await tick();
  assert.equal(h.calls.find((call) => call.path === "/sessions")!.body.model, "modeldeck/qwen3.8-27b-uncensored", "a new session starts on it");
  h.text("!model default"); await tick();
  assert.match(said(), /当前 turn 结束后，下一条消息起用 tokensapi\/deepseek-v4-flash/);
  h.text("补一句"); await tick();
  const turns = () => h.calls.filter((call) => call.path === "/sessions/s1/turns");
  assert.deepEqual(turns().map((call) => call.body.model), ["tokensapi/deepseek-v4-flash", undefined], "joining the running turn drops the model and keeps the choice");
  h.sessions.get("s1")!.activeTurnId = null;
  h.text("下一个"); await tick();
  assert.equal(turns().at(-1)!.body.model, "tokensapi/deepseek-v4-flash");
  h.sessions.get("s1")!.activeTurnId = null;
  h.text("再下一个"); await tick();
  assert.equal(turns().at(-1)!.body.model, undefined, "once applied the agent keeps it");
  h.text("!status"); await tick();
  assert.match(said(), /模型：tokensapi\/deepseek-v4-flash$/m);
  h.text("!new"); await tick();
  h.text("!status"); await tick();
  assert.match(said(), /模型：agent 默认/, "a new session starts on the default again");

  // `!new [agent] [model]` picks the new session's model in the same command.
  h.text("!new pi qwen3.8-27b-uncensored"); await tick();
  assert.match(said(), /下一条消息用 pi 开新会话，模型 modeldeck\/qwen3\.8-27b-uncensored。/);
  assert.equal(h.calls.filter((call) => call.method === "PUT").at(-1)!.body.agent, "pi");
  h.text("!new qwen3.8-27b"); await tick();
  assert.match(said(), /开新会话，模型 modeldeck\/qwen3\.8-27b。/, "a first word naming no agent is the model");
  assert.equal(h.calls.filter((call) => call.method === "PUT").at(-1)!.body.agent, undefined);
  h.text("新会话"); await tick();
  assert.equal(h.calls.filter((call) => call.path === "/sessions").at(-1)!.body.model, "modeldeck/qwen3.8-27b");
});

test("a !model listing carries number reactions; tapping one or replying with its number picks that model", async () => {
  const h = harness();
  const messages = () => h.sent.filter((item) => item.type === "m.room.message");
  const offered = (eventId: string) => h.sent.filter((item) => item.type === "m.reaction" && item.content["m.relates_to"].event_id === eventId);
  const tap = (eventId: string, key: string) => h.connector.receive("!room:example.org", { event_id: `$tap${key}`, sender: "@me:example.org",
    type: "m.reaction", content: { "m.relates_to": { rel_type: "m.annotation", event_id: eventId, key } } });
  h.text("!model"); await tick();
  const first = messages().at(-1)!;
  assert.match(first.content.body, /1️⃣ `tokensapi\/deepseek-v4-flash`（默认）\n2️⃣ `modeldeck\/qwen3\.8-27b`\n3️⃣ /);
  assert.deepEqual(offered(first.eventId).map((item) => item.content["m.relates_to"].key), ["1️⃣", "2️⃣", "3️⃣"]);

  // A newer listing takes the older one's reactions back; the older one no longer picks.
  h.text("!model"); await tick();
  const second = messages().at(-1)!;
  assert.deepEqual(h.sent.filter((item) => item.type === "redaction").map((item) => item.content.redacts).sort(), offered(first.eventId).map((item) => item.eventId).sort());
  tap(first.eventId, "2️⃣"); await tick();
  assert.equal(messages().at(-1), second);

  tap(second.eventId, "3⃣"); await tick();
  assert.match(messages().at(-1)!.content.body, /下一条消息起用 modeldeck\/qwen3\.8-27b-uncensored/);
  assert.equal(h.sent.filter((item) => item.type === "redaction").length, 6, "a pick takes the listing's reactions back");

  h.text("!model nothing"); await tick();
  const missing = messages().at(-1)!;
  assert.match(missing.content.body, /没有找到模型 `nothing`/);
  h.text("2", { "m.relates_to": { "m.in_reply_to": { event_id: missing.eventId } } }); await tick();
  assert.match(messages().at(-1)!.content.body, /下一条消息起用 modeldeck\/qwen3\.8-27b。/, "a number replied to the listing picks too");
  h.text("第一条"); await tick();
  assert.equal(h.calls.find((call) => call.path === "/sessions")!.body.model, "modeldeck/qwen3.8-27b");
});
