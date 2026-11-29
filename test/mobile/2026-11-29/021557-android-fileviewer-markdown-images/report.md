# Android 文件预览（FileViewer）Markdown 内嵌图修复与验证记录

- 时间与时区：2026-11-29 02:15 PST（UTC-08:00）
- 验证人：T3 / Antigravity 自动执行代理
- 实际执行模型：Antigravity · Gemini 4 Neon（运行时标识：`gemini-pro-orchestrator-neon`）
- 目标/触发条件：响应审计报告 [report.md](../011600-android-migration-and-gate-audit/report.md) 暴露的 Android `FileViewer` Markdown 内嵌图回退——打开含相对/本地图片引用的 Markdown 文件时无条件显示红字报错「无法加载内嵌图片」及无效「重试」按钮；按 `/ccs-mode` 修复源码、补全防复发测试并完成 Android 15 隔离模拟器端到端验收。
- 代码与改动文件：
  - 源码基线指纹（来自 `verify-check`）：`626c42d3c319a586f394733b68c49ebe1fc68313ca4e599a14558434daae7675`
  - 新增模块：[markdown-preview.ts](../../../../apps/mobile/ui/markdown-preview.ts)
  - 修改移动端源码：[App.tsx](../../../../apps/mobile/App.tsx)、[client.ts](../../../../apps/mobile/ui/client.ts)、[relay.ts](../../../../apps/mobile/ui/relay.ts)、[image-relay.ts](../../../../apps/mobile/ui/image-relay.ts)
  - 修改共享预览组件与契约：[MarkdownImage.tsx](../../../../apps/desktop/ui/components/MarkdownImage.tsx)、[FileViewer.tsx](../../../../apps/desktop/ui/components/FileViewer.tsx)
  - 新增/更新测试：[file-preview.test.mjs](../../../../apps/mobile/tests/file-preview.test.mjs)、[MarkdownImageFixture.tsx](../../../../apps/desktop/MarkdownImageFixture.tsx)、[library-preview.test.tsx](../../../../apps/desktop/tests/library-preview.test.tsx)
  - 更新功能文档：[android.md](../../../../references/features/android.md)
- 环境：Linux 宿主 + NSH + Android 15（API 35）无窗隔离模拟器 `emulator-5564`（`-port 5564 -read-only -no-snapshot-save`）+ ADB；隔离 QA 构包 `/var/tmp/deepbot-md-preview-qa/DeepBot-Android-md-preview-qa.apk`（`DEEPBOT_ANDROID_QA_BUILD=1`，SHA-256：`e0c5c480810650e3396086804b3843435675e85dc2cc4315d565656141556ea9`）。
- 数据与隔离边界：使用隔离 QA 目录 `/var/tmp/deepbot-md-preview-qa/` 与本地测试协调器/电脑替身 `lab.mjs`（端口 `29396`）；未触碰 `~/.deepbot`、未修改 `dist/` 或递增 `versionCode`/`versionName`、未执行正式签名发包或物理机安装。
- 参照：修改前主工作树基线截图 [00-before-inline-img-error.png](screenshots/00-before-inline-img-error.png)（来自审计报告 `011600-android-migration-and-gate-audit/screenshots/04-fileviewer-md-inline-img.png`）。
- 总结论：**通过（在 scoped 隔离验证与全仓门禁范围内；未正式发包或测物理手机）**

## 根因与修复摘要

1. `apps/mobile/App.tsx` 在渲染 `<FileViewer>` 时未传 `markdownImageSource`，导致 `MarkdownImage.tsx` 直接落入「无法加载内嵌图片」错误态。
2. `apps/desktop/ui/components/MarkdownImage.tsx` 的 `canRetry` 原先仅判断 `target().kind !== "invalid"`，导致缺少 `props.source` 时仍渲染无作用的「重试」按钮；现对 `parsed.kind === "file"` 严格要求 `Boolean(props.source)`。
3. 移动端预览原只有单一 `ImageRelay.preview` 与 `PreviewFiles.java` 单文件租约；现于 `image-relay.ts` 改为按 `streamId` 键索引的多路 `previews` Map，在 `relay.ts` 区分主 `mainPreview` 与 `oneShot: true` 内嵌图流，并由 `markdown-preview.ts` 提供最多 3 路并发队列与 24 MiB 内存上限、经 SHA-256 校验的内存 `inlineImageSink`，通过 `client.markdownImageSourceForParent(ref)` 复用 PC 侧已有受权限与目录边界校验的 `preview.req`（`source.kind === "markdownImage"`）链路。
4. 防复发：`FileViewer.tsx` 将 `markdownImageSource` 改为必填 prop（传值或显式 `undefined`），防止后续调用方静默遗漏。

## 复现与预期

1. 前置条件：构建隔离 QA APK 并在隔离 Android 15 模拟器（`emulator-5564`）连接隔离实验室服务端（`lab.mjs`，含 Bot「小菜」、聊天消息引用及「资料库」产物）。
2. 从真实入口执行的操作：
   - 在聊天消息中点开 `inline-img.md`（相对路径工作区内嵌图 `sample.png`）；
   - 在聊天消息中点开 `mixed-preview.md`（含相对子目录 `shots/sub.png`、工作区绝对路径 `<.../abs-pic.png>`、初始缺失 `shots/retry-later.png`、越界 `../../../../outside/secret.png`、非法协议 `javascript:alert(1)` 及尾段正文）；
   - 在缺图错误卡片下补充 PC 工作区 `shots/retry-later.png` 后点击真实 UI「重试」按钮；
   - 点击「查看原文」再点击「查看排版」切回 Markdown 视图；
   - 进入「Bot 详情 → 资料库 → 保存的资料 → `inline-img.md` → 查看文件」验证 `artifact` 来源；
   - 在聊天消息点开独立 PNG 文件 `sample.png`，执行放大（`150%`）与复位回归（`100%`）。
3. 可观察的预期结果：合法相对/绝对路径及 `artifact` 入口均正确显示真实图片；缺图与越界按权限边界安全失败且保留「重试」入口并恢复渲染；非法协议错误无死「重试」按钮；切换原文/排版及独立 PNG 缩放无回归，`logcat` 零崩溃/零 `unknown class` 告警。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `nsh check apps/mobile` | `exit=0` | 通过 | [nsh-check-mobile.log](logs/nsh-check-mobile.log) |
| `node --test apps/mobile/tests/*.test.mjs` | `exit=0`（25/25 passed, 0 failed, 0 skipped） | 通过 | [mobile-mjs-tests.log](logs/mobile-mjs-tests.log) |
| `nsh test apps/mobile` | `exit=0`（7/7 passed, 0 failed） | 通过 | [mobile-nsh-tests.log](logs/mobile-nsh-tests.log) |
| `nsh check apps/desktop` | `exit=0` | 通过 | [nsh-check-desktop.log](logs/nsh-check-desktop.log) |
| `nsh test apps/desktop/tests/library-preview.test.tsx` | `exit=0`（4/4 passed, 0 failed） | 通过 | [desktop-library-preview.log](logs/desktop-library-preview.log) |
| `DEEPBOT_ANDROID_QA_BUILD=1 node scripts/check-android-release.mjs --repo /home/swj/project/deepbot --candidate /var/tmp/deepbot-md-preview-qa/DeepBot-Android-md-preview-qa.apk --mode dev` | `exit=0` | 通过（`dev` 模式发布预检通过，1.3.0 v9 保留全部既有入口与资源） | [android-release-dev-check.log](logs/android-release-dev-check.log) |
| `pnpm --silent verify check` | `exit=0`（`ok: true`, `16/16 passed`, `0 failed`, `0 blocked`） | 通过（详见最终定稿后复跑结果） | [verify-check.json](artifacts/verify-check.json) |

`unknown class` 与异常日志检查（见 [android-logcat.txt](logs/android-logcat.txt) 与 [summary.json](artifacts/summary.json)）：`unknownClassCount: 0`、`fatalExceptionCount: 0`、`rejectedExecutionCount: 0`。

## 原生截图与实际对比

已逐张用工具查看所有归档原图与 UI 树 XML（见 `artifacts/*.xml`），尺寸与模拟器环境一致（1080×2400，Android 15 API 35）。

| 检查项与位置 | 参照/修改前图片 | 本次原生图片 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| 聊天文件链接 `inline-img.md`（相对路径） | [00-before-inline-img-error.png](screenshots/00-before-inline-img-error.png) | [01-inline-img-md-fixed.png](screenshots/01-inline-img-md-fixed.png) | 修复前显示红字「架构图：无法加载内嵌图片」与无效「重试」按钮；修复后原位渲染蓝青渐变金框 PNG，无任何报错卡片 | 通过 |
| `mixed-preview.md` 上半部分（相对子目录 + 绝对路径） | — | [02-mixed-md-top.png](screenshots/02-mixed-md-top.png) | `shots/sub.png`（绿底白斜杠）与 `<.../abs-pic.png>`（紫粉渐变金框）均正确同屏加载渲染 | 通过 |
| `mixed-preview.md` 失败降级（缺图 / 越界 / 非法协议 / 尾段正文） | — | [03-mixed-md-failures.png](screenshots/03-mixed-md-failures.png) | 缺图显示「待恢复图片：找不到文件」+「重试」；越界显示真实权限/根目录拒绝说明 +「重试」；非法协议「不支持此图片地址协议」**不显示无效「重试」按钮**；末尾「其余正文在图片失败时仍完整可读。」保留 | 通过 |
| 补齐文件后点击「重试」真实恢复 | — | [04-mixed-md-after-retry.png](screenshots/04-mixed-md-after-retry.png) | 补入 `shots/retry-later.png` 并点击「重试」后，原失败卡片替换为橙黄渐变黑框 PNG | 通过 |
| 「查看原文」与切回「查看排版」 | — | [05a-mixed-raw.png](screenshots/05a-mixed-raw.png) / [05-raw-and-retyped.png](screenshots/05-raw-and-retyped.png) | 「查看原文」完整展示 Markdown 源码；切回「查看排版」后所有有效内嵌图正常恢复加载 | 通过 |
| 资料库产物 `inline-img.md`（`artifact` 入口） | — | [06-artifact-md-preview.png](screenshots/06-artifact-md-preview.png) | 通过「Bot 配置 → 资料库 → 查看文件 · inline-img.md」进入，内嵌图正常显示，零错误卡片 | 通过 |
| 独立 PNG 预览与缩放回归（`sample.png`） | — | [07-png-preview-regression.png](screenshots/07-png-preview-regression.png) | 独立 PNG 正常铺满展示，点击放大按钮切换至 `150%` 并成功复位至 `100%` | 通过 |

## 失败、未验证项与边界

- 边界（按任务范围约定）：未修改 `dist/`、未递增 `versionCode`/`versionName`、未执行正式签名打包（`release` 门禁）、未部署或安装到用户物理手机；仅在 `/var/tmp/deepbot-md-preview-qa/` 构建隔离 QA 包并由 Android 15 模拟器验证，正式打包将由用户后续或门禁流程发起。
- 并行代码同步说明：`apps/mobile/App.tsx` 与 `references/features/android.md` 在并行语音输入与 configChanges 事项交接让出后完成合拢，上述全套检查均基于合拢后的最终源码实测执行。

## 最终结论

- 代码检查：**通过**（`nsh check`、`node --test` 25/25、`nsh test apps/mobile` 7/7、`desktop-library-preview` 4/4、`check-android-release --mode dev` 与 `pnpm --silent verify check` 16/16 均以退出码 `0` 通过）。
- 原生显示：**通过**（8 张 Android 15 隔离模拟器原图实拍逐张审阅通过，`unknownClassCount: 0`）。
- 实际交互：**通过**（真实 UI 点击消息、资料库二级面板、缺失图「重试」恢复、原文/排版切换与 PNG 放大复位全部通过）。
- 真实业务与权限边界：**通过**（相对/绝对/`artifact` 入口按 owner 根目录与 `permissions.files` 校验加载，越界与断连/关闭权限受控拒绝且不串流）。
