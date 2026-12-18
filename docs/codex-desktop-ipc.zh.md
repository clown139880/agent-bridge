# Windows Codex Desktop 会话控制

从 0.7.22 起，原生 Windows 默认开启 `CODEX_DESKTOP_IPC`。Bridge 先查询桌面会话的所有者；桌面持有的会话通过 `codex-ipc` 命名管道发送追加、steer、中断和审批/问题回答，不再用第二个 App Server 的 `thread/resume` 争抢 writer。快照与增量补丁转换为原有 Bridge 事件。非 Windows 和独立 CLI 会话保留 App Server 路径。

新建会话通过桌面的 App Tools 管道调用 `create_thread`。需要桌面已运行、当前工作区已加入桌面项目、该工作区有一个可用的桌面会话作为调用上下文；缺少上下文或项目时使用独立 App Server 创建。没有 prompt/附件的空会话也使用独立 App Server。项目记忆以首轮上下文提供，桌面接口不接受独立的 developerInstructions。所有实际发送仍检查 `BRIDGE_ALLOWED_ROOTS`。

## 图片和文件

- Control Center 支持最多 8 个附件、每个最多 15 MB：PNG/JPEG/WebP/GIF、PDF、文本/Markdown/CSV/JSON、ZIP、Office 文档和无 MIME 的普通文件。
- 已有会话的图片以原生 image 输入传递，追加和 steer 都保留图片。
- 其他文件经认证从控制面下载，按内容 SHA-256 保存到用户目录 `.cache/agent-bridge/attachments`，由模型工具读取。文件格式能否解析取决于模型可用工具；上传 ZIP 不自动解压或执行。
- 桌面新建接口只接受文本，因此首轮所有附件先保存为本地文件，提示模型使用文件/图片工具读取；后续图片使用原生输入。受限工具环境下，本地文件读取可能需要用户批准。
- 缓存不自动清理，以免破坏等待执行的轮次；确认相关会话不再需要附件后可手动清理。此功能不改动 DSH 插件的附件选择器，也不扩展其他 agent 的文件格式能力。

## 断线与兼容性

0.7.24 起，允许目录中的仓库所注册的 linked worktree 也可使用。Bridge 验证 `.git` 指针、主仓库的 `worktrees` 注册目录和反向 `gitdir` 指针；不会整体放行 `.codex/worktrees`。桌面会话切换到 worktree 后，以桌面快照中的实际路径校验和更新发现信息。

已由本进程识别为桌面所有的会话，桌面断线后保持归属，不自动切换 writer。快照版本不兼容或缺少快照时拒绝发送。补丁序号不连续会重新订阅完整快照。写入后断线/超时报告 `desktop_outcome_unknown`，禁止自动重发；先查看会话，确认结果后再决定下一步。桌面会话删除暂需在 Codex Desktop 中操作。

**Codex Desktop 26.1117 起不再提供 `codex-ipc`，本路由失效**：桌面已打开的会话回退到 App Server 后报 `already has an active writer`。现状、上游 issue 和同类项目见 [codex-desktop-ipc-community.zh.md](codex-desktop-ipc-community.zh.md)。

这是桌面的内部 IPC 协议，当前验证版本为 Windows Codex 26.1021.3705.0，快照版本 11。桌面升级后应验证兼容性；`CODEX_DESKTOP_IPC=false` 可关闭此路由，但旧 App Server 仍无法写入桌面持有的会话。

## 共享桌面 App Server（0.7.117 起，替代 `codex-ipc`）

`CODEX_DESKTOP_SHARED=true` 时 Bridge 不再自建 App Server，也不走 `codex-ipc`，直接驱动桌面自己的 App Server，所以同一时间只有一个 writer，桌面和 Bridge 都能操作同一批会话。

- 安装：在 Bridge 的 `current` 发布目录下运行 `deploy/windows-native/install-codex-desktop-launcher.ps1`。它编译 `codex-desktop-launcher.cs`，生成 `%LOCALAPPDATA%\agent-bridge\codex-desktop\codex.exe`，把用户变量 `CODEX_CLI_PATH` 指向它，并在 `bridge.env` 写入 `CODEX_DESKTOP_SHARED=true`。如果 `CODEX_CLI_PATH` 已被其他程序设置，脚本不会覆盖，除非加 `-Force`；原值会保存下来，供卸载时恢复。装好后重启 Codex Desktop 一次，再重启 Bridge。
- 运行：桌面通过 `codex.exe` 小程序启动 `apps/bridge/dist/codex-desktop-launcher.js`。launcher 以与原来完全相同的参数和 stdio 启动桌面自带的 `codex.exe`。
  - 桌面的流量原样转发。
  - Bridge 经 `127.0.0.1` 随机端口加随机 Bearer token 的 WebSocket 接入同一条连接。endpoint 写在 `<CODEX_HOME>\agent-bridge\desktop-endpoint.json`；不放 AppData，因为 MSIX 会把包内进程写入 AppData 的文件虚拟化。
  - Bridge 的请求 id 改写为 `agent-bridge:<n>`，响应只回到 Bridge。
  - 通知和审批/问题请求同时发给两端，先答者生效，迟到的回答丢弃。
  - Bridge 的 `initialize` 用桌面握手的结果在本地回答。
- 透传：首行不是 Codex Desktop `initialize` 的调用（Computer Use、node_repl 等继承了 `CODEX_CLI_PATH` 的子进程），以及非 stdio App Server 的命令，都原样交给自带 CLI。子进程环境中的 `CODEX_CLI_PATH` 已指回自带 CLI。
- 降级：Node 或 launcher 脚本缺失时，小程序直接运行桌面自带的 `codex.exe`，桌面不受影响。桌面关闭期间 Bridge 每隔 `BRIDGE_RECONNECT_MS` 重读 endpoint，桌面再次启动后自动接上。
- 日志：`<CODEX_HOME>\agent-bridge\launcher.log`，不记录 token。
- 卸载：运行 `uninstall-codex-desktop-launcher.ps1`。它只在 `CODEX_CLI_PATH` 仍指向 launcher 时才恢复原值，并清理 Codex 抄写进 `config.toml` MCP env 里的 launcher 路径（先备份），同时去掉 `CODEX_DESKTOP_SHARED`。

`tests/codex-desktop-host.test.ts` 覆盖参数分类、桌面识别、自带 CLI 定位、endpoint 归属，以及 id 路由和审批先答者生效。

## 验证

`tests/desktop-ipc.test.ts` 覆盖分片帧、断线不重发、帧大小限制、补丁、图片/steer/中断、审批及问题回答、快照重同步和附件路径。配合 Codex/Control Center/API 回归测试。真实桌面验证包括同一会话识别左右色块图片、读取文本附件、新建首轮附件、继续同一会话；完整适配器在不可连接的 App Server 地址下仍成功新建和追加。
