# 设计：密钥统一存放（OpenBao）

状态（2026-10-31）：OpenBao 2.7.2 已部署（HAL，`127.0.0.1:8200`，static seal 自动解封，文件审计）；Control Plane 0.7.45 起读取，0.7.46 起对会话事件和 notice 脱敏。各服务的 `.env` 还未迁移。与 [tool-hub-design.zh.md](tool-hub-design.zh.md) 配合：工具库和定时任务需要的密钥都从这里取。

## 1. 决定（clown 2026-10-31）

- 用 **OpenBao**（OpenSSF 托管的 Vault 开源分支，MPL 2.0）统一存放机器用的密钥，替代散在各处的明文 `.env`。
- **不新建 agent 用户，也不做进程沙箱**：agent 照旧以 root 运行。约束靠两层：工具规则拦下对密钥位置的直接读取，agent 写的脚本和命令走自动审核（tool-hub §3）。
- 已知边界：root 下的 agent 理论上能绕过规则读到密钥。这里接受这个风险，靠审核、审计和“agent 平时用不到密钥值”把它压低。

## 2. 结构

```text
OpenBao（HAL，127.0.0.1，文件存储，自动解封）
  ├─ Control Plane：工具代理和定时任务按名字取密钥，注入上游调用；agent 只看到工具，看不到值
  ├─ 各服务（call-bridge、uctw-gateway、Matrix 连接器……）：启动时用自己的令牌取自己那几个
  └─ 技能脚本：经 Control Plane 的取值接口按名字取（需要审批），或由定时任务注入环境变量
```

- 每个使用方一个令牌，策略只放行它要的路径（`kv/<使用方>/*` 加共享的 `kv/shared/<名字>`）。
- 审计日志开启：谁在什么时候读了哪个密钥。
- 登记：私有仓库 `agent-skills/secrets/inventory.yaml` 只记名字、用途、使用方、上次验证时间，不记值。
- 备份：OpenBao 数据目录随 HAL 现有备份；解封密钥另存一份离线。

## 3. agent 侧的约束

- **工具规则**（`deploy/claude-permissions.env` 与 Bridge 只读集合之外的分类器）：读写 OpenBao 数据目录、解封密钥、令牌文件、各服务环境文件、`/proc/*/environ`，以及 `env`/`printenv` 整体输出，一律交给人（tool-hub §3.1 硬边界的“秘密”一类）。
- **自动审核**：agent 写的脚本和命令（Bash、`python -c` 等）都过审核会话；审核材料里标出命中的敏感路径和可疑的编码、外发动作。
- **输出脱敏**：Control Plane 知道全部密钥值，写入会话历史、通知和记忆前，把出现的密钥原文替换成 `‹secret:名字›`。这挡不住 agent 拿到值，但能避免密钥留在对话记录、手机通知和中央记忆里。

## 4. 迁移顺序

1. 部署 OpenBao（单个二进制，systemd 单元，监听本机），启用 KV v2 和审计日志，自动解封。
2. Control Plane 接入：工具库、定时任务的 `secretRef` 改为从 OpenBao 取；先迁 MiMo、DeepSeek、HA、webhook 密钥。
3. 各服务逐个迁：服务启动时取密钥到内存，删除对应 `.env` 里的明文，每迁一个验证一次。
4. 清理：Hermes 两个 `.env` 等剩余明文，最后核对 inventory 与 OpenBao 一致。

## 5. 写入新密钥（2026-11-02）

密钥的值只经过终端或服务器上的文件，不经过任何 LLM 的上下文。

- **人录入自己的密钥**：在 HAL 终端执行 `scripts/secret-put.sh shared/<名字> <KEY>`，隐藏输入，不回显、不进 shell 历史。
- **agent 录入自己产生的密钥**（例如它为某个服务新建的令牌）：`<生成命令> | scripts/secret-put.sh shared/<名字> <KEY>`，值从管道进入，不打印。
- **搬运服务器上已有的值**：`scripts/secret-put.sh shared/<名字> <KEY> --from-env-file <文件> <原变量名>`。
- 不允许把密钥的值贴进对话或打印出来再写入。
- 脚本用 `secrets-writer` 令牌（`/etc/agent-bridge/openbao-secrets-writer.token`，0600）：只能在 `kv/shared/*` 下新建和更新（patch，不覆盖同路径的其他键），不能读值、不能删除、碰不到 `sys/`。输出只有路径、键名和长度。
- 写完在 agent-skills `secrets/inventory.yaml` 登记名字、用途和使用方。
- 根令牌和恢复密钥按 §7 用主人的口令封存，只在建策略、删密钥这类管理操作时用。

## 6. 令牌续期（2026-12-04）

服务令牌（`/etc/agent-bridge/openbao-*.token`）是周期令牌（`-period=768h`）：每次 `renew-self` 把剩余时间重置为一个周期，超过周期没续就永久失效，只能用根令牌重新签发。2026-12-02 两个令牌就这样过期，Control Plane 读不到任何密钥（摘要、审核模型、TokensAPI 工具全部 403，脱敏也失效）。

- `openbao-token-renew.timer` 每天运行 `deploy/hal/openbao-renew-tokens.sh`，对目录里每个 `openbao-*.token` 调 `auth/token/renew-self`（default 策略即允许），只输出文件名和新的 TTL。`deploy/hal/deploy.sh` 安装并启用它。
- 新增服务令牌照样放进该目录、命名为 `openbao-<使用方>.token`，就会被一起续期。
- 续期失败时单元以失败退出，`systemctl status openbao-token-renew` / `journalctl -u openbao-token-renew` 可查。
- 那次各处只是各自降级、写一条 warn，没人收到提醒。现在 `SecretStore` 一遇到 401/403（令牌被拒，不含 404）就向运营房间发一条 alert，令牌仍被拒时每 6 小时再发一次，恢复后发一条“已恢复”。

## 7. 根令牌封存与应急提取（2026-12-04）

要求（clown）：所有 AI 都停摆时，主人一条命令就能取出全部密钥，而且只有主人能取。agent 以 root 运行，机器上任何明文都挡不住它们，所以“只有主人”只能靠一个只有主人知道的口令。

- **封存**：`scripts/openbao-escrow.sh`（主人交互运行一次）把 `bao operator init` 的输出（根令牌和恢复密钥）用口令加密成 `escrow.json.gpg`（gpg 对称加密 AES256，不经 gpg-agent 缓存），解密核对一致后删除明文。
- **应急提取**：`ssh -t root@<主机> <仓库>/scripts/openbao-break-glass.sh`，输入口令，把 KV 里的全部密钥写成一个 0600 的 JSON 文件。不依赖任何 agent、Control Plane 或服务令牌，只需要 OpenBao 在运行。
- **日常管理不用根令牌**：`token-issuer` 策略只能经 `auth/token/roles/service-issuer` 签发带 `control-plane`/`secrets-writer` 策略的周期令牌（孤儿令牌，不能带 root，不能写策略、不能读密钥），令牌在 `/etc/agent-bridge/openbao-token-issuer.token`，随 §6 每日续期。新服务要新策略时才需要主人解封根令牌。
- 为什么不吊销根令牌：在静态封印下，OpenBao 2.x 默认关闭了用恢复密钥重新生成根令牌的未认证接口（`disable_unauthed_generate_root_endpoints`），吊销之后要改监听配置并重启才能拿回管理权限。封存一个永久有效的根令牌更简单，也满足“一条命令”。
