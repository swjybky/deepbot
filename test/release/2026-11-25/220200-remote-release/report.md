# 按需打包发布验证

2026-11-25，America/Los_Angeles。以仓库 `4a5ac0b` 为底，加本次打包与启动入口改动，在独立 Git 快照 `fe86556d6e6c44b6c5b06c19b64afeed92f128aa` 构建测试版本 `1.0.99`。验证主机为 Ubuntu 26.04.1 x64，使用 NSH 0.4.0（e626a8d）、Rust 1.98.1、Node 26.13.1、pnpm 12.18.0、GTK 4.22.4 和 Xvfb。安装、截图与 SQLite 检查均使用临时 HOME 和数据目录。

| 验证 | 实际结果 | 证据 |
| --- | --- | --- |
| 工作流定义与 shell 选源 | actionlint 1.7.12 通过。测试手动触发、缺省仅构建、权限、发布依赖、分支 SHA、指定标签与非法版本。 | [静态检查](../../../../dist/release-validation.o3ZndP9n/workflow-static.log) |
| 本地发布 API 模拟 | 八个场景通过，包含缺平台、摘要不匹配、标签移动、已有手工草稿、上传中断、重试补齐、已发布重跑和已发布缺附件。 | [模拟日志](../../../../dist/release-validation.o3ZndP9n/release-retry.log) |
| Linux 完整打包、解压和安装 | 固定 NSH 下载校验通过。安装脚本两次执行成功，桌面入口、动态库、版本、生产依赖和随包 Agent 的 `ready` / `sync` 通过。 | [打包日志](../../../../dist/release-validation.o3ZndP9n/linux-package-verified.log)、[包与摘要](../../../../dist/release-validation.o3ZndP9n/source/dist/release-verified/build.json) |
| Linux 桌面入口 | 从系统桌面文件启动，核对真实桌面可执行文件、随包 Node 路径和 SQLite `quick_check`。已查看 1280×800 原生截图，显示「小菜」及空会话输入框。 | [入口日志](../../../../dist/release-validation.o3ZndP9n/linux-desktop-verified.log)、[原生截图](../../../../dist/release-validation.o3ZndP9n/linux-installed-verified.png) |
| Windows 安装模板 | Inno Setup 6.7.3 在隔离 Wine 前缀编译模板并完成静默安装。用测试载荷核对含空格的安装路径、卸载器和随包 Windows Node 26.13.1。 | [Wine 安装模板日志](../../../../dist/release-validation.o3ZndP9n/windows-installer-wine.log) |
| 全量回归 | 在现有工作树执行 `pnpm --silent verify check`，包含功能地图、静态规则、Agent、桌面和控制工具检查。 | [全量检查 JSON](../../../../dist/release-validation.o3ZndP9n/verify-check-final.json) |

Linux 测试包 SHA-256 为 `ad4e21d53b081c21f78096f9a09a79497bfddad012b22524bd2af4b540838a5a`。Xvfb 会话关闭时有桌面门户与 D-Bus 日志，安装、进程检查和 SQLite 结果均通过。

三台 GitHub runner 的只构建运行、完整 Windows/macOS 桌面安装启动和真实 Release 上传仍待运行。Wine 使用测试安装载荷，发布 API 使用本地替身。首次远端验收保持 `publish` 关闭，见[发布指南](../../../../docs/release.md)。
