# Linux 多机登录表单焦点修复验证

- 2026-11-26，PST。基线为 `4a5ac0b` 加当前工作区的并行改动。verify 实例 `68b3d0288ec7b051` 的基线指纹为 `86952ebf67827258063cf15a9f39b89e305830179ab0a368d712dc2cf44eefd2`，修复指纹为 `b88afd542ce5742fc6eb869a008458b0915fe6b18b0332639d68a8b623cb2334`。[基线实例](artifacts/start-before.json) · [修复实例](artifacts/start-after.json)
- Ubuntu 26.04.1 LTS、Linux 7.0.0-43 x86_64、GTK 4.22.4、NSH 0.4.0 (e626a8d)。verify 使用 Bubblewrap、独立 SQLite、本地模型替身与私有 Xvfb。X11/Cairo 主窗口为 1280×800，NSH 截取 1270×790 内容。补充测试使用相同源码中的 `FixtureApp.tsx`，以独立数据目录和 D-Bus 启动，直接注入合成 sidecar 快照。登录数据全部为合成值，连接失败场景的地址为环回端口 1。

## 复现与根因

从真实入口先在小菜聊天触发合成后台事项，看到「正在使用工具」后进入「我的设置 → 电脑」。填写顶部协调服务地址和底部本机名称。等到后台事项发起后，在当前焦点连续按 `x`、`y`。基线的地址变为 `http://127.0.0.1:1xy`，本机名称停在 `fixture-device`。`account-form-refresh` 基线退出码为 1，修复后重跑退出码为 0，地址保持原值，本机名称为 `fixture-devicexy`。[基线截图](screenshots/cli-before.png) · [基线日志](logs/cli-before.log) · [修复截图](screenshots/cli-after.png) · [修复日志](logs/cli-after.log)

同布局的 `nsh test --target linux --trace` 对照中，基线协调地址节点 `856 → 884 → 926 → 974`、本机名称节点 `864 → 892 → 934 → 982`。每次快照都会删除原来的五个输入节点，并创建五个新节点。GTK 随重挂载把焦点移到新表单的第一个输入，顶部字段出现选区。原触发的五组字段边框纵坐标完全一致。用无定位器的键盘事件读回文本，确认字符实际进入了顶部字段。修复后同三次快照创建和删除的输入节点均为 0，两个字段分别保持节点 `804` 和 `812`。[基线跟踪](logs/baseline-trace.log) · [修复跟踪](logs/fixed-trace.log) · [节点、边框像素和文本读回](artifacts/native-comparison.json)

`ComputerSettings` 原先在跟踪整个 `runtime()` 的 JSX 三元分支里创建登录或设备区域，状态刷新会重新执行该分支。现在用 `computed` 派生登录布尔值，并用 NSH `<If>` 保留同一登录状态下的原生节点。实际登录或退出仍会切换表单和设备列表。草稿信号留在电脑设置分区，口令在提交后清空。源码改动局限于 `ComputerSettings.tsx`，共用输入、GTK 提交边界、弹窗与悬停实现无需修改。[修复代码](../../../../apps/desktop/ui/features/settings/sections/ComputerSettings.tsx) · [自动回归场景](../../../../tools/control/scenarios/account-form-refresh.json)

## 原生交互与业务验证

| 场景 | 操作和实际结果 | 证据 |
| --- | --- | --- |
| 真实 sidecar 后台更新 | `account-form-refresh` 在刷新后直接续打，两个字段各自读回正确值。 | [命令结果](artifacts/cli-account-form-refresh.json) |
| GTK/X11 导航、选区与光标 | XTest 从协调地址按 Tab 依次填写邮箱、口令、邀请码、本机名称，Shift+Tab 回邀请码。向下滚动 90 像素后鼠标点击本机名称，选中末尾 `ice`。四次快照前后截图 SHA-256 一致，替换选区得到 `fixture-devXYZ123`，将光标移到中间分两次键入得到 `fixture-devXYZ1ab23`。顶部地址和其它草稿维持原值。 | [刷新前](screenshots/x11-06-selection-before.png) · [刷新后](screenshots/x11-07-selection-after.png) · [中间光标](screenshots/x11-09-caret-after.png) · [XTest 操作](logs/x11-driver.log) |
| 登录与设置导航 | 真实 `App.tsx` 向不可达的本地合成地址提交，显示登录失败反馈，保留地址、邮箱和设备名，清空口令。Fixture 中从口令框回车提交，检查五字段的请求值，验证设备改名草稿经刷新保留及取消/保存、退出、文件夹草稿、切到通用再回电脑。 | [失败反馈与草稿](screenshots/native-multi-machine-1795762452016-a6cb41b6-02-login-error-feedback.png) · [真实场景结果](artifacts/cli-multi-machine.json) · [Fixture 跟踪](logs/fixed-trace.log) |
| 共用表单输入 | `input-drafts` 验证重命名保存、取消与换目标。`model-settings` 保存并从 sidecar 读回模型名。`foreground-turns` 验证通用编辑框在后台刷新后保留草稿并提交。 | [重命名](artifacts/cli-input-drafts.json) · [模型设置](artifacts/cli-model-settings.json) · [通用设置](artifacts/cli-foreground-turns.json) |
| 共享发送输入边界 | `chat-send`、`chat-composer` 原生验证点击发送、长文换行与收缩。XTest 额外用回车和鼠标连续发送两条，即时续打，测试端各收到一次 `first-message`、`second-message`，保留 `third-draft`。GTK 输入 Rust 测试 13/13 通过，含提交清理和 Unicode。 | [聊天发送](artifacts/cli-chat-send.json) · [消息输入条](artifacts/cli-chat-composer.json) · [续打截图](screenshots/send-boundary.png) · [原生测试](logs/ime2-trace.log) · [Rust 测试](logs/rust-input.log) |
| GTK/Wayland | 用独立 GNOME Shell 50.1 headless compositor、`GDK_BACKEND=wayland` 和 NSH 原生测试输入，复验三次快照和无目标的连续键入。五个输入节点保持原 ID，字符继续进入本机名称。 | [原生截图](screenshots/wayland-after-keys.png) · [跟踪](logs/wayland-trace.log) |
| X11 IBus 中文输入 | 私有 Xvfb、独立 IBus `libpinyin` 和 XTest 真按键。输入 `nihao` 后，候选与预编辑经过快照仍可见。选候选 1 后本机名称读回 `fixture-你好`，地址保持原值。 | [刷新前候选](screenshots/ime-preedit.png) · [刷新后候选](screenshots/ime-preedit-after.png) · [上屏](screenshots/ime-committed.png) · [断言日志](logs/ime2-trace.log) |

Wayland 覆盖 GTK 渲染、输入节点、快照和宿主合成键入。真实 Tab、鼠标、选区以及系统 IME 候选只在独立 X11 验证。Wayland 的系统输入法和物理输入路径未测。启用 IBus 的首轮辅助脚本因切换输入法命令的退出码提前退出，重新启动独立实例后通过。公网协调服务、真实账号、其它平台和现有安装均留在本次源码修复范围之外。

## 最终结果

`pnpm --silent verify check --run 68b3d0288ec7b051` 退出码 0，9/9 项通过。Agent 136/136、桌面 122/122、verify CLI 15/15、规则测试 3/3，均无跳过，UI 日志无 `unknown class`。[检查结果](artifacts/check.json) · [桌面日志](logs/ui-test.log) · [Agent 日志](logs/agent-test.log)

7 个正式入口的隔离原生场景均退出码 0。核对了 22 张原生截图并保存复核，`evidence report` 为 `passed`，`visualStatus: passed`、`fresh: true`。测试实例已停止。[验收 JSON](artifacts/evidence-report.json) · [截图复核](artifacts/visual-review.json) · [停止记录](artifacts/env-stop.json)

## 复验命令

```bash
R=$(pnpm --silent verify env start | node -pe 'JSON.parse(require("fs").readFileSync(0)).runId')
for scenario in account-form-refresh multi-machine input-drafts model-settings foreground-turns chat-composer chat-send; do
  pnpm --silent verify ui run "$scenario" --target native --run "$R"
done
pnpm --silent verify check --run "$R"
```

本机通过 `DEEPBOT_VERIFY_XVFB` 指定已有的 Xvfb 可执行文件。补充对照脚本与合成测试源在 [artifacts](artifacts/) 内，供私有显示服务器和隔离源码副本复跑。`run-native baseline` 仅运行快照定位用例并预期失败。`run-native fixed` 在另一个私有显示内运行完整导航矩阵，同时用 `drive-x11` 注入键鼠。`run-wayland` 和 `run-ime-send` 分别运行独立 Wayland 和 X11 IBus 补充场景。
