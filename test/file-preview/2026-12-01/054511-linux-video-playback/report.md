# Linux 内置视频预览兼容性修复

2026-12-01（PST），在 Ubuntu 26.04 x86_64 的私有 Xvfb 显示中运行 DeepBot 正式入口，使用 NSH 0.4.0（`e626a8d`）、GTK 4.22.4 和 GStreamer 1.28.2。截图是 1270 × 790 的原生窗口内容。隔离实例为 `f9c177eb48738681`，使用真实 Node sidecar、独立账本和合成视频。Git 基准为 `bef792c53bd096b62d49d03062ad3035e3607890`，修复在主工作树。 [本轮源码校验清单](artifacts/implementation.sha256)

![Linux 资料库的 VP9 WebM 暂停在拖动后的 5.467 秒](screenshots/video-after-vp9-webm-seeked-while-paused.png)

## 根因与实现

旧的 MP4 检查只接受指定的 H.264 profile、AAC-LC 和非分片结构。H.264 High 10、HEVC 和分片 H.264 三个可解码文件在 sidecar 里返回同一条「不支持或损坏的 MP4，请使用可定位的 H.264 短片」，播放器没有收到 `preview.ready`。两种 WebM 落入文本读取，返回「不是可预览的 UTF-8 文本」。[修复前原生步骤](logs/native-before-summary.log) · [修复前协议](logs/video-before-protocol.jsonl)

Linux 原生客户端通过可选的 `ref.videoProfile` 请求扩展格式。MP4 继续检查容器边界、加密轨道和外部数据引用，GStreamer 检查通过预检的常见编码参数。WebM 通过 EBML `DocType` 识别，以 `video/webm` 和 `.webm` 私有文件交给内置播放器。文件仍须在 64 MiB 内并完成 SHA-256 校验才可播放。省略该字段的请求使用原有兼容范围，旧归属机也按该范围校验。重连后重开预览会重新请求，无需迁移持久化数据。[请求入口](../../../../apps/desktop/ui/services/agent.ts) · [MP4 预检](../../../../packages/agent/src/runtime/preview-mp4.ts) · [WebM 识别](../../../../packages/agent/src/runtime/preview-webm.ts) · [WebM 容器规范](https://www.webmproject.org/docs/container/) · [GStreamer 的 Matroska/WebM 解复用器](https://gstreamer.freedesktop.org/documentation/matroska/index.html)

## 同一视频的原生前后对照

原片是仓库的 640 × 360、30 fps 合成计时视频。用 FFmpeg 8.0.1 编出五个代表性变体，再用 ffprobe 查实际轨道。播放、暂停、拖动和关闭由 NSH 原生测试在同一正式入口操作。资料库和聊天链接使用真实 sidecar 解析文件。[生成命令](artifacts/make-samples.sh) · [样本 SHA-256](artifacts/samples.sha256) · [原生步骤](artifacts/native-steps.js) · [修复后原生结果](logs/native-after-summary.log)

| 样本和实际编码 | 修复前 | 修复后 |
| --- | --- | --- |
| [MP4 · H.264 High 10，AAC-LC](artifacts/avc-high10.mp4.ffprobe.json) | [H.264 提示](screenshots/video-before-avc-high10-mp4-blocked.png) | [播放和暂停，帧内 2.300 s](screenshots/video-after-avc-high10-mp4-playing.png) |
| [MP4 · HEVC Main，AAC-LC](artifacts/hevc.mp4.ffprobe.json) | [H.264 提示](screenshots/video-before-hevc-mp4-blocked.png) | [播放和暂停，帧内 2.233 s](screenshots/video-after-hevc-mp4-playing.png) |
| [分片 MP4 · H.264 Main，AAC-LC](artifacts/avc-fragmented.mp4.ffprobe.json) | [H.264 提示](screenshots/video-before-avc-fragmented-mp4-blocked.png) | [播放和暂停，帧内 2.167 s](screenshots/video-after-avc-fragmented-mp4-playing.png) |
| [WebM · VP8，Vorbis](artifacts/vp8.webm.ffprobe.json) | [UTF-8 提示](screenshots/video-before-vp8-webm-blocked.png) | [播放和暂停，帧内 2.267 s](screenshots/video-after-vp8-webm-playing.png) |
| [WebM · VP9，Opus](artifacts/vp9.webm.ffprobe.json) | [UTF-8 提示](screenshots/video-before-vp9-webm-blocked.png) | [资料库播放](screenshots/video-after-vp9-webm-playing.png)、暂停拖到 5.467 s、续播结束后重播；[聊天链接直接播放](screenshots/video-after-chat-vp9-webm-playing.png) |
| [对照 MP4 · H.264 Main，AAC-LC](artifacts/avc-main.mp4.ffprobe.json) | [播放和暂停](screenshots/video-before-avc-main-mp4-playing.png) | [暂停拖到 5.467 s](screenshots/video-after-avc-main-mp4-seeked-while-paused.png)，续播结束后重播 |

已打开表中原生截图检查实际帧内时间码、进度条和播放状态。分片 MP4 的 ffprobe 时长约 8.07 s。GTK 提供给此播放器的时长截到整秒显示为 0:07，已确认该样本呈现连续画面并能暂停。隔离环境缺少实际音频输出设备，本轮验证到音频解码器加载。[GStreamer 解复用、视频和音频解码器日志](logs/gstreamer-after-decoders.log)

修复后 7 次打开均返回 `preview.ready`。缓存实际读回字节与原样本同 SHA-256，文件权限为 0600，扩展名随识别到的容器。关闭均收到释放回执，VP9 再次打开使用新文件。前后协议中系统播放器调用均为 0。[读回校验](artifacts/verified-preview-cache.json) · [修复后协议](logs/video-after-protocol.jsonl)

## 检查与复跑

原生播放场景使用 verify 实例的只读源码、私有显示和共享 Rust 构建锁。verify 的现成资料库场景使用文本数据。播放场景用独立驱动登记视频，再运行原生 `nsh test`，过程可从归档命令复跑。

```bash
pnpm --silent verify env start
node test/file-preview/2026-12-01/054511-linux-video-playback/artifacts/launch.mjs <runId> after
pnpm --silent verify check --run <runId>
```

Xvfb 需要在 PATH 中，或通过 `DEEPBOT_VERIFY_XVFB` 提供。原生结果可在该实例的 `logs`、`screenshots` 中读取。修复前的快照指纹为 `2424f4521d64ecd8dde81ecb0dfd33fc6f9070dda7f197d0987885e87dbe1488`，首次完整通过的修复后指纹为 `ea48397318a8867bad48c886873a63899e3bd89a569ffe42953accc6db9fc05d`。[修复后运行结果](artifacts/native-after-run.jsonl)

首次修复后脚本超过了 NSH 的默认 30 秒时限，改用具名测试后取得完整场景结果。复跑时根据 GTK 实际报告检查分片 MP4 的时长区间，同时保留实际播放和暂停断言。[默认时限日志](logs/native-first-post-attempt.log) · [分片时长断言日志](logs/native-duration-retry.log)

| 命令或检查 | 结果 |
| --- | --- |
| `node --test packages/agent/tests/file-preview.test.ts` | 退出 0，8/8。覆盖新增的 Linux MP4 轨道、旧客户端的范围、外部引用、加密轨道、WebM 容器识别、私有文件内容和 64 MiB 上限。 [专项日志](logs/file-preview-tests.log) |
| `pnpm --silent verify ui run library-artifact --target native --run f9c177eb48738681` | 退出 0，打开资料库文本产物并核对正文及复制入口。两张截图复核通过。 [原生场景](artifacts/verify-library-native.json) · [视觉复核](artifacts/review-submit.json) |
| `pnpm --silent verify check --run f9c177eb48738681` | 快照 `656dd207fd24259c74483a5bc71c12ce64614fb5f7756410024361727a731b04`，退出 1，12/18。Agent 测试 237/237，桌面资料库和聊天 Markdown 预览回归全过，原兼容范围内的 MP4 跨机回归通过。 [全量 JSON](artifacts/verify-check.json) · [退出码](artifacts/verify-check.exit) · [Agent 预览检查](logs/agent-preview-checks.log) · [桌面预览回归](logs/desktop-preview-tests.log) |

全量检查的快照同时含普通文件上传的并行改动。失败项涉及 `pending-sends.ts` 的界面协议传输规则及对应规则测试，`chat-files-e2e.test.ts` 的类型检查、共享 Bot 的 `message.send-files` 断言，以及 Composer 类型与附件草稿的两个桌面测试。测试期间主工作树发生并行变更，报告保留各轮的实际结果。[源码规则](logs/source-rules.log) · [协调服务类型检查](logs/coordinator-types.log) · [协调服务测试](logs/coordinator-test.log) · [桌面类型检查](logs/ui-types.log) · [桌面测试失败](logs/desktop-test-blockers.log)

随后在主工作树复跑，协调服务类型检查通过，共享 Bot 的 `message.send-files` 断言仍可复现。文件选择器的 Rust 规则检查也有一处错误。 [共享 Bot 复跑日志](logs/coordinator-final-sharing.log) · [最新源码规则](logs/source-rules-latest.log)

verify 聚合报告状态为 `stale`，视觉复核为 `passed`。聚合期间主工作树继续有并行变更，报告记录的是上述全量检查的快照。视频场景的原生结果和协议证据已单独归档。 [聚合报告](artifacts/evidence-report.json)

## 最新主工作树复验

本轮全仓检查于 2026-12-01 06:21–06:28 PST 在稳定的主工作树完成。第二轮实际进程退出 `0`，`ok: true`，18 项均为 `passed`。桌面用例 162/162、Agent 237/237、协调服务 21/21。资料库原生场景的聚合报告和视觉复核均为 `passed`。 [全仓原始 JSON](recheck/artifacts/verify-check.json) · [进程退出码](recheck/artifacts/verify-check.exit) · [聚合报告](recheck/artifacts/evidence-report.json)

| 全仓复验 | 源码指纹 | 实际结果 |
| --- | --- | --- |
| `pnpm --silent verify check --run c8a966f157efca4f` | `fe91cfda243bc2bb7fcd2f455d16c6fb32f3aaa03a4a966e464c0047eb6fbfc1` | 退出 1，`ok: false`，17/18。唯一失败为旧图片入口用例。 [原始 JSON](recheck/first/artifacts/verify-check.json) · [退出码](recheck/first/artifacts/verify-check.exit) · [桌面断言](recheck/first/logs/desktop-failure.log) |
| `pnpm --silent verify check --run 6dc656353c0f8f69` | `d93d5f0002b365606efac8b70ce5ac6e7544c5a5688ea347ed0c2b5aaeef85a6` | 退出 0，`ok: true`，18/18。 [原始 JSON](recheck/artifacts/verify-check.json) · [退出码](recheck/artifacts/verify-check.exit) |

两轮之间只有 `apps/desktop/tests/shell.test.tsx` 内容变化。上传负责人将图片回归用例更新为点击加号后选择「添加图片」。两轮检查的实际结果都已回传，隔离实例已交接给上传负责人继续自己的原生验证。 [两轮源码差异](recheck/artifacts/first-to-updated-source.json) · [小器（DeepBot） 范围已由用户确认。用户原话「除了可以上传图片其他文件不能上传，我希望可以上传，其他文件，压缩包，html等等等，都支持，你自己不打开看，你保存在自己的文件夹下，然后派任务的时候，将文件路径写在任务中即可，注意的是远端电脑也支持这个上传其他文件」。使用 /ccs-mode 实现 DeepBot 聊天通用文件上传，覆盖本机和连接的远端电脑。原文件保存到对应电脑的 Bot 文](t3-thread://v2/34627e16-86eb-46bb-87fe-b564ceb2383d/mcp:launch:c64ff2aff471f7699cae59d8948a75edac316e77b91f04d1c3694ac641bfb40b)

用通过门禁的同一实例 `6dc656353c0f8f69` 启动 Linux 原生播放器，六个同字节合成样本都通过播放和暂停。H.264 Main 与 VP9 WebM 均通过拖动、续播到结束和重播，VP9 WebM 也从聊天链接播放。七次打开的私有文件与样本 SHA-256 一致，关闭均收到释放回执。原生回归退出 `0`，资料库文本预览的标准原生回归也通过。 [视频运行结果](recheck/artifacts/native-run.jsonl) · [播放动作](recheck/logs/native-summary.log) · [解码器日志](recheck/logs/native-decoders.log) · [资料库原生结果](recheck/artifacts/verify-library-native.json)

原生复验和全仓检查使用同一 `sourceVersion`。复验结束再次查询主工作树，返回 `fresh: true`。逐件核对 24 个播放器入口、预览路径和原生宿主文件，校验和与快照一致。首轮截图、协议记录和 ffprobe 文件也按保存的 SHA-256 校验通过。 [同源及回放校验](recheck/artifacts/source-and-playback-proof.json) · [首轮证据校验清单](recheck/artifacts/prior-evidence.sha256)

分片 MP4 在新快照仍能连续播放及暂停。GTK 时间轴显示总时长 `0:07`，ffprobe 对同一个样本的读数为 8.066667 秒。 [分片 MP4 复验截图](recheck/screenshots/video-after-avc-fragmented-mp4-playing.png) · [ffprobe 原始记录](artifacts/avc-fragmented.mp4.ffprobe.json)

![最终快照中，VP9 WebM 暂停在拖动后的 5.467 秒](recheck/screenshots/video-after-vp9-webm-seeked-while-paused.png)

## 覆盖范围

原始失败文件尚未提供。本轮结果覆盖表中的合成样本、Linux GTK/X11 原生窗口和本机文件链路。真实用户文件、Wayland、扬声器输出和扩展格式的跨机传输待实测。

