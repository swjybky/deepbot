# 跨账号共享 Bot · 阶段 A 验证记录

- 验证日期为 2026-11-29，时区为 `America/Los_Angeles`（PST）。运行 ID 为 `23927cb6ad59decf`。
- 主工作树基线为 `bef792c`，含阶段 A 和并行事项的未提交改动。验证源码指纹为 `5e65acb2dd12bfc3fe4cee1372f19ce2b9b444f026dd06556d8ef3387bbfff00`。
- 环境为 Linux Bubblewrap 单账号环回协调服务和真实 Node sidecar。回归在同一源码下实际运行两个账号的 DeepBotApp，使用确定性模型和记录答复的派活替身。
- 按方案 §3–8 验证邀请、附件、审批权限和生命周期。 [产品方案](../../../../references/proposals/bot-sharing/README.md) · [阶段 B 消息契约](../../../../references/features/bot-sharing.md)

## 可观察结果

| 操作 | 实际结果 | 证据 |
| --- | --- | --- |
| 单账号隔离实例调用五条 `share.*` 命令 | API 外层为 `API_REJECTED`，Agent 事件的 `code` 均为 `SINGLE_ACCOUNT_MODE`，提示以 `--single-account 0` 启动。撤销预演未写入 | [环境](artifacts/env.json) · [生成](artifacts/share-create.json) · [预览](artifacts/share-inspect.json) · [导入](artifacts/share-redeem.json) · [撤销](artifacts/share-revoke.json) · [名单](artifacts/share-list.json) · [预演](artifacts/revoke-plan.json) |
| 二账号兑换和重放 | 并发兑换只成功一次，预览保留邀请，旧链接被替换，连续五次密码校验失败作废，旧受邀设备被拦截 | [协调服务测试](../../../../packages/coordinator/tests/bot-sharing.test.ts) |
| 二账号对话 | 历史图片和消息引用的文本可经中继读取。两侧记录受邀作者，模型输入含说话人前缀。仅改动所有者卡片的私有正文时，受邀者仍可复用原窗口摘要 | [双账号测试](../../../../packages/coordinator/tests/bot-sharing-e2e.test.ts) |
| 受邀者审批和越权 | 真实后台事项收到受邀者的批准并回到运行态。子事项继承发起者。47 类转发命令及其他 Bot、线程和所有者卡片被拒；聊天「同意」没有消耗所有者卡片，Bot 的代答来源无法跨卡绑定 | [归属端判定](../../../../packages/agent/src/multihost/share-access.ts#L35) |
| 撤销与删除 | 控制帧和大帧在授权撤销后被丢弃。真实 sidecar 收到在线撤销，离线撤销在重连全量目录中生效，删除 Bot 返回 `bot_deleted` | [双账号测试](../../../../packages/coordinator/tests/bot-sharing-e2e.test.ts) |
| 实例日志 | 读回 Agent stderr 和快照。单账号实例的 Agent stderr 记录了测试环境未配置 T3 端口，分享结果由协议返回 | [Agent 日志](logs/agent.json) · [快照](artifacts/snapshot.json) |

## 改动文件

- 协调服务 `packages/coordinator/src/` 下的 `auth.ts`、`db.ts`、`leases.ts`、`server.ts`、`shares.ts`、`types.ts`。
- Agent `packages/agent/src/multihost/` 下的 `control-wire.ts`、`crypto.ts`、`device-session.ts`、`file-previews.ts`、`manager.ts`、`peer-directory.ts`、`preview-owner.ts`、`relay-client.ts`、`share-access.ts`、`share-link.ts`、`types.ts`、`window-digest.ts`。同时修改 `packages/agent/src/` 下的 `bot/tools.ts`、`main.ts`、`protocol.ts`、`runtime/app.ts`、`runtime/preview-cache.ts`、`wire.ts`、`work/ledger.ts`。
- 测试 `packages/coordinator/tests/bot-sharing.test.ts`、`bot-sharing-e2e.test.ts`。`packages/coordinator/tests/e2e-multihost.test.ts`、`packages/agent/tests/runtime.test.ts`、`apps/desktop/FixtureApp.tsx` 的旧消息构造按作者类型收窄。
- 验证工具 `tools/control/api-policy.mjs`、`checks.mjs`、`cli.mjs`、`cli.test.mjs`、`isolation.mjs`、`share-peer.mjs`、`worker.mjs`。
- 功能地图 `references/features/README.md` 和 `references/features/bot-sharing.md`。证据索引为 `test/README.md`。在 `test/patches-resolution.json` 的既有侧栏回复时间登记中补上发生上下文冲突的 `protocol.ts`。

## 实现约定与待验范围

- 协调服务用设备表的增量列持久化 `shareVersion`，旧记录缺省为 `0`。每次授权转发读取当前 SQLite 授权和租约。非迁移 Bot 用按设备区分的共享专用租约，两个设备的默认 `xiaocai` 可各自共享。
- 当前设备导入时校验 Bot 卡片签名与两把公钥，首次与中继目录对上后建立加密通道。迁移和已获授权账号的新设备根据当前权威租约接入。协调服务地址按登录 URL 归一化，同一服务器的不同登录地址会视作不同服务。
- 协调服务账号没有独立显示名字段。界面可用的 `ownerName`、`guestName` 由邮箱的 `@` 前部分派生。视频预览沿用临时文件，撤销时释放；聊天图片与图文预览用内存交付。
- 桌面共享弹窗、卡片和原生截图属于阶段 B。共享中途的实机迁移、实体 Android 升级、线上协调服务以及真实远端 T3/ACP 审批未验。

## 全量验收

`pnpm --silent verify check --run 23927cb6ad59decf` 退出码为 0，`ok: true`，18/18 项通过。关联功能地图、源码规则、历史补丁登记、Agent 与协调服务类型检查、桌面与 Android 检查均通过。 [全量检查 JSON](artifacts/check.json) · [退出码](artifacts/check-exit.txt)

| 测试 | 通过数 | 证据 |
| --- | --- | --- |
| Agent | 211/211 | [摘要](logs/agent-test-summary.json) |
| 协调服务（含两账号端到端） | 20/20 | [日志](logs/coordinator-test.json) |
| 桌面 NSH | 151/151 | [检查结果](artifacts/check.json) |
| Android Node / NSH | 39/39、10/10 | [检查结果](artifacts/check.json) |
| verify 控制台 | 24/24 | [日志](logs/control-test.json) |

同源码的前一次全量执行在汇总输出前以 143 退出。上述记录来自独立进程中的完整复验。`evidence report` 为 `incomplete`，缺 `ui:native` 和 `visual-review`。本阶段用协议接口与两账号后端回归验收。测试实例已停止，证据已归档，隔离数据已清理。 [证据报告](artifacts/evidence-report.json) · [协议片段](logs/protocol-share-list.json) · [隔离清理结果](artifacts/data-cleanup.json)
