# 跨账号共享 Bot

## 1. 功能说明

同一协调服务上的两个账号可以共享 Bot。Bot 在归属电脑上处理消息。受邀者可阅读历史、发送文字和图片、预览已授权的聊天附件、答复自己发起的提问和审批，以及只读查看这个 Bot 的动态、资料库、配置。左上角运行概览随所有者的执行状态更新，完成未看由受邀者的桌面计算。部署协调服务时使用 `--single-account 0`。 [初始产品方案](../proposals/bot-sharing/README.md)

## 2. 用户路径

1. 所有者在归属电脑右键 Bot，选「分享 Bot…」→「生成链接」→「复制」。链接有效期为五分钟，一个 Bot 同时只有一个待兑换邀请。
2. 受邀者登录同一协调服务，从「＋ → 导入 Bot」粘贴链接。预览显示头像、名字、分享者、归属电脑在线状态、使用边界和剩余时长。点「导入」打开共享单聊。未登录时，「去登录」打开「设置 → 电脑」。Android 登录受邀账号后，首页自动出现已经导入的 Bot，点开同一会话即可使用。 [Android](android.md)
3. 聊天保留分享前历史和图片。自己的消息靠右，另一位参与者靠左并带名字。点顶部 Bot 胶囊可看分享者、归属电脑和「动态 / 资料库 / 配置」。动态展示正在执行和已结束的事项，打开事项可读目标、验收标准、实时进展和结果。资料库可读长期记忆和文字产物。配置可看名字、人设、模型显示名、并发上限和规矩名称。
4. 点左上角运行概览中的共享 Bot，右栏打开「正在执行」或「已完成」对应列表。读到完成详情或聊天中实际看到交付消息后，受邀者的未看计数减少。 [运行概览](bot-work-overview.md)
5. 受邀者可答自己发起的事项。其它审批显示处理状态。所有者可答全部卡片，受邀者答复后显示署名。归属电脑离线时，已加载的聊天可只读查看，详情在归属电脑恢复在线后读取。
6. 所有者从「分享 Bot… → 已分享给 → 停止分享」撤销，受邀者从右键菜单退出共享。收到撤销后立即移除共享会话、右侧详情、运行概览条目及草稿。归属电脑删除 Bot 时撤销全部授权。

## 3. 前后端对应

- **覆盖** 界面 `modal:shareBot`；接口 `share.create`、`share.inspect`、`share.redeem`、`share.revoke`、`share.list`

| 命令字段（另带 `requestId`） | 带同一 `requestId` 的成功事件（另带 `seq`） |
| --- | --- |
| `share.create { botId }` | `share.created { botId, link, expiresAt }` |
| `share.inspect { link }` | `share.inspected { preview: { ownerAccountId, card, expiresAt, remainingSeconds, online } }` |
| `share.redeem { link }` | `share.redeemed { grant, botId, existing }`，其中 `botId` 是受邀端投影 ID |
| `share.revoke { grantId }` | `share.revoked { grant, botId, threadId, message? }`，同一事件也会主动推送，推送时省略 `requestId` |
| `share.list { botId? }` | `share.listed { owned, received }`，有 `botId` 时按本机该 Bot 返回所有者名单 |

`card` 有 `botId`、`name`、`shape`、`color`、`ownerName`、`hostLabel`。`grant` 有 `grantId`、`scope: "chat"`、`ownerAccountId`、`guestAccountId`、`ownerName`、`guestName`、`botId`、`botName`、`createdAt`，撤销时带 `revokedAt` 和 `revokedBy: "owner" | "guest" | "bot_deleted"`。时间是 Unix 毫秒。 [协议类型](../../packages/agent/src/protocol.ts)

| 入口 | testID |
| --- | --- |
| 创建弹窗的导入页 | `create-bot-tab-import`、`import-bot-link`、`import-bot-preview`、`import-bot-countdown`、`import-bot-submit`、`import-bot-login` |
| 分享弹窗 | `share-bot`、`share-bot-generate`、`share-bot-link`、`share-bot-copy`、`share-bot-countdown`、`share-guest-<grantId>`、`share-bot-revoke` |
| 作者、共享标记和信息栏 | `message-author-<messageId>`、`bot-share-mark-<botId>`、`bot-pill-share-mark`、`shared-bot-info` |
| 只读页签、详情与概览 | `bot-info-tab-activity`、`bot-info-tab-library`、`bot-info-tab-configuration`、`peer-panel`、`peer-panel-back`、`peer-works-running`、`peer-works-done` |
| 完整审批及占位 | `attention-<attentionId>`、`attention-<attentionId>-note`、`attention-<attentionId>-source`、`held-attention-<attentionId>` |

`snapshot.bots` 中受邀投影带 `share: { role: "guest", grantId, ownerAccountId, ownerName, hostLabel }`、虚拟 `homeHostId` 和 `ownerEpoch`，可直接用这三个 Bot 字段调用 `preview.resolve`。所有者 Bot 带 `share: { role: "owner", guests }`。共享消息里的 `person.id` 为 `me`（所有者）或 `acct:<accountId>`，受邀端可对照当前 `snapshot.account.accountId`。打开审批占位时，按 `Message.attentionId` 查 `attentionPlaceholders`，此列表由 `snapshot`、历史结果和 `thread.delta` 提供。完整卡片在原 `attentions`，其中 `viewerMayAnswer: true` 表示查看者有答复权限，实际操作还要求卡片 `state: "open"`、`replyPending` 缺省或为 `false`，以及 `requestedBy` 等于当前账号。 [服务端授权](../../packages/agent/src/multihost/share-access.ts)

信息栏沿用 `panel.query` 和 `panel.result`，读请求在归属端绑定活动授权、Bot 和归属 epoch。共享目录通过可选的 `panelVersion` 协商，只传 Bot 卡片、运行和完成摘要，选中其它 Bot 时照常更新。列表和事项详情用同一订阅机制更新。 [面板投影](../../packages/agent/src/multihost/panel.ts) · [目录与授权](../../packages/agent/src/multihost/manager.ts)

## 4. 用 verify CLI 怎么驱动

`env start --fixture share-single` 启动单账号协调服务和真实 sidecar，可用 `api call share.list --run <runId>` 核对 `SINGLE_ACCOUNT_MODE`。`share.revoke` 写入时需要 `--apply`。`share-owner`、`share-guest` 分别启动所有者或受邀者作为对端。账号、Bot 和分享前的历史图片由夹具提供。 [双账号夹具](../../tools/control/share-peer.mjs)

双账号原生受邀场景驱动真实事项运行、进展、交付、三栏和两种概览跳转。`verify check` 的双 sidecar 回归还验证错 Bot、错 epoch、未授权资源、写操作和撤销中的读请求。 [双账号回归](../../packages/coordinator/tests/bot-sharing-e2e.test.ts) · [协调服务回归](../../packages/coordinator/tests/bot-sharing.test.ts)

```bash
R=$(pnpm --silent verify env start | node -pe 'JSON.parse(require("fs").readFileSync(0)).runId')
pnpm --silent verify ui run bot-share-owner --target native --apply --run "$R"
pnpm --silent verify ui run bot-share-guest --target native --apply --run "$R"
pnpm --silent verify api snapshot --scenario bot-share-guest --checkpoint imported --run "$R"
pnpm --silent verify logs read --source protocol --tail 1000 --run "$R"
```

## 5. 注意事项

- 已登记设备缺少 `shareVersion: 1` 时视作旧设备，包括离线电脑和 Android。生成邀请会返回 `SHARE_OWNER_UPDATE_REQUIRED` 并带 `deviceNames`。旧受邀设备兑换时返回 `SHARE_GUEST_UPDATE_REQUIRED`。
- 编辑链接会使旧预览失效。过期、已使用或失效的邀请使用「这个链接已失效或已被使用，请让对方重新分享」，协调服务不匹配、自己的邀请及设备版本问题有各自的提示。错误浮层保留原输入，导入保持禁用。
- 所有者撤销后，受邀者会收到 `林夏已停止分享「小器」`。主动退出共享执行相同清理，切回其它会话时无提示。复用原生确认框。
- 协调服务在已有设备表增加可选能力的存储列，并新增邀请和授权表。邀请只存密钥哈希。Agent 账本的 `share`、`requestedBy` 和作者姓名均可缺省。旧卡片和旧事项的缺省发起人为所有者。受邀者的 Bot、聊天窗口和消息图片保存在内存。消息引用里的视频沿用带撤销清理的临时预览文件。
- 共享授权按账号和 Bot 保存。重连收到全量 `share.directory` 后恢复所选线程，并按受邀者过滤后的窗口校验摘要。离线撤销会在重连目录里移除该授权，Agent 随即移除窗口和预览。迁移时授权跟随新租约，旧 epoch 的订阅失效。
- Android 收到 `share.directory` 后，用授权 ID、归属端账号和设备公钥建立共享路由。打开会话时用该授权转发历史请求，协调服务与归属端仍校验授权、Bot 和归属 epoch。同账号 `directory.state` 仍只列本账号设备。 [Android 中继](../../apps/mobile/ui/relay.ts) · [桌面导入后 Android 回归](../../apps/mobile/tests/relay.test.mjs)
- 详情按共享 Bot 范围投影。模型账户参数、凭据、其他 Bot、文件路径、执行会话、审批动作及例行提示词留在归属端。文字字段会隐藏可识别的凭据和本机路径。资料库中的文件条目展示名称和可读说明，文件正文继续由聊天附件授权控制。
- 既有邀请和授权沿用原存储格式。旧归属端保留原有聊天能力，三栏查询会提示更新。受邀端按本机、共享授权 ID 记录已看，第一次拿到完成摘要时把既有完成事项纳入历史基线。
- 只有白名单中的共享请求会进入归属端的处理函数。中继检查每一帧的授权，归属端在答复时再检查卡片归属。发送的聊天文字只拦截符合条件的唯一卡片。其余卡片只下发 ID、类型、状态、发起人名和处理结果。 [中继实现](../../packages/coordinator/src/server.ts) · [Agent 入口](../../packages/agent/src/multihost/manager.ts)
