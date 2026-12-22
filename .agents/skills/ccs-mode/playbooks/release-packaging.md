### Release packaging（本地打包与本机更新）

**只产成品，不留垃圾，不擅自推送或发布。**

正式安装包在 GitHub 上构建：用户确认后推送 `main` 和标签，再运行 Package DeepBot 工作流，步骤见 [release.md](../../../../docs/release.md)。先用 `publish=false` 验收三个平台，再发布。下面的本地打包只用于未推送代码的测试包，或用户点名要本地包的时候。

1. **确认范围与版本号。** 先查当前最新提交与现有版本。是否升版本号（patch +1）、打哪些平台（Linux / macOS / Android）、是否安装并重启本机 Linux，按任务单要求执行。任务单未说明时按当前版本号直接打包，不擅自改版本号，也不主动重启运行中的本机应用。
2. **确认发布前验证基线。** 若当前 HEAD 相比上次全绿基线有代码改动，打包前先跑仓库要求的全量回归（如 `pnpm --silent verify quick --all`）。若仅做版本号提升且前序提交已全绿，在回复里注明基线提交与验证结果。
3. **严格遵守打包顺序。** 同时打包多平台并更新本机 Linux 时，先把所有目标平台安装包打完并核验非空与摘要，最后一步才安装更新并重启本机 Linux，避免重启中断尚未完成的构建。
4. **验证产物。** 遵循仓库 [release.md](../../../../docs/release.md) 与 [local-macos.md](../../../../docs/local-macos.md) 的内置校验步骤，确认 Linux、macOS 安装包及 Android APK 的版本、架构、文件非空和 SHA-256 全部通过。
5. **清理残留。** 所有产物核验无误后，运行 `node scripts/release/prune-dist.mjs` 清理临时构建中间目录与过期 `dist/` 产物（默认保留最新 1 个版本目录与 `dist/macos-tools`）。如本地有堆积的过期验证证据，可按需运行 `pnpm --silent verify env prune` 清理。
6. **守住边界。** 严禁读取、修改或删除用户真实的 `~/.deepbot` 数据目录。未经用户明确确认，不执行 `git push`、不打 tag、不触发远端发布。

**回复：** 说明版本号、对应提交、验证基线、每个产物的 Markdown `file://` 链接（例如 `[文件名](file:///abs/path)`）、本机安装重启状态以及残留清理结果。
