# 资料库文件预览：隔离浏览器桥回归

**验收对象：** 修复浏览器点击已登记文件后一直“正在读取文件”。从同一真实入口跑前后对照，不把原生结果代替浏览器结果。产物所有权、文件权限、加密传输与桌面/手机实现均不变。

- 主工作树 `/home/swj/project/deepbot`，Git 基线 `4a5ac0bbf7e2` 加现有工作区改动；Pi / GPT-6.2 Astra / max。时间：2026-11-28（PST）。
- 隔离实例 `1bb7d661905660bd`：[修复前](artifacts/env-before.json)源指纹 `3ceb63689d5a402cd11f56c01af1590583a97c62d997cdb6b218b5eaf1112eb8`；[修复后](artifacts/env-after.json) `7be34bdeef0950fb8548b2ca9acff1f0108cffe7e00c87ccc8cac558b4fd8ac3`。
- Linux、Bubblewrap、NSH 0.4.0、Chromium 系浏览器、GTK/X11（隔离 Xvfb）。使用本轮真实 Node sidecar 与本地合成模型在小菜的工作区登记文件。两个宿主以**原样的** [library-artifact](../../../../tools/control/scenarios/library-artifact.json) 脚本，实际点列表、读弹窗并断言准确正文。重跑前只重置本轮合成数据库并重载隔离实例，无发布、用户设备安装或重启。
- 验收命令、退出码及聚合状态见下方「同版复验」。[预览首版的产品实现及跨设备实测](../../../../reports/file-preview-v1/report.md)。

## 为什么会卡住

1. `verify ui run library-artifact --run 1bb7d661905660bd` 能登记并列出 `验证产物.txt`，点开却只有“正在读取文件”。等待 `library-preview-text` 超时（NSH 退出 **1**）。[修复前浏览器截图](screenshots/browser-before.png) · [失败场景 JSON](artifacts/browser-before.json) · [步骤日志](logs/browser-before.log)。
2. 从该实例的快照取出真实[宿主、Bot/epoch 和 artifactId](artifacts/before-request.json)。通过 `ui serve` 的回环 `POST /command` 发送相同引用，返回 [HTTP 400](artifacts/bridge-before.http-status) 和[“不支持的协议命令”](artifacts/bridge-before.json)；同版 CLI `api call preview.resolve` 也被拒绝（[COMMAND_INVALID](artifacts/api-before.json)，[退出 1](artifacts/api-before.exit)）。不是文件丢失或权限问题：**桥在命令进入归属端之前就拒绝了它**。
3. 浏览器和 CLI 共用的 [api-policy.mjs](../../../../tools/control/api-policy.mjs) 只登记了旧的 `artifact.preview/open`。另一个匹配问题在同步 `api call`：它会为其他命令等 `ack`，而 resolve 成功产生的是 `preview.ready`。HTTP 200 只代表命令被转发，不能当作内容已经就绪。

## 最小修复与防复发

在现有白名单中逐项加入 `preview.resolve`、`preview.release`，不匹配 `preview.*` 通配符。同步桥按命令声明的回复类型和请求 ID 取结果：resolve 等 ready 或 error，progress 和其它读取的回执不是成功；release 等 **release 自己**的 ack。浏览器仍走原来的命令/事件通道，后端仍用原 resolver 读文件。未增加读盘端点、任意路径输入、外部打开回退或新的服务器权限，也未改测试步骤、断言、超时或设备能力。

[Worker 入口](../../../../tools/control/worker.mjs) · [回归断言](../../../../tools/control/cli.test.mjs) · [资料库功能地图](../../../../references/features/library.md)。定向回归覆盖进度/错 ID 不得完成读取、关闭的回执关联、缺失产物由 sidecar 拒绝及现有破坏性操作门槛（[2/2 通过](logs/control-focused.tap)）。

## 实际收到了什么

| 操作 | 观察与证据 |
|---|---|
| 浏览器和 Linux 原生打开同名的验收文件 | 浏览器[修改后原图](screenshots/browser-after.png)及[本轮原生主图](screenshots/native-main.png)都出现「纯文本」、「复制原文」和“这是隔离环境的资料库验证文件。”，不是文件名或模拟正文。列表与关闭控件保留。 |
| 浏览器等待正文 | [真实 sidecar 事件](artifacts/protocol-events.json)同一 `desktop-…` 请求先后收到 0/45、45/45、ready；内容是 **45 个 UTF-8 字节**。没有把中间进度或启动确认当完成。 |
| CLI 读取后关闭 | [resolve](artifacts/api-read.json)返回 `preview.ready`；[内容 SHA-256](artifacts/received.sha256)等于[登记的产物 hash](artifacts/fixture.json)。[release](artifacts/api-release.json)返回 `ack`，read 收到失效事件。两个命令均退出 0。 |
| 保持原鉴权 | 同一真实文件使用[过期 epoch](artifacts/api-epoch-denied.json)，或在隔离账本[关闭 files 权限](artifacts/api-files-denied.json)后读取，均由归属端拒绝（预期退出 1，无 ready），随后[恢复原设置](artifacts/permissions-restored.json)。另外[既有归属与双宿主回归 5/5](logs/owner-and-relay.tap)，包含独立账本及拒绝后零缓存残留。 |

## 同版复验

以下结果均与修复后同一源指纹关联。[聚合 evidence report](artifacts/evidence-report.json)：**passed**，`fresh: true`，`failed: []`，`missing: []`；[视觉复核](artifacts/review-payload.json)覆盖 24 张原生截图。

| 实际执行（`--run 1bb7d661905660bd`） | 退出码 | 结果 |
|---|---:|---|
| `verify ui run library-artifact --target browser` | [0](artifacts/browser.exit) | [真实浏览器通过](artifacts/browser.json)，原场景的正文断言未变 |
| `verify ui run library-artifact --target native` | [0](artifacts/native.exit) | [Linux 原生通过](artifacts/native.json)，与浏览器显示相同正文 |
| `verify ui run … --target native`：`work-flow`、`chat-markdown-table`、`peer-directory` | 0 / 0 / 0 | [事项目录与详情](artifacts/native-work-flow.json)、[聊天表格](artifacts/native-chat-markdown-table.json)、[双 Linux 窗口的目录与会话](artifacts/native-peer-directory.json)均通过；不是 Mac 验收 |
| `pnpm --silent verify check`（关联该实例，scope=all） | [0](artifacts/check.exit) | [10/10 passed](artifacts/check.json)，0 failed/blocked；189 Agent、136 桌面、[22 control](logs/control-all.tap)、5 条规则测试 |
| `verify evidence report` | [0](artifacts/evidence-report.exit) | 1 个浏览器场景、4 个原生场景；聚合与视觉结果均 passed |

同一回环 HTTP 桥也做了[修复后端到端探针](artifacts/bridge-receipt.mjs)：resolve、release 均 [HTTP 200](artifacts/bridge-after.json)，但**另等对应 ID 的 ready/ack**，并把接收内容的 SHA-256 与产物记录比对。实读权限在反例结束后[已恢复](artifacts/restored.json)。没有将失败前的记录改写为通过。

![本轮主截图：Linux 原生资料库打开验证产物.txt，显示纯文本正文与复制按钮](screenshots/native-main.png)

## 边界

这里只验隔离浏览器与 Linux 原生回归，不以 Web 正文场景声称已测浏览器媒体解码。首轮 Linux 双宿主协议、Linux → Android 15 **模拟器**的原生播放器证据继续保留，**真实 Mac 和物理 Android 未验证**。1080p/30、有声/无声组合及听辨、逐设备内存/首帧分位数、磁盘真正写满、真实公网断线重连、每种格式×入口的完整矩阵仍未验证。本轮没有更改这些范围。
