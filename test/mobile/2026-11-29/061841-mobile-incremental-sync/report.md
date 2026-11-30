# 手机与跨电脑会话增量同步验证记录

- 时间与时区：2026-11-29 06:18 起，PST。
- 代码：主树基线 `9aa88d8` 加本轮阶段 1–5、8 和此前并行语音改动。未改生产数据；未打包、安装或发布。
- 隔离桌面 runId：`9efa1d283939d4a3`；源码指纹 `ef616002eeba495af9e71ffe8c24728b2eab3ffec0aabe92da7598b954e62a7f`。Linux 7.0.0-43-generic，NSH 0.4.0（e626a8d），GTK/Xvfb 私有显示，verify 的真实 sidecar 与本地模型替身。
- 手机协议实验：Node v26.13.1、本机环回、合成 Alpha 61 条/Beta 24 条、独立 SQLite 账本。只有 NSH 信号与 vault 为测试替身。与验证 CLI 的隔离实例**不是同一进程**。
- Android 原生补查：API 35、1080×2400、420 dpi，已有 1.2.0 (v3)，只读 AVD。它没有可热载当前源码的 NSH Android 开发宿主。
- 参照：[已验收方案](../../../../reports/mobile-sync-plan-2026-11-29/report.md) 与父事项 [android-reload-audit.json](/var/tmp/deepbot-diag-android-lab-BYWa1x/evidence/android-reload-audit.json)。
- 首轮结论：源码、隔离协议和桌面原生切换分别验证；Node 状态与旧版截图不能替代新版原生验收。此缺口已在[后续新版 QA APK 原生补验](../063813-android-incremental-sync-native/report.md)关闭，Android 结果以[原生汇总](../063813-android-incremental-sync-native/README.md)为准。

## 步骤与结果

[README §8.2 逐行对照](README.md) 记录了 B1、B2、C、D、D′、选图、E、离开期间 3 条、重启及桌面重连。每个场景的协议 `rx/tx kind`、`jsonBytes`、读取计数、连接和状态样本见 JSON。D/D′ 实际等待 10 秒和至少 60 秒，不是缩短定时器。Android 旧版截图与系统 UI 树只证明选图的 Activity 状态，不证明当前手机程序的 NSH `active` 或 Socket 行为。

| 命令（工作目录为主树，另注除外） | 结果与日志 |
| --- | --- |
| `node --test apps/mobile/tests/sync.test.mjs` | 7/7，缓存、加载态、交接、摘要作废、凭证/epoch、生命周期 |
| `node --test packages/agent/tests/multihost.test.ts apps/mobile/tests/sync.test.mjs` | 19/19，含规范化快照、定向窗口等价与旧响应字节对比 |
| `(cd apps/desktop && nsh test tests/multi-machine.test.tsx)` | 9/9，含相交窗口保留分页 |
| `pnpm --filter @deepbot/coordinator typecheck`、`pnpm --filter @deepbot/coordinator test` | 退出 0，16/16；[协议回归日志](logs/coordinator-tests.log)。用 [desktop-read-audit.mjs](artifacts/desktop-read-audit.mjs) 带计数重跑同一 Alpha/Beta 用例，1/1，见[读取 JSON](artifacts/desktop-read-audit.json) |
| `node test/mobile/2026-11-29/061841-mobile-incremental-sync/artifacts/client-relay-audit.mjs <输出 JSON 路径>` | 退出 0；[手机状态与协议实测](artifacts/client-relay-audit.json) |
| Java 17 `javac --release 11 -cp <Android 36 android.jar>:<匹配 NSH AAR 的 classes.jar> -d <临时目录> apps/mobile/android-host/java/app/deepbot/mobile/*.java` | 退出 0；只编译类检查，无 APK |
| `pnpm --silent verify env start --scenario peer-directory`、`pnpm --silent verify env start --run 9efa1d283939d4a3` | 共用 runId；[最终实例](artifacts/verify-env-start.json) |
| `pnpm --silent verify ui run peer-directory --target native --run 9efa1d283939d4a3` | [原生步骤与截图](artifacts/verify-native.json) |
| `pnpm --silent verify api snapshot --run 9efa1d283939d4a3` | [实例后端快照](artifacts/verify-snapshot.json)，原生场景使用同 run 的专用临时数据库 |
| `pnpm --silent verify check --run 9efa1d283939d4a3` | 退出 0，`ok:true`、16/16 passed；Agent 205/205、桌面 147/147、手机 Node 32/32、手机 NSH 9/9。[检查 JSON](artifacts/verify-check.json) |
| `pnpm --silent verify evidence review-input --run 9efa1d283939d4a3`、`pnpm --silent verify evidence review-save --run 9efa1d283939d4a3`、`pnpm --silent verify evidence report --run 9efa1d283939d4a3` | [复核输入](artifacts/verify-review-input.json) · [逐项观察](artifacts/visual-review.json) · [报告 JSON](artifacts/verify-report.json)，`status: passed`，`visualStatus: passed`，14 张原生图 |
| `pnpm --silent verify env stop --run 9efa1d283939d4a3` | [停止回执](artifacts/verify-env-stop.json)；只读 AVD 同时已结束，`dist/` 空 |

## 原生宿主与未验证边界

- 桌面：同一归属端在「行程助手 / 行李助手」之间切换、回读草稿，近期及更早消息可见。另看目录开关、回复过程中本地编辑位置保持。逐图观察见复核 JSON。该 CLI 场景不强制断线；双桌面断线验证用独立真实加密中继 E2E，不能当作 GTK 重连录屏。代表图：[行程初次](screenshots/desktop-route-history.png)、[行李](screenshots/desktop-bag-history.png)、[行程返回](screenshots/desktop-route-return.png)、[翻页](screenshots/desktop-older.png)。
- Android：实际查看 [选图前](screenshots/android-120-before-picker.png)、[选图中](screenshots/android-120-picker.png)、[关闭选图](screenshots/android-120-after-picker.png)。Picker 自己可见且为 RESUMED，旧版主 Activity 暂停，结束回到同一个聊天页。系统相册无照片。当前 Android APK、实际像素滚动位置、B2 原生逐帧、NSH 权限场景、WAN / 真机 Android 不在本次已验证项。
- 初轮诊断中，原测试模型的回复匹配器等待错误；第二轮发现重启时未经协商的目录广播可导致客户端暂时不发送已知摘要，已加对应回归并在第三轮按原时序追踪通过。两轮中间 JSON/日志保留为排查记录，不算最终证据。
- 未调整发送重试语义、首页红绿点、冷启动磁盘缓存和逐事件重放。无 3b：应用运行状态增量也废弃摘要。
