# 同账号电脑的 Bot 目录与远端聊天

验收使用两份临时账本、两个独立的宿主身份、两个 Linux GTK 原生窗口，以及本机环回的临时 Coordinator。每个窗口都通过自己的 sidecar 访问账本。模型使用合成替身。办公电脑和旅行电脑最初都有本地 `xiaocai` 与 `dm:xiaocai`。

| 验收项 | 观察结果 | 证据 |
| --- | --- | --- |
| 默认可见和设备开关 | 两个窗口均发现了对方的同编号 Bot。对端设备行默认开启。关闭后本机 Bot 仍可见，重新开启可回到同一远端会话。桌面状态测试另用已保存的本地设置重新打开窗口。 | [办公电脑操作日志](artifacts/primary-native.log) · [旅行电脑操作日志](artifacts/peer-native.log) · [设备开启](artifacts/device-on.png) · [设备关闭](artifacts/device-off.png) |
| 分页、滚动与双向发送 | 旅行电脑的 24 条既有消息，在办公电脑首次显示第 15 至 24 条。两次加载分别补到第 5 条、第 1 条，随后分页按钮消失。加载后仍在原会话阅读位置附近，输入框保持底部。两个窗口各从对方的 Bot 发出一条问候。 | [最近十条](artifacts/recent.png) · [第一次加载后](artifacts/older.png) · [反向发送](artifacts/reverse-route.png) · [完整场景结果](artifacts/native.json) |
| 所属电脑与历史身份 | 两份账本写入相同消息 ID、不同正文，断言分别读到正确内容。通过远端旧 Bot 发送的请求只出现在所属电脑账本。协议测试还覆盖绑定后新建 Bot、既有迁移与重启后的历史、图片读取、租约和吊销。 | [14 项协议测试](artifacts/protocol-tests.log) |
| 控制帧上限 | 原有 sender 发出 328894 字节的加密快照，256 KiB 接收端以 1009 关闭。新版重组 1200 个 Bot 的目录和含 330000 字节单条消息的历史页。实测 9 个分块帧，最大控制帧 175578 字节，压力阶段双方无关闭码。 | [原故障和兼容结果](artifacts/versions.jsonl) · [压力实测](artifacts/protocol-tests.log) |
| 新旧版本和账号隔离 | 新版用独立的轻目录请求探测能力，旧版可忽略。已收到的旧版窗口在本地每页显示 10 条，写操作提示更新。重连读回同一最近页。第三个、不同账号的客户端只见本机，远端 Bot 数为 0。 | [兼容验收脚本](artifacts/versions.mjs) · [断言结果](artifacts/versions.jsonl) |

## 合并与重跑

[产品补丁](artifacts/product.patch) 以改动前的验证源码 `ef0781fbc6ac260f` 和对应的 Coordinator 测试前像为基线。对 33 个路径逐一核验 SHA-256，运行 `git apply --check` 后实际应用，再逐文件比对独立候选树。共用文件只纳入本功能的改动。磁盘写入架构、T3、macOS、Coordinator 服务端代码、安装和发布均在本补丁之外。[文件哈希](artifacts/patch-manifest.json)

在与清单 `before` 匹配的基础上应用补丁，再在仓库根目录运行以下命令。两个原生窗口在合成数据目录内创建。混合版本脚本另需传入改动前的 Agent 包目录。

```sh
pnpm install --frozen-lockfile
RUN_ID=$(pnpm --silent verify env start | node -pe 'JSON.parse(require("node:fs").readFileSync(0)).runId')
pnpm --silent verify ui run peer-directory --target native --run "$RUN_ID"
pnpm --silent verify check --run "$RUN_ID"
node --test packages/agent/tests/multihost.test.ts packages/coordinator/tests/coordinator.test.ts packages/coordinator/tests/e2e-multihost.test.ts
node test/multi-machine/2026-11-27/000808-peer-directory/artifacts/versions.mjs "$PREVIOUS_AGENT_PACKAGE"
```

本轮原生验收实例为 `f59e0ff2cf9b03ab`，验证源码指纹为 `f27c1e84680126c63cd0be4c0598f3dfcf1c9bf9d9a0bc78a05527bedd10dd32`。截图保留原始分辨率，独立候选的合成 sidecar 快照也已归档。[快照](artifacts/local-snapshot.json)

独立候选的 `verify check` 全部 9 项通过，涵盖 136 项 Agent 测试、122 项桌面测试、16 项控制 CLI 测试和 3 项规则测试。两端原生窗口均通过，5 张截图已复核，`verify evidence report` 为 `passed`。测试使用合成 Linux 环境。[全量检查](artifacts/check.json) · [验收结果](artifacts/evidence.json)
