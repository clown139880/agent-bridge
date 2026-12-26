# 设计：中央模型网关与多端模型配置

状态（2026-12-26）：Phase 1+2 已实现并部署（0.7.120）；会话级观测（归属、请求日志、Control Plane 汇入、TokensAPI 用量回填、只读 API 与控制中心面板）在 0.7.123 实现。相关文档：
[secrets-design.zh.md](secrets-design.zh.md)、[tool-hub-design.zh.md](tool-hub-design.zh.md)、[todo.zh.md](todo.zh.md)、[approval-permissions.zh.md](approval-permissions.zh.md)。

## 1. 目标

任意机器上的 Codex、Claude、Pi 只配置一个 provider（`agent-bridge`），模型名仍可照常填写：

- 各 agent 的请求先到 HAL 上的**中央模型网关**（独立进程，不是每个 Bridge 各起一个）。
- 网关按模型路由表把请求转发给上游；上游在**响应首字节发给客户端之前**失败时，网关自动把请求体里的 `model` 换成路由表中的下一个模型，换上游或换模型后重试，逐级 fallback。agent 只看到一次成功的响应。
- 流式响应、tool calls、reasoning 字段**原样透传**，不解析、不改写响应体。
- 真实上游密钥只保存在 HAL（环境变量或 OpenBao），不下发到各机器；各机器的配置里只有网关地址和本地网关访问 key。
- 路由表和默认模型集中在 HAL；由 Control Plane 经现有已认证的 WebSocket 下发给各 Bridge，Bridge 负责安全改写本机配置（备份、原子写入、读回校验），并可一键还原。

v1 范围：Codex（Responses）、Claude（Anthropic Messages）、Pi（OpenAI Chat Completions），上游先支持与客户端**同协议**的模型转发（典型是 TokensAPI）。Grok 不纳入（仓库现有 Grok adapter 保留，不改其配置）。

## 2. 非目标（v1 不做）

- 不做跨协议转换：`/v1/responses` 只转发到上游 `/v1/responses`，`/v1/messages` 只转发到上游 `/v1/messages`，`/v1/chat/completions` 只转发到上游 `/v1/chat/completions`。ModelDeck/OpenRouter 这类只有 chat-completions 的上游作为 Codex/Claude 兜底属于后续阶段。
- 不把网关塞进 Control Plane 主进程；不采用“每个 Bridge 一个本机网关”。
- 不做账号池、计费、提示词审计、内容改写、响应解析。
- 不在响应已开始流式返回后重试（此时已无法对 agent 透明）；这种失败按流中断处理。
- 不做独立的模型管理页面或实时推送；只在现有 Control Center 会话视图里加一个只读的「模型与用量」区域（打开会话与定时轮询时刷新）。路由表切换入口仍是私有仓库中的路由表文件（热加载）。
- v1 只做会话级归属，不做 turn/消息级归属；不改 Codex app-server、Claude adapter 注入头；不改 TokensAPI。
- 不做独立数据库或独立页面：请求元数据与用量回填写入现有 `control-plane.sqlite`，不写 session 事件流、不触发前端 SSE 刷新。
- 不改 Grok 的配置，不做离线自动直连旧 provider 的降级链。

## 3. 总体结构

```text
 各机器 (HAL / dev-wsl / Windows / ...)
 ┌─────────────────────────────────────────────────────────────┐
 │ Codex CLI/Desktop:  ~/.codex/config.toml                     │
 │   model_provider = "agent-bridge"                            │
 │   [model_providers.agent-bridge] base_url = <网关>/v1       │
 │ Claude Code:        ~/.claude/settings.json env              │
 │   ANTHROPIC_BASE_URL = <网关>                                │
 │ Pi:                 ~/.pi/agent/models.json                  │
 │   providers.agent-bridge baseUrl = <网关>/v1                 │
 │ 三者都用本地 MODEL_GATEWAY_KEY，不持有上游真实 key            │
 └──────────────────────────────┬──────────────────────────────┘
                                │ HTTP(S)，流式透传
                                ▼
 ┌─────────────────────────────────────────────────────────────┐
 │ HAL: agent-model-gateway.service（独立 Node 进程，端口 8788）│
 │  /v1/responses  /v1/messages  /v1/messages/count_tokens      │
 │  /v1/chat/completions  /v1/models  /health                   │
 │  路由表 (MODEL_REGISTRY, 只读热加载)                         │
 │  上游 key (OpenBao 或环境变量，只在网关内存)                  │
 │  冷却状态 + 逐次尝试日志（只记元数据）                        │
 └──────────────────────────────▲──────────────────────────────┘
                                │ 同一份 registry.yaml 与网关 key
 ┌──────────────────────────────┴──────────────────────────────┐
 │ HAL: Control Plane                                           │
 │  读取 MODEL_REGISTRY 的 agents 段，计算期望配置              │
 │  WS 下发 model_config.push 给声明 model-config 的 Bridge     │
 │  收集 model_config.result，记录 applied/unchanged/failed     │
 └──────────────────────────────┬──────────────────────────────┘
                                │ 已认证 WS
                各机器 Bridge：写本机配置 + 备份 + 校验 + 可还原
```

设计取舍：

- **网关独立进程**：模型请求是 I/O 密集的长连接/流式转发，独立进程避免与 Control Plane 的 WS、SSE、数据库争事件循环，也便于单独重启、限内存和压测。只装在 HAL。
- **同协议透传**：网关只改请求 JSON 的 `model`、上游 URL 和认证头，其余请求体字段、请求头（协议相关头）、响应状态、响应头和响应字节原样转发。响应边收边写，使用 Node `http`/`https` 原生请求和流，不用 `fetch` 缓冲整包。

## 4. 路由表 `registry.yaml`

由 Control Plane 与网关共同读取，路径由 `MODEL_REGISTRY` 指定；私人实际内容放私有仓库 `agent-skills`（例如 `models/registry.yaml`），**本仓库文档和代码不写死个人路径、机器名或密钥**。

### 4.1 Schema

```yaml
version: 1
defaults:
  provider: relay-a              # 路由表未命中的模型，发给这个上游且模型名原样发送
  fallback: [relay-a/model-b]    # 可选：未知模型的后续兜底候选
  cooldown_ms: 60000             # 可重试失败后的初始冷却
  max_cooldown_ms: 300000        # 冷却上限（含 Retry-After 上限）
  first_byte_timeout_ms: 300000  # 等待上游响应头的超时
  idle_timeout_ms: 300000        # 流式响应块之间的空闲超时
  max_body_bytes: 67108864       # 请求体上限（64 MiB）

providers:
  relay-a:
    base_url: https://relay.example.com   # 只用 origin（可带路径前缀），不要带末尾 /v1
    protocols: [responses, anthropic, chat]  # 该上游支持的协议，缺省为三者都支持
    auth: bearer                  # bearer（默认）| x-api-key | none
    key_ref: openbao:shared/relay-a#API_KEY  # 或 env:API_KEY
  relay-b:
    base_url: http://relay-b.internal:8000
    protocols: [chat]
    auth: bearer
    key_ref: env:RELAY_B_API_KEY

routes:
  model-a:
    - relay-a/model-a
    - relay-a/model-b
    - relay-b/model-c
  claude-main:
    - relay-a/claude-main
    - relay-a/model-b
  model-c: [relay-b/model-c]

# 可选：Pi 生成 models.json 时用的模型元数据；缺省按安全默认值
catalog:
  model-a:
    reasoning: true
    input: [text, image]
    contextWindow: 262144
    maxTokens: 32768

# 期望下发给各 agent 的默认模型；未列出的 agent 不下发/还原
agents:
  codex-cli:
    model: model-a
  claude-code:
    model: claude-main
  pi:
    model: model-c
```

字段规则：

- `providers.<id>.base_url` 必须是无 query/fragment 的 http/https origin（可带路径前缀）；网关按协议追加 `/v1/...`。`key_ref` 支持 `env:NAME` 和 `openbao:<path>#<FIELD>`；`auth: none` 时忽略。
- 候选写法 `provider/model`，`model` 可包含 `/`（按第一个 `/` 切分 provider）。候选必须引用已声明的 provider。
- `routes` 的 key 就是 agent 请求里填的模型名，`value` 是非空有序候选列表。顺序即 fallback 顺序。
- 请求模型解析顺序：
  1. `routes[model]` 命中：使用该列表。
  2. 模型形如 `<已知 provider>/<id>`：直接用该 provider 转发该 id（单候选）。
  3. `defaults.provider` 存在：候选为 `defaults.provider/<原模型名>`，后接 `defaults.fallback`。
  4. 否则返回 404 `model_not_found`（按请求协议的错误格式）。
- 候选在请求时按协议过滤：provider 的 `protocols` 不包含当前协议时跳过并记日志；全部被过滤视为无可用候选。
- `agents` 只接受 `codex-cli`、`claude-code`、`pi`；`model` 非空字符串。是否必须出现在 `routes` 中不强制（可通过 defaults 转发）；控制面和网关加载时做基本校验并报错/告警。

### 4.2 加载、校验、热更新

- 新增共享包 `packages/model-registry`：YAML 解析（用已有的 `yaml` 包）、校验、规范化、规范化后的 SHA-256 作为 `revision`、候选解析函数。
- Control Plane 与网关各自读取文件并轮询（每 1 秒检查 mtime/size/hash 或 `fs.watch` + 去抖；**简单可靠优先，用每秒读文件/hash 也可以**）。内容变化且校验通过才整体替换内存路由；校验失败保留上一版有效配置并记 error 日志（不退出）。
- `revision` 变化后，Control Plane 重新下发；网关新请求立即用新表，已在流式转发的请求不受影响。
- 启动时注册表缺失/非法：网关记录致命错误并退出（由 systemd 重启）；Control Plane 记 error 并跳过下发，不影响现有服务。

## 5. 模型网关（`apps/model-gateway`）

新增独立应用（包名 `@agent-bridge/model-gateway`），入口 `apps/model-gateway/src/index.ts`，编译到 `dist`。只用 Node 标准库 + `yaml` + `pino`（日志沿用仓库风格）；不引入 Express 等框架。

### 5.1 配置（环境变量）

| 变量 | 说明 |
| --- | --- |
| `MODEL_GATEWAY_HOST` | 监听地址，默认 `0.0.0.0` |
| `MODEL_GATEWAY_PORT` | 默认 `8788` |
| `MODEL_REGISTRY` | 路由表路径，必填 |
| `MODEL_GATEWAY_KEY` / `MODEL_GATEWAY_KEY_FILE` | 本地网关访问 key；两者都设时文件优先。文件每 5 秒或每请求重读，便于轮换，权限要求 0600。都未设时拒绝启动（测试可用 `MODEL_GATEWAY_ALLOW_ANON=true` 仅监听 127.0.0.1） |
| `OPENBAO_ADDR`、`OPENBAO_TOKEN_FILE`、`OPENBAO_KV_MOUNT` | `key_ref: openbao:...` 使用；令牌文件可复用 Control Plane 的 `SecretStore` 逻辑（建议把 `SecretStore` 抽到 `packages/secrets`，或在新包内提供等价的最小 KV v2 只读客户端）；读失败按该候选失败处理 |
| `MODEL_GATEWAY_VERSION` | 可选，日志/健康信息用，缺省读自身 package.json |
| `MODEL_GATEWAY_REQUEST_LOG` | 可选，JSONL 请求元数据日志的追加写入路径（§5.7）。未设置则不写文件；不记录请求体、prompt、响应体、`Authorization` 或任何 key |

### 5.2 端点与鉴权

- `GET /health`：无需鉴权，返回 `{ "ok": true, "service": "model-gateway" }`，供 systemd/压测探活。
- `GET /v1/models`、`POST /v1/responses`、`POST /v1/messages`、`POST /v1/messages/count_tokens`、`POST /v1/chat/completions`：需要鉴权。
- 鉴权：接受 `Authorization: Bearer <key>` 或 `x-api-key: <key>`（Claude SDK 用后者），常量时间比较（先比长度再 `timingSafeEqual`）；失败返回 401，响应体按请求协议的错误形状（`/v1/messages*` 用 Anthropic error，其余用 OpenAI error）。
- `GET /v1/models`：返回 OpenAI 风格 `{ object: "list", data: [...] }`；每条至少含 `id`、`object: "model"`、`created_at`、`owned_by: "agent-bridge"`，并为 Claude 兼容加 `display_name`（现有 `fetchClaudeRelayModels` 接受 `id` 或 `display_name`）。id 列表为所有 `routes` 的 key，加 `provider/model` 直连形式（可选）；按索引排序稳定，支持 `limit`/`after_id`（简单实现即可）。
- 其他路径 404，方法不匹配 405（错误体按 OpenAI 默认形状）。

### 5.3 请求处理流程

1. 读取请求体（上限 `max_body_bytes`，超限 413；非 JSON 或顶层非对象 400；`model` 非空字符串，否则 400）。
2. 解析候选链（§4.1）与会话归属（§5.6）。每个候选记录 `provider`、`model`。
3. 逐个候尝试（先跳过处于冷却中的候选；若**所有**候选都在冷却，则仍按原顺序全部尝试一遍，即 fail-open，避免永久卡死）：
   - 上游 URL = `provider.base_url`（去末尾 `/`）+ 当前协议对应路径（`/v1/responses` 等；`count_tokens` 用 `/v1/messages/count_tokens`）。
   - 请求体：在原 JSON 上把顶层 `model` 改为候选的 `model` 后重新序列化（不要改动其他字段的语义；数字/布尔/嵌套结构保持不变）。原始 body 只解析一次；大小上限内保存改写后的字节。
   - 请求头：不要透传客户端的 `authorization`、`x-api-key`、`host`、`content-length`、`connection`、`keep-alive`、`transfer-encoding`、`upgrade`、`proxy-*`、`te`、`trailer`、`accept-encoding`，并**剥离所有内部归属头 `x-agent-bridge-*`**。保留协议相关头：`content-type`、`accept`、`user-agent`、`anthropic-version`、`anthropic-beta`、`openai-*`、`x-stainless-*` 及其他非 hop-by-hop 头（可维护 hop-by-hop 黑名单，其余透传）。写入 `content-length`（改写后的 body 长度）。上游认证按 `provider.auth` 设置：`bearer` → `Authorization: Bearer <key>`；`x-api-key` → `x-api-key: <key>`；`none` → 不设。
   - 用 `http.request`/`https.request`，连接复用 `KeepAlive` agent（`maxSockets` 不设死限或设足够大，如 1024；`keepAliveMsecs: 30000`）。
   - 等待上游响应头，超时 `first_byte_timeout_ms`（可被单候选项覆盖，v1 用 defaults 即可）。收到任何上游响应（成功或错误）时捕获 `X-Oneapi-Request-Id` 响应头（大小写不敏感）写入该次 attempt 的 `tokensApiRequestId`，没有则省略。
   - 上游返回非 2xx：读取有限错误体（最多 1 MiB，超限截断并销毁上游连接），**只按 HTTP 状态码**判断是否可重试（§5.4）；不再检查响应体关键字。
   - **连接错误 / DNS / TLS / 首字节超时**：没有上游状态码，不 fallback 到其它模型、不写模型冷却，直接返回合成的 502（超时 504）协议错误。
   - **2xx**：先把状态码、状态文本、响应头（去掉 hop-by-hop 头；保留 `content-type`、`content-length`、`content-encoding`、`x-request-id` 等端到端头）写给客户端，然后 `upstreamRes.pipe(clientRes)` 并处理背压；监听客户端断开并销毁上游请求/响应。只有收到响应头且为 2xx 才清空该候选冷却并记为成功。若流中途断开/超时，不能重试，直接结束/销毁客户端连接并记日志。客户端提前断开不计上游失败、不触发冷却。
   - **非 2xx 且不可重试**，或**已是最后一个候选**：把上游状态、必要的端到端头和错误体返回给客户端（最后一个候选失败时原样返回其错误，便于看到真实原因）。不要把上游 key 或带 key 的 URL 写进响应或日志。
4. 流式与非流式一视同仁：不缓冲响应，不解析 SSE；非流式 JSON 也直接 pipe。

### 5.4 可重试判定、冷却与退避

- **只有 TokensAPI 返回的错误响应（响应首字节发出前、非 2xx 且属于可重试上游错误）才触发 fallback 和 cooldown**；可重试只看 HTTP 状态：
  `408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529`。
  **响应体关键字不再参与判定**，400 即使写着 `No Available Channel` / `暂无可用渠道` / `insufficient quota` 也不重试。
- **网络/连接错误、DNS、TLS、超时**：不 fallback、不写模型 cooldown，直接返回合成 502/504。
- **2xx 流式响应与 clientAborted**：客户端读到终态事件后可能先于上游 FIN 关闭连接（pi 等客户端常见）。客户端关闭时先停止写响应并给上游 150ms 宽限；上游在宽限内正常结束记为完成（`clientAborted=false`），超过宽限则中断上游并记 `clientAborted=true`，避免把正常完成的流式请求误报为客户端中断。
- **不可重试**：其它非 2xx 状态（含 400/401/403/413/422 等）、3xx、客户端取消、响应头已发出的任何错误。
- **冷却**：
  - 候选 key 为 `provider/model`（跨协议共享，简单优先；如需按协议区分可后续加）。
  - 可重试失败时 `failures++`，`cooldown = min(max_cooldown_ms, cooldown_ms * 2^(failures-1))`；若上游响应带 `Retry-After`（秒数或 HTTP-date），取 `max(上述值, Retry-After)` 但不超过 `max_cooldown_ms`。
  - 记录 `unavailableUntil = now + cooldown`，并记录触发本次失败的 TokensAPI error request id（即该次响应头的 `X-Oneapi-Request-Id`，没有则省略）。冷却中的候选在正常请求中跳过，直接尝试下一级；成功一次（拿到 2xx 响应头）后清空 `failures` 和冷却。
  - 被冷却跳过的尝试也写入请求记录：`skipped: "cooldown"`，并带 `cooldownTriggerRequestId`（该候选冷却条目记录的触发 id），便于在用量面板里把跳过与原始失败关联起来。
  - 所有候选都在冷却时按原顺序尝试（fail-open），成功则清空。
  - 内存状态，进程重启清空；不持久化。
- 每次请求日志（pino 与可选 JSONL，字段见 §5.7）：
  `requestId`（UUID）、`startedAt`/`finishedAt`、`endpoint`、`protocol`、`requestedModel`、`sessionId`/`nativeSessionId`/`attributionSource`、`servedProvider`/`servedModel`、`tries: [{provider, model, status?, ms, error?, skipped?, cooldownMs?, cooldownTriggerRequestId?, tokensApiRequestId?}]`、`finalStatus`、`totalMs`、`stream`、`clientAborted`。**禁止**记录请求体、响应体、prompt、消息内容、`Authorization`/`x-api-key` 头、`key_ref` 值。
- 优雅退出：SIGTERM 停止接收新连接，关闭空闲连接；有活跃流时可等待短暂宽限或直接关闭（systemd `TimeoutStopSec` 内完成）。

### 5.5 超时与 Node HTTP 细节

- `server.keepAliveTimeout`、`headersTimeout`、`requestTimeout` 按长流式场景设置：不能让 Node 默认超时中断长时间 SSE；上游等待头超时由网关自己的 `first_byte_timeout_ms` 控制，活跃流不设总时长上限，仅设块间空闲超时 `idle_timeout_ms`。
- 上游请求/响应上设置 `setTimeout` 或独立的 idle timer；超时后 `destroy()` 并进入下一次尝试或返回错误。
- 任何情况下正确清理定时器、监听器和 socket，防止并发压测时句柄泄漏。

### 5.6 会话级归属（v1 不做 turn）

只做会话级归属，不解析请求体、不猜、不建立 turn 归属。优先级如下（命中即止）：

1. `X-Agent-Bridge-Session`：公共 Agent Bridge session id。Pi 由 Bridge 加载的小扩展 `apps/bridge/pi-extension/agent-bridge-attribution.ts` 在 `before_provider_headers` 注入（仅当 `AGENT_BRIDGE_SESSION_ID` 存在；没有则 no-op，不影响共享 `models.json`）。
2. Codex 原生 `x-codex-turn-metadata`（JSON）：取 `thread_id`，没有则取 `session_id`，作为公共 session id。不改 Codex app-server/adapter。
3. `thread-id` / `session-id`：作为公共 session id。
4. Claude 原生 `x-claude-code-session-id`：记作 `nativeSessionId`（agent 原生 uuid），由 Control Plane 用 `sessions.native_session_id` 映射到公共 `sessionId`。不改 Claude adapter（Claude 原生头已存在）。

记录 `attributionSource`（`x-agent-bridge-session` / `codex-turn-metadata` / `thread-id` / `session-id` / `claude-session-id`）。都未命中时 `sessionId` 为空，不猜测。内部归属头（`x-agent-bridge-*`）永不出站转发给上游。

### 5.7 请求日志（JSONL）与 Control Plane 汇入

- 网关：`MODEL_GATEWAY_REQUEST_LOG` 配置后向该文件追加 JSONL，每完成一个模型请求（不含 `/health`、`/v1/models`）写一行元数据；未配置不写文件。字段：`requestId`、`startedAt`、`finishedAt`（epoch ms）、`endpoint`、`protocol`、`requestedModel`、`sessionId`/`nativeSessionId`、`attributionSource`、`servedProvider`、`servedModel`、`finalStatus`、`stream`、`clientAborted`、`totalMs`、`tries`（每项含 `provider`、`model`、`status`、`ms`、`error?`、`skipped?`、`cooldownMs?`、`cooldownTriggerRequestId?`、`tokensApiRequestId?`）。**禁止**记录请求体、prompt、响应体、`Authorization`、key。
- 追加写入不阻塞、不影响响应；流式请求在结束/中断后写最终记录（每条请求只写一行）。文件由部署配置决定路径，模板用 systemd `StateDirectory=agent-model-gateway` 保证可写，不在代码写死个人部署值。
- Control Plane：后台增量 tail `MODEL_GATEWAY_REQUEST_LOG`（与网关同名 env；未配置或文件不存在则跳过）。读取 offset/inode 游标持久化在现有 `control-plane.sqlite` 的 `model_request_log_cursor` 表；处理文件轮转（inode 变化）与截断（size < offset）以及重启续读。逐行解析、按 `request_id` 幂等 upsert；坏行 warn 跳过。读取分块有上限，不阻塞事件循环。
- 现有 SQLite 迁移新增 `model_requests` 表（不新建库/服务）：`request_id` 主键、`session_id` 可空、`native_session_id` 可空、`attribution_source`、`endpoint`、`requested_model`、`served_provider`、`served_model`、`final_status`、`client_aborted`、`stream`、`started_at`、`finished_at`、`total_ms`、`attempts_json`、`usage_json`、`usage_status`、`usage_attempts`、`usage_fetched_at`、`created_at`、`updated_at`；按 `(session_id, started_at)`、待回填状态 `(usage_status, updated_at)` 和未映射 native id 建索引。无 `turn_id`，不写 session 事件流、不产生 SSE 刷新。
- 归属解析：公共 `sessionId` 直接使用；Claude `nativeSessionId` 先查 `sessions.native_session_id`，唯一命中则填 `session_id`；未找到或歧义（多个机器可能复用同一原生 id）则保留 `native_session_id`，后续周期（每次 tail）重试解析。

### 5.8 TokensAPI 用量异步回填（不改 TokensAPI）

- 可选配置（Control Plane，缺失则禁用、行保持 `pending`、不报错也不打密钥）：
  - 首选：`TOKENSAPI_LOGS_BASE_URL`、`TOKENSAPI_USER_ID`、`TOKENSAPI_ACCESS_TOKEN_FILE`（优先）或 `TOKENSAPI_ACCESS_TOKEN`；使用 `GET /api/log/self?request_id=<id>&p=<page>&page_size=<n>`，请求头 `Authorization: Bearer <access token>` 与 `New-Api-User: <user id>`，按 `data.items` 分页（`total` / `page_size`）。
  - 回退：没有个人 access token 时可用同一把 `sk-` API key：`TOKENSAPI_LOGS_BASE_URL` 加 `TOKENSAPI_API_KEY_FILE`（优先）或 `TOKENSAPI_API_KEY`；使用现有 `GET /api/log/token`（返回该 token 最近 1000 条日志），本地按 `request_id` 匹配，只保留 `type=2/5`。该接口有 20 次/20 分钟限流，因此批量索引默认至少 `TOKENSAPI_LOGS_TOKEN_REFRESH_MS=70000` 才刷新一次，且只在有到期候选时请求；失败后也按同一间隔再试，避免刷爆限流。缓存窗口内查不到的候选不消耗重试次数，等刷新后再算。
  - 批量处理：一次批量抓取覆盖的所有到期候选在同一 tick 内本地匹配完成，并用单个 SQLite 事务写回（`saveUsages`），不再受 `maxRowsPerTick` 逐条限流；`maxRowsPerTick` 只限制 access token 模式下需要逐条精确回退查询的候选数。access token 模式也先抓一页最近 `/api/log/self` 建立 `request_id` 本地索引，命中就不发逐条请求，只有索引里没有的 id 才回退到 `request_id` 精确查询。
  - 可选节流/重试：`TOKENSAPI_LOGS_POLL_MS`、`TOKENSAPI_LOGS_TIMEOUT_MS`、`TOKENSAPI_LOGS_MAX_ATTEMPTS`、`TOKENSAPI_LOGS_RETRY_BASE_MS`、`TOKENSAPI_LOGS_RETRY_MAX_MS`、`TOKENSAPI_LOGS_TOKEN_REFRESH_MS`。
- 对每条 `model_requests` 记录，取所有 attempt 的 `tokensApiRequestId`（去重），按上述模式异步查询日志，带超时。
- 解析 new-api 响应：`type=2` 消费日志取 `input_tokens`/`prompt_tokens`/`completion_tokens`/`cache_tokens`+`cache_write_tokens`（合并为缓存总量）/`quota`/`model_name` 以及 `other`（JSON 字符串或对象）里的 `upstream_model_name`、`requested_model`、`is_model_mapped`；`type=5` 错误日志取 `content`、`other.status_code`/`status`、`other.error_type`、`other.error_code`。聚合多 attempt 的日志写 `usage_json`（logs + totals + missing + reason/lastError + fetchedAt）。
- 状态：`pending` →（部分查到）`partial` → 全部查到 `done`；所有 attempt 都没有 `tokensApiRequestId` 或达到最大尝试仍查不到任何日志 → `unavailable`（明确原因，不把 0 当成功显示）；部分查到但达到上限 → `partial` 并列出 `missing`。每次失败按指数退避重试，`usage_attempts` 计数，`usage_fetched_at` 记录最近一次尝试时间。
- 查询、重试、超时全异步，不阻塞请求；密钥值不落库、不写日志、不出现在 API 响应。

### 5.9 只读 API 与控制中心面板

- `GET /api/v1/sessions/:id/model-usage`（沿用现有 `/api/v1` 鉴权与浏览器同源入口，session 不存在按现有规范返回 404 `session_not_found`；支持 `?limit=`，默认 20，最大 100）。返回：
  - `summary`：请求数、成功/失败/客户端中断数、fallback 请求数（同一次请求里有多个真实 attempt）、冷却跳过次数、实际模型集合与次数、请求模型集合、用量同步状态（`none`/`pending`/`partial`/`done`/`unavailable` + 各状态计数 + `backfillEnabled` + `resolvedRequests`）和 tokens/cache/quota 合计。
  - `billing`（可选）：控制面定时从 TokensAPI 公开 `GET /api/status` 读取其自身计费显示设置（`quota_per_unit`、`quota_display_type`、`usd_exchange_rate`/`custom_currency_exchange_rate`、币种符号），只用于把原始 quota 按其官方规则换算展示，不自建价格表或硬编码汇率；读不到时字段省略，界面只显示原始 quota。刷新间隔 `TOKENSAPI_BILLING_REFRESH_MS`（默认 10 分钟）。
  - `requests`：最近若干条请求明细（requested/served、finalStatus、stream、clientAborted、耗时、`fallback`、每个 attempt 的状态/耗时/错误/skipped/冷却触发 requestId/tokensApiRequestId、usage 状态/日志明细/缺失 id）。不返回 key、prompt、请求体或响应体。
- Control Center 在现有会话详情页加入「模型与用量」区域（不新建独立页面、不做实时推送）：紧凑摘要行固定在输入框上方的底部 dock，始终可见（长会话自动滚到底部时不会被滚出屏幕），点击打开底部弹层看完整明细；打开会话即请求该 API，页面可见时每 ~12s 轮询，页面隐藏时暂停；要求诚实展示——用量尚未同步显示「同步中」，无可展示日志显示「暂无计费记录」，不显示误导性的 0 费用。tokens 数量按 K/M/B 缩写（hover 的 title 保留精确值）；缓存显示占输入的百分比；有 `billing` 时把 quota 按 TokensAPI 自己的规则换成金额（USD `quota/quota_per_unit`、CNY 再乘 `usd_exchange_rate`、CUSTOM 乘 `custom_currency_exchange_rate`、TOKENS 保持原始数量），原始 quota 留在 title 里；没有 `billing` 时只显示原始 quota，不自建价格表或汇率。摘要行实际模型只显示模型名与总次数，不再重复 `×N` 与总数；单次成功 attempt 不再重复列出，只展开多 attempt/失败/冷却跳过；每行模型不重复显示 `请求模型 → 同模型`，耗时用 ms/s 缩写，错误日志去掉重复的 `status_code=` 前缀。DSH 插件不在本次范围（可复用同一 API）。

## 6. 路由表与控制面下发

### 6.1 环境变量（Control Plane）

- `MODEL_REGISTRY`：路由表路径（与网关同一份文件）；未设置或文件不可读时，不启用配置下发。
- `MODEL_GATEWAY_URL`：各机器访问网关的基地址（例如 `http://<control-plane-host>:8788`），用于写入 agent 配置；未设置时不启用下发。
- `MODEL_GATEWAY_KEY_FILE` / `MODEL_GATEWAY_KEY`：本地网关 key（文件优先）；未提供时记 warn 并跳过下发（不要下发空 key）。
- `MODEL_GATEWAY_REQUEST_LOG`（可选）：与网关同名，指向网关写的 JSONL；未设置则不 tail。`MODEL_GATEWAY_REQUEST_LOG_POLL_MS`（默认 2000）可调 tail 周期。
- `TOKENSAPI_LOGS_BASE_URL`、`TOKENSAPI_USER_ID`、`TOKENSAPI_ACCESS_TOKEN_FILE` / `TOKENSAPI_ACCESS_TOKEN`（可选，全部满足才启用用量回填；缺省则行保持 `pending`）。相关节流 env 见 §5.8；`TOKENSAPI_BILLING_REFRESH_MS` 控制 `/api/status` 币种显示设置刷新间隔（默认 600000）。

### 6.2 协议消息（`packages/protocol`）

新增两种消息，Bridge 在注册时增加 feature `"model-config"`（保持现有 `features` 数组风格）。Control Plane 只向 `features?.includes("model-config")` 且在线的 Bridge 发送；旧 Bridge 不收到新消息。不修改现有消息语义。

```ts
export type ModelConfigAgent = "codex-cli" | "claude-code" | "pi";

export interface ModelConfigAgentDesired {
  /** 期望的默认模型名（路由表里的模型名）；由 Bridge 写入对应 agent 的默认模型位置 */
  model: string;
}

/** Control Plane -> Bridge */
export interface ModelConfigPushMessage {
  type: "model_config.push";
  /** 路由表规范化后的 SHA-256，用于幂等与状态回报 */
  revision: string;
  /** 例如 http://control-host:8788（Claude 用去掉 /v1，Codex/Pi 自动加 /v1） */
  gatewayUrl: string;
  /** 本地网关访问 key；只走已认证 WS，不落盘到状态文件、不写日志 */
  gatewayKey: string;
  /** 仅包含需要启用的 agent；未列出的已管理 agent 表示“还原” */
  agents: Partial<Record<ModelConfigAgent, ModelConfigAgentDesired>>;
  /** registry.routes 的全部 key（排序后）；Pi models.json 必须包含所有路由名，而不只是 catalog 里出现的 */
  models?: string[];
  /** 可选 Pi 模型元数据（来自 registry.catalog），用于生成 models.json；可省略走默认 */
  catalog?: Record<string, { reasoning?: boolean; input?: string[]; contextWindow?: number; maxTokens?: number }>;
}

export type ModelConfigAgentStatus = "applied" | "unchanged" | "reverted" | "failed";

export interface ModelConfigAgentResult {
  agent: ModelConfigAgent;
  status: ModelConfigAgentStatus;
  /** 是否改动了文件（applied/reverted 通常为 true；unchanged 为 false） */
  changed?: boolean;
  /** 需要重启该 agent 的长期进程（如 Codex Desktop/App Server）才能生效 */
  restartRequired?: boolean;
  /** 本地改动/备份路径，便于排查；不包含文件内容或 key */
  files?: string[];
  error?: string;
}

/** Bridge -> Control Plane */
export interface ModelConfigResultMessage {
  type: "model_config.result";
  revision: string;
  at: number;
  results: ModelConfigAgentResult[];
}
```

Control Plane 行为：

- 在 Bridge 注册完成（`registered` 后）遇到声明 `model-config` 的 Bridge，立即发送当前期望配置（如果路由表与网关配置齐全）。
- 路由表 `revision` 变化时，向所有在线且支持 `model-config` 的 Bridge 发送；相同 revision 但新连接/重连的 Bridge 也重发（Bridge 自行比较文件内容做幂等，处理人工改动导致的漂移）。
- 记录 Bridge 的 `model_config.result` 到日志（info/error），按 `machineId` 保存最近一次结果在内存中即可（v1 不建表）；**不记录 gatewayKey**。结果失败或 30 秒内未收到结果时，可每 60 秒重发一次（简单实现：定时器扫描未确认/失败的在线 Bridge；不要无限刷日志）。
- 下发内容生成：只传当前 `agents` 表中列出的 agent，以及 `gatewayUrl`/`gatewayKey`/`models`（排序后的全部 routes key）/`catalog`。若某个曾经启用的 agent 从 `agents` 中移除，新的 push 不再包含它，Bridge 据此还原。
- 下发前确认 `gatewayUrl` 不是空串；`gatewayKey` 非空；否则跳过并记 warn。

## 7. Bridge 配置应用

新增模块 `apps/bridge/src/model-config/`（例如 `index.ts` 调度、`codex.ts`、`claude.ts`、`pi.ts`、`files.ts` 原子读写与备份、`state.ts`）。收到 `model_config.push` 后串行处理（进程内互斥队列，避免并发 push 写花文件），完成后发送 `model_config.result`。

### 7.1 通用规则

- **路径解析**（按本机平台）：
  - Codex：`process.env.CODEX_HOME || join(homedir(), ".codex")` 下的 `config.toml`（Windows 同理由 Node path 处理；与现有 `scripts/update-codex-model.py` 一致）。
  - Claude：`process.env.CLAUDE_HOME || join(homedir(), ".claude")` 下的 `settings.json`（与 Bridge Claude adapter 的 `claudeHome` 一致，便于测试用 `CLAUDE_HOME` 指向临时目录）。
  - Pi：`process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent")` 下的 `models.json`（Pi 的 `--agent-dir`/`PI_CODING_AGENT_DIR` 约定；测试也用它隔离）。
- **备份**：首次改动某文件前，若 `<file>.agent-bridge.bak` 不存在，创建它（0600，`O_EXCL` 或同目录临时文件+rename），保存原始字节。备份只保留基线一份，不自动删除。若文件不存在，记录 `existed: false`，不创建备份。
- **原子写入**：先写同目录临时文件（0600；保留原文件 uid/gid/mode，Unix 下 chmod/chown；Windows 下尽量保留属性），fsync，`rename` 覆盖；写入后读回逐字节/语义校验；成功后删除临时文件。若校验失败，保留备份、不要把坏内容留在目标文件。Windows 下 rename 遇 `EPERM`/`EBUSY`（杀毒/索引占用）重试若干次（如 5 次，50–200ms 间隔），仍失败返回 failed。
- **还原**：收到不含某 agent 的 push（或显式本地 CLI 还原）时：
  - 若没有该 agent 的管理记录/备份：返回 `unchanged`（或无需处理）。
  - 若曾应用且备份存在：解析备份取回**本次管理的字段的原始值**，在当前文件上恢复这些字段（未管理字段保持当前值；备份中不存在的被管理字段则删除我们添加的内容），原子写入并读回校验，返回 `reverted`。
  - 备份丢失/无法解析：不破坏当前文件，返回 `failed` 并说明备份缺失；绝不把当前文件清空。
- **状态文件**：`~/.agent-bridge/model-config/state.json`（0600，可随 Bridge 配置目录/测试覆盖如 `AGENT_BRIDGE_MODEL_CONFIG_DIR`），记录每个 agent 的文件路径、备份路径、`existed`、`revision`、`appliedAt`、`mode`（managed/reverted）。**不记录 gatewayKey 或原配置中的密钥值**（原值只在 0600 备份文件里）。状态文件原子写入。
- **幂等与漂移**：每次推送都重新计算期望文件内容并与当前文件比较；内容相同返回 `unchanged`，不同则重写并返回 `applied`。不因内存里记过同一 revision 就跳过读取文件。
- **不改无关内容**：每个 agent 只修改下面列出的管理字段/配置段；其余配置、注释、MCP、插件、权限、模型角色配置等保持不变。所有修改在改动前先校验原文件格式，格式异常返回 failed 且不写文件。

### 7.2 Codex（`codex-cli`）

目标文件：`<CODEX_HOME>/config.toml`。需要做到：

- 顶层：`model_provider = "agent-bridge"`，`model = "<desired.model>"`，`model_catalog_json = "<state>/codex-model-catalog.json"`。
- **兼容模型目录**（v1 必须）：Codex 内置目录把 GPT-6 等模型标为 `tool_mode = "code_mode_only"` 并带 `apply_patch_tool_type = "freeform"`，只生成自定义 `exec` 工具；TokenAPI 等第三方 Responses 适配层上的回退模型（如 DeepSeek）不能调用这种 custom tool，导致模型只能看到/调用 `wait` 而无法执行命令。因此 Bridge 自动生成 `~/.agent-bridge/model-config/codex-model-catalog.json`（0600），为 `desired.model` 和推送的全部路由生成标准 function tools 的兼容条目（不含 `tool_mode`/`apply_patch_tool_type`，带涵盖命令执行、文件编辑、沙箱和验证规则的 `base_instructions`），并把 `model_catalog_json` 指向它。目录中的上下文窗口、输入模态和 reasoning 支持读取推送的 `catalog` 元数据，缺省为 262144、仅文本、启用 reasoning；未声明支持的搜索、fast tier 和 priority service tier 不发布。实现不依赖本机 Codex 内置目录。
- 若配置有 `profile = "<name>"` 且 `profiles.<name>` 表存在，并带有 `model`（或 `model_provider`）覆盖，则同步更新 active profile 的 `model`（和存在的 `model_provider`），避免 profile 覆盖顶层设置；不存在就不添加。其他 profile 不动。
- 确保 `[model_providers.agent-bridge]` 表为：

```toml
# Managed by Agent Bridge model-config
[model_providers.agent-bridge]
name = "Agent Bridge"
base_url = "<gatewayUrl 去末尾斜杠>/v1"
wire_api = "responses"
requires_openai_auth = false
http_headers = { Authorization = "Bearer <gatewayKey>" }
```

  - 已存在 `[model_providers.agent-bridge]` 时替换/更新该表（保留表外注释）；不存在时追加到文件末尾。删除表中旧的多余管理字段（保持上述字段集合即可）。
  - **已实测** Codex 0.177.4 接受此 `http_headers = { Authorization = ... }` 写法，并把请求头带到上游（不用改动 `~/.codex/auth.json`）。实现后仍需用 mock 上游或 `codex exec` 做一次回归。
- 编辑方式：保持注释和原格式（参考 `scripts/update-codex-model.py` 的语义校验思路）。建议新增根依赖 `smol-toml`（纯 JS）用于解析/语义比较，写入用按行定位顶层赋值和表段落的方式；每次修改后重新解析，确认无关字段语义未变。无法安全定位/格式不支持时返回 failed（附原因），不要用整文件重新序列化覆盖注释。处理 BOM 和 CRLF。
- 还原：恢复备份中的 `model_provider`、`model`、`model_catalog_json`、active profile 的 `model`/`model_provider`（原来不存在则删除），并移除 `[model_providers.agent-bridge]` 表。兼容模型目录原本不存在、或被基线配置直接引用时，分别删除生成文件或恢复基线内容；保留备份中的其他配置及之后用户对无关项的修改。Codex 配置与目录文件按一对替换处理，任一文件写入或读回校验失败时都恢复另一文件。
- **生效**：Codex CLI 新进程直接读取配置；Codex Desktop/共享 App Server 进程可能缓存旧配置，因此在 Windows/Desktop 场景结果置 `restartRequired: true`（不自动杀用户进程）。Bridge 管理的 app-server 在 model-config 处于 managed 时，会在 `thread/start` 里传 `model` 与 `modelProvider: "agent-bridge"`；恢复旧线程时 Codex 会拒绝把 `model_provider` 从旧值（如 `newapi`）改成 `agent-bridge`，所以 Bridge 会在线程未被加载时把 rollout 的 `session_meta` 和 Codex `state_*.sqlite` 的 `threads.model_provider` 迁移为 `agent-bridge`，再以受管 `model`/`modelProvider` 调用 `thread/resume`。若旧线程仍被其他 Codex 客户端加载，Bridge 会明确报错要求先关闭该客户端，避免静默回退到旧上游；Bridge 重启后丢失内存会话时也会自动恢复持久化线程。非 Bridge 管理的桌面/VSCode App Server 缓存旧配置或恢复旧线程时仍需重启客户端/新开会话。

### 7.3 Claude（`claude-code`）

目标文件：`<CLAUDE_HOME>/settings.json`。只改 `env` 对象里的管理字段：

- `env.ANTHROPIC_BASE_URL = "<gatewayUrl 去末尾斜杠>"`（**不带 `/v1`**；Claude SDK 自己拼 `/v1/messages`）。
- 认证字段：沿用现有字段名。若原 `env` 有 `ANTHROPIC_AUTH_TOKEN`，设为 `<gatewayKey>`；否则若有 `ANTHROPIC_API_KEY`，设为 `<gatewayKey>`；都没有则新增 `ANTHROPIC_AUTH_TOKEN = <gatewayKey>`。若两者都存在，两者都设为 gatewayKey（或保持两者一致）；不能留下真实上游 key 混在另一字段里导致 Claude 优先使用旧值。记录原字段存在情况以便还原。
- `env.ANTHROPIC_MODEL = "<desired.model>"`。
- 其他 `env`（`ANTHROPIC_DEFAULT_OPUS_MODEL`、`ANTHROPIC_DEFAULT_HAIKU_MODEL`、`ANTHROPIC_DEFAULT_SONNET_MODEL`、`ANTHROPIC_DEFAULT_FABLE_MODEL`、`CLAUDE_CODE_SUBAGENT_MODEL` 等）、`model`、`permissions`、`enabledPlugins` 等保持不变。这些角色模型仍由网关路由表/defaults 处理；操作者可在 registry 为它们配置路由。
- JSON 格式：解析-修改-序列化（2 空格缩进 + 末尾换行）；保留权限位（0600/0644 按原值），原子写入。原文件不存在则创建（父目录 `mkdir -p`）；文件不是合法 JSON 或 `env` 不是对象返回 failed。
- 还原：按备份恢复三个字段的原值/删除新增字段；保留备份之后用户改动的无关字段。
- 生效：新启动的 Claude 子进程读取 settings；Bridge 新会话/重启后的会话生效；运行中的旧进程不自动改环境（结果可标 `restartRequired: true`，如有活跃 Claude 会话不强制杀）。`resolveClaudeRelay`/`fetchClaudeRelayModels` 会自然从 settings 读到网关地址和 key，模型目录请求 `/v1/models` 走网关。

### 7.4 Pi（`pi`）

目标文件：`<PI_CODING_AGENT_DIR>/models.json`。操作 `providers.agent-bridge`：

- 确保 `providers.agent-bridge` 存在：
  ```json
  {
    "baseUrl": "<gatewayUrl>/v1",
    "api": "openai-completions",
    "apiKey": "<gatewayKey>",
    "models": [
      { "id": "<route-or-model>", "name": "<route-or-model>", "reasoning": true, "input": ["text"], "contextWindow": 262144, "maxTokens": 32768 }
    ]
  }
  ```
  `models` 应包含 push 里 `models` 字段（即 registry 所有 `routes` 的 key，控制面排序后下发；以及 `agents.pi.model`，若不在 routes 中），使 Pi 的模型目录/切换器能看到；元数据优先用 push 里的 `catalog`，缺失时按 `{reasoning:true,input:["text"],contextWindow:262144,maxTokens:32768}` 默认值，或复用文件中相同 id 的其他 provider 条目的元数据。保留其他 provider 及其顺序；`providers.agent-bridge` 已存在时更新其字段并替换其 models 列表（不动其他 provider）。
- **Bridge 运行时默认 provider**：Pi adapter 默认用 `PI_PROVIDER`/`PI_MODEL`；配置应用成功后，Bridge 需让**新启动/重启的 Pi 会话**默认使用 `--provider agent-bridge --model <desired.model>`（调用方显式传入 `provider/id` 时仍尊重显式选择）。实现方式：给 `PiAdapter` 增加可更新的默认值设置器（如 `setDefaultModel(provider, model)`），由 model-config 模块在成功应用后调用；还原时清除覆盖、回到配置/env 默认值。**恢复旧 Pi 会话（`--session`）时也必须传受管默认 provider/model**，否则 pi 会从会话文件恢复旧的直连 provider，导致旧会话绕过网关且没有归属/用量记录；已有 Pi 进程/会话不强制打断（新会话或下次重建/重启生效）。模型目录缓存 TTL 5 分钟，可在配置应用后让 Pi adapter 失效缓存以便控制面立即可见。
- JSON 格式：解析-修改-序列化（2 空格 + 末尾换行），原子写入；文件不存在可创建 `{ "providers": {} }` 再写入；非法 JSON 返回 failed。
- 还原：恢复备份中的 `providers.agent-bridge`（原不存在则删除该 provider key），并清除 Bridge 运行时默认覆盖；其他 provider 保持不变。

### 7.5 本地命令行还原（一键还原）

提供不需要 Control Plane 的还原入口，例如 `pnpm --filter @agent-bridge/bridge model-config -- --revert`（或 `scripts/model-config-revert.ts`，npm script）。参数支持 `--agent codex-cli|claude-code|pi`（可多次）或默认全部；读取 state 与备份执行与 WS 还原相同的逻辑，打印每项结果。用于 HAL 不可用或运维应急；实际部署验收时验证一次还原/再应用。

## 8. 安全

- 上游 key：只存在 HAL 的 OpenBao/环境变量和网关内存；网关 key_ref 解析结果不写日志、不写入 agent 配置、不通过控制面结果回传。Control Plane 只接触本地网关 key，不接触上游 key（除非 deployment 把它放在同一环境文件，仍不读入配置下发逻辑）。
- 本地网关 key：一个随机高熵字符串，文件 0600；会写入各机器 agent 配置文件（Codex `http_headers`、Claude env、Pi apiKey），因此要求这些配置文件权限保持/收紧为 0600（至少包含 key 的文件；Windows 依赖用户目录 ACL）。它不是上游真实密钥，泄露只影响 LAN 网关访问；轮换时可改 key 文件并重启/下发，v1 接受短暂中断；后续可做双 key 过渡。
- 下发通道：复用现有 Bridge 已认证 WS；key 只在推送消息中传输，不落数据库、不写日志；Control Plane 日志仅记录 revision/machineId/status/error。Bridge 也不要打印 `gatewayKey`。
- 网关绑定 LAN/`0.0.0.0` 时必须有鉴权；无鉴权只能用于测试（`MODEL_GATEWAY_ALLOW_ANON=true` 且仅 127.0.0.1）。文档不写死个人 IP/密钥；部署配置放私有位置。
- 错误响应/日志不包含上游 URL 中的凭证（key_ref 不是 URL 参数）和请求体；请求日志只记元数据。配置备份/状态文件 0600，不纳入 git。

## 9. 部署与版本

- 新增单元 `deploy/systemd/agent-model-gateway.service`：`Type=simple`、`ExecStart=/usr/bin/node apps/model-gateway/dist/index.js`、`EnvironmentFile=/etc/agent-bridge/model-gateway.env`、`WorkingDirectory=/root/agent-bridge`、`Restart=always`、`MemoryMax` 可设（如 512M，压测确认足够）、`NoNewPrivileges=true`，类似 Control Plane 单元但只装 HAL。
- `deploy/hal/deploy.sh`：
  - `tsc -b` 会编译新包/新应用（更新根 `tsconfig.json` references、根/应用 package.json 依赖与脚本；`pnpm install --frozen-lockfile` 由现有部署流程处理 lockfile）。
  - 安装 `agent-model-gateway.service`；仅当 `/etc/agent-bridge/model-gateway.env` 存在时启用并加入重启/健康检查（`curl 127.0.0.1:${MODEL_GATEWAY_PORT:-8788}/health`）；不存在时不启用、不影响现有部署。具体实现可把网关单元和健康检查作为可选项加入脚本，避免未配置的新部署失败。
  - HAL `.env` 增加 `MODEL_REGISTRY`、`MODEL_GATEWAY_URL`、`MODEL_GATEWAY_KEY_FILE`（这些不是密钥值；key 值放文件 `/etc/agent-bridge/model-gateway.key` 0600）。网关环境文件包含 `MODEL_REGISTRY`、`MODEL_GATEWAY_KEY_FILE`、`OPENBAO_ADDR`、`OPENBAO_TOKEN_FILE`（可先复用控制面令牌文件，后续按 secrets 设计发独立只读令牌）。
- `agent-model-gateway.service` 设置 `StateDirectory=agent-model-gateway`（可写 `/var/lib/agent-model-gateway`）；需要请求日志时把 `MODEL_GATEWAY_REQUEST_LOG` 配到该目录下（例如 `.../requests.jsonl`），其它路径由部署方保证可写。Control Plane 的 `MODEL_GATEWAY_REQUEST_LOG` 配同一路径。
- `.env.example` 与 `deploy/hal/model-gateway.env.example` 用通用占位给出 `MODEL_GATEWAY_REQUEST_LOG`、`TOKENSAPI_LOGS_BASE_URL`、`TOKENSAPI_ACCESS_TOKEN_FILE`、`TOKENSAPI_USER_ID`；不写个人部署值或密钥。
- 版本号：改动 Control Plane、协议、Bridge 运行时代码，按 `AGENTS.md` 同时 bump 根 `package.json` 和 `apps/bridge/package.json`（Bridge 运行时代码变了，车队需要自更新）。新增独立网关单元不改变 control-center 前端；部署后按流程验证 Control Plane 与 Bridge 版本/注册。
- 本次会话级观测：DB 迁移 + Control Plane + 前端 → bump 根 `package.json`；Pi 扩展是 Bridge 运行时 → bump `apps/bridge/package.json`；`apps/model-gateway` 有独立版本号 → bump 自己的 package.json；不改 DSH 插件版本。
- 不改 Windows DSH 插件、不改 Matrix connector、不改 Grok 配置。

## 10. 测试与验收

开发在独立分支/worktree 进行，不直接改 HAL 上的真实用户配置做测试；配置应用测试用临时 `CODEX_HOME`、`CLAUDE_HOME`、`PI_CODING_AGENT_DIR`。按 `AGENTS.md`：HAL 上 root 不要跑完整 `pnpm test`，只跑相关单测文件；全量测试可在 dev-wsl 跑或按需单文件。

### 10.1 单元测试

- `packages/model-registry`：schema 校验；候选解析（精确路由、`provider/model`、defaults、未知模型）；非法配置不改上一版；revision 稳定。
- 网关：可重试分类只看状态码（408/429/5xx/520-524/529，400/404 含“无可用渠道”等文案也不重试）；冷却递增/上限/Retry-After/成功重置/全冷却 fail-open/触发 request id 与跳过记录；错误形状（OpenAI vs Anthropic）；鉴权（Bearer、x-api-key、缺 key、错 key）；`/v1/models`；请求体 model 改写保留其他字段；header 透传与过滤（含 `x-agent-bridge-*` 剥离）。
- 会话级观测：fallback/cooldown 只看 HTTP 状态（400 + 不重试关键字不 fallback）；传输失败/超时不 fallback 不冷却并合成 502/504；`X-Oneapi-Request-Id` 捕获；归属头解析优先级与 `x-agent-bridge-*` 剥离；JSONL 元数据记录（不含 body/key）与流式完成/中断后的单行记录；cooldown 触发 id 与被跳过记录；Pi 扩展有/无 `AGENT_BRIDGE_SESSION_ID`；Control Plane tail（轮转/截断/幂等/坏行/重启游标）、native id 映射、TokensAPI mock（消费/错误/找不到/重试/分页）、`model-usage` API 与 Control Center 诚实展示状态。
- 配置应用：三端 merger/patch 的 fixture 测试（保持注释/无关字段、BOM/CRLF、已有 profile、已有 env 字段、models.json 其他 provider 保留、缺文件创建、非法文件不写、权限/备份、幂等、还原恢复原值并保留后续无关改动、Windows rename 重试可单测模拟）；状态文件不含 key。
- 协议解析：新消息类型 round-trip；旧 Bridge 不声明 feature 时不发送。

### 10.2 网关集成（真实 HTTP）

写一个假上游脚本/测试 fixture，能按模型返回：

- 正常 SSE 流（Responses / Messages / Chat 各自事件形状，包括 tool call、reasoning 字段），校验客户端收到的字节/事件与直接请求上游一致（除被改写的 model 外），且可正常收到结束事件。
- 可配置失败：某个模型前 N 次返回 429/503/连接断开/超时，确认网关按路由顺序换模型重试并成功；确认失败候选进入冷却，下一个请求直接跳过它；冷却期间全部失败时最后错误返回客户端；响应已发出后上游断开不重试且客户端收到流中断。
- 慢流/大响应/客户端提前断开：无悬挂 socket，无未清理定时器。
- 非流式和 `/v1/messages/count_tokens` 同样走路由/重试。
- 鉴权失败和未知模型错误格式正确。

### 10.3 并发/性能验收

新增可重复运行的压测脚本（例如 `scripts/model-gateway-loadtest.mjs`），连接假上游（本地，返回固定大小 SSE 流）测网关：

- 场景：并发 100 和 500，分别测流式 SSE（固定若干事件/字节）与非流式；每个请求带随机模型/固定路由；持续若干轮，统计成功数、错误数、吞吐（req/s、MB/s）、延迟 p50/p95/p99、网关进程 RSS、Node event loop lag（脚本可调网关 `/health` 或从网关日志/`process.memoryUsage`/`monitorEventLoopDelay` 暴露到日志或测试进程收集）。
- 验收标准：0 个意外 5xx/超时/连接重置；全部响应完整收到；500 并发下网关 RSS 峰值在配置的 `MemoryMax`（512M）以内且压测结束后可回落；event loop lag p99 不持续飙高（目标 <100ms，需在同一台 HAL 上记录实际数据）；无 socket/handle 泄漏（压测后连接数回落）。
- 记录压测命令和结果到验收报告；若 HAL 当前负载导致波动，也记录并对比基线。

### 10.4 端到端验收（部署后）

1. 配置 HAL 的路由表、网关 key、网关环境文件后部署；确认 `agent-model-gateway.service` active、`/health` 200，Control Plane 与 HAL Bridge 版本正确，车队自更新正常。
2. 用 `curl` 通过网关分别调用 `/v1/responses`、`/v1/messages`、`/v1/chat/completions`（小请求、不打印 key），确认主模型成功；用测试路由或临时停用主模型验证 fallback（不要把真实 key 打印到对话）。
3. 新开 Codex/Claude/Pi 会话，确认配置写入、备份存在、实际请求经由网关（网关日志记录 servedModel）；确认 HAL 上工作正常。覆盖至少一台其他 Bridge（如 dev-wsl）的配置下发与回报；Windows Codex Desktop 另行提示需要重启后生效（若授权/方便时验证）。
4. 把某 agent 从 registry `agents` 移除（或执行本地还原命令），确认配置还原、备份保留、agent 恢复直连原 provider；再改回确认重新应用。
5. 控制中心/session 页面无回归；旧 Bridge 不在线时不影响。

## 11. 实现顺序（给 qwen4）

1. `packages/model-registry` + 单测（先稳定 schema/解析/revision）。
2. `apps/model-gateway`（鉴权、路由/冷却、流式透传、`/v1/models`、日志、健康检查）+ 假上游集成测试 + 压测脚本。
3. `packages/protocol` 新消息类型；Control Plane registry 加载/推送/结果记录 + feature gate；Bridge `model-config` 模块（codex/claude/pi 写改还原 + CLI 还原）+ 运行时默认 provider 接入 + 单测。
4. 单元/集成/压测全部通过后，再接入部署单元与 deploy 脚本、版本号、文档索引；提交前检查 `git status`/diff 不包含个人配置、key、个人路径。实现分支与提交信息按仓库习惯；完成后回报改动文件、测试命令与结果、遗留问题。
