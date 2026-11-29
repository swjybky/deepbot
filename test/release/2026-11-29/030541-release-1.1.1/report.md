# DeepBot 1.1.1 / Android 1.3.1 (v10) 源码推送、三端出包与本机升级验证记录

- 时间与时区：2026-11-29 02:44 – 03:30 PST（`-08:00`）
- 验证人与实际执行模型：Agent（**Antigravity · Orchestrator (Neon) / Gemini 4 Neon**，`gemini-pro-orchestrator-neon`）
- 目标/触发条件：由 Bot「小器（DeepBot）」按用户确认指令派发（「提交推动代码，保存一般，本地打三端的包，Linux打完，直接帮我更新下」）：合并悬而未决的 `sidebar-pin.patch` 消除严格门禁挂账、对齐并非强推推送 `origin/main`（保留远端 `0adb443` 历史）、基于干净主工作树产出自洽的三端本地安装包（Linux/macOS `1.1.1`、Android `1.3.1` / `versionCode=10`），并将本机 Linux DeepBot 从 `1.1.0` 安全升级至 `1.1.1` 且验证数据与 T3 重连。
- 代码与远端状态：
  - 发版源码提交：`9fcf49ce3bafc7e212aab3a0ffaafb58dd915469`（父提交 `0adb443cead6412b4b4cc739cdebc4e0fda0d2bc`，非强推推送 `0adb443..9fcf49c main -> main`；合并 `sidebar-pin.patch`、`apps/desktop/nsh.json` `1.1.1`、`apps/mobile/nsh.json` `1.3.1`/`10`、`AndroidManifest.xml` `versionCode=10`/`versionName="1.3.1"`、`.gitignore` 忽略本地重媒体/日志但保留报告与补丁登记）。
  - 验收后基线登记提交：更新 [release-baseline.json](../../../../apps/mobile/release-baseline.json)（`highestShippedVersionCode=10`、`highestShippedVersionName="1.3.1"` 并追加 `1.3.1` 可信基线）、本报告及 [test/README.md](../../../README.md)。
- 环境：`Linux 7.0.0-43-generic x86_64`、`nsh 0.4.0 (e626a8d)`、Node `v26.13.1`、7-Zip `26.00`、`mkdmg`、`rcodesign 0.29.0`、JDK 17+、Android SDK `platforms;android-36`、`build-tools;36.0.0`、Android 15 (API 35) 模拟器 `deepbot_qa_api35`（`1080×2400`，`420dpi`，`emulator-5572`）、Wayland 会话（`DISPLAY=:0`、`WAYLAND_DISPLAY=wayland-0`、`XDG_SESSION_TYPE=wayland`）。
- 数据：
  - 源码门禁与 Linux 打包冒烟：Bubblewrap 隔离沙箱及私有 Xvfb `:198`；
  - Android 覆盖升级实测：`/var/tmp/deepbot-pkg-1.1.1-20261129-030541/android-qa/` 隔离协调服务（`127.0.0.1:29401`）与模拟归属 PC，未触碰生产 `~/.deepbot`；
  - 本机 Linux 升级：生产数据目录 `/home/swj/.deepbot`（切换期间保持 `session.sqlite` 原 inode `43687897`，零自建数据或启动器备份）。
- 参照：[package.md](../../../../.agents/skills/playbooks/package.md)、[release.md](../../../../docs/release.md)、[local-macos.md](../../../../docs/local-macos.md)、[apps/mobile/README.md](../../../../apps/mobile/README.md)、[172203-three-platform-package/report.md](../../2026-11-28/172203-three-platform-package/report.md)、[182025-linux-install-1.1.0/report.md](../../2026-11-28/182025-linux-install-1.1.0/report.md)。
- 总结论：**源码提交推送、三端本地安装包与同源回读、Android 15 从 `1.2.1-style.3` (v8) 覆盖升级至 `1.3.1` (v10) 前后截图实测、以及本机 Linux 从 `1.1.0` 安全升级至 `1.1.1` 并验证真实 Bot 数据/T3 重连全部通过**（macOS 实机、Android 物理真机与无线上发布边界见「失败、未验证项与签名限制」）。

## 交付安装包清单

交付目录：`/home/swj/.local/share/deepbot-deliveries/release-1.1.1-20261129-030541`（校验清单：[SHA256SUMS](artifacts/SHA256SUMS)）。

| 平台 | 文件 | 版本 / 标识 | 大小 | SHA-256 | 签名与检查结论 |
| --- | --- | --- | --- | --- | --- |
| Linux amd64 | `/home/swj/.local/share/deepbot-deliveries/release-1.1.1-20261129-030541/DeepBot-1.1.1-linux-x64.tar.gz` | `1.1.1`（`com.example.deepbot`） | 87 MiB | `9cc8d3afbf3e4669f52f37ea04565d31cea7f584813f6603c6d7f96beb88451c` | 无代码签名；官方 `package.mjs` 4/4 冒烟（重复安装、`.desktop`、`ldd`、Node `ready/sync`、Xvfb `:198` 原生启动）全部通过（[linux-build.json](artifacts/linux-build.json) · [linux-package.log](logs/linux-package.log)） |
| macOS arm64 | `/home/swj/.local/share/deepbot-deliveries/release-1.1.1-20261129-030541/DeepBot-1.1.1-macos-arm64.dmg` | `1.1.1`（`com.example.deepbot`，macOS 14.0+） | 323 MiB | `83ea700f6658004adf161e868bfd8b8729b2f3fe8e32771dcd4af6d5bb77b416` | `DeepBot.app` 为 `rcodesign` ad hoc 签名（`13,727` 代码页、`12,431` 封印项），内置 Node 保留官方 CMS 签名且逐字节一致；7-Zip UDRO/HFSX `13,665` 项检验通过（[mac-build.log](logs/mac-build.log) · [macos-dmg-verify.log](logs/macos-dmg-verify.log)） |
| Android | `/home/swj/.local/share/deepbot-deliveries/release-1.1.1-20261129-030541/DeepBot-1.3.1-android.apk` | `1.3.1`（`versionCode=10`，`app.deepbot.mobile`，API 28+，`arm64-v8a`/`x86_64`） | 96 MiB | `e30c95c89eb0d52dc11bab2eade395639d423b1d59960eee50f9bfa2eab7d3e2` | APK Signature Scheme v3，`zipalign 16 KiB OK`；沿用现有调试证书（SHA-256 `9102934878e7345c613e26e40f7d364ec733c49099ddc20f888735d4784341bf`）；`build.sh` 严格 `release` 模式与独立 `check-android-release.mjs` 四维同源性全部 `verified`（[android-release-check.json](artifacts/android-release-check.json) · [android-build.log](logs/android-build.log) · [android-apksigner.log](logs/android-apksigner.log)） |

- 公共目录副本：已按用户要求原样复制至 `/home/swj/.deepbot/shared/DeepBot-1.3.1-android.apk`（96 MiB，SHA-256 与交付原包一致为 `e30c95c89eb0d52dc11bab2eade395639d423b1d59960eee50f9bfa2eab7d3e2`；交付原包保留未动）。

## 源码门禁与同源回读

| 检查项 | 退出码 / 结果 | 摘要与证据 |
| --- | --- | --- |
| `sidebar-pin.patch` 合入与补丁核销 | 通过（`0`） | 干净合入 [Sidebar.tsx](../../../../apps/desktop/ui/features/sidebar/Sidebar.tsx)、[sidebar-drag.test.tsx](../../../../apps/desktop/tests/sidebar-drag.test.tsx)、[sidebar.md](../../../../references/features/sidebar.md) 与 [sidebar.md](../../../../design/sidebar.md)；[patches-resolution.json](../../../patches-resolution.json) 更新为 `merged-with-divergence` 并附 4 条行为断言；`check-source-copies.mjs --patches --strict-release` 退出码 `0`（0 挂账、0 阻断） |
| 发版前全仓 `pnpm --silent verify check`（`runId: cbd0c8859ddf9572`） | `0` / `16/16 passed` | 源码指纹 `a4daaeca622ed543f589d057ce97e88df378db4b8992cd3e5853a5458eae5a2b`；含 `desktop-tests` `146/146`、`agent-tests` `202/202`、`mobile-tests` `25/25`、`mobile-nsh-tests` `7/7`、`control-tests` `22/22`、`rules-tests` `9/9`、`android-release-precheck`、`source-patches` 全过 |
| 提交前索引钩子（`runId: 88c74d04c60f70ab`） | `0` / `14/14 passed` | 对齐 `origin/main`（`0adb443`）后提交 `9fcf49ce3bafc7e212aab3a0ffaafb58dd915469` 并推送 `origin/main` |
| 三包同源回读与隐私扫描（[package-readback-audit.json](artifacts/package-readback-audit.json)） | 通过（`0`） | Linux 与 macOS `bundle.nshc` 逐字节一致（`d787fcf9f6d531ebd0578080eeadb48746d80ed3057de243c8d39756662a420f`）且与主树重编一致；Android `bundle.nshc`（`4619977e6243...`）、`app.json` 与 `capabilities.json` 与主树重编一致；Linux/macOS `deepbot-runtime/agent` 全 `12,424` 项与主树 `58` 个 `agent/src` 逐项一致；桌面与移动端/DEX 特性标记全部命中，Android UTF-8/UTF-16LE 禁用文案（`电脑正在回复`/`正在回答`/`发送中`）全部清零，隐私扫描 0 命中（[package-readback-audit.log](logs/package-readback-audit.log)） |
| Android 独立同源复检（[android-release-check.json](artifacts/android-release-check.json)） | `0` / `ok: true` | 对照 `1.2.1-style.3` (v8) 与台账，无 `--reference-build-dir` 独立重编检验 `bundle`/`manifest`/`resources`/`dex` 四维均 `verified`，`configChanges=0x40001ff0`、`missingTestIds=[]`、`missingFeatures=[]`、`errors=[]` |

`unknown class` 检查：通过（Android 实测 [android-logcat.log](logs/android-logcat.log) 中 `FATAL EXCEPTION = 0`、`unknown class = 0`）。

## Android 15 覆盖升级实测与前后截图对照

在隔离 Android 15 (API 35) 模拟器 `emulator-5572` 上先安装可信基线 `1.2.1-style.3`（`versionCode=8`）并登录隔离协调服务，抓取升级前画面，再**不卸载直接 `adb install -r`** 覆盖安装交付包 `DeepBot-1.3.1-android.apk`（`versionCode=10`），核对设备 `base.apk` SHA-256 与交付包完全一致（`e30c95c89eb0d52dc11bab2eade395639d423b1d59960eee50f9bfa2eab7d3e2`）。详细结构化记录见 [android-upgrade.json](artifacts/android-upgrade.json) 与 [android-upgrade.log](logs/android-upgrade.log)。

以下 8 张原生截图均已逐张打开原图核对：

| 检查项 | 升级前 (`1.2.1-style.3` v8) | 升级后 (`1.3.1` v10) | 实际查看结果 | 结论 |
| --- | --- | --- | --- | --- |
| 首页（免重登、固定 `D` 头像、置顶放大去线去底框、无缝状态栏） | [android-before-home.png](screenshots/android-before-home.png) | [android-after-home.png](screenshots/android-after-home.png) | 覆盖升级免重登恢复会话；左上角从旧版 `Q` 更新为固定大写 `D`（`116×116px`）并与右上 `+`（`115×116px`）同排齐平；`小菜`/`研发助手` 置顶放大无框去横线，顶栏 `#FBFBFA`（`[251,251,250]`）无缝延伸至系统栏 | 通过 |
| 我的设置与语音输入配置页 | — | [android-after-account.png](screenshots/android-after-account.png) · [android-after-voice-settings.png](screenshots/android-after-voice-settings.png) | 账户页完整展示 `语音输入`（`语音识别 未配置`、发送方式 `直接发送 / 确认后发送`）与设备状态；进入 `语音识别` 展示 `小米 MiMo / 阿里云百炼`、模型 `mimo-v2.5-asr`、服务地址、识别语言与 `保存 / 测试连接` | 通过 |
| 聊天页、悬浮顶栏与语音麦克风入口 | [android-before-chat.png](screenshots/android-before-chat.png) | [android-after-chat.png](screenshots/android-after-chat.png) | 保持悬浮返回、`小菜` 配置胶囊（点击打开 `mobile-detail-header`）与右上 `⋯` 事项例行列表（点击打开 `mobile-activity-list`）；输入框右侧新增麦克风图标（`mobile-voice-toggle`）；无任何禁用过程文案 | 通过 |
| 长按复制、引用保留草稿与内置只读文件预览 | — | [android-after-quote.png](screenshots/android-after-quote.png) · [android-after-file-preview.png](screenshots/android-after-file-preview.png) | 长按菜单仅显示「引用」「复制」；复制并等待 Android 15 `ClipboardOverlay` 消失（`6096ms`）后输入框一次聚焦键入 `DraftKeep_`，再引用 Bot 回复时顶部展示 `回复：**三端同源打包** …` 且草稿 `DraftKeep_` 完整保留；从 `Bot 配置 → 资料库 → 查看文件` 打开 `release-notes.txt`，正常渲染 `"DeepBot 1.3.1 文件预览验收文本"` | 通过 |

## 本机 Linux 升级至 `1.1.1` 实测验收

沿用官方发包内 `install.sh` 从 `1.1.0` 切换至 `1.1.1`（前置基线见 [linux-pre-switch.json](artifacts/linux-pre-switch.json)、[desktop-entry-before.desktop](artifacts/desktop-entry-before.desktop)；安装与启动后校验见 [linux-install.log](logs/linux-install.log)、[ldd-1.1.1.log](logs/ldd-1.1.1.log)、[desktop-entry-after.desktop](artifacts/desktop-entry-after.desktop)、[linux-post-switch.json](artifacts/linux-post-switch.json)、[linux-post-ledger.json](artifacts/linux-post-ledger.json)、[systemd-new-unit.log](logs/systemd-new-unit.log)）：

| 验证阶段 / 指标 | 实际结果 | 结论 |
| --- | --- | --- |
| 停旧版本 (`1.1.0`) | 优雅停止 `deepbot-desktop-switch-20261128182025.service`；`/proc` 扫描 `0` 进程残留，`/home/swj/.deepbot/agent.lock` 释放 | 通过 |
| 官方 `install.sh` 安装 `1.1.1` | 输出 `Installed DeepBot 1.1.1 at /home/swj/.local/opt/DeepBot/1.1.1`；`build-info.json`（`version="1.1.1"`, `commit="9fcf49ce3bafc7e212aab3a0ffaafb58dd915469"`）与 `nsh/app.json` 一致；`ldd` 0 个 `not found`；`desktop-file-validate` 通过且 `Exec="/home/swj/.local/opt/DeepBot/1.1.1/DeepBot"`；保留 `1.1.0` 目录用于回退，无新增 `launcher.*.desktop` 备份，`/home/swj/.deepbot/backups/` 仍为空 `[]` | 通过 |
| 新版进程与 20 秒三点稳定性 | 通过 `systemd-run --user --unit=deepbot-desktop-switch-20261129032540` 启动；`t+0s` / `t+10s` / `t+20s` 三次采样单元持续 `active`，Desktop PID `1151233`（`/home/swj/.local/opt/DeepBot/1.1.1/DeepBot`）、Agent PID `1151248`（`/home/swj/.local/opt/DeepBot/1.1.1/deepbot-runtime/node .../agent/src/main.ts`），`journalctl` 0 条异常报错 | 通过 |
| 真实数据、Bot 与 T3 重连 | `/home/swj/.deepbot/session.sqlite` inode 保持 `43687897`、`PRAGMA quick_check = ok`；账本 `document_revisions.seq` 推进至 `7309099` / `ledger.seq = 51233`；全部 6 个真实 Bot（`小黄（Linux管理）`、`小新（AI工作台）`、`小器（DeepBot）`、`小Seek（Dsh 笔记开发）`、`小神`、`小水（水产项目）`）、`240` 条消息与 `235` 个事项可读；本派工 `work:tool:41424`（`open`/`running`）与 `assignment:tool:41424:assignment`（`running`）接续不断线；`t3code` 为 `available: true`、`tools: 58`、`127.0.0.1:13773` 建立 `5` 条 `ESTAB` 连接且中继连接保持活跃 | 通过 |

## 失败、未验证项与签名限制

1. **未验证项 / 实际限制**：
   - **macOS arm64 真实机器运行**：DMG 在 Linux 宿主通过 `aarch64-apple-darwin` 交叉编译、`rcodesign` ad hoc 验签与 7-Zip HFSX 容器条目核对，**未在真实 Apple Silicon Mac 上挂载、拖入 Applications 或启动图形界面**。
   - **Android 物理真机与旧版系统**：覆盖升级与交互实测仅覆盖 Android 15 (API 35) 模拟器，**未覆盖实体手机或 Android 9–14 真机**；按权限边界未将 APK 安装到其他设备。
   - **Linux 本机升级后真实桌面窗口交互点击**：为避免干扰用户当前桌面会话，升级后未在宿主 Wayland 会话窗口执行自动点击或抓图（图形与原生行为由同源 `package.mjs` 冒烟及发版前 `verify check` 覆盖）。
   - **语音真实联网识别**：在 Android 15 模拟器验证了语音设置入口与聊天麦克风开关渲染；未使用真实 API Key 在模拟器中联网录音识别。
2. **签名与分发限制**：
   - **Linux**：无代码签名（tar.gz）。
   - **macOS**：`DeepBot.app` 使用本地 ad hoc 签名且未经 Apple 公证，首次在 Mac 打开可能触发 Gatekeeper 提示；内置 Node 保留官方 CMS 签名。
   - **Android**：沿用现有调试签名证书（SHA-256 `91029348...41bf`）以兼容已有设备覆盖升级；不上传安装包、不创建 GitHub Release。
3. **磁盘与临时目录清理状态**：
   - 仓库 `dist/` 目录与 `/home/swj/.deepbot/backups/` 均保持空置（0 残留）。
   - 本轮构建与校验临时目录 `/var/tmp/deepbot-pkg-1.1.1-20261129-030541` 按 `deleteFiles: false` 约束暂未删除。

## 最终结论

- 代码检查与门禁：**通过**（发版代码 `9fcf49ce` 通过 `verify check` `16/16 passed`、严格补丁核销、Android `release` 门禁与提交前钩子 `14/14`；验收后更新 `release-baseline.json`/报告/索引并将执行最终 `verify check` 与提交前门禁）。
- 三端打包与同源回读：**通过**（Linux `1.1.1`、macOS `1.1.1`、Android `1.3.1` v10 产物齐全，字节码与 `agent/src` 同源一致，隐私扫描 0 命中）。
- Android 覆盖升级与界面实测：**通过**（`1.2.1-style.3` v8 → `1.3.1` v10 免重登保留会话，8 张前后原图人工复核无回退，`FATAL EXCEPTION = 0`、`unknown class = 0`）。
- 本机 Linux 升级：**通过**（从 `1.1.0` 切换至 `1.1.1`，原 SQLite inode `43687897` 与 6 个 Bot 完整可读，T3 重连及当前派工持续运行）。

对话中展示的最终结果图片：
- 升级前首页 (`1.2.1-style.3` v8)：`test/release/2026-11-29/030541-release-1.1.1/screenshots/android-before-home.png`
- 升级后首页 (`1.3.1` v10)：`test/release/2026-11-29/030541-release-1.1.1/screenshots/android-after-home.png`
- 升级后聊天与语音入口 (`1.3.1` v10)：`test/release/2026-11-29/030541-release-1.1.1/screenshots/android-after-chat.png`
- 升级后引用保留草稿 (`1.3.1` v10)：`test/release/2026-11-29/030541-release-1.1.1/screenshots/android-after-quote.png`
