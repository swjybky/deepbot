# Android 首页运行概览

## 最终复验

共享全仓轮次 `6dc656353c0f8f69` 实际退出 0，`ok: true`，18 项全部通过。文件上传和播放器报告中的原始 JSON 与退出码逐字节相同，原样归档于本报告。共享轮次的 verify 聚合状态为 `passed`，其 Linux 原生结果属于原轮次。Android 画面和业务动作由本报告的 ADB 复验记录证明。 [原始全仓 JSON](recheck/artifacts/verify-check.json) · [退出码](recheck/artifacts/verify-check.exit) · [共享轮次聚合报告](recheck/artifacts/evidence-report.json)

当前主树和存留的检查快照均为 `d93d5f0002b365606efac8b70ce5ac6e7544c5a5688ea347ed0c2b5aaeef85a6`。逐文件复核了 180 个 Android、共用界面、Agent 和协调服务文件，内容均与通过快照一致。和首轮 Android 证据相比，三个概览与已看判定模块一致，手机首页、客户端和宿主加入了普通文件链路，归属端目录、事项和预览链路也有变化。 [指纹](recheck/artifacts/source-fingerprints.json) · [逐文件 SHA-256](recheck/artifacts/source-file-comparison.json)

首轮安装包的 NSH 字节码、能力清单和 Java DEX 与新包内容不同。本轮从与通过快照匹配的主树生成 QA APK，读回模拟器里的 APK 并核对了完整 SHA-256。 [前后 APK 各条目 SHA-256](recheck/artifacts/apk-payload-comparison.json) · [设备读回](recheck/artifacts/installed-sha256.txt) · [构建及校验](recheck/logs/qa-build.log)

2026-12-01 06:37–06:40 PST 在 Android 15 / API 35 隔离模拟器重跑。两台真实 PC sidecar 和协调服务使用独立测试数据。构建、sidecar 启动、原生测试前后及最后的 verify 查询使用相同源码指纹，当前主树返回 `fresh: true`。两次读取模拟器上的 APK 摘要一致。原生脚本退出 0，共 20 个检查点。 [同源校验](recheck/artifacts/same-source-proof.json) · [最终 verify 状态](recheck/artifacts/verify-env-at-handoff.json) · [设备环境](recheck/artifacts/environment.txt) · [原生退出码](recheck/artifacts/native.exit) · [操作日志](recheck/logs/native.log)

| 原生场景 | 实际结果 | 证据 |
| --- | --- | --- |
| 首页双圆标及归属端流转 | 两个圆标均可打开概览。等待、恢复、验收和完成实时更新计数。1080×2400 与约 305dp 宽的 800×1600 画面，圈标与页头按钮同高，弹层完整进屏 | [最终主截图](recheck/screenshots/05-home-main.png) · [实时概览](recheck/screenshots/04-live-overview.png) · [窄屏](recheck/screenshots/15-narrow-overview.png) |
| 同账号会话、共享列表及完成详情 | 会话里结果未出现时仍有未看，翻到结果后清除。共享事项的执行中列表、完成列表及详情均能打开，读取详情后未看清除 | [结果可见](recheck/screenshots/08-chat-result-visible.png) · [共享详情](recheck/screenshots/10-shared-detail-read.png) |
| 冷启动、重连及撤销 | 断线时显示横线。重连保留 1 件未看。继续保持概览开启，撤销授权后进行中和未看同时变为 0 | [重连](recheck/screenshots/12-reconnected.png) · [撤销](recheck/screenshots/13-revoked-live.png) · [中继与面板回包](recheck/artifacts/wire.jsonl) |
| 从概览进入会话并选普通文件 | Android 系统文档选择器选中 66 B 的 HTML，发送后会话显示附件。真实归属端账本只出现一条对应消息，工作区落盘文件与选取样本的 SHA-256 相同 | [系统选择器](recheck/screenshots/17-native-file-picker.png) · [会话附件](recheck/screenshots/18-upload-in-chat.png) · [落盘校验](recheck/artifacts/shared-paths.json) |
| 从同一会话打开完成事项的视频产物 | 读取 H.264 Main MP4 后播放并暂停。帧内时间码由 0 秒前进到 2.300 秒，退出预览回到原事项。归属端传输摘要与样本一致 | [首帧](recheck/screenshots/19-video-ready.png) · [暂停画面](recheck/screenshots/20-video-paused.png) · [预览回包](recheck/artifacts/shared-paths.json) |

已查看主截图、系统选择器和视频暂停原图，以及全部 20 张原生画面的缩略对照。采集窗口内应用崩溃、未知 class 和 JS 错误计数均为 0。复验覆盖 Android 15 模拟器及隔离服务，实体手机和生产中继未实测。 [图像复核及摘要](recheck/artifacts/visual-review.json) · [界面树断言](recheck/artifacts/native-states.json) · [错误计数](recheck/logs/android-errors.log) · [收尾](recheck/logs/cleanup.log)

在下方复现命令中给 `lab.mjs` 加上合成 MP4 样本路径，并给 `native-verify.py` 加上 `--shared-paths`，即可运行新增的选文件与预览步骤。 [MP4 样本](../../../file-preview/2026-12-01/054511-linux-video-playback/artifacts/samples/avc-main.mp4)

## 首轮记录

2026-12-01 02:07 至 02:09 PST，在 Android 15 / API 35 x86_64 隔离模拟器完成 16 个原生检查点。常规画面为 1080×2400、420 dpi、字体缩放 1.0，并在同一模拟器上改用 800×1600 复核窄屏。手机通过 ADB 环回连接真实协调服务和两台隔离 PC sidecar。两个账号、执行器返回和事项内容均为合成测试数据。 [环境与版本](artifacts/environment.txt) · [操作日志](logs/native.log)

头像右侧依次显示进行中和已完成未看。两圆读取 PC 已有的事项摘要，跟随同账号目录和共享授权刷新。点任一圆标打开同一概览，点同账号 Bot 进会话，点共享 Bot 进该区的只读事项列表。 [首页源码](../../../../apps/mobile/ui/WorkOverview.tsx) · [统计与读取](../../../../apps/mobile/ui/work-overview.ts) · [功能地图](../../../../references/features/android.md)

## 原生实测

| 操作 | 实际结果 | 原图 |
| --- | --- | --- |
| 同步一个已有历史完成项的账号 | 进度和未看均为 0。打开概览后，已完成区仍显示历史总数 1 件 | [初始首页](screenshots/01-zero.png) · [初始概览](screenshots/02-initial-overview.png) |
| 保持概览打开，在两个真实归属端派工，并让同账号事项依次等待、恢复、验收及完成 | 进行中依次变为 1、2、1、2、1；验收通过后未看变为 1，排期助手完成总数 2。顶栏及进行中标题坐标保持稳定 | [执行中](screenshots/03-running-live.png) · [实时更新](screenshots/04-live-overview.png) · [主截图](screenshots/05-home-main.png) |
| 分别点两个圆标，再按 Android 返回或点弹层外部 | 左、右圆都打开同一个概览，返回键和外部触摸收起。账号和新建圆钮同高，分别能进设置和新建页 | [点击脚本与断言](artifacts/native-verify.py) · [控件位置](artifacts/native-states.json) |
| 点同账号 Bot 的已完成行，翻看历史 | 打开排期助手会话后，近期窗口未显示交付结果，回首页仍有 1 件未看。加载并滚到可见的交付结果后，该件转为已看。聊天原有的事项与例行弹层可正常开关 | [结果尚未出现](screenshots/07-chat-result-offscreen.png) · [滚到结果](screenshots/08-chat-result-visible.png) |
| 分别点共享 Bot 的进行中、已完成行，再点完成事项 | 正在执行区请求返回对应共享事项，已完成区进入共享登记列表。详情展示交付正文，未看清零。按返回可到原会话 | [正在执行列表](screenshots/06-shared-running-list.png) · [完成列表](screenshots/09-shared-done-list.png) · [只读详情](screenshots/10-shared-detail-read.png) |
| 保留一件新结果未看，断开手机中继并强停后启动，再恢复中继 | 冷启动显示两处横线和一条「正在连接」。重连后恢复为进行中 0、未看 1，先前已看的两项仍为已看 | [断线冷启动](screenshots/11-cold-disconnected.png) · [重连](screenshots/12-reconnected.png) |
| 保持概览打开，在归属端撤销共享；随后让同账号 PC 离线 | 授权撤销后共享行消失，进行中与未看从 1、1 变为 0、0。同账号 PC 离线后只剩横线，首页普通行提示电脑离线 | [共享撤销](screenshots/13-revoked-live.png) · [电脑离线](screenshots/16-owner-offline.png) |
| 切到约 305dp 宽的视口，点右圆打开概览 | 头像、两个 44dp 圆标和新建按钮在一行。弹层横向收窄并完整进屏 | [窄屏首页](screenshots/14-narrow-home.png) · [窄屏概览](screenshots/15-narrow-overview.png) |

ADB 操作使用 Android 界面树中的标签和控件坐标。共享进行中列表有持续呼吸动画，这一步以原始截图和同次 `panel.res` 返回的 `work:shared` 交叉核对。已根据侧栏概览和后台刷新设计条目看图复核。 [16 张原图摘要与复核](artifacts/visual-review.json) · [事项状态及真实目录、面板回包](artifacts/wire.jsonl)

## 检查与复现

QA 宿主版本为 1.3.4（v13）。设备读回的 APK 摘要与本轮安装记录一致。用全量检查对应的主树源码重建后，Android 包内全部条目的内容摘要与原生实测版一致，覆盖 NSH 字节码、Java 宿主和原生库。 [设备读回](artifacts/installed-sha256.txt) · [同源构建比较](artifacts/qa-payload-equivalence.json) · [QA 构建](logs/qa-build.log)

| 检查 | 结果 | 记录 |
| --- | --- | --- |
| Android 15 模拟器 ADB | 退出 0，16 个检查点。采集期间应用崩溃、未知 class、JS 引用及类型错误均为 0 | [原生操作](logs/native.log) · [错误计数](logs/android-errors.log) |
| `nsh check apps/mobile`、Android 客户端测试、`nsh test apps/mobile`、功能地图检查 | 全部退出 0，客户端 46/46，NSH 10/10 | [移动端类型](logs/mobile-types.log) · [客户端回归](logs/mobile-tests.log) · [NSH 回归](logs/mobile-nsh-tests.log) · [功能地图](logs/map-check.log) |
| `pnpm --silent verify check --run 803c7f40fca8500c` | 退出 1，14/18。Android 四项全部通过。未通过项为 `agent-types`、`agent-tests`、`coordinator-types` 和 `desktop-types` | [检查结果](artifacts/verify-check.json) · [Agent 类型](logs/agent-types.log) · [Agent 回归](logs/agent-test.log) · [协调服务类型](logs/coordinator-types.log) · [桌面类型](logs/ui-types.log) |
| `pnpm --filter @deepbot/agent typecheck` | 02:16 PST 主树复核仍失败，涉及并行修改的 `bot/tools.ts`、`bot/self.ts`、`runtime/agy-runtime.ts` 和 `runtime/bridge-mcp.ts` | [当前主树复核](logs/current-agent-types.log) |

全量检查的源码指纹为 `a006a5b872e3a9e275641243273d817c244e18d1c8f35c594fa16174f0720634`。Agent 类型检查缺少 `activeCliRequestId` 并发现调用参数不匹配，协调服务的类型检查受前者影响。桌面模型配置缺少 `antigravity-cli` 映射。检查期间主树其它源码继续变化，`verify evidence report` 记录为 `stale`。Android 截图和操作以本报告的 ADB 原生证据为准。 [verify 证据状态](artifacts/verify-evidence.json) · [测试实例清理](artifacts/verify-cleanup.json)

复现使用主工作树和空数据的隔离 AVD。在仓库根目录运行下列命令，把 `<模拟器序列号>` 替换为 `adb devices -l` 中的专用 AVD。归属端启动后保持运行，另开终端执行最后一条命令并使用同一临时目录。 [Android 构建说明](../../../../apps/mobile/README.md)

```sh
qa_dir=$(mktemp -d /var/tmp/deepbot-work-overview.XXXXXX)
DEEPBOT_ANDROID_QA_BUILD=1 apps/mobile/android-host/build.sh "$qa_dir/Overview-QA.apk"
adb -s <模拟器序列号> install "$qa_dir/Overview-QA.apk"
node test/mobile/2026-12-01/020000-android-work-overview/artifacts/lab.mjs "$qa_dir"
python3 test/mobile/2026-12-01/020000-android-work-overview/artifacts/native-verify.py "$qa_dir" <模拟器序列号>
```

实体手机与生产协调服务未实测。 [隔离 Android 环境收尾](logs/android-cleanup.log)
