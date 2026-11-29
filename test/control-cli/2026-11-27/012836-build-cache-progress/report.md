# verify 共享构建锁等待反馈

- 时间：2026-11-27 01:28 起（UTC−08:00，日志内 ISO 时间为 UTC）。环境：Linux x86_64 7.0.0-43-generic、NSH 0.4.0 (`e626a8d`)、Bubblewrap、私有 Xvfb。Git 基线 `4a5ac0b`，验证含工作区改动；源码指纹见各轮 JSON。
- 原生轮 `a4e858cb8c8b5ecc` 用本地模型替身、真实 sidecar 与临时原生数据；全量检查轮 `1971e3645611ccf6` 单独生成，没有复用原生数据。两轮分别留证。

## 复现与预期

1. 在没有系统 Xvfb 的机器上执行验证技能的无 sudo 步骤。`apt download` / `dpkg-deb -x` 成功，`ldd` 无缺项；`env doctor` 返回提取的可执行路径。指向没有执行位的文件时退出 1，JSON 含 `DISPLAY_TOOL_INVALID` 及处理提示。
2. 并发执行原生 `ui run model-settings --target native --run <runId>` 和不带 `--run` 的 `verify check`，stdout 和 stderr 各存一份；观察共享锁正在排队、定期更新和接手。
3. 实际启动时已有检查持锁。两条命令都报告排队，每 10 秒更新；首个任务释放后原生轮等待 100.8 秒接手，原生结束后独立检查等待 117.7 秒接手。未手工清缓存、未复制仓库或改并行度。旁路 [锁快照](logs/live-locks.log) 和运行期间的 [日志查询结果](artifacts/check-cache-live.json) 与 stderr 一致。

## 代码检查与行为

| 命令 / 条件 | 结果 | 证据 |
| --- | --- | --- |
| `pnpm --silent verify env doctor`，无 sudo 提取 Xvfb | 正常返回；无执行权限的覆盖路径明确拒绝 | [成功 JSON](artifacts/doctor.json)、[失败 JSON](artifacts/doctor-bad.json)、[依赖](logs/xvfb-ldd.log) |
| 构建锁和 Xvfb 目标回归 | 2/2；真实 `flock` 配合临时锁覆盖无争用、排队接手、超时后不运行任务 | [回归日志](logs/focused-tests.log) |
| `pnpm --silent verify ui run model-settings --target native --run a4e858cb8c8b5ecc` | 退出 0；stdout 是单个 JSON | [stdout](artifacts/native.json)、[stderr](logs/native.stderr)、[场景日志](logs/native-log.json) |
| `pnpm --silent verify check` | 见同轮汇总与退出码 | [stdout](artifacts/check.json)、[stderr](logs/check.stderr)、[退出码](logs/check.exit) |

## 原生场景

三张原图都逐张复核，列表和编辑态的中性色双栏设置窗、表单两列和地址独占一行可见；保存后编辑器收起，卡片从「默认模型」变为「验证模型」，原生配置持久化断言通过。API Key 和保存按钮的外观在编辑截图视口下方，未做视觉判断。

![保存后列表显示「验证模型」](screenshots/native-model-settings-1795771716286-224bfc1f-03-model-saved.png)

原生 [evidence report](artifacts/evidence.json) 显示 `visualStatus: passed`、`fresh: true`、`status: incomplete`，因为全量检查有独立 runId，缺本轮 `checks:agent` / `checks:ui`，没有混用证据；原生实例已停止。没有实等生产的五分钟超时，超时分支由短等待回归覆盖。未实测空缓存、跨系统用户或清理阈值，不涉及桌面代码改动。
