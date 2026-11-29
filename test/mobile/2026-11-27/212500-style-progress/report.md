# Android 1.2.1-style.2 合并验收

2026-11-27，America/Los_Angeles。合并样式版与已验收的 progress.2。Android 15 和 Android 11 均以 progress.2 登录隔离账号、读到归属电脑后，再用 `adb install -r` 安装同一份新 APK。两台设备都从 versionCode 5 升到 7，安装后的 `base.apk` 与交付文件的 SHA-256 一致。账号和 Bot 保留，Android 11 上也核对了原会话和未发送草稿。

- **APK** [DeepBot Android 1.2.1-style.2](../../../../dist/mobile/1.2.1-style.2/DeepBot-Android.apk)，SHA-256 `814ed39cd5a5baff89294418a5fde89454693f405b014f480378e761259266bb`。[校验和](../../../../dist/mobile/1.2.1-style.2/SHA256SUMS) · [Android 15 安装](logs/android15-upgrade.log) · [Android 11 安装](logs/android11-upgrade.log)
- **源码** 独立工作树 `dist/mobile-style2/source`，分支 `style-progress`，提交 `fa61c0be51bb5d2fb578519264b488b53a8cb87a`。以 progress.2 的 `10645cc2320fcd5c41787f90392ea36ad264556b` 为基础，合并 `1.2.1-style.1` 的界面和宿主修正。两个原交付目录的校验和复查均通过。[从 progress.2 应用](../../../../dist/mobile/1.2.1-style.2/from-progress.2.patch) · [从最终 1.2.0 应用](../../../../dist/mobile/1.2.1-style.2/style-progress-full.patch)
- **数据与环境** Linux x86_64，NSH 0.4.0（e626a8d），JDK 17 构建。Android 15 API 35（`emulator-5620`）与 Android 11 API 30（`emulator-5622`）为独立模拟器。两套隔离账号使用真实协调服务、归属 PC sidecar 和中继。模型用环回地址上的确定性替身，工具由 PC 运行。截图来自已安装的 APP，界面读回与坐标操作使用 ADB 和 Android UI Automator。

## 覆盖升级与回复过程

Android 11 在旧版发送 `before upgrade history`，另留 `UPGRADEDRAFT` 草稿。覆盖安装后直接进入原账号，打开小菜，读到历史和原草稿。[升级前](screenshots/a11-before-chat.png) · [升级后](screenshots/a11-upgraded-draft-history.png)

使用原草稿发起工具回合，与归属 PC 的状态变更逐步核对。运行中的圆点会使 Android 11 的 UI Automator 等待空闲，进行中各帧以 PC 状态为同步点，直接用 ADB 截屏并逐帧查看。

| 实测 | 结果 | 原生图 |
| --- | --- | --- |
| 发起回合 | 聊天末尾显示「正在思考」，头部仍可用 | [思考](screenshots/a11-progress-thinking.png) |
| PC 连续执行工具 | `current_time` 完成，`web_read` 先运行后完成，`read_file` 失败，顺序与 PC 相同 | [运行中](screenshots/a11-progress-tool-running.png) · [完成](screenshots/a11-progress-tool-done.png) · [失败](screenshots/a11-progress-tool-failed.png) |
| 运行中切换 Bot | Atlas 无小菜的进度，回到小菜后从历史响应恢复 `web_read` 正在运行 | [Atlas](screenshots/a11-progress-other-bot.png) · [切回小菜](screenshots/a11-progress-reopened.png) |
| PC 给出正文 | 收到「查到了」的最终回复，三条工具和等待状态收起 | [收尾](screenshots/a11-progress-reply.png) |

[归属 PC 状态序列](artifacts/pc-timeline.jsonl) · [Android 11 操作日志](logs/android11-flow.log)

## 首页、聊天和详情

Android 15 先在 1080×2400、420 dpi 下取前后图，随后改到 720×1280、320 dpi（360×640 dp），在同一安装包上继续操作。

| 场景 | 观察结果 | 原生图 |
| --- | --- | --- |
| 首页 | 左上头像增至 52 dp，置顶区横线移除。置顶和普通 Bot 的名称下各有一行摘要。长中文名与长摘要省略，无历史显示「暂无消息」。电脑发消息后，普通行与置顶格的摘要均在首页更新 | [前后对照](screenshots/a15-before-after.png) · [小屏远端更新](screenshots/a15-small-home-remote.png) · [置顶摘要](screenshots/a15-small-home-pinned-summary.png) |
| 长回复 | progress.2 的超长标题挤掉详情入口，列表回复滚到空白。合并版标题缩短，返回、小人和三个点悬浮在消息区上方。滚到顶部可读第一条，底部完整显示第 14 段 | [旧版](screenshots/a15-before-chat.png) · [小屏首条](screenshots/a15-small-chat-start.png) · [小屏末条](screenshots/a15-small-chat-end.png) |
| 键盘及刷新 | 系统键盘展开时可同时读到草稿与最后一段。后台连续上报两项工作，弹层内实时更新，输入框保留原草稿。进配置、资料库、事项详情后返回，仍可读取原草稿 | [键盘](screenshots/a15-small-keyboard.png) · [实时事项和草稿](screenshots/a15-small-menu-live.png) |
| 小人入口 | 点小人直接选中当前 Bot 的「配置」，可读名字、模型、并发上限和规矩。切换资料库可见分组与空状态 | [配置](screenshots/a15-small-config.png) · [资料库](screenshots/a15-small-library.png) |
| 三个点入口 | 原地展开，打开时为空。归属 PC 接连派两件事，弹层保持展开并显示 1 件、2 件。点击事项进入动态，再进入目标和进展详情。切换 Bot 后只显示该 Bot 的空状态，系统返回键先关闭弹层 | [空](screenshots/a15-small-menu-empty.png) · [1 件](screenshots/a15-small-menu-one.png) · [2 件](screenshots/a15-small-menu-live.png) · [动态](screenshots/a15-small-activity.png) · [详情](screenshots/a15-small-work-detail.png) · [切换](screenshots/a15-small-switch-empty.png) |
| 账号、新建 Bot、登录 | 账号设备按组排列，新建 Bot 显示归属电脑选择。小屏表单与标题、按钮留在安全区内 | [账号](screenshots/a15-small-account.png) · [新建 Bot](screenshots/a15-small-create.png) · [登录](screenshots/a15-small-login.png) · [邀请码表单](screenshots/a15-small-register.png) |

事项弹层第一次脚本点击后没有离开弹层，点标题进入动态。再次回到同一 Bot、展开弹层，按系统读出的同一行中心重新点击，首次点击进入动态。[复测截图](screenshots/a15-small-activity-first-tap.png) · [复测日志](logs/android15-followup.log)

## 选图与系统粘贴

- Android 15 用原生相册选择测试 PNG，显示缩略图，返回首页再打开会话仍能读到附件草稿。发送纯图后，归属 PC 会话返回一个 PNG，存盘字节的 SHA-256 与消息图片 ID 一致，手机可从归属 PC 取回显示。[系统相册](screenshots/a15-photo-picker.png) · [附件草稿](screenshots/a15-gallery-draft.png) · [取回图片](screenshots/a15-gallery-readback.png) · [PC 回执](artifacts/gallery-owner-receipt.json)
- Android 11 用系统菜单选中 `KEEPWORD` 后粘贴真实截图。原文字仍选中，待发送区出现 `image.png`。发送后归属 PC 收到同一条消息的文字和图片，手机可取回显示。[原生菜单](screenshots/a11-3-paste-menu.png) · [粘贴后](screenshots/a11-4-image-and-selection-kept.png) · [发送及取回](screenshots/a11-clipboard-readback.png) · [UI 读回](artifacts/android11-paste.json)

## 兼容与应用补丁

- APK 包名 `app.deepbot.mobile`，versionName `1.2.1-style.2`，versionCode 7，最低 Android 9（API 28），目标 API 35，含 arm64-v8a 和 x86_64。APK 使用与 progress.2、style.1 相同的调试证书，v3 签名校验和 16 KiB ZIP 对齐检查通过。覆盖安装要求包名和签名相同，已实测从 progress.2 覆盖安装。[APK 元数据](logs/apk-metadata.log)
- 归属 PC 使用已验收的 [progress.2 PC 补丁](../../../../dist/mobile/1.2.1-style.2/pc-reply-progress.patch)。本工作树中的 PC 差异与该补丁逐字节相同，`client.ts` 在 progress.2 的进度订阅逻辑上只增加了打开指定面板的参数。工具摘要随会话推送和最新历史页返回。旧电脑实时推送可显示状态文案，工具步骤需要更新归属 PC，配置和事项也取决于 PC 的 `panel.query` 能力。协调服务沿用原协议。旧账本和 Android 草稿不需要迁移。[源码对照](logs/source-comparison.log) · [PC 补丁已验证基线](../205500-reply-progress-final/report.md#归属-pc-补丁的适用基线)
- 已应用 progress.2 全量补丁的源码使用 [增量补丁](../../../../dist/mobile/1.2.1-style.2/from-progress.2.patch)。最终 1.2.0 基线使用 [合并补丁](../../../../dist/mobile/1.2.1-style.2/style-progress-full.patch)，其中已包含 PC 改动。测试工作树以提交 `d8720bc` 记录 1.2.0 基线。合并补丁在本机主工作区执行 `git apply --check` 通过。

## 最终检查

在最终提交上运行。verify runId `988828c2c05918f7`，sourceVersion `6d1d23c8d019f0dfd6815a15c1eb77512edaa80079b9ad2b1f4c277e0ca5374b`。

| 命令 | 退出码与结果 | 记录 |
| --- | --- | --- |
| `pnpm --silent verify check --run 988828c2c05918f7` | 0，9/9。桌面界面 128/128，Agent 171/171 | [全量结果](artifacts/verify-check.json) · [桌面 UI](logs/ui-test.log) · [Agent](logs/agent-test.log) |
| `nsh check apps/mobile` 及 `node --test apps/mobile/tests/*.test.mjs` | 0，移动端测试 5/5 | [移动端检查](logs/mobile-checks.log) |
| `verify ui run chat-activity --target native` | 0，查看 8 张桌面原生截图，核对状态切换、回复收尾、后台事项和错误态 | [场景结果](artifacts/desktop-native-chat-activity.json) · [原生图](screenshots/desktop/) |
| `verify evidence report --run 988828c2c05918f7` | 0，`passed`，`visualStatus=passed`，`fresh=true` | [证据报告](artifacts/verify-report.json) |
| `apps/mobile/android-host/build.sh` | 0，安装前后校验相同 | [构建日志](logs/apk-build.log) · [签名与对齐](logs/apk-metadata.log) |

实体手机、厂商输入法、Android 9/10、真实模型和生产中继未在本轮验证。Android 安装版操作由 ADB 驱动，项目 verify 原生场景覆盖 Linux 桌面。
