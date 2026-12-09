import type { AgentMemory, ScopeInfo, Writer } from "@agent-bridge/agent-memory";
import type { AgentControlStore } from "@agent-bridge/database";
import type { BridgeRegistry } from "./bridge-registry.js";

/** Agents a chat room can run, by worker-id prefix. */
export const CONVERSATION_AGENTS = ["pi", "codex", "claude", "grok"] as const;
export type ConversationAgent = typeof CONVERSATION_AGENTS[number];
const DEFAULT_AGENT: ConversationAgent = "pi";
const AGENT_TYPES: Record<string, ConversationAgent> = { pi: "pi", "codex-cli": "codex", "claude-code": "claude", grok: "grok" };

export interface Conversation {
  connector: string;
  roomId: string;
  /** "" is the room's main timeline; otherwise the id of the thread's root message. */
  threadId: string;
  /** The session this conversation continues; null until its next message starts one. */
  sessionId: string | null;
  /** Agent for the conversation's next new session: the last one used, pi at first. A thread keeps its own, else takes the room's. */
  agent: ConversationAgent;
  scope: { id: string; title: string } | null;
  /** Where a new session runs, from the scope's bound locations or its repository's sessions. */
  target: { workerId: string; workspace: string } | null;
  problem?: "room_unbound" | "scope_has_no_workspace" | "memory_unavailable";
  /** The room is unbound and its messages go to the setup target, which helps bind it. */
  setup?: boolean;
}

/**
 * Chat connectors (Matrix, WeChat, …) keep no project state of their own. A room's project is
 * its central memory scope (`rooms: [matrix:!id]`); this records which session each room and
 * thread continues, so a `new` session takes over the room and the old one stops reporting there.
 */
export class Conversations {
  constructor(private readonly store: AgentControlStore, private readonly registry: BridgeRegistry,
    private readonly memory?: AgentMemory, private readonly setup?: { workerId: string; workspace: string }) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_rooms (connector TEXT NOT NULL, room_id TEXT NOT NULL,
        agent TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(connector, room_id));
      CREATE TABLE IF NOT EXISTS conversation_threads (connector TEXT NOT NULL, room_id TEXT NOT NULL,
        thread_id TEXT NOT NULL, session_id TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(connector, room_id, thread_id));
      CREATE INDEX IF NOT EXISTS conversation_threads_session ON conversation_threads(session_id);
      CREATE TABLE IF NOT EXISTS conversation_sessions (session_id TEXT PRIMARY KEY, connector TEXT NOT NULL,
        room_id TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT OR IGNORE INTO conversation_sessions SELECT session_id,connector,room_id,updated_at
        FROM conversation_threads WHERE session_id IS NOT NULL;
    `);
    // A thread (a parallel session opened with @) chooses its agent apart from the room's main timeline.
    if (!(store.db.prepare("PRAGMA table_info(conversation_threads)").all() as Array<{ name: string }>).some((c) => c.name === "agent"))
      store.db.exec("ALTER TABLE conversation_threads ADD COLUMN agent TEXT");
  }

  list(connector: string): Array<{ roomId: string; threadId: string; sessionId: string }> {
    return (this.store.db.prepare(`SELECT room_id,thread_id,session_id FROM conversation_threads
      WHERE connector=? AND session_id IS NOT NULL ORDER BY updated_at`).all(connector) as Array<Record<string, string>>)
      .map((row) => ({ roomId: row.room_id!, threadId: row.thread_id!, sessionId: row.session_id! }));
  }

  get(connector: string, roomId: string, threadId = ""): Conversation {
    const thread = this.store.db.prepare("SELECT session_id,agent FROM conversation_threads WHERE connector=? AND room_id=? AND thread_id=?")
      .get(connector, roomId, threadId) as { session_id: string | null; agent: ConversationAgent | null } | undefined;
    const room = this.store.db.prepare("SELECT agent FROM conversation_rooms WHERE connector=? AND room_id=?")
      .get(connector, roomId) as { agent: ConversationAgent } | undefined;
    const agent = (threadId ? thread?.agent : undefined) ?? room?.agent ?? DEFAULT_AGENT;
    let sessionId = thread?.session_id ?? null;
    const session = sessionId ? this.store.session(sessionId) : undefined;
    if (sessionId && !session) sessionId = null; // deleted elsewhere: the next message starts a new one
    const base = { connector, roomId, threadId, sessionId, agent };
    if (!this.memory) return { ...base, scope: null, target: null, problem: "memory_unavailable" };
    const scope = this.scopeOf(connector, roomId);
    if (!scope) {
      // Until the room is bound, its messages go to the setup agent, which helps create and bind a scope.
      if (!this.setup) return { ...base, scope: null, target: null, problem: "room_unbound" };
      const target = session ? { workerId: String(session.workerId), workspace: String(session.workspace) } : this.setup;
      return { ...base, scope: null, target, problem: "room_unbound", setup: true };
    }
    const target = session ? { workerId: String(session.workerId), workspace: String(session.workspace) } : this.target(scope, agent);
    return { ...base, scope: { id: scope.id, title: scope.title }, target, ...(target ? {} : { problem: "scope_has_no_workspace" as const }) };
  }

  /**
   * `sessionId: null` is `new`: the conversation's next message starts a session with `agent`. A thread's agent is its own;
   * only the main timeline's sets the room's.
   */
  set(connector: string, roomId: string, threadId: string, change: { sessionId?: string | null; agent?: ConversationAgent }): Conversation {
    const now = Date.now();
    const chooseAgent = (agent: ConversationAgent) => threadId
      ? this.store.db.prepare(`INSERT INTO conversation_threads(connector,room_id,thread_id,session_id,updated_at,agent) VALUES(?,?,?,NULL,?,?)
        ON CONFLICT(connector,room_id,thread_id) DO UPDATE SET agent=excluded.agent,updated_at=excluded.updated_at`).run(connector, roomId, threadId, now, agent)
      : this.store.db.prepare(`INSERT INTO conversation_rooms VALUES(?,?,?,?)
        ON CONFLICT(connector,room_id) DO UPDATE SET agent=excluded.agent,updated_at=excluded.updated_at`).run(connector, roomId, agent, now);
    this.store.transaction(() => {
      if (change.agent) chooseAgent(change.agent);
      if (change.sessionId !== undefined) {
        // A session reports to one conversation: binding it here detaches it from any other.
        if (change.sessionId) this.store.db.prepare("UPDATE conversation_threads SET session_id=NULL,updated_at=? WHERE session_id=?").run(now, change.sessionId);
        this.store.db.prepare(`INSERT INTO conversation_threads(connector,room_id,thread_id,session_id,updated_at) VALUES(?,?,?,?,?)
          ON CONFLICT(connector,room_id,thread_id) DO UPDATE SET session_id=excluded.session_id,updated_at=excluded.updated_at`)
          .run(connector, roomId, threadId, change.sessionId, now);
        // Remember the room's scope even after `new` detaches the session, for its bootstrap on resume.
        if (change.sessionId && this.bound(connector, roomId)) this.store.db.prepare(`INSERT INTO conversation_sessions VALUES(?,?,?,?)
          ON CONFLICT(session_id) DO UPDATE SET connector=excluded.connector,room_id=excluded.room_id,updated_at=excluded.updated_at`)
          .run(change.sessionId, connector, roomId, now);
        // A setup session in an unbound room does not choose the agent of the room's own sessions.
        const agent = change.sessionId && this.bound(connector, roomId) ? AGENT_TYPES[String(this.store.session(change.sessionId)?.agent)] : undefined;
        if (agent && !change.agent) chooseAgent(agent);
      }
    });
    return this.get(connector, roomId, threadId);
  }

  /**
   * Bind the room (and optionally a machine path) to a scope in central memory. Binding a room
   * that was unbound ends its setup sessions: the next message starts one in the scope.
   */
  bind(writer: Writer, connector: string, roomId: string, scopeId: string, location?: { machine: string; path: string }): Conversation {
    if (!this.memory) throw new Error("memory_unavailable");
    const wasBound = this.bound(connector, roomId);
    this.memory.bind(writer, scopeId, { room: `${connector}:${roomId}`, location });
    if (!wasBound) this.store.db.prepare("UPDATE conversation_threads SET session_id=NULL,updated_at=? WHERE connector=? AND room_id=?")
      .run(Date.now(), connector, roomId);
    return this.get(connector, roomId);
  }

  /** The memory scope a session started from a room belongs to, for its bootstrap on resume. */
  scopeForSession(sessionId: string): string | undefined {
    const row = this.store.db.prepare("SELECT connector,room_id FROM conversation_sessions WHERE session_id=?")
      .get(sessionId) as { connector: string; room_id: string } | undefined;
    return row && this.memory ? this.scopeOf(row.connector, row.room_id)?.id : undefined;
  }

  /** Every chat room bound to a memory scope, named by the scope's title (a notice target picker). */
  rooms(): Array<{ target: string; name: string; scope: string }> {
    if (!this.memory) return [];
    return this.memory.scopes().filter((scope) => scope.status !== "archived")
      .flatMap((scope) => scope.rooms.map((room) => ({ target: room, name: scope.title || scope.id, scope: scope.id })))
      .sort((a, b) => a.name.localeCompare(b.name, "zh"));
  }

  /** The room relaying a session, named by its scope's title, for the session list. */
  relayRoom(sessionId: string): { connector: string; roomId: string; name: string } | undefined {
    const row = this.store.db.prepare("SELECT connector,room_id FROM conversation_threads WHERE session_id=? LIMIT 1")
      .get(sessionId) as { connector: string; room_id: string } | undefined;
    if (!row) return undefined;
    const scope = this.memory ? this.scopeOf(row.connector, row.room_id) : undefined;
    return { connector: row.connector, roomId: row.room_id, name: scope?.title ?? row.room_id };
  }

  /** Whether a room still relays this session's replies and requests, so the phone need not also alert. */
  relays(sessionId: string): boolean {
    return Boolean(this.store.db.prepare("SELECT 1 FROM conversation_threads WHERE session_id=? LIMIT 1").get(sessionId));
  }

  /** Where a scheduled task of the scope runs a new session: its bound location, as a room's new session would. */
  scopeTarget(scopeId: string, agent: string): Conversation["target"] {
    const scope = this.memory?.scope(scopeId);
    return scope ? this.target(scope, agent as ConversationAgent) : null;
  }

  validScope(scopeId: string): boolean {
    return Boolean(this.memory?.scopes().some((scope) => scope.id === scopeId && scope.status !== "archived"));
  }

  private bound(connector: string, roomId: string): boolean {
    return Boolean(this.memory && this.scopeOf(connector, roomId));
  }

  private scopeOf(connector: string, roomId: string): ScopeInfo | undefined {
    return this.memory!.roomScope(`${connector}:${roomId}`);
  }

  /** A bound location on an online machine first; otherwise the latest session of the scope's repository. */
  private target(scope: ScopeInfo, agent: ConversationAgent): Conversation["target"] {
    const online = (machine: string) => Boolean(this.registry.get(machine));
    const location = scope.locations.find((item) => online(item.machine)) ?? scope.locations[0];
    if (location) return { workerId: `${agent}@${location.machine}`, workspace: location.path };
    if (!scope.repositories.length) return null;
    const rows = this.store.db.prepare(`SELECT machine_id,project_path FROM sessions WHERE project_identity IN
      (${scope.repositories.map(() => "?").join(",")}) ORDER BY updated_at DESC LIMIT 50`).all(...scope.repositories) as
      Array<{ machine_id: string; project_path: string }>;
    const row = rows.find((item) => online(item.machine_id)) ?? rows[0];
    return row ? { workerId: `${agent}@${row.machine_id}`, workspace: row.project_path } : null;
  }
}
