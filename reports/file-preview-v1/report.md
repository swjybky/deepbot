# 跨设备只读文件预览 · 实施与验收

2026-11-28，主工作树 `/home/swj/project/deepbot`，基线 `4a5ac0bbf7e2` 加现有工作区改动。Pi / GPT-6.2 Astra / max。按[已确认的调查方案](../file-preview-investigation-2026-11-28/report.md)实现；没有发布或向用户设备安装、重启。以下“Android”指单独的 API 35 x86_64 **模拟器原生应用**，不代表物理手机；“双宿主”不代表 Mac。

**交付内容：** 聊天已发送图片、Bot 消息中的实际文件链接、事项产物和资料库文件共用一个只读查看器。图片适框、缩放、平移、复位；文本可选择/复制；完整 Markdown 默认排版，可切回未改写的原文；远端短视频显示接收进度，完整性验证后才出现播放器。没有边收边播、文件编辑、外部打开回退或通用下载地址。

![Linux 原生窗口；8 秒视频暂停在拖到的 4.000 秒](screenshots/linux-seek50.png)

### 实际验证到哪一步

| 环境 | 做过的操作与观察 | 原始证据 |
|---|---|---|
| **本机 Linux**（NSH 0.4.0、GTK 4.22、GStreamer 1.28、独立 X11） | 真实 sidecar + 正式入口。资料库打开 TXT；从聊天文件链接打开 MP4、中文 TXT、MD 和 PNG。图放大到 150% 并用鼠标拖动、复位；视频能播放、暂停。拖/点到 10%、50%、90% 得到烧录时间 **0.733、4.000、7.167 s**。Markdown 表格/代码块可读；原文复制到 NSH 测试剪贴板，与工作区原文件（含缩进换行）逐字一致。 | [资料库](evidence/native-library.json) · [播放与复制实测](evidence/linux-actions.log) · [播放](screenshots/linux-playing.png)/[暂停](screenshots/linux-paused.png) · [10%](screenshots/linux-seek10.png)/[90%](screenshots/linux-seek90.png) · [适框](screenshots/linux-image-fit.png)/[平移](screenshots/linux-image-pan.png) · [排版](screenshots/linux-markdown.png)/[复制原文](screenshots/linux-source-copy.png) |
| **双 Linux 宿主协议** | 两个独立账本/设备密钥、真实 loopback 协调服务和 control/bulk WebSocket。同 ID Bot、同名文件读到各自内容；中文空格路径、消息链接指纹、事项的四个产物 ID、同一产物“说明＋文件”。518,953 字节视频分段接收并与源逐字节相等。epoch 错误、错 Bot/消息、变更 hash、撤掉 files、移出 roots 均拒绝；传输中撤权限没有 ready，释放后缓存 **0**。另验真正移入归档页的消息、重复块/前置 meta 缺失/错误完成摘要。 | [双宿主实测](evidence/double-host.tap) · [引用/边界测试](evidence/boundaries.tap) · [协调服务回归](evidence/coordinator.tap) |
| **Linux → 原生 Android**（Android 15 / emulator-5580） | 用独立 QA 账号、ADB reverse 接真实归属机。实际点击了已发送聊天图、回复中的文件链接、**已结束事项 → 产物 → 查看文件**、**资料库 → 产物 → 查看文件**。接收 **63%** 时没有播放/定位控件；校验后首帧时间 0。原生触控拖至 10%/50%/90%，烧录帧 **0.633、3.900、7.133 s**；可暂停、回拖再继续。图放大平移；Markdown 切原文并复制后，同一私有文件名和 SHA 没变，关闭回原产物页。播放时 Home 后私有目录变空。 | [收取](screenshots/android-receiving.png) · [首帧](screenshots/android-first-frame.png) · [拖条录屏](evidence/android-seek.mp4) · [50%](screenshots/android-seek50.png) · [事项](screenshots/android-work-video.png)/[资料库](screenshots/android-library-video.png) · [入口操作记录](evidence/android-entries.log) · [聊天图](screenshots/android-chat-image.png)/[平移](screenshots/android-image-pan.png) · [切换复制记录](evidence/android-md-lease.log) · [后台回收](evidence/android-background.log) |
| **真实 Mac** | **未验证**。没有使用获准的 Mac/AVPlayer 窗口。Linux 双宿主只证明协议；不能证明 Mac 的私有 URL、硬件解码、鼠标拖条或音频输出。 | 无 Mac 截图或录屏 |
| **物理 Android** | **未验证**。没有向用户手机安装测试版；模拟器使用了真实 MediaPlayer 和只读 fd，不等于已覆盖不同厂商机型或功耗/硬解。 | 无物理机证据 |

**同一测试片**：[合成原片](../../packages/agent/tests/fixtures/preview-clock.mp4)是 8 s、640×360@30、H.264 Main/yuv420p、AAC-LC、索引在文件尾；[ffprobe](evidence/sample.json)。SHA-256 `d52486352b190e05509206765ecf9ec2fc4d168c4e2758cfcf41ef0c15d81898`，与 Android 的 0600 私有副本一致。Android 录屏是交互过程，不是拿原片代替录屏。

### 文件授权、传输及源代码

- [协议](../../packages/agent/src/protocol.ts)、[归属侧解析](../../packages/agent/src/runtime/preview-source.ts)：请求仅带 host、Bot、epoch 与具体来源。消息链接指纹为规范化目标的 SHA-256，**不是新路径参数**；从原消息的 Markdown 链接重解，代码块/普通文字不产生读取权。相同目标重复出现视为同一文件，不以显示名区分。已发送图片须存在于对应消息，账本内正文须属于该 Bot 的事项；磁盘文件额外检查当前权限/roots、普通文件 fd 的身份/版本及已登记 hash。
- [播放器格式边界](../../packages/agent/src/runtime/preview-mp4.ts)、[归属端](../../packages/agent/src/multihost/preview-owner.ts)、[接收端](../../packages/agent/src/multihost/preview-receiver.ts)、[桌面缓存](../../packages/agent/src/runtime/preview-cache.ts)：独立加密 `preview` 数据通道；先 meta，64 KiB 块、最多四块未确认，写入后归还额度。检测到序号、长度、摘要、授权或文件变化则不交付。每次重开重新授权；无永久媒体库。已断线不能新读；已显示的文字/像素不可能被收回。
- [共用查看器](../../apps/desktop/ui/components/FileViewer.tsx)、[远端详情](../../apps/desktop/ui/components/PeerPanel.tsx)、[Android 私有缓存](../../apps/mobile/android-host/java/app/deepbot/mobile/PreviewFiles.java)、[播放器](../../apps/mobile/android-host/java/app/deepbot/mobile/PrivatePlayer.java)。手机只把单块送 Java 写盘；视频的 JS 返回值是已完成的不透明句柄，不是媒体字节、外部路径或通配 `file://` 权限。旧账本无需迁移；旧端保留原小图/面板，不调用远程系统打开器。文本上限 256 KiB，截断时仅原文；静态图输入 ≤8 MiB、≤3600 万像素，显示最长边 ≤2048。Markdown 不执行 HTML、把内嵌图替成文字。

### 弱网与边界

[实测脚本](evidence/bulk-limit.mjs) / [原始数据](evidence/bulk-limit-rtt.json)：两端各经同一测试 TCP 延迟桥，单向各段 20 ms（端到端往返约 **80 ms**），归属端加密发送限速 2 MiB/s。同一 MP4 填充合法 `free` box 到边界，不改变轨道。两端、协调服务和延迟桥**共用一个 Node 进程**；RSS 是该进程采样增量，不是 Android 堆或单台机器内存承诺。

| 文件 | 完整接收并核验 | 进度通知 | 传输中发聊天到 ACK | 面板控制 P95（空载 98 ms） | 聚合 RSS 峰值增量 | 释放后文件数 |
|---|---:|---:|---:|---:|---:|---:|
| 8 MiB | 3.518 s | 23 | 89 ms | 100 ms | 0.66 MiB | 0 |
| **64 MiB（含上限）** | **32.226 s** | 255 | **92 ms** | 96 ms | 4.13 MiB | **0** |

64 MiB+1、越界符号链接、超像素图片、非 UTF-8、边界半个汉字、空/BOM、损坏或不支持的 MP4 均有独立拒绝/截断断言。截断/缩图的传输摘要只指显示的副本。

### 联动门禁与覆盖缺口

**隔离浏览器补验（run `1bb7d661905660bd`）：** 浏览器和 Linux 原生的 `library-artifact` 均退出 0；其余三个相关原生场景也通过。全仓 10/10，聚合 `evidence report: passed`（无缺项）。参见[复现、鉴权反例与主截图](../../test/file-preview/2026-11-28/075906-isolated-preview-bridge/report.md)、[聚合 JSON](../../test/file-preview/2026-11-28/075906-isolated-preview-bridge/artifacts/evidence-report.json)。以下保留首轮证据及没有变化的平台边界。

- [资料库功能地图](../../references/features/library.md)登记 `preview.resolve` / `preview.release`。桌面[表格内与历史消息链接断言](../../apps/desktop/tests/markdown.test.tsx)验证消息 ID 及规范目标指纹，保留 HTTP 链接/本机显示位置行为，并断言不走系统打开。没有删除用例或弱化成“点击不报错”。
- 首轮隔离实例 `518d95427edb09db`，sourceVersion `3ceb63689d5a402cd11f56c01af1590583a97c62d997cdb6b218b5eaf1112eb8`。最终 `pnpm --silent verify check --run 518d95427edb09db` **退出 0，10/10 passed，0 failed/blocked**（189 个 Agent、136 个桌面、21 个 control、5 个规则用例；[两处业务断言所在的 Markdown 组 10/10](evidence/markdown.log)）。原生视觉复核 passed；综合场景报告为 **failed，仅 ui:browser**。[全仓门禁 JSON](evidence/verify-check.json) / [退出码](evidence/verify-check.exit) / [视觉与场景报告](evidence/verification-report.json)。移动端不在该门禁内，另跑了 [nsh check](evidence/android-types.log)、[6 个手机协议用例](evidence/mobile-protocol.tap)和仅供此 AVD 的 Java/JDK17 宿主构建。
- **首轮浏览器失败原因：** 当时隔离测试桥的白名单只有旧文件接口。[原始失败场景](evidence/browser-library.json) / [日志](evidence/browser-library.log)。后续已在测试桥内登记两个预览命令、匹配各自的真实回执，没有放宽归属端权限。
- **仍未验**：真实 Mac/物理手机；1080p/30、有声/无声全组合及扬声器听辨；逐设备 8/64 MiB 堆和首帧延迟分位数；磁盘真正写满、真实公网断连/丢包重连；每种图像格式在每一入口的原生矩阵。64 MiB 是实际 Linux 双端收取上限，不是已测完所有设备。没有转码、大视频流播、编辑、外部查看器依赖、发布包或用户设备部署。
