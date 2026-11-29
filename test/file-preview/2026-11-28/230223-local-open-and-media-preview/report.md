# 手动打开本机文件放宽与桌面媒体预览居中/图标化 验证记录

- 时间与时区：2026-11-28 22:27–23:02 PST（UTC-8）
- 验证人：Antigravity（执行本轮修改与全量验收）
- 目标/触发条件：
  1. 用户在桌面 DeepBot 明确点击当前电脑本地文件链接（`local === true && source.kind === "messageLink"`）时，只要操作系统允许当前账户读取且预览支持该格式，即可只读打开（包含工作区与已连接目录之外的文件，且不受 Bot 文件开关限制）；保持操作系统权限、跨设备授权、聊天附件、Bot 自动读取、资料库产物及聊天/Markdown 自动内嵌资源原有边界。
  2. 桌面独立文件与媒体预览弹窗铺满可用内容区；图片与视频按原比例在预览区水平与垂直居中显示；图片缩放/复位和视频播放/暂停改用 DeepBot 现有 `outline` 圆形纯图标按钮并保留可访问名称与交互能力。
- 代码：基线 `4a5ac0b`，主工作树改动；隔离实例 `sourceVersion = e4048b9964dc4af012b08a6880801a5f0cd3243420c4767d9d3fd0ea32eb97f7`
- 环境：Linux x64（Ubuntu），`nsh 0.4.0 (e626a8d)`，Node `>= 24`，GTK4 + GStreamer，隔离 X11（`/var/tmp/deepbot-xvfb.txzEVm/unpacked/usr/bin/Xvfb`，1280×800，GDK_BACKEND=x11，GSK_RENDERER=cairo），字体 `Noto Sans CJK SC`
- 数据：隔离 `runId = 378d7d78fe796231`（本地替身模型 `DEEPBOT_VERIFY_OK`），以及独立临时 `DEEPBOT_DATA_DIR` + 真实 Node Sidecar（不触碰 `~/.deepbot`）
- 参照：[DESIGN.md](../../../../DESIGN.md)、[弹窗设计](../../../../design/components/dialog.md)、[按钮设计](../../../../design/components/button.md)、[图标设计](../../../../design/components/icon.md)、[聊天功能地图](../../../../references/features/chat.md)、[资料库功能地图](../../../../references/features/library.md)
- 总结论：**通过**（本机 Linux 原生实测、隔离 `verify check` 10/10、`evidence report` `status: passed`、`coordinator` 跨机边界回归 3/3、`mobile` 11/11 与类型检查全通过；未测真实 macOS 与物理手机）

## 复现与预期

1. 前置条件：
   - 构造位于 Bot 工作区及已连接目录之外的独立本地目录，写入可读 `.md`、横图 `640×240` PNG、竖图 `240×640` PNG、8 秒 H.264/AAC MP4（`preview-clock.mp4`）以及 `chmod 000` 不可读文件；在 Bot 消息中放入指向各文件的 Markdown 链接与越界内嵌图片，且将 `settings.permissions.files` 设为 `false`、`connectedFolders` 设为空。
2. 从真实入口执行的操作：
   - 在真实桌面入口（`apps/desktop/App.tsx` + 真实 Node Sidecar）点击各本地文件链接；对图片执行放大（150%）与复位；对视频执行播放、拖动进度条与暂停；在官方隔离场景执行 `library-artifact`（browser 与 native）。
3. 可观察的预期结果：
   - 本机点击工作区外可读 `.md`、PNG、MP4 均可只读打开；`chmod 000` 文件报「没有权限读取文件」；横图与竖图均在预览区水平与垂直居中，下方为 `outline` 圆形纯图标按钮（缩小/放大/复位）与缩放百分比，无文字按钮；视频居中置于圆角舞台，下方为纯图标播放/暂停按钮、进度条与时间读数，播放与拖动均生效。
4. 其它同类入口与边界：
   - 跨设备查看同一 `messageLink`、本地/远端 `artifact`、聊天自动内嵌 `messageImage`、Markdown 内嵌 `markdownImage` 仍严格执行原 `roots` 与 `permissions.files` 校核；热租约下操作系统撤回读权限会被 `check()` 拦截；`apps/mobile` 保留未传 `fill` 的固定舞台高度以适配滚动容器。

## 代码检查

| 命令 / 工作目录 | 退出码 / 用例数 | 结果 | 日志 |
| --- | --- | --- | --- |
| `pnpm --silent verify check --run 378d7d78fe796231` | 退出码 0（10/10 项全过：Agent 199/199、Desktop 142/142、Control 22/22、Rules 7/7、Feature Map 14页/61入口、Source Rules 24条、Clippy、Agent/Desktop 类型 0 错） | 通过 | [verify-check.json](artifacts/verify-check.json) · [agent-test.log](logs/agent-test.log) · [ui-test.log](logs/ui-test.log) · [control-test.log](logs/control-test.log) |
| `node --test packages/coordinator/tests/file-preview.test.ts` | 退出码 0（3/3 通过，含本机放宽与跨设备拦截实测） | 通过 | [coordinator-preview.log](logs/coordinator-preview.log) |
| `nsh check apps/mobile && node --test apps/mobile/tests/*.test.mjs` | 退出码 0（类型检查 0 错，11/11 通过） | 通过 | — |
| `pnpm --silent verify evidence report --run 378d7d78fe796231` | 退出码 0（`status: "passed"`，`fresh: true`，`visualStatus: "passed"`） | 通过 | [evidence-report.json](artifacts/evidence-report.json) · [visual-review.json](artifacts/visual-review.json) |

`unknown class` 检查：通过（`ui-types.log` 与 `ui-test.log` 零 `unknown class` 诊断）。

## 原生截图与实际对比

| 检查项与位置 | 参照/修改前图片 | 本次原生图片 | 实际查看结果及差异 | 结论 |
| --- | --- | --- | --- | --- |
| 本地工作区外文档只读打开（`permissions.files = false`） | — | [01-outside-text.png](screenshots/01-outside-text.png) | 工作区与关联目录外的 `outside-note.md` 正常渲染 Markdown 排版，完整撑满预览区 | 通过 |
| 操作系统不可读文件（`chmod 000`）边界保持 | — | [02-outside-os-denied.png](screenshots/02-outside-os-denied.png) | 拒绝打开，预览卡居中显示红色「没有权限读取文件」与「重试」按钮 | 通过 |
| 横图（640×240）居中与纯图标缩放栏 | [修改前示例](../../../../reports/file-preview-v1/screenshots/linux-image-fit.png) | [03-image-landscape-centered.png](screenshots/03-image-landscape-centered.png) | 相比修改前仅靠上方、文字按钮左对齐，现图片在可用区水平与垂直居中，下方居中显示缩小/放大/复位圆形 `outline` 图标按钮及 `100%`，无文字按钮 | 通过 |
| 图片放大交互与图标启用态切换 | — | [04-image-landscape-zoomed.png](screenshots/04-image-landscape-zoomed.png) | 点击放大图标后升至 `150%`，缩小与复位图标由禁用浅态切换为可用深态 | 通过 |
| 竖图（240×640）居中展示 | — | [05-image-portrait-centered.png](screenshots/05-image-portrait-centered.png) | 竖向图片保持原比例，在预览舞台左右与上下均居中 | 通过 |
| 视频居中、纯图标播放键与进度/时间条 | [修改前视频](../../../../reports/file-preview-v1/screenshots/linux-seek50.png) | [06-video-paused-centered.png](screenshots/06-video-paused-centered.png) | 视频置于圆角深色舞台中央，控制条收口为单行：纯图标播放按钮（`label:播放`）、全宽进度条与 `0:00 / 0:08` | 通过 |
| 视频真实播放与暂停图标切换 | — | [07-video-playing.png](screenshots/07-video-playing.png) | 点击播放后真实播至 `00:00:01.367`（`0:01 / 0:08`），按钮切换为双竖线暂停图标（`label:暂停`） | 通过 |
| 视频进度拖动与暂停 | — | [08-video-seeked-paused.png](screenshots/08-video-seeked-paused.png) | 拖动进度条并暂停后画面定格于 `00:00:06.167`（`0:06 / 0:08`），恢复播放图标 | 通过 |
| 官方 `library-artifact` 原生场景 | — | [native-library-artifact-02-artifact-preview.png](screenshots/native-library-artifact-02-artifact-preview.png) | 资料库产物弹窗正常打开并撑满卡片区域，与 [01](screenshots/native-library-artifact-01-artifact-listed.png) 一并完成视觉复核 | 通过 |

是否实际打开原图：是（全部 10 张原生截图均已逐张读取原图核验）。截图尺寸/环境是否一致：是（均为 1280×800 Linux GTK4/X11 原生窗口）。
实际入口点击、输入、保存和持久化结果：已在隔离真机实例点击聊天 Markdown 文件链接与资料库列表，完成缩放、复位、视频播放/拖动/暂停，并通过协议测试验证热租约权限回收与跨机隔离。

## 真实业务与产物

| 操作/输入 | 预期 | 实际结果 | 后端证据/产物及校验值 | 结论 |
| --- | --- | --- | --- | --- |
| 本机 `preview.resolve` 打开目录外可读文件（`files = false`） | 只读放行并流式返回 | 成功返回全文/图片/视频，且 `chmod 000` 与目录外 `artifact`/`messageImage`/`markdownImage` 全拒绝 | [agent-test.log](logs/agent-test.log)（`file-preview.test.ts` 7/7） | 通过 |
| 真实双宿主 Coordinator 同步下本机 vs 远端点击同一外部链接 | 本机通过，远端仍被 `roots` 与 `files` 权限拦截 | 本机读回「主机本地任意可读文件」；远端分别报 `/路径不在/` 与 `/权限/` | [coordinator-preview.log](logs/coordinator-preview.log)（3/3） | 通过 |

## 失败、未验证项与复验

- 缺失环境/未验证项：当前环境未连接真实 macOS（AVPlayer / AppKit）及物理手机，未执行正式打包、安装或发布（符合本轮范围）。
- 影响范围：后端协议与跨端共享 JSX/TSX 逻辑已全量通过；macOS `Video` 控件实际硬件解码与缩放手感需在有 Mac 窗口时补验一次。

## 最终结论

- 代码检查：通过（`verify check` 10/10，Coordinator 3/3，Mobile 类型与 11/11 测试全过）。
- 原生显示：通过（10 张 Linux 原生 1280×800 截图逐张看图确认）。
- 实际交互：通过（图片缩放/复位纯图标操作、视频播放/拖动/暂停、工作区外链接点击均实操通过）。
- 真实业务：通过（本地放宽仅限 `local && messageLink`，操作系统权限、跨设备、附件与自动内嵌边界均实测守住）。

对话中展示的最终结果图片：`01-outside-text.png`、`02-outside-os-denied.png`、`03-image-landscape-centered.png`、`04-image-landscape-zoomed.png`、`05-image-portrait-centered.png`、`06-video-paused-centered.png`、`07-video-playing.png`、`08-video-seeked-paused.png`（均位于本归档目录 `screenshots/` 下）。
