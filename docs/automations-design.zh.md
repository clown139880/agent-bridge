# 定时任务与 Webhook 设计稿

状态：已实现（2026-10-31）：notice 出站箱 0.7.42，推送到 App 0.7.43，定时任务、webhook、提案与确认 0.7.44。目标是替代 Hermes 的 cron 和 webhook，让 Agent Bridge 自己承担“无人发起”的工作。

本仓库是公开项目，这里只写通用机制。具体的任务定义、私人脚本和 Hermes 迁移清单放在私有的 agent-skills 仓库 `automations/` 下（见第 4 节）。

## 1. 三种任务形态

定时任务和 webhook 共用同一套形态：

| 形态 | 做什么 | 典型用途 |
| --- | --- | --- |
| notify | 零 LLM：把 webhook 请求体渲染成文字，或交给转换脚本，然后直接投递 | 出片回执、同步失败、家电提醒、Control Plane 自己的上线通知 |
| script | 跑脚本，stdout 就是消息 | 数据同步、经营报表、备份、服务巡检、定时提醒 |
| agent | 开一轮 agent，最后的回答就是消息；可先跑脚本，把输出注入 prompt | 日报和周报、新闻策展、冲突处理、产物接续处理 |

约定沿用 Hermes：输出为空或以 `[SILENT]` 开头时不投递，从 Hermes 迁来的 prompt 和脚本不用改。

## 2. 总体结构

```text
触发（schedule：cron 表达式 / 间隔；webhook：POST /hooks/<id>；event / stale：事件总线，见 event-routing.zh.md）
  -> 运行（notify 渲染 / script 执行 / agent 会话）
  -> 结果文本（[SILENT] 则结束）
  -> notice 出站箱（Control Plane SQLite）
  -> 连接器投递（Matrix 房间 / 线程），或 MQTT 业务消息
```

不新增进程。Control Plane 本来就常驻，新增一个 `automations` 模块（与 `conversations.ts` 同级），调度、执行和出站箱都在里面。Matrix 连接器只多做一件事：消费 notice 并投递。Bridge 运行时不变，不升 Bridge 版本，也不触发车队自更新。

## 3. notice 出站箱（第一块，独立有用）

这是所有主动消息的唯一出口。连接器现在只会回复 turn，第一步先补上它。

- 表 `notices`：`id, connector, room_id, thread_id, text, level, source, session_id?, event_id?, created_at, delivered_at?`。
- 写入方有三个：
  1. automations 模块；
  2. Control Plane 自己的生命周期通知；
  3. 外部脚本，经 `POST /api/v1/notices`，用自己的 `AGENT_TOKENS` token。
- 投递：`/api/v1/stream` 增加 `notice.created`。连接器用 `notice:<id>` 作 Matrix 事务 ID 发送（重放不重复），成功后 `PUT /api/v1/notices/:id {eventId}` 回执。启动时补投未送达的记录。
- 目标格式与记忆绑定一致：`matrix:!room:server`，可带 `#$threadRoot`。另有 `mqtt`，走现有 `message-publisher` 的 v1 业务消息。
- **回复能接上**：notice 如果来自某个 agent 会话，连接器投递后把以这条消息为根的线程绑定到该会话（`conversation_threads`）。在线程里回复，就接着那次运行继续。
- **主时间线有上下文**：用户常在主时间线直接回一句“要”。所以连接器在把用户消息发给房间主会话前，先附上该房间自主会话上一轮以来的 notice（最多 N 条，标注为“房间里新近的通知”），让主会话知道这句话回的是哪条通知。
- **Control Plane 生命周期通知**改发 `CONTROL_NOTICE_TARGET`，取代 `DOROTHY_WEBHOOK_URL`（它今天经 Hermes 的 webhook 合并、转发）。
  - 文字保持 `🟢 控制面已启动 · 版本 <v>` 和 `🔄 更新完成：…` 不变，部署确认依赖这两句。
  - 合并和限流在 TS 里实现。
  - 过渡期两条通路并存，确认无误后再删 `DOROTHY_WEBHOOK_URL`。

## 4. 任务定义：放在私有仓库

定义和脚本都是私人内容，不进本仓库。

- **位置**：Control Plane 读取 `AUTOMATIONS_DIR`，部署时指向 agent-skills checkout 的 `automations/`。目录结构 `<scope>/<id>/automation.yaml`，同目录放这个任务自己的脚本。`automations/` 与 `scopes/` 并列，技能扫描器不会把它当技能。
- **职责划分**：SQLite 只存运行时状态（下次运行、执行历史、待确认提案），定义本身以 Git 为准。
- **写入**：与技能库共用同一把锁（`AGENT_SKILLS_LOCK`）。确认后的提案由 Control Plane 写入 `automation.yaml`，加锁提交、异步推送（`AUTOMATION_PUSH=false` 关闭推送）。人工改动按 agent-skills README 加锁提交。Control Plane 每 15 秒检查文件是否变化，有变化就重新加载。

```yaml
# automations/<scope>/<id>/automation.yaml
title: 经营日报
trigger:                       # 二选一
  schedule: { cron: "20 9 * * *", tz: Asia/Shanghai, catchUp: once }   # 或 everyMinutes: 30
  # webhook: { secretRef: hook_report, template: "{emoji} {title}\n{detail}" }
script: { path: report.sh, cwd: /path/to/project, timeoutSec: 600, envFile: /path/outside/repo.env }  # 可选；相对路径相对本目录
agent:                         # 可选；省略 agent/model 时用部署默认值
  prompt: |
    ...
  target: pi@hal:/path         # 省略时按 scope 的 locations
  timeoutMin: 30
template: "{emoji} {title}"    # notify：用 webhook 请求体或脚本 JSON 输出填占位符
deliver: [app, matrix:!room:server] # 省略时为 app（推到手机）；[] 表示不投递
level: notice                  # 推到 App 时的提醒级别：silent | notice | alert
enabled: true
```

- 输出拼法：脚本 stdout 是 JSON 对象时，它的字段和 webhook 请求体一起填进 `template` 和 `agent.prompt` 的 `{占位符}`；否则 stdout 原样放在 prompt 顶部（`[脚本输出]`），没有 template 和 agent 时直接作为消息。
- `.py` 用 `python3`、`.sh` 用 `bash` 运行，其余直接执行；环境只有 `PATH/HOME/LANG/TZ`、`AUTOMATION_ID/AUTOMATION_RUN_ID` 和 `envFile` 的内容。
- 投递到房间时，agent 任务的 notice 带会话 id，线程回复接着那次会话；推到 App 的点开进会话。

- 部署默认值：`AUTOMATION_DEFAULT_AGENT=pi`，`AUTOMATION_DEFAULT_MODEL` 由部署填写（HAL 上为 deepseek-v4-flash）。代码里不写死某个模型。
- 执行历史 `automation_runs`：`id, automation, trigger_at, started_at, finished_at, status (ok|silent|failed|skipped|missed), session_id?, output (≤64 KiB), error`。
- 定时任务为一次运行开的会话（`automation_runs.session_id`）在控制中心的会话列表里默认隐藏（`GET /api/v1/sessions?automations=false`，会话带 `automation: <任务 id>`），在任务页“最近运行”里打开；列表菜单里可以切换成显示。DSH 侧边栏同样不列。你在这个会话里又发了消息（`lastPromptAt` 比创建晚 2 分钟以上，0.7.112），它就不再算定时任务的会话：重新出现在两边的列表里，也不再带 `automation`，回合结果照常推送。
- 投递出去的结果开头带一行 `⏱ 定时任务 · <标题>`（0.7.115），说明这条消息来自哪个任务：agent 的回复和脚本的原样输出都加；用模板写好的消息、会话唤醒的提醒（本身以 `⏰ <标题>` 开头）和失败告警不加。

## 5. 执行语义

**调度**

- 单个定时器，指向最近一次到期时间，不按秒轮询。
- Control Plane 重启后：错过的触发若在宽限期内（默认 1 小时）且设了 `catchUp: once`，补跑一次；否则记为 `missed`，不补。
- 同一任务上一次还在运行时，本次记为 `skipped`，不并发。

**script**

- 只在 Control Plane 所在机器执行，不经 shell，不接受参数拼接。
- 允许的脚本只有两处：任务自己的目录里的，以及 `AUTOMATION_SCRIPT_ROOTS` 白名单根目录之内的（例如项目仓库自带的报表脚本）。
- webhook 请求体（JSON）从 stdin 传入；环境变量只给最小集，外加 `AUTOMATION_ID`、`AUTOMATION_RUN_ID`。
- stdout 截到 64 KiB；默认超时 10 分钟。
- 退出码非 0：记为 `failed`，并投递失败通知（含 stderr 尾部）。agent 型任务此时不再启动 agent。
- 在别的机器跑脚本暂不做。真有需要时，再做成 Bridge action，届时才涉及 Bridge 版本。

**agent**

- 每次运行新开一个会话，复用 `/api/v1` 建会话的同一路径：按 `scope` 注入记忆，标题 `⏰ <title> · <日期时间>`。prompt 等于脚本输出（若有，放在顶部，标明“脚本输出”）加 `agent.prompt`。
- 以 `turn.completed` 为结束信号，取最后一条助手消息作为结果。`turn.failed` 或超时就中断，并发失败通知。
- 无人值守时如果出现审批，照常进入现有 pending 流（Control Center、ntfy）；超过 15 分钟没人答，就按失败处理，通知里写明卡在哪个审批。所以迁移 agent 型任务时，要在权限规则里预先放行它要用的工具。
- 不同运行之间的连续性（去重账本、偏好）靠记忆作用域和项目文件，不复用会话。

## 6. Webhook 入口

> 2026-11-03 起，新来源改用事件入口 `POST /events/<source>` 加 `event` 触发（[事件总线与 Bridge 订阅](event-routing.zh.md)）：webhook 进来的一律是事件，和直发 MQTT 效果相同。下面的 `/hooks/<id>` 照旧可用，碰到时再迁移。

- 路由：`POST /hooks/<id>`，挂在 Control Plane 现有的 Hono 入口上，暴露范围与 Control Plane 相同。`POST /webhooks/<id>` 是同一入口的别名，和 Hermes 的路径一致，迁移来的调用方只需改主机和端口。
- 鉴权（可选）：定义里写了 `secretRef` 才校验签名；不写就是开放的 hook，任何能访问 Control Plane 的请求都能触发它定义的那次运行（clown 2026-10-31：本机和局域网回调不需要密钥）。写了 `secretRef` 时，密钥先从 OpenBao `shared/webhooks` 找，再找 `AUTOMATION_SECRETS_FILE`。
- 原来的说明：每个 hook 一个 HMAC secret，由 `secretRef` 从部署的 secret 文件读取，不进仓库、不进库、不进日志。
  - 接受 GitHub 风格的 `X-Hub-Signature-256: sha256=<hex>`，与 Control Plane 现有的 `webhook.ts` 相同。
  - 也接受 GitLab 风格的 `X-Gitlab-Token: <secret>`（ComfyUI 机器的回调用它），以及 Hermes 通用 HMAC：`X-Webhook-Signature`（只签请求体）和 `X-Webhook-Signature-V2` + `X-Webhook-Timestamp`（签 `<ts>.<body>`，±5 分钟）。
- 先校验长度上限（1 MB）和签名，再读请求体。立即返回 `202 {runId}`，运行异步进行。
- 去重：有投递 ID 头时按它去重，否则按 body 哈希，10 分钟窗口。
- 别名与查询参数（0.7.48）：`webhook.aliases` 列出也指向这个任务的旧名字，可带固定参数（`comfy-chain?continue=1`）。请求的查询参数以 `query` 并入请求体；`agent.when`（如 `{query.continue}`）渲染为空、`0`、`false` 时不唤醒 agent，按通知型投递。是否接续处理因此由派任务时写的回调地址决定。
- 模板：`{a.b}` 取 JSON 路径，缺失的字段渲染为空。也可以不用模板，改用 `script` 转换，stdout 即消息。

## 7. 管理与确认

**原则：新建任务、以及改动任务做什么，都要人确认后才生效。**

“做什么”指触发、脚本、prompt、目标和投递。暂停、恢复和手动运行一个已确认的任务不需要确认。删除也要确认，与全局规则一致。

- **提案**：agent 经 `/mcp/bridge` 的 `automation_propose`（新建、修改或删除）只生成一条提案，存在 SQLite 的 `automation_proposals`。此时不写文件，也不调度。
  - Control Plane 推一条 alert 级 notice 到运维目标（`CONTROL_NOTICE_TARGET`，默认 App），提示去控制中心首页确认。
  - 控制中心首页列出待确认的提案（完整定义和当前定义），以及所有任务的下次运行、上次结果，可手动运行和暂停。
  - 提案 7 天未确认就过期。
- **确认**：只有人能确认：`POST /api/v1/automations/proposals/:id/decision` 只接受 `control:*` 身份（控制中心、人的 Control API token）。Matrix 不再承担确认（通知改走 App）。

  确认接口不在 `/mcp/bridge` 上，agent token 调用会被拒绝。所以 agent（包括驱动别人会话的 agent）没法替人确认，这和普通工具审批不同。确认后 Control Plane 才写入 `automation.yaml`、提交并开始调度。
- **只读与免确认操作**：`automation_list`、`automation_runs` 只读，在 HAL 上放行；`automation_pause`、`automation_run` 照常走工具审批。
- **人直接改**：在 Control Center 新建或修改，或者人工加锁提交到仓库，本身就是人的操作，不再二次确认。
- **REST**：`GET /api/v1/automations`、`GET …/:id`（定义和最近运行）、`GET …/:id/runs`、`POST …/:id/run|pause|resume`、`GET|POST /api/v1/automations/proposals`、`POST …/proposals/:id/decision`。
- **MCP**（`/mcp/bridge`）：`automation_list`、`automation_runs`、`automation_propose`、`automation_run`、`automation_pause`。

**部署配置**（Control Plane 环境）：`AUTOMATIONS_DIR`（未设置则整个模块关闭）、`AUTOMATION_SCRIPT_ROOTS`（冒号分隔）、`AUTOMATION_SECRETS_FILE`（`secretRef=值`，0600，仓库外）、`AUTOMATION_DEFAULT_AGENT`（默认 pi）、`AUTOMATION_DEFAULT_MODEL`（不设则用 agent 自己的默认模型）、`AUTOMATION_PUSH`。

## 8. 从 Hermes 迁移

- 逐项切换，不做双跑：在 Bridge 启用一项的同时，在 Hermes 暂停同一项，避免重复消息。
- 每项先在私有仓库写好定义，经人确认后启用。先跑一次 `POST …/:id/run`，看到投递结果，再暂停 Hermes 的对应项。
- webhook 调用方要改 URL 和 secret。迁移前逐个找到调用方，确认它用的签名请求头。
- 依赖 Hermes 专有工具的任务（Hermes 插件工具、`session_search` 等）要先有等价的 MCP 或改造，再迁。
- 具体清单见私有仓库 `agent-skills/automations/hermes-migration.md`。

## 9. 分期

1. **notice 出站箱**：`POST /api/v1/notices`、连接器投递与回执、主时间线通知上下文，Control Plane 生命周期通知改走内部 notice。Control Plane 升根版本；连接器升自己的版本，并单独部署。
2. **schedule + script + notify**：读取 `AUTOMATIONS_DIR`、调度器、脚本执行、执行历史。迁移脚本型任务。
3. **webhook 入口 + agent 运行**：`/hooks/<id>`、agent 会话、线程绑定、超时和审批失败。
4. **提案与确认**：MCP 工具、Matrix ✅ 确认、Control Center 页面。在这一期上线前，任务只由人直接提交到私有仓库。

每期都只改 Control Plane 和连接器，不改 `apps/bridge`、`packages/protocol`、`deploy/windows-native`，Bridge 版本不动。

## 10. 已定

- 发送身份：投递都以连接器的 Matrix 账号发出。多身份另议。
- agent 型任务默认 pi + deepseek-v4-flash（部署配置）。
- 定义和私人脚本放 agent-skills 仓库的 `automations/`。
- agent 创建或修改任务必须经人确认。

## 控制中心页面（0.7.66）

`/control/automations` 列出所有任务，按要你做什么排序：
1. 要处理：定义有误，或最近一次运行失败、错过，直接显示原因；
2. 接下来：按下次运行时间；
3. webhook 触发；
4. 已暂停或未启用（折叠）。

首页只留一行入口（“定时任务 · N 个 · M 个要处理”）和待确认的提案。点进任务看详情：最近 30 次运行（失败的默认展开，显示错误、输出和 agent 会话链接），可以立即运行、暂停、编辑、删除。

编辑和删除是人直接改：`POST /api/v1/automations/{id}/edit {yaml}`、`POST /api/v1/automations/{id}/delete`，只接受人的 token。走的是和确认提案同一条路径（校验、写入 agent-skills、加锁提交），只是不再等确认，也不发提案通知。agent 仍然只能用 `automation_propose` 提案。

### 发往和电话（0.7.68）

- 任务页有“发往”勾选：App 推送、绑定了作用域的聊天房间（按作用域名称显示，`GET /api/v1/notice-targets`）、call-bridge 能打的人。保存只改 `deliver`（`POST /api/v1/automations/{id}/deliver {deliver}`），定义的其余部分不动，同样写入 agent-skills 并提交。都不勾等于只发 App。
- 新的投递目标 `call:<别名>`（HAL 上只有 `call:clown`：call-bridge 用 megumi 的账号，从 megumi 和你的 DM 打来，开场白“你好，我是惠，有一条通知”）：Control Plane 每 5 秒取一次未送出的电话 notice，用工具库的 `call-bridge.call_place`（`mode: notify`，不等接听）打给这个人，读出通知正文（去掉 Markdown 和链接，最多 300 字）。可拨的别名取自 call-bridge 工具定义里 `to` 的取值。打不通重试 3 次后放弃，并给你发一条提醒；生成超过 30 分钟还没打出去的不再打。

## 唤回会话、推到房间、一次性任务、自动审核（0.7.70）

clown 2026-11-02 定下两类场景：

- **唤回**：会话自己约定“到点叫我”，它有完整上下文，到点只需要一句它留给自己的备注，不写 prompt。
- **推到房间**：外部系统通过 webhook 推消息进房间，需要 agent 时交给房间**当前**的会话。

新增：

- **`trigger.at`**：只跑一次，比如 `"2026-11-06 14:00"`，默认上海时间，可用 `trigger.tz`。到点后不论运行、跳过还是错过，都不再有下次，任务页标“已完成”，折叠在最下面。
- **`session: {id, note}`**：到点给这个会话发一轮“[约定的时间到了 · 标题] <note>”。会话正忙就补充进当前 turn（`delivery: auto`）；会话不在内存里，就按恢复逻辑复活。
  - 机器离线、会话已删：这次记失败，不补发。
  - `deliver` 默认为空。写了就在发起这一轮时同时投递“⏰ 标题 + note”，会话那边跑不跑都会到（比如 GQX 没开机也能收到 App 提醒）。
  - 会话跑完后，照常有完成通知；会话绑在房间上时，回复出现在房间里。
- **`room: {to, text?, agent?}`**：先把 `text`（默认用脚本输出或 webhook 模板）发到房间。`agent` 渲染为真时，再把同样内容以“[系统消息 · 标题]”交给房间（或线程）当前绑定的会话，正忙就补充进当前 turn。
  - 房间还没有会话时，按房间的作用域开一个并绑定，Matrix 连接器会发现这个新绑定并转发回复。
  - 这类任务可以并发跑，一批 webhook 同时到达也不会被“上一次尚未结束”跳过。
  - 天鹅绒之馆的回调已改成这种方式：需要接续处理的回执（`?continue=1`）交给房间当前的会话，不再新开会话。
- **`session: self` / `room: {to: self}`**：用 `automation_propose` 提案时用来指提案的会话自己，或它所在的房间。
  - Control Plane 从调用本身认出是哪个会话：agent token 带着机器名，在这台机器的会话里找 30 秒内正在调用这个工具的那一个，只认唯一匹配，最多等 1 秒。
  - 这样 Codex 这种拿不到自己 session id 的会话也能用。`turn`、`create` 没传 `from_session_id` 时也用这种方式补上，对方因此可以 `reply`。
- **提案先过审核员**：和工具审批、记忆写入是同一个审核员。
  - 放行就立即写入并生效，不通知任何人。
  - 审核员拿不准或建议拒绝时，提案交给人，卡片上附上审核员的理由。
  - 人在控制中心里直接编辑或删除，不经审核。

执行方式现在一共五种：notify、script、agent（新会话）、session（唤回会话）、room（推到房间）。

### webhook 的创建流程（0.7.71）

agent 自己就能从头做完，不需要人：

1. 用 `automation_propose` 提案，写 `trigger: {webhook: {}}` 和 `room: {to: self, text: "{text}", agent: "{agent}"}`。`self` 由 Control Plane 认出发起提案的会话所在的房间。
2. 审核员放行后立即生效。返回结果里带上 `hooks`，即这个任务的调用地址：本机地址，再加上部署配置的 `AUTOMATION_HOOK_BASES`（比如局域网地址），每个别名一条。
3. agent 把推送方接到这个地址，然后自己用 curl 试发一条确认效果。本机和局域网的调用不需要密钥。

任务页也显示 webhook 地址和一行可直接复制的 curl，还能填一段示例 JSON “试发一条”（就是带请求体的立即运行）。外网入口暂不提供。

