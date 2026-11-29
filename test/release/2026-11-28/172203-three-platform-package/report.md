# DeepBot 三端同源打包与验收记录（Linux amd64 / macOS arm64 / Android）

- 时间与时区：2026-11-28 17:22 – 18:03 PST（首轮构建于 17:22–17:42 PST，因网络中断后于 17:51–18:03 PST 接续完成 Android 实测、三包同源回读与归档）
- 验证人：agent（续验接续线程，接续原线程构建产物与日志）
- 目标/触发条件：基于当前主工作树同一份源码构建 Linux amd64、macOS arm64 与 Android 三端安装包，覆盖已验收的内置文件预览、远端 Bot 排序，以及 Android 长按引用复制、全屏无接缝状态栏、放大置顶卡片与左上固定 `D` 头像改动；Android 包沿用 `app.deepbot.mobile` 与现有签名证书并递增 `versionCode` 以支持覆盖升级；仅打包与验收交付，不安装用户设备、不发布上线。
- 代码：Git HEAD `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`（主工作树未提交改动，文件清单指纹 `de93bd84a1d514f279cb422d5696e12503a20ac2cfb494ff2eb737dbbd069bc5`，见 [source-files-before.sha256](artifacts/source-files-before.sha256)；全流程前后逐文件复算 100% 未变更）。
- 环境：OS `Linux 7.0.0-43-generic x86_64`、`nsh 0.4.0 (e626a8d)`、Node `v26.13.1`、7-Zip `26.00`、`mkdmg`、`rcodesign`；Android 15 (API 35) 模拟器 `deepbot_qa_api35`（`1080×2400`，`420dpi`，SwiftShader，`emulator-5570`），Java 17、Android SDK `platforms;android-36`、`build-tools;36.0.0`。
- 数据：全部验证均在 `/var/tmp/deepbot-pkg-1.1.0-20261128-172203/` 下的隔离目录与模拟协调服务/归属 PC（`127.0.0.1:29399`）执行，未触碰 `~/.deepbot` 或用户设备。
- 参照：[package.md](../../../../.agents/skills/playbooks/package.md)、[release.md](../../../../docs/release.md)、[local-macos.md](../../../../docs/local-macos.md)、[apps/mobile/README.md](../../../../apps/mobile/README.md)、[android.md](../../../../references/features/android.md)。
- 总结论：**三端安装包齐全、同源回读与已验平台实测全部通过，可交付由用户自行更新**（macOS 实机启动、物理 Android 真机与正式外部签名/公证边界见「失败、未验证项与签名限制」）。

## 交付安装包清单

交付目录：`/home/swj/.local/share/deepbot-deliveries/release-1.1.0-20261128-172203`（校验清单：[SHA256SUMS](artifacts/SHA256SUMS)）。

| 平台 | 文件 | 版本 / 标识 | 大小 | SHA-256 | 签名与安装方式 |
| --- | --- | --- | --- | --- | --- |
| Linux amd64 | `/home/swj/.local/share/deepbot-deliveries/release-1.1.0-20261128-172203/DeepBot-1.1.0-linux-x64.tar.gz` | `1.1.0`（`com.example.deepbot`） | `91,301,909 B` (88 MiB) | `b040b93627485897de2b9241df71867401b5f33925dfd81cae644e8e37aceffd` | 无代码签名；解压后执行 `./install.sh`（默认安装至 `~/.local/opt/DeepBot/1.1.0/`） |
| macOS arm64 | `/home/swj/.local/share/deepbot-deliveries/release-1.1.0-20261128-172203/DeepBot-1.1.0-macos-arm64.dmg` | `1.1.0`（`com.example.deepbot`，macOS 14.0+） | `339,050,363 B` (324 MiB) | `9919fd2315158d92b13d96c48a6de2fec0c05067a2c2c043c391b89cc7f8fd7f` | `DeepBot.app` 为 `rcodesign` ad hoc 签名（无 Apple 公证）；内置 Node 保留官方 CMS 签名；双击 DMG 将 `DeepBot.app` 拖入 `Applications` |
| Android | `/home/swj/.local/share/deepbot-deliveries/release-1.1.0-20261128-172203/DeepBot-1.3.0-android.apk` | `1.3.0`（`versionCode=9`，`app.deepbot.mobile`，API 28+，`arm64-v8a`/`x86_64`） | `101,233,529 B` (97 MiB) | `bc4431f61e648bccbf11b526d7109bdad2922f7fc1170a011db4b1e84f406f81` | APK Signature Scheme v3，`zipalign 16 KiB OK`；沿用现有证书（SHA-256 `9102934878e7345c613e26e40f7d364ec733c49099ddc20f888735d4784341bf`），支持直接覆盖升级 |

## 同源回读审计

完整机器可读结果见 [package-readback-audit.json](artifacts/package-readback-audit.json) 与 [package-readback-audit.log](logs/package-readback-audit.log)。

| 审计维度 | 结果 | 证据与摘要 |
| --- | --- | --- |
| 源码状态一致性 | 通过 | 构建前冻结清单 [source-files-before.sha256](artifacts/source-files-before.sha256) 在打包与续验后逐文件 `sha256sum -c` 全部通过（`sourceFilesUnchangedSinceBuild=true`），指纹 `de93bd84a1d514f279cb422d5696e12503a20ac2cfb494ff2eb737dbbd069bc5` |
| 桌面双端字节码一致性 | 通过 | Linux `app/nsh/bundle.nshc`、macOS `DeepBot.app/.../bundle.nshc` 与当前主工作树重编 `nsh build apps/desktop --release` 逐字节一致：`0d5552f41b043c730006797d8fdb84babfcc78efc4c31fcda14ee49812d49cef` |
| Android 字节码与配置一致性 | 通过 | APK 内 `assets/nsh/bundle.nshc` 与主工作树 `nsh build apps/mobile --release` 逐字节一致：`124d3f35c5dde0b20483c9f9d05a1a9e67a213b607dc025cb6f26238184a7c4b`；`capabilities.json`（含 `"clipboard": true` 与 `preview.*`）与 `app.json` 均逐字节一致 |
| 桌面 Agent 运行时与源码一致性 | 通过 | Linux 与 macOS 包内 `deepbot-runtime/agent/` 全部 `12,418` 项文件/软链 100% 一致（0 缺失、0 差异）；其中 `57` 个 `agent/src` 源码文件与主工作树 `packages/agent/src/` 逐字节一致 |
| 已确认改动命中校验 | 通过 | 桌面双端字节码命中 `preview.resolve`、`preview.release`、`lastReplyAt`、`file-viewer`、`library-preview`、`查看文件`；Android 字节码命中 `mobile-message-menu`、`mobile-message-action-quote`、`mobile-message-action-copy`、`mobile-draft-reply`、`mobile-copy-toast`、`mobile-account`、`mobile-pinned-bots`、`mobile-file-view`、`peer-file-`、`已复制`、`引用`、`复制`、`查看文件`、`preview.begin`、`composer.pasteText`；DEX 命中 `applyEdgeToEdge`、`PreviewFiles`、`draft.reply:`、`composer.pasteText`、`"clipboard":true`、`preview.begin` |
| 隐私与卫生扫描 | 通过 | 三包解包扫描未检出 `.sqlite`/`.db`/`.pem`/`.key`/`.keystore` 或私钥头（`suspiciousFiles=[]`, `secretHits=[]`） |

## 代码检查与预检

| 命令 / 检查项 | 退出码 / 统计 | 结果 | 日志 / 产物 |
| --- | --- | --- | --- |
| `pnpm --silent verify check`（`runId: 58ec35ad19feff70`） | `0` / `10/10 passed`（`feature-map`、`source-rules`、`source-copies`、`rules-tests`、`agent-types`、`agent-tests`、`desktop-clippy`、`desktop-types`、`desktop-tests`、`control-tests`） | 通过 | [verify-check.json](artifacts/verify-check.json) |
| `nsh check apps/mobile` | `0` / 0 诊断 | 通过 | [mobile-nsh-check.log](logs/mobile-nsh-check.log) |
| `node --test apps/mobile/tests/*.test.mjs` | `0` / `6 pass, 0 fail` | 通过 | [mobile-tests.log](logs/mobile-tests.log) |
| `node scripts/check-source-copies.mjs --patches` | 列出 5 份 2026-11-27 历史证据补丁（`direct-tool-receipts`、`android-style`、`from-progress.2`、`style-progress-full`、`sidebar-pin`），均已被当前主工作树后续验收改动取代 | 已核对 | [check-patches.log](logs/check-patches.log) |
| `pnpm --silent verify env doctor` | `0` / `dist/` 为空、无 `disk.nextAction`，可用空间 `533.3 GB` | 通过 | [env-doctor-before.json](artifacts/env-doctor-before.json) |

`unknown class` 检查：通过（Android 实测 `android-logcat.log` 中 `unknown class` 计数为 `0`，`FATAL EXCEPTION` 计数为 `0`）。

## 各端实测与安装验收

### 1. Linux amd64 隔离安装与原生冒烟

在独立 HOME 与独立数据目录 `/var/tmp/deepbot-pkg-1.1.0-20261128-172203/linux-smoke` 从最终交付包 `DeepBot-1.1.0-linux-x64.tar.gz` 执行：

- 连续执行两次 `./install.sh` 幂等通过，启动器与数据目录均未产生多余备份（`launcherBackupsCreated=0`, `dataBackupsCreated=0`），`.desktop` 入口校验通过。
- 内置 Node `v26.13.1 linux x64` 运行包内 Agent 通过 `ready` v2 与 `sync`（2 份快照）。
- 在私有 Xvfb `:197` 启动原生桌面并拉起内置 Node sidecar，验证 `agentExe` 指向安装目录内 `deepbot-runtime/node`，SQLite `quick_check=ok`。
- 证据：[linux-smoke.json](artifacts/linux-smoke.json) · [linux-smoke.log](logs/linux-smoke.log) · [linux-smoke-desktop.log](logs/linux-smoke-desktop.log) · [linux-build.log](logs/linux-build.log)。

### 2. macOS arm64 DMG 封装与容器验签

在 Linux 宿主基于 `aarch64-apple-darwin` 交叉构建的 `DeepBot.app`、同份 `runtime-agent` 与经摘要核验的官方 Darwin arm64 Node `v26.13.1`，经 `scripts/release/package-local-macos.py`、`rcodesign` 与 `mkdmg` 生成并验证 `DeepBot-1.1.0-macos-arm64.dmg`：

- `Contents/MacOS/DeepBot` 为 `arm64`，`min macOS 14.0.0`，`rcodesign` ad hoc 签名通过（`13,727` 代码页、`12,428` 封印资源项）。
- `Contents/MacOS/node` 为 `arm64`，`min macOS 13.5.0`，保留官方 CMS 签名（`35,695` 代码页）且与官方上游二进制逐字节一致。
- 7-Zip 校验 UDRO/HFSX 镜像完整性通过，卷根含 `DeepBot.app` 与 `Applications -> /Applications`，`13,660` 项 App 条目字节、权限与符号链接全部匹配。
- 证据：[mac-build.log](logs/mac-build.log) · [macos-dmg-verify.log](logs/macos-dmg-verify.log)。

### 3. Android 覆盖升级、剪贴板根因诊断与功能实测

在 Android 15 (API 35) 模拟器 `deepbot_qa_api35`（`1080×2400`，`420dpi`）上使用最终交付包 `DeepBot-1.3.0-android.apk` 实测两条历史版本覆盖升级路径与核心交互（结果见 [android-upgrade.json](artifacts/android-upgrade.json)、[android-upgrade.log](logs/android-upgrade.log)、[android-metadata.log](logs/android-metadata.log)、[android-logcat.log](logs/android-logcat.log)）：

1. **签名与包元数据对齐**：`app.deepbot.mobile`、`versionCode=9`、`versionName=1.3.0`、`minSdkVersion=28`、`targetSdkVersion=35`、`arm64-v8a`/`x86_64`、`zipalign 16 KiB OK`；v3 签名证书 SHA-256 为 `9102934878e7345c613e26e40f7d364ec733c49099ddc20f888735d4784341bf`，与历史 `1.2.1-style.3` (v8) 和 `1.2.0` (v3) 完全一致。
2. **路径 A（`1.2.1-style.3` v8 → `1.3.0` v9 覆盖升级）**：
   - 先安装 `1.2.1-style.3` (v8) 并登录隔离协调服务进入首页；**不卸载**直接执行 `adb install -r DeepBot-1.3.0-android.apk`，返回 `Success`，版本升级至 `versionCode=9 / versionName=1.3.0`。
   - 从设备 `pm path` 拉回已安装 `base.apk` 复算 SHA-256，与交付 APK 完全一致（`bc4431f61e648bccbf11b526d7109bdad2922f7fc1170a011db4b1e84f406f81`）。
   - 启动 `MainActivity` 无需重新登录直接恢复原账号会话与 Bot 目录。
3. **剪贴板点击问题根因区分（系统浮层 vs 产品缺陷）**：
   - 原运行脚本在点击「复制」后仅等待 `0.5s` 即点击输入框中心 `(506, 2182)` 导致无法聚焦。
   - 本次于点击「复制」后 `450ms` 抓取窗口栈与原图（[android-diag-after-copy-0450ms.png](screenshots/android-diag-after-copy-0450ms.png)）：App 内 `mobile-copy-toast`（「已复制」，`pointerEvents: "none"`）位于顶栏下方；同时 **Android 15 SystemUI 的 `ClipboardOverlay` 系统预览浮层（`Window{5b46c72 u0 ClipboardOverlay}`，`hasSurface=true`）出现在屏幕左下角，物理覆盖了 `+` 按钮及输入框左中区域**。
   - 复现 `450ms` 时刻点击 `(506, 2182)` 确被系统浮层拦截（`earlyCenterTapFocused="false"`、`earlyCenterTapImeOpen=false`）；待 `ClipboardOverlay` 自动退出后（`overlayGoneWaitMs=3987ms`），再次点击同一坐标 `(506, 2182)` **第 1 次即成功聚焦并弹出软键盘**（`attempts=1, imeOpen=true`）。**确认该现象为 Android 15 系统剪贴板浮层与原测试脚本等待时间过短所致，非 DeepBot 产品缺陷。**
   - 聚焦后执行 `KEYCODE_PASTE(279)`，粘贴回读内容与 Bot 原始 Markdown（含文件链接）逐字一致；随后长按用户气泡复制并粘贴回读，与 `"请总结本次三端打包内容"` 逐字一致。
   - 另记录测试交互细节：在关闭软键盘（`KEYCODE_BACK`）后，`EditText` 仍保留视图焦点，因此首次触碰列表区由 NSH 根容器执行失焦（blur），随后长按双侧气泡均稳定弹出 `mobile-message-menu`。
4. **引用保草稿与内置文件预览**：
   - 先在输入框键入 `DraftKeep_`，再长按 Bot 气泡选择「引用」，输入框上方弹出 `mobile-draft-reply` 引用条，既有草稿 `DraftKeep_` 完整保留且未自动发送；补输入 `ReplyBot` 并点击发送，对话时间线成功显示 `DraftKeep_ReplyBot`。
   - 从「Bot 详情 → 资料库 → `release-notes.txt` → 查看文件」打开 `mobile-file-view`，成功渲染 `"DeepBot 1.3.0 文件预览验收文本"` 且全屏状态栏无接缝。
5. **路径 B（`1.2.0` v3 → `1.3.0` v9 覆盖升级）**：
   - 安装 `1.2.0` (v3) 后直接 `adb install -r DeepBot-1.3.0-android.apk`，返回 `Success`，`versionCode=9 / versionName=1.3.0`，正常拉起 `MainActivity` 并显示登录页「登录并连接」。

## 原生截图与人工逐图复核

以下 7 张 Android 15 原生截图（均为 `1080×2400`，`420dpi`，`deepbot_qa_api35`）均已逐张打开原图核对：

| 检查项与位置 | 本次原生截图 | 实际查看结果 | 结论 |
| --- | --- | --- | --- |
| 覆盖升级后首页（免重登、固定 `D` 头像、置顶放大、无缝状态栏） | [android-01-upgraded-home.png](screenshots/android-01-upgraded-home.png) | 左上大写 `D`（`115×115px`, `y=160..275`）与右上 `+`（`116×115px`, `y=160..275`）齐平同尺寸；置顶卡片 `小菜`/`研发助手`（`294×359px`）清晰大于下方普通行 `写作助手`；顶底系统栏 `#FBFBFA` 无接缝（`maxBgDiffFromFBFBFA=0`），深色系统图标可读（`664` 采样像素） | 通过 |
| Bot 消息长按菜单（仅引用/复制） | [android-02-upgraded-chat-longpress.png](screenshots/android-02-upgraded-chat-longpress.png) | 遮罩居中圆角白卡仅展示「引用」「复制」两项，无多余按钮 | 通过 |
| 点击「复制」后 450ms 诊断截图（区分系统浮层与产品缺陷） | [android-diag-after-copy-0450ms.png](screenshots/android-diag-after-copy-0450ms.png) | 顶栏下方正常显示「已复制」轻提示；屏幕左下角为 Android 15 SystemUI `ClipboardOverlay` 预览卡片（含复制正文与分享按钮），物理遮挡 `+` 与输入框左中区域 | 根因已实证 |
| 系统剪贴板粘贴回读 Bot 原文 | [android-03-clipboard-bot-pasted.png](screenshots/android-03-clipboard-bot-pasted.png) | `ClipboardOverlay` 消失后首次点击即聚焦拉起键盘，粘贴回读出完整 Bot 原文 Markdown（含 `release-notes.txt` 路径），发送按钮高亮可用 | 通过 |
| 用户消息长按菜单（仅引用/复制） | [android-03b-user-longpress.png](screenshots/android-03b-user-longpress.png) | 长按己方消息气泡同样仅弹出「引用」「复制」两项，随后复制粘贴回读与原文完全一致 | 通过 |
| 引用消息保留既有草稿 | [android-04-upgraded-quote.png](screenshots/android-04-upgraded-quote.png) | 输入框上方显示 `回复：**三端同源打包** 已包含内置文件预览、远端 ...` 与 `×` 取消键，输入框保留 `DraftKeep_` 未自动发送 | 通过 |
| 资料库「查看文件」内置只读预览 | [android-05-upgraded-file-preview.png](screenshots/android-05-upgraded-file-preview.png) | 顶栏显示返回键与 `release-notes.txt`，卡片展示「纯文本」「复制原文」与验收文本全文；状态栏无缝延伸 `#FBFBFA`（`maxBgDiffFromFBFBFA=0`，`647` 深色像素） | 通过 |

## 失败、未验证项与签名限制

1. **未验证平台 / 设备**：
   - **macOS arm64 真实机器运行**：在 Linux 宿主交叉构建并完成 `rcodesign` 验签、7-Zip HFSX 容器与 13,660 条目回读，**未在真实 Apple Silicon Mac 上挂载 DMG、拖入 Applications 或运行图形界面**。
   - **Android 物理真机与 Android 9–14 多版本**：仅在 Android 15 (API 35) x86_64 模拟器完成覆盖升级与交互实测，未覆盖实体手机（不同挖孔/手势栏）与旧版 Android 实机。
   - **Linux 生产桌面切换**：按任务边界未安装/替换用户当前运行中的 Linux DeepBot，未接触用户 `~/.deepbot` 真实数据、未做 GitHub Release 发布、未升级中继。
2. **签名限制**：
   - **Linux**：无代码签名（tar.gz 安装包，沿用仓库现有方式）。
   - **macOS**：`DeepBot.app` 为本地 ad hoc 签名且未经 Apple 公证，首次打开可能触发 Gatekeeper 拦阻；内置 Node 保留官方原始签名。
   - **Android**：沿用现有安装同证书（`CN=Android Debug`，SHA-256 `9102934878e7345c613e26e40f7d364ec733c49099ddc20f888735d4784341bf`）以保证无缝覆盖升级；若未来切至正式独立发布签名密钥库，将无法对当前已装版本直接覆盖安装。
3. **清理与保留说明**：
   - 仓库根目录 `dist/` 为空（0 残留）；`pnpm --silent verify env doctor` 的 `disk` 无 `nextAction`（可用空间 `533.3 GB`）；`~/.deepbot/backups/` 无新增条目。
   - 按本次权限约束（`deleteFiles: false`）与接续要求（优先保留原日志和工作现场），位于仓库 `dist/` 之外的临时构建与回读目录 `/var/tmp/deepbot-pkg-1.1.0-20261128-172203/` 保持未删，后续如需回收磁盘空间可由用户自行清理。

## 最终结论

- 代码检查：**通过**（`verify check` 10/10、`nsh check apps/mobile` 0 诊断、`apps/mobile/tests/*.test.mjs` 6/6）。
- 三包同源回读：**通过**（三端字节码与主工作树逐字节一致，Linux/macOS 12,418 项 Agent 运行时逐项一致，隐私/卫生扫描 0 命中）。
- 平台安装与原生显示/交互：**Linux 隔离安装与原生启动通过、macOS DMG 验签与条目回读通过、Android 15 双路径覆盖升级与 7 项截图/剪贴板/引用/预览实测全部通过**（`FATAL EXCEPTION = 0`、`unknown class = 0`）。
- 交付状态：**三端安装包可交付，等待用户自行更新**。

对话中展示的最终结果图片：
- 覆盖升级后首页（固定 `D`、放大置顶、无缝状态栏）：`test/release/2026-11-28/172203-three-platform-package/screenshots/android-01-upgraded-home.png`
- 点击复制 450ms 诊断（Android 15 `ClipboardOverlay` 系统浮层实证）：`test/release/2026-11-28/172203-three-platform-package/screenshots/android-diag-after-copy-0450ms.png`
- 引用消息保留草稿：`test/release/2026-11-28/172203-three-platform-package/screenshots/android-04-upgraded-quote.png`
- 内置只读文件预览：`test/release/2026-11-28/172203-three-platform-package/screenshots/android-05-upgraded-file-preview.png`
