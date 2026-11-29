# Linux 录屏链接打开报「无法初始化 OpenGL 支持」修复验证记录

- 时间与时区：2026-11-26 17:49–18:00 (PST, UTC-8)
- 验证人：T3 Code (Antigravity)
- 目标/触发条件：定位并修复 DeepBot 在 Linux Wayland 环境下点击录屏文件链接后系统播放器弹出「发生了一个错误：无法初始化 OpenGL 支持」的问题（来源会话消息 `msg-681659f1-6ceb-40b0-be17-166397cc7dfc`，事项 `work:tool:22838`）。
- 代码：基线 Git `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`（工作区含既有未提交改动）；本次改动文件为 [artifact-files.ts](../../../../packages/agent/src/runtime/artifact-files.ts)、[boundaries.test.ts](../../../../packages/agent/tests/boundaries.test.ts)、[chat.md](../../../../references/features/chat.md)、[library.md](../../../../references/features/library.md)、[README.md](../../../README.md)。
- 环境：Ubuntu 26.04.1 LTS (Linux 7.0.0-43-generic x86_64)、NSH `0.4.0 (e626a8d)`、Node `v26.13.1`、NVIDIA GeForce RTX 4060 Ti (驱动 `580.178.04`)、宿主会话 Wayland (`ubuntu:GNOME`)；隔离复现与 E2E 使用独立 `dbus-run-session` + `gnome-shell --headless --wayland --wayland-display test-wl --virtual-monitor 1280x800` + 隔离 `HOME` / `XDG_RUNTIME_DIR`。
- 数据：只读检查 `~/.deepbot/session.sqlite` 与 `journalctl --user` 确认真实触发路径与录屏格式；`verify` 控制实例 `a955bf6279fa1238`（Bubblewrap 沙箱、真实 sidecar、本地替身模型）及独立 `MemoryStorage` `DeepBotApp` 实例。
- 参照：用户消息附图 `~/.deepbot/chat-images/0723cfd02d99886c7bf1efcc27a67b2f6a32e913340a3e6f8965924a1cddcfb2`（「发生了一个错误：无法初始化 OpenGL 支持」），本机已安装播放器 `org.gnome.Totem.desktop` (`totem 43.2`) 与 `vlc.desktop` (`VLC 3.0.23`)。
- 总结论：隔离 Wayland 端到端实测通过，全量 `verify check` 9/9 通过；`verify` 原生 Xvfb 场景因宿主机未安装 `Xvfb`（且禁止安装系统软件）记为未验证，用户现用已打包安装（`/home/swj/.local/opt/DeepBot/1.0.0-20261126.053619`）尚未更新。

## 根因定位与入口梳理

1. **实际入口与共享链路**：
   - 聊天 Markdown 本地文件链接：[MessageBubble.tsx](../../../../apps/desktop/ui/features/chat/MessageBubble.tsx) → `openMessageLink()` ([runtime.ts](../../../../apps/desktop/ui/state/runtime.ts#L138-L145)) → `message.open-file` → `DeepBotApp.openFile()` ([app.ts](../../../../packages/agent/src/runtime/app.ts#L1520-L1530))。
   - 资料库产物「使用系统应用打开」：[LibraryPreviewDialog.tsx](../../../../apps/desktop/ui/features/bot-info/LibraryPreviewDialog.tsx#L85) → `openArtifact()` → `artifact.open` → `DeepBotApp.openFile()` ([app.ts](../../../../packages/agent/src/runtime/app.ts#L2565-L2599))。
   - 两者统一调用 [artifact-files.ts](../../../../packages/agent/src/runtime/artifact-files.ts) 的 `openArtifactFile()` → `openInSystem()` → `openOnLinux()`，原实现直接执行 `gio open <path>`。
2. **报错来源与真实录屏样本**：
   - 本机 `video/mp4` 默认应用为 `org.gnome.Totem.desktop`（`DBusActivatable=true`），同已注册 `vlc.desktop`。
   - 只读核对 `journalctl --user`（17:23:35、17:35:21 两次 `gio open` 激活 `org.gnome.Totem`）与近期聊天消息中的录屏文件：
     - `/home/swj/project/aqua/aqua-bus/aqua-steward/.artifacts/assignment-20769/h5-smoothness-demo-390x844.mp4`（`video/mp4`，H.264 High Profile，`yuv420p`，390×844，25fps，7.24s）
     - `/home/swj/project/aqua/aqua-bus/aqua-steward/.artifacts/assignment-19732/流式到完成.mp4`（`video/mp4`，H.264，`yuvj420p`，1280×800，30fps，66.6s）
   - 在隔离无头 Wayland + NVIDIA 580 复现确认：GTK3 创建桌面 OpenGL `3.2.0 NVIDIA 580.178.04` 上下文后，GStreamer `gstglcontext_egl` 为 `gtkglsink` 绑定 `OpenGL|ES` 导致 `gst_gl_context_create_thread:<glcontextegl0> Failed to create context` → `gst_gtk_gl_sink_start:<sink> error: Failed to initialize OpenGL with Gtk`；`libtotem.so.0` 映射为 `Could not initialise OpenGL support`，`/usr/share/locale/zh_CN/LC_MESSAGES/totem.mo` 译为「无法初始化 OpenGL 支持」。此外因 `org.gnome.Totem.desktop` 走 D-Bus 激活，直接给 `gio open` 传 `TOTEM_USE_GST_GTKSINK=1` 会被 `dbus-daemon` 丢弃。[修改前复现日志](logs/repro-before.log)
3. **最小修复**：
   - 在 [artifact-files.ts](../../../../packages/agent/src/runtime/artifact-files.ts) 新增 `openWaylandTotemVideo()`：仅在 Linux Wayland 会话且路径为常见视频后缀（不含 `.ts`）时，以 `LC_ALL=C` 只读探测 `gio info`（确认 `video/*`）和 `gio mime`；仅当系统默认处理器恰好为 `org.gnome.Totem.desktop` 时：
     1. 优先通过 `gtk-launch` 交接已注册的其他原生视频播放器（白名单含 `vlc.desktop`、`mpv`、`celluloid`、`haruna`、`smplayer`、`showtime` 等，跳过浏览器）；
     2. 无其他原生播放器或 `gtk-launch` 失败时，直接以 `TOTEM_USE_GST_GTKSINK=1` 启动 `totem`（绕过 D-Bus 激活并使用软件 `gtksink`）。
   - 非视频文件、X11 会话或默认非 Totem 时仍直接走原 `gio open` / `xdg-open` 流程；不修改系统全局 MIME 关联。

## 复现与隔离 Wayland E2E 验证

[修复后隔离 Wayland E2E 日志](logs/e2e-after.log) 覆盖以下实测场景：

| 场景 | 操作与输入 | 实际结果 | 结论 |
| --- | --- | --- | --- |
| 修改前复现 | 隔离 Wayland 调旧版 `openArtifactFile()` + `totem` 打开 `h5-smoothness-demo-390x844.mp4` | `gio open` 激活 `totem --gapplication-service` 且丢弃 `TOTEM_USE_GST_GTKSINK=1`；`totem` 报 `Failed to initialize OpenGL with Gtk` | 已复现 |
| A：聊天链接打开实际 MP4 | 隔离 `DeepBotApp` `message.open-file` 打开 `h5-smoothness-demo-390x844.mp4` | 收到 `ack`；`/usr/bin/vlc --started-from-file <path>` 在隔离 Wayland 启动并存活 | 通过 |
| B：中文与含空格 MP4 | `message.open-file` 分别打开 `流式到完成.mp4` 与复制样本 `测试 录屏.mp4` | 均收到 `ack`；`/proc/<pid>/cmdline` 完整保留 UTF-8 中文与空格路径 | 通过 |
| C：资料库产物打开 | `artifact.open` 打开已登记的 `h5-smoothness-demo-390x844.mp4` | 收到 `ack`；VLC 正常启动 | 通过 |
| D：无替代播放器回退 | 隔离 `PATH` 屏蔽 `vlc.desktop`，调 `openArtifactFile()` 并验证 `totem` 解码 | 直接启动 `totem` 携带 `TOTEM_USE_GST_GTKSINK=1`；8s 管线日志输出 `BVW_INFO_HAS_VIDEO = yes` (`390x844`, H.264)，无 OpenGL 报错 | 通过 |
| E：非视频链接回归 | `openArtifactFile()` 打开 `notes.md` | 直接调用 `gio open`，未触发 `gtk-launch` 或 `totem` | 通过 |

## 代码检查与控制 CLI 验证

验证实例：`a955bf6279fa1238`，工作区指纹 `6fd6e76f2af304abb4b683dafd50e5dad1d82a085e5034a8cab320e7148dabc6`。

| 命令 / 检查项 | 退出码 / 用例数 | 结果 | 日志 / 产物 |
| --- | --- | --- | --- |
| `pnpm --silent verify check --run a955bf6279fa1238` | 0（9/9 项通过） | 通过 | [check.json](artifacts/check.json) |
| `feature-map` (`scripts/check-feature-map.mjs`) | 0（12 页 / 56 入口） | 通过 | [map-check.log](logs/map-check.log) |
| `source-rules` (`scripts/check-rules.mjs`) | 0（24 条规则） | 通过 | [source-rules.log](logs/source-rules.log) |
| `rules-tests` (`scripts/check-rules.test.mjs`) | 0（3/3） | 通过 | [rules-test.log](logs/rules-test.log) |
| `agent-types` (`tsc --noEmit`) | 0（0 诊断） | 通过 | [agent-types.log](logs/agent-types.log) |
| `agent-tests`（含 [boundaries.test.ts](../../../../packages/agent/tests/boundaries.test.ts) 新增 6 段 Linux/Wayland 回归） | 0（129/129） | 通过 | [agent-test.log](logs/agent-test.log) |
| `desktop-clippy` (`cargo clippy`) | 0 | 通过 | [ui-clippy.log](logs/ui-clippy.log) |
| `desktop-types` (`nsh check apps/desktop`) | 0（0 诊断） | 通过 | [ui-types.log](logs/ui-types.log) |
| `desktop-tests` (`nsh test apps/desktop`) | 0（114/114） | 通过 | [ui-test.log](logs/ui-test.log) |
| `control-tests` (`tools/control/cli.test.mjs`) | 0（15/15） | 通过 | [control-test.log](logs/control-test.log) |
| `verify ui run chat-send`（浏览器） | 0 | 通过 | [ui-chat-send.json](artifacts/ui-chat-send.json) |
| `verify ui run library-artifact`（浏览器） | 0 | 通过 | [ui-library-artifact.json](artifacts/ui-library-artifact.json) |

注：本轮未改动桌面界面代码，已直接查看两个浏览器场景的 4 张截图核对正常呈现；因宿主机无 `Xvfb` 未执行 `ui run --target native`，`evidence review-save` 返回 `NATIVE_REVIEW_REQUIRED`，`verify evidence report` 状态为 `incomplete`（`missing: ["ui:native", "visual-review"]`，`failed: []`），详见 [evidence-report.json](artifacts/evidence-report.json)。

## 未验证项与现用安装说明

- **未验证项**：`verify ui run ... --target native`（`ui:native`），原因为 `pnpm --silent verify env doctor` 返回 `"xvfb": null` 且任务范围禁止安装系统软件（`Xvfb`）。实际原生桌面启动链路的视频播放行为已在隔离无头 `gnome-shell --wayland` 会话中通过真实 `DeepBotApp`、`gio`、`gtk-launch`、`vlc` 与 `totem` 补测验证；原宿主当前桌面会话未操作任何窗口。
- **现用安装说明**：用户当前运行中的桌面安装包 `/home/swj/.local/opt/DeepBot/1.0.0-20261126.053619` 尚未更新或重打包，因此现用安装窗口里的代码仍为修复前版本；需从本仓库运行（`./start.sh` / `pnpm dev`）或重新打包安装后才会生效。
