# 启动、数据与重连

## 1. 功能说明

桌面应用启动时，由 Rust 拉起 Node 后端（sidecar），两边通过 JSON-lines 通信：

1. 后端打开数据目录里的 SQLite，发出 `ready`，再发出第一份 `snapshot`。
2. 界面收到快照后才算「已连接」，这时可以发消息。
3. 之后每条写命令都带 `requestId`，后端用 `ack` 或 `error` 回应。
4. 状态变化通过快照或增量事件推送给界面。

后端退出后，界面显示「重连」按钮；重连时会重发没有确认的命令。同一个数据目录只允许一个后端写入。

## 2. 用户路径

1. 从正式入口启动：在仓库根目录执行 [start.sh](../../start.sh)，它会打开 [App.tsx](../../apps/desktop/App.tsx)，窗口为 1280×800，标题栏隐藏。
2. 连接期间，对话区显示「正在连接本机服务」，发送按钮不可用。
3. 收到快照后，侧栏出现 Bot。默认选中「小菜」，数据为空时后端会自动创建它。
4. 后端断开时，头部右上角出现「重连」按钮（`id:agent-reconnect`），同时弹出「本机服务已退出，请重新连接」之类的错误提示。点「重连」后，界面先发 `sync`，再重发还没收到确认的命令。
5. 「电脑」设置页和动态页里显示「本机服务已连接」或「未连接」。

本地 Apple Silicon 包双击 DMG，把 `DeepBot.app` 拖到同一窗口中的 `Applications`，再从「应用程序」打开。公开版按发布指南安装。应用从安装位置解析随包的 Node 和 Agent。 [本地 DMG 指南](../../docs/local-macos.md) · [发布指南](../../docs/release.md)

## 3. 前后端对应

- **覆盖** 接口 `sync`

| 层 | 位置 |
| --- | --- |
| 打包与发布 | [本地 macOS DMG 脚本](../../scripts/release/package-local-macos.py)核对镜像内容、版本、架构和签名。公开发布由 [GitHub 工作流](../../.github/workflows/release.yml)和[发布打包脚本](../../scripts/release/package.mjs)验证安装、Agent 协议与原生启动。 |
| 入口 | [start.sh](../../start.sh) → [App.tsx](../../apps/desktop/App.tsx) → [AppShell.tsx](../../apps/desktop/ui/AppShell.tsx)（调用 `connectAgent()`） |
| 传输 | `startAgent()` 负责启动、`sync` 和处理断线。待确认的命令以原始 JSON 行重发，并沿用初次提交的 `requestId`。 [services/agent.ts](../../apps/desktop/ui/services/agent.ts) · [Rust 宿主](../../apps/desktop/src/sidecar.rs)（专用异步 stdin 写入线程不阻塞 UI 线程） |
| 前端状态 | `runtime()` 提供只读快照，`requestStatus()` 查询请求状态，`command()` 提交协议命令；[state/history.ts](../../apps/desktop/ui/state/history.ts) 维护按 Bot 分页历史并在重连/前滚时校验连续性。[state/runtime.ts](../../apps/desktop/ui/state/runtime.ts) |
| 后端 | [main.ts](../../packages/agent/src/main.ts) 是 JSON-lines 入口（区分串行写队列与并发读通道）；[runtime/app.ts](../../packages/agent/src/runtime/app.ts) 负责启动、旧历史归档迁移、发出 `ready`、`publish()` 与 `thread.delta` 序号协调，以及按游标读取 `MessageArchivePageDoc`；[work/ledger.ts](../../packages/agent/src/work/ledger.ts) 对 `LedgerDoc` 在直接草稿变更时写 SQLite `'delta'` 修订（每 32 次增量或整表替换才写 `'base'` 检查点）；[runtime/data-directory.ts](../../packages/agent/src/runtime/data-directory.ts) 处理数据目录和 `agent.lock` 单写者锁 |
| 协议 | [protocol.ts](../../packages/agent/src/protocol.ts)：命令为 `Command`，事件为 `EventPayload`，包括 `ready`、`snapshot`、`message.history.loaded`、`message.image.loaded`、`thread.delta`、`work.updated`、`attention.opened`、`attention.resolved`、`ack`、`error`、`fatal`、`model.result` |
| 数据访问 | `storage/session.ts` 打开 SQLite，对上提供持久会话存储接口。Agent 运行时通过领域操作读写账本。 [storage/session.ts](../../packages/agent/src/storage/session.ts) |
| 数据 | 数据根由 `DEEPBOT_DATA_DIR` 指定，默认为 `~/.deepbot`；CLI 沙箱里是 `/data/agent`。具体内容：<br>`<根>/session.sqlite`：pi-durable 的表 `documents`、`conversations`、`entries`、`tasks` 等，`deepbot.ledger`（保留每会话近期 40 条消息）和 `deepbot.messages` 分页归档文档就存在这里<br>`<根>/chat-images/<sha256>`：本地图片不可变字节文件<br>`<根>/models.json`<br>`<根>/connectors.json`<br>`<根>/bots/<id>/workspace`<br>`<根>/shared`<br>`<根>/agent.lock` |

## 4. 用 verify CLI 怎么驱动

```bash
R=$(pnpm --silent verify env start | node -pe 'JSON.parse(require("fs").readFileSync(0)).runId')

pnpm --silent verify env status --run "$R"                    # ready、backendGeneration、sourceVersion、fresh
pnpm --silent verify api snapshot --run "$R"                  # 就是发一条 sync，数据在 result.event.snapshot
printf '{}' | pnpm --silent verify api call sync --run "$R"   # 等价写法
pnpm --silent verify logs read --source agent --tail 50 --run "$R"     # 后端 stderr
pnpm --silent verify logs read --source protocol --tail 50 --run "$R"  # 全部协议事件

# 重启后端，数据保留：先造数据，重启，再读回
printf '%s' '{"bot":{"id":"verify-bot","name":"验证 Bot"}}' | pnpm --silent verify api call bot.upsert --run "$R"
pnpm --silent verify env restart --scope all --run "$R"       # backendGeneration 会变
pnpm --silent verify api snapshot --run "$R"                  # verify-bot 仍在

# 后端停掉时的报错：AGENT_NOT_READY，退出码 3，nextAction 指向 env restart
pnpm --silent verify env stop --run "$R"
printf '{}' | pnpm --silent verify api call sync --run "$R"
pnpm --silent verify env restart --scope all --run "$R"

# 正式入口（Rust 宿主拉起 sidecar）：原生场景就是从 App.tsx 启动的
pnpm --silent verify ui run chat-send --target native --run "$R"

pnpm --silent verify env stop --run "$R"   # 用完停止实例。不再需要数据时，按验证技能「收尾」一步删除
```

## 5. 注意事项

- **CLI 实例和正式应用是两套数据。** CLI 的数据在 `/var/tmp/deepbot-control-<uid>/<runId>/data/`，在沙箱里的路径是 `/data/agent/...`。原生场景在沙箱的临时目录里创建独立数据库，场景结束后回收。
- **同一验收实例复用 runId。** 用 `pnpm --silent verify env start --run "$R"` 加载当前代码并沿用测试数据。共享 Cargo 缓存不按 `runId` 或工作区分割：同机同一系统用户的不同 worktree 和仓库副本也共用同一份。测原生与全量检查争用时，按[并发回归](../../skills/verify/SKILL.md#并发回归原生场景和全量检查)使用独立检查轮次。
- **一份数据目录只能有一个后端写入。** 有 `agent.lock` 时，第二个后端会拒绝启动。不要在 CLI 之外另起后端去读写实例数据。见[后端启动入口](../../packages/agent/src/main.ts)。
- **重连没法用 CLI 场景验证。** 在原生窗口里杀掉 sidecar、再点「重连」这一步，场景步骤做不到。重连逻辑由前端回归测试 [shell.test.tsx](../../apps/desktop/tests/shell.test.tsx) 中的 `projects real protocol state…` 等用例覆盖。
- **`env restart --scope ui` 不会重启后端**，`backendGeneration` 保持不变；`--scope all` 才会重启后端。改了 `packages/agent` 必须用 `all`。
- **`requestId` 去重。** 同一个 `requestId` 配不同内容会返回「requestId 已被其他内容使用」。配相同内容则直接确认，不会重复执行。CLI 每次都会生成新的 id。`Ledger.requests` 保留近期 512 条、`review:` 前缀及存活消息引用到的 `requestId`，避免数千条长会话下 `deepbot.ledger` 文档无上限膨胀。
- **升级协议与历史迁移**：由共享类型和[解码器](../../packages/agent/src/wire.ts)检查消息结构。旧库若在 `deepbot.ledger` 存有超过 40 条消息/会话，启动迁移先按同会话 `replyTo` 补齐 `replyText`，再按每页 40 条拆分存入 `deepbot.messages` 文档族；`sync` 带相同 `afterSeq` 时仅回 `ack`，不重发全量快照；断线重连后若离线新消息已完全顶出旧窗口，前端自动丢弃陈旧历史缓存避免缺页断层。
- **远端会话读取与重连**：归属端先校验 Bot 和 epoch、登记订阅，再取 BoardStore 的聊天投影与同一提交的 seq；该路径不重建全账本和事项集合，更早分页在同一次定向读取中访问归档。定向投影不可用时回退到账本读取。主动目录摘要从已发布快照或增量投影生成。支持 v1 的查看端重连按内容摘要确认窗口，不用全局 seq 判断存量是否相同。旧版不协商时继续整窗读取，既有 SQLite、归档与草稿不迁移；详见[同账号设备与远端 Bot](multi-machine.md)。
- **图片与会话库一起备份**：消息的图片元数据存于 `session.sqlite`，图片文件存于同一数据根的 `chat-images/`。旧消息没有图片字段，直接读取。图片发送先于事务提交完成校验、缩放与写盘，避免阻塞其他后台刷新；图片读取在 `main.ts` 走并发读通道，原生桌面经后端鉴权和文件头校验后可用 `file://` 读取并带 `data:` 回退。
- **后台空闲轮询抑制**：`pumpTask` 每次轮询先通过只读快照检查 `LiveDoc`、未处理队列与新条目，对话空闲且无状态变化时不触发整账本提交与快照广播；消息发送与前台状态投影优先发 `thread.delta`（可携带更新后的 `threadHistory`），避免因非对话账本记录规模大而回传整份快照。
- **GTK 输入清空边界**：Linux 原生端由 `vendor/nsh-platform-linux` 维护显式 `CommitBoundary` 与 `MountSink::handled` 屏障序号，在不削弱 `count` 过期保护的前提下协调异步 `InputValue("")` 清空与提交后连打；详见 [DEEPBOT-PATCH.md](../../vendor/nsh-platform-linux/DEEPBOT-PATCH.md)。
- **事项消息标题随快照恢复**。新交付和关联汇报的 `workTitle` 随消息持久化。新版界面读取旧字段时用同会话、同 Bot 的事项记录补出标题，无需重写 SQLite。缺少关联的历史消息按原正文显示。
- **「后台尚未加载此操作」**：前端把后端返回的「未知的协议命令」改写成「DeepBot 后台尚未加载此操作，请重启应用后重试」。出现这个提示，通常说明界面比后端新。
- **`start.sh` 和正式窗口不在 CLI 的覆盖范围内**。改了启动脚本，只能检查语法，并在报告里注明未实际启动。
