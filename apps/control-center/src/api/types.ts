import type { ViewChanges, ViewPage } from "@agent-bridge/transcript";

export interface Worker {
  id: string; name: string; status: string; capabilities: string[];
  recentWorkspaces?: { name: string; path: string }[]; workspaces: string[];
}
export interface Session {
  sessionId: string; workerId: string; machineId: string; agent: string;
  title: string | null; promptSummary: string | null; projectName: string; workspace: string;
  status: string; activeTurnId: string | null; updatedAt: number; createdAt: number; lastPromptAt?: number | null;
  /** The human let it do anything without asking (“本会话全部允许”). */
  trusted?: boolean;
  /** Agent replies so far; unread badges compare it with what this device last saw. */
  messageCount?: number;
  /** Moves with every change of the conversation view; above the held revision means fetch changes. */
  viewRevision?: number;
  pendingApprovalCount: number; pendingUserInputCount: number;
  /** The chat room that relays this session; its replies are read there, so the list shows no unread count. */
  room?: { connector: string; roomId: string; name: string };
  /** The automation whose run started it; the list hides these unless asked, the task's runs link to them. */
  automation?: string;
  capabilities?: string[]; historyCompleteness?: string; source?: string;
  error?: { error: { message: string } } | null;
}
export interface SessionEvent {
  eventId: string; cursor: string; sessionId: string; type: string; turnId: string | null; itemId?: string | null;
  timestamp: number; payload: Record<string, unknown>;
}
export interface Question {
  id: string; header?: string; question: string; isOther?: boolean; isSecret?: boolean;
  options?: { label: string; description?: string }[] | null;
}
export interface Pending {
  id?: string; approvalId?: string; requestId?: string; sessionId: string; status: string;
  summary?: string; kind?: string; choices?: string[]; questions?: Question[];
  /** Why the reviewer handed this to you: what it does and how risky it is. */
  analysis?: { what: string; risk: string; reason: string };
}
export interface ModelInfo {
  id: string; model: string; displayName: string; isDefault?: boolean; defaultReasoningEffort?: string;
  supportedReasoningEfforts?: { reasoningEffort: string; description?: string }[];
}
export interface AttachmentRef { id: string; filename: string; mimeType: string; size: number }
export interface Action {
  actionId: string; kind: string; status: "accepted" | "succeeded" | "failed";
  sessionId: string | null; turnId: string | null;
  error: { error: { code: string; message: string; retryable: boolean } } | null;
}
export interface Page<T> { data: T[]; nextCursor: string | null; hasMore: boolean; streamCursor: string }
export interface Snapshot {
  sessions: Session[]; workers: Worker[]; approvals: Pending[]; userInput: Pending[];
  streamCursor: string; truncated: { sessions: boolean };
}
/** GET /sessions/{id}/detail: `changes` after the revision sent as `since`, otherwise the latest `view` page. */
export interface SessionDetail {
  session: Session; approvals: Pending[]; userInput: Pending[]; workers: Worker[]; streamCursor: string;
  view?: Omit<ViewPage, "streamCursor">; changes?: Omit<ViewChanges, "streamCursor">;
}
/** Session-level model gateway usage (GET /sessions/{id}/model-usage). Metadata only: no prompts or keys. */
export interface ModelUsageTotals {
  inputTokens: number; promptTokens: number; completionTokens: number; cacheTokens: number; quota: number;
  consumptionLogs: number; errorLogs: number;
}
export interface ModelUsageLog {
  tokensApiRequestId: string; type: number; inputTokens?: number; promptTokens?: number;
  completionTokens?: number; cacheTokens?: number; quota?: number;
  modelName?: string; upstreamModelName?: string; requestedModel?: string; isModelMapped?: boolean;
  content?: string; status?: string; errorType?: string; errorCode?: string;
}
export interface ModelUsageAttempt {
  provider: string; model: string; status?: number; ms?: number; error?: string;
  skipped?: "protocol" | "cooldown"; cooldownMs?: number; cooldownTriggerRequestId?: string;
  tokensApiRequestId?: string;
}
export interface ModelUsageRequest {
  requestId: string; endpoint: string | null; attributionSource: string | null;
  requestedModel: string | null; servedProvider: string | null; servedModel: string | null;
  finalStatus: number | null; stream: boolean; clientAborted: boolean;
  startedAt: number | null; finishedAt: number | null; totalMs: number | null;
  fallback: boolean; attempts: ModelUsageAttempt[];
  usage: {
    status: string; attempts: number; fetchedAt: number | null;
    totals: ModelUsageTotals | null; logs: ModelUsageLog[]; missing: string[];
    reason?: string; lastError?: string;
  };
}
export interface ModelUsageBilling {
  displayType: "USD" | "CNY" | "TOKENS" | "CUSTOM";
  quotaPerUnit: number; usdToCurrency: number; symbol: string; fetchedAt: number;
}
export interface SessionModelUsage {
  sessionId: string;
  billing?: ModelUsageBilling;
  summary: {
    requestCount: number; servedCount: number; failedCount: number; clientAbortedCount: number;
    fallbackCount: number; cooldownSkipCount: number;
    actualModels: Array<{ provider: string | null; model: string; count: number }>;
    requestedModels: Array<{ model: string; count: number }>;
    usage: {
      status: "none" | "pending" | "partial" | "done" | "unavailable";
      counts: { pending: number; partial: number; done: number; unavailable: number };
      backfillEnabled: boolean; resolvedRequests: number; totals: ModelUsageTotals;
    };
  };
  requests: ModelUsageRequest[];
}
export interface Envelope {
  cursor: string; eventId: string; type: string; sessionId: string | null;
  resource: { kind: string; id: string }; data: unknown;
}
export const isLive = (s?: Session) => Boolean(s && ["creating", "active", "waiting_for_approval", "waiting_for_input"].includes(s.status));
export const pendingId = (p: Pending) => p.id ?? p.approvalId ?? p.requestId ?? "";
export const segment = encodeURIComponent;
