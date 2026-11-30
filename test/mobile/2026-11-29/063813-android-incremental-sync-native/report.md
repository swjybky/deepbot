# Android 会话增量同步：原生 APK 补验记录

- 时间：2026-11-29 06:38–06:49 PST（原生操作），其后做全量检查。
- 目标：验收[方案 §8.2](../../../../reports/mobile-sync-plan-2026-11-29/report.md)的 Android 原生行为，补齐[首轮](../061841-mobile-incremental-sync/README.md)仅有手机源码协议验证的缺口。本轮未改产品源码，保留并行语音改动。
- 代码：主工作树 `9aa88d86` 加当前未提交的增量同步和语音改动。QA APK `1.3.1`（v10，与已发布版本号相同），SHA-256 `5f873b1b90ff88686b373f5620a537e6ee2679288bd3ee5f983815b1b3bdb3d9`，[构建环境](artifacts/build-environment.txt) · [预/后置门禁与 APK 验签](logs/qa-build.log) · [安装回执](logs/install.log) · [版本](artifacts/package-version.txt)。
- 环境：Linux x86_64、NSH 0.4.0 (`e626a8d`)、Node 26.13.1、JDK 17、Android SDK 36；Android 15 (API 35)，`deepbot_qa_api35` / `emulator-5582`，1080×2400 / 420 dpi，`-read-only -no-snapshot -no-window -gpu swiftshader_indirect -noaudio`。点击、系统键、输入和滚动均由 ADB 驱动真实 Android 窗口；无移动端 Mock、无 Web 画面。除 B2 的 5 张视频抽帧外均为 `adb exec-out screencap -p`，配 `uiautomator dump`。
- 归属端：真实 `DeepBotApp`、`BoardStore`、同进程真实 `CoordinatorServer` 加密中继，`adb reverse` 接到仅本机监听的协调服务；独立临时账本和合成测试账号。复用首轮 `client-relay-audit` 的建账方式和 Alpha 61 条 / Beta 24 条合成消息（另有默认空 Bot「小菜」），只有模型用确定性替身；没有调用云语音识别。不读取父事项账本、生产账号或用户图库。
- 结论：派工的 8 项原生场景均过，详情见[含 §1 基线、绝对证据路径的汇总](README.md)。原生验收由 ADB 单独执行（`verify ui --target native` 是桌面宿主，不支持安卓；不虚报 CLI `evidence report` 为通过）。独立原生可视复核 [visual-review.json](artifacts/visual-review.json) `visualStatus: passed`。

## 复现入口

在 `/home/swj/project/deepbot` 主树运行。此处环境变量 `R` 指本轮存证目录、`D` 为新建的私有临时目录；不用发布入口或 `dist/`：

```sh
R="$PWD/test/mobile/2026-11-29/063813-android-incremental-sync-native"
D=$(mktemp -d /var/tmp/deepbot-sync-qa-$(date +%H%M%S).XXXXXX)
DEEPBOT_ANDROID_QA_BUILD=1 apps/mobile/android-host/build.sh "$D/DeepBot-QA.apk"
node "$R/artifacts/native-owner-lab.mjs" "$D/lab"  # 本机独立进程，监听端口见 ready.json
```

启动只读 AVD（仅在临时会话卸载同名旧包），安装 QA APK；`adb -s emulator-5582 reverse tcp:29389 tcp:<ready.json 的协调端口>`。在 Android 的登录页输入环回地址 `http://127.0.0.1:29389` 与 [实验脚本](artifacts/native-owner-lab.mjs)声明的合成测试账号。通过同机 Unix socket `curl -fsS --unix-socket "$D/lab/lab.sock" http://localhost/<操作>` 使用 `begin/<场景>[/延迟ms]`、`mark/<标签>`、`status`、`end`（将观测写入 `owner-wire.json`）；E 使用 `live`，退订后补 3 条使用 `away`，发送完成并结束计数后用 `sent` 回读账本。观测打在归属端，按手机设备过滤，不记录访问凭证或信封密钥。

1. B1：进入 Alpha，拉到顶部点击「加载更早消息」，上滚到 Msg-42，回应用首页再进入。归属端分页响应是普通十条（2494 B，游标 `alpha-m042`）；重进无目录请求。
2. B2：退首页后开始 `adb shell screenrecord --bugreport --verbose --size 720x1600 --bit-rate 5M --time-limit 6 ...`，再点 Alpha；owner 在发送权威会话响应的位置额外持有约 1800 ms（请求→发送 1803 ms、hold→发送 1801 ms），未改 APK。原始 MP4 40 帧，以第一帧确实显示聊天的第 20 帧作为 0 ms，后续全部 21 个聊天帧逐帧核对 Msg-42～49；[抽帧脚本](artifacts/extract-b2-frames.py)另用 OCR 核对。录制是 VFR，UI 静止时不会重复编码，前四个采样时刻显示同一编码帧而不是四次重绘，1800 ms 对应第 31 帧。[0](screenshots/b2-warm-frame-at-0000ms.png) / [200](screenshots/b2-warm-frame-at-0200ms.png) / [450](screenshots/b2-warm-frame-at-0450ms.png) / [900](screenshots/b2-warm-frame-at-0900ms.png) / [1800](screenshots/b2-warm-frame-at-1800ms.png) ms。[时间和帧号映射](artifacts/b2-frame-times.json)。最早一次冷入的 UI 树亦显示加载文案；为使 PNG 和 UI 树都明确处在等待期，稍后 `am force-stop` 并启动新进程、待首页就绪后首次打开 Alpha，单独延迟 5200 ms；同一 `B2_cold_native` 采集截图与树后还未发 `window`。
3. C：先预热 Beta 的首次窗，再回 Alpha；按 Alpha→首页→Beta→首页→Alpha 实操，两次均带 known。D/D′：把 Alpha 停在已经翻页后的非顶端位置再按系统 HOME，分别等待 10.01 s、65.01 s，返回同一 Activity。D/D′ 前后 XML 的 Msg-44～49 bounds 完全相同；消息区 `(30,400)–(970,2075)` RGB 逐像素相同，不比较状态栏时钟或滚动条。D′ 在归属端收到正常关闭码 `1000`（HOME 操作标记后约 60.03 s）；回前台成功协商的 184 B 是 Bot 目录响应，不是省略控制通道的 `directory.state` 握手。
4. Picker / 权限：从 Alpha 点「添加图片」，打开系统空相册后按返回。为触发麦克风权限，在 App 界面保存只指向环回地址的假语音配置（不点「测试连接」），然后按住聊天麦克风，选择 `DON’T ALLOW`。两次均观察到当前 `MainActivity` 的 `performPause` → `RESUME_ACTIVITY`、同一 PID、同一 Activity 实例。返回后各有一个负时间戳 ping（-2/-3）；该 ping 只由 `DeviceRelay.probe()` 发送，而唯一调用处是 `client.setActive(true)` 从非 active 恢复后的路径，入口是 `App` 的 `lifecycle() === "active"` effect。用它判断非 active→active，不用 Activity 暂停本身代替 NSH 状态，也不声称测到了 NSH 非 active 的精确枚举值。两次弹窗约 3.34/4.31 s（操作标记间隔）均无 socket close/open 或取票。[Android 生命周期事件](logs/android-lifecycle-events.log)与 [owner-wire.json](artifacts/owner-wire.json) 的 `picker` / `permission` 相互印证。
5. E：停留在 Alpha 底部，归属端本地 `owner.command(message.send)` 走真实账本和模型回复路径，不用手机请求触发；原生界面新增用户及回复气泡。离开 3 条：先在 E 之后重新进入一次取得新的窗口摘要（应用 delta 会作废旧摘要）；退到首页并确认 `thread.unwatch` 后从归属端一次写入三条，重进时携带摘要并返回 `window`，三条逐条确认且无重复。
6. 草稿和发送：输入 `DraftPersistsNativeQA` 后回首页，未发任何写请求；再进后相同文字仍在 `EditText`，只点一次发送。发送请求和 `command.res` 无消息体回执匹配同一外层 RPC requestId；账本另有内层幂等 ID，按 `thread.delta` 中的消息 ID 核对归属端账本与 UI。原生输入框清空、无「重试」，回首页无「查看待确认操作」。

## 检查与收尾

| 命令 | 证据 |
| --- | --- |
| `pnpm --silent verify env doctor` | 执行得到 `ok:true`（ADB 原生补验不依赖此机缺少的 Xvfb） |
| `DEEPBOT_ANDROID_QA_BUILD=1 apps/mobile/android-host/build.sh "$D/DeepBot-QA.apk"` | [环境与退出码](artifacts/build-environment.txt) · [QA 两段门禁/验签](logs/qa-build.log) |
| `python3 "$R/artifacts/extract-b2-frames.py" 20` | [VFR 时间戳](artifacts/b2-frame-times.json) · [日志](logs/extract-b2-frames.log) |
| `pnpm --silent verify check`（最后一次文档修改后，主树检查） | [完整 JSON](artifacts/verify-check.json) · [stderr](logs/verify-check.stderr.log) · [退出码](artifacts/verify-check.exit.txt) |

- 原生复核：35 张 PNG 已逐图看过、逐一记观察和 SHA-256；B2 的 5 张帧图共用回包后聊天 XML，冷进入另有等待中的 XML。归属端数据字节和操作时间均为当场实测。应用进程 [FATAL EXCEPTION / unknown class 计数](logs/android-error-counts.txt)均为 0。
- 清理：[日志](logs/cleanup.log)显示移除 `adb reverse`、只读会话中卸载 QA 包、停止模拟器及隔离 owner/coordinator、删除 QA APK 和临时账本；既有 AVD 用户数据/密钥镜像大小与 mtime [前](artifacts/avd-before.txt) / [后](artifacts/avd-after.txt) 相同。`dist/` 始终为空，不发布、不递增版本、不提交。
- 未验证：实体 Android、公网/生产中继、其它系统版本均不在本轮环回实验；只开关系统选图，不选/发真实图片；只验证权限弹窗出现和拒绝返回，不验证授权后录音/识别；发送是成功路径，不注入丢回执或错 epoch。归属机重启和桌面断线仍见[首轮证据](../061841-mobile-incremental-sync/README.md)，未在本轮 Android UI 补测。
