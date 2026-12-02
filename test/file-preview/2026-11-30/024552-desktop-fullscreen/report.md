# 桌面图片预览全屏

2026-11-30 02:45–02:46 PST，在 Ubuntu 26.04.1 x86_64、GTK 4.22.4、NSH 0.4.0（`e626a8d`）上运行正式 `App.tsx`。使用独立的 Xvfb 1440×900 显示、Openbox 窗口管理器和隔离 SQLite 数据，经真实 Node sidecar 打开聊天中的应用样图。

验收实例为 `f490d72bf2e8926b`，源码指纹为 `16851c34df71ef8c6c54718d789b9fc338f22ad891d2c965deb0b0df09c06723`。基准 Git 提交为 `bef792c53bd096b62d49d03062ad3035e3607890`，本轮预览改动在主工作树。 [实现](../../../../apps/desktop/ui/components/FileViewer.tsx) · [运行信息](artifacts/run.json) · [交付文件摘要](artifacts/changed-files.sha256)

## 原生窗口与交互

从 Bot 回复点击图片打开预览，先放大到 150%。通过工具栏进入全屏，并在两轮分别用工具栏按钮和 X11 键盘的 Esc 退出。系统尺寸和位置由 `xwininfo` 读取，状态来自 Openbox 的 `_NET_WM_STATE`。截图是 NSH 截取的 GTK 内容区，对应系统窗口 1280×800 和 1440×900，截图尺寸分别为 1270×790 和 1430×890。

| 实际操作 | 原生检查结果 | 截图 |
| --- | --- | --- |
| 在预览中放大到 150% | 全屏图标位于放大与复位之间，窗口边界为 `(160,28) 1280×800` | [窗口预览](screenshots/01-windowed-150.png) |
| 点击全屏 | 同一窗口到达 `(0,0) 1440×900`，与显示根窗口相同，窗口管理器确认 `_NET_WM_STATE_FULLSCREEN`。聊天界面收起，工具栏留在底部 | [系统全屏](screenshots/02-fullscreen-150.png) |
| 在全屏中放大再缩小 | 150% → 225% → 150%，窗口持续全屏 | [全屏 225%](screenshots/03-fullscreen-225.png) |
| 点击退出全屏 | 全屏标记清除，窗口回到原尺寸、位置与预览，显示 150% | [按钮退出](screenshots/04-restored-button-150.png) |
| 再进入全屏，按一次 Esc | 全屏标记清除，同一弹窗仍打开，原尺寸、位置与 150% 缩放恢复 | [Esc 前](screenshots/05-fullscreen-before-esc.png) · [Esc 后](screenshots/06-restored-esc-150.png) |
| 在恢复的预览中缩小再按 Esc | 缩小至 100%，普通预览中的 Esc 仍能回到原聊天 | [缩小到 100%](screenshots/07-restored-100.png) · [回到聊天](screenshots/08-back-to-chat.png) |

已逐张查看 8 张原生截图。两种退出后的图片区域与初始 150% 预览逐像素相同。原生跟踪中，同一图片和工具栏节点跨两次全屏来回使用，最后一次关闭普通预览时释放。 [窗口状态](logs/window-state.log) · [像素对照](logs/restored-image-comparison.log) · [原生跟踪](logs/native.log)

`nsh test --target linux --trace App.tsx` 退出 0，1/1 通过。标准 verify 原生场景使用裸 Xvfb。本轮使用同一实例源码，通过私有 Openbox 验证系统状态，并由 `xdotool` 发送真实的 X11 Esc。 [交互步骤](artifacts/native-steps.ts) · [系统断言](artifacts/native-driver.py)

## 项目检查

2026-11-30 02:59 PST，复用同一主工作树上的 `pnpm --silent verify check --run 4bf8460b7be45b64`。命令退出 0，18/18 项通过，桌面 161/161、Android 中继等测试 43/43 通过。门禁源码指纹为 `cb31cb7ec45e31197ca801b0804eab6c5bf71dc3871db18c43f1465b9eff872e`，完成后核对当前主树为 `fresh: true`。 [全量门禁原始结果](artifacts/verify-check-final.json) · [桌面回归](logs/verify-check-final-desktop.log) · [Android 回归](logs/verify-check-final-android.log)

Linux 原生验收快照、全量门禁快照和当前主树的 `apps/desktop` 共 154 个文件逐文件一致。两个快照间差异为 Android 的三个源码及测试文件和一份功能地图，原生宿主与 sidecar 源码一致。沿用上面的 Linux 系统全屏、按钮和 Esc 退出及缩放证据。 [源码对照与指纹](artifacts/desktop-source-comparison.json)

同一实例与源码指纹的全量复验也通过 18/18，实际进程退出码为 0。两次结果的字段差异仅为各检查耗时。 [复验原始结果](artifacts/verify-check-repeat.json) · [复验退出码](artifacts/verify-check-repeat.exit)

### 首轮检查与原生场景

`pnpm --silent verify check run --run f490d72bf2e8926b` 在验收快照中 17/18 项通过，桌面类型检查与桌面 161 个用例全部通过。Android 共享 Bot 的中继回归在快照中等待对端状态超时。并行任务更新后，在当前主树执行 `node --test apps/mobile/tests/*.test.mjs`，43/43 通过，含同一个共享 Bot 用例。桌面源码目录与原生验收快照逐文件一致。 [检查结果](artifacts/verify-check-run.json) · [桌面回归](logs/ui-test.log) · [快照超时](logs/mobile-tests.log) · [当前 Android 回归](logs/latest-mobile-tests.log)

`pnpm --silent verify ui run library-artifact --target native --run f490d72bf2e8926b` 退出 0。已复核文本产物在资料库列表显示、点击打开后完整呈现内容及复制入口。 [资料库列表](screenshots/09-artifact-listed.png) · [文本预览](screenshots/10-artifact-preview.png) · [原生场景日志](logs/library-artifact.log)

首轮 `evidence report` 的 `visualStatus` 为 `passed`，汇总状态为 `stale`。验收期间并行的 Android 源码更新了工作区指纹，首轮快照的 `checks:ui` 含上述 Android 回归超时。 [首轮汇总结果](artifacts/evidence-report.json) · [资料库截图复核](artifacts/visual-review.json)

原生桌面实测覆盖 Linux GTK/X11。Wayland、macOS 与 Windows 的系统窗口状态待实测。
