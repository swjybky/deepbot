# Android 历史已交付功能迁移、入包与发包门禁全量只读审计报告

- **时间与时区**：2026-11-29 00:59 – 01:25 PST（`America/Los_Angeles`）
- **验证与审计人**：DeepBot 只读审计执行（主工作树 `/home/swj/project/deepbot`）
- **目标 / 范围**：只读全面核查历史所有有证据的 Android 已交付功能与样式，在**现主工作树**、**最近正式 APK**（`DeepBot-1.3.0-android.apk` v9）中的合回与入包情况，区分「实际遗漏」「已合入但未发包」「正式交付后新增」「有意替换」「已合入且已进包」；同时对现有发包门禁执行实证对抗用例（`G1a`–`G7` 与仓内门禁脚本），给出防复发结论与架构缺口。**严格不改动产品源码、门禁脚本、`test/patches-resolution.json`、`dist/`、`~/.deepbot` 及历史归档，不删除任何文件。**
- **代码基线与采样时点**：
  - Git HEAD：`4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`（叠加主工作树既有未提交功能改动）。
  - **语音输入前主工作树采样时点**：`2026-11-29T00:59:06-08:00`（`/var/tmp/deepbot-audit-bundle.wJIN9w` 现场执行 `nsh build apps/mobile --release` 生成字节码快照 `bundle.nshc` SHA-256 `39a1c30dcabb97fc4b529e1c7956868790aa9eea0c29936ba4a4faa0b98cb37d`）。
  - **并行任务边界**：并行任务「Android 聊天语音输入」于 `2026-11-29T01:11:22-08:00` 起在主工作树 `apps/mobile/` 落地语音输入新增文件与改动（`VoiceRecorder.java`、`voice.ts`、`voice-config.ts`、`VoiceFixture.tsx`、`voice.test.tsx` 及对 `App.tsx`/`MainActivity.java`/`Vault.java`/`AndroidManifest.xml`(`RECORD_AUDIO`)/`nsh.json`/`client.ts`/`storage.ts` 的增量改动），其改动属**正式交付后新增**且明确保持 `versionCode=9` / `versionName="1.3.0"` 与现有 `configChanges`，不计入历史迁移遗漏。
- **环境**：Linux x86_64；Android 15（API 35）隔离模拟器 `deepbot_qa_api35`（`emulator-5554`，`-read-only -no-window -no-audio -no-boot-anim -no-snapshot-save -gpu swiftshader_indirect`，`1080×2400`，`420 dpi`）；Node v26.13.1、`nsh 0.4.0`、Android SDK build-tools `36.0.0`。
- **隔离实验室路径（均保留，未触碰 `~/.deepbot` 或物理手机）**：
  - Pre-voice 构建快照：`/var/tmp/deepbot-audit-bundle.wJIN9w`
  - `configChanges` 密度重建对照实验（Exp A1/A2）：`/var/tmp/deepbot-audit-live-qa.ZBYCXb`
  - `PeerPanel` 空态验证（Exp B）：`/var/tmp/deepbot-audit-live-expb.fWaINO`
  - `FileViewer` 内嵌图 / PNG 缩放控件 / `PeerPanel` 进行中事项实测（Exp E）：`/var/tmp/deepbot-audit-live-expe.geBqTR`
- **历史归档参照（原始路径直接引用，未向仓库复制 APK 或历史源码）**：
  - 最近正式三端交付目录：`/home/swj/.local/share/deepbot-deliveries/release-1.1.0-20261128-172203/`
  - 历史归档与冻结副本目录：`/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/`
  - 既有 QA 临时 APK：`/var/tmp/deepbot-android-qa/DeepBot-Android-fixed.apk`、`/var/tmp/deepbot-android-status-qa/DeepBot-Android-status-qa.apk`、`/var/tmp/deepbot-icon-left-tilt-verify/DeepBot-Android.apk`
- **审计总结论**：
  1. **在「聊天状态」之外，现主工作树仍存在 3 项明确的历史「实际遗漏 / 回归」**：① `AndroidManifest.xml` 丢失 `1.2.1-style.1/2/3` 已交付的 6 项 `android:configChanges` 位（已于 Android 15 模拟器实测触发 `MainActivity` 销毁重建）；② `215530` 引入 `FileViewer` Markdown 内嵌图渲染后，Android 端未传 `markdownImageSource` 且未保持安全降级，打开含相对/本地图片引用的 Markdown 时渲染红色错误框「无法加载内嵌图片」与死「重试」按钮（已在 Android 15 模拟器实机复现）；③ `063500` 冻结交付中已落地的跨端 `relay-recovery.patch`（Coordinator `latestOpenLane` 新旧连接路由 + `RelayClient` pong/open 超时与 `reconnecting` 状态）完全未合回现主工作树及 17:22 正式包。此外主工作树仍保留 `versionCode=9 / 1.3.0` 与陈旧的 `apps/mobile/README.md`、`test/patches-resolution.json`。
  2. **最近正式 `1.3.0` APK（`bc4431f61e64`）整段丢失 `1.2.1-progress.2` 与 `1.2.1-style.1/2/3`（以及同期 17:22 PC Linux 正式包缺失 `chat-tools.ts`）**：尽管 18:55 与 23:33 已合入主工作树，但连同 `232743` 左倾图标、`224030` `PeerPanel` 改版、`230223` `FileViewer` 图标按钮均**未重新正式发包**。
  3. **现有发包门禁「不能」可靠挡住已知回退、新发现遗漏或旧源码构包**：实测 `G1a`、`G3b`、`G3c`、`G4a`、`G5`、`G6a`、`G6b`、`G7` 全部返回 `ok: true`（退出码 `0`）；门禁存在 6 类结构性缺口，且当前 `node scripts/check-source-copies.mjs --patches` 已处于 `exit 1`（11/14 份补丁阻断）。

---

## 一、审计用 APK、源码采样时点与聊天状态修复包精确核对

本次实机验证与二进制对照所使用的临时 APK 为 `232743` 交付校验产物 **`QA-icon-left-tilt`**（[DeepBot-Android.apk](/var/tmp/deepbot-icon-left-tilt-verify/DeepBot-Android.apk)，`mtime: 2026-11-28T23:29:24-08:00`，SHA-256 `81d8560d759c6b1bd67b4e91a5e88932ddcb5e1fff49c4e9017b15dc1743c1d9`）。经与 00:59:06 主工作树现场编译产物（`/var/tmp/deepbot-audit-bundle.wJIN9w/`）及 23:23:34 聊天状态修复包 **`QA-status-motion`**（[DeepBot-Android-status-qa.apk](/var/tmp/deepbot-android-status-qa/DeepBot-Android-status-qa.apk)，SHA-256 `fa31a71e0d3edefee065cf023941faf0fcca382c993b02a9e0000cdfc8832b38`）逐条目哈希比对（完整数据见 [artifacts/apk-and-build-audit.json](artifacts/apk-and-build-audit.json)）：

| 核对对象 / ZIP 条目 | Pre-voice 主工作树快照 (`00:59:06`) | `QA-icon-left-tilt` (`23:29:24`) | `QA-status-motion` (`23:23:34`) | 一致性结论 |
|---|---|---|---|---|
| `assets/nsh/bundle.nshc` | `170,073 B` / `39a1c30dcabb...` | `170,073 B` / `39a1c30dcabb...` | `170,073 B` / `39a1c30dcabb...` | **三者逐字节完全一致**（已含 `233300` `PulsingDots` 状态修复） |
| `assets/nsh/app.json` | `27 B` / `9537e230457b...` | `27 B` / `9537e230457b...` | `27 B` / `9537e230457b...` | **三者逐字节完全一致** |
| `assets/nsh/capabilities.json` | `941 B` / `7c85d8251c6b...` | `941 B` / `7c85d8251c6b...` | `941 B` / `7c85d8251c6b...` | **三者逐字节完全一致** |
| `AndroidManifest.xml`（编译后） | — | `2,396 B` / `c848b2d45438...` | `2,396 B` / `c848b2d45438...` | **两包逐字节一致**（同为 `v9 / 1.3.0`，`configChanges=0x000006a0`） |
| `classes.dex` / `resources.arsc` | — | `382,276 B` / `880144088133...` & `1,208 B` / `a0965859745e...` | 同左 | **两包逐字节一致** |
| `lib/arm64-v8a/libnsh.so` / `x86_64` | — | `49,242,648 B` / `50,694,784 B` | 同左 | **两包逐字节一致** |
| `res/drawable/deepbot.png` | — | `7,003 B` / `5ab812851e5b...` | `6,765 B` / `10574b62fdf9...` | **仅此处不同**：左倾斜眼 vs 右探头 |
| `res/drawable/deepbot_foreground.xml` | — | `1,292 B` / `4a6a1af063d5...` | `1,252 B` / `d81a42989342...` | **仅此处不同**：左倾斜眼 vs 右探头 |
| `res/drawable/deepbot_monochrome.xml` | — | `1,208 B` / `e95e8c6b22d7...` | `1,156 B` / `49bf29cf81df...` | **仅此处不同**：左倾斜眼 vs 右探头 |
| `META-INF/{MANIFEST.MF,ANDROIDD.SF,ANDROIDD.RSA}` | — | 随图标重签更新 | 旧签名条目 | 因上述 3 个图标文件变更重签产生 |

> **核实结论**：`QA-icon-left-tilt` 与 `QA-status-motion` 全包仅 **6 个 ZIP 条目**有差异（3 个应用图标文件 + 3 个 JAR 签名文件）；`QA-icon-left-tilt` 完整继承 `233300` 聊天状态修复并忠实等价于 `00:59:06` 语音修改前的主工作树。

---

## 二、历史与当前 12 份 APK 二进制谱系对照

全部 12 份 APK 均使用包名 `app.deepbot.mobile`、`minSdkVersion=28`、`targetSdkVersion=35`、`arm64-v8a` + `x86_64` 与同一调试签名证书（SHA-256 `9102934878e7345c613e26e40f7d364ec733c49099ddc20f888735d4784341bf`）。完整标记矩阵见 [artifacts/apk-and-build-audit.json](artifacts/apk-and-build-audit.json)。

| 版本标签 | `vCode` | 产物路径 | APK SHA-256 (前12) | `bundle.nshc` (前12) | `configChanges` (aapt2) | 关键事实 |
|---|---:|---|---|---|---|---|
| `1.0.0` | 1 | [1.0.0/DeepBot-Android.apk](/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/mobile/1.0.0/DeepBot-Android.apk) | `778613888367` | `87e5e42842ac` | `0x000006a0` | 旧配对码版（`MobileHttp.java`） |
| `1.1.0` | 2 | [mobile/DeepBot-Android.apk](/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/mobile/DeepBot-Android.apk) | `041ed1e68b9e` | `aa3b476db310` | `0x000006a0` | 统一账号登录 + 双 WS 加密中继 |
| `1.2.0` | 3 | [1.2.0/DeepBot-Android.apk](/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/mobile/1.2.0/DeepBot-Android.apk) | `f45abda31bb0` | `8d8bb4eec4a4` | `0x000006a0` | 图文发送/相册缩放/草稿/API<31 选区粘贴 |
| `1.2.1-progress.1` | 4 | [1.2.1-progress.1/DeepBot-Android.apk](/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/mobile/1.2.1-progress.1/DeepBot-Android.apk) | `1aad847d3984` | `82c81fec4145` | `0x000006a0` | 过渡预览版（缺 1.2.0 最终 API 30 补丁） |
| `1.2.1-progress.2` | 5 | [1.2.1-progress.2/DeepBot-Android.apk](/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/mobile/1.2.1-progress.2/DeepBot-Android.apk) | `99637cba6cd8` | `b7e59e7b445f` | `0x000006a0` | 完备 `ReplyProgress` + PC `chatTools` 基线 |
| `1.2.1-style.1` | 6 | [1.2.1-style.1/DeepBot-Android.apk](/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/mobile/1.2.1-style.1/DeepBot-Android.apk) | `e696413c89d5` | `723e9867dbe9` | **`0x40001ff0`** | 首版悬浮渐隐 + 置顶放大 + 10 项 `configChanges` |
| `1.2.1-style.2` | 7 | [1.2.1-style.2/DeepBot-Android.apk](/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/mobile/1.2.1-style.2/DeepBot-Android.apk) | `814ed39cd5a5` | `a60ada561f75` | **`0x40001ff0`** | 合并 `progress.2` + `style.1`（对应提交 `fa61c0b`） |
| `1.2.1-style.3` | 8 | [1.2.1-style.3/DeepBot-Android.apk](/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/mobile/1.2.1-style.3/DeepBot-Android.apk) | `137f66d3c5e5` | `f3c9eb89f445` | **`0x40001ff0`** | **无报告无 patch**；源码存证于 `mobile-style2/source` 未提交改动 |
| **`RELEASE-1.3.0`（最近正式）** | **9** | [DeepBot-1.3.0-android.apk](/home/swj/.local/share/deepbot-deliveries/release-1.1.0-20261128-172203/DeepBot-1.3.0-android.apk) | **`bc4431f61e64`** | **`124d3f35c5dd`** | **`0x000006a0`** | 17:34 正式发布；整段丢失 `progress.2` + `style.1~3` 且回退「电脑正在回复…」 |
| `QA-fixed` | 9 | [DeepBot-Android-fixed.apk](/var/tmp/deepbot-android-qa/DeepBot-Android-fixed.apk) | `adcf10ecc438` | `b8f2c3844e29` | **`0x000006a0`** | 18:55 合回包；仍含可见 `发送中`/`正在思考`，已漏 `configChanges` |
| `QA-status-motion` | 9 | [DeepBot-Android-status-qa.apk](/var/tmp/deepbot-android-status-qa/DeepBot-Android-status-qa.apk) | `fa31a71e0d3e` | `39a1c30dcabb` | **`0x000006a0`** | 23:23 `PulsingDots` 修复包（旧右探头图标） |
| `QA-icon-left-tilt` | 9 | [DeepBot-Android.apk](/var/tmp/deepbot-icon-left-tilt-verify/DeepBot-Android.apk) | `81d8560d759c` | **`39a1c30dcabb`** | **`0x000006a0`** | **本次实机审计包**（左倾图标 + `00:59:06` 主工作树同源字节码） |

---

## 三、全量 17 项历史 Android 已交付功能与样式逐项核对清单

| # | 功能 / 样式项 | 历史基线与证据 | 现主工作树状态 | 最近正式 APK (`1.3.0` v9) 状态 | 归类 | 验证依据与覆盖盲区 |
|---|---|---|---|---|---|---|
| 1 | **`AndroidManifest.xml` 完整 10 项 `configChanges` 防界面重建** | `1.2.1-style.1/2/3`（`aapt2` 位掩码 `0x40001ff0`：`keyboard\|keyboardHidden\|navigation\|orientation\|screenSize\|smallestScreenSize\|screenLayout\|density\|fontScale\|uiMode`；见 [202800 report](../../../mobile/2026-11-27/202800-android-style/report.md) 与 [mobile-style2/source/apps/mobile/android-host/AndroidManifest.xml](/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/mobile-style2/source/apps/mobile/android-host/AndroidManifest.xml#L7)） | **丢失 6 项**：[AndroidManifest.xml](/home/swj/project/deepbot/apps/mobile/android-host/AndroidManifest.xml#L8) 仅保留 `keyboardHidden\|orientation\|screenSize\|uiMode`（`0x000006a0`），丢失 `keyboard\|navigation\|smallestScreenSize\|screenLayout\|density\|fontScale`；[references/features/android.md](/home/swj/project/deepbot/references/features/android.md) 对应说明丢失；[test/patches-resolution.json](/home/swj/project/deepbot/test/patches-resolution.json) 误以 `superseded` 核销；连带放大 [PreviewFiles.java](/home/swj/project/deepbot/apps/mobile/android-host/java/app/deepbot/mobile/PreviewFiles.java#L83) 未走 `background()` 保护的 `RejectedExecutionException` 风险 | **缺失**（`aapt2` 实测 `0x000006a0`） | **实际遗漏** | **Android 15 模拟器实机复现**：`wm density 480` 后，`1.2.1-style.3` 保持 `Local Activity 369b69d` 不重建；现主树包 `QA-icon-left-tilt` 触发 `MainActivity` 销毁重建（`369b69d → d72c283`，logcat 出现 `WindowManager: finishDrawing of relaunch`） |
| 2 | **`FileViewer` Markdown 内嵌本地/相对图片渲染与降级** | `075600` / [file-preview-v1](/home/swj/project/deepbot/reports/file-preview-v1/report.md) 原定为安全文本降级（不加载内嵌图）；`215530` 桌面改为 `<MarkdownImage>` 原位渲染 | **回归报错**：[FileViewer.tsx](/home/swj/project/deepbot/apps/desktop/ui/components/FileViewer.tsx#L11-L12) 无条件使用 `<MarkdownImage ... source={p.markdownImageSource} />`，而 [App.tsx](/home/swj/project/deepbot/apps/mobile/App.tsx#L665) 未传 `markdownImageSource`，命中 [MarkdownImage.tsx](/home/swj/project/deepbot/apps/desktop/ui/components/MarkdownImage.tsx#L72-L79) 恒定进入 error 状态并显示失效「重试」按钮 | 无此报错（`1.3.0` 尚为 `215530` 前的安全文本降级） | **实际遗漏 / 回归** | **Android 15 模拟器实机复现**：打开含 `![架构图](sample.png)` 的工作区 `.md` 文件，界面渲染红字 `架构图：无法加载内嵌图片` + 死 `重试` 按钮（见第四节截图 `04-fileviewer-md-inline-img.png`） |
| 3 | **跨端中继断线恢复与重叠 socket 路由（`relay-recovery.patch`）** | `063500` 冻结交付（[063500 report](/home/swj/project/deepbot/test/release/2026-11-27/063500-frozen-upgrade/report.md) 与 [relay-recovery.patch](/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/reconnect-20261127-1301/relay-recovery.patch)） | **完全缺失**：[server.ts](/home/swj/project/deepbot/packages/coordinator/src/server.ts) 无 `latestOpenLane`，[relay-client.ts](/home/swj/project/deepbot/packages/agent/src/multihost/relay-client.ts) 无 `CONTROL_PONG_TIMEOUT_MS`、`CONTROL_OPEN_TIMEOUT_MS`、`reconnecting` | **缺失**（同期 17:22 正式 Linux 包 `DeepBot-1.1.0-linux-x64.tar.gz` 内相关符号检索全部为 `false`） | **实际遗漏（跨端基础设施）** | 源码与 tarball 静态核对确认：`063500/source` 为全 `true`，`044257/source`、现主工作树与 17:22 正式包均为 `false`；**盲区**：未在公网弱网环境实测 |
| 4 | **聊天回复中 / 发送中状态表达（已知回退对照基线）** | `1.2.1-progress.2` / `style.2` / `style.3`（`ReplyProgress` + PC `chatTools`）；`233300` 对齐桌面 `PulsingDots` 移除可见过程文字 | **已合入最新替换态**：[ReplyProgress.tsx](/home/swj/project/deepbot/apps/mobile/ui/ReplyProgress.tsx) 与 `App.tsx` 使用 `PulsingDots`（`mobile-thinking-dot`/`mobile-sending-dot`），保留无障碍标签与失败 `mobile-notice`+「重试」；PC [chat-tools.ts](/home/swj/project/deepbot/packages/agent/src/runtime/chat-tools.ts) 已在主树 | **回退且未进包**：`1.3.0` APK 含 `电脑正在回复…`（UTF-16LE）与 `发送中`，无 `mobile-reply-progress`；同期 Linux 正式包也缺失 `chat-tools.ts` | **已合入但未发包（相对 `progress.2` 属有意替换）** | `bundle.nshc` UTF-16LE/UTF-8 扫描 + [233300 report](../../2026-11-28/233300-android-chat-status-motion/report.md) + `chat-status.test.mjs` |
| 5 | **首页置顶 Bot 放大无边框无横线 + 普通列表摘要清洗** | `1.2.1-style.1/2/3`（76dp 头像、去分割线/白底描边、48dp 普通行、`plainSummary`、无历史不显创建时间、「暂无消息」） | **已合入**：[App.tsx](/home/swj/project/deepbot/apps/mobile/App.tsx#L139)（`mobile-pinned-bots` 无 `border-b`/`bg-card`/`border`）与 [text.ts](/home/swj/project/deepbot/apps/mobile/ui/text.ts) | **缺失 / 回退**：`1.3.0` APK 为 `073500` 白底描边卡片与底横线，无 `plainSummary` | **已合入但未发包（相对 `073500` 卡片样式属有意替换）** | `bundle.nshc` 标记比对 + [185500 report](../../2026-11-28/185500-android-style3-merge-fix/report.md) + 本次截图 `01-home.png` |
| 6 | **聊天页顶部悬浮渐隐遮罩、内容端滚动修正、块级 Markdown 防塌缩** | `1.2.1-style.1/2/3`（`fade()` `linear-gradient`、`shadow-float`、`pointerEvents:"box-none"`、全高 `Scroll`、`end()` 计算、`hasBlockMarkdown` `w-[85%]` + [nsh.json](/home/swj/project/deepbot/apps/mobile/nsh.json#L20-L27) 字体/圆角/阴影表） | **已合入**：[App.tsx](/home/swj/project/deepbot/apps/mobile/App.tsx#L120)、[text.ts](/home/swj/project/deepbot/apps/mobile/ui/text.ts)、`nsh.json` 完整保留 | **全部缺失**：`1.3.0` APK 无 `linear-gradient`、`shadow-float`，仍为实底固定顶栏 | **已合入但未发包** | `bundle.nshc` 二进制扫描 + `185500` 截图 + `text.test.mjs` + 本次截图 `02-chat.png` |
| 7 | **聊天顶栏中胶囊进配置 + 右上 `⋯` 原地事项与例行浮层** | `1.2.1-style.3`（`mobile-chat-config` 进配置，右上 `⋯` 仅「正在做」）；`185500` 升级为「事项 + 例行」双区实时订阅 | **已合入并扩展**：`App.tsx`（`mobile-chat-config` / `mobile-chat-activity` / `mobile-activity-works`）+ [activity-menu.ts](/home/swj/project/deepbot/apps/mobile/ui/activity-menu.ts) | **全部缺失**：`1.3.0` APK 无 `mobile-chat-config`、`mobile-chat-activity`、`mobile-activity-list` | **已合入但未发包（浮层由仅事项扩展为事项+例行）** | `bundle.nshc` 二进制扫描 + `activity-menu.test.mjs` + `185500` 实测 |
| 8 | **`Detail` 紧凑分段胶囊、`AccountPage` 设备分组卡、`Create` 表单视觉** | `1.2.1-style.1/2/3`（30dp 头像 + 分段胶囊 tab、`AccountPage` 在线/离线圆点+描边退出、`Create` 勾选与空态） | **已合入**：[App.tsx](/home/swj/project/deepbot/apps/mobile/App.tsx#L157) | **缺失**：`1.3.0` APK 为旧版布局 | **已合入但未发包** | `mobile-style2/source` 逐行 diff + 本次截图 `03`/`06` 顶栏验证 |
| 9 | **`MainActivity.background()` 销毁态 `RejectedExecutionException` 防护** | `1.2.1-style.1/2/3` | **已合入**：[MainActivity.java](/home/swj/project/deepbot/apps/mobile/android-host/java/app/deepbot/mobile/MainActivity.java#L110-L112)（注：未覆盖 `PreviewFiles.java:83`） | **缺失**：`1.3.0` APK `classes.dex` 无 `RejectedExecutionException` 防护 | **已合入但未发包（`PreviewFiles` 仍有同类盲区）** | `classes.dex` 符号扫描 `RejectedExecutionException=false`（`1.3.0`）vs `true`（`QA-icon-left-tilt`） |
| 10 | **1.0 / 1.1 / 1.2 核心基座（账号/中继/图文附件/相册缩放/API<31 粘贴/草稿/旧版升级）** | `1.0.0`→`1.1.0`→`1.2.0`（[052000](../../../mobile/2026-11-27/052000-android-client/report.md)、[075000](../../../mobile/2026-11-27/075000-account-relay/report.md)、[200200](../../../mobile/2026-11-27/200200-android-attachments/report.md)） | **完整保留**（旧 `1.0.0` 配对与 `MobileHttp.java` 已在 `1.1.0` 按设计替换） | **已进包** | **已合入且已进包** | `relay.test.mjs` 通过；**盲区**：Android 9–11 `legacyPaste` 自 `1.2.1-style.2` 后未在低版本系统复测 |
| 11 | **Edge-to-Edge 全屏沉浸 + 消息长按引用/复制 + 固定 `"D"` 头像（44dp）** | `073500`（[report](../../2026-11-28/073500-android-chat-actions-edge/report.md)）+ `080500`（[report](../../2026-11-28/080500-android-avatar-d/report.md)） | **已合入**：[MainActivity.java](/home/swj/project/deepbot/apps/mobile/android-host/java/app/deepbot/mobile/MainActivity.java#L77-L107)、[client.ts](/home/swj/project/deepbot/apps/mobile/ui/client.ts)、`App.tsx` | **已进包** | **已合入且已进包（替代 `style.1~3` 52dp 首字母头像及 `icons.ts` `user` 图标属有意替换）** | `classes.dex` 含 `applyEdgeToEdge` + `bundle.nshc` 含 `mobile-message-menu` + `185500` 像素实测 |
| 12 | **Android `MobileAttentionCard`（Bot 提问/确认卡）** | `220153`（[report](../../../attention/2026-11-27/220153-t3-question-chat-reply-fix/report.md)） | **已合入**：[AttentionCard.tsx](/home/swj/project/deepbot/apps/mobile/ui/AttentionCard.tsx) + `App.tsx` | **已进包**（`bundle.nshc` 含 `mobile-attention-`） | **已合入且已进包** | 仅有 `attention.test.mjs` 单测；**盲区：从未在 Android 模拟器/真机做 UI 端到端实测** |
| 13 | **内置只读 `FileViewer` 基础框架与私密租赁桥（文本/图片/视频）** | `075600` / `075906` / [file-preview-v1](/home/swj/project/deepbot/reports/file-preview-v1/report.md) | **已合入**：[PreviewFiles.java](/home/swj/project/deepbot/apps/mobile/android-host/java/app/deepbot/mobile/PreviewFiles.java)、[PrivatePlayer.java](/home/swj/project/deepbot/apps/mobile/android-host/java/app/deepbot/mobile/PrivatePlayer.java)、[FileViewer.tsx](/home/swj/project/deepbot/apps/desktop/ui/components/FileViewer.tsx) | **已进包** | **已合入且已进包**（主树受第 #2 项 Markdown 内嵌图回归影响） | 本次 Android 15 模拟器实测 PNG/MD 加载正常；**盲区**：MP4 视频硬解本次未重测 |
| 14 | **左倾扁平 2D Adaptive App 图标** | `184500` → `232743`（[report](../../../system-icon/2026-11-28/232743-candidate-a-left-tilt/report.md)） | **已合入**：`apps/mobile/android-host/res/drawable*` 全部更新 | **未进包**（`1.3.0` APK 为旧 3D 图标） | **正式交付后新增** | `232743` 报告验证 + 本审计 APK 比对；未测第三方厂商 ROM 桌面自适应裁切与单色主题 |
| 15 | **`PeerPanel.tsx` 统一桌面/远端「动态」与「例行」视觉** | `224030`（[report](../../../multi-machine/2026-11-28/224030-peer-activity-style/report.md)） | **已合入**：[PeerPanel.tsx](/home/swj/project/deepbot/apps/desktop/ui/components/PeerPanel.tsx)（`ActivityCard`/`PulsingDots`/`EmptyState`/`PeerRoutineEmpty`） | **未进包** | **正式交付后新增** | **本次补测通过**：Android 15 模拟器实测空态与进行中卡片（见截图 `03`/`06`），`unknown_class=0`、`FATAL=0` |
| 16 | **`FileViewer.tsx` 居中媒体舞台与纯图标 `IconButton` 缩放/播放控制** | `230223`（[report](../../../file-preview/2026-11-28/230223-local-open-and-media-preview/report.md)） | **已合入**：[FileViewer.tsx](/home/swj/project/deepbot/apps/desktop/ui/components/FileViewer.tsx#L67-L72) | **未进包** | **正式交付后新增** | **本次补测通过**：Android 15 模拟器 PNG 预览与缩放/复位 `IconButton` 正常渲染（见截图 `05`），`unknown_class=0`、`FATAL=0`；*注：按钮为桌面 `size-9`（36dp），略低于移动端 44dp 触控规范* |
| 17 | **聊天消息内嵌 Markdown 图片（`MarkdownText`）** | `215530`（[report](../../../file-preview/2026-11-28/215530-markdown-inline-images/report.md)） | **仅桌面接入**：[App.tsx](/home/swj/project/deepbot/apps/mobile/App.tsx#L315) 仍直接传 `<TextView markdown={props.msg.text} ...>`，未接入 `MarkdownText`/`markdownImageSource` | 不适用（桌面 21:55 新增） | **正式交付后新增（未同步移动端）** | 源码核对确认移动端未接入聊天内嵌图（与第 #2 项 `FileViewer` 已强制切换 `MarkdownImage` 不同，聊天气泡未报错） |

> **主工作树元信息陈旧（发包前必改，均不在 17 项历史功能差异内）**：
> - `apps/mobile/android-host/AndroidManifest.xml` 与 `apps/mobile/nsh.json` 仍停留在 **`versionCode=9` / `versionName="1.3.0"`**（与有缺陷的正式包 `1.3.0` 同号，下轮正式发布前必须递增至 `>= 10`）。
> - [apps/mobile/README.md](/home/swj/project/deepbot/apps/mobile/README.md) 第 7、25、36 行仍写旧路径 `dist/mobile/1.2.0/DeepBot-Android.apk` 与 `1.1.0 -> 1.2.0` 说明。
> - [test/patches-resolution.json](/home/swj/project/deepbot/test/patches-resolution.json) 因 18:55 之后 `PeerPanel`（`224030`）与 `ReplyProgress`（`233300`）继续演化而全部失效（见第五节 `REPO-PATCHES`）。

---

## 四、隔离 Android 15 模拟器实机证据（Activity 重建对照与界面截图）

### 1. `configChanges` 显示密度变更 Activity 重建对照

对两份 APK 分别冷启动后执行 `adb -s emulator-5554 shell wm density 480`（随后 `reset`），捕获 `dumpsys activity top` / `activities` 与 `logcat`：

| 对比组 | 安装 APK | `configChanges` (`aapt2`) | 改密度前 `MainActivity` 实例 | 改密度后 `MainActivity` 实例 | `logcat` 关键行为 |
|---|---|---|---|---|---|
| **历史基线 `1.2.1-style.3`** | `1.2.1-style.3` (v8) | **`0x40001ff0`**（10 项全量） | `pid=3052`，`Local Activity 369b69d`（[前日志](logs/exp-a1-style3-before-density.txt)） | `pid=3052`，`Local Activity 369b69d` **未变**（[后日志](logs/exp-a1-style3-after-density.txt)） | `MainActivity` 无 `finishDrawing of relaunch`、`Setting back callback null`（[logcat](logs/exp-a1-style3-logcat.txt)） |
| **现主树等价包 `QA-icon-left-tilt`** | `QA-icon-left-tilt` (v9) | **`0x000006a0`**（缺 6 项） | `pid=3165`，`Local Activity 369b69d`（[前日志](logs/exp-a2-main-before-density.txt)） | `pid=3165`，`Local Activity d72c283` **实例销毁重建**（[后日志](logs/exp-a2-main-after-density.txt)） | `WindowManager: finishDrawing of relaunch: Window{a37955b u0 app.deepbot.mobile/app.deepbot.mobile.MainActivity} 27ms`（[logcat](logs/exp-a2-main-logcat.txt)） |

### 2. `FileViewer` 内嵌图回归复现 & `PeerPanel` / PNG `IconButton` 实机截图

全程 `logcat`（[logs/exp-e-ui-logcat.txt](logs/exp-e-ui-logcat.txt)）检出：**`unknown class = 0`、`FATAL EXCEPTION = 0`、`RejectedExecutionException = 0`**；界面节点汇总见 [artifacts/exp-e-ui-summary.json](artifacts/exp-e-ui-summary.json)。

| 检查项 | 原生截图 | 实机观测与 XML 节点证据 |
|---|---|---|
| 首页置顶无边框去横线 + 固定 `D` | ![01-home](screenshots/01-home.png) | 首页顶部为 `D` 与 `+`，置顶头像放大且无底横线/描边白底 |
| 聊天渐隐悬浮顶栏 + 中胶囊 + 右上 `⋯` | ![02-chat](screenshots/02-chat.png) | `mobile-chat-header` 悬浮渐隐，测试链接消息气泡点击进入预览 |
| `PeerPanel` 空态（`224030` 改版） | ![03-peer-panel-activity-empty](screenshots/03-peer-panel-activity-empty.png) | 空态虚线框 `暂无进行中的事项` + 实线 `暂无例行` + `AuditPC` + `已结束` |
| `FileViewer` Markdown 内嵌图回归 | ![04-fileviewer-md-inline-img](screenshots/04-fileviewer-md-inline-img.png) | 打开 `inline-img.md` 后出现 `markdown-image-error`：**红字「架构图：无法加载内嵌图片」+ 死「重试」按钮**（[04-md-final.xml](artifacts/04-md-final.xml)） |
| `FileViewer` PNG `IconButton`（`230223`） | ![05-fileviewer-png-iconbuttons](screenshots/05-fileviewer-png-iconbuttons.png) | `preview-image-stage` 居中显示 PNG，底部 `preview-zoom-out/in/reset` 与 `100%` 完整渲染（[05-png-final.xml](artifacts/05-png-final.xml)） |
| `PeerPanel` 进行中事项（`224030`） | ![06-peer-panel-active-work](screenshots/06-peer-panel-active-work.png) | 卡片正常显示 `核对 Android 回归项` 与右侧 `PulsingDots` 动画三点（[06-peer-panel-final.xml](artifacts/06-peer-panel-final.xml)） |

---

## 五、现有发包门禁实测矩阵与防复发结论

### 1. 门禁实测矩阵（实际运行记录）

原始命令输出、结构化摘要与补丁详情见 [artifacts/gate-verification.json](artifacts/gate-verification.json)、[artifacts/patches-audit.json](artifacts/patches-audit.json) 与 [logs/gate-runs.log](logs/gate-runs.log)。

| 用例编号 | 执行方式与对比双方 | 退出码 | `ok` | 关键输出 / 报错明细 | 拦截结论与暴露缺口 |
|---|---|---|---|---|---|
| **`G1a`** | `--deliveries-dir ~/.local/share/deepbot-deliveries --candidate RELEASE-1.3.0 (v9)` | **`0`** | **`true`** | `errors: []`，自动选中 `RELEASE-1.3.0 (v9)` 作基线 | **致命漏放行**：问题正式包污染了目录最高 `versionCode` 且脚本允许 `candidate.vCode == baseline.vCode` |
| **`G1b`** | `--baseline 1.2.1-style.3 (v8) --candidate RELEASE-1.3.0 (v9)` | `1` | `false` | 报错丢失 10 项 `testID` 与 6 项 `REQUIRED_FEATURE_MARKERS` | 仅当人工显式指定未受污染的 `style.3` 作基线时才拦截 17:22 事故 |
| **`G2`** | `--baseline 1.2.1-style.3 (v8) --candidate 1.2.0 (v3)` | `1` | `false` | `versionCode 倒挂 (3 < 8)` + 丢失 12 项 `testID` 与 6 项特性 | 显式旧版降级可拦截（但未检验实际升级包同源性） |
| **`G3a`** | `--baseline 1.2.1-style.3 (v8) --candidate QA-icon-left-tilt (v9)`（无豁免文件） | `1` | `false` | 仅报错 `丢失既有入口 testID：mobile-pinned` | **完全漏检** 6 项丢失的 `configChanges` 与 `FileViewer` Markdown 内嵌图回归 |
| **`G3b`** | `--baseline 1.2.1-style.3 (v8) --candidate QA-icon-left-tilt (v9)` + `--allow-removed allow.json` | **`0`** | **`true`** | `errors: []` | **漏放行**：带重构豁免即放行含 `configChanges` 丢失与内嵌图报错的包 |
| **`G3c`** | `--baseline RELEASE-1.3.0 (v9) --candidate QA-icon-left-tilt (v9)` | **`0`** | **`true`** | `errors: []` | **漏放行**：放行 `versionCode=9 == 9` 未递增、丢 `configChanges` 且内嵌图报错的包 |
| **`G4a`** | `--baseline QA-icon-left-tilt (v9) --candidate QA-status-motion (v9)`（含旧右探头图标） | **`0`** | **`true`** | `errors: []` | **漏放行**：不校验 `res/drawable*` 图标资源回退 |
| **`G5`** | `--baseline 1.2.1-style.3 (v8) --repo /home/swj/project/deepbot` + `--allow-removed` | **`0`** | **`true`** | `errors: []` | **漏放行**：主工作树直查也无法拦截 `configChanges` 丢失与 `FileViewer` 回归 |
| **`G6a`** | `--baseline 1.2.1-style.3 (v8) --candidate QA-fixed (v9, 18:55)`（不传 `--repo`） | **`0`** | **`true`** | `errors: []` | **漏放行**：`check-android-release.mjs:358` 在传 `--candidate` 时把 `repoForStyle` 置 `null` 跳过源码样式检查 |
| **`G6b`** | `--baseline 1.2.1-style.3 (v8) --repo <现主工作树> --candidate QA-fixed (v9, 18:55)` + `--allow-removed` | **`0`** | **`true`** | `errors: []`（尽管 `QA-fixed` `bundle.nshc`=`b8f2c384` 与主树 `39a1c30d` 不一致且含 UTF-16LE `发送中`/`正在思考`） | **致命漏放行**：**无「源码 ↔ APK」同源性校验**，且 `inspectApk` 仅用 `latin1` 解码 `bundle.nshc`，对 UTF-16LE 中文状态文案完全失明 |
| **`G7`** | `--baseline 1.2.1-style.3 (v8) --repo cleanup/.../mobile-style2/source (v8)` | **`0`** | **`true`** | `errors: []` | **致命漏放行**：直接从旧冻结源码目录构包（丢失全部 `1.3.0` 新能力）门禁依然返回通过 |
| **`REPO-PATCHES`** | `node scripts/check-source-copies.mjs --patches --json` | **`1`** | **`false`** | **11/14 份补丁阻断**（含 3 份 mobile 补丁核销无效 + 8 份非 mobile 补丁） | 常规检查未跑 `--patches` 导致 [patches-resolution.json](/home/swj/project/deepbot/test/patches-resolution.json) 悄悄失效；且 `superseded` 只核元数据不核行为 |
| **`REPO-COPIES`** | `node scripts/check-source-copies.mjs` | `0` | `true` | `没有附加工作树或仓库副本。` | 只扫仓库内部与 `.git/worktrees`，扫不到 `~/.local/share/deepbot-deliveries/cleanup-...` 外部源码副本 |
| **`REPO-RULES`** | `node scripts/check-rules.mjs` | `0` | `true` | `24 条机器规则已登记到 rules/README.md` | [.lint/source.json](/home/swj/project/deepbot/.lint/source.json) 对 `apps/mobile` 规则覆盖为 **0** |
| **`REPO-FEATURE-MAP`** | `node scripts/check-feature-map.mjs` | `0` | `true` | `14 个功能页覆盖全部 61 个界面入口和协议命令` | 仅扫描桌面 `apps/desktop/ui/state/ui.ts` + `protocol.ts`，对 Android 覆盖为 **0** |
| **`REPO-RULES-TEST`** | `node --test scripts/check-rules.test.mjs` | `0` | `true` | `7/7` 单测通过 | 未覆盖上述 6 类新暴露漏洞 |
| *00:59 移动快照* | `nsh check apps/mobile` & `node --test apps/mobile/tests/*.test.mjs` | `0` | `true` | 零诊断；`13/13` 移动单测通过（语音改动前记录） | **未接入 `pnpm verify check` 与 `isolation.mjs`** |

### 2. 防复发总结论与 6 类结构性缺口

- **最终结论**：**现有发包门禁「不能」可靠拦住已知回退、新发现遗漏，或从旧源码副本构建的回退包。**
- **6 类已实证缺口**：
  1. **门禁未接进主构建与 CI 闭环**：[build.sh](/home/swj/project/deepbot/apps/mobile/android-host/build.sh) 零校验；[checks.mjs](/home/swj/project/deepbot/tools/control/checks.mjs#L171-L207)（`pnpm verify check`）不跑 `nsh check apps/mobile`、`apps/mobile/tests/*.test.mjs` 与 `--patches`；[isolation.mjs](/home/swj/project/deepbot/tools/control/isolation.mjs#L93) 只带了 `apps/mobile/tests`，漏带 `apps/mobile/App.tsx`/`ui`/`android-host`；`.lint/source.json` 与 `check-feature-map.mjs` 对移动端覆盖为 `0`；[release.yml](/home/swj/project/deepbot/.github/workflows/release.yml) 无 Android 构建/发布校验。
  2. **基线选择与版本号比较缺陷**：`--deliveries-dir` 按最高 `versionCode` 选单一 APK，会被已发布的坏包（`1.3.0` v9）污染；且未强制 `candidate.versionCode > baseline.versionCode`。
  3. **缺乏「源码 → APK」同源性 proof**：不比对候选 APK 内 `bundle.nshc`、`capabilities.json`、`AndroidManifest.xml` 与当前主工作树实际编译产物是否一致；且传 `--candidate` 时跳过源码样式检查（`G6a`/`G6b`）。
  4. **APK 解析与编码盲区**：`parseAxmlManifest` 不检查 `<activity>` 的 `configChanges` 与安全属性；`inspectApk` 仅以 `latin1` 解码 `bundle.nshc` 看不见 UTF-16LE 中文禁用词（如 `发送中`/`电脑正在回复`/`正在思考`）；不查 `res/drawable*` 图标资源与共享组件（`FileViewer`/`PeerPanel`）必需 props 契约。
  5. **`check-source-copies.mjs` 存在外部副本与无补丁交付盲区**：默认模式扫不到 `~/.local/share/deepbot-deliveries/cleanup-...` 下的源码树；`--patches` 扫不到无 `.patch` 文件的交付（如 `1.2.1-style.3` 仅留在未提交改动中，`relay-recovery.patch` 留在库外清理目录）。
  6. **`test/patches-resolution.json` 的 `superseded` 核销只验元数据不验行为**：仅核对 `patchSha256`、`owner`、`rationale`、`evidence` 存在与 `files` 覆盖列表，导致 `AndroidManifest.xml` 丢失 6 项 `configChanges` 仍被合法核销。

### 3. 后续加固建议（仅供后续改造排期，本次未改动代码）

1. **先修本次查出的 3 项实际遗漏并补齐元信息**：在 [AndroidManifest.xml](/home/swj/project/deepbot/apps/mobile/android-host/AndroidManifest.xml) 恢复完整 10 项 `configChanges` 及 `android.md` 约定并让 `PreviewFiles.java` 复用 `MainActivity.background()`；为 Android `FileViewer` 接入 `markdownImageSource` 或安全文本降级；评估合回 `relay-recovery.patch` 并重新三端联动发包（`versionCode >= 10`，同步更新 `apps/mobile/README.md` 与 `test/patches-resolution.json`）。
2. **门禁硬接线与脚本增强**：将 `nsh check apps/mobile`、`mobile` 单测与 `check-source-copies.mjs --patches` 接进 `verify check`（同步完善 `isolation.mjs`）；`build.sh` 内置 `check-android-release.mjs`；升级 `check-android-release.mjs`（严格 `>`、`configChanges` 位掩码校验、UTF-16LE + UTF-8 双编码禁用文案检测、`bundle.nshc` 现编 SHA-256 同源核对、受控已知好基线清单而非盲扫目录最高版本）。

---

## 六、缺失历史材料与未验证 / 覆盖边界

1. **缺失的历史材料**：
   - **`1.2.1-style.3`（v8）无验证报告、无实机截图、无 `.patch` 补丁文件**：在 `test/` 下只有 [185500-android-style3-merge-fix](../../2026-11-28/185500-android-style3-merge-fix/report.md) 的事后合回记录，历史真实源码仅靠 `cleanup-20261128-052455/mobile-style2/source` 里的未提交工作区变更与 `1.2.1-style.3/DeepBot-Android.apk` 逆向核对还原。
   - **未统一维护的交付与补丁台账**：如 [relay-recovery.patch](/home/swj/.local/share/deepbot-deliveries/cleanup-20261128-052455/reconnect-20261127-1301/relay-recovery.patch) 仅存于清理归档且未登记在仓库 `test/` 下，导致 `check-source-copies.mjs --patches` 完全无感知。
2. **未能验证与覆盖盲区**：
   - **用户实体 Android 手机实机状态**：本次严格只读且未连接物理手机，无法核实用户手头设备当前实际安装版本号、APK 哈希、OEM 启动器自适应图标裁切、刘海/手势导航条实机表现。
   - **Android 9–14（API 28–34）与 `legacyPaste`（API<31）**：本次仅在隔离 Android 15（API 35）模拟器实测；Android 9–11 选区粘贴保持自 `1.2.1-style.2` 后未重跑实机。
   - **`MobileAttentionCard`、`PrivatePlayer` 视频播放与真实公网弱网**：`MobileAttentionCard`（#12）从未在 Android 模拟器端到端实测；MP4 视频硬解、真实 HTTPS 证书链及 `relay-recovery` 弱网重连本次均未在模拟器/公网实测。
   - **并行任务（01:11:22 起）新增的 Android 语音输入功能**：超出本次只读历史迁移审计范围，未在本报告覆盖，将由并行「Android 聊天语音输入」任务独立验收。
