# 跨电脑聊天与 Markdown 预览内嵌图片渲染 验证记录

- **执行时间与时区**：2026-11-28 21:43–21:55 PST（本机时区）
- **代码基线**：`4a5ac0b`（主工作树未提交改动，含其他并行事项未提交文件，本轮未改动无关文件）
- **验证环境**：Linux x64（Ubuntu，`NODE` 22 / NSH 开发宿主 + 解包于 `/var/tmp/deepbot-xvfb.LYaGEB/unpacked/usr/bin/Xvfb` 的 Xvfb），本机无已连接 Mac（`t3_environment_links` 返回空列表）
- **验证目标**：
  1. 跨电脑查看其他主机上的 Bot 对话时，Bot 回复消息里的 Markdown 内嵌图片（以交付消息 `msg-278152ef-6570-46ee-a0ed-f40935e5306f` 引用 `test/system-icon/2026-11-28/184500-flat-2d-platform-icons/screenshots/two-platform-before-after.png` 为代表样本）直接渲染在消息正文原位，点击可打开 `FileViewer` 放大查看，切换对话后缓存释放。
  2. 打开 Markdown 文档预览（`test/system-icon/2026-11-28/184500-flat-2d-platform-icons/report.md` 与混合路径文档 `mixed.md`）时，文档内多张图片（含连续行图片）渲染在正文原位，支持相对路径（相对当前 `.md` 文件目录解析并走既有文件访问授权）、合法绝对路径与 `http://` / `https://` 网页图片地址；单张图片缺失或越界时仅在原位提示错误并支持重试，其余文本和图片保持完整可读。

---

## 核心改动

1. **协议与权限校核（`packages/agent`、`packages/coordinator` 兼容）**
   - `packages/agent/src/protocol.ts`、`preview.ts`、`wire.ts`：新增 `PreviewParentSource`、`PreviewSource` 的 `messageImage` 与 `markdownImage` 源类型、`preview.resolve` 的 `delivery?: "file" | "data"` 字段，以及共享 `parseMarkdownImageTarget` / `previewImageKey`。
   - `packages/agent/src/runtime/preview-source.ts`：在保留既有 `messageLinkPath` 拒绝 `![...]` 与全部目录权限边界（事项目录、Bot 工作区与关联文件夹、公共文件夹、已连接目录与 symlink 检查）的前提下，新增 `markdownImagePath()`、`readMarkdownParent()`（支持磁盘文档与内联产物的基路径）和 `openPreviewSource()` 图片类型强制校验。
   - `packages/agent/src/multihost/{preview-owner.ts,preview-receiver.ts,file-previews.ts,manager.ts}`、`runtime/preview-cache.ts`、`main.ts`：Owner 侧支持单连接多并发会话（`MAX_SESSIONS_PER_PEER = 32`）与单次完成即释放；Viewer 侧拆出独立内联图片接收池（`MAX_INLINE_RECEIVERS = 64`）避免抢占主预览租约；`"preview.release"` 移出并发上限队列保证卸载立即释放句柄；`delivery === "data"` 传输完成后立即释放临时缓存文件。

2. **桌面端 Markdown 图片渲染与并发队列（`apps/desktop`）**
   - 新增纯模块 `apps/desktop/ui/components/markdown-image.ts` 与跨端可复用组件 `apps/desktop/ui/components/MarkdownImage.tsx`：统一处理本地/跨机流式拉取、加载与进度提示、网络图片渲染、缺失/越界原位失败卡片与重试、`file://` 读取失败降级为 `data:` URI，以及 `normalizeImageBlocks`（将连续两行图片语法整理为 `TextView` 的 `image_column`）。
   - `apps/desktop/ui/components/FileViewer.tsx`、`MarkdownText.tsx`、`MarkdownTable.tsx`：保留 Markdown AST `image` 节点渲染；按视口宽度缩放并支持点击已加载图片弹出大图预览；`MarkdownText` 同时透传表格内图片渲染入口。
   - `apps/desktop/ui/state/file-preview.ts`、`features/chat/MessageBubble.tsx`、`features/bot-info/LibraryPreviewDialog.tsx`：实现内联图片最多 4 路并发队列、仅在切换对话/切换归属 epoch 时重建源（避免后台消息刷新闪烁）、并在组件/弹窗卸载时自动释放预览租约；同步更新 `apps/desktop/FixtureApp.tsx`。

---

## 自动化验证结果

| 验证项 | 命令 / 范围 | 结果 | 关键指标 / 备注 |
| --- | --- | --- | --- |
| 官方全量校验 | `pnpm --silent verify check --run 5e8452ffaf5842f6` | 通过（10 / 10） | `sourceVersion`: `437e3f71...`；`feature-map`、`source-rules`、`source-copies`、`desktop-clippy` 均通过；`rules-tests` 7/7、`agent-types` 0 报错、`agent-tests` 198/198、`desktop-types` 0 报错、`desktop-tests` 140/140、`control-tests` 22/22；详情见 [verify-check.json](artifacts/verify-check.json) |
| Coordinator 校验 | `pnpm --filter @deepbot/coordinator typecheck && pnpm --filter @deepbot/coordinator test` | 通过（12 / 12） | `tsc --noEmit` 0 报错；新增跨机交付消息图片 + 多图 `report.md` 并发中继测试通过（`1805.71ms`） |
| Mobile 类型与规则 | `nsh check apps/mobile` | 通过 | 零错误通过 |
| 官方 UI 场景（`runId: 5e8452ffaf5842f6`） | `verify ui run`：`chat-send`（native）、`library-artifact`（browser & native）、`peer-directory`（native） | 全部通过 | `evidence report` 返回 `status: "passed"`、`fresh: true`（已人工读图复核全部 18 张原生截图）；见 [evidence-report.json](artifacts/evidence-report.json) |
| 隔离双机原生 GTK/X11 验证 | Node 双 Agent + 真实 Coordinator Relay + Xvfb 原生窗口实测（见 [summary.json](artifacts/summary.json)） | 通过（退出码 0） | 实测 `msg-278152ef` 跨机内嵌图、点击放大、真实 `report.md` 4 张图（含第 84–85 行连续排版）与 `mixed.md`（相对路径 + 合法绝对路径 + 本机 HTTP 网页图 + 缺失文件回退 + 越界目录拒绝回退 + 原文切换释放），切换回本地 Bot 后 `viewerCacheResidual: []` |

---

## 原生截图证据

### 1. 跨电脑聊天消息内嵌图片与放大预览
- **聊天正文原位渲染**：remote Peer 消息中直接显示 `screenshots/two-platform-before-after.png`，标题与链接上下文完整可读；点击后打开 `FileViewer` 大图缩放弹窗。

![跨机聊天内嵌图片原位显示](screenshots/01-cross-host-chat-inline-image.png)

![点击聊天内嵌图打开大图预览弹窗](screenshots/02-chat-inline-image-zoom-modal.png)

### 2. 真实 `report.md` 预览多图与连续行图片排版
- 打开真实交付文档 `test/system-icon/2026-11-28/184500-flat-2d-platform-icons/report.md`，4 张引用图片均按顺序原位加载；文末连续两行的 `android-before-after.png` 与 `macos-before-after.png` 正常纵向叠放。

![report.md 前部截图与对照区块](screenshots/03-report-md-top.png)

![report.md 文末连续两行截图纵向排版](screenshots/04-report-md-bottom-consecutive.png)

### 3. 混合路径（相对 / 绝对 / 网页）与单图失败回退
- 同一份 `mixed.md` 内验证：第 1 项相对路径、第 2 项合法绝对路径、第 3 项 HTTP 网页图片全部正常显示；第 4 项中的「缺失截图（找不到文件）」与「越界截图（路径不在事项目录、Bot 工作区和关联文件夹、公共文件夹或已连接文件夹内）」各自原位渲染红色错误提示与「重试」按钮，末段文字完整可读。

![mixed.md 相对路径与合法绝对路径图片](screenshots/05-mixed-md-top.png)

![mixed.md 网页图片与单图失败回退卡片](screenshots/06-mixed-md-bottom-fallback.png)

### 4. 官方 `verify` 基线场景截图抽样

![官方 verify 原生 chat-send 截图](screenshots/native-chat-send-1795931517516-1c408c48-02-replied.png)

![官方 verify 原生 library-artifact 预览截图](screenshots/native-library-artifact-1795931545908-26339731-02-artifact-preview.png)

---

## Mac 真机覆盖与边界说明

- **未覆盖项**：当前执行环境中 `t3_environment_links` 返回为空，未连入真实 macOS 设备，因此**未在真实 Mac 机器上运行或抓屏**。
- **等效替代证据**：跨机器传输链路、Owner 权限边界、Viewer 路径解析、`MarkdownImage` 组件状态流、聊天内嵌图与多图 Markdown 预览均已在**双端独立进程 + 真实 Coordinator Relay + Linux Xvfb 原生桌面端**实测通过；且桌面端 UI 与路径解析逻辑为双端共享 TypeScript / NSH TSX 实现。真机联调阶段只需在 Mac 端打开同一对话与同一份 `report.md` 复核显示即可。

---

## 归档产物索引

- 验证日志：[logs/](logs/)（含 `dual-host-native-ui.log`、`viewer-agent.log`、`agent-test.log`、`ui-test.log`、`control-test.log`、`rules-test.log`、`map-check.log` 等）
- 验证报告与元数据：[verify-check.json](artifacts/verify-check.json)、[evidence-report.json](artifacts/evidence-report.json)、[review-payload.json](artifacts/review-payload.json)、[summary.json](artifacts/summary.json)
