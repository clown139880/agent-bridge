import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  workerId as buildWorkerId,
  type AgentType, type ActionKind, type ActionResultMessage, type ApprovalChoice, type SessionActivityStatus,
  type SessionState, type StructuredSessionEventMessage, type TurnStatus, type UserInputQuestion,
} from "@agent-bridge/protocol";
import { decodeEventBody, encodeEventBody, EVENT_COLUMNS, eventWire, indexEvent, redactSecrets, RESUME_PROMPT_PREFIX, type EventRow } from "./events.js";
import { normalizeProjectIdentity } from "./memory.js";
import { markChanged, signalStream, type StreamKind } from "./stream.js";
import { eventById, recordAppendedEvent, recordRevisedEvent, viewChanges, viewEntryItems, viewPage, ViewError } from "./view.js";

/** Settled tool and task work that counts as session activity. Starts and ticks do not, to keep the feed quiet. */
const TOOL_PROGRESS_TYPES = new Set(["command.completed", "file_change.completed", "tool.completed", "task.started", "task.completed"]);
/** Pending rows that hold the session; non-blocking questions are listed but never counted as waiting. */
const BLOCKING_PENDING = "NOT (kind='user_input' AND json_extract(request_json,'$.blocking') IS 0)";
const TERMINAL_TURN_TYPES = new Set(["turn.completed", "turn.failed", "turn.interrupted"]);

export interface RetentionOptions {
  actionsMs: number;
  attachmentsMs: number;
}

export interface StoredAttachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
}

/** One delivery on the realtime feed: an appended session event or a resource's current state. */
export interface StreamItem {
  cursor: string;
  eventId: string;
  type: string;
  resourceKind: string;
  resourceId: string;
  sessionId: string | null;
  payload: unknown;
  createdAt: number;
}

/** Feed position: last delivered `events.id` and last delivered `stream_changes.seq`. */
export interface StreamPosition { events: number; changes: number }

export interface ActionRow {
  actionId: string;
  kind: ActionKind;
  status: "accepted" | "succeeded" | "failed";
  machineId: string;
  sessionId: string | null;
  turnId: string | null;
  resolvedAction?: "steer" | "start_turn";
  error: { code: string; message: string; retryable: boolean } | null;
  createdAt: number;
  updatedAt: number;
}

export interface PendingRow {
  id: string;
  kind: "approval" | "user_input";
  sessionId: string;
  runId: string | null;
  turnId: string | null;
  machineId: string;
  agentType?: string;
  status: string;
  request: Record<string, unknown>;
  decision: Record<string, unknown> | null;
  requestedAt: number;
  resolvedAt: number | null;
}

export interface SessionListQuery {
  statuses?: string[];
  machineId?: string;
  workerId?: string;
  agents?: string[];
  workspace?: string;
  taskId?: string;
  conversationId?: string;
  active?: boolean;
  /** `false` leaves out the sessions automations started; their runs list them (docs/automations-design.zh.md). */
  automations?: boolean;
  updatedAfter?: number;
  dayStart?: number;
  segment?: "recent" | "history" | "all";
  q?: string;
  sort: "updatedAt" | "createdAt" | "lastPromptAt";
  order: "asc" | "desc";
  limit: number;
  cursor?: string;
}

export interface SessionGroupListQuery {
  limit: number;
  cursor?: string;
}

/** A notice waiting for, or already posted by, a chat connector. */
export interface NoticeRow {
  id: string;
  connector: string;
  roomId: string;
  /** "" is the room's main timeline. */
  threadId: string;
  text: string;
  /** How loudly it interrupts where devices have levels (the App). */
  level: NoticeLevel;
  /** Who queued it: `control-plane`, or the principal that posted it. */
  source: string;
  /** The session the notice speaks for; a reply in its thread continues that session. */
  sessionId: string | null;
  /** The connector's message id once posted. */
  eventId: string | null;
  createdAt: number;
  deliveredAt: number | null;
}

export const NOTICE_LEVELS = ["silent", "notice", "alert"] as const;
export type NoticeLevel = typeof NOTICE_LEVELS[number];

const NOTICE_RETENTION_MS = 30 * 86_400_000;

function noticeWire(row: Record<string, unknown>): NoticeRow {
  return { id: String(row.id), connector: String(row.connector), roomId: String(row.room_id), threadId: String(row.thread_id),
    text: String(row.text), level: (NOTICE_LEVELS as readonly string[]).includes(String(row.level)) ? row.level as NoticeLevel : "notice",
    source: String(row.source), sessionId: row.session_id == null ? null : String(row.session_id),
    eventId: row.event_id == null ? null : String(row.event_id), createdAt: Number(row.created_at),
    deliveredAt: row.delivered_at == null ? null : Number(row.delivered_at) };
}

function parseJson<T>(value: unknown, fallback: T): T {
  try { return value == null ? fallback : JSON.parse(String(value)) as T; } catch { return fallback; }
}

function formatStreamCursor(position: StreamPosition): string { return `c:${position.events}:${position.changes}`; }

function promptExcerpt(value: string, limit = 80): string | null {
  const text=value.replace(/\s+/g," ").trim();
  if(!text)return null;
  const points=Array.from(text);
  return points.length<=limit?text:`${points.slice(0,limit).join("")}…`;
}

function encodeCursor(scope: string, values: unknown[]): string {
  return Buffer.from(JSON.stringify({ s: scope, v: values }), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string, scope: string): unknown[] {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { s?: unknown; v?: unknown };
    if (value.s !== scope || !Array.isArray(value.v)) throw new Error();
    return value.v;
  } catch { throw new Error("invalid_cursor"); }
}

function scopeFor(prefix: string, query: unknown): string {
  return `${prefix}:${createHash("sha256").update(JSON.stringify(query)).digest("hex").slice(0, 16)}`;
}

function legacyStatus(activity: SessionActivityStatus, lastTurn?: TurnStatus): string {
  if (activity === "active") return "working";
  if (activity === "waiting_for_input") return "waiting";
  if (activity === "waiting_for_approval") return "blocked";
  if (activity === "error") return "failed";
  if (activity === "idle" && lastTurn === "interrupted") return "stopped";
  if (activity === "idle" && lastTurn === "failed") return "failed";
  if (activity === "idle") return "completed";
  return "unknown";
}

/** The memory scope a session works in, which names its presentation group. */
export interface GroupScope { id: string; title: string }

const UNIT = "\u001f";
/**
 * A run that started session `s`: one created this close to the run's start. Runs that hand their text to a
 * session already there (a room's current session, a task that wakes one) record it too, but did not start it.
 */
const STARTED_BY_RUN = "abs(s.created_at-COALESCE(a.started_at,a.trigger_at))<120000";
/** An automation's session: started by its run and never prompted again. A later prompt is the human taking it over. */
const AUTOMATION_SESSION = `${STARTED_BY_RUN} AND (s.last_prompt_at IS NULL OR s.last_prompt_at<s.created_at+120000)`;
/** Delivered change states kept for the other streams (see changedState). */
const CHANGE_STATES = 2_000;

export class AgentControlStore {
  /**
   * Set by the Control Plane: names chat rooms by their scope's title. Asked once per page, so a list that
   * shows the rooms relaying its sessions reads the scopes once, not per row.
   */
  roomNames?: () => (connector: string, roomId: string) => string | undefined;
  /**
   * Set by the Control Plane: the memory scope bound to a session's repository, else to its location.
   * Without one a session groups by repository identity, else by machine and path. Call `regroupAll`
   * when the scopes change; every other write regroups what it touches.
   */
  groupScope?: (locator: { repository?: string; machineId: string; path: string }) => GroupScope | undefined;
  private readonly statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

  constructor(readonly db: DatabaseSync, readonly retention: RetentionOptions) {}

  /** A prepared statement kept for reuse: the session list runs the same few per row, and preparing them dominated its cost. */
  private sql(text: string): ReturnType<DatabaseSync["prepare"]> {
    let statement = this.statements.get(text);
    if (!statement) this.statements.set(text, statement = this.db.prepare(text));
    return statement;
  }

  /** Run `fn` in the caller's transaction, or in a new one. */
  private within<T>(fn: () => T): T { return this.db.isTransaction ? fn() : this.transaction(fn); }

  /**
   * Decide the group of every session at one machine path. Those sessions decide together: one without a
   * repository identity takes the identity the others agree on. Returns how many sessions moved.
   */
  private regroupLocation(machineId: string, path: string): number {
    const rows = this.sql("SELECT id,project_identity,group_key,group_title FROM sessions WHERE machine_id=? AND project_path=?")
      .all(machineId, path) as Array<{ id: string; project_identity: string | null; group_key: string | null; group_title: string | null }>;
    const identities = new Set(rows.map((row) => row.project_identity?.trim()).filter(Boolean));
    const inherited = identities.size === 1 ? [...identities][0] : undefined;
    let moved = 0;
    for (const row of rows) {
      const identity = row.project_identity?.trim() || inherited;
      const scope = this.groupScope?.({ repository: identity, machineId, path });
      const key = scope ? `scope${UNIT}${scope.id}` : identity ? `repository${UNIT}${identity}` : `location${UNIT}${machineId}${UNIT}${path}`;
      const title = scope?.title ?? null;
      if (row.group_key === key && row.group_title === title) continue;
      this.sql("UPDATE sessions SET group_key=?,group_title=? WHERE id=?").run(key, title, row.id);
      // A session getting its first group is being written already, or was never read with one.
      if (row.group_key !== null) markChanged(this.db, "session", row.id);
      moved++;
    }
    return moved;
  }

  /** Regroup every session, after the memory scopes changed. Returns how many sessions moved. */
  regroupAll(): number {
    return this.within(() => {
      const locations = this.sql("SELECT DISTINCT machine_id,project_path FROM sessions").all() as Array<{ machine_id: string; project_path: string }>;
      return locations.reduce((moved, row) => moved + this.regroupLocation(row.machine_id, row.project_path), 0);
    });
  }

  /** Group sessions written without the store (Store.createSession) before a read relies on their group. */
  private settleGroups(): void {
    if (!this.sql("SELECT 1 FROM sessions WHERE group_key IS NULL LIMIT 1").get()) return;
    this.within(() => {
      for (const row of this.sql("SELECT DISTINCT machine_id,project_path FROM sessions WHERE group_key IS NULL").all() as Array<{ machine_id: string; project_path: string }>)
        this.regroupLocation(row.machine_id, row.project_path);
    });
  }

  /** Record a session's repository identity (normalized); its location regroups when it changed. */
  setProjectIdentity(sessionId: string, projectIdentity?: string): void {
    if (!projectIdentity) return;
    const identity = normalizeProjectIdentity(projectIdentity);
    this.within(() => {
      const row = this.sql("SELECT machine_id,project_path,project_identity FROM sessions WHERE id=?").get(sessionId) as
        { machine_id: string; project_path: string; project_identity: string | null } | undefined;
      if (!row || row.project_identity === identity) return;
      this.sql("UPDATE sessions SET project_identity=? WHERE id=?").run(identity, sessionId);
      markChanged(this.db, "session", sessionId);
      this.regroupLocation(row.machine_id, row.project_path);
    });
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const value = fn(); this.db.exec("COMMIT"); return value; }
    catch (error) { try { this.db.exec("ROLLBACK"); } catch {} throw error; }
  }

  private sequence(table: string): number {
    // sqlite_sequence is the AUTOINCREMENT high-water mark, so it never moves backwards.
    const row = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name=?").get(table) as { seq: number } | undefined;
    return Number(row?.seq ?? 0);
  }

  streamPosition(): StreamPosition { return { events: this.sequence("events"), changes: this.sequence("stream_changes") }; }
  streamCursor(): string { return formatStreamCursor(this.streamPosition()); }

  parseStreamCursor(cursor?: string): StreamPosition {
    if (!cursor) return { events: 0, changes: 0 };
    // Pre-0.6.63 cursors addressed a feed that no longer exists; clients re-snapshot.
    if (/^g:\d+$/.test(cursor)) throw new Error("cursor_expired");
    const match = cursor.match(/^c:(\d+):(\d+)$/);
    if (!match) throw new Error("invalid_cursor");
    const position = { events: Number(match[1]), changes: Number(match[2]) }, high = this.streamPosition();
    if (position.events > high.events || position.changes > high.changes) throw new Error("invalid_cursor");
    return position;
  }

  /**
   * Deliver what happened after `from`: every appended session event, then the present
   * state of every resource that changed. A resource that changed many times is
   * delivered once, as it is now; one that no longer exists is skipped.
   */
  streamAfter(from: StreamPosition, limit = 200): { items: StreamItem[]; position: StreamPosition } {
    const items: StreamItem[] = [];
    let position = { ...from };
    const events = this.db.prepare(`SELECT ${EVENT_COLUMNS} FROM events WHERE id>? ORDER BY id LIMIT ?`)
      .all(position.events, limit) as unknown as EventRow[];
    for (const row of events) {
      position = { ...position, events: row.id };
      items.push({ cursor: formatStreamCursor(position), eventId: `event:${row.id}`, type: "session.event.appended",
        resourceKind: "session", resourceId: row.session_id, sessionId: row.session_id, payload: eventWire(row),
        createdAt: Number(row.created_at) });
    }
    const changes = this.db.prepare("SELECT seq,kind,id FROM stream_changes WHERE seq>? ORDER BY seq LIMIT ?")
      .all(position.changes, Math.max(0, limit - items.length)) as Array<{ seq: number; kind: StreamKind; id: string }>;
    const now = Date.now();
    for (const change of changes) {
      position = { ...position, changes: Number(change.seq) };
      const state = this.changedState(change);
      if (state) items.push({ cursor: formatStreamCursor(position), eventId: `change:${change.seq}`, type: state.type,
        resourceKind: change.kind, resourceId: change.id, sessionId: state.sessionId, payload: state.payload, createdAt: now });
    }
    return { items, position };
  }

  /**
   * The state a change delivers, materialized once for every stream that reads it: each open stream used to
   * rebuild the same session. A later change of the resource replaces its row (stream_changes keeps one per
   * resource), so a kept state is never delivered in place of a newer one.
   */
  private changedState(change: { seq: number; kind: StreamKind; id: string }): ReturnType<AgentControlStore["currentState"]> {
    const seq = Number(change.seq);
    if (this.changeStates.has(seq)) return this.changeStates.get(seq);
    const state = this.currentState(change.kind, change.id);
    this.changeStates.set(seq, state);
    if (this.changeStates.size > CHANGE_STATES) this.changeStates.delete(this.changeStates.keys().next().value!);
    return state;
  }
  private readonly changeStates = new Map<number, ReturnType<AgentControlStore["currentState"]>>();

  private currentState(kind: StreamKind, id: string): { type: string; sessionId: string | null; payload: unknown } | undefined {
    if (kind === "session") {
      const session = this.session(id);
      if (session) return { type: "session.updated", sessionId: id, payload: session };
      const deleted = this.db.prepare("SELECT deleted_at FROM deleted_sessions WHERE session_id=?").get(id) as
        { deleted_at: number } | undefined;
      return deleted ? { type: "session.deleted", sessionId: id, payload: { sessionId: id, deletedAt: Number(deleted.deleted_at) } } : undefined;
    }
    if (kind === "worker") {
      if (this.workerRemoved(id)) return undefined;
      const machineId = id.slice(id.indexOf("@") + 1);
      const machine = this.db.prepare("SELECT * FROM machines WHERE id=?").get(machineId) as Record<string, unknown> | undefined;
      const agent = machine && this.machineAgents(parseJson<string[]>(machine.capabilities, []))
        .find(({ agentType }) => buildWorkerId(agentType, machineId) === id);
      if (!machine || !agent) return undefined;
      return machine.status === "offline"
        ? { type: "worker.offline", sessionId: null, payload: { workerId: id, machineId, status: "offline" } }
        : { type: "worker.upserted", sessionId: null, payload: this.workerWire(machine, agent.agentType, agent.label) };
    }
    if (kind === "run") {
      const run = this.db.prepare("SELECT * FROM worker_runs WHERE id=?").get(id) as Record<string, unknown> | undefined;
      if (!run) return undefined;
      const sessionId = run.session_id ? String(run.session_id) : null;
      return { type: "run.upserted", sessionId, payload: { runId: String(run.id), taskId: run.task_id ?? null,
        conversationId: run.conversation_id ?? null, workerId: buildWorkerId(String(run.agent_type) as AgentType, String(run.machine_id)),
        machineId: String(run.machine_id), agent: String(run.agent_type), workspace: String(run.project_path), sessionId,
        status: String(run.status), error: run.error ?? null, createdAt: Number(run.created_at), updatedAt: Number(run.updated_at) } };
    }
    if (kind === "action") {
      const action = this.action(id);
      return action ? { type: "action.updated", sessionId: action.sessionId, payload: this.actionWire(action) } : undefined;
    }
    if (kind === "notice") {
      const notice = this.notice(id);
      return notice ? { type: "notice.upserted", sessionId: notice.sessionId, payload: notice } : undefined;
    }
    const pending = this.pending(id);
    return pending ? { type: `${pending.kind}.upserted`, sessionId: pending.sessionId, payload: this.pendingWire(pending) } : undefined;
  }

  /** Whether the human let this session do anything without asking. */
  sessionTrusted(sessionId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM session_trust WHERE session_id=?").get(sessionId));
  }

  /** Let a session do anything (`by` is the human principal), or take that back. */
  setSessionTrust(sessionId: string, by: string | null): void {
    if (by) this.db.prepare("INSERT OR IGNORE INTO session_trust(session_id,granted_by,granted_at) VALUES(?,?,?)").run(sessionId, by, Date.now());
    else this.db.prepare("DELETE FROM session_trust WHERE session_id=?").run(sessionId);
    markChanged(this.db, "session", sessionId);
  }

  /**
   * What a session needs a title for: its agent gave none, or only its first prompt (Pi names a session
   * after it). `undefined` once it has a real name or a given one.
   */
  untitled(sessionId: string): { agent: string; prompts: string[]; replies: string[] } | undefined {
    const row = this.db.prepare("SELECT agent_type,title,prompt_summary,auto_title FROM sessions WHERE id=?").get(sessionId) as Record<string, unknown> | undefined;
    if (!row || row.auto_title) return undefined;
    const messages = (this.db.prepare("SELECT body FROM events WHERE session_id=? AND type='message.completed' ORDER BY id LIMIT 12").all(sessionId) as Array<{ body: unknown }>)
      .map((message) => decodeEventBody(message.body)).filter((payload) => typeof payload.text === "string");
    const prompts = messages.filter((payload) => payload.role === "user").map((payload) => String(payload.text));
    if (row.title && !promptLike(String(row.title), String(row.prompt_summary ?? prompts[0] ?? ""))) return undefined;
    if (!row.title && !prompts.length) return undefined;
    if (!prompts.length && row.prompt_summary) prompts.push(String(row.prompt_summary));
    return { agent: String(row.agent_type), prompts, replies: messages.filter((payload) => payload.role === "assistant").map((payload) => String(payload.text)) };
  }

  /** What the conversation is about now: its opening request and its latest messages, for naming it again. */
  titleMaterial(sessionId: string): { prompts: string[]; replies: string[] } {
    const decode = (rows: Array<{ body: unknown }>) => rows.map((row) => decodeEventBody(row.body)).filter((payload) => typeof payload.text === "string");
    const first = decode(this.db.prepare("SELECT body FROM events WHERE session_id=? AND type='message.completed' ORDER BY id LIMIT 4").all(sessionId) as Array<{ body: unknown }>);
    const last = decode(this.db.prepare("SELECT body FROM events WHERE session_id=? AND type='message.completed' ORDER BY id DESC LIMIT 12").all(sessionId) as Array<{ body: unknown }>).reverse();
    const text = (payload: Record<string, unknown>) => String(payload.text).slice(0, 600);
    return { prompts: [...first.filter((payload) => payload.role === "user").slice(0, 1), ...last.filter((payload) => payload.role === "user")].map(text),
      replies: last.filter((payload) => payload.role === "assistant").slice(-4).map(text) };
  }

  /** The human's title for a session (null takes it back); shown over the agent's own and any given one. */
  setManualTitle(sessionId: string, title: string | null): void {
    this.db.prepare("UPDATE sessions SET manual_title=? WHERE id=?").run(title, sessionId);
    markChanged(this.db, "session", sessionId);
  }

  setAutoTitle(sessionId: string, title: string): void {
    this.db.prepare("UPDATE sessions SET auto_title=? WHERE id=?").run(title, sessionId);
    markChanged(this.db, "session", sessionId);
  }

  /** Remember why an approval was answered without the human; kept 30 days. */
  recordApprovalReview(approvalId: string, choice: string, what: string, reason: string): void {
    const now = Date.now();
    this.db.prepare("DELETE FROM approval_reviews WHERE created_at<?").run(now - 30 * 86_400_000);
    this.db.prepare("INSERT OR REPLACE INTO approval_reviews(approval_id,choice,what,reason,created_at) VALUES(?,?,?,?,?)").run(approvalId, choice, what, reason, now);
  }

  approvalReview(approvalId: string): { choice: string; what: string; reason: string } | undefined {
    const row = this.db.prepare("SELECT choice,what,reason FROM approval_reviews WHERE approval_id=?").get(approvalId) as
      { choice: string; what: string; reason: string } | undefined;
    return row && { choice: row.choice, what: row.what, reason: row.reason };
  }

  /** The remote targets the human let a workspace reach (`ssh:root@host`, `windows`). */
  approvalRemotes(machineId: string, workspace: string): string[] {
    return (this.db.prepare("SELECT target FROM approval_remotes WHERE machine_id=? AND workspace=? ORDER BY target")
      .all(machineId, workspace) as Array<{ target: string }>).map((row) => row.target);
  }

  allApprovalRemotes(): Array<{ machineId: string; workspace: string; target: string; grantedBy: string; grantedAt: number }> {
    return (this.db.prepare("SELECT machine_id,workspace,target,granted_by,granted_at FROM approval_remotes ORDER BY machine_id,workspace,target").all() as
      Array<Record<string, unknown>>).map((row) => ({ machineId: String(row.machine_id), workspace: String(row.workspace), target: String(row.target),
      grantedBy: String(row.granted_by), grantedAt: Number(row.granted_at) }));
  }

  /** Let a workspace reach a remote target (`by` is the human principal), or take that back. */
  setApprovalRemote(machineId: string, workspace: string, target: string, by: string | null): void {
    if (by) this.db.prepare("INSERT OR IGNORE INTO approval_remotes(machine_id,workspace,target,granted_by,granted_at) VALUES(?,?,?,?,?)")
      .run(machineId, workspace, target, by, Date.now());
    else this.db.prepare("DELETE FROM approval_remotes WHERE machine_id=? AND workspace=? AND target=?").run(machineId, workspace, target);
  }

  /** The Bridge version a machine last registered with. */
  machineBridgeVersion(machineId: string): string | undefined {
    const row = this.db.prepare("SELECT bridge_version FROM machines WHERE id=?").get(machineId) as { bridge_version: string | null } | undefined;
    return row?.bridge_version ?? undefined;
  }

  updateMachineConnection(machineId: string, bridgeVersion: string | undefined, protocolVersion: number | undefined,
    features: string[] | undefined, sharedSkills?: unknown[]): void {
    const now = Date.now();
    this.transaction(() => {
      this.db.prepare(`UPDATE machines SET bridge_version=?,protocol_version=?,features_json=?,shared_skills_json=?,connected_at=? WHERE id=?`)
        .run(bridgeVersion ?? null, protocolVersion ?? 1, JSON.stringify(features ?? []),
          JSON.stringify(sharedSkills ?? []), now, machineId);
      const machine = this.db.prepare("SELECT * FROM machines WHERE id=?").get(machineId) as Record<string,unknown>;
      for (const { agentType, label } of this.machineAgents(parseJson<string[]>(machine.capabilities, []))) {
        const wire = this.workerWire(machine, agentType, label);
        this.db.prepare("DELETE FROM deleted_workers WHERE worker_id=?").run(String(wire.id));
        markChanged(this.db, "worker", String(wire.id));
      }
      // A disconnect marks every session of the machine offline, but most can be
      // resumed (Claude/pi revive from their transcript) and their workers report
      // only the sessions they hold in memory. Back online, they are idle again; the
      // following snapshot overrides live ones and settles any with a lost turn.
      const restored = this.db.prepare("SELECT id FROM sessions WHERE machine_id=? AND activity_status='offline' AND active_turn_id IS NULL")
        .all(machineId) as Array<{ id: string }>;
      this.db.prepare("UPDATE sessions SET activity_status='idle' WHERE machine_id=? AND activity_status='offline' AND active_turn_id IS NULL").run(machineId);
      for (const session of restored) markChanged(this.db, "session", session.id);
    });
  }

  markMachineOffline(machineId: string): void {
    this.transaction(() => {
      this.db.prepare("UPDATE machines SET status='offline' WHERE id=?").run(machineId);
      const machine = this.db.prepare("SELECT capabilities FROM machines WHERE id=?").get(machineId) as Record<string,unknown> | undefined;
      for (const { agentType } of this.machineAgents(machine ? parseJson<string[]>(machine.capabilities, []) : [])) {
        markChanged(this.db, "worker", buildWorkerId(agentType, machineId));
      }
      const sessions=this.db.prepare("SELECT id FROM sessions WHERE machine_id=?").all(machineId) as Array<{id:string}>;
      this.db.prepare("UPDATE sessions SET activity_status='offline' WHERE machine_id=?").run(machineId);
      for(const session of sessions)markChanged(this.db,"session",session.id);
    });
  }

  upsertSession(machineId: string, state: SessionState): void {
    if (this.isSessionDeleted(state.sessionId)) return;
    this.transaction(() => {
      const exists = this.sql("SELECT machine_id,project_path,group_key FROM sessions WHERE id=?").get(state.sessionId) as
        { machine_id: string; project_path: string; group_key: string | null } | undefined;
      if (exists) {
        // A worker that has not learned the agent's own id omits it (older bridges
        // report the public id instead); neither may overwrite a native id on record.
        this.db.prepare(`UPDATE sessions SET machine_id=?,agent_type=?,project_name=?,project_path=?,
          native_session_id=CASE WHEN (? IS NULL OR ?=id) AND COALESCE(native_session_id,'')<>'' THEN native_session_id ELSE ? END,
          status=?,title=COALESCE(?,title),prompt_summary=COALESCE(?,prompt_summary),source=?,history_completeness=?,
          activity_status=?,active_turn_id=CASE WHEN ? IS NULL AND ? IN ('creating','active','waiting_for_approval','waiting_for_input')
            THEN active_turn_id ELSE ? END,last_turn_status=COALESCE(?,last_turn_status),inventory_seen_at=?,
          updated_at=?,last_response_at=CASE WHEN last_response_at>? THEN ? ELSE last_response_at END WHERE id=?`).run(
          machineId, state.agentType, state.projectName, state.projectPath,
          state.nativeSessionId ?? null, state.nativeSessionId ?? null, state.nativeSessionId ?? null,
          legacyStatus(state.activityStatus, state.lastTurnStatus), state.title ?? null, state.promptSummary ?? null,
          // An inventory that says "running" without naming the turn keeps the turn the events named.
          state.source, state.historyCompleteness, state.activityStatus, state.activeTurnId ?? null, state.activityStatus,
          state.activeTurnId ?? null, state.lastTurnStatus ?? null, Date.now(), state.updatedAt, state.updatedAt, state.updatedAt, state.sessionId);
        const moved = exists.machine_id !== machineId || exists.project_path !== state.projectPath;
        if (moved) this.regroupLocation(exists.machine_id, exists.project_path);
        if (moved || exists.group_key === null) this.regroupLocation(machineId, state.projectPath);
      } else {
        this.db.prepare(`INSERT INTO sessions
          (id,machine_id,agent_type,project_name,project_path,matrix_room_id,matrix_thread_id,native_session_id,
           status,created_at,updated_at,title,prompt_summary,source,history_completeness,activity_status,active_turn_id,
           last_turn_status,inventory_seen_at) VALUES (?,?,?,?,?,'',NULL,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          state.sessionId, machineId, state.agentType, state.projectName, state.projectPath, state.nativeSessionId ?? null,
          legacyStatus(state.activityStatus, state.lastTurnStatus), state.createdAt, state.updatedAt,
          state.title ?? null, state.promptSummary ?? null, state.source, state.historyCompleteness,
          state.activityStatus, state.activeTurnId ?? null, state.lastTurnStatus ?? null, Date.now());
        this.regroupLocation(machineId, state.projectPath);
      }
      markChanged(this.db, "session", state.sessionId);
    });
  }

  updateSessionActivity(sessionId: string, activity: SessionActivityStatus, activeTurnId?: string,
    lastTurnStatus?: TurnStatus, error?: string): void {
    this.transaction(() => {
      this.db.prepare(`UPDATE sessions SET activity_status=?,active_turn_id=?,last_turn_status=COALESCE(?,last_turn_status),
        last_error=?,status=? WHERE id=?`).run(activity, activeTurnId ?? null,
        lastTurnStatus ?? null, error ?? null, legacyStatus(activity, lastTurnStatus), sessionId);
      markChanged(this.db, "session", sessionId);
    });
  }

  /**
   * Whether an event the store refused as a duplicate is a replay of the stored
   * row or a different event under the same id. Replays (a missed ack, a
   * reconnect, Codex re-reading its history) may recompute derived fields such
   * as a summary or a duration, so only what tells two events apart counts: the
   * type, the turn, and a message's role and text.
   */
  duplicateEventConflict(message: StructuredSessionEventMessage): { storedType: string; storedTurnId: string | null } | undefined {
    const row = this.db.prepare("SELECT type,turn_id,body FROM events WHERE session_id=? AND event_id=?")
      .get(message.sessionId, message.eventId) as { type: string; turn_id: string | null; body: unknown } | undefined;
    if (!row) return undefined;
    const payload = message.payload && typeof message.payload === "object" && !Array.isArray(message.payload) ? message.payload : {};
    const stored = decodeEventBody(row.body);
    const same = row.type === message.eventType && (row.turn_id ?? null) === (message.turnId ?? null)
      && (message.eventType !== "message.completed" || (stored.role === payload.role && stored.text === payload.text));
    return same ? undefined : { storedType: row.type, storedTurnId: row.turn_id };
  }

  /**
   * Settle a replay that disagrees with its stored row. When both name the same
   * upstream event (same type, or a turn whose terminal status upstream later
   * revised), the upstream's current view wins: Codex re-reading its history
   * attributes a late item to its real turn, keeps the final message text, and
   * reports the turn's final status. The row keeps its position and time.
   * Returns the conflict when the id names a different kind of event, which
   * stays as stored.
   */
  reconcileReplayedEvent(message: StructuredSessionEventMessage): { storedType: string; storedTurnId: string | null } | undefined {
    const conflict = this.duplicateEventConflict(message);
    if (!conflict) return undefined;
    if (conflict.storedType !== message.eventType
      && !(TERMINAL_TURN_TYPES.has(conflict.storedType) && TERMINAL_TURN_TYPES.has(message.eventType))) return conflict;
    const payload = message.payload && typeof message.payload === "object" && !Array.isArray(message.payload)
      ? message.payload as Record<string, unknown> : {};
    this.transaction(() => {
      const row = this.db.prepare("SELECT id FROM events WHERE session_id=? AND event_id=?")
        .get(message.sessionId, message.eventId) as { id: number };
      const turnId = message.turnId ?? conflict.storedTurnId;
      this.db.prepare("UPDATE events SET type=?,turn_id=?,body=? WHERE id=?")
        .run(message.eventType, turnId, encodeEventBody(message.eventType, payload), row.id);
      recordRevisedEvent(this.db, message.sessionId, row.id, { eventId: message.eventId, type: message.eventType, turnId, payload });
      this.db.prepare("DELETE FROM event_search WHERE rowid=?").run(row.id);
      indexEvent(this.db, { id: row.id, session_id: message.sessionId, type: message.eventType, turn_id: turnId }, payload);
      markChanged(this.db, "session", message.sessionId);
    });
    return undefined;
  }

  /** Store one upstream event, once. Returns the new event id, or false for a replayed or unwanted event. */
  appendSessionEvent(message: StructuredSessionEventMessage): number | false {
    if (this.isSessionDeleted(message.sessionId)) return false;
    return this.transaction(() => {
      const run = this.db.prepare("SELECT id FROM worker_runs WHERE session_id=? ORDER BY created_at DESC LIMIT 1")
        .get(message.sessionId) as { id: string } | undefined;
      const payload = message.payload && typeof message.payload === "object" && !Array.isArray(message.payload)
        ? message.payload as Record<string, unknown> : {};
      const inserted = this.db.prepare(`INSERT OR IGNORE INTO events
        (session_id,event_id,worker_run_id,type,turn_id,item_id,created_at,body) VALUES (?,?,?,?,?,?,?,?)`)
        .run(message.sessionId, message.eventId, run?.id ?? null, message.eventType, message.turnId ?? null,
          message.itemId ?? null, message.timestamp, encodeEventBody(message.eventType, payload));
      if (!inserted.changes) return false;
      const id = Number(inserted.lastInsertRowid);
      indexEvent(this.db, { id, session_id: message.sessionId, type: message.eventType, turn_id: message.turnId ?? null }, payload);
      recordAppendedEvent(this.db, message.sessionId, id, { eventId: message.eventId, type: message.eventType,
        turnId: message.turnId ?? null, payload });
      // Every event moves the session's view revision, which the session resource carries.
      markChanged(this.db, "session", message.sessionId);
      // A prompt counts too: a long turn that only runs tools must not sink below
      // idle sessions until its first reply. Tool progress still never reorders.
      const isReply = (message.eventType === "message.completed" && (payload.role === "assistant" || payload.role === "user"))
        || (message.eventType === "turn.completed" && typeof payload.summary === "string" && payload.summary.trim().length > 0);
      if (isReply && this.db.prepare(`UPDATE sessions SET last_response_at=?,updated_at=?
        WHERE id=? AND (last_response_at IS NULL OR last_response_at<?)`)
        .run(message.timestamp, message.timestamp, message.sessionId, message.timestamp).changes) markChanged(this.db, "session", message.sessionId);
      if (message.eventType === "message.completed" && payload.role === "assistant") {
        this.db.prepare("UPDATE sessions SET message_count=message_count+1 WHERE id=?").run(message.sessionId);
        markChanged(this.db, "session", message.sessionId);
      }
      // A restart's continuation is no one's prompt: it neither reorders the list nor takes over an automation's session.
      if (message.eventType === "message.completed" && payload.role === "user" && !String(payload.text ?? "").startsWith(RESUME_PROMPT_PREFIX)
        && this.db.prepare(`UPDATE sessions SET last_prompt_at=?
        WHERE id=? AND (last_prompt_at IS NULL OR last_prompt_at<?)`)
        .run(message.timestamp, message.sessionId, message.timestamp).changes) markChanged(this.db, "session", message.sessionId);
      // Tool progress is activity too: without this the updatedAfter background sync
      // cannot see a turn's tool calls until its next reply.
      const isToolProgress = TOOL_PROGRESS_TYPES.has(message.eventType);
      if (isToolProgress && this.db.prepare("UPDATE sessions SET updated_at=? WHERE id=? AND updated_at<?")
        .run(message.timestamp, message.sessionId, message.timestamp).changes) markChanged(this.db, "session", message.sessionId);
      signalStream();
      return id;
    });
  }

  upsertApproval(machineId: string, input: { approvalId: string; sessionId: string; turnId?: string;
    kind: string; summary: string; choices: ApprovalChoice[]; requestedAt?: number;
    /** The reviewer's explanation, and whether “allow similar” is offered (it teaches the reviewer). */
    analysis?: { what: string; risk: string; reason: string }; similar?: boolean }): void {
    this.upsertPending(machineId, "approval", input.approvalId, input.sessionId, input.turnId, {
      approvalId: input.approvalId, kind: input.kind, summary: input.summary, choices: input.choices,
      ...(input.analysis ? { analysis: input.analysis } : {}), ...(input.similar ? { similar: true } : {}),
    }, input.requestedAt ?? Date.now());
  }

  upsertUserInput(machineId: string, input: { requestId: string; sessionId: string; turnId?: string;
    questions: UserInputQuestion[]; requestedAt: number; blocking?: boolean }): void {
    this.upsertPending(machineId, "user_input", input.requestId, input.sessionId, input.turnId,
      { requestId: input.requestId, questions: input.questions, ...(input.blocking === false ? { blocking: false } : {}) },
      input.requestedAt);
  }

  private upsertPending(machineId: string, kind: "approval" | "user_input", id: string, sessionId: string,
    turnId: string | undefined, request: unknown, requestedAt: number): void {
    this.transaction(() => {
      const run = this.db.prepare("SELECT id FROM worker_runs WHERE session_id=? ORDER BY created_at DESC LIMIT 1")
        .get(sessionId) as { id: string } | undefined;
      this.db.prepare(`INSERT INTO pending_requests
        (id,kind,session_id,worker_run_id,turn_id,machine_id,status,request_json,requested_at,upstream_request_id)
        VALUES (?,?,?,?,?,?,'pending',?,?,?) ON CONFLICT(id) DO UPDATE SET
        turn_id=excluded.turn_id,request_json=excluded.request_json,requested_at=excluded.requested_at`)
        .run(id, kind, sessionId, run?.id ?? null, turnId ?? null, machineId, JSON.stringify(request), requestedAt, id);
      const activity = kind === "approval" ? "waiting_for_approval" : "waiting_for_input";
      // A non-blocking question leaves the turn running; it never puts the session in a waiting state.
      if(this.pending(id)?.status==="pending"&&(request as { blocking?: boolean }).blocking!==false)this.db.prepare("UPDATE sessions SET activity_status=?,active_turn_id=COALESCE(?,active_turn_id) WHERE id=?")
        .run(activity, turnId ?? null, sessionId);
      markChanged(this.db, kind, id);
      markChanged(this.db, "session", sessionId);
    });
  }

  resolvePending(id: string, status: string, decision?: Record<string, unknown>): PendingRow | undefined {
    return this.transaction(() => {
      const current = this.pending(id);
      if (!current || current.status !== "pending") return current;
      const now = Date.now();
      this.db.prepare("UPDATE pending_requests SET status=?,decision_json=?,resolved_at=? WHERE id=?")
        .run(status, decision ? JSON.stringify(decision) : null, now, id);
      const resolved = this.pending(id)!;
      markChanged(this.db, current.kind, id);
      if (current.request.blocking === false) markChanged(this.db, "session", current.sessionId);
      else this.refreshPendingActivity(current.sessionId, now);
      return resolved;
    });
  }

  pending(id: string): PendingRow | undefined {
    const row = this.db.prepare(`SELECT *, (SELECT agent_type FROM sessions WHERE sessions.id=pending_requests.session_id) AS agent_type
      FROM pending_requests WHERE id=?`).get(id) as Record<string, unknown> | undefined;
    return row ? this.mapPending(row) : undefined;
  }

  listPending(kind: "approval" | "user_input", input: { statuses: string[]; sessionId?: string; runId?: string;
    machineId?: string; limit: number; cursor?: string }): { data: PendingRow[]; nextCursor: string | null; hasMore: boolean } {
    const filter = { ...input, cursor: undefined, limit: undefined };
    const scope = scopeFor(kind, filter);
    const where = ["kind=?"], params: any[] = [kind];
    if (input.statuses.length) { where.push(`status IN (${input.statuses.map(() => "?").join(",")})`); params.push(...input.statuses); }
    if (input.sessionId) { where.push("session_id=?"); params.push(input.sessionId); }
    if (input.runId) { where.push("worker_run_id=?"); params.push(input.runId); }
    if (input.machineId) { where.push("machine_id=?"); params.push(input.machineId); }
    if (input.cursor) {
      const [time, id] = decodeCursor(input.cursor, scope);
      where.push("(requested_at<? OR (requested_at=? AND id<?))"); params.push(time, time, id);
    }
    const rows = this.db.prepare(`SELECT *, (SELECT agent_type FROM sessions WHERE sessions.id=pending_requests.session_id) AS agent_type
      FROM pending_requests WHERE ${where.join(" AND ")}
      ORDER BY requested_at DESC,id DESC LIMIT ?`).all(...params, input.limit + 1) as Record<string, unknown>[];
    const hasMore = rows.length > input.limit; if (hasMore) rows.pop();
    const data = rows.map((row) => this.mapPending(row)); const last = data.at(-1);
    return { data, hasMore, nextCursor: hasMore && last ? encodeCursor(scope, [last.requestedAt, last.id]) : null };
  }

  createAction(input: { principal: string; key: string; method: string; path: string; body: unknown;
    kind: ActionKind; machineId: string; sessionId?: string }): { action: ActionRow; existing: boolean } {
    const requestHash = createHash("sha256").update(JSON.stringify(input.body)).digest("hex");
    return this.transaction(() => {
      const prior = this.db.prepare("SELECT * FROM idempotency_keys WHERE principal=? AND key=?")
        .get(input.principal, input.key) as Record<string, unknown> | undefined;
      if (prior) {
        if (prior.method !== input.method || prior.path !== input.path || prior.request_hash !== requestHash)
          throw new Error("idempotency_key_reused");
        return { action: this.action(String(prior.action_id))!, existing: true };
      }
      const now = Date.now(), id = randomUUID(), expires = now + this.retention.actionsMs;
      this.db.prepare(`INSERT INTO actions
        (id,principal,kind,machine_id,session_id,status,result_json,created_at,updated_at,expires_at)
        VALUES (?,?,?,?,?,'accepted',?,?,?,?)`).run(id, input.principal, input.kind, input.machineId,
          input.sessionId ?? null, JSON.stringify({ request: input.body }), now, now, expires);
      this.db.prepare(`INSERT INTO idempotency_keys
        (principal,key,method,path,request_hash,action_id,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)`)
        .run(input.principal, input.key, input.method, input.path, requestHash, id, now, expires);
      const action = this.action(id)!;
      markChanged(this.db, "action", id);
      return { action, existing: false };
    });
  }

  findIdempotent(principal: string, key: string, method: string, path: string, body: unknown): ActionRow | undefined {
    const row=this.db.prepare("SELECT * FROM idempotency_keys WHERE principal=? AND key=?").get(principal,key) as Record<string,unknown>|undefined;
    if(!row)return undefined;
    const hash=createHash("sha256").update(JSON.stringify(body)).digest("hex");
    if(row.method!==method||row.path!==path||row.request_hash!==hash)throw new Error("idempotency_key_reused");
    return this.action(String(row.action_id));
  }

  completeAction(message: ActionResultMessage): ActionRow | undefined {
    return this.transaction(() => {
      const current = this.action(message.actionId); if (!current || current.status !== "accepted") return current;
      const persisted = this.db.prepare("SELECT result_json FROM actions WHERE id=?").get(message.actionId) as { result_json: string | null };
      const request = parseJson<{request?:Record<string,unknown>}>(persisted.result_json, {}).request ?? {};
      this.db.prepare(`UPDATE actions SET status=?,session_id=COALESCE(?,session_id),turn_id=?,resolved_action=?,
        error_json=?,result_json=?,updated_at=? WHERE id=?`).run(message.status, message.sessionId ?? null,
          message.turnId ?? null, message.resolvedAction ?? null, message.error ? JSON.stringify(message.error) : null,
          JSON.stringify(message), message.timestamp, message.actionId);
      const action = this.action(message.actionId)!;
      markChanged(this.db, "action", action.actionId);
      const pending = this.db.prepare("SELECT * FROM pending_requests WHERE resolving_action_id=?")
        .get(message.actionId) as Record<string,unknown>|undefined;
      if (pending) {
        if (message.status === "failed") {
          this.db.prepare("UPDATE pending_requests SET resolving_action_id=NULL WHERE id=?").run(String(pending.id));
        } else {
          const status = pending.kind === "approval" && request.choice === "deny" ? "denied" : "accepted";
          const decision = pending.kind === "approval" ? { choice: request.choice } : { answers: request.answers };
          this.db.prepare(`UPDATE pending_requests SET status=?,decision_json=?,resolved_at=?,resolving_action_id=NULL WHERE id=?`)
            .run(status, JSON.stringify(decision), message.timestamp, String(pending.id));
          markChanged(this.db, pending.kind as StreamKind, String(pending.id));
          if (parseJson<{ blocking?: boolean }>(pending.request_json, {}).blocking === false) markChanged(this.db, "session", String(pending.session_id));
          else this.refreshPendingActivity(String(pending.session_id), message.timestamp);
        }
      }
      return action;
    });
  }

  action(id: string): ActionRow | undefined {
    const row = this.db.prepare("SELECT * FROM actions WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return { actionId: String(row.id), kind: row.kind as ActionKind, status: row.status as ActionRow["status"],
      machineId: String(row.machine_id), sessionId: row.session_id ? String(row.session_id) : null,
      turnId: row.turn_id ? String(row.turn_id) : null,
      resolvedAction: row.resolved_action as ActionRow["resolvedAction"],
      error: parseJson(row.error_json, null), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
  }

  pendingActions(machineId:string):Array<{action:ActionRow;request:Record<string,unknown>;path:string}>{
    const rows=this.db.prepare(`SELECT a.id,a.result_json,i.path FROM actions a
      JOIN idempotency_keys i ON i.action_id=a.id WHERE a.machine_id=? AND a.status='accepted' ORDER BY a.created_at`)
      .all(machineId) as Array<{id:string;result_json:string;path:string}>;
    return rows.map(row=>({action:this.action(row.id)!,request:parseJson<{request?:Record<string,unknown>}>(row.result_json,{}).request??{},path:row.path}));
  }

  reservePending(id: string, actionId: string): boolean {
    const result=this.db.prepare(`UPDATE pending_requests SET resolving_action_id=?
      WHERE id=? AND status='pending' AND (resolving_action_id IS NULL OR resolving_action_id=?)`).run(actionId,id,actionId);
    return result.changes > 0;
  }

  private refreshPendingActivity(sessionId: string, now: number): void {
    const kinds=this.db.prepare(`SELECT kind FROM pending_requests WHERE session_id=? AND status='pending' AND ${BLOCKING_PENDING}`)
      .all(sessionId) as Array<{kind:string}>;
    // With nothing left to answer, a session works on only if a turn is still running; an expired request of a finished one leaves it idle.
    const running=Boolean((this.db.prepare("SELECT active_turn_id FROM sessions WHERE id=?").get(sessionId) as {active_turn_id:string|null}|undefined)?.active_turn_id);
    const activity=kinds.some(row=>row.kind==="user_input")?"waiting_for_input"
      :kinds.some(row=>row.kind==="approval")?"waiting_for_approval":running?"active":"idle";
    this.db.prepare("UPDATE sessions SET activity_status=?,status=? WHERE id=?")
      .run(activity,activity==="active"?"working":activity==="idle"?"idle":activity==="waiting_for_input"?"waiting":"blocked",sessionId);
    markChanged(this.db,"session",sessionId);
  }

  session(id: string): Record<string, unknown> | undefined {
    this.settleGroups();
    const row = this.sql("SELECT * FROM sessions WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if(!row)return undefined;
    const result=this.mapSession(row,true);
    // Detail reads carry the same authoritative placement identity as catalog pages,
    // so opening a deep link never forces a client to derive a group locally.
    const group=this.indexedGroupHeader(String(row.group_key));
    return{...result,groupId:group.groupId,groupTitle:group.title,groupUpdatedAt:group.updatedAt,
      executionLocations:group.executionLocations,presentationGroup:{groupId:group.groupId,kind:group.kind,title:group.title,
        updatedAt:group.updatedAt,executionLocations:group.executionLocations,...(group.projectIdentity?{projectIdentity:group.projectIdentity}:{}),
        ...(group.scopeId?{scopeId:group.scopeId}:{})}};
  }

  listSessions(input: SessionListQuery): { data: Record<string, unknown>[]; nextCursor: string | null; hasMore: boolean } {
    const filter = { ...input, cursor: undefined, limit: undefined };
    // A session without a prompt yet sorts by its creation.
    const scope = scopeFor("sessions", filter), column = input.sort === "createdAt" ? "created_at"
      : input.sort === "lastPromptAt" ? "COALESCE(last_prompt_at,created_at)" : "updated_at";
    const direction = input.order === "asc" ? "ASC" : "DESC";
    const comparator = input.order === "asc" ? ">" : "<";
    const where: string[] = [], params: any[] = [];
    if (input.statuses?.length) { where.push(`activity_status IN (${input.statuses.map(() => "?").join(",")})`); params.push(...input.statuses); }
    const machine = input.machineId ?? (input.workerId?.includes("@") ? input.workerId.slice(input.workerId.indexOf("@") + 1) : undefined);
    if (machine) { where.push("machine_id=?"); params.push(machine); }
    if (input.agents?.length) { where.push(`agent_type IN (${input.agents.map(() => "?").join(",")})`); params.push(...input.agents); }
    if (input.workspace) { where.push("project_path=?"); params.push(input.workspace); }
    if (input.updatedAfter != null) { where.push("updated_at>?"); params.push(input.updatedAfter); }
    if (input.segment === "recent") {
      if (input.dayStart == null) throw new Error("day_start_required");
      where.push("(updated_at>=? OR activity_status IN ('creating','active','waiting_for_approval','waiting_for_input','error'))");
      params.push(input.dayStart);
    } else if (input.segment === "history") {
      if (input.dayStart == null) throw new Error("day_start_required");
      where.push("updated_at<? AND activity_status NOT IN ('creating','active','waiting_for_approval','waiting_for_input','error')");
      params.push(input.dayStart);
    }
    if (input.active != null) { where.push(input.active
      ? "activity_status IN ('active','waiting_for_approval','waiting_for_input')"
      : "activity_status NOT IN ('active','waiting_for_approval','waiting_for_input')"); }
    if (input.q) { where.push("(LOWER(COALESCE(title,'')) LIKE ? OR LOWER(COALESCE(auto_title,'')) LIKE ? OR LOWER(COALESCE(manual_title,'')) LIKE ? OR LOWER(COALESCE(prompt_summary,'')) LIKE ? OR LOWER(project_name) LIKE ?)"); const q=`%${input.q.toLowerCase()}%`; params.push(q,q,q,q,q); }
    if (input.taskId) { where.push("EXISTS(SELECT 1 FROM worker_runs r WHERE r.session_id=sessions.id AND r.task_id=?)"); params.push(input.taskId); }
    if (input.conversationId) { where.push("EXISTS(SELECT 1 FROM worker_runs r WHERE r.session_id=sessions.id AND r.conversation_id=?)"); params.push(input.conversationId); }
    if (input.automations === false && this.automationRuns()) where.push(`NOT EXISTS(SELECT 1 FROM automation_runs a JOIN sessions s ON s.id=a.session_id WHERE a.session_id=sessions.id AND ${AUTOMATION_SESSION})`);
    if (input.cursor) { const [value,id] = decodeCursor(input.cursor, scope); where.push(`(${column}${comparator}? OR (${column}=? AND id${comparator}?))`); params.push(value,value,id); }
    const sql=`SELECT * FROM sessions ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY ${column} ${direction},id ${direction} LIMIT ?`;
    const rows=this.db.prepare(sql).all(...params,input.limit+1) as Record<string,unknown>[];
    const hasMore=rows.length>input.limit; if(hasMore) rows.pop();
    const data=this.mapSessions(rows,false); const lastRow=rows.at(-1);
    const sortValue=(row:Record<string,unknown>)=>Number(input.sort==="lastPromptAt"?row.last_prompt_at??row.created_at:row[column]);
    return { data,hasMore,nextCursor:hasMore&&lastRow?encodeCursor(scope,[sortValue(lastRow),String(lastRow.id)]):null };
  }

  /** Page presentation groups, never individual sessions, so a page boundary cannot split a group. */
  listSessionGroups(input: SessionGroupListQuery): { data: Record<string, unknown>[]; nextCursor: string | null; hasMore: boolean } {
    this.settleGroups();
    const scope=scopeFor("session-groups",{});
    const having:string[]=[];const params:any[]=[];
    if(input.cursor){const [updatedAt,key]=decodeCursor(input.cursor,scope);having.push("(MAX(updated_at)<? OR (MAX(updated_at)=? AND group_key>?))");params.push(updatedAt,updatedAt,key);}
    const groupRows=this.db.prepare(`SELECT group_key,MAX(updated_at) AS updated_at FROM sessions GROUP BY group_key
      ${having.length?`HAVING ${having.join(" AND ")}`:""} ORDER BY updated_at DESC,group_key ASC LIMIT ?`)
      .all(...params,input.limit+1) as Array<{group_key:string;updated_at:number}>;
    const hasMore=groupRows.length>input.limit;if(hasMore)groupRows.pop();
    if(!groupRows.length)return{data:[],hasMore:false,nextCursor:null};
    const sessionRows=this.sql("SELECT * FROM sessions WHERE group_key IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC,id ASC")
      .all(JSON.stringify(groupRows.map(row=>row.group_key))) as Record<string,unknown>[];
    const byKey=new Map<string,Record<string,unknown>[]>();
    for(const row of sessionRows){const key=String(row.group_key);const values=byKey.get(key);if(values)values.push(row);else byKey.set(key,[row]);}
    const mapped=new Map(this.mapSessions(sessionRows,false).map(session=>[String(session.sessionId),session]));
    const data=groupRows.map(group=>{const rows=byKey.get(group.group_key)??[];
      return{...this.presentationGroupHeader(group.group_key,Number(group.updated_at),rows[0]!,rows),sessions:rows.map(row=>mapped.get(String(row.id))!)};});
    const last=groupRows.at(-1);
    return{data,hasMore,nextCursor:hasMore&&last?encodeCursor(scope,[Number(last.updated_at),last.group_key]):null};
  }

  /**
   * What changed in the catalog after a stream cursor: each changed session with its group's current header
   * (a group's `sessions` holds only its changed ones), and the sessions deleted since. A client holding the
   * catalog at that cursor merges this instead of reading every group again. `undefined` when more sessions
   * changed than one answer should carry; read the catalog instead.
   */
  changedSessionGroups(after: StreamPosition, limit = 200): { data: Record<string, unknown>[]; deletedSessionIds: string[] } | undefined {
    this.settleGroups();
    const changed = this.sql("SELECT id FROM stream_changes WHERE kind='session' AND seq>? ORDER BY seq LIMIT ?")
      .all(after.changes, limit + 1) as Array<{ id: string }>;
    if (changed.length > limit) return undefined;
    const rows = this.sql("SELECT * FROM sessions WHERE id IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC,id ASC")
      .all(JSON.stringify(changed.map((row) => row.id))) as Record<string, unknown>[];
    const present = new Set(rows.map((row) => String(row.id)));
    const deletedSessionIds = changed.map((row) => row.id).filter((id) => !present.has(id) && this.isSessionDeleted(id));
    const byKey = new Map<string, Record<string, unknown>[]>();
    for (const row of rows) { const key = String(row.group_key); const values = byKey.get(key); if (values) values.push(row); else byKey.set(key, [row]); }
    const mapped = new Map(this.mapSessions(rows, false).map((session) => [String(session.sessionId), session]));
    const data = [...byKey].map(([key, members]) => ({ ...this.indexedGroupHeader(key), sessions: members.map((row) => mapped.get(String(row.id))!) }));
    return { data, deletedSessionIds };
  }

  /** A group's header from the group index alone: its newest session, and where its sessions ran. */
  private indexedGroupHeader(key: string) {
    const latest = this.sql("SELECT project_name,project_path,machine_id,group_title,updated_at FROM sessions WHERE group_key=? ORDER BY updated_at DESC,id ASC LIMIT 1")
      .get(key) as Record<string, unknown>;
    const places = this.sql(`SELECT agent_type,machine_id,project_path,MAX(updated_at) AS at FROM sessions WHERE group_key=?
      GROUP BY agent_type,machine_id,project_path ORDER BY at DESC`).all(key) as Record<string, unknown>[];
    return this.presentationGroupHeader(key, Number(latest.updated_at), latest, places);
  }

  /**
   * A group's header from its newest session and its sessions' places (newest first). A memory scope names
   * its group; otherwise the repository identity or the machine path does, titled after the newest session.
   */
  private presentationGroupHeader(groupKey:string,updatedAt:number,latest:Record<string,unknown>,places:Record<string,unknown>[]){
    const [kind,value]=groupKey.split(UNIT) as ["scope"|"repository"|"location",string];
    const groupId=kind==="scope"?`scope:${value}`:(kind==="repository"?"repo:":"loc:")+createHash("sha256").update(groupKey).digest("base64url").slice(0,22);
    const locations=new Map<string,Record<string,unknown>>();
    for(const row of places){const workerId=buildWorkerId(String(row.agent_type) as AgentType,String(row.machine_id));const key=workerId+"\0"+String(row.project_path);
      if(!locations.has(key))locations.set(key,{workerId,agent:String(row.agent_type),machineId:String(row.machine_id),workspace:String(row.project_path)});}
    const name=String(latest.project_name)||(String(latest.project_path).replace(/\\/g,"/").split("/").filter(Boolean).at(-1)??"Sessions");
    const title=kind==="scope"?String(latest.group_title??value):kind==="repository"?name:`${name} @ ${String(latest.machine_id)}`;
    return{groupId,kind,title,...(kind==="repository"?{projectIdentity:value}:{}),...(kind==="scope"?{scopeId:value}:{}),
      updatedAt,executionLocations:[...locations.values()]};
  }

  sessionEvents(sessionId: string, after: string | undefined, limit: number, types: string[]):
    { data: unknown[]; nextCursor: string | null; hasMore: boolean } {
    let sequence=0;
    if(after){const match=after.match(/^e:(\d+)$/);if(!match)throw new Error("invalid_cursor");sequence=Number(match[1]);}
    const where=["session_id=?","id>?"],params:any[]=[sessionId,sequence];
    if(types.length){where.push(`type IN (${types.map(()=>"?").join(",")})`);params.push(...types);}
    const rows=this.db.prepare(`SELECT ${EVENT_COLUMNS} FROM events WHERE ${where.join(" AND ")} ORDER BY id LIMIT ?`)
      .all(...params,limit+1) as unknown as EventRow[];
    const hasMore=rows.length>limit;if(hasMore)rows.pop();
    const data=rows.map(eventWire);const last=rows.at(-1);
    return {data,hasMore,nextCursor:last?`e:${last.id}`:(after??null)};
  }

  isSessionDeleted(id: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM deleted_sessions WHERE session_id=?").get(id));
  }

  deleteSession(id: string): boolean {
    return this.transaction(() => this.deleteSessionRecord(id));
  }

  private deleteSessionRecord(id: string): boolean {
      const row = this.db.prepare("SELECT machine_id,project_path FROM sessions WHERE id=?").get(id) as { machine_id: string; project_path: string } | undefined;
      if (!row) return false;
      const now = Date.now();
      this.db.prepare(`INSERT INTO deleted_sessions(session_id,machine_id,deleted_at) VALUES(?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET machine_id=excluded.machine_id,deleted_at=excluded.deleted_at`)
        .run(id, row.machine_id, now);
      // Keep action receipts and idempotency keys until their normal retention
      // deadline so callers can observe the result of the delete action.
      this.db.prepare("DELETE FROM pending_requests WHERE session_id=?").run(id);
      // The contentless index is keyed by event id and has no trigger on `events`.
      this.db.prepare("DELETE FROM event_search WHERE rowid IN (SELECT id FROM events WHERE session_id=?)").run(id);
      this.db.prepare("DELETE FROM events WHERE session_id=?").run(id);
      this.db.prepare("DELETE FROM view_dirty WHERE session_id=?").run(id);
      this.db.prepare("DELETE FROM worker_runs WHERE session_id=?").run(id);
      this.db.prepare("DELETE FROM sessions WHERE id=?").run(id);
      markChanged(this.db, "session", id);
      // The identity it held may have been the one its location's other sessions inherited.
      this.regroupLocation(row.machine_id, row.project_path);
      return true;
  }

  workerRemoved(id: string): boolean { return Boolean(this.db.prepare('SELECT 1 FROM deleted_workers WHERE worker_id=?').get(id)); }

  deleteWorker(id: string, machineId: string, agentType: AgentType): number {
    return this.transaction(() => {
      const sessions = this.db.prepare('SELECT id FROM sessions WHERE machine_id=? AND agent_type=?').all(machineId, agentType) as {id:string}[];
      for (const session of sessions) this.deleteSessionRecord(session.id);
      this.db.prepare('INSERT INTO deleted_workers(worker_id,deleted_at) VALUES(?,?) ON CONFLICT(worker_id) DO UPDATE SET deleted_at=excluded.deleted_at').run(id,Date.now());
      return sessions.length;
    });
  }

  /** Time of the newest stored event of a session, if any. */
  lastEventAt(sessionId: string): number | undefined {
    const row = this.db.prepare("SELECT MAX(created_at) AS at FROM events WHERE session_id=?").get(sessionId) as { at: number | null } | undefined;
    return row?.at ?? undefined;
  }

  resetTransientSessionActivity(): void {
    this.transaction(() => {
      const rows = this.db.prepare(`UPDATE sessions SET activity_status='offline'
        WHERE activity_status IN ('creating','active','waiting_for_approval','waiting_for_input') RETURNING id`).all() as Array<{ id: string }>;
      for (const row of rows) markChanged(this.db, "session", row.id);
    });
  }

  /** The conversation view (see view.ts), each read from one consistent state with the feed position. */
  viewPage(sessionId: string, limit: number, before?: string) { return this.read(() => viewPage(this.db, sessionId, limit, before)); }
  viewChanges(sessionId: string, since: number, rawAfter: number) { return this.read(() => viewChanges(this.db, sessionId, since, rawAfter)); }
  viewEntryItems(sessionId: string, key: string, before: number) {
    const page = this.read(() => ({ page: viewEntryItems(this.db, sessionId, key, before) }));
    return page.page && { ...page.page, streamCursor: page.streamCursor };
  }
  eventById(sessionId: string, eventId: string) { return eventById(this.db, sessionId, eventId); }
  /**
   * Everything a client shows for one session in one read: the session, its pending requests and
   * the conversation, either changes after the revision it holds or, without one (or when that
   * revision is not this server's), the latest page. One round trip instead of a chain.
   */
  sessionDetail(sessionId: string, view: { limit: number; since?: number; rawAfter?: number }) {
    return this.read(() => {
      const session = this.session(sessionId);
      if (!session) throw new ViewError("session_not_found");
      const pending = (kind: "approval" | "user_input") => {
        const rows: PendingRow[] = []; let cursor: string | undefined;
        do { const page = this.listPending(kind, { statuses: ["pending"], sessionId, limit: 200, cursor });
          rows.push(...page.data); cursor = page.nextCursor ?? undefined; } while (cursor);
        return rows;
      };
      let changes: ReturnType<typeof viewChanges> | undefined;
      if (view.since !== undefined) {
        try { changes = viewChanges(this.db, sessionId, view.since, view.rawAfter ?? 0); }
        catch (error) { if (!(error instanceof ViewError && error.code === "invalid_cursor")) throw error; }
      }
      return { session, approvals: pending("approval"), userInput: pending("user_input"),
        ...(changes ? { changes } : { view: viewPage(this.db, sessionId, view.limit) }) };
    });
  }

  private read<T>(fn: () => T): T & { streamCursor: string } {
    this.db.exec("BEGIN");
    try { const value = fn(); return { ...value, streamCursor: this.streamCursor() }; }
    finally { this.db.exec("COMMIT"); }
  }

  sessionEventsTail(sessionId: string, before: string | undefined, limit: number, types: string[]):
    { data: unknown[]; nextCursor: string | null; hasMore: boolean } {
    let sequence: number | undefined;
    if(before){const match=before.match(/^e:(\d+)$/);if(!match)throw new Error("invalid_cursor");sequence=Number(match[1]);}
    const where=["session_id=?"],params:any[]=[sessionId];
    if(sequence!==undefined){where.push("id<?");params.push(sequence);}
    if(types.length){where.push(`type IN (${types.map(()=>"?").join(",")})`);params.push(...types);}
    const rows=this.db.prepare(`SELECT ${EVENT_COLUMNS} FROM events WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`)
      .all(...params,limit+1) as unknown as EventRow[];
    const hasMore=rows.length>limit;if(hasMore)rows.pop();
    rows.reverse();
    const data=rows.map(eventWire);const first=rows.at(0);
    return {data,hasMore,nextCursor:hasMore&&first?`e:${first.id}`:null};
  }

  cleanup(now = Date.now()): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM idempotency_keys WHERE expires_at<?").run(now);
      this.db.prepare("DELETE FROM actions WHERE expires_at<?").run(now);
      this.db.prepare("DELETE FROM attachments WHERE created_at<?").run(now-this.retention.attachmentsMs);
      this.db.prepare("DELETE FROM notices WHERE created_at<?").run(now-NOTICE_RETENTION_MS);
    });
  }

  /**
   * Queue a notice for a chat connector. `id` makes the write idempotent: the same id returns
   * the notice already queued. The connector posts it and reports back with `deliverNotice`.
   */
  createNotice(input: { id?: string; connector: string; roomId: string; threadId?: string; text: string;
    level?: NoticeLevel; source: string; sessionId?: string }): NoticeRow {
    const id = input.id ?? randomUUID();
    return this.transaction(() => {
      const existing = this.notice(id);
      if (existing) return existing;
      this.db.prepare(`INSERT INTO notices(id,connector,room_id,thread_id,text,level,source,session_id,created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(id, input.connector, input.roomId, input.threadId ?? "", redactSecrets(input.text), input.level ?? "notice",
        input.source, input.sessionId ?? null, Date.now());
      markChanged(this.db, "notice", id);
      return this.notice(id)!;
    });
  }

  notice(id: string): NoticeRow | undefined {
    const row = this.db.prepare("SELECT * FROM notices WHERE id=?").get(id) as Record<string, unknown> | undefined;
    return row && noticeWire(row);
  }

  /** A connector's notices, oldest first: those still to post, or a room's recent ones. */
  notices(query: { connector: string; roomId?: string; threadId?: string; undelivered?: boolean; after?: number; limit: number }): NoticeRow[] {
    const where = ["connector=?"], params: Array<string | number> = [query.connector];
    if (query.roomId !== undefined) { where.push("room_id=?"); params.push(query.roomId); }
    if (query.threadId !== undefined) { where.push("thread_id=?"); params.push(query.threadId); }
    if (query.undelivered) where.push("delivered_at IS NULL");
    if (query.after !== undefined) { where.push("created_at>?"); params.push(query.after); }
    return (this.db.prepare(`SELECT * FROM notices WHERE ${where.join(" AND ")} ORDER BY created_at DESC,id DESC LIMIT ?`)
      .all(...params, query.limit) as Array<Record<string, unknown>>).map(noticeWire).reverse();
  }

  /** Record where a connector posted a notice; a repeated report keeps the first event id. */
  deliverNotice(id: string, eventId: string): NoticeRow | undefined {
    return this.transaction(() => this.markNoticeDelivered(id, eventId));
  }

  /** `deliverNotice` inside a transaction the caller already holds. */
  markNoticeDelivered(id: string, eventId: string): NoticeRow | undefined {
    const changed = this.db.prepare("UPDATE notices SET event_id=?,delivered_at=? WHERE id=? AND delivered_at IS NULL")
      .run(eventId, Date.now(), id).changes;
    if (changed) markChanged(this.db, "notice", id);
    return this.notice(id);
  }

  /** Store attachment bytes content-addressed by sha256; returns the ref (deduped). */
  putAttachment(bytes: Uint8Array, mimeType: string, filename: string): StoredAttachment {
    const id = createHash("sha256").update(bytes).digest("hex");
    this.db.prepare(`INSERT INTO attachments(id,mime_type,filename,size,bytes,created_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
      .run(id, mimeType, filename, bytes.length, bytes, Date.now());
    return { id, filename, mimeType, size: bytes.length };
  }

  getAttachment(id: string): (StoredAttachment & { bytes: Uint8Array }) | undefined {
    const row = this.db.prepare("SELECT id,mime_type,filename,size,bytes FROM attachments WHERE id=?").get(id) as
      Record<string, unknown> | undefined;
    if (!row) return undefined;
    return { id: String(row.id), filename: String(row.filename), mimeType: String(row.mime_type),
      size: Number(row.size), bytes: row.bytes as Uint8Array };
  }

  /** The automation whose run started this session, if one did. */
  automationOf(sessionId: string): string | undefined {
    if (!this.automationRuns()) return undefined;
    return (this.db.prepare(`SELECT a.automation_id FROM automation_runs a JOIN sessions s ON s.id=a.session_id WHERE a.session_id=? AND ${AUTOMATION_SESSION} LIMIT 1`)
      .get(sessionId) as { automation_id: string } | undefined)?.automation_id;
  }

  /** Whether an automation started this turn (it woke a session or opened one for a room); a turn it only joined stays the human's. */
  automatedTurn(turnId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM actions WHERE turn_id=? AND principal='system:automations'
      AND kind IN ('submit_turn','create_session') AND COALESCE(resolved_action,'start_turn')<>'steer' LIMIT 1`).get(turnId));
  }

  private automationRunsTable = false;
  /** Whether automations keep their runs here (the table exists once Automations has started). */
  private automationRuns(): boolean {
    return this.automationRunsTable ||= Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='automation_runs'").get());
  }

  private conversationThreadsTable = false;
  /** Whether chat rooms relay sessions here (the Control Plane's Conversations creates the table). */
  private conversationThreads(): boolean {
    return this.conversationThreadsTable ||= Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_threads'").get());
  }

  private mapSession(row: Record<string, unknown>, detail: boolean): Record<string, unknown> {
    return this.mapSessions([row], detail)[0]!;
  }

  /**
   * Sessions as the API shows them. What each needs from other tables (its latest run, pending requests,
   * trust, relaying room, automation) is read for the whole page at once rather than per row.
   */
  private mapSessions(rows: Record<string, unknown>[], detail: boolean): Record<string, unknown>[] {
    if (!rows.length) return [];
    const ids = JSON.stringify(rows.map((row) => String(row.id)));
    const latestRuns = new Map((this.sql(`SELECT * FROM (SELECT *,ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at DESC,id DESC) AS rank
      FROM worker_runs WHERE session_id IN (SELECT value FROM json_each(?))) WHERE rank=1`).all(ids) as Record<string, unknown>[])
      .map((run) => [String(run.session_id), run]));
    const pending = new Map<string, number>();
    for (const item of this.sql(`SELECT session_id,kind,COUNT(*) AS n FROM pending_requests WHERE status='pending' AND ${BLOCKING_PENDING}
      AND session_id IN (SELECT value FROM json_each(?)) GROUP BY session_id,kind`).all(ids) as Array<{ session_id: string; kind: string; n: number }>)
      pending.set(`${item.session_id}\0${item.kind}`, Number(item.n));
    const trusted = new Set((this.sql("SELECT session_id FROM session_trust WHERE session_id IN (SELECT value FROM json_each(?))").all(ids) as
      Array<{ session_id: string }>).map((item) => item.session_id));
    const relays = new Map(this.conversationThreads() ? (this.sql(`SELECT session_id,connector,room_id FROM conversation_threads
      WHERE session_id IN (SELECT value FROM json_each(?)) GROUP BY session_id`).all(ids) as Array<{ session_id: string; connector: string; room_id: string }>)
      .map((item) => [item.session_id, item]) : []);
    const roomName = relays.size ? this.roomNames?.() : undefined;
    const automations = new Map(this.automationRuns() ? (this.sql(`SELECT a.session_id,MIN(a.automation_id) AS automation_id FROM automation_runs a
      JOIN sessions s ON s.id=a.session_id WHERE a.session_id IN (SELECT value FROM json_each(?)) AND ${AUTOMATION_SESSION} GROUP BY a.session_id`).all(ids) as Array<{ session_id: string; automation_id: string }>)
      .map((item) => [item.session_id, item.automation_id]) : []);
    return rows.map((row) => {
      const id = String(row.id);
      const latest = latestRuns.get(id);
      const count = (kind: string) => pending.get(`${id}\0${kind}`) ?? 0;
      const run=latest?{runId:String(latest.id),taskId:latest.task_id?String(latest.task_id):null,
        conversationId:latest.conversation_id?String(latest.conversation_id):null,status:String(latest.status),
        createdAt:Number(latest.created_at),updatedAt:Number(latest.updated_at)}:null;
      let promptSummary=row.prompt_summary?String(row.prompt_summary):null;
      if(!promptSummary){
        const messages=this.sql("SELECT body FROM events WHERE session_id=? AND type='message.completed' ORDER BY id LIMIT 20")
          .all(id) as Array<{body:unknown}>;
        for(const message of messages){
          const payload=decodeEventBody(message.body);
          if(payload.role==="user"&&typeof payload.text==="string"){
            promptSummary=promptExcerpt(payload.text);
            if(promptSummary)break;
          }
        }
      }
      // An identity this session lacks is the one its location agrees on: a repository group names it, a location
      // group has none, and only a scope group (which may span repositories) needs to look.
      const group=String(row.group_key??"");
      const directProjectIdentity=row.project_identity?String(row.project_identity):undefined;
      const inheritedProjectIdentities=directProjectIdentity||!group.startsWith(`scope${UNIT}`)?[]:this.sql(`SELECT DISTINCT project_identity FROM sessions
        WHERE machine_id=? AND project_path=? AND project_identity IS NOT NULL AND TRIM(project_identity)<>'' LIMIT 2`)
        .all(String(row.machine_id),String(row.project_path)) as Array<{project_identity:string}>;
      const projectIdentity=directProjectIdentity??(group.startsWith(`repository${UNIT}`)?group.slice(`repository${UNIT}`.length)
        :inheritedProjectIdentities.length===1?String(inheritedProjectIdentities[0]!.project_identity):undefined);
      const result:Record<string,unknown>={sessionId:id,nativeSessionId:row.native_session_id?String(row.native_session_id):null,
        workerId:buildWorkerId(String(row.agent_type) as AgentType,String(row.machine_id)),machineId:String(row.machine_id),agent:String(row.agent_type),
        title:sessionTitle(row,promptSummary),promptSummary,
        projectName:String(row.project_name),workspace:String(row.project_path),status:String(row.activity_status??"unknown"),
        ...(projectIdentity?{projectIdentity}:{}),
        ...(trusted.has(id)?{trusted:true}:{}),
        activeTurnId:row.active_turn_id?String(row.active_turn_id):null,lastTurnStatus:row.last_turn_status?String(row.last_turn_status):null,
        pendingApprovalCount:count("approval"),pendingUserInputCount:count("user_input"),latestRun:run,
        createdAt:Number(row.created_at),updatedAt:Number(row.updated_at??row.created_at),
        lastResponseAt:row.last_response_at==null?null:Number(row.last_response_at),
        lastPromptAt:row.last_prompt_at==null?null:Number(row.last_prompt_at),messageCount:Number(row.message_count??0),viewRevision:Number(row.view_revision??0),orderingEpoch:Number(row.ordering_epoch??0),source:String(row.source??"app-server"),
        historyCompleteness:String(row.history_completeness??"loaded-only")};
      // A chat room that relays this session answers it there; the list marks it instead of counting unread replies.
      const relay=relays.get(id);
      if(relay)Object.assign(result,{room:{connector:relay.connector,roomId:relay.room_id,name:roomName?.(relay.connector,relay.room_id)??relay.room_id}});
      // A session an automation started for one run: the list hides it by default, the task's runs link to it.
      const automation=automations.get(id);
      if(automation)Object.assign(result,{automation});
      if(detail)Object.assign(result,this.sessionDetailFields(row));
      return result;
    });
  }

  private sessionDetailFields(row: Record<string, unknown>): Record<string, unknown> {
    const runs=this.sql("SELECT * FROM worker_runs WHERE session_id=? ORDER BY created_at DESC,id DESC LIMIT 20")
      .all(String(row.id)) as Record<string,unknown>[];
    const contextRow=this.sql("SELECT body FROM events WHERE session_id=? AND type='context.updated' ORDER BY id DESC LIMIT 1")
      .get(String(row.id)) as {body:unknown}|undefined;
    const context=contextRow?decodeEventBody(contextRow.body):undefined;
    return{capabilities:[],runs:runs.map(r=>({runId:String(r.id),taskId:r.task_id?String(r.task_id):null,conversationId:r.conversation_id?String(r.conversation_id):null,status:String(r.status),createdAt:Number(r.created_at),updatedAt:Number(r.updated_at)})),...(context?{context}:{}),matrixRoomId:row.matrix_room_id?String(row.matrix_room_id):null,matrixThreadId:row.matrix_thread_id?String(row.matrix_thread_id):null,error:row.last_error?{error:{code:"session_error",message:String(row.last_error),requestId:"",retryable:true}}:null};
  }

  private mapPending(row: Record<string, unknown>): PendingRow {
    return { id:String(row.id),kind:row.kind as PendingRow["kind"],sessionId:String(row.session_id),
      runId:row.worker_run_id?String(row.worker_run_id):null,turnId:row.turn_id?String(row.turn_id):null,
      machineId:String(row.machine_id),agentType:row.agent_type?String(row.agent_type):undefined,
      status:String(row.status),request:parseJson(row.request_json,{}),
      decision:parseJson(row.decision_json,null),requestedAt:Number(row.requested_at),
      resolvedAt:row.resolved_at==null?null:Number(row.resolved_at) };
  }

  private actionWire(action: ActionRow): Record<string,unknown> {
    return {actionId:action.actionId,kind:action.kind,status:action.status,sessionId:action.sessionId,
      turnId:action.turnId,resolvedAction:action.resolvedAction,
      error:action.error?{error:{...action.error,requestId:action.actionId}}:null,
      createdAt:action.createdAt,updatedAt:action.updatedAt};
  }

  private pendingWire(row: PendingRow): Record<string,unknown> { return pendingWire(row); }

  private workerWire(row:Record<string,unknown>,agentType:AgentType,label:string):Record<string,unknown>{
    const machineId=String(row.id),capabilities=parseJson<string[]>(row.capabilities,[]),features=parseJson<string[]>(row.features_json,[]);
    return{id:buildWorkerId(agentType,machineId),machineId,machineName:String(row.name),agentType,name:`${label} @ ${String(row.name)}`,status:String(row.status),
      platform:String(row.platform),hostname:String(row.hostname),capabilities:[...new Set([...capabilities,...features])],
      workspaces:[],recentWorkspaces:[],lastSeenAt:Number(row.last_seen_at),bridgeVersion:row.bridge_version?String(row.bridge_version):null,
      sharedSkills:parseJson<unknown[]>(row.shared_skills_json,[]),
      activeSessionCount:0};
  }

  /** The agent workers a machine hosts, mirroring the /workers listing: Codex is
   *  always present; the others appear when the bridge advertises their capability. */
  private machineAgents(capabilities:string[]):Array<{agentType:AgentType;label:string}>{
    const agents:Array<{agentType:AgentType;label:string}>=[{agentType:"codex-cli",label:"Codex"}];
    if(capabilities.includes("claude-code"))agents.push({agentType:"claude-code",label:"Claude"});
    if(capabilities.includes("pi"))agents.push({agentType:"pi",label:"Pi"});
    if(capabilities.includes("grok"))agents.push({agentType:"grok",label:"Grok"});
    return agents;
  }
}

/**
 * A pending request as every client sees it, on the stream and over REST alike, so a live card never
 * lacks what a reload shows. `id` is the generic identity key (stream upserts, list dedup, resolve);
 * approvalId/requestId stay for callers that read them. Two choices are the Control Plane's own, both
 * answered as allow: “allow-similar” teaches the reviewer the class of call, “allow-session-all” lets
 * the session do anything from now on.
 */
export function pendingWire(row: PendingRow): Record<string,unknown> {
  const common={id:row.id,sessionId:row.sessionId,runId:row.runId,turnId:row.turnId,
    workerId:buildWorkerId((row.agentType??"codex-cli") as AgentType,row.machineId),
    status:row.status,requestedAt:row.requestedAt,resolvedAt:row.resolvedAt};
  if(row.kind==="approval"){
    const choices=Array.isArray(row.request.choices)?row.request.choices as string[]:[];
    const extra=choices.includes("allow")?[...(row.request.similar?["allow-similar"]:[]),"allow-session-all"]:[];
    return {approvalId:row.id,...common,kind:row.request.kind,summary:row.request.summary,choices:[...choices,...extra],
      ...(row.request.analysis?{analysis:row.request.analysis}:{}),decision:row.decision?.choice??null};
  }
  return {requestId:row.id,...common,questions:row.request.questions,blocking:row.request.blocking!==false,answers:row.decision?.answers??null};
}

/** Whether a title is just the session's first prompt cut short (how Pi names a session), not a name. */
function promptLike(title: string, prompt: string): boolean {
  const squash = (text: string) => text.replace(/\s+/g, " ").replace(/[…\.]+$/, "").trim();
  const name = squash(title), first = squash(prompt);
  return Boolean(name) && Boolean(first) && (first.startsWith(name) || name.startsWith(first));
}

/** The agent's own name for a session wins; a given title replaces none, or one that only repeats the first prompt. */
function sessionTitle(row: Record<string, unknown>, promptSummary: string | null): string | null {
  if (row.manual_title) return String(row.manual_title);
  const own = row.title ? String(row.title) : null, given = row.auto_title ? String(row.auto_title) : null;
  if (!given) return own;
  return own && !promptLike(own, String(row.prompt_summary ?? promptSummary ?? "")) ? own : given;
}

