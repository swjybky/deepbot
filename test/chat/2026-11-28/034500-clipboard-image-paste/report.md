# 剪贴板复制图片与截图粘贴入聊天输入框草稿（2026-11-28）

## 问题与范围

- **目标**：排查微信复制图片、其他应用复制图片及截图工具复制后粘贴进 DeepBot 聊天输入框失败的原因，复用现有会话图片附件草稿入口（`id:composer-images`），让可读取图片以可预览、可移除的附件草稿形式进入当前会话，仅在用户点发送或回车时发送；保持纯文本粘贴与已有文字草稿行为，不新增截图按钮，不打包。
- **平台判别与真实边界**：当前开发/验证宿主为 Linux x86_64，无已连接 Mac 设备（`t3_environment_links` 为空），且缺少 macOS SDK/交叉编译器；按任务默认面向 Mac 桌面端同步完成 `vendor/nsh-platform-macos` 源码修复（仅代码审计与结构对照，未在 Mac 上编译运行），同时在共用的 `vendor/paste_image.rs`、`vendor/nsh-platform-linux` 与桌面端前端 `apps/desktop/ui/features/chat/` 落地修复并完成 Linux 原生 GTK4/X11 与全量自动化验证。

## 根因定位

1. **macOS NSH 平台层（[vendor/nsh-platform-macos/src/system.rs](../../../../vendor/nsh-platform-macos/src/system.rs) 与 [text_input.rs](../../../../vendor/nsh-platform-macos/src/text_input.rs)）**：
   - 旧 `pasted()` 一旦遇到 `"public.file-url"` 便直接 `continue`，跳过本地图片文件读取与同项位图数据；未处理 macOS 常见 `file:///.file/id=...` 文件引用 URL 解析与旧版 `NSFilenamesPboardType`。
   - 仅检查 6 个基础 UTI，缺少 `NSImage::imageTypes()`、HEIC/HEIF/AVIF/ICO/ICNS/JP2/Apple PNG/TIFF/PICT 类型、board 级 `NSImage::initWithPasteboard` 兜底与 HTML `<img>` 中的 `data:`/`file:` 图片；`to_png` 对部分格式未走 ImageIO（含方向变换）直接回退原字节。
   - `validateUserInterfaceItem:` 仅覆盖 `paste:` 未覆盖 `pasteAsPlainText:`；`Ctx::pasting()` 对图片文件的纯文件名/路径字符串也允许直接写入输入框。
2. **Linux GTK 平台层（[vendor/nsh-platform-linux/src/system.rs](../../../../vendor/nsh-platform-linux/src/system.rs) 与 [text_input.rs](../../../../vendor/nsh-platform-linux/src/text_input.rs)）**：
   - 旧 `read_pasted()` 仅在 `paste.uris.is_empty()` 时才读取 `gdk::Texture`，导致文件管理器或微信复制本地图片产生 `text/uri-list`（含 `.pic`/无扩展名或同时携带 `image/png`）时 `files` 为空。
   - 未优先按 `image/png`/`image/jpeg`/`image/webp` 直读或转换 `gif`/`bmp`/`tiff`/`ico`、`x-special/gnome-copied-files`、HTML `<img>`，且同步让 GTK 把文件路径直接插入输入框。
3. **桌面前端（[apps/desktop/ui/features/chat/Composer.tsx](../../../../apps/desktop/ui/features/chat/Composer.tsx) 与新增 [pasted-images.ts](../../../../apps/desktop/ui/features/chat/pasted-images.ts)）**：
   - 旧 `loadImage()` 仅凭 `file.type` 字符串白名单放行（扩展名缺失或 `application/octet-stream` 被拒），也未在 `onPaste` 中兜底提取 HTML `<img src="data:image/...">`，且未在只读状态下提前跳过粘贴。

## 主要改动

- [vendor/paste_image.rs](../../../../vendor/paste_image.rs)（新增共享辅助模块，纳入 [tools/control/isolation.mjs](../../../../tools/control/isolation.mjs#L93)）：基于魔数识别直传（PNG+IHDR / JPEG / WebP）与可转 PNG 格式（GIF / BMP / TIFF / HEIC / HEIF / AVIF / ICO / ICNS / JP2），`file://` URI 解码（含中文空格与 Unix 字节路径），HTML `<img>` 提取（去重与容量上限保护），以及“仅对应图片文件名/路径/URI 文本时抑制、混有用户正文时保留”的判定 + 5 项单测。
- [vendor/nsh-platform-macos/src/system.rs](../../../../vendor/nsh-platform-macos/src/system.rs#L771-L1386) & [text_input.rs](../../../../vendor/nsh-platform-macos/src/text_input.rs#L502-L526)：`pasted_for_input` 统一处理 15 种图片 UTI、本地文件/引用 URL、`NSFilenamesPboardType`、`NSImage` 兜底、HTML `<img>`、ImageIO PNG 转换与文件名抑制；`has_pasted_files` 与 `validateUserInterfaceItem:`（`paste:` + `pasteAsPlainText:`）补齐菜单启用条件 + 3 项 Mac 单测（待实机编译验证）。
- [vendor/nsh-platform-linux/src/system.rs](../../../../vendor/nsh-platform-linux/src/system.rs#L1196-L1748) & [text_input.rs](../../../../vendor/nsh-platform-linux/src/text_input.rs#L496-L555)：`read_pasted` 支持 `gdk::FileList`、`x-special/gnome-copied-files`、直接 MIME、Bitmap/Texture 转换、`text/html` 图片，并在有图片/文件时延后文本插入，确保图片路径不污染输入框 + `read_pasted_handles_uris_combos_webp_html_and_plain_text` GTK 单测。
- [apps/desktop/ui/features/chat/pasted-images.ts](../../../../apps/desktop/ui/features/chat/pasted-images.ts) & [Composer.tsx](../../../../apps/desktop/ui/features/chat/Composer.tsx#L16-L130)：按魔数校验 `loadImage` 载荷与 HTML `data:image/*` 粘贴兜底、补充总体积复用校验与只读 `onPaste` 守卫。
- [apps/desktop/tests/shell.test.tsx](../../../../apps/desktop/tests/shell.test.tsx#L1001-L1064) & [apps/desktop/tests/fixtures/](../../../../apps/desktop/tests/fixtures/)：补充 PNG/JPEG/WebP/无扩展名魔数(`.bin`)粘贴草稿/删除/发送、HTML 内嵌图粘贴删除、非图片文件 URI 提示保留草稿 3 条回归用例。
- 文档同步：[references/features/chat.md](../../../../references/features/chat.md#L80)、[vendor/nsh-platform-linux/DEEPBOT-PATCH.md](../../../../vendor/nsh-platform-linux/DEEPBOT-PATCH.md#L94-L108)。

## 验证与对照证据（区分替身实测与未验证边界）

### 1. 原生 Linux GTK4/X11 修复前后对照（替代载体：私有 Xvfb + `Gdk.ContentProvider` + `xdotool ctrl+v`，非真实 Mac / 真实微信）

| 用例 | 修复前（`logs/gtk-paste-before.log`） | 修复后（`logs/gtk-paste-after.log`） |
| --- | --- | --- |
| `uri_pic_and_path_text`（模拟 `.pic` 文件 URI + 路径文本） | `hasImages: false`，输入框被填入 `.../wechat_image.pic` 并弹提示（见 `before-01`） | `hasImages: true`，`value: ""`（路径被抑制），缩略图进入草稿、未自动发送，点击关闭按钮可清空（见 `after-01`） |
| `uri_and_png_combo`（同时含 `text/uri-list` 与 `image/png`） | `hasImages: false`，图片被旧条件丢弃（见 `before-02`） | `hasImages: true`，`value: ""`，缩略图进入草稿，随后点击 `发送` 才发出 `message.send-images`（见 `after-02`） |
| `plain_text`（纯文本回归） | `hasImages: false`，`value: "回归纯文本粘贴"`（见 `before-03`） | `hasImages: false`，`value: "回归纯文本粘贴"`，前一张图气泡已正常上屏（见 `after-03`） |

- 修复前关键截图：[before-01](screenshots/before-01-uri_pic_and_path_text.png)、[before-02](screenshots/before-02-uri_and_png_combo.png)、[before-03](screenshots/before-03-plain_text.png)
- 修复后关键截图：[after-01](screenshots/after-01-uri_pic_and_path_text.png)、[after-02](screenshots/after-02-uri_and_png_combo.png)、[after-03](screenshots/after-03-plain_text.png)

### 2. Linux Rust 单测与 Clippy（独立 Xvfb `:97`）

- `cargo test --manifest-path vendor/nsh-platform-linux/Cargo.toml paste_image`：**5/5 passed**
- `cargo test --manifest-path vendor/nsh-platform-linux/Cargo.toml read_pasted_`：**1/1 passed**（覆盖 `.pic`+路径、GIF 转 PNG、`text/uri-list`+`image/png`、`image/webp`、非图片 `.txt` URI、HTML 内嵌图与纯文本）
- `cargo test --manifest-path vendor/nsh-platform-linux/Cargo.toml committed_ranges_` & `boundary_clear_`：**各 1/1 passed**
- `cargo clippy --manifest-path vendor/nsh-platform-linux/Cargo.toml --lib -- -D warnings` 与 `cargo clippy --manifest-path apps/desktop/Cargo.toml --all-targets --no-deps -- -D warnings`：**退出码 0，0 警告**（注：`vendor/nsh-platform-linux --all-targets` 会触发上游 `src/text.rs`/`src/text_input.rs` 单元测试中既有的 8 条 clippy lint，未改动该上游测试）。

### 3. 全量沙箱 `verify check` 与官方隔离原生场景（`runId: 0c369729ab12f095`）

- **原生场景**：
  - `verify ui run chat-send --target native --run 0c369729ab12f095`：`passed`（[01-typed](screenshots/native-chat-send-1795867520209-4d14d156-01-typed.png)、[02-replied](screenshots/native-chat-send-1795867520209-4d14d156-02-replied.png)）
  - `verify ui run chat-composer --target native --run 0c369729ab12f095`：`passed`（[01-short](screenshots/native-chat-composer-1795867573967-c830b7b3-01-short.png) 至 [04-sent](screenshots/native-chat-composer-1795867573967-c830b7b3-04-sent.png)）
- **全量检查 `pnpm --silent verify check --run 0c369729ab12f095`**：`ok: true`，**9/9 passed**（`skipped: 0`，`diagnostics: 0`）：
  - `feature-map`: passed（58 入口，14 页）
  - `source-rules`: passed（24 条规则）
  - `rules-tests`: passed（3/3）
  - `agent-types`: passed（0 errors）
  - `agent-tests`: passed（180/180）
  - `desktop-clippy`: passed（0 warnings）
  - `desktop-types`: passed（0 errors）
  - `desktop-tests`: passed（131/131，含 `shell.test.tsx` 46/46 及纯文本多行、3 图粘贴+删除+发送、无扩展名 `.bin` 魔数粘贴、HTML 内嵌图粘贴、非图片 URI 保留草稿）
  - `control-tests`: passed（20/20）
- **视觉复核与证据报告**：`evidence review-save` + `evidence report` 返回 `status: "passed"`, `fresh: true`, `visualStatus: "passed"`，已归档至 [verify-evidence-report.json](artifacts/verify-evidence-report.json)。

## 未验证项与真实阻塞

1. **macOS 平台端编译、单测与真实 Mac 粘贴交互（阻塞）**：本机为 Linux 环境，无已连接 Mac 机器（`t3_environment_links` 返回空），且缺少 macOS SDK 与 Apple C 交叉编译器（执行 `cargo check --target aarch64-apple-darwin` 在 `zstd-sys` 因 `-arch arm64` 参数不被本机 `cc` 识别而失败）。需在真实 Mac 上执行 `cargo test --manifest-path vendor/nsh-platform-macos/Cargo.toml pasted`、`nsh check apps/desktop` 并用真机微信与系统截图验证。
2. **真实商业软件与微信桌面端 UI 实测（未触达）**：遵循不登录、不打开个人微信及不读取真实私密剪贴板约束，未运行本机 `/usr/bin/wechat` 实测；所有剪贴板结构均由构造的 GTK4 `ContentProvider` 与 `nsh/test` 替身覆盖。
