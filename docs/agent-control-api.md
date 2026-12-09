# Agent Control API 契约（v1）

> 状态：**已随 Agent Bridge 0.5.0 发布并部署**；后续 0.5.x 保持本页 v1 兼容契约。
> 0.6.96 起 Hermes Worker API（`POST /runs` 与 `/runs/{runId}/*`）和 Hermes Kanban 插件已移除；
> `GET /runs` 与 `GET /sessions/{sessionId}/runs` 只读历史 run。Hermes 经 `/mcp/bridge`（本 API 的 MCP 封装，工具 `workers/sessions/session/pending/wait/create/turn/approve/answer/interrupt`）驱动 session。

## 1. 范围与原则

Agent Bridge 是外部 Codex/Claude thread/session 的唯一执行状态来源。UI 展示和操控 Bridge session，不把它复制成
DSH 原生 Session。API 中的 `taskId`、`conversationId` 只是关联标识。

本文使用三类标签：

- **现有**：0.4.2 已提供，必须保持兼容。
- **扩展**：保留现有路径和字段，建议只增加可选字段或查询能力。
- **新增**：相对发布版 0.4.2 新增、已在本卡工作树实现的契约。

除明确写为现有响应外，本文 JSON 和 TypeScript 定义描述已实现 v1。所有时间均为 Unix epoch 毫秒；所有 ID
均是不透明、区分大小写的字符串，客户端不得解析其格式。

## 2. 连接、鉴权与版本

- Control Plane origin 示例：`http://127.0.0.1:8787`。
- REST base URL：`{origin}/api/v1`。
- SSE URL：`{origin}/api/v1/stream`。
- 所有 `/api/v1/*` 请求，包括 SSE，都使用 `Authorization: Bearer <token>`。
- JSON 请求发送 `Content-Type: application/json`，响应发送 `application/json; charset=utf-8` 和
  `Cache-Control: no-store`。
- URI 中的 ID 必须按单个 path segment 做 percent encoding。
- 主版本在路径中。v1 内允许新增 endpoint、可选请求字段、响应字段和枚举值；删除/改义字段、改变必填性或
  幂等语义需要 `/api/v2`。客户端遇到未知响应字段和未知实时事件类型必须忽略；遇到未知状态应按 `unknown`
  展示。

当前工作树通过 `CONTROL_API_READ_TOKEN` 和 `CONTROL_API_WRITE_TOKEN` 提供 read/write 两档 scope：read token
只能调用 GET（含 SSE），write token 同时拥有读写权限，这两枚是人的 token。每个 agent 用 `AGENT_TOKENS` 里自己的
token 读写，它发起的 action 记为 `agent:<名字>`（0.7.12 删除了 `WORKER_API_TOKEN`）。`/memory-reviews` 列出暂存待审的记忆写入，
`POST /memory-reviews/{id}/decision`（`{"choice":"allow"|"deny"}`）只接受人的 token。生产应给 DSH Host 使用独立 Control token。
DSH Host 插件保存 Control token 并代理请求/事件；浏览器 Client 不得读取 token，也不得直连 Control Plane。

以上 Host/Client 限制针对 DSH 插件。0.6.100 起，独立 Control Center 网页（`/control/`）不再要求输入
Control token；它经同源 `/control/api/v1/*` 网页入口调用本 API 的相同 handler。token 仅由服务端从现有
`CONTROL_API_WRITE_TOKEN` / `CONTROL_API_READ_TOKEN` 配置读取并内部使用，不下发给浏览器，亦不使用 DSH
Host、Bridge 或 legacy token。优先 write token；只有 read token 时网页只读，两者均无则返回 503。

这是独立的网络信任入口：内网可直接访问，外网由现有 Cloudflare Access 保护整个 `/control/*`；应用本身
不验证 Access JWT，源站端口须限制直连以免绕过 Access。此变化不取消任何 `/api/v1/*` Bearer 鉴权。
网页 API 必须带 `X-Control-Center: 1`，拒绝非同源 Origin/Fetch Metadata，拒绝 CORS 预检；反代须保留原始 Host。
请求中的 CF/X-Forwarded-* 头不作为授权凭证。前端同源 fetch 携带 Access 的现有 cookie，服务端不新增登录 cookie。

网页入口有独立 GET `/control/api/v1/access` 返回 `{writable:boolean}`，不返回凭据。其余路径去除 `/control`
后复用原 handler：只允许 snapshot、workers、sessions、session detail/events、actions、approvals、user-input、stream
的 GET；仅允许 sessions 创建及 session turns/interrupt 的 POST，不开放删除、审批决策、回答或其他 API 写操作。
SSE 直接派发到现有 node:http handler，不经过 Hono Response 或 fetch 转发，不改变游标/背压契约。
详见 [移动端设计](control-center-mobile.md)。

## 3. Endpoint 总表

| 状态 | Method | Path | 用途 |
| --- | --- | --- | --- |
| 现有、扩展 | `GET` | `/workers` | 机器、在线状态、能力、最近 workspace |
| 新增 | `DELETE` | `/workers/{workerId}` | 永久移除离线 worker 及其投影 |
| 新增 | `GET` | `/workers/{workerId}/models` | 向目标 Bridge 请求诊断用模型目录 |
| 新增 | `GET` | `/snapshot` | Workers/Sessions/待办的无竞态 UI 初始快照 |
| 新增 | `GET` | `/session-groups` | Server-authoritative 的会话展示分组与稳定分页 |
| 新增 | `GET` | `/sessions` | 查询所有近期或活动 Agent sessions |
| 新增 | `POST` | `/sessions` | 创建 Agent session，可同时启动首个 turn |
| 新增 | `GET` | `/sessions/{sessionId}` | session 详情和关联关系 |
| 新增 | `DELETE` | `/sessions/{sessionId}` | 通过 owning Bridge adapter 删除/遗忘 session |
| 新增 | `GET` | `/sessions/{sessionId}/runs` | session 关联的历史 Worker runs（只读） |
| 新增 | `GET` | `/sessions/{sessionId}/events` | session 全量结构化事件/对话 |
| 新增 | `GET` | `/sessions/{sessionId}/events/{eventId}` | 按 eventId 读取一条完整事件（0.7.25） |
| 新增 | `GET` | `/sessions/{sessionId}/detail` | 详情页一次读取：session、待办与对话视图（0.7.41） |
| 新增 | `GET` | `/sessions/{sessionId}/view` | 对话视图快照与旧页（0.7.25） |
| 新增 | `GET` | `/sessions/{sessionId}/view/changes` | 某视图修订号之后的变化（0.7.25） |
| 新增 | `GET` | `/sessions/{sessionId}/view/entries/{key}` | 超大轮次的更早条目（0.7.25） |
| 新增 | `POST` | `/sessions/{sessionId}/turns` | 自动或显式 steer/start-new-turn |
| 新增 | `POST` | `/sessions/{sessionId}/interrupt` | interrupt 当前 turn |
| 新增 | `GET` | `/actions/{actionId}` | 查询异步写操作结果 |
| 新增 | `POST` | `/attachments` | 上传附件（图片、PDF、文本、Office 文档、zip）并取得内容寻址引用 |
| 新增 | `GET` | `/attachments/{attachmentId}` | 读取已上传附件；Bridge 也用注册 token 读取 |
| 新增 | `GET` | `/runs` | 按关联字段查询历史 runs（只读） |
| 新增 | `GET` | `/approvals` | 查询 pending/resolved approvals |
| 新增 | `GET` | `/approvals/{approvalId}` | approval 详情 |
| 新增 | `POST` | `/approvals/{approvalId}/decision` | 原子提交 approval 决定 |
| 新增 | `GET` | `/user-input` | 查询 pending/resolved user-input requests |
| 新增 | `GET` | `/user-input/{requestId}` | 结构化问题详情 |
| 新增 | `POST` | `/user-input/{requestId}/response` | 原子提交结构化回答 |
| 新增 | `GET` | `/stream` | 可恢复的全局 SSE 实时流 |
| 0.7.34 | `GET` | `/conversations/{connector}` | 聊天连接器已绑定会话的房间/线程 |
| 0.7.34 | `GET`/`PUT` | `/conversations/{connector}/{roomId}` | 读取/修改房间或线程的会话绑定与新会话 agent |
| 0.7.34 | `POST` | `/conversations/{connector}/{roomId}/bind` | 把房间（和目录）绑定到记忆作用域 |
| 0.7.42 | `POST` | `/notices` | 排队一条主动消息，由聊天连接器发到房间 |
| 0.7.42 | `GET` | `/notices` | 连接器待发的通知，或某房间近期的通知 |
| 0.7.42 | `GET`/`PUT` | `/notices/{noticeId}` | 读取一条通知；连接器回报已发出（`eventId`） |

`/health` 继续在 origin 根下且无需纳入此 UI 契约。Bridge 自身使用的 `/bridge` WebSocket 是内部协议，不对
UI 开放。

## 4. 通用 wire types（可复制）

以下代码块是前端 mock/type 的规范来源。字段后的 `?` 表示可省略；`null` 表示字段存在但当前没有值。

```ts
export type EpochMs = number;
export type Cursor = string; // opaque; never parse or increment

export type WorkerStatus = "online" | "offline";
export type AgentType = "codex-cli" | "codex-desktop" | "claude-code" | "opencode";
export type Capability =
  | "codex-cli" | "codex-app-server" | "codex-desktop-history"
  | "session-list" | "session-read" | "turn-steer" | "turn-interrupt"
  | "approvals" | "user-input" | "local-first" | "git"
  | (string & {});

export interface WorkspaceRef {
  path: string;
  name: string;
  lastUsedAt: EpochMs;
  sessionCount?: number;
}

export interface AttachmentRef {
  id: string;                 // sha256 content id
  filename: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  size: number;
}

export interface Worker {
  id: string;                 // `codex@${machineId}` for existing Codex workers
  machineId: string;
  name: string;
  status: WorkerStatus;
  platform: string;
  hostname: string;
  capabilities: Capability[];
  workspaces: string[];       // v1 legacy-compatible field
  recentWorkspaces: WorkspaceRef[];
  lastSeenAt: EpochMs;
  bridgeVersion: string | null;
  activeSessionCount: number;
}

export type SessionStatus =
  | "creating" | "active" | "waiting_for_approval" | "waiting_for_input"
  | "idle" | "offline" | "error" | "unknown";
export type TurnStatus = "in_progress" | "completed" | "failed" | "interrupted" | "unknown";

export interface RunLink {
  runId: string;
  taskId: string | null;
  conversationId: string | null;
  status: RunStatus;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}

export interface SessionSummary {
  sessionId: string;          // Bridge canonical ID; equals the native id for Codex, not for Claude/pi
  nativeSessionId: string | null; // agent's own resumable id; null until the agent reports one
  workerId: string;
  machineId: string;
  agent: AgentType;
  title: string | null;
  promptSummary: string | null;
  projectName: string;
  workspace: string;
  projectIdentity?: string;  // canonical repository identity; omitted when unavailable
  status: SessionStatus;
  activeTurnId: string | null;
  lastTurnStatus: TurnStatus | null;
  pendingApprovalCount: number;
  pendingUserInputCount: number;
  latestRun: RunLink | null;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}

export interface Session extends SessionSummary {
  capabilities: Capability[];
  runs: RunLink[];            // newest first; detail response may cap this list
  matrixRoomId: string | null;   // legacy field, empty for new sessions; not a control channel
  matrixThreadId: string | null;
  error: ApiErrorBody | null;
}

export interface SessionExecutionLocation {
  workerId: string;
  workerName: string;
  agent: AgentType;
  machineId: string;
  machineName: string;
  workspace: string;          // physical execution cwd, never a presentation adapter path
  online: boolean;
  available: boolean;         // currently routable for session actions
}

export interface SessionPresentationGroup {
  groupId: string;            // stable opaque identity; `scope:<scopeId>` for a scope group
  kind: "scope" | "repository" | "location";
  title: string;              // scope title, else the newest session's project name
  projectIdentity?: string;   // repository groups
  scopeId?: string;           // scope groups
  updatedAt: EpochMs;         // max session updatedAt
  executionLocations: SessionExecutionLocation[];
  sessions: SessionSummary[]; // updatedAt DESC, sessionId ASC
}

// Existing names and values must remain valid for Hermes.
export type RunStatus =
  | "starting" | "update_waiting" | "update_required" | "update_failed"
  | "working" | "waiting" | "blocked" | "completed" | "failed"
  | "stopped" | "unknown";

export interface Run {
  runId: string;
  taskId: string | null;
  conversationId: string | null;
  workerId: string;
  machineId: string;
  agent: AgentType;
  workspace: string;
  sessionId: string | null;
  status: RunStatus;
  error: string | null;
  createdAt: EpochMs;
  updatedAt: EpochMs;
  approvals?: Approval[];     // present on GET /runs/{id}; compatibility field
}

export type ApprovalKind = "command" | "file-change" | "permissions";
export type ApprovalChoice = "allow" | "deny" | "allow-session";
export type PendingResolutionStatus =
  | "pending" | "accepted" | "denied" | "resolved_elsewhere" | "expired";

export interface Approval {
  approvalId: string;
  sessionId: string;
  runId: string | null;
  turnId: string | null;
  workerId: string;
  kind: ApprovalKind;
  summary: string;
  choices: ApprovalChoice[];
  status: PendingResolutionStatus;
  decision: ApprovalChoice | null;
  requestedAt: EpochMs;
  resolvedAt: EpochMs | null;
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
export interface UserInputRequest {
  requestId: string;
  sessionId: string;
  runId: string | null;
  turnId: string | null;
  workerId: string;
  questions: UserInputQuestion[];
  /** false: the turn keeps running; the question does not count toward pendingUserInputCount or block new input. */
  blocking: boolean;
  status: PendingResolutionStatus;
  answers: Record<string, { answers: string[] }> | null;
  requestedAt: EpochMs;
  resolvedAt: EpochMs | null;
}

export type SessionEventType =
  | "session.discovered" | "session.updated"
  | "turn.started" | "turn.completed" | "turn.failed" | "turn.interrupted"
  | "message.completed" | "command.completed" | "file_change.completed"
  | "progress" | "approval.requested" | "approval.resolved"
  | "user_input.requested" | "user_input.resolved" | "error"
  | "tool.started" | "tool.completed" | "task.started" | "task.progress" | "task.completed";

export interface SessionEvent {
  cursor: Cursor;
  eventId: string;
  type: SessionEventType | (string & {});
  sessionId: string;
  runId: string | null;
  turnId: string | null;
  itemId: string | null;
  timestamp: EpochMs;
  payload: Record<string, unknown>; // type-specific; known payloads below
}

// Every agent (Codex, Claude Code, pi) keeps the same contract:
// - eventId is unique per event for the session's lifetime, built from the agent's own
//   ids (message uuid, tool call id, turn id) plus a position in the turn, never from
//   text or a per-process counter. The store keeps one row per eventId; the Control
//   Plane logs a warning when an id arrives again with different content.
// - each assistant message of a turn is its own message.completed, tool calls report
//   tool.started and then command.completed / file_change.completed / tool.completed,
//   and progress marks thinking vs writing.
// - exactly one terminal turn.* event per turn, when the agent has really finished;
//   its summary is the turn's last assistant message.
export interface MessageCompletedPayload {
  role: "user" | "assistant" | "system";
  text: string;
}
export interface TurnTerminalPayload {
  status: "completed" | "failed" | "interrupted";
  summary?: string;
  error?: string;
  durationMs?: number;
}
export interface CommandCompletedPayload {
  command: string;
  cwd?: string;
  status: string;
  exitCode: number | null;
  output?: string;
  parentItemId?: string;
}
export interface FileChangeCompletedPayload { changes: unknown[]; summary?: string; parentItemId?: string; }
export interface ApprovalEventPayload { approval: Approval; }
export interface UserInputEventPayload { request: UserInputRequest; }
// Emitted when the model switches between thinking and writing; the phase lasts until the next event.
export interface ProgressPayload { summary: string; phase?: "thinking" | "writing"; }
// itemId is the tool call id. parentItemId names the subagent's tool call when a subagent ran it.
export interface ToolStartedPayload { name: string; summary: string; parentItemId?: string; }
export interface ToolCompletedPayload { name: string; summary: string; status: "completed" | "failed"; output?: string; parentItemId?: string; }
// itemId is the spawning tool call id, so a subagent's steps (parentItemId) attach to its task.
export interface TaskStartedPayload {
  taskId: string; kind: "agent" | "bash" | "monitor" | "other"; description: string;
  subagentType?: string; background: boolean;
  parentItemId?: string; // set when a subagent spawned this task
}
// Throttled per task. description is the task's own live summary of its current step.
export interface TaskProgressPayload { taskId: string; description?: string; toolUses?: number; totalTokens?: number; lastToolName?: string; }
export interface TaskCompletedPayload {
  taskId: string; kind: "agent" | "bash" | "monitor" | "other"; description: string;
  subagentType?: string;
  // lost: the agent process exited before the task reported an end
  status: "completed" | "failed" | "killed" | "stopped" | "lost"; summary: string;
  toolUses?: number; durationMs?: number;
}

// Optional stricter helper for reducers; unknown future events still fall back to SessionEvent.
export type KnownSessionEvent =
  | (SessionEvent & { type: "message.completed"; payload: MessageCompletedPayload })
  | (SessionEvent & { type: "turn.completed"|"turn.failed"|"turn.interrupted"; payload: TurnTerminalPayload })
  | (SessionEvent & { type: "command.completed"; payload: CommandCompletedPayload })
  | (SessionEvent & { type: "file_change.completed"; payload: FileChangeCompletedPayload })
  | (SessionEvent & { type: "approval.requested"|"approval.resolved"; payload: ApprovalEventPayload })
  | (SessionEvent & { type: "user_input.requested"|"user_input.resolved"; payload: UserInputEventPayload })
  | (SessionEvent & { type: "progress"; payload: ProgressPayload })
  | (SessionEvent & { type: "tool.started"; payload: ToolStartedPayload })
  | (SessionEvent & { type: "tool.completed"; payload: ToolCompletedPayload })
  | (SessionEvent & { type: "task.started"; payload: TaskStartedPayload })
  | (SessionEvent & { type: "task.progress"; payload: TaskProgressPayload })
  | (SessionEvent & { type: "task.completed"; payload: TaskCompletedPayload });

export type ActionKind = "create_session" | "submit_turn" | "interrupt_turn"
  | "resolve_approval" | "resolve_user_input" | "delete_session";
export type ActionStatus = "accepted" | "succeeded" | "failed";
export interface ActionReceipt {
  actionId: string;
  kind: ActionKind;
  status: ActionStatus;
  sessionId: string | null;
  turnId: string | null;
  resolvedAction?: "steer" | "start_turn";
  error: ApiErrorBody | null;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}

export interface Page<T> {
  data: T[];
  nextCursor: Cursor | null;
  hasMore: boolean;
  streamCursor: Cursor;
}
export interface ApiErrorBody {
  error: {
    code: ErrorCode | (string & {});
    message: string;
    requestId: string;
    details?: Record<string, unknown>;
    retryable: boolean;
  };
}
```

### 4.1 状态语义

状态是服务端投影，不是 UI 根据最后一条文本事件推导的结果：

| 类型/值 | 语义 |
| --- | --- |
| Worker `online` | Control Plane 当前持有该 machine 已注册且存活的 Bridge WebSocket |
| Worker `offline` | 没有当前连接；`lastSeenAt` 仍可用于显示最后在线时间 |
| Session `creating` | create action 已接受，真实 Codex thread ID 尚未确认 |
| Session `active` | 存在 active turn；普通发送会 steer |
| Session `waiting_for_approval` | turn 活跃但被至少一个 approval 阻塞；先处理 approval |
| Session `waiting_for_input` | turn 活跃但等待结构化回答；先处理 user input |
| Session `idle` | 没有 active turn，可 start new turn；上个 turn 完成不代表 session 不可续接 |
| Session `offline` | 所属 worker 离线，最后活动状态可能已经过期 |
| Session `error` | thread/App Server 报告 system error；详情的 `error` 给出原因 |
| Session `unknown` | inventory 尚未完成或上游无法判定，禁止有副作用的自动猜测 |
| Turn `in_progress` | turn 已开始且未收到 terminal result |
| Turn `completed/failed/interrupted` | 该 turn 的终态；不会自动封存 session |
| Pending `pending` | 可参与一次 compare-and-set resolution |
| Pending `accepted/denied` | Bridge 已接受相应决定 |
| Pending `resolved_elsewhere` | 本机 TUI 或另一个客户端先完成，具体 choice 可能未知 |
| Pending `expired` | 断线/重启后不能安全恢复，不可再提交 |
| Action `accepted` | Control Plane 已持久化并准备/正在发往 Bridge |
| Action `succeeded` | Bridge 确认 App Server 接受 RPC；不等于 turn 已完成 |
| Action `failed` | 此 action 不会继续；根据 `error.retryable` 决定是否用新 key 重试 |

`RunStatus` 保留现有语义：`starting` 是尚未绑定/启动完成；`update_waiting` 是等待 Bridge 升级；
`update_required/update_failed` 是升级 admission 未满足；`working` 正在执行；`waiting` 等待用户输入；
`blocked` 等待 approval 或有明确阻塞原因；`completed/failed/stopped` 是该 run 的终态；`unknown` 是无法判定。
run terminal 不会让其背后的 Codex session 不可续接。

`Worker.workspaces` 的长期目标形态是对象数组。为兼容当前 `GET /workers` 返回的 `string[]`，当前 v1
同时返回现有 `workspaces: string[]`，并把对象数组放入新增 `recentWorkspaces`；前端适配器优先读
`recentWorkspaces`，缺失时把字符串映射成 `WorkspaceRef`。待 v2 才可统一改名。

## 5. 列表、过滤、排序与游标

所有新增列表统一使用：

- `limit`：可选，默认 50，范围 1–200；超界返回 `400 invalid_parameter`。
- `cursor`：可选、不透明，绑定 endpoint、过滤器与排序；不能跨查询复用。
- 响应为 `Page<T>`。空页保留当前 `streamCursor`，`nextCursor=null`、`hasMore=false`。
- 游标分页是稳定 keyset pagination，不是 offset。结果发生并发新增时不会在同一遍历中重复；刷新应丢弃旧游标。
- 无特别说明时，字符串过滤精确匹配，可重复参数表示 OR，不同字段之间为 AND。
- 无效/被篡改游标返回 `400 invalid_cursor`；游标对应数据已超过保留期返回 `410 cursor_expired`。

`GET /sessions` 参数：

| 参数 | 类型 | 默认 | 语义 |
| --- | --- | --- | --- |
| `status` | 可重复 `SessionStatus` | 全部 | OR 过滤 |
| `workerId` / `machineId` | string | 全部 | 两者同时给出时必须一致 |
| `agent` | 可重复 `AgentType` | 全部 | agent 类型 |
| `workspace` | string | 全部 | 规范化后的完整路径 |
| `taskId` | string | 全部 | 存在任一关联 run |
| `conversationId` | string | 全部 | 存在任一关联 run |
| `active` | boolean | 未指定 | true 包括 active/等待审批/等待输入 |
| `updatedAfter` | epoch ms | 未指定 | `updatedAt` 严格大于该值 |
| `q` | string | 未指定 | title、prompt summary、project name 的大小写不敏感包含匹配 |
| `sort` | `updatedAt`/`createdAt` | `updatedAt` | 排序键 |
| `order` | `desc`/`asc` | `desc` | 排序方向；以 `sessionId` 作稳定 tie-breaker |

`GET /runs` 支持 `status`、`workerId`、`machineId`、`sessionId`、`taskId`、`conversationId`、
`createdAfter`、`limit`、`cursor`，固定按 `createdAt desc, runId desc`。`GET /approvals` 和
`GET /user-input` 支持 `status`（默认 `pending`）、`sessionId`、`runId`、`workerId`、`limit`、`cursor`，
固定按 `requestedAt desc, ID desc`。

## 6. Endpoint 详细契约

### 6.1 Workers 与初始快照

#### `GET /workers`（现有、已加法扩展）

无参数。0.4.2 响应字段为 `workers[].{id,machineId,name,status,platform,hostname,capabilities,workspaces,
lastSeenAt}`，其中 `workspaces` 是路径字符串数组。当前工作树已加法增加 `recentWorkspaces`、
`bridgeVersion`、`activeSessionCount` 与顶层 `streamCursor`；status 由当前 WebSocket 是否存在判定：

```json
{
  "workers": [{
    "id": "codex@hal", "machineId": "hal", "name": "Codex @ HAL",
    "status": "online", "platform": "linux", "hostname": "hal.local",
    "capabilities": ["codex-cli", "codex-app-server", "turn-steer"],
    "workspaces": ["/work/agent-bridge"],
    "recentWorkspaces": [{"path":"/work/agent-bridge","name":"agent-bridge","lastUsedAt":1788770000000}],
    "lastSeenAt": 1788770000000, "bridgeVersion": "0.4.2", "activeSessionCount": 1
  }],
  "streamCursor": "c:1842:97"
}
```

在线且声明 Claude capability 的 machine 同时返回 `codex@machine` 和 `claude@machine` worker。离线 worker
仍可保留以展示历史 session；被显式删除的 worker 不再因为历史 session 存在而重新出现在目录中。

#### `DELETE /workers/{workerId}`（新增）

请求必须带 `Content-Type: application/json` 和空对象 body。只允许删除离线 worker；在线返回
`409 worker_online`。成功返回 `{workerId, deleted: true, deletedSessions}`，并永久清理该 worker 的 session
投影。worker 后续真实重连时会重新注册。

#### `GET /workers/{workerId}/models`（新增）

向 worker 所在 Bridge 请求 App Server model catalog；Bridge 不在线或上游目录失败时返回
`503 model_catalog_unavailable`。该接口用于兼容和诊断；DSH 原生 Agent Bridge provider 当前仍使用单个
`remote` model 跟随 session，不把此目录伪装成 DSH 全局 provider catalog。

#### `GET /snapshot`（新增）

用于 Host 打开 UI 时取得同一数据库读事务中的视图和水位，避免“先查列表、后接流”之间漏事件。
可选 `sessionLimit` 默认 100、最大 200。200：

```json
{
  "workers": [],
  "sessions": [],
  "approvals": [],
  "userInput": [],
  "streamCursor": "c:1842:97",
  "truncated": {"sessions": false}
}
```

快照只含 pending approvals/user input。若 sessions 被截断，UI 再从 `GET /sessions` 分页。建议首屏优先调用
此接口，不并行拼装多个可能不一致的列表。

### 6.2 Sessions

#### `GET /session-groups`（新增）

会话目录的权威展示接口。仅接受 `limit`（默认 50，最大 200）和 opaque `cursor`，返回
`Page<SessionPresentationGroup>`。分组以中央记忆 scope 为准：用会话的工作位置解析 scope，只走“仓库 → 位置”两步
（不看房间和 hint，所以房间里开的会话按它实际工作的项目归组，记忆 bootstrap 仍按房间优先）。位置绑定覆盖子目录和
worktree，最长的绑定优先；文件系统根和家目录（`/`、`/root`、`/home/<user>`、`C:/Users/<user>` 等）的绑定只匹配
自身，以免吞下其下所有未绑定的目录。scope.md 的单个 location 可写 `match: exact` 或 `match: prefix` 覆盖默认。没有 origin 的会话继承同一 machine + path 下其他会话一致的仓库标识，再拿去匹配。
`_global`、`_` 开头的和 `card-*` 角色卡 scope 不作分组；解析不到 scope（未绑定、已归档、两个 scope 冲突）时，
repository identity 优先，没有 identity 时以 `machineId + physical workspace` 分组。分组在会话写入时确定并存下；
scope.md 被编辑、新建、改名或归档后，Control Plane 在约 15 秒内重算受影响的会话并逐个推送 `session.updated`。group 按 `updatedAt DESC, groupId ASC`，组内 session 按 `updatedAt DESC, sessionId ASC`。cursor 位于组
边界并编码 aggregate `updatedAt` 与稳定 group key，因此一页不会拆开一个组。客户端不得再从 `/sessions`
全量拉取后自行重新分组或排序；physical execution location 只用于创建、恢复和路由。

`changedAfter=<streamCursor>`：持有某个 cursor 时目录的客户端只取之后的变化，不必重读所有分组。响应额外带
`changedAfter`（原样回显）和 `deletedSessionIds`；`data` 中每个分组是当前的组头（`updatedAt`、
`executionLocations`、标题），`sessions` 只含该组里变化过的会话（状态、待处理数、标题等任何变化都算），
`hasMore` 恒为 false。客户端把这些会话从原来所在的组移入新组、删去 `deletedSessionIds`，以响应的
`streamCursor` 作为下次的起点。变化的会话超过 200 个时，服务端不回显 `changedAfter`，按普通分页返回第一页，
客户端应改为全量重读。没回显 `changedAfter` 的响应（旧服务端）也按全量处理。组头因成员移出而变的部分
（`updatedAt`、`executionLocations`）不在增量里，客户端应定期全量重读兜底。

#### `GET /sessions`（新增）

使用第 5 节参数，200 返回 `Page<SessionSummary>`。

#### `POST /sessions`（新增）

在目标 worker 上创建新的 Agent session。请求必须有 `Idempotency-Key`（1–128 个可打印 ASCII 字符，同一 token scope 内唯一）：

```ts
interface CreateSessionRequest {
  workerId: string;          // required; codex@machine or claude@machine
  workspace: string;         // required; Bridge 所见绝对路径
  input?: string;            // optional; 非空时创建后立即 start turn
  model?: string;            // optional; only for the initial turn
  reasoningEffort?: string;  // optional; the session's starting effort
  attachments?: AttachmentRef[]; // optional
  memoryScope?: string;      // optional (0.7.34); bootstrap this memory scope instead of resolving it from workspace
}
```

成功通常返回 `202 ActionReceipt`。`sessionId` 在 Bridge 报告真实 thread 前为 `null`；客户端订阅
`action.updated` 或轮询 `/actions/{actionId}`。若在短等待窗口内已创建，可返回 `201`，body 仍为同一
`ActionReceipt` 且 `status=succeeded`。没有 `input` 时结果为 idle session。路径的存在性与 allowed-root 校验
只能由目标 Bridge 完成。

#### `GET /sessions/{sessionId}`（新增）

200 返回 `Session`。`runs` 最新在前，最多 20 条；更多通过子资源分页。未知 session 返回
`404 session_not_found`。

#### `GET /sessions/{sessionId}/runs`（新增）

参数 `limit`、`cursor`，200 返回 `Page<Run>`，按 `createdAt desc`。

#### `DELETE /sessions/{sessionId}`（新增）

请求必须带 `Content-Type: application/json`、空对象 body 和 `Idempotency-Key`。Control Plane 创建可靠的
`delete_session` action，由目标 Bridge 路由给 owning adapter；202 返回 `ActionReceipt`。Codex adapter 调用
App Server `thread/delete`，Claude adapter 停止并遗忘 Bridge 内的 session 状态。只有 adapter 确认成功后才
删除 Control Plane 的 session、events、pending requests 和 runs，并写 tombstone 防止旧 inventory 复活。
action receipt 和 idempotency key 按正常保留期保留，因此删除成功后的相同 key 重试仍返回原回执。Codex
会同时永久删除该 thread 派生的后代 thread，并通过 `thread/deleted` 逐项通知；删除 Codex session 的 UI
必须在确认框中明确说明该影响。活动中或存在待处理交互的 session 返回 409，Bridge 仍会在执行前进行同样的
权威检查。已经离线、没有 owning adapter 的 session 由 Control Plane 直接清理投影。

#### `GET /sessions/{sessionId}/events`（新增）

参数：`after`（事件 Cursor，省略表示从保留窗口最早处）、`limit`（默认 100，最大 500）、可重复 `type`。
按事件因果落库顺序升序返回 `Page<SessionEvent>`。`nextCursor` 指向最后一条返回事件；无新事件时等于
请求的 `after`（首次空页可为 `null`），`hasMore` 表示当前页后仍有已落库事件。

另支持尾页模式 `tail=true`：省略 `before` 时返回最近 `limit` 条；指定
`before=<此前尾页的 nextCursor>` 时读取更早内容。响应 `data` 页内仍按落库顺序升序；
`hasMore` 表示还有更早的事件，`nextCursor` 指向本页最早事件供下次 `before` 使用，无更早内容时为 null。
`type` 过滤和 `limit` 上限与正向模式相同。`tail=true` 时使用 `before`，不使用 `after`。
两种模式均附带 `streamCursor`，但历史事件分页 cursor 与 `/stream` 水位属于不同游标空间，禁止混用；
不能用任意 REST 响应水位跳过尚未应用的 SSE 帧。

#### 对话视图（0.7.25）

服务端统一投影（`packages/transcript`，存储侧 `packages/database/src/view.ts`），网页与 DSH 插件都只渲染它。
设计与约束见 `docs/unified-transcript-view-design.zh.md`。

- `GET /sessions/{id}/view?limit=20&before=<v:…>`：最新若干视图条目（轮次 `t:<turnId>`、无 turnId 内容段
  `o:<eventId>`、无 turnId 提示 `n:<eventId>`），按 anchor（首事件序号）升序；返回 `projectionVersion`、
  `viewRevision`、`orderingEpoch`、`rawHigh`、`entries`、`entriesBefore` 和同一读事务内的 `streamCursor`。
  `before` 绑定 `orderingEpoch`，次序改变后返回 `410 cursor_expired`。
- `GET /sessions/{id}/view/changes?since=<viewRevision>&rawAfter=<rawHigh>`：`since` 之后变化的条目（整条替换）、
  失去全部事件的 `removed`，按修订号分批，`hasMore=false` 时客户端即持有 `toRevision` 的视图；
  `raw:{after,through,count}` 是 `rawAfter` 之后新增的原始事件数，供“↓ N 条新内容”使用。
  `orderingEpoch` 与客户端不同时应重新读取快照。`since` 超过当前修订号返回 `400 invalid_cursor`。
- `GET /sessions/{id}/view/entries/{key}?before=<seq>`：一条超大轮次在 `itemsBefore` 之前的条目。
- `GET /sessions/{id}/detail?limit=20[&since=<viewRevision>&rawAfter=<rawHigh>]`（0.7.41）：详情页的单次读取，
  同一读事务内返回 `session`（含 `capabilities`）、该 session 全部 pending 的 `approvals` 与 `userInput`、
  `workers`、`streamCursor`，以及对话：带 `since` 时为 `changes`（同 `view/changes`），不带或 `since` 不属于
  本服务器（超过当前修订号）时为最新页 `view`（同 `view`）。控制中心打开会话、回到前台都只等这一个请求；
  没有在跑的实时流时，从它的 `streamCursor` 开始订阅。
- `GET /sessions/{id}/events/{eventId}`：视图里标 `truncated` 的条目，按 eventId 读取完整内容。

唤醒：每个事件写入或原地修订都会推进 session 的 `viewRevision` 并发出 `session.updated`；客户端看到
大于自身的 `viewRevision` 就请求 changes。`c:` 游标只用于普通资源，不作为视图交付凭证。
视图写入不改变 `messageCount`。

这是 session 的跨 run 对话真相，必须包括 user/assistant 完整消息、turn 边界、工具摘要、approval 和 user
input；不得只返回当前 `AgentEvent` 的生命周期摘要。系统不传输、不存储 token/文本 delta，只提供
completed item。secret user-input 的答案在任何事件和响应中都返回 `"[REDACTED]"`。

#### `POST /sessions/{sessionId}/turns`（新增）

请求必须带 `Idempotency-Key`：

```ts
interface SubmitTurnRequest {
  input: string; // required, non-empty
  delivery?: "auto" | "steer" | "start_turn"; // default auto
  expectedTurnId?: string; // recommended for steer, forbidden for known-idle start
  model?: string; // optional; only for a new turn
  reasoningEffort?: string; // optional; only for a new turn
  attachments?: AttachmentRef[]; // optional
}
```

`model` 或 `reasoningEffort` 在 active turn/steer 上返回 `409 model_not_applicable`。`reasoningEffort` 是 agent 的
effort 等级：Claude 接受 `low|medium|high|xhigh|max`（其他值以 `invalid_reasoning_effort` 失败），Codex 原样传给
`turn/start.effort`。effort 在 session 内保持到下次修改；省略表示沿用当前 effort，`"default"` 表示恢复 agent 默认值
（Claude 清除覆盖；Codex 没有清除覆盖的请求，`default` 等同于省略）。附件引用必须先由
`POST /attachments` 创建；每条消息最多 8 个，单个不超过 15 MB。图片直接作为图片输入交给 agent；其他文件由 Bridge
写入本机附件缓存（`~/.cache/agent-bridge/attachments/`），并在消息末尾附上路径，agent 用自己的工具读取（Claude 的
Read 可读 PDF）。DSH 原生 provider 支持没有可见文字的图片消息，但会为
Bridge 的非空 input 契约补入中性文本标记。

服务端须在每 session 串行锁内，以 Bridge 返回的实时状态判定并执行：

| 当前状态 | `auto` | `steer` | `start_turn` |
| --- | --- | --- | --- |
| 有 active turn，ID 匹配 | `turn/steer` | `turn/steer` | 409 `turn_already_active` |
| 有 active turn，expected 不匹配 | 409 `turn_changed` | 409 `turn_changed` | 409 `turn_already_active` |
| idle | `turn/start` | 409 `no_active_turn` | `turn/start` |
| pending user input | 409 `user_input_pending` | 同左 | 同左 |
| pending approval | 409 `approval_pending` | 同左 | 同左 |
| worker offline/状态未知 | 409 `worker_offline` / 503 `session_state_unavailable` | 同左 | 同左 |

202 返回 `ActionReceipt`。若短等待窗口内 Bridge 已确认 App Server 接受 RPC，回执为 `status=succeeded` 并填入
`resolvedAction: "steer" | "start_turn"`；否则为 `status=accepted`、暂不填该字段，最终结果通过 action 查询或
SSE 补齐。`turnId` 对 steer 是当前 ID，对 start 可在 `turn/started` 后补齐。成功只表示相应 RPC 被接受，
不表示 turn 已完成。此接口不创建 Worker run、不修改 Hermes task。UI 在 active turn 中可显示“追加指令”，
idle 时显示“开始新 turn”；仍建议传 `delivery=auto` 和当前 `expectedTurnId` 防止状态翻转。

#### `POST /sessions/{sessionId}/interrupt`（新增）

请求必须带 `Idempotency-Key`：

```ts
interface InterruptRequest { expectedTurnId?: string; }
```

有 active turn 且期望 ID 匹配时调用 `turn/interrupt`，202 返回 `ActionReceipt`。idle 返回 409
`no_active_turn`；ID 已变返回 409 `turn_changed`。重复相同 key 返回原回执，不重复 interrupt。

### 6.3 Actions

#### `POST /attachments` 与 `GET /attachments/{attachmentId}`

上传 body 为 `{filename, mimeType, content}`，其中 `content` 是 base64。当前只允许 PNG、JPEG、WebP、GIF，
单图解码后最大 15 MB；成功返回 `201` 的 `AttachmentRef` 和同源 `previewUrl`。内容按 sha256 去重，默认保留
7 天（`CONTROL_ATTACHMENT_RETENTION_MS`）。读取需要 read token；Bridge 可用自身注册 token 只读获取字节，
不会把不透明 attachment id 当成本机路径。任意文件和通用 artifact 尚不支持。

#### `GET /actions/{actionId}`（新增）

200 返回 `ActionReceipt`。action 至少保留 24 小时；过期后返回 404 `action_not_found`。失败 action 的 HTTP
查询仍为 200，失败细节在 `status=failed` 和 `error` 中；只有提交动作时可同步判定的校验/冲突使用 4xx。

### 6.4 Runs（只读历史）

`POST /runs` 与 `/runs/{runId}/*` 已于 0.6.96 移除。`GET /runs`（过滤见第 5 节）和
`GET /sessions/{sessionId}/runs` 继续返回已有的 `Run` 记录，不再产生新 run。

### 6.5 Approvals

#### `GET /approvals`、`GET /approvals/{approvalId}`（新增）

列表规则见第 5 节。详情返回 `Approval`。默认列表只含 pending；历史 resolution 至少保留 7 天。命令输出和
summary 必须经过现有敏感信息清理策略，不向 Client 暴露 Host token 或环境 secret。

#### `POST /approvals/{approvalId}/decision`（新增）

要求 `Idempotency-Key`，body：

```ts
interface ApprovalDecisionRequest { choice: ApprovalChoice; }
```

只有 `status=pending` 且 choice 在 `choices` 中才向 Bridge 提交。202 返回 `ActionReceipt`。同 key 重试返回
原结果；不同 key 竞争同一 approval，首个成功者获胜，其余返回 409 `approval_already_resolved`，details 含
最新 `status/resolvedAt`，但不保证披露其他主体选择的敏感决定。若本机 TUI 先处理，状态为
`resolved_elsewhere`。

### 6.6 User input

#### `GET /user-input`、`GET /user-input/{requestId}`（新增）

返回 `UserInputRequest`。问题完整保留 App Server 的 `id/header/question/isOther/isSecret/options`。pending
request 必须在 Bridge 重连后通过状态快照重新对账；无法恢复的旧请求变为 `expired`，不能继续显示可提交。

#### `POST /user-input/{requestId}/response`（新增）

要求 `Idempotency-Key`，body：

```ts
interface UserInputResponseRequest {
  answers: Record<string, { answers: string[] }>;
}
```

每个 question ID 必须恰好出现一次；非 `isOther` 选项题的答案必须来自 label；空自由文本无效。202 返回
`ActionReceipt`。竞争、已本地处理和过期语义与 approval 相同，对应错误为
`user_input_already_resolved`。首版对任一 `isSecret=true` 问题固定返回 409
`secret_input_unsupported` 并要求在本机处理；secret answer 不进入数据库、日志、SSE 或 action。

### 6.7 Conversations（0.7.34，聊天连接器）

聊天连接器（Matrix、以后的微信）不保存项目状态。房间的项目是中央记忆作用域（`bindings.rooms: ["<connector>:<roomId>"]`），
这里记录每个房间/线程继续哪个会话（详见 `docs/matrix.zh.md`）。

```ts
interface Conversation {
  connector: string; roomId: string;
  threadId: string;                 // "" 为主时间线，否则为线程根消息 id
  sessionId: string | null;         // null：下一条消息时创建
  agent: "pi" | "codex" | "claude" | "grok"; // 新会话用的 agent，默认 pi
  scope: { id: string; title: string } | null;
  target: { workerId: string; workspace: string } | null; // 新会话在哪运行
  problem?: "room_unbound" | "scope_has_no_workspace" | "memory_unavailable";
}
```

- `GET /conversations/{connector}` → `{ data: [{ roomId, threadId, sessionId }] }`。
- `GET /conversations/{connector}/{roomId}?threadId=` → `Conversation`。
- `PUT /conversations/{connector}/{roomId}`，body `{ threadId?, sessionId?: string | null, agent? }` → `Conversation`。
  绑定一个会话会把它从其他房间/线程解绑，并记下它的 agent；`sessionId: null` 即 `new`。
- `POST /conversations/{connector}/{roomId}/bind`，body `{ scopeId, location?: "machine:/path" }` → `Conversation`。
  写入中央记忆并提交；房间或目录已绑定到别的作用域时 `409 binding_conflict`。

### 6.8 Notices（0.7.42，主动消息）

不由 turn 产生的消息（Control Plane 生命周期通知，以后的定时任务和 webhook）都先进这里，再由聊天连接器发出。设计见 `docs/automations-design.zh.md`。

```ts
interface Notice {
  id: string; connector: string; roomId: string;
  threadId: string;            // "" 为主时间线
  text: string;                // Markdown
  source: string;              // "control-plane" 或发送方 principal（如 "agent:cron"）
  sessionId: string | null;    // 通知代表的会话：连接器发出后把以它为根的线程绑定到该会话
  eventId: string | null;      // 连接器发出后的消息 id
  createdAt: EpochMs; deliveredAt: EpochMs | null;
}
```

- `POST /notices`，body `{ target: "<connector>:<roomId>[#<threadId>]", text, sessionId? }` → `201 Notice`。带 `Idempotency-Key` 时同一调用方重试返回同一条。
- `GET /notices?connector=&roomId=&threadId=&undelivered=1&after=<ms>&limit=` → `{ data: Notice[] }`，旧的在前。
- `PUT /notices/{noticeId}`，body `{ eventId }` → `Notice`。重复回报保留第一次的 `eventId`。
- SSE：`notice.upserted`（`resource.kind: "notice"`），新建和发出时各推送一次当前状态。通知保留 30 天。

## 7. SSE 实时协议

### 7.1 首版选择

首版选择 **SSE**，而不是新增面向 UI 的 WebSocket：控制写入已经由 REST 表达，实时方向主要是服务端到
客户端；SSE 具有 HTTP 代理友好、文本可观测、`Last-Event-ID` 原生重连和较小实现面。现有 `/bridge`
WebSocket 继续只承担机器双向协议。未来只有在需要高频双向 token streaming 时再评估 UI WebSocket。

DSH Host 使用可设置 Authorization header 的 fetch/HTTP client 连接 SSE，再通过插件 Host/Client 通道发布
给浏览器。浏览器原生 `EventSource` 不应通过 query token 绕过 header 限制。

### 7.2 建连与补读

1. Host 调用 `GET /snapshot`，渲染数据并取得 `streamCursor=C`。
2. Host 连接 `GET /stream?cursor=<C>`，header 带 Bearer 和 `Accept: text/event-stream`。
3. 重连时优先发送 `Last-Event-ID: <last fully applied cursor>`；若同时有 query cursor，header 优先。
4. Server 每 15 秒发送 `: keepalive\n\n`，并建议 `retry: 3000`。这些 comment 不推进 cursor。
5. 游标 `c:<E>:<C>` 同时记录已投递的事件位置 E 与资源变更位置 C。Server 先按序补发 E 之后追加的每个
   `session.event.appended`，再对 C 之后变更过的每个资源投递一次其**当前**状态（`session.updated|deleted`、
   `worker.upserted|offline`、`run.upserted`、`approval.upserted`、`user_input.upserted`、`action.updated`）。
   资源变更日志每资源只保留一行，离线期间的多次中间状态合并为最新一次，因此游标永不因保留期过期。
   写入即唤醒所有连接，轮询仅兜底。不带 cursor 时从当前位置开始。
   `?sessionId=<id>` 只投递该 session 的资源与事件；cursor 仍越过被过滤掉的条目，所以带过滤续读同样精确。
6. 0.6.63 之前的 `g:N` 游标在建立流前返回 HTTP 410 `cursor_expired`；Host 丢弃局部缓存、重新 snapshot。
   格式错误或超过当前位置的游标返回 400 `invalid_cursor`。

响应头还应含 `Content-Type: text/event-stream`、`Cache-Control: no-cache, no-transform`、
`X-Accel-Buffering: no`。一次连接只保证至少一次投递；客户端必须按 `eventId` 去重并按 cursor 顺序应用。

### 7.3 Envelope

每帧事件名固定为 `bridge.event`，SSE `id` 等于 envelope cursor：

```text
id: c:1842:98
event: bridge.event
data: {"cursor":"c:1842:98","eventId":"01J...","type":"session.updated","timestamp":1788770000123,"resource":{"kind":"session","id":"thr_123"},"sessionId":"thr_123","data":{"status":"active","activeTurnId":"turn_9"}}

```

```ts
export type StreamEventType =
  | "worker.upserted" | "worker.offline"
  | "session.updated" | "session.deleted" | "session.event.appended"
  | "run.upserted" | "approval.upserted" | "user_input.upserted"
  | "action.updated" | "notice.upserted" | (string & {});
export interface StreamEnvelope<T = unknown> {
  cursor: Cursor;
  eventId: string;
  type: StreamEventType;
  timestamp: EpochMs;
  resource: { kind: "worker"|"session"|"run"|"approval"|"user_input"|"action"|"notice"; id: string };
  sessionId: string | null;
  data: T; // upsert 事件为完整 resource；updated 可为字段 patch
}
```

客户端只有在事务性应用完整 envelope 后才保存 cursor。`session.event.appended.data` 是完整
`SessionEvent`。数据库提交后才能广播，禁止广播无法通过 REST 补读的“幽灵状态”。短暂 message delta 如不
持久化，必须使用独立 `session.message.delta` 类型并声明 `ephemeral:true`；首版建议不提供。

## 8. HTTP 状态与稳定错误码

成功：200 查询/幂等旧结果，201 快速创建完成，202 异步动作已接受，204（当前契约不使用）。错误 envelope
统一为 `ApiErrorBody`；现有 run API 在迁移期仍可能返回 `{error:"code", ...}`，不得突然改变 Hermes 解析行为。

| HTTP | code | 含义/重试 |
| --- | --- | --- |
| 400 | `invalid_json`, `invalid_parameter`, `invalid_cursor`, `invalid_worker_id`, `invalid_choice` | 修正请求 |
| 400 | `idempotency_key_required`, `idempotency_key_reused` | 缺 key，或同 key 配了不同 method/path/body |
| 401 | `unauthorized` | token 缺失/错误 |
| 403 | `forbidden` | token scope 不足 |
| 404 | `not_found`, `worker_not_found`, `session_not_found`, `run_not_found`, `approval_not_found`, `user_input_not_found`, `action_not_found` | 资源不存在 |
| 409 | `worker_offline` | 等待 worker 在线后重试 |
| 409 | `capability_unavailable` | 老 Bridge/App Server 不支持该可靠操作；升级或使用 legacy 入口 |
| 409 | `run_id_conflict`, `resume_session_conflict`, `resume_session_busy`, `run_not_attached`, `run_not_reclaimable` | 现有 run 冲突 |
| 409 | `turn_already_active`, `no_active_turn`, `turn_changed` | 刷新 session 后决定动作 |
| 409 | `approval_pending`, `approval_already_resolved`, `user_input_pending`, `user_input_already_resolved` | 先处理待办或刷新 |
| 409 | `secret_input_unsupported` | 转本机安全入口 |
| 410 | `cursor_expired` | 丢弃增量 cursor，重新 snapshot |
| 413 | `body_too_large` | body 上限 1 MiB |
| 415 | `unsupported_media_type` | 使用 JSON |
| 429 | `rate_limited` | 按 `Retry-After` 重试 |
| 500 | `internal_error` | 可退避重试；携带 requestId 报障 |
| 502 | `bridge_protocol_error`, `app_server_error` | 上游拒绝/异常，视 retryable |
| 503 | `bridge_unavailable`, `session_state_unavailable` | 退避或等待 stream 更新 |

错误 `message` 给人阅读，逻辑只能依赖 `code`；`details` 不得包含 token、secret answer 或未清理环境变量。

## 9. 幂等与并发

- 所有新增 POST 要求 `Idempotency-Key`。Control Plane 持久保存 key、token principal、method、规范化 path、
  request body hash 和最终 ActionReceipt 至少 24 小时。
- 同 principal + key + 相同请求返回同 HTTP 语义和同 `actionId`；key 用于不同请求返回 400
  `idempotency_key_reused`。网络超时后应原 key 重试。
- 每个 session 的 `create/submit/interrupt/approval/user-input` 在 Control Plane 与 Bridge 两端按 actionId
  串行去重。HTTP 预检查不是锁；App Server RPC 前必须再次检查 activeTurnId/requestId。
- 一个 session 同时只允许一个 active turn。多个客户端同时 `auto` 提交时，第一个可能 start，第二个只在
  读取到同一个 active turn 后 steer；若调用者给了旧 `expectedTurnId`，第二个必须冲突而非误投。
- approval/user-input 是 compare-and-set：只有 pending 可变为 resolved。Control UI、Hermes relay 和本机 TUI
  地位相同，先完成者获胜。
- SSE 与 REST 都是至少一次观察语义；`eventId` 唯一，Bridge upstream event ID 用
  `(machineId, nativeSessionId, upstreamEventId)` 去重。
- Protocol v3 增加 Bridge→Control Plane 的内部 `action.progress` 消息。Bridge 在新对话前静默轮换
  Codex runtime 时每 10 秒为对应 action 续租 30 秒；每个 action 的总 lease 上限为创建后 120 秒。
  该消息不改变公开 ActionReceipt 状态，也不进入 session event stream。轮换成功后原 action 继续，
  失败时仍以同一个 `actionId` 返回可重试的 `action.result`。

## 10. 完整 UI 调用示例

以下流程覆盖“打开 Sessions 页 → 继续对话 → 输入/审批 → 完成”。为简洁省略 Host 到浏览器的内部 IPC；
所有 HTTP 均由 DSH Host 发出。

1. Host 请求快照：

   ```http
   GET /api/v1/snapshot?sessionLimit=100
   Authorization: Bearer ***
   ```

   返回 sessions、workers、pending queues 和 `streamCursor: "c:200:40"`。Client 以 `sessionId` 作行 key。

2. Host 从 `c:200:40` 接 SSE；用户打开 session 后补读对话：

   ```http
   GET /api/v1/sessions/thr_123
   GET /api/v1/sessions/thr_123/events?limit=100
   ```

   UI 将 `message.completed` 按 turn 渲染，并把最后页 `nextCursor` 保存为 session 局部 cursor。

3. 详情显示 `status=idle`。用户发送“请运行完整测试”，Host 生成 key：

   ```http
   POST /api/v1/sessions/thr_123/turns
   Idempotency-Key: ui-01J-turn-1
   Content-Type: application/json

   {"input":"请运行完整测试","delivery":"auto"}
   ```

   返回 202 ActionReceipt，`resolvedAction="start_turn"`。随后 SSE 依次出现 `action.updated`、
   `session.updated(active)`、`session.event.appended(turn.started)`。

4. Codex 请求结构化补充信息。SSE 收到完整 `user_input.upserted(status=pending)`；UI 也可用
   `GET /user-input?sessionId=thr_123` 恢复。用户提交：

   ```http
   POST /api/v1/user-input/in_7/response
   Idempotency-Key: ui-01J-input-7

   {"answers":{"mode":{"answers":["Safe"]},"note":{"answers":["保持兼容"]}}}
   ```

5. turn 继续后请求命令审批。UI 只渲染 `choices` 中提供的按钮：

   ```http
   POST /api/v1/approvals/ap_9/decision
   Idempotency-Key: ui-01J-approval-9

   {"choice":"allow"}
   ```

   若 Hermes relay 已抢先处理，返回 409 `approval_already_resolved`；UI 将响应 details 或下一条 SSE 作为
   最新状态，不重复提交。

6. 用户在 turn 尚 active 时追加“也检查 lint”：

   ```http
   POST /api/v1/sessions/thr_123/turns
   Idempotency-Key: ui-01J-turn-2

   {"input":"也检查 lint","delivery":"auto","expectedTurnId":"turn_44"}
   ```

   返回 `resolvedAction="steer"`。若 turn 恰好已结束，则返回 409 `turn_changed`；UI 刷新详情，让用户确认
   是否以新 turn 发送，避免意外改变语义。

7. `turn.completed` 和 assistant `message.completed` 通过 SSE 到达。Host 断线重连时带最后应用的
   `Last-Event-ID`；若收到 410，重新执行步骤 1。session 回到 `idle`，但关联 Hermes run（若有）的 task
   生命周期仍由 Hermes supervisor 决定。

## 11. OpenAPI 与 mock 建议

实现时建议维护 OpenAPI 3.1 文件，以本文 types 作为 component schemas：所有对象声明
`additionalProperties: false` 仅用于请求，响应保持可扩展；discriminator 使用事件 `type`。SSE 在 OpenAPI 中
可声明 `text/event-stream` 并引用 `StreamEnvelope`，但重连语义仍以本文为准。

UI mock 应至少模拟：worker 离线、空列表、100+ session 游标、active↔idle 翻转、approval 与 user-input
竞争解决、steer 的 `turn_changed`、重复 SSE、cursor expired 和 action 异步失败。不要把示例 ID、当前
`sessionId===nativeSessionId` 或 `codex@` 以外的未来 agent 限制固化进组件。

## 12. 实现说明与已知降级

本次实现通过 version 1/2 事务迁移扩展 0.4.2 schema；旧 `events.id`、Worker runs 和 Hermes 数字 cursor 保留。
0.6.63 起 `events` 是唯一且永久的历史：每个上游事件一行，SSE 与对话检索都读取它；另有每资源一行的
`stream_changes` 供 SSE 投递当前状态。actions/idempotency keys 与附件分别保留 24 小时和 7 天，可由
`CONTROL_ACTION_RETENTION_MS`、`CONTROL_ATTACHMENT_RETENTION_MS` 配置。

0.7.16 起，连接同一个 App Server 的外部客户端（如 `codex --remote`）新建会话时，Bridge 在
`thread/started` 发现通过目录和会话类型校验的线程后，显式调用 `thread/resume` 订阅执行事件。
广播发现通知本身不代表当前连接已订阅。若订阅前已开始执行，Bridge 补报同一稳定 ID 的
`turn.started`、用户消息和可确认的工具状态；活动读取中的未完成助手消息留待 `item/completed`。
订阅失败在活动校准时重试，重复通知合并到同一次订阅，已完成 turn 不会被过时的读取重新标为 active。

实现与理想上游能力之间有以下明确降级：

1. Bridge 优先分页调用 `thread/list` 并为第一页补读最近 50 turns；App Server 不支持时回退
   `thread/loaded/list(limit=100)`，session 标记 `historyCompleteness=loaded-only`。
2. Codex Desktop 仍通过 rollout scanner 只提供 terminal-only 历史；不会声称完整对话。
3. command output 截断至 64 KiB，file changes 最多保留 200 项。图片已有受认证、内容寻址的 blob
   endpoint；通用文件和大输出 artifact endpoint 尚未实现。
4. `isSecret=true` 的 user input 固定返回 `409 secret_input_unsupported`，只能在本机回答。
5. Control Plane 首版明确为单实例。Bridge 将 action 结果以 0600 文件持久化；若进程在 RPC 期间崩溃，
   同 actionId 安全返回 `action_outcome_unknown`，不会盲目重复有副作用的 RPC。
6. Windows 托管 App Server 会在新 conversation/新 turn 前解析完整 Codex Desktop runtime。切换只允许
   终止 Bridge 自己持有的子进程；若目标端口属于未知进程，action 以可重试错误失败，不按端口杀进程。

## 13. 重启续跑（0.7.60）

Bridge 重启（自更新、部署或崩溃）时，正在跑的 turn 会断掉。Bridge 重连后发完整清单，Control Plane 把它不再持有的活动 turn 记为 `turn.interrupted`（`reason: "worker no longer owns this turn"`）。从 0.7.60 起，Control Plane 接着给这个会话续跑一次：

- 等 20 秒。如果被打断的 turn 开始之后会话里又开过别的 turn（你发了消息，或部署者的 `[post-deploy]` 回合，它可能比“被打断”的标记还早到）、在等审批或回答、或者还有没送出的部署续跑，就不续跑。判断“已被继续”时优先看 Control Plane 自己记录的 `submit_turn` action：重启后的 Bridge 可能很久才补报事件，只看 `turn.started` 会漏（0.7.61、0.7.62 在 HAL 上各遇到一次）。
- 只续跑最近 30 分钟内还在干活的 turn；更早的“活动” turn 更可能是卡住了。
- 续跑消息以 `[Agent Bridge 自动续跑]` 开头，要求 agent 先查清上一轮的对外操作（提交、推送、发消息、部署）是否已经做过，再接着做。续跑消息不算用户发的消息（0.7.112 起的新消息）：不更新 `lastPromptAt`，不改变列表顺序，也不会让定时任务的会话算作被人接手。
- 每个被打断的 turn 只续跑一次（action 幂等键 `resume:<session>:<turn>`，`principal=system:resume`）。续跑的 turn 和普通 turn 一样，Matrix 房间里照常收到回复。
- `RESUME_INTERRUPTED=off` 关闭。

## 14. 重连只补离线期间的历史（0.7.63 / Bridge 0.7.42）

0.7.62 之前，Codex 适配器每次启动都把最近 100 个线程、每个最多 50 个 turn 的历史重发一遍（HAL 上约 1.2 万条，全是 Control Plane 已有的）。结果是发件箱溢出、报出大量假的 `outbox-capacity` 缺口，而且 Control Plane 按顺序处理同一个 Bridge 的消息，实时事件和 action 回执要排队 30 秒以上（`bridge_timeout`）。

现在 Bridge 启动时不再重发历史，也不保存任何同步状态。改为：

1. Bridge 在 `register.features` 里声明 `history-backfill`。
2. Control Plane 在注册时读出这台机器上一次的 `machines.last_seen_at`（每 15 秒随心跳更新），减去 30 秒余量，作为离线时刻。
3. 收到这次连接的第一份完整清单后，只给 `updatedAt` 晚于离线时刻的会话发 `history.backfill {sessionId, since}`。重启只离线几秒，通常一个都没有。
4. Bridge 只读这些线程，只发 `since` 之后结束的 turn（以及仍在运行的 turn）。

离线前产生、还没被确认的事件仍在 Bridge 的发件箱里，重连后补发，和第 4 步接起来不会漏。从没见过的机器在第一份清单后补最近 100 个会话的历史一次。没声明该特性的旧 Bridge 照旧自己补。

设计原则：同步、重连、恢复用轻量的比对（时间戳、离线区间、游标）找出变化的部分，只处理那部分，不做“全量重发、靠对端去重”。
