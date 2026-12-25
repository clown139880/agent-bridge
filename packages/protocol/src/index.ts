export const AGENT_STATUSES = [
  "starting",
  "update_waiting",
  "update_required",
  "update_failed",
  "working",
  "waiting",
  "blocked",
  "completed",
  "failed",
  "stopped",
  "unknown",
] as const;

export type AgentStatus = (typeof AGENT_STATUSES)[number];
export type AgentType = "codex-cli" | "codex-desktop" | "claude-code" | "opencode" | "pi" | "grok";
export const BRIDGE_PROTOCOL_VERSION = 3;

/**
 * Short worker-id prefix per agent family. Worker ids are `${prefix}@${machineId}`.
 * Codex CLI/Desktop share the historical `codex` prefix for backward compatibility.
 */
export function workerPrefix(agentType: AgentType): string {
  switch (agentType) {
    case "claude-code":
      return "claude";
    case "opencode":
      return "opencode";
    case "pi":
      return "pi";
    case "grok":
      return "grok";
    default:
      return "codex";
  }
}

/** Build a worker id, e.g. workerId("claude-code","hal") => "claude@hal". */
export function workerId(agentType: AgentType, machineId: string): string {
  return `${workerPrefix(agentType)}@${machineId}`;
}

/** Parse a worker id into its agent prefix and machine id, or undefined if malformed. */
export function parseWorkerId(id: string): { prefix: string; machineId: string } | undefined {
  const at = id.indexOf("@");
  if (at <= 0 || at === id.length - 1) return undefined;
  return { prefix: id.slice(0, at), machineId: id.slice(at + 1) };
}

export type SessionActivityStatus =
  | "creating" | "active" | "waiting_for_approval" | "waiting_for_input"
  | "idle" | "offline" | "error" | "unknown";
export type TurnStatus = "in_progress" | "completed" | "failed" | "interrupted" | "unknown";
export type PendingResolutionStatus = "pending" | "accepted" | "denied" | "resolved_elsewhere" | "expired";
export type ActionKind = "create_session" | "submit_turn" | "interrupt_turn"
  | "resolve_approval" | "resolve_user_input" | "delete_session";
export type ActionStatus = "accepted" | "succeeded" | "failed";

export type AgentEventType =
  | "agent.started"
  | "agent.output"
  | "agent.progress"
  | "agent.waiting"
  | "agent.blocked"
  | "agent.completed"
  | "agent.failed"
  | "agent.stopped";

export interface AgentEvent {
  type: AgentEventType;
  eventId?: string;
  sessionId: string;
  timestamp: number;
  text?: string;
  summary?: string;
  exitCode?: number;
  durationMs?: number;
}

export interface SessionDiscoveredMessage {
  type: "session.discovered";
  requestId?: string;
  sessionId: string;
  /**
   * The agent's own resumable id (Claude/pi uuid, Codex thread id, ACP session id). Omitted until
   * the agent has reported one; never filled in with the public `sessionId`.
   */
  nativeSessionId?: string;
  agentType: AgentType;
  projectPath: string;
  projectName?: string;
  title?: string;
  promptSummary?: string;
  status: AgentStatus;
  createdAt: number;
  /** Last real thread activity. Inventory and reconnect time must not replace it. */
  updatedAt?: number;
  model?: string;
  /** Memory seam: stable cross-machine project key (e.g. derived from git remote). */
  projectIdentity?: string;
}

export interface RegisterMessage {
  type: "register";
  machineId: string;
  name: string;
  platform: NodeJS.Platform;
  hostname: string;
  capabilities: string[];
  bridgeVersion?: string;
  protocolVersion?: number;
  features?: string[];
  token?: string;
  sharedSkills?: Array<{
    name: string;
    version: string;
    status: "installed" | "modified" | "missing";
    dependencies: Record<string, "configured" | "missing" | "unknown">;
  }>;
}

export interface RegisteredMessage {
  type: "registered";
  machineId: string;
}

export interface BridgeUpdateAnnouncementMessage {
  type: "bridge_update.available";
  latestVersion: string;
  source: string;
  publishedAt?: number;
  epoch?: string;
}

export interface BridgeUpdateCheckMessage {
  type: "bridge_update.check";
  currentVersion: string;
}

export type BridgeUpdatePhase =
  | "discovered"
  | "deferred"
  | "fetching"
  | "fetched"
  | "validating"
  | "restarting"
  | "completed"
  | "failed"
  | "rolled_back";

export interface BridgeUpdateStatusMessage {
  type: "bridge_update.status";
  phase: BridgeUpdatePhase;
  currentVersion: string;
  latestVersion: string;
  updatable: boolean;
  fetched: boolean;
  reason?: string;
}

export interface BridgeIdleMessage {
  type: "bridge.idle";
  machineId: string;
  timestamp: number;
}

export interface HeartbeatMessage {
  type: "heartbeat";
  machineId: string;
  timestamp: number;
  activeSessionIds?: string[];
  waitingSessionIds?: string[];
  blockedSessionIds?: string[];
}

/**
 * Reference to an uploaded attachment (image/file) stored on the control-plane.
 * Messages carry refs, never the bytes; the bridge fetches bytes by id at send
 * time. Mirrors hapi's AttachmentMetadata (minus the host-local `path`).
 */
export interface AttachmentRef {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
}

export interface CodexModelInfo {
  id: string;
  model: string;
  displayName: string;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: Array<{ reasoningEffort: string; description?: string }>;
}
/** `agentType` selects the backend to enumerate; a bridge runs several and they have different catalogs. */
export interface ModelCatalogRequestMessage { type: "model_catalog_request"; requestId: string; agentType?: AgentType; }
export interface ModelCatalogResponseMessage {
  type: "model_catalog_response";
  requestId: string;
  models?: CodexModelInfo[];
  error?: string;
}

export type ApprovalKind = "command" | "file-change" | "permissions";
/** "allow-always" (Claude only, never for command or edit tools) keeps allowing the tool in every later session. */
export type ApprovalChoice = "allow" | "deny" | "allow-session" | "allow-always";

export interface ApprovalRequestMessage {
  type: "approval_request";
  sessionId: string;
  approvalId: string;
  kind: ApprovalKind;
  summary: string;
  choices: ApprovalChoice[];
  turnId?: string;
  requestedAt?: number;
}

export interface ApprovalResolvedMessage {
  type: "approval_resolved";
  sessionId: string;
  approvalId: string;
  choice?: ApprovalChoice;
  resolvedAt?: number;
}

export interface UserInputOption { label: string; description: string; }
export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: UserInputOption[] | null;
}

export interface UserInputRequestMessage {
  type: "user_input_request";
  sessionId: string;
  requestId: string;
  turnId?: string;
  questions: UserInputQuestion[];
  requestedAt: number;
  /** false: the turn keeps running while the question waits; it does not block new input. Default true. */
  blocking?: boolean;
}

export interface UserInputResolvedMessage {
  type: "user_input_resolved";
  sessionId: string;
  requestId: string;
  resolvedAt: number;
}

export type SessionSource = "app-server" | "desktop-rollout" | "claude-cli" | "pi-rpc" | "acp";

export interface SessionState {
  sessionId: string;
  /** The agent's own resumable id; omitted until known (see SessionDiscoveredMessage). */
  nativeSessionId?: string;
  agentType: AgentType;
  projectPath: string;
  projectName: string;
  title?: string;
  promptSummary?: string;
  activityStatus: SessionActivityStatus;
  activeTurnId?: string;
  lastTurnStatus?: TurnStatus;
  createdAt: number;
  updatedAt: number;
  source: SessionSource;
  historyCompleteness: "full" | "loaded-only" | "terminal-only";
  /** Memory seam: stable cross-machine project key (e.g. derived from git remote). */
  projectIdentity?: string;
  /** Item ids of the tasks still running beside it (feature `task-inventory`); any other open task of the session is gone. */
  openTaskItemIds?: string[];
}

/** A physical place where a presentation group can execute. */
export interface SessionExecutionLocation {
  workerId: string;
  workerName: string;
  agent: AgentType;
  machineId: string;
  machineName: string;
  workspace: string;
  online: boolean;
  available: boolean;
}

/** Server-owned grouping and ordering for session catalog presentation. */
export interface SessionPresentationGroup {
  groupId: string;
  kind: "repository" | "location";
  title: string;
  projectIdentity?: string;
  updatedAt: number;
  executionLocations: SessionExecutionLocation[];
  sessions: Array<Record<string, unknown>>;
}

export interface StateSnapshotMessage {
  type: "state.snapshot";
  generation: string;
  sessions: SessionState[];
  approvals: Array<Omit<ApprovalRequestMessage, "type">>;
  userInputs: Array<Omit<UserInputRequestMessage, "type">>;
  complete: boolean;
}

export type StructuredSessionEventType =
  | "session.discovered" | "session.updated" | "turn.started" | "turn.completed"
  | "turn.failed" | "turn.interrupted" | "message.completed" | "command.completed"
  | "file_change.completed" | "progress" | "approval.requested" | "approval.resolved"
  | "user_input.requested" | "user_input.resolved" | "model.rerouted" | "context.updated" | "error"
  | "tool.started" | "tool.completed" | "task.started" | "task.progress" | "task.completed";

/** What the model is producing right now; a `progress` event marks each switch. */
export type ProgressPhase = "thinking" | "writing";
/** Work the agent runs beside its turn: a subagent, a background shell, or a monitor. */
export type TaskKind = "agent" | "bash" | "monitor" | "other";
export type TaskStatus = "completed" | "failed" | "killed" | "stopped" | "lost";

export interface StructuredSessionEventMessage {
  type: "session.event";
  eventId: string;
  eventType: StructuredSessionEventType;
  sessionId: string;
  timestamp: number;
  turnId?: string;
  itemId?: string;
  payload: Record<string, unknown>;
}

export interface CreateSessionActionMessage {
  type: "action.create_session";
  actionId: string;
  agentType?: AgentType;
  projectPath: string;
  input?: string;
  model?: string;
  /** An agent effort level, or DEFAULT_EFFORT; omitted keeps the session's current effort. */
  reasoningEffort?: string;
  attachments?: AttachmentRef[];
  /** Memory scope to bootstrap from instead of resolving it from the workspace (a room's project). */
  memoryScope?: string;
}
/** `reasoningEffort` value that returns a session to its agent's default effort. */
export const DEFAULT_EFFORT = "default";
export interface SubmitTurnActionMessage {
  type: "action.submit_turn";
  actionId: string;
  sessionId: string;
  input: string;
  delivery: "auto" | "steer" | "start_turn";
  expectedTurnId?: string;
  model?: string;
  reasoningEffort?: string;
  attachments?: AttachmentRef[];
  /**
   * Context to revive a session the bridge no longer holds in memory (e.g. a
   * Claude subprocess that died on a bridge restart/self-update). When the bridge
   * has no adapter for `sessionId`, it resumes the session on the named agent in
   * `workspace` using `nativeSessionId` (the agent's own resumable id) before
   * applying this turn — so conversations survive bridge restarts. `syncedAt` is
   * the time of the newest stored event: transcript entries after it were written
   * outside the bridge (e.g. the session was resumed in a CLI) and are backfilled.
   */
  resume?: { agentType: AgentType; workspace: string; nativeSessionId?: string; syncedAt?: number; memoryScope?: string };
}
export interface InterruptTurnActionMessage {
  type: "action.interrupt_turn";
  actionId: string;
  sessionId: string;
  expectedTurnId?: string;
}
export interface ResolveApprovalActionMessage {
  type: "action.resolve_approval";
  actionId: string;
  sessionId: string;
  approvalId: string;
  choice: ApprovalChoice;
}
export interface ResolveUserInputActionMessage {
  type: "action.resolve_user_input";
  actionId: string;
  sessionId: string;
  requestId: string;
  answers: Record<string, { answers: string[] }>;
}
export interface DeleteSessionActionMessage {
  type: "action.delete_session";
  actionId: string;
  sessionId: string;
  /** Explicit owner for retained sessions absent from the adapter's live snapshot. */
  agentType?: AgentType;
}
export interface ActionResultMessage {
  type: "action.result";
  actionId: string;
  kind: ActionKind;
  status: "succeeded" | "failed";
  sessionId?: string;
  turnId?: string;
  resolvedAction?: "steer" | "start_turn";
  error?: { code: string; message: string; retryable: boolean };
  timestamp: number;
}

export interface ActionProgressMessage {
  type: "action.progress";
  actionId: string;
  phase: "runtime_switch";
  leaseMs: number;
  message?: string;
  timestamp: number;
}

export interface SessionDeletedMessage {
  type: "session.deleted";
  sessionId: string;
  timestamp: number;
}

export interface ApprovalResponseMessage {
  type: "approval_response";
  sessionId: string;
  approvalId: string;
  choice: ApprovalChoice;
}

export interface ErrorMessage {
  type: "error";
  message: string;
  sessionId?: string;
  code?: "update_required" | "update_failed";
}

export interface ArchiveAckMessage {
  type: "archive.ack";
  eventId: string;
}

export interface ArchiveGapMessage {
  type: "archive.gap";
  gapId: string;
  firstEventId?: string;
  lastEventId?: string;
  droppedCount: number;
  reason: "outbox-capacity";
  reportedAt: number;
}

export interface ArchiveGapAckMessage {
  type: "archive.gap_ack";
  gapId: string;
}

/**
 * Re-send the session's history from `since` (ms): only what happened while its Bridge was offline.
 * Sent after a reconnect to a Bridge advertising `history-backfill`, for the sessions whose inventory
 * `updatedAt` is later than when it went away, so a restart reads and resends nothing else.
 */
export interface HistoryBackfillMessage {
  type: "history.backfill";
  sessionId: string;
  since: number;
}

/** The Bridge feature flag for model-config push/result exchange. */
export const MODEL_CONFIG_FEATURE = "model-config";

export type ModelConfigAgent = "codex-cli" | "claude-code" | "pi";

export interface ModelConfigAgentDesired {
  /** Default model name the agent should carry (a route or forwardable model name). */
  model: string;
}

/** Control Plane -> Bridge (docs/model-gateway-design.zh.md §6.2). Sent only over the authenticated WS. */
export interface ModelConfigPushMessage {
  type: "model_config.push";
  /** Normalized registry SHA-256; idempotency and status key. */
  revision: string;
  /** Gateway base like http://control-host:8788 (no /v1; each agent config appends what it needs). */
  gatewayUrl: string;
  /** Local gateway access key; never logged, never persisted to state files. */
  gatewayKey: string;
  /** Only the agents that should be enabled; a previously managed agent missing here means “revert”. */
  agents: Partial<Record<ModelConfigAgent, ModelConfigAgentDesired>>;
  /** Sorted registry route keys; Pi models.json must advertise every route, not only catalog entries. */
  models?: string[];
  /** Optional Pi model metadata from registry.catalog; defaults apply when omitted. */
  catalog?: Record<string, { reasoning?: boolean; input?: string[]; contextWindow?: number; maxTokens?: number }>;
}

export type ModelConfigAgentStatus = "applied" | "unchanged" | "reverted" | "failed";

export interface ModelConfigAgentResult {
  agent: ModelConfigAgent;
  status: ModelConfigAgentStatus;
  /** Whether a file changed (applied/reverted usually true; unchanged false). */
  changed?: boolean;
  /** A long-lived agent process (Codex Desktop/App Server) must restart for this to take effect. */
  restartRequired?: boolean;
  /** Touched/backup paths for troubleshooting; never file contents or keys. */
  files?: string[];
  error?: string;
}

/** Bridge -> Control Plane. */
export interface ModelConfigResultMessage {
  type: "model_config.result";
  revision: string;
  at: number;
  results: ModelConfigAgentResult[];
}

export type BridgeToControlMessage =
  | RegisterMessage
  | BridgeUpdateCheckMessage
  | BridgeUpdateStatusMessage
  | BridgeIdleMessage
  | HeartbeatMessage
  | SessionDiscoveredMessage
  | AgentEvent
  | ApprovalRequestMessage
  | ApprovalResolvedMessage
  | UserInputRequestMessage
  | UserInputResolvedMessage
  | StateSnapshotMessage
  | StructuredSessionEventMessage
  | SessionDeletedMessage
  | ActionProgressMessage
  | ActionResultMessage
  | ModelCatalogResponseMessage
  | ModelConfigResultMessage
  | ArchiveGapMessage
  | ErrorMessage;

export type ControlToBridgeMessage =
  | RegisteredMessage
  | BridgeUpdateAnnouncementMessage
  | ApprovalResponseMessage
  | CreateSessionActionMessage
  | SubmitTurnActionMessage
  | InterruptTurnActionMessage
  | ResolveApprovalActionMessage
  | ResolveUserInputActionMessage
  | DeleteSessionActionMessage
  | ModelCatalogRequestMessage
  | ModelConfigPushMessage
  | ArchiveAckMessage
  | ArchiveGapAckMessage
  | HistoryBackfillMessage
  | ErrorMessage;

export function parseMessage(raw: string): { type: string; [key: string]: unknown } | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || !("type" in value) || typeof value.type !== "string") {
      return undefined;
    }
    return value as { type: string; [key: string]: unknown };
  } catch {
    return undefined;
  }
}

export function statusForEvent(type: AgentEventType): AgentStatus | undefined {
  const statuses: Partial<Record<AgentEventType, AgentStatus>> = {
    "agent.started": "working",
    "agent.output": "working",
    "agent.progress": "working",
    "agent.waiting": "waiting",
    "agent.blocked": "blocked",
    "agent.completed": "completed",
    "agent.failed": "failed",
    "agent.stopped": "stopped",
  };
  return statuses[type];
}
