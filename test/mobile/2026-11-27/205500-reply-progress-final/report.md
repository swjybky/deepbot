# Android 回复进度：整合到最终 1.2.0 基线

上一轮的 1.2.1-progress.1 基于 20:20 的工作区快照。对照 [1.2.0 源文件摘要](../200200-android-attachments/artifacts/mobile-source-digests.json)，它缺少最终 1.2.0 中 5 个文件的改动（`App.tsx`、`client.ts`、`MainActivity.java`、`nsh.json`、`README.md`），其中包括 Android 9–11 的选区修复，因此不能算已经合入。本轮在隔离工作树中先还原最终 1.2.0，再整合回复进度，重新构建并交付 **1.2.1-progress.2**。Android 15 和 Android 11 都从最终 1.2.0 覆盖升级并实测：Android 11 粘贴截图时保留了选中的文字，回复过程与 PC 一致。全量检查 9/9 通过，桌面原生 `evidence report` 为 `passed`。

| 交付 | 路径 | SHA-256 |
| --- | --- | --- |
| APK 1.2.1-progress.2（versionCode 5） | [DeepBot-Android.apk](../../../../dist/mobile/1.2.1-progress.2/DeepBot-Android.apk) | `99637cba6cd8165031c85b87e180d9f490b8248ed7b36f24202ee056acd847fb` |
| 完整补丁（最终 1.2.0 → 本版） | [reply-progress-full.patch](../../../../dist/mobile/1.2.1-progress.2/reply-progress-full.patch) | `a7c9226a263af0b17201fa3cb13ddc55a4084a8cda5aaea259026864508f32e5` |
| 归属 PC 补丁（`packages/agent` 和桌面 `ChatPane`） | [pc-reply-progress.patch](../../../../dist/mobile/1.2.1-progress.2/pc-reply-progress.patch) | `9d5fd822c11289c2b2350fa3d9bff63c70df84c33679b87df32267a0755be737` |
| Android 补丁（`apps/mobile` 和功能地图） | [android-reply-progress.patch](../../../../dist/mobile/1.2.1-progress.2/android-reply-progress.patch) | `1cbc31817337aa88debf0a44fa0e6f4cd00a1d673fef0adc854612f61be84365` |

校验和文件见 [SHA256SUMS](../../../../dist/mobile/1.2.1-progress.2/SHA256SUMS)。

## 源码基线与提交

隔离工作树为 `dist/mobile-reply-progress/final`，分支 `final-1.2.0`。

| 提交 | 内容 |
| --- | --- |
| `73962a8355951c7869ddca87735a8b79259a0ee9` | 主工作树 20:20 的快照（Git `4a5ac0b` 加当时未提交的改动） |
| `d8720bc14b8a2a8c619a737917405e2410557c5e` | 从主工作树取回最终 1.2.0 的移动端文件。19 个文件与 1.2.0 摘要清单完全一致，0 处不符。除此之外，主工作树与快照的差别只有 `references/features/android.md`，也一并取回 |
| `10645cc2320fcd5c41787f90392ea36ad264556b` | 回复进度。用 cherry-pick 合入，只有 `apps/mobile/README.md` 冲突，已手工合并。`App.tsx` 和 `client.ts` 自动合并后，逐行核对仍保留了 `legacyPaste` 等 1.2.0 改动 |

本版移动端源文件的摘要见 [mobile-source-digests.json](artifacts/mobile-source-digests.json)。布局线程的改动和主工作树都没有动过；本轮只在主工作树的 `test/` 下新增报告，并更新索引。

## 归属 PC 补丁的适用基线

| 基线 | 结果 |
| --- | --- |
| 主工作树当前代码（Git `4a5ac0b` 加未提交改动，即已验收的 1.2.0 联调时使用的 PC） | `git apply --check` 通过。本工作树中的 `relay.test.mjs` 用真实协调服务和 PC sidecar 跑，3/3 通过。[日志](logs/relay-test.log) |
| 冻结发布 `88fbcd4fbd832db8fdf7fd5aa686b3fc25d10070`（桌面 1.0.0-20261127.063500） | 在临时克隆里应用补丁成功，Agent 类型检查 0 错误，测试 173/173 通过（包含新增用例）。[日志](logs/pc-patch-on-88fbcd4-agent-tests.log) |

手机使用账号登录，按 1.2.0 的说明需要配套 1.1.0 或更新的 PC。没有打补丁的 PC 仍可使用，只是手机只显示状态文案，不显示工具步骤；协调服务不需要更新。

## 从最终 1.2.0 覆盖升级

| 设备 | 过程 | 结果 |
| --- | --- | --- |
| Android 15（API 35，`rp_phone`） | 安装最终 1.2.0，读回摘要为 `f45abda3…`，登录并新建 Atlas。旧版发一轮消息，界面只显示「电脑正在回复…」，之后收到正文。再执行 `adb install -r` 安装本版 | versionCode 3→5，读回摘要为 `99637cba…`。账号、两个 Bot 和历史都保留。[1.2.0 进行中](screenshots/u1-1.2.0-during-run.png) · [1.2.0 回复后](screenshots/u2-1.2.0-answered.png) · [升级后首页](screenshots/u3-upgraded-home.png) · [升级后历史](screenshots/u4-upgraded-history.png) · [安装记录](logs/upgrade-install.log) |
| Android 11（API 30，`rp_legacy`） | 安装最终 1.2.0 并登录，在小菜会话输入草稿 `UPGRADEDRAFT`，然后覆盖安装本版 | 升级后历史和加密草稿 `UPGRADEDRAFT` 都在。[升级前](screenshots/a11-1-1.2.0-chat-draft.png) · [升级后](screenshots/a11-2-upgraded-chat-draft.png) · [记录](logs/android11-upgrade.log) |

## Android 11：粘贴截图时保留选区文字

方法与 1.2.0 验收相同（[脚本](artifacts/harness/legacy_paste.py)）：

1. 用系统截图键生成 MediaStore 截图。
2. 用 QA 剪贴板应用把截图 URI 放进系统剪贴板。
3. 在聊天框输入 `KEEPWORD`，长按选中。
4. 用 OCR 找到原生编辑菜单里的 Paste 并点击。

结果：选中的 `KEEPWORD` 原样保留，待发送区出现 `image.png` 缩略图。发送后，归属 PC 收到的批次为 `"text":"KEEPWORD","images":["image.png"]`。[编辑菜单](screenshots/a11-3-paste-menu.png) · [粘贴后](screenshots/a11-4-image-and-selection-kept.png) · [记录](artifacts/android11-paste.json)

![Android 11：粘贴截图后保留选中的 KEEPWORD，并出现图片附件](screenshots/a11-4-image-and-selection-kept.png)

## 新的回复过程，与 PC 对照

归属 PC 是 [owner.mjs](artifacts/harness/owner.mjs) 启动的真实协调服务和 PC sidecar，代码来自本工作树。工具由 PC 实际执行，模型是按门控逐轮返回的确定性替身。每台设备的整轮操作都由 [flow.sh](artifacts/harness/flow.sh) 驱动，等 PC 进入某个状态后再截手机的图。PC 的状态序列见 [pc-turn-states.json](artifacts/pc-turn-states.json)，原始记录见 [pc-timeline.jsonl](artifacts/pc-timeline.jsonl)。

| PC 状态 | Android 15 | Android 11 |
| --- | --- | --- |
| 正在思考 | [01](screenshots/01-thinking.png) | [01](android11/screenshots/01-thinking.png) |
| 正在思考 · current_time 完成 | [02](screenshots/02-current-time-done.png) | [02](android11/screenshots/02-current-time-done.png) |
| 正在使用工具 · web_read 运行中 | [03](screenshots/03-web-read-running.png) | [03](android11/screenshots/03-web-read-running.png) |
| 切到 Atlas：没有进度，也没有串入小菜的内容 | [05](screenshots/05-other-bot.png) | [05](android11/screenshots/05-other-bot.png) |
| 切回小菜，从历史页接上 web_read 运行中 | [06](screenshots/06-back-to-running.png) | [06](android11/screenshots/06-back-to-running.png) |
| web_read 完成 | [07](screenshots/07-web-read-done.png) | [07](android11/screenshots/07-web-read-done.png) |
| read_file 失败（显示为错误色） | [08](screenshots/08-read-file-failed.png) | [08](android11/screenshots/08-read-file-failed.png) |
| 后台后恢复 | [10](screenshots/10-resumed.png) 接上 read_file 失败的状态 | 见下一段 |
| 收起，正文出现 | [11](screenshots/11-answer.png) | [12](android11/screenshots/12-reopened-after-answer.png) |

在 Android 11 上，`flow.sh` 用 `monkey` 的 LAUNCHER intent 重新拉起应用。由于这台设备的任务最初是用 `am start -n` 打开的，系统新建了一个 Activity，应用回到首页（[10](android11/screenshots/10-resumed.png)）。这是测试启动方式造成的，不是应用的问题。我按用户的实际操作重做了一轮：按 Home 回到桌面，再从最近任务切回，前后 pid 都是 3481。离开时中继停止，进度清空（最近任务卡片上显示「归属电脑离线」）。回来后进度恢复为 read_file 失败的状态。放行回复后，正文出现，没有残留。[离开前](android11/screenshots/13-before-recents.png) · [最近任务](android11/screenshots/15-recents.png) · [恢复后](android11/screenshots/16-resumed-from-recents.png) · [回复后](android11/screenshots/17-answer-after-resume.png) · [pid 记录](android11/artifacts/recents-resume.json)

![Android 11 从最近任务切回后，接上进度](android11/screenshots/16-resumed-from-recents.png)

## 代码检查与桌面回归

| 命令（工作树 `final`） | 结果 |
| --- | --- |
| `pnpm --silent verify check --run 6dceae8f57a06bea` | 退出 0，9/9。[verify-check.json](artifacts/verify-check.json) |
| `pnpm --silent verify ui run chat-activity --target native --run 6dceae8f57a06bea` | 退出 0。8 张原生图逐张查看，状态文案与改动前一致。`evidence report` 为 `passed`，`fresh=true`，sourceVersion `326c728161c30c6765a680c1a2edc4fdd53ba11af24a5554b9380a04a74f9518`。[原生场景](artifacts/verify-native-chat-activity.json) · [报告](artifacts/verify-report.json) · [桌面原图](screenshots/desktop/) |
| `node --test apps/mobile/tests/relay.test.mjs` | 3/3。[日志](logs/relay-test.log) |
| `nsh check apps/mobile`、Agent 类型检查、功能地图 | 都通过 |
| APK | v3 签名通过，16 KiB 对齐通过。两台模拟器上安装后的 base.apk 摘要都与交付文件一致。[构建](logs/apk-build.log) · [签名](logs/apk-signature.txt) |

## 版本说明

- 1.2.1-progress.2 的 versionCode 为 5，可以覆盖安装 1.2.0（3）和 1.2.1-progress.1（4）。progress.1 缺少 1.2.0 的 Android 11 修复，不要再使用。之后的正式版 versionCode 需要大于等于 6。
- 持久化：PC 账本新增可选字段 `data.chatTools`，启动时清空，旧账本不需要迁移。手机端没有新增需要持久化的数据。

## 未验证

- 没有接入真实大模型。模型是确定性替身，工具由 PC 真实执行。
- 没有在实体手机或厂商输入法上测试。Android 11 的编辑菜单是英文系统菜单。
- 手机截图里没有出现「正在组织回复」，因为替身模型不会流式输出正文。这个状态在桌面原生图中有。
