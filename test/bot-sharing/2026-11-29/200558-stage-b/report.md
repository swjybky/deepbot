# 跨账号共享 Bot · 阶段 B 验证

- 验证日期为 2026-11-29，时区为 `America/Los_Angeles`（PST）。运行 ID 为 `6e277463fea46068`，工作树基线为 `bef792c`，验证源码指纹为 `397e1f2a2b45132f911435a055fd1db8e8fc4d21d683bb7311c8dda7128c3c0a`。
- 本轮在 Linux GTK 原生窗口中运行真实 Node sidecar、环回协调服务和两个独立账号，桌面分别使用林夏和周屿账号。Bot 回复和执行器使用可复现的模型与 ACP 夹具。审批沿真实协议写入账本，执行器收到答复后继续并写入合成排期文件。

[产品方案](../../../../references/proposals/bot-sharing/README.md) · [设计稿](../../../../references/proposals/bot-sharing/design.html) · [阶段 A 报告](../193812-stage-a/report.md) · [本轮环境](artifacts/env.json)

## 两账号原生路径

| 桌面身份 | 进入共享前 | 共享中 | 撤销后 |
| --- | --- | --- | --- |
| 所有者林夏 | 归属端已有小器、历史消息和图片。右键菜单在「设为主管」后显示「分享 Bot…」 | 生成并复制邀请。夹具以周屿身份兑换，周屿进入名单、发送消息、批准自己的审批。桌面看见署名，随后批准林夏自己发起的另一张卡片 | 原生确认框提交「停止分享」，名单回到「暂无」，本机 Bot 和对话仍可访问。 [场景](artifacts/owner-native.json) · [之前](artifacts/owner-before.json) · [兑换](artifacts/owner-imported.json) · [之后](artifacts/owner-after.json) |
| 受邀者周屿 | 从「＋」打开创建弹窗并切到导入页。粘贴邀请后预览，错误链接保留输入且禁用导入 | 成功兑换后切到小器。看到分享前的历史和图片、收到回复、获准答自己发起的事项，待办继续。所有者卡片只显示占位。右栏提供小器及归属电脑的基本信息 | 林夏通过对端撤销，小器与共享草稿清除，回到阿团，显示「林夏已停止分享「小器」」。 [场景](artifacts/guest-native.json) · [之前](artifacts/guest-before.json) · [兑换](artifacts/guest-imported.json) · [之后](artifacts/guest-after.json) |

协议日志按两次最终运行的场景实例筛选。所有者侧记录 `share.create`、名单变化、所有者的 `attention.reply` 和撤销。受邀侧记录有效和无效的 `share.inspect`、`share.redeem`、本人发出的 `attention.reply` 和推送 `share.revoked`。 [协议记录](logs/protocol.json)

原生快照中，周屿侧由 2 个 Bot、2 条本机消息变为 3 个 Bot、4 条消息和 1 张历史图。撤销后又回到 2 个 Bot 和 2 条本机消息。林夏侧始终保留本机小器和历史图，撤销后的两张审批均为已批准。林夏的答复来源为卡片操作，周屿的答复来源为本人账号。 [快照对比](artifacts/snapshot-comparison.json) · [受邀者快照](artifacts/guest-after.json) · [所有者快照](artifacts/owner-after.json)

## 设计画面

| 设计 | 原生截图 | 复核点 |
| --- | --- | --- |
| [create](../../../../references/proposals/bot-sharing/screenshots/create.png) | [create.png](screenshots/create.png) | 左对齐双 Tab、创建页头像及字段。 |
| [import-empty](../../../../references/proposals/bot-sharing/screenshots/import-empty.png) | [import-empty.png](screenshots/import-empty.png) | 同高弹窗、虚线头像、自动聚焦、三条说明、导入禁用。 |
| [import-ready](../../../../references/proposals/bot-sharing/screenshots/import-ready.png) | [import-ready.png](screenshots/import-ready.png) | Bot 头像、分享者与在线状态、链接检查标记、倒计时和启用的导入。 |
| [import-error](../../../../references/proposals/bot-sharing/screenshots/import-error.png) | [import-error.png](screenshots/import-error.png) | 弹窗顶部错误反馈、保留原链接、导入禁用。 |
| [share-menu](../../../../references/proposals/bot-sharing/screenshots/share-menu.png) | [share-menu.png](screenshots/share-menu.png) | 归属端「分享 Bot…」紧随「设为主管」。 |
| [share](../../../../references/proposals/bot-sharing/screenshots/share.png) | [share.png](screenshots/share.png) | 邀请链接、复制、剩余时间、单账号限制、周屿与停止分享入口。 |
| [guest-chat](../../../../references/proposals/bot-sharing/screenshots/guest-chat.png) | [guest-chat.png](screenshots/guest-chat.png) | 顶部与侧栏共享标记、自己的右侧着色气泡、另一人的作者行与白底气泡、可答审批。 |
| [owner-guest-approval](../../../../references/proposals/bot-sharing/screenshots/owner-guest-approval.png) | [owner-guest-approval.png](screenshots/owner-guest-approval.png) | 周屿作者行、已批准状态和审批署名。 |
| [revoked](../../../../references/proposals/bot-sharing/screenshots/revoked.png) | [revoked.png](screenshots/revoked.png) | 蓝色信息浮层、侧栏移除共享行、切回原会话。 |

| 补充画面 | 复核点 |
| --- | --- |
| [历史图片](screenshots/guest-history-image.png) · [受邀者右栏](screenshots/guest-info.png) | 分享前的图片实际加载。受邀右栏只展示 Bot、分享者、归属电脑和设置管理说明。 |
| [所有者确认占位](screenshots/guest-owner-placeholder.png) · [受邀者已批准](screenshots/guest-approved.png) | 占位为盾牌和等待状态，选项只出现于受邀者有权作答的卡片。 |
| [兑换前的链接](screenshots/share-link.png) · [停止分享后](screenshots/stop-sharing.png) | 名单从「暂无」变为周屿，再在确认撤销后回到「暂无」。 |
| [输入选区第一次](screenshots/import-selection-before.png) · [输入选区第二次](screenshots/import-selection-after.png) | 保持同一选区，倒计时减少。等待之后按 Backspace 清除整个选区，无需重新聚焦。 |
| [悬停首次](screenshots/copy-hover-before.png) · [静止悬停](screenshots/copy-hover-after.png) · [移到按钮文字](screenshots/copy-hover-inside.png) · [移到链接](screenshots/copy-hover-outside.png) | 倒计时更新时底色保持，指针在按钮内移动不清除悬停，移出后恢复普通底色。此后仍可点击复制。 |

视觉比较使用设计原图及同一轮的 21 张原生截图。GTK 内容区截图为 1270×790，右键菜单的根窗口截图为 1280×800。设计图采用示意链接、多个分享对象和预设消息。实测画面使用真实邀请、一个受邀者和 ACP 夹具产生的审批正文及回执。名单使用应用统一的中性姓名头像，日期来自授权的加入时间。受邀者原生对话中的所有者审批处于「等待林夏确认」，设计图展示已确认状态。已确认和已拒绝由桌面回归覆盖。

GTK 右键菜单使用系统尺寸和高亮，私有 X11 显示的弹出窗口有未合成的黑色外缘。撤销浮层沿用主窗口居中，设计图中与对话栏居中对齐。背景里的主页心跳使用当前工作树的双圆按钮。导入第三行以本任务确认的文案为准。

`evidence review-save` 已保存 21 张图的摘要和 15 项观察。最终 `evidence report` 的 `status` 与 `visualStatus` 均为 `passed`，`fresh: true`，无失败或缺项。

[复核输入和原图摘要](artifacts/review-input.json) · [逐图观察](artifacts/review.json) · [保存结果](artifacts/review-save.json) · [证据报告](artifacts/evidence-report.json)

## 全量回归

`verify check --run 6e277463fea46068` 退出 `0`，返回 `ok: true`，18/18 项通过。

| 测试 | 通过数 | 日志 |
| --- | --- | --- |
| Agent | 217/217 | [agent-test.log](logs/agent-test.log) |
| 协调服务 | 20/20 | [coordinator-test.log](logs/coordinator-test.log) |
| 桌面 NSH | 159/159，含 8 条共享回归 | [ui-test.log](logs/ui-test.log) |
| Android | Node 41/41，NSH 10/10 | [mobile-tests.log](logs/mobile-tests.log) · [mobile-nsh-tests.log](logs/mobile-nsh-tests.log) |
| verify CLI | 25/25 | [control-test.log](logs/control-test.log) |

以下命令在同一隔离实例及同一源码指纹下运行。

```bash
pnpm --silent verify env start
pnpm --silent verify check --run "$R"
pnpm --silent verify ui run bot-share-guest --target native --apply --run "$R"
pnpm --silent verify ui run bot-share-owner --target native --apply --run "$R"
pnpm --silent verify api snapshot --scenario bot-share-guest --checkpoint before --run "$R"
pnpm --silent verify api snapshot --scenario bot-share-guest --checkpoint imported --run "$R"
pnpm --silent verify api snapshot --scenario bot-share-guest --checkpoint after --run "$R"
pnpm --silent verify api snapshot --scenario bot-share-owner --checkpoint before --run "$R"
pnpm --silent verify api snapshot --scenario bot-share-owner --checkpoint imported --run "$R"
pnpm --silent verify api snapshot --scenario bot-share-owner --checkpoint after --run "$R"
pnpm --silent verify logs read --source protocol --tail 1000 --run "$R"
pnpm --silent verify evidence review-input --run "$R"
pnpm --silent verify evidence review-save --run "$R" < artifacts/review.json
pnpm --silent verify evidence report --run "$R"
```

已结束本轮隔离实例并清理其合成数据库与工作目录。原生截图和日志已留档。 [检查 JSON](artifacts/check.json) · [退出码](artifacts/check-exit.txt) · [隔离环境停止](artifacts/env-stop.json) · [数据清理](artifacts/data-cleanup.json)

## 本阶段涉及的文件

- 桌面入口与界面包括 `apps/desktop/ui/AppShell.tsx`、`features/create-bot/{CreateBotDialog,ImportBot}.tsx`、`features/bot-sharing/ShareBotDialog.tsx`、`features/sidebar/Sidebar.tsx`、`features/bot-info/BotInfoPanel.tsx`、`features/chat/{MessageBubble,AttentionCard,ChatPane,Composer}.tsx`，以及 `ui/components/{Button,ChoiceCard,FeedbackHost,Modal,SegmentedTabs,ShareMarker,TextField,UserAvatar}.tsx` 和 `ui/theme/icons.ts`。
- 桌面状态与服务包括 `apps/desktop/ui/services/agent.ts` 与 `ui/state/{bots,chat-images,pending-sends,runtime,sharing,types,ui}.ts`。查看者和审批权限共用 `packages/agent/src/wire-values.ts` 的判定，归属端从 `multihost/share-access.ts` 复用。真实 ACP 验证使用 `packages/agent/test/fixtures/acp-peer.mjs`。
- Android 涉及 `apps/mobile/App.tsx`、`ui/{attentions,client,messages,relay}.ts` 和 `tests/{message-author,relay}.test.mjs`。桌面回归位于 `apps/desktop/BotSharingFixture.tsx`、`apps/desktop/tests/bot-sharing.test.tsx`。
- verify 场景和驱动涉及 `tools/control/{checks,cli,cli.test,native-peer,scenario,share-model,share-peer,share-scenario,worker}.mjs` 和 `tools/control/scenarios/bot-share-{guest,owner}.json`。
- 文档与验收索引涉及 `references/features/{README,android,attention,bot-sharing,chat,create-bot,sidebar}.md`、`design/components/{feedback,icon,tabs}.md`、`design/{layout,sidebar}.md`、`tools/control/README.md`、`skills/verify/SKILL.md`、`test/README.md` 和 `test/patches-resolution.json`。

## 假设与实测边界

- 名字沿用阶段 A 已分发的显示名，人物头像由该名字生成。若账号没有头像数据，聊天、导入预览和分享名单采用现有姓名头像用法。
- Android 使用同账号的现有 Bot 会话入口，本阶段的 Android 回归覆盖作者分类、名字和握手能力。APK 打包、安装、实体手机和升级流程未验。
- 原生截图在隔离 Linux GTK/X11 下取得。Wayland、macOS、生产账号及线上协调服务未实测。真实线上模型与远端执行器未接入。
