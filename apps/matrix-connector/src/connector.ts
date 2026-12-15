import { createHash } from "node:crypto";
import { lstat, readFile, rename, writeFile } from "node:fs/promises";
import type { ConnectorConfig } from "./config.js";
import { ControlError, type ControlClient, type Json, type StreamItem } from "./control.js";
import { MatrixError, type Content, type MatrixClient, type MatrixEvent, type SyncResponse } from "./matrix.js";
import { NUMBER_KEYS, approvalParts, codeBlock, command, footer, mentions, message, plainBody, replacement, split, threadOf, withoutMention,
  type Command } from "./render.js";

const CONNECTOR = "matrix";
/** Agents `!new` can name, as the Control Plane's chat rooms run them. */
const AGENTS = new Set(["pi", "codex", "claude", "grok"]);
const MAX_ATTACHMENTS = 8, MAX_BYTES = 15_000_000;
const STOP_KEY = "⏹️";
/** Notices the room got since its conversation's last message go with the next one, within this window. */
const NOTICE_CONTEXT_MS = 12 * 3_600_000, NOTICE_CONTEXT_COUNT = 5, NOTICE_CONTEXT_CHARS = 600;
const ATTACHMENT_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "text/plain", "text/markdown", "text/csv"];
const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref(); });
const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);
const log = (level: "info" | "warn" | "error", msg: string, extra: Json = {}) =>
  process.stdout.write(`${JSON.stringify({ level, msg, ...extra, time: new Date().toISOString() })}\n`);

interface Prompt { eventId: string; roomId: string; threadId: string; kind: "approval" | "user_input"; id: string; choices?: string[]; questions?: Json[];
  /** The reactions this account put under the prompt, as one-tap choices; removed once it is resolved. */
  offered?: string[];
  /** An approval's one-line title; the message is edited down to it once resolved. */
  brief?: string;
  /** Set once resolved; kept a while so a late answer is told so instead of ignored. */
  resolved?: string }
/** The ⏹ under the user's messages of a running turn: tapping one stops it; they go away when the turn ends. */
interface StopOffer { roomId: string; threadId: string; targets: string[]; reactions: string[] }
interface State { since?: string; cursor?: string; accessToken?: string; deviceId?: string; prompts?: Prompt[];
  /** place key → when its last message went to the conversation; later notices are its context. */
  heard?: Record<string, number>;
  /** sessionId → the stop button of its running turn. */
  stops?: Record<string, StopOffer>;
  /** place key → the model chosen with !model for its session. */
  models?: Record<string, ModelChoice>;
  /** The open model listing of each place; a newer listing replaces it. */
  menus?: ModelMenu[] }
/**
 * A model chosen in a conversation. It goes with the next turn that starts (or the next session created) and the agent keeps
 * it from then on; `sessionId` is the session it belongs to, unset until the conversation has one.
 */
interface ModelChoice { model: string; sessionId?: string; pending: boolean }
/** A `!model` listing whose first models carry number reactions: tapping one (or replying with its number) picks it. */
interface ModelMenu { eventId: string; roomId: string; threadId: string; models: string[]; offered: string[] }
interface CatalogModel { id: string; model?: string; displayName?: string; isDefault?: boolean }
interface Place { roomId: string; threadId: string }
interface Attachment { id: string; filename: string; mimeType: string; size: number }
interface Notice { id: string; connector: string; roomId: string; threadId: string; text: string; sessionId: string | null;
  createdAt: number; deliveredAt: number | null }

/**
 * Matrix rooms as Agent Bridge conversations. A room's project is its central memory scope and the
 * session each room/thread continues lives in the Control Plane; this process keeps only its sync
 * position, stream cursor and open prompts. Each conversation handles its messages in order; a message
 * sent while a turn runs joins that turn. Matrix has no stop button, so the user's message carries a ⏹
 * reaction while its turn runs: tapping it stops the turn.
 */
export class MatrixConnector {
  private state: State = {};
  private stopped = false;
  private readonly abort = new AbortController();
  private readonly places = new Map<string, Place>();          // sessionId → where it reports
  private readonly orphans = new Map<string, StreamItem[]>();  // events of sessions not bound yet
  private readonly lastText = new Map<string, string>();       // sessionId → last assistant message
  private readonly turnStarted = new Map<string, number>();    // sessionId → when its running turn started
  private readonly typing = new Map<string, NodeJS.Timeout>(); // sessionId → typing refresh
  private readonly queues = new Map<string, Promise<void>>();
  private readonly drafts = new Map<string, Array<Promise<Attachment | undefined>>>();
  private readonly posting = new Set<string>();                // notice ids being posted
  private readonly answering = new Set<string>();              // prompt ids this connector is answering
  private readonly awaiting = new Map<string, string>();       // place key → the user's message whose turn has not started yet
  private outbox: Promise<void> = Promise.resolve();
  private bindingsReading = false;
  private readonly lookedUp = new Set<string>();             // unknown sessions looked up once
  private readonly notRoom = new Set<string>();              // unknown sessions no room continues
  private displayName?: string;
  private saveTimer?: NodeJS.Timeout;

  constructor(private readonly config: ConnectorConfig, private readonly matrix: MatrixClient, private readonly control: ControlClient) {}

  async start(): Promise<void> {
    try { this.state = JSON.parse(await readFile(this.config.stateFile, "utf8")) as State; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await this.login();
    this.displayName = await this.matrix.profileName(this.config.userId).catch(() => undefined);
    for (const row of (await this.control.call("GET", `/conversations/${CONNECTOR}`)).data as Array<Json>)
      this.places.set(row.sessionId, { roomId: row.roomId, threadId: row.threadId });
    void this.streamLoop();
    void this.postPending();
    await this.syncLoop();
  }

  stop(): void { this.stopped = true; this.abort.abort(); }

  private async login(): Promise<void> {
    const token = this.config.accessToken ?? this.state.accessToken;
    if (token) this.matrix.useToken(token);
    else {
      const login = await this.matrix.login(this.config.userId, this.config.password!);
      this.state.accessToken = login.accessToken; this.state.deviceId = login.deviceId;
      await this.save();
    }
    const who = await this.matrix.whoami();
    if (who.user_id !== this.config.userId) throw new Error("matrix_token_identity_mismatch");
    log("info", "Matrix connector signed in", { userId: who.user_id, deviceId: who.device_id });
  }

  // ---- Matrix → Agent Bridge ------------------------------------------------

  private async syncLoop(): Promise<void> {
    while (!this.stopped) {
      try {
        const sync = await this.matrix.sync(this.state.since, this.abort.signal);
        // The first sync only sets a baseline: history is never replayed as new work. Invites still count.
        await this.ingest(sync, !this.state.since);
        this.state.since = sync.next_batch;
        this.scheduleSave();
      } catch (error) {
        if (this.stopped) return;
        log("warn", "Matrix sync failed; retrying", { error: describe(error) });
        await pause(5_000);
      }
    }
  }

  private async ingest(sync: SyncResponse, baseline = false): Promise<void> {
    for (const [roomId, invite] of Object.entries(sync.rooms?.invite ?? {})) {
      const member = invite.invite_state?.events?.find((event) => event.type === "m.room.member" && event.state_key === this.config.userId);
      if (member && this.config.allowedUsers.includes(member.sender)) {
        const joined = await this.matrix.join(roomId).then(() => true, (error) => { log("warn", "Unable to join room", { roomId, error: describe(error) }); return false; });
        // Notices queued for a room the connector was not in yet go out now; a repeat reuses its transaction id.
        if (joined) { this.posting.clear(); void this.postPending(); }
      }
    }
    if (baseline) return;
    for (const [roomId, joined] of Object.entries(sync.rooms?.join ?? {})) {
      const events = joined.timeline?.events ?? [];
      // A room just joined arrives with its recent history: only what follows the join is new.
      const join = events.findLastIndex((event) => event.type === "m.room.member" && event.state_key === this.config.userId
        && event.content?.membership === "join");
      for (const event of events.slice(join + 1)) this.receive(roomId, event);
    }
  }

  private receive(roomId: string, event: MatrixEvent): void {
    if (event.sender === this.config.userId || !this.config.allowedUsers.includes(event.sender)) return;
    const content = event.content ?? {}, relation = content["m.relates_to"];
    if (event.type === "m.reaction") {
      if (relation?.rel_type !== "m.annotation") return;
      const prompt = this.prompt(relation.event_id);
      if (prompt) { this.enqueue(prompt, () => this.answer(prompt, String(relation.key ?? ""), event)); return; }
      const menu = this.menu(relation.event_id);
      if (menu) { this.enqueue(menu, () => this.pickModel(menu, String(relation.key ?? ""))); return; }
      if (String(relation.key ?? "").replace(/️/g, "") === STOP_KEY.replace(/️/g, "")) this.stopTapped(String(relation.event_id ?? ""), event);
      return;
    }
    if (event.type !== "m.room.message" || relation?.rel_type === "m.replace") return;
    let place: Place = { roomId, threadId: threadOf(content) };
    if (["m.image", "m.file"].includes(content.msgtype)) { this.stage(place, event); return; }
    if (content.msgtype === "m.audio") { this.enqueue(place, () => this.voice(place, event)); return; }
    if (content.msgtype !== "m.text") return;
    const prompt = this.prompt(relation?.["m.in_reply_to"]?.event_id);
    let text = plainBody(content);
    if (prompt) { this.enqueue(prompt, () => this.answer(prompt, text, event)); return; }
    const menu = this.menu(relation?.["m.in_reply_to"]?.event_id);
    if (menu && choiceIndex(text) >= 0) { this.enqueue(menu, () => this.pickModel(menu, text)); return; }
    if (!place.threadId && mentions(content, this.config.userId)) {
      // @ in the main timeline opens a parallel session, answered in a thread rooted at this message.
      const drafts = this.drafts.get(key(place));
      place = { roomId, threadId: event.event_id };
      if (drafts) { this.drafts.delete(key({ roomId, threadId: "" })); this.drafts.set(key(place), drafts); }
    }
    text = withoutMention(text, this.config.userId, this.displayName);
    if (!text) return;
    const cmd = command(text);
    this.enqueue(place, () => cmd ? this.runCommand(place, cmd, event) : this.submit(place, text, event));
  }

  /** Attachments wait for the next text in their conversation and go with it. */
  private stage(place: Place, event: MatrixEvent): void {
    const content = event.content;
    const list = this.drafts.get(key(place)) ?? [];
    this.drafts.set(key(place), list);
    list.push((async () => {
      try {
        const mimeType = String(content.info?.mimetype ?? (content.msgtype === "m.file" ? "application/octet-stream" : ""));
        if (content.file) throw new Error("加密附件暂不支持");
        if (!ATTACHMENT_TYPES.includes(mimeType)) throw new Error(`不支持的附件类型 ${mimeType || "未知"}`);
        const bytes = await this.matrix.download(String(content.url ?? ""), MAX_BYTES);
        const filename = String(content.filename ?? content.body ?? "attachment").slice(0, 255);
        const ref = await this.control.call("POST", "/attachments", { filename, mimeType, content: bytes.toString("base64") });
        void this.react(place.roomId, event.event_id, "📎");
        return { id: String(ref.id), filename, mimeType, size: Number(ref.size ?? bytes.length) };
      } catch (error) {
        this.say(place, `附件未收下：${describe(error)}`, `attachment-error:${event.event_id}`);
        return undefined;
      }
    })());
  }

  /**
   * A voice message is transcribed by the Control Plane and goes on as the words said, after the room
   * sees what was heard. It runs in the conversation's queue, so it keeps its place among the messages.
   */
  private async voice(place: Place, event: MatrixEvent): Promise<void> {
    const content = event.content;
    if (content.file) { this.say(place, "加密语音暂不支持", `voice-error:${event.event_id}`); return; }
    void this.react(place.roomId, event.event_id, "👂");
    const bytes = await this.matrix.download(String(content.url ?? ""), MAX_BYTES);
    const mimeType = String(content.info?.mimetype ?? "audio/ogg").split(";", 1)[0]!;
    const result = await this.control.call("POST", "/transcriptions", { filename: String(content.body ?? "voice.ogg").slice(0, 255), mimeType,
      content: bytes.toString("base64") }).catch((error) => { throw new Error(`语音没转成文字：${describe(error)}`); });
    const text = String(result.text ?? "").trim();
    if (!text) { this.say(place, "🎙️ 没听清这段语音", `voice:${event.event_id}`); return; }
    this.say(place, `🎙️ ${text}`, `voice:${event.event_id}`);
    const cmd = command(text);
    await (cmd ? this.runCommand(place, cmd, event) : this.submit(place, `（语音转写，可能有听错的字）${text}`, event));
  }

  private enqueue(place: Place, task: () => Promise<void>): void {
    const id = key(place);
    const next = (this.queues.get(id) ?? Promise.resolve()).then(task).catch((error) => {
      log("warn", "Matrix message not handled", { error: describe(error) });
      this.say(place, `未执行：${describe(error)}`);
    });
    this.queues.set(id, next);
    void next.finally(() => { if (this.queues.get(id) === next) this.queues.delete(id); });
  }

  private conversation(place: Place): Promise<Json> {
    return this.control.call("GET", `/conversations/${CONNECTOR}/${enc(place.roomId)}?threadId=${enc(place.threadId)}`);
  }

  private async submit(place: Place, text: string, event: MatrixEvent): Promise<void> {
    const conversation = await this.conversation(place);
    if (conversation.problem && !conversation.setup) { this.say(place, problemText(conversation)); return; }
    const pending = this.drafts.get(key(place)) ?? [];
    this.drafts.delete(key(place));
    const attachments = (await Promise.all(pending)).filter((item): item is Attachment => Boolean(item)).slice(0, MAX_ATTACHMENTS);
    const extra = attachments.length ? { attachments } : {};
    text = await this.withNotices(place, text, conversation.sessionId ?? undefined);
    // The turn this message starts puts its ⏹ here; a message that joins a running turn gets one at once.
    this.awaiting.set(key(place), event.event_id);
    const choice = this.choice(place, conversation.sessionId ?? undefined);
    const model = choice?.pending ? { model: choice.model } : {};
    if (conversation.sessionId) {
      const sessionId = String(conversation.sessionId);
      const turn = (body: Json, suffix = "") => this.control.call("POST", `/sessions/${enc(sessionId)}/turns`,
        { input: text, delivery: "auto", ...extra, ...body }, `matrix:turn:${hash(event.event_id)}${suffix}`);
      try {
        // A model cannot change inside a running turn: the message joins it and the choice waits for the next one.
        let switched = Boolean(choice?.pending);
        const accepted = await turn(model).catch((error) => {
          if (!switched || !(error instanceof ControlError && error.code === "model_not_applicable")) throw error;
          switched = false;
          return turn({}, ":joined");
        });
        await this.control.settle(accepted);
        if (switched) { choice!.pending = false; choice!.sessionId = sessionId; this.scheduleSave(); }
      } catch (error) {
        if (this.awaiting.get(key(place)) === event.event_id) this.awaiting.delete(key(place));
        throw error;
      }
      if (this.state.stops?.[sessionId] && this.awaiting.get(key(place)) === event.event_id) {
        this.awaiting.delete(key(place));
        this.offerStop(sessionId, place, event.event_id);
      }
      return;
    }
    if (!conversation.target) { this.say(place, problemText(conversation)); return; }
    if (conversation.setup) this.say(place, `这个房间还没绑定项目，先由 ${conversation.target.workerId}（${conversation.target.workspace}）帮你建作用域；绑定后下一条消息开新会话。`);
    const created = await this.control.settle(await this.control.call("POST", "/sessions", {
      workerId: conversation.target.workerId, workspace: conversation.target.workspace,
      input: conversation.setup ? setupInput(place.roomId, text) : text,
      memoryScope: conversation.scope?.id, ...model, ...extra }, `matrix:create:${hash(event.event_id)}`), 180_000);
    const sessionId = String(created.sessionId);
    if (choice) { choice.pending = false; choice.sessionId = sessionId; this.scheduleSave(); }
    await this.control.call("PUT", `/conversations/${CONNECTOR}/${enc(place.roomId)}`, { threadId: place.threadId, sessionId });
    this.bindPlace(sessionId, place);
  }

  /** Interrupt the session's running turn and wait until it has really ended. */
  private async stopActive(sessionId: string, keySuffix: string): Promise<boolean> {
    const session = await this.control.call("GET", `/sessions/${enc(sessionId)}`);
    const turnId = typeof session.activeTurnId === "string" ? session.activeTurnId : undefined;
    if (!turnId) return false;
    try {
      await this.control.settle(await this.control.call("POST", `/sessions/${enc(sessionId)}/interrupt`,
        { expectedTurnId: turnId }, `matrix:stop:${hash(keySuffix)}`));
    } catch (error) {
      if (!(error instanceof ControlError && ["no_active_turn", "turn_changed"].includes(error.code))) throw error;
    }
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; await pause(300)) {
      const current = await this.control.call("GET", `/sessions/${enc(sessionId)}`);
      if (current.activeTurnId !== turnId) return true;
    }
    throw new Error("停止请求已发送，但 turn 尚未结束");
  }

  /** Put ⏹ under the user's message; tapping it stops the session's running turn. */
  private offerStop(sessionId: string, place: Place, eventId: string): void {
    const stops = this.state.stops ??= {};
    const offer = stops[sessionId] ??= { roomId: place.roomId, threadId: place.threadId, targets: [], reactions: [] };
    if (offer.targets.includes(eventId)) return;
    offer.targets.push(eventId);
    this.scheduleSave();
    this.send(place.roomId, "m.reaction", { "m.relates_to": { rel_type: "m.annotation", event_id: eventId, key: STOP_KEY } },
      `stop-offer:${sessionId}:${eventId}`, (reaction) => {
        // The turn may have ended while the reaction was on its way.
        if (this.state.stops?.[sessionId] === offer) { offer.reactions.push(reaction); this.scheduleSave(); }
        else void this.matrix.redact(place.roomId, reaction, `withdraw-${hash(reaction)}`).catch(() => undefined);
      });
  }

  /** The turn ended: take its ⏹ back. */
  private withdrawStop(sessionId: string): void {
    const offer = this.state.stops?.[sessionId];
    if (!offer) return;
    delete this.state.stops![sessionId];
    for (const reaction of offer.reactions) void this.matrix.redact(offer.roomId, reaction, `withdraw-${hash(reaction)}`).catch(() => undefined);
    this.scheduleSave();
  }

  private stopTapped(eventId: string, event: MatrixEvent): void {
    const entry = Object.entries(this.state.stops ?? {}).find(([, offer]) => offer.targets.includes(eventId));
    if (!entry) return;
    const [sessionId, offer] = entry, place = { roomId: offer.roomId, threadId: offer.threadId };
    // Not queued behind the conversation's messages: a stop must not wait for them.
    void this.stopActive(sessionId, `tap:${event.event_id}`)
      .then((stopped) => { if (stopped) this.say(place, "已停止。", `stopped:${event.event_id}`); })
      .catch((error) => this.say(place, `停止失败：${describe(error)}`));
  }

  private async runCommand(place: Place, cmd: Command, event: MatrixEvent): Promise<void> {
    const room = `/conversations/${CONNECTOR}/${enc(place.roomId)}`;
    if (cmd.name === "help") {
      this.say(place, [
        "直接发消息就是继续当前会话；turn 运行时发的消息会补充进这个 turn。运行中你的消息下有 ⏹，点一下就停止。",
        "`!new [pi|codex|claude|grok] [模型]` 下一条消息开新会话（默认沿用上次的 agent 和默认模型）；换行后写内容就直接开",
        "`!stop` 停止当前 turn　`!status` 查看绑定　`!bind <scope> [机器:/路径]` 把房间绑定到记忆作用域",
        "`!model` 查看可用模型　`!model <provider/模型>` 从下一个 turn 起换模型（`!model default` 换回默认）",
        "主时间线里 @我 会开一个并行会话，在线程里回复；线程里的消息只发给该线程的会话。`@我 !new claude opus` 换行写内容，就用指定的 agent 和模型开；线程里的 `!new`、`!model` 只管这个线程。",
        "先发图片/文件再发文字，附件会随这条文字一起提交。审批和提问：回复对应消息或添加提示中的反应。",
      ].join("\n"));
    } else if (cmd.name === "new") {
      // `!new [agent] [model]`: a first word that names no agent is the model.
      const [first, ...rest] = cmd.args;
      const agent = first && AGENTS.has(first.toLowerCase()) ? first.toLowerCase() : undefined;
      const model = (agent ? rest : cmd.args).join(" ");
      const conversation = await this.control.call("PUT", room, { threadId: place.threadId, sessionId: null, ...(agent ? { agent } : {}) });
      for (const [sessionId, bound] of this.places) if (key(bound) === key(place)) this.places.delete(sessionId);
      this.forgetModel(place);
      // Lines after the command are the new session's first message, sent at once.
      const opening = { agent: String(conversation.agent), now: Boolean(cmd.rest) };
      const chosen = model ? await this.chooseModel(place, model, opening) : (this.say(place, `好的，${opening.now ? "" : "下一条消息"}用 ${opening.agent} 开新会话。`), true);
      if (cmd.rest && !chosen) this.say(place, "模型还没定下来，后面的内容没有发出；选好模型后再发一次。");
      else if (cmd.rest) await this.submit(place, cmd.rest, event);
    } else if (cmd.name === "stop") {
      const conversation = await this.conversation(place);
      const stopped = conversation.sessionId ? await this.stopActive(String(conversation.sessionId), `stop:${event.event_id}`) : false;
      this.say(place, stopped ? "已停止。" : "现在没有正在运行的 turn。");
    } else if (cmd.name === "status") {
      const conversation = await this.conversation(place);
      const session = conversation.sessionId ? await this.control.call("GET", `/sessions/${enc(conversation.sessionId)}`).catch(() => undefined) : undefined;
      this.say(place, [
        `作用域：${conversation.scope ? `${conversation.scope.title}（${conversation.scope.id}）` : "未绑定"}`,
        `会话：${conversation.sessionId ?? "下一条消息时创建"}${session ? `，${session.status}` : ""}`,
        `Worker：${session?.workerId ?? conversation.target?.workerId ?? "—"}　目录：${session?.workspace ?? conversation.target?.workspace ?? "—"}`,
        `新会话 agent：${conversation.agent}`,
        `模型：${modelText(this.choice(place, conversation.sessionId ?? undefined))}`,
        ...(conversation.problem ? [problemText(conversation)] : []),
      ].join("\n"));
    } else if (cmd.name === "model") {
      await this.chooseModel(place, cmd.args.join(" ") || undefined);
    } else if (cmd.name === "bind") {
      const [scopeId, location] = cmd.args;
      if (!scopeId) { this.say(place, "用法：`!bind <scope> [机器:/路径]`"); return; }
      const conversation = await this.control.call("POST", `${room}/bind`, { scopeId, ...(location ? { location } : {}) });
      // Binding an unbound room ends its setup sessions; they no longer report here.
      if (!conversation.sessionId) {
        for (const [sessionId, bound] of this.places) if (bound.roomId === place.roomId) this.places.delete(sessionId);
        this.forgetModel(place);
      }
      this.say(place, `已绑定到 ${conversation.scope?.title ?? scopeId}（${scopeId}）。${conversation.problem ? problemText(conversation)
        : conversation.sessionId ? "" : `下一条消息用 ${conversation.agent} 在 ${conversation.target?.workspace} 开新会话。`}`);
    }
  }

  /**
   * `!model` lists the worker's models; `!model <id>` picks one (a bare id matching one catalog entry is enough, `default`
   * names the catalog's default) for the next turn that starts. Otherwise the words given find it: one match is taken, several are
   * listed to pick from. An offline worker's catalog is unknown, so the id is taken as given.
   */
  /** Whether a model was chosen. `opening` is a `!new` naming it: the reply says the new session starts with it. */
  private async chooseModel(place: Place, wanted?: string, opening?: { agent: string; now: boolean }): Promise<boolean> {
    const conversation = await this.conversation(place);
    const sessionId = conversation.sessionId ? String(conversation.sessionId) : undefined;
    const session = sessionId ? await this.control.call("GET", `/sessions/${enc(sessionId)}`).catch(() => undefined) : undefined;
    const workerId = session?.workerId ?? conversation.target?.workerId;
    const catalog: CatalogModel[] | undefined = workerId
      ? await this.control.call("GET", `/workers/${enc(String(workerId))}/models`).then((value) => value.models, () => undefined) : undefined;
    const current = this.choice(place, sessionId);
    if (!wanted) { this.offerModels(place, `模型：${modelText(current)}`, workerId, catalog, current); return false; }
    const isDefault = wanted.toLowerCase() === "default";
    const exact = isDefault ? catalog?.find((item) => item.isDefault)
      : catalog?.find((item) => item.id === wanted) ?? only(catalog?.filter((item) => item.model === wanted || item.id.endsWith(`/${wanted}`)));
    const matches = exact || isDefault || !catalog ? [] : search(catalog, wanted);
    const found = exact ?? only(matches);
    if (catalog && !found) {
      if (matches.length) this.offerModels(place, `\`${wanted}\` 匹配到 ${matches.length} 个模型，选一个：`, workerId, matches, current);
      else this.offerModels(place, `没有找到模型 \`${wanted}\`。`, workerId, catalog, current);
      return false;
    }
    if (!catalog && isDefault) { this.say(place, "拿不到这个 worker 的模型列表，不知道默认模型是哪个；请直接写模型 id。"); return false; }
    const model = found?.id ?? wanted;
    (this.state.models ??= {})[key(place)] = { model, sessionId, pending: true };
    this.scheduleSave();
    const unchecked = catalog ? "" : "（拿不到模型列表，未核对）";
    this.say(place, opening ? `好的，${opening.now ? "" : "下一条消息"}用 ${opening.agent} 开新会话，模型 ${model}${unchecked}。`
      : `好的，${session?.activeTurnId ? "当前 turn 结束后，" : ""}下一条消息起用 ${model}${unchecked}。`);
    return true;
  }

  /** List the worker's models under `lead`; the first ten carry number reactions, so one tap picks a model. */
  private offerModels(place: Place, lead: string, workerId: unknown, catalog: CatalogModel[] | undefined, current?: ModelChoice): void {
    if (!catalog?.length) { this.say(place, lead); return; }
    const lines = catalog.map((item, i) => `${NUMBER_KEYS[i] ?? "-"} \`${item.id}\`${item.isDefault ? "（默认）" : ""}${current?.model === item.id ? " ←" : ""}`);
    const menu: ModelMenu = { eventId: "", roomId: place.roomId, threadId: place.threadId,
      models: catalog.slice(0, NUMBER_KEYS.length).map((item) => item.id), offered: [] };
    for (const old of this.state.menus ?? []) if (key(old) === key(place)) this.withdraw(old);
    this.state.menus = [...(this.state.menus ?? []).filter((old) => key(old) !== key(place)), menu].slice(-50);
    this.say(place, `${lead}\n\n可用模型（${workerId}）：\n${lines.join("\n")}\n\n点数字反应或回复数字即可选择。`, undefined, (eventId) => {
      menu.eventId = eventId;
      for (const choice of NUMBER_KEYS.slice(0, menu.models.length)) this.send(place.roomId, "m.reaction",
        { "m.relates_to": { rel_type: "m.annotation", event_id: eventId, key: choice } }, `menu:${eventId}:${choice}`,
        (reaction) => { menu.offered.push(reaction); this.scheduleSave(); });
      this.scheduleSave();
    });
  }

  private menu(eventId: unknown): ModelMenu | undefined {
    return typeof eventId === "string" ? this.state.menus?.find((menu) => menu.eventId === eventId) : undefined;
  }

  /** A tapped or replied number picks that model like `!model <id>`; the listing's reactions then go away. */
  private async pickModel(menu: ModelMenu, reply: string): Promise<void> {
    const model = menu.models[choiceIndex(reply)];
    if (!model) { this.say(menu, `请选 1-${menu.models.length} 里的数字。`); return; }
    this.withdraw(menu);
    this.state.menus = (this.state.menus ?? []).filter((open) => open !== menu);
    this.scheduleSave();
    await this.chooseModel(menu, model);
  }

  /** The model chosen for the conversation's session; a choice made for a session it no longer continues is dropped. */
  private choice(place: Place, sessionId?: string): ModelChoice | undefined {
    const choice = this.state.models?.[key(place)];
    if (choice?.sessionId && choice.sessionId !== sessionId) { this.forgetModel(place); return undefined; }
    return choice;
  }

  private forgetModel(place: Place): void {
    if (!this.state.models?.[key(place)]) return;
    delete this.state.models[key(place)];
    this.scheduleSave();
  }

  // ---- Agent Bridge → Matrix ------------------------------------------------

  private async streamLoop(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.control.stream(this.state.cursor, this.abort.signal, (item) => {
          this.state.cursor = item.cursor; this.scheduleSave();
          try { this.project(item); } catch (error) { log("warn", "Unable to forward an event", { error: describe(error) }); }
        });
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof ControlError && (error.code === "cursor_expired" || error.code === "invalid_cursor")) this.state.cursor = undefined;
        log("warn", "Agent Bridge stream ended; reconnecting", { error: describe(error) });
      }
      await pause(3_000);
    }
  }

  private project(item: StreamItem): void {
    if (item.type === "notice.upserted") { this.postNotice(item.data as Notice); return; }
    const sessionId = item.sessionId;
    if (!sessionId) return;
    if (item.type === "session.deleted") { this.places.delete(sessionId); this.withdrawStop(sessionId); return; }
    const place = this.places.get(sessionId);
    if (!place) {
      if (item.type !== "session.event.appended") return;
      // A session this connector just created reports before its binding is stored; one the Control Plane
      // bound itself (a webhook handing a room message to a new session) is found by reading the bindings again.
      const buffered = this.orphans.get(sessionId) ?? [];
      buffered.push(item);
      this.orphans.delete(sessionId); this.orphans.set(sessionId, buffered.slice(-200));
      while (this.orphans.size > 50) this.orphans.delete(this.orphans.keys().next().value!);
      void this.refreshBindings();
      return;
    }
    if (item.type === "approval.upserted" || item.type === "user_input.upserted") { this.pending(place, item); return; }
    if (item.type !== "session.event.appended") return;
    const event = item.data as { type: string; turnId?: string; payload: Json };
    if (event.type === "turn.started") {
      this.setTyping(sessionId, place, true); this.turnStarted.set(sessionId, Date.now());
      const target = this.awaiting.get(key(place));
      if (target) { this.awaiting.delete(key(place)); this.offerStop(sessionId, place, target); }
    }
    else if (event.type === "message.completed" && event.payload.role === "assistant" && typeof event.payload.text === "string")
      this.lastText.set(sessionId, event.payload.text);
    else if (event.type === "turn.completed" || event.type === "turn.failed" || event.type === "turn.interrupted") {
      this.setTyping(sessionId, place, false);
      this.withdrawStop(sessionId);
      const text = this.lastText.get(sessionId) ?? (typeof event.payload.summary === "string" ? event.payload.summary : "");
      this.lastText.delete(sessionId);
      const id = `${sessionId}:${event.turnId ?? item.cursor}`;
      const started = this.turnStarted.get(sessionId);
      this.turnStarted.delete(sessionId);
      if (event.type === "turn.completed" && text) void this.signed(sessionId, started).then((note) => this.say(place, text, `answer:${id}`, undefined, note));
      if (event.type === "turn.failed") {
        const error = event.payload.error?.message ?? event.payload.error ?? event.payload.summary ?? "未知错误";
        this.say(place, `执行失败：${typeof error === "string" ? error : JSON.stringify(error)}${text && text !== error ? `\n\n${text}` : ""}`, `failed:${id}`);
      }
    }
  }

  /** Notices queued while this process was away: the stream only replays from its saved cursor. */
  private async postPending(): Promise<void> {
    try {
      const rows = (await this.control.call("GET", `/notices?connector=${CONNECTOR}&undelivered=1&limit=200`)).data as Notice[];
      for (const row of rows) this.postNotice(row);
    } catch (error) { log("warn", "Unable to list pending notices; the next restart retries", { error: describe(error) }); }
  }

  /**
   * Post a notice once and report where it went. A notice that speaks for a session starts a
   * thread bound to that session, so replying there continues it.
   */
  private postNotice(notice: Notice): void {
    if (notice.connector !== CONNECTOR || notice.deliveredAt || this.posting.has(notice.id)) return;
    this.posting.add(notice.id);
    const place = { roomId: notice.roomId, threadId: notice.threadId };
    this.say(place, notice.text, `notice:${notice.id}`, (eventId) => void (async () => {
      await this.control.call("PUT", `/notices/${enc(notice.id)}`, { eventId });
      const sessionId = notice.sessionId;
      if (sessionId && !place.threadId && !this.places.has(sessionId)) {
        const thread = { roomId: place.roomId, threadId: eventId };
        // The notice already carries the turns that ended before it (an automation's result is its last reply);
        // replaying them would post that reply again in the thread. Only a turn still running goes on there.
        const buffered = this.orphans.get(sessionId) ?? [];
        const ended = buffered.findLastIndex((item) => ["turn.completed", "turn.failed", "turn.interrupted"].includes(String(item.data?.type)));
        if (ended >= 0) this.orphans.set(sessionId, buffered.slice(ended + 1));
        await this.control.call("PUT", `/conversations/${CONNECTOR}/${enc(place.roomId)}`, { threadId: eventId, sessionId });
        this.bindPlace(sessionId, thread);
      }
    })().catch((error) => log("warn", "Notice posted but not recorded", { noticeId: notice.id, error: describe(error) })));
  }

  /** Put the room's recent notices before the user's words, so a bare "yes" has something to answer. */
  private async withNotices(place: Place, text: string, sessionId?: string): Promise<string> {
    const now = Date.now(), heard = this.state.heard ??= {};
    const after = Math.max(heard[key(place)] ?? 0, now - NOTICE_CONTEXT_MS);
    delete heard[key(place)]; heard[key(place)] = now;
    for (const stale of Object.keys(heard).slice(0, Math.max(0, Object.keys(heard).length - 500))) delete heard[stale];
    this.scheduleSave();
    let rows: Notice[];
    try {
      rows = ((await this.control.call("GET", `/notices?connector=${CONNECTOR}&roomId=${enc(place.roomId)}&threadId=${enc(place.threadId)}`
        + `&after=${after}&limit=${NOTICE_CONTEXT_COUNT}`)).data as Notice[]).filter((row) => row.deliveredAt && row.sessionId !== sessionId);
    } catch (error) { log("warn", "Unable to read the room's notices", { error: describe(error) }); return text; }
    if (!rows.length) return text;
    const time = (ms: number) => new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
    const clip = (value: string) => Array.from(value).length > NOTICE_CONTEXT_CHARS ? `${Array.from(value).slice(0, NOTICE_CONTEXT_CHARS).join("")}…` : value;
    return ["[房间里新近的通知] 你上一轮之后，这里发过这些通知（不是用户写的），供理解用户这条消息：",
      ...rows.map((row) => `- ${time(row.createdAt)} ${clip(row.text).replace(/\n/g, "\n  ")}`), "", "用户消息：", text].join("\n");
  }

  /**
   * Read the Control Plane's room bindings again for sessions this connector does not know, and adopt those bound
   * meanwhile. Each unknown session is looked up twice at most (now, and 6 s later in case its binding was stored
   * just after), then remembered as not a room's.
   */
  private async refreshBindings(): Promise<void> {
    const unknown = [...this.orphans.keys()].filter((id) => !this.notRoom.has(id) && !this.places.has(id));
    if (!unknown.length || this.bindingsReading) return;
    this.bindingsReading = true;
    try {
      for (const row of (await this.control.call("GET", `/conversations/${CONNECTOR}`)).data as Array<Json>)
        if (!this.places.has(row.sessionId) && this.orphans.has(row.sessionId)) this.bindPlace(row.sessionId, { roomId: row.roomId, threadId: row.threadId });
    } catch (error) { log("warn", "Unable to read room bindings", { error: describe(error) }); }
    finally { this.bindingsReading = false; }
    const again = unknown.filter((id) => !this.places.has(id) && !this.lookedUp.has(id));
    for (const id of unknown) if (!this.places.has(id)) { if (this.lookedUp.has(id)) this.notRoom.add(id); else this.lookedUp.add(id); }
    for (const set of [this.notRoom, this.lookedUp]) while (set.size > 1_000) set.delete(set.values().next().value!);
    if (again.length) setTimeout(() => void this.refreshBindings(), 6_000).unref();
  }

  private bindPlace(sessionId: string, place: Place): void {
    for (const [other, bound] of this.places) if (key(bound) === key(place)) this.places.delete(other);
    this.places.set(sessionId, place);
    const buffered = this.orphans.get(sessionId) ?? [];
    this.orphans.delete(sessionId);
    for (const item of buffered) this.project(item);
  }

  private setTyping(sessionId: string, place: Place, on: boolean): void {
    clearInterval(this.typing.get(sessionId));
    this.typing.delete(sessionId);
    const send = (value: boolean) => void this.matrix.typing(place.roomId, this.config.userId, value).catch(() => undefined);
    send(on);
    if (on) { const timer = setInterval(() => send(true), 25_000); timer.unref(); this.typing.set(sessionId, timer); }
  }

  private pending(place: Place, item: StreamItem): void {
    const row = item.data, id = String(row.id);
    const prompts = this.state.prompts ??= [];
    if (row.status !== "pending") {
      const prompt = prompts.find((item) => item.id === id);
      if (prompt && !prompt.resolved) {
        prompt.resolved = String(row.status);
        this.withdraw(prompt);
        this.collapse(prompt);
        // Answered here, the ✔️ already says so; anything else (expired with a restart, answered elsewhere) is said in words.
        if (!this.answering.delete(id)) this.say(prompt, row.status === "expired" ? "⌛ 这条请求已失效（agent 重启或超时），需要的话让它重新来一次。"
          : `这条请求已在别处处理（${row.status === "denied" ? "拒绝" : "已处理"}）。`, `resolved:${id}`);
        this.scheduleSave();
      }
      return;
    }
    if (prompts.some((prompt) => prompt.id === id)) return;
    let text: string, brief: string | undefined;
    const kind = item.type === "approval.upserted" ? "approval" : "user_input";
    if (kind === "approval") {
      const names: Record<string, string> = { allow: "允许", deny: "拒绝", "allow-session": "本会话允许整个工具", "allow-always": "永久允许整个工具",
        "allow-similar": "允许类似的操作（以后自动放行）", "allow-session-all": "本会话全部允许（之后都不再问）" };
      const choices = (row.choices ?? []) as string[];
      const risk: Record<string, string> = { low: "🟢 低", medium: "🟡 中", high: "🔴 高" };
      const analysis = row.analysis as Json | undefined;
      const explained = analysis ? `\n\n🤖 **审核员**：${String(analysis.what ?? "")}\n风险：${risk[String(analysis.risk)] ?? String(analysis.risk)}　${String(analysis.reason ?? "")}` : "";
      const { title, detail } = approvalParts(String(row.summary ?? ""));
      brief = title;
      text = `**需要审批**：${title}${detail ? `\n\n${codeBlock(detail, title === "Bash" ? "sh" : "")}` : ""}${explained}\n\n${choices.map((choice, i) => `${NUMBER_KEYS[i] ?? i + 1} ${names[choice] ?? choice}`).join("\n")}\n\n回复数字，或添加对应反应（✅ 允许 / ❌ 拒绝）。`;
    } else {
      const questions = (row.questions ?? []) as Json[];
      if (questions.some((question) => question.isSecret)) text = "agent 在等一个秘密输入，请到本地客户端回答。";
      else text = questions.map((question, i) => `${questions.length > 1 ? `${i + 1}. ` : ""}${question.question}\n${((question.options ?? []) as Json[])
        .map((option, j) => `${NUMBER_KEYS[j] ?? j + 1} ${option.label}${option.description ? `：${option.description}` : ""}`).join("\n")}`).join("\n\n")
        + (questions.length > 1 ? "\n\n回复本消息，逐行写：`1: 答案`、`2: 答案`" : "\n\n回复本消息作答；有选项时也可回复数字或添加对应反应。");
    }
    const prompt: Prompt = { eventId: "", roomId: place.roomId, threadId: place.threadId, kind, id,
      ...(kind === "approval" ? { choices: row.choices, brief } : { questions: row.questions }) };
    prompts.push(prompt);
    this.state.prompts = prompts.slice(-200);
    const offer = kind === "approval" ? ((row.choices ?? []) as string[]).map((_, i) => NUMBER_KEYS[i]).filter((key): key is string => Boolean(key))
      : ((row.questions ?? []) as Json[]).length === 1 && !(row.questions as Json[])[0]!.isSecret
        ? (((row.questions as Json[])[0]!.options ?? []) as Json[]).map((_, i) => NUMBER_KEYS[i]).filter((key): key is string => Boolean(key)) : [];
    this.say(place, text, `pending:${id}`, (eventId) => {
      prompt.eventId = eventId; prompt.offered = [];
      // One-tap answers, like Hermes: the choices are already there as reactions; they go away once answered.
      for (const key of offer) this.send(place.roomId, "m.reaction", { "m.relates_to": { rel_type: "m.annotation", event_id: eventId, key } },
        `offer:${id}:${key}`, (reaction) => { prompt.offered!.push(reaction); this.scheduleSave(); });
      this.scheduleSave();
    });
  }

  /** Take back the offered reactions of a resolved prompt or a used model listing. */
  private withdraw(prompt: { roomId: string; offered?: string[] }): void {
    for (const reaction of prompt.offered ?? []) void this.matrix.redact(prompt.roomId, reaction, `withdraw-${hash(reaction)}`).catch(() => undefined);
    prompt.offered = [];
  }

  /** Edit a resolved approval down to one line: the command block and choices are no longer needed. */
  private collapse(prompt: Prompt): void {
    if (prompt.kind !== "approval" || !prompt.eventId || prompt.brief === undefined) return;
    const outcome: Record<string, string> = { accepted: "✅ 已允许", denied: "❌ 已拒绝", expired: "⌛ 已失效", resolved_elsewhere: "☑️ 已在别处处理" };
    this.send(prompt.roomId, "m.room.message", replacement(prompt.eventId, `${outcome[prompt.resolved ?? ""] ?? `☑️ ${prompt.resolved}`}　审批：${prompt.brief}`),
      `collapse:${prompt.id}`);
  }

  private prompt(eventId: unknown): Prompt | undefined {
    return typeof eventId === "string" ? this.state.prompts?.find((prompt) => prompt.eventId === eventId) : undefined;
  }

  private async answer(prompt: Prompt, reply: string, event: MatrixEvent): Promise<void> {
    // Keycap emoji arrive with or without the U+FE0F variation selector.
    const value = choiceText(reply);
    if (prompt.resolved) { this.say(prompt, prompt.resolved === "expired" ? "这条请求已经失效了。" : "这条请求已经处理过了。"); return; }
    const number = choiceIndex(value);
    const answerKey = `matrix:answer:${hash(event.event_id)}`;
    try {
      if (prompt.kind === "approval") {
        const aliases: Record<string, string> = { "✅": "allow", "👍": "allow", "❌": "deny", "👎": "deny", 允许: "allow", 拒绝: "deny" };
        const choices = prompt.choices ?? [];
        const choice = number >= 0 ? choices[number] : aliases[value] ?? value;
        if (!choice || !choices.includes(choice)) { this.say(prompt, "请用这条审批提供的选项回答。"); return; }
        this.answering.add(prompt.id);
        await this.control.call("POST", `/approvals/${enc(prompt.id)}/decision`, { choice }, answerKey);
      } else {
        const questions = prompt.questions ?? [];
        if (questions.some((question) => question.isSecret)) { this.say(prompt, "秘密输入请到本地客户端回答。"); return; }
        const answers: Record<string, { answers: string[] }> = {};
        for (const [index, question] of questions.entries()) {
          const raw = questions.length === 1 ? value
            : value.split("\n").map((line) => /^(\d+)\s*[:：]\s*(.*)$/.exec(line.trim())).find((match) => match && Number(match[1]) === index + 1)?.[2]?.trim();
          if (!raw) { this.say(prompt, "多个问题请逐行回复：`1: 答案`、`2: 答案`"); return; }
          const options = (question.options ?? []) as Json[];
          const pick = (text: string) => {
            const n = NUMBER_KEYS.indexOf(text) >= 0 ? NUMBER_KEYS.indexOf(text) : /^\d+$/.test(text) ? Number(text) - 1 : -1;
            return n >= 0 && options[n] ? String(options[n]!.label) : text;
          };
          answers[String(question.id)] = { answers: options.length && /^\d+(\s*[,，]\s*\d+)+$/.test(raw) ? raw.split(/[,，]/).map((part) => pick(part.trim())) : [pick(raw)] };
        }
        this.answering.add(prompt.id);
        await this.control.call("POST", `/user-input/${enc(prompt.id)}/response`, { answers }, answerKey);
      }
      void this.react(prompt.roomId, event.event_id, "✔️");
    } catch (error) {
      if (error instanceof ControlError && error.status === 404 || error instanceof ControlError && /already_resolved/.test(error.code))
        this.say(prompt, "这条请求已经处理过了。");
      else throw error;
    }
  }

  // ---- output ---------------------------------------------------------------

  /** The footer for a session's reply; a failed lookup only drops the footer, never the reply. */
  private async signed(sessionId: string, started?: number): Promise<string | undefined> {
    try {
      const session = await this.control.call("GET", `/sessions/${enc(sessionId)}`), place = this.places.get(sessionId);
      const choice = place ? this.state.models?.[key(place)] : undefined;
      const chosen = choice && !choice.pending && choice.sessionId === sessionId ? choice.model : undefined;
      return footer({ ...session, model: session.model ?? chosen }, started);
    } catch { return undefined; }
  }

  /** Send in order; `id` makes the Matrix transaction stable, so a retried send is not duplicated. The footer goes on the last piece. */
  private say(place: Place, text: string, id?: string, sent?: (eventId: string) => void, note?: string): void {
    const base = id ?? `${Date.now()}:${Math.random()}`, parts = split(text);
    parts.forEach((part, index) => this.send(place.roomId, "m.room.message", message(part, place.threadId, "m.text", index === parts.length - 1 ? note : undefined),
      `${base}:${index}`, index === 0 ? sent : undefined));
  }

  private react(roomId: string, eventId: string, emoji: string): void {
    this.send(roomId, "m.reaction", { "m.relates_to": { rel_type: "m.annotation", event_id: eventId, key: emoji } }, `react:${eventId}:${emoji}`);
  }

  private send(roomId: string, type: string, content: Content, id: string, sent?: (eventId: string) => void): void {
    this.outbox = this.outbox.then(async () => {
      for (let attempt = 0; attempt < 5 && !this.stopped; attempt++) {
        try { const eventId = await this.matrix.send(roomId, type, content, `ab-${hash(id)}`); sent?.(eventId); return; }
        catch (error) {
          const permanent = error instanceof MatrixError && error.status >= 400 && error.status < 500 && error.status !== 429;
          log("warn", "Matrix send failed", { roomId, error: describe(error), attempt });
          if (permanent) return;
          await pause(error instanceof MatrixError && error.retryAfterMs ? error.retryAfterMs : 1_000 * 2 ** attempt);
        }
      }
    });
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = undefined; void this.save(); }, 1_000);
    this.saveTimer.unref();
  }

  private async save(): Promise<void> {
    const temporary = `${this.config.stateFile}.tmp`;
    try {
      // The rename would replace whatever stateFile names, so never let it swap out a device node such as /dev/null.
      const existing = await lstat(this.config.stateFile).catch((error) => { if (error.code === "ENOENT") return undefined; throw error; });
      if (existing && !existing.isFile()) {
        log("error", "Connector state file is not a regular file; not saving", { stateFile: this.config.stateFile });
        return;
      }
      await writeFile(temporary, JSON.stringify(this.state), { mode: 0o600 });
      await rename(temporary, this.config.stateFile);
    } catch (error) { log("error", "Unable to save connector state", { error: describe(error) }); }
  }
}

const enc = encodeURIComponent;
const key = (place: Place) => `${place.roomId}|${place.threadId}`;

/** Keycap emoji arrive with or without the U+FE0F variation selector; one form for both. */
function choiceText(reply: string): string {
  return reply.trim().replace(/\uFE0F/g, "").replace(/^(\d)\u20E3$/, (_, digit: string) => NUMBER_KEYS[Number(digit) - 1] ?? digit);
}

/** The 0-based choice a number emoji or a plain number names; -1 for anything else. */
function choiceIndex(reply: string): number {
  const value = choiceText(reply);
  return NUMBER_KEYS.indexOf(value) >= 0 ? NUMBER_KEYS.indexOf(value) : /^\d+$/.test(value) ? Number(value) - 1 : -1;
}

function describe(error: unknown): string {
  if (error instanceof ControlError || error instanceof MatrixError) return error.message || (error as { code?: string }).code || "error";
  return error instanceof Error ? error.message : String(error);
}

/** The first message of a setup session: what the room needs, then the user's words. */
function setupInput(roomId: string, text: string): string {
  return [
    `[Matrix 房间设置] 这条消息来自一个还没绑定记忆作用域的 Matrix 房间（${roomId}）。`,
    "按用户的描述帮这个房间准备作用域和工作目录：已有合适的作用域就用它；没有就用中央记忆的 scope 工具（machine_id + cwd，create=true）为工作目录建一个，目录不存在先建好。",
    "新作用域一定用 scope_hint 给一个能看懂的 id（小写字母、数字和短横线，说明它是什么，如 ops、travel），不要用生成的 id；已经是生成 id（room-xxxx）的，用 scope_rename 改名。",
    "房间由用户在房间里发 `!bind <scope> [机器:/路径]` 绑定；绑定后这次会话结束，下一条消息在该作用域开新会话。最后把要发的那条 `!bind` 命令告诉用户。",
    "", "用户消息：", text,
  ].join("\n");
}

function modelText(choice?: ModelChoice): string {
  if (!choice) return "agent 默认";
  return choice.pending ? `${choice.model}（下一个 turn 起生效）` : choice.model;
}

function only<T>(items?: T[]): T | undefined { return items?.length === 1 ? items[0] : undefined; }

/** Models whose id or name holds every word of `wanted`, case aside: `qwen 27b`, `deepseek-flash`, `opus-4.5`. */
function search(catalog: CatalogModel[], wanted: string): CatalogModel[] {
  const words = wanted.toLowerCase().split(/[\s\-_/.]+/).filter(Boolean);
  return words.length ? catalog.filter((item) => {
    const text = `${item.id} ${item.displayName ?? ""}`.toLowerCase();
    return words.every((word) => text.includes(word));
  }) : [];
}

function problemText(conversation: Json): string {
  if (conversation.problem === "room_unbound" && conversation.setup)
    return `这个房间还没绑定项目，消息会先交给 ${conversation.target?.workerId}（${conversation.target?.workspace}）帮你建作用域；用 \`!bind <scope> [机器:/路径]\` 绑定。`;
  if (conversation.problem === "room_unbound") return "这个房间还没绑定项目。用 `!bind <scope>` 把它绑定到一个记忆作用域。";
  if (conversation.problem === "scope_has_no_workspace")
    return `作用域 ${conversation.scope?.id} 没有可用的工作目录。用 \`!bind ${conversation.scope?.id} <机器>:/路径\` 绑定一个。`;
  if (conversation.problem === "memory_unavailable") return "Control Plane 没有启用中央记忆，无法确定房间对应的项目。";
  return String(conversation.problem ?? "");
}
