# DeepBot 1.3.2（三端统一版本 / Android v11）本地提交与三端本地出包验证记录

- 时间与时区：2026-11-29 16:05 – 16:35 PST（`-08:00`）
- 验证人：Agent（主工作树 `/home/swj/project/deepbot`）
- 目标/触发条件：由 Bot「小器（DeepBot）」按用户已确认范围派发（`assignment:tool:42435:assignment`）：使用 `/ccs-mode` 将本轮已验收的增量同步、Android 按住录音、长按菜单、图片行内显示、首页 Bot 放大、派单精简及相关版本更新一并提交到本地 `main`，将 Linux、macOS、Android 三端产品版本统一为 `1.3.2` 作为后续版本基线（Android `versionCode=11`），从同一提交生成三端本地安装包并交付路径、版本与验证证据；范围不含推送、发布或替换现有本机安装。
- 代码与本地提交状态：
  - 发版源码提交：`6b08c6fd00dea3111f75d271321d976b096f15f5`（本地 `main`，父提交 `9aa88d86a4b394c835893b0530f285be33c9f9d1`，未推送 `origin/main`）。纳入工作树全部 58 个本轮范围内文件（无不属于本轮的改动）及版本统一更新：`apps/desktop/nsh.json` `1.3.2`、`apps/mobile/nsh.json` `1.3.2` / `build: 11`、`apps/mobile/android-host/AndroidManifest.xml` `versionCode="11"` / `versionName="1.3.2"`、`apps/mobile/release-baseline.json` 新增 3 项旧两步语音 testID 替代映射（`mobile-voice-toggle`/`mobile-voice-talk`/`mobile-voice-done` → `mobile-voice-hold`）。
  - 验收后基线登记提交：在三端验收全部通过后更新 [release-baseline.json](../../../../apps/mobile/release-baseline.json)（`highestShippedVersionCode=11`、`highestShippedVersionName="1.3.2"` 并追加 `1.3.2` 可信基线）、本报告及 [test/README.md](../../../README.md)。
- 环境：`Linux 7.0.0-43-generic x86_64`、`nsh 0.4.0 (e626a8d)`、Node `v26.13.1`、7-Zip `26.00`、`mkdmg`、`rcodesign 0.29.0`、JDK 17+、Android SDK `platforms;android-36`、`build-tools;36.0.0`、Android 15 (API 35) 隔离模拟器 `deepbot_qa_api35`（`1080×2400`，`420dpi`，`emulator-5574`）、私有 Xvfb `:199`。
- 数据：
  - 源码门禁与 Linux 打包冒烟：Bubblewrap 隔离沙箱及私有 Xvfb `:199`；
  - Android 覆盖升级实测：`/var/tmp/deepbot-pkg-1.3.2-20261129-160900/android-qa/` 隔离协调服务（`127.0.0.1:29402`）与模拟归属 PC；全程未触碰生产 `~/.deepbot`、未替换现有安装。
- 参照：[package.md](../../../../.agents/skills/playbooks/package.md)、[release.md](../../../../docs/release.md)、[local-macos.md](../../../../docs/local-macos.md)、[apps/mobile/README.md](../../../../apps/mobile/README.md)、[030541-release-1.1.1/report.md](../030541-release-1.1.1/report.md)。
- 总结论：**本地 `main` 提交、三端统一 `1.3.2`（Android `versionCode=11`）本地安装包构建、三包同源回读审计及 Android 15 从 `1.3.1 (v10)` 覆盖升级至 `1.3.2 (v11)` 实测全部通过**（macOS 实机、Android 物理真机、未推送/未替换本机安装边界见「失败、未验证项与签名限制」）。

## 交付安装包清单

交付目录：`/home/swj/.local/share/deepbot-deliveries/release-1.3.2-20261129-160900`（校验清单：[SHA256SUMS](artifacts/SHA256SUMS)）。

| 平台 | 文件 | 版本 / 标识 | 大小 | SHA-256 | 签名与检查结论 |
| --- | --- | --- | --- | --- | --- |
| Linux amd64 | `/home/swj/.local/share/deepbot-deliveries/release-1.3.2-20261129-160900/DeepBot-1.3.2-linux-x64.tar.gz` | `1.3.2`（`com.example.deepbot`，commit `6b08c6fd...`） | `90,673,241 B` (87 MiB) | `605617ee8f303c5a1a264f066ace810fc661f2b5efabef681635d88f4118a64f` | 无代码签名；官方 `package.mjs` 4/4 冒烟（重复安装、`.desktop`、`ldd`、Node `ready/sync`、Xvfb `:199` 原生启动）全部通过（[linux-build.json](artifacts/linux-build.json) · [linux-package.log](logs/linux-package.log)） |
| macOS arm64 | `/home/swj/.local/share/deepbot-deliveries/release-1.3.2-20261129-160900/DeepBot-1.3.2-macos-arm64.dmg` | `1.3.2`（`com.example.deepbot`，macOS 14.0+） | `338,272,062 B` (323 MiB) | `13339035f0321db95cc81b7793f6aa7a814406fe6bd6588b718e61de9edec654` | `DeepBot.app` 为 `rcodesign` ad hoc 签名（`13,727` 代码页、`12,432` 封印项），内置 Node 保留官方 CMS 签名（`35,695` 代码页）且逐字节一致；7-Zip UDRO/HFSX `13,666` 项检验通过（[mac-build.log](logs/mac-build.log) · [macos-dmg-verify.log](logs/macos-dmg-verify.log)） |
| Android | `/home/swj/.local/share/deepbot-deliveries/release-1.3.2-20261129-160900/DeepBot-1.3.2-android.apk` | `1.3.2`（`versionCode=11`，`app.deepbot.mobile`，API 28+，`arm64-v8a`/`x86_64`） | `100,463,805 B` (96 MiB) | `56785a1367b866e21f066357c4867e3c7665ec0277d5f40ac36383a3c77143c9` | APK Signature Scheme v3，`zipalign 16 KiB OK`；沿用现有调试证书（SHA-256 `9102934878e7345c613e26e40f7d364ec733c49099ddc20f888735d4784341bf`）；`build.sh` 严格 `release` 模式与独立 `check-android-release.mjs` 四维同源性全部 `verified`（[android-release-check.json](artifacts/android-release-check.json) · [android-build.log](logs/android-build.log) · [android-apksigner.log](logs/android-apksigner.log)） |

## 源码门禁与三包同源回读

| 检查项 | 退出码 / 结果 | 摘要与证据 |
| --- | --- | --- |
| 发版前 `check-source-copies.mjs` 与 `--patches --strict-release` | 通过（`0`） | 0 附加工作树/源码副本，0 未处置补丁 |
| 发版前 `check-android-release.mjs --mode release`（对照 `1.3.1` v10 基线） | `0` / `ok: true` | `versionCode=11`、`versionName="1.3.2"`、`configChanges=0x40001ff0`、`missingTestIds=[]`、`missingFeatures=[]`、`errors=[]`（[android-precheck-release.json](artifacts/android-precheck-release.json)） |
| 发版前全仓 `pnpm --silent verify check`（`runId: 2df0ac0f173bf5f9`） | `0` / `16/16 passed` | 源码指纹 `36ac4641e7fcb95d5481f6e256c81eed913c209a74a56a97db98fab9ee2e60c4`，全量 16 项检查（含 `desktop-tests`、`agent-tests`、`mobile-tests`、`mobile-nsh-tests`、`rules-tests`、`control-tests`、`android-release-precheck`、`source-patches`）通过（[verify-check-precommit.json](artifacts/verify-check-precommit.json)） |
| 本地 `main` 提交 pre-commit 钩子（`runId: 7d203ec41e589d70`） | `0` / `14/14 passed` | 生成提交 `6b08c6fd00dea3111f75d271321d976b096f15f5`，提交后工作树干净 |
| Android 独立同源复检（[android-release-check.json](artifacts/android-release-check.json)） | `0` / `ok: true` | 对照 `1.3.1 (v10)` APK 与可信台账，无 `--reference-build-dir` 独立重编检验 `bundle`/`manifest`/`resources`/`dex` 四维均 `verified`，`errors=[]` |
| 三包同源回读与隐私扫描（[package-readback-audit.json](artifacts/package-readback-audit.json)） | 通过（`0` / `ALL_OK=True`） | 三端版本元数据全部为 `1.3.2`（Android `versionCode=11`，Linux `build-info.json` 含 `commit=6b08c6fd...`）；Linux 与 macOS `bundle.nshc` 逐字节一致（`a1d5e962ed070b347accf1e10888e873b1d331c8575329c94b59ecad9af92062`）且与主树重编一致；Android `bundle.nshc`（`3f7a816fd1ed...`）、`app.json` 与 `capabilities.json` 与主树重编一致；Linux/macOS `deepbot-runtime/agent` 全 `12,425` 项与主树 `59` 个 `agent/src`（含 `window-digest.ts`、`formatDispatchBrief`、`latestOnly`）逐项一致；本轮新增特性标记全部命中，Android UTF-8/UTF-16LE 禁用文案（`电脑正在回复`/`正在回答`/`发送中`）全部清零，隐私扫描 0 命中（[package-readback-audit.log](logs/package-readback-audit.log)） |

`unknown class` 检查：通过（Android 实测 [android-logcat.log](logs/android-logcat.log) 中 `FATAL EXCEPTION = 0`、`unknown class = 0`）。

## Android 15 覆盖升级实测与前后截图对照

在隔离 Android 15 (API 35) 模拟器 `emulator-5574` 上先安装可信基线 `DeepBot-1.3.1-android.apk`（`versionCode=10`）并登录隔离协调服务，抓取升级前画面，再**不卸载直接 `adb install -r`** 覆盖安装交付包 `DeepBot-1.3.2-android.apk`（`versionCode=11`），核对设备 `base.apk` SHA-256 与交付包完全一致（`56785a1367b866e21f066357c4867e3c7665ec0277d5f40ac36383a3c77143c9`）。详细结构化记录见 [android-upgrade.json](artifacts/android-upgrade.json) 与 [android-upgrade.log](logs/android-upgrade.log)。

以下 10 张原生截图（均为 `1080×2400`，`420dpi`）均已逐张打开原图核对：

| 检查项 | 升级前 (`1.3.1` v10) | 升级后 (`1.3.2` v11) | 实际查看结果 | 结论 |
| --- | --- | --- | --- | --- |
| 首页（免重登、固定 `D` 头像、置顶与普通 Bot 放大、无缝状态栏） | [android-before-home.png](screenshots/android-before-home.png) | [android-after-home.png](screenshots/android-after-home.png) | 覆盖升级免重登恢复会话；左上 `D`（`116×116px`）与右上 `+`（`115×116px`）同排齐平，状态栏 `#FBFBFA`（`[251,251,250]`）无缝延伸；置顶 `小菜` 格高由 `376px` 放大至 `451px`，普通行 `写作助手` 行高由 `189px` 放大至 `221px`，保留无横线无白底风格 | 通过 |
| 我的设置与语音输入配置页 | — | [android-after-account.png](screenshots/android-after-account.png) · [android-after-voice-settings.png](screenshots/android-after-voice-settings.png) | 账户页展示更新后的按住录音模式说明（`按住聊天麦克风录音，松开识别后填入输入框，可修改后再发送`）及设备状态；语音识别页正常展示 `小米 MiMo / 阿里云百炼`、`mimo-v2.5-asr` 与保存/测试按钮 | 通过 |
| 聊天页、行内图片渲染、按住录音入口与增量同步回进 | [android-before-chat.png](screenshots/android-before-chat.png) | [android-after-chat.png](screenshots/android-after-chat.png) | `1.3.1` 中图文消息展示旧版黑色「查看图片」按钮；升级 `1.3.2` 后按钮移除，紫白棋盘格 PNG 直接在用户气泡内位于文字上方行内渲染；麦克风切换为 `mobile-voice-hold`；回首页再进 `小菜` 增量同步无清空无丢失，顶部配置胶囊与右上 `⋯` 事项列表可用 | 通过 |
| 点图进入 `FileViewer` 预览 | — | [android-after-image-preview.png](screenshots/android-after-image-preview.png) | 点击聊天行内图片打开 `mobile-file-view`（`release-132-preview.png`），居中渲染原图并显示 `100%` 缩放控件 | 通过 |
| 长按浮起气泡与同侧简洁菜单 | — | [android-after-longpress.png](screenshots/android-after-longpress.png) | 长按 Bot 气泡后背景弱化、选中气泡带阴影浮起，左侧下方展示「引用」「复制」双项菜单（含图标） | 通过 |
| 复制、引用保留草稿与资料库文件预览 | — | [android-after-quote.png](screenshots/android-after-quote.png) · [android-after-file-preview.png](screenshots/android-after-file-preview.png) | 复制等待系统 `ClipboardOverlay` 退出（`6088ms`）后输入框一次聚焦键入 `DraftKeep_`，再引用 Bot 回复时顶部展示引用条且 `DraftKeep_` 保留；从 `Bot 配置 → 资料库 → 查看文件` 打开 `release-notes.txt`，正常渲染 `"DeepBot 1.3.2 文件预览验收文本"` | 通过 |

## 失败、未验证项与签名限制

1. **未验证项 / 边界**：
   - **未推送、未发布、未替换现有安装**：按本次任务范围，提交仅保留在本地 `main`，未推送至 `origin/main`、未创建标签或 GitHub Release，未替换本机已安装的 Linux DeepBot（`/home/swj/.local/opt/DeepBot/1.1.1` 与 `~/.deepbot` 均未改动）。
   - **macOS arm64 真实机器运行**：DMG 在 Linux 宿主通过 `aarch64-apple-darwin` 交叉编译、`rcodesign` ad hoc 验签与 7-Zip HFSX 容器 `13,666` 项回读核对，未在真实 Apple Silicon Mac 上挂载、安装或运行图形界面。
   - **Android 物理真机与联网语音识别**：覆盖升级与交互实测仅覆盖 Android 15 (API 35) 隔离模拟器，未覆盖物理手机、Android 9–14 真机及真实 API Key 联网语音识别。
2. **签名与分发限制**：
   - **Linux**：无代码签名（tar.gz）。
   - **macOS**：`DeepBot.app` 为本地 ad hoc 签名且未经 Apple 公证，首次在 Mac 打开可能触发 Gatekeeper 提示；内置 Node 保留官方 CMS 签名。
   - **Android**：沿用现有调试签名证书（SHA-256 `91029348...41bf`）以保证与已装版本无缝覆盖升级。
3. **磁盘与临时目录清理状态**：
   - 仓库 `dist/` 目录与 `/home/swj/.deepbot/backups/` 均保持空置（0 残留），`pnpm --silent verify env doctor` 的 `disk` 无 `nextAction`。
   - 位于仓库 `dist/` 之外的临时构建与回读目录 `/var/tmp/deepbot-pkg-1.3.2-20261129-160900` 按 `deleteFiles: false` 权限约束保留未删。

## 最终结论

- 代码检查与门禁：**通过**（发版前 `verify check` 16/16、pre-commit 14/14、严格补丁与源码副本门禁、Android `release` 门禁及基线更新后的最终 `verify check` 全过）。
- 三端打包与同源回读：**通过**（Linux/macOS/Android 全部为 `1.3.2`，Android `versionCode=11`，均来自提交 `6b08c6fd00dea3111f75d271321d976b096f15f5`，同源回读 `ALL_OK=True`）。
- Android 覆盖升级与界面实测：**通过**（`1.3.1` v10 → `1.3.2` v11 免重登升级与 10 张前后原图人工复核全过，`FATAL EXCEPTION = 0`、`unknown class = 0`）。
