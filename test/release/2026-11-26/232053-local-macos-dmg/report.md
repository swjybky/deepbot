# 本地 macOS Apple Silicon DMG 验证

- 时间与时区：2026-11-26 23:20 起，PST（UTC−08:00）。
- 环境：Ubuntu 26.04.1 LTS x86_64，Python 3.14.4，7-Zip 26.00，Go 1.26.8 编译的 JetBrains `mkdmg` `48284c0071ae`，`rcodesign` 0.29.0，`dmg2img` 1.6.7，`fsck.hfsplus` 540.1。未使用系统安装或签名凭据。
- 成品源码：沿用 `1.0.0-20261126.221609`，基准提交 `4a5ac0bbf7e2060ae5d26b2cfae3ef6863c873fa`，源码指纹 `bf77b1bfc67d6bda797c0e4650164cb6f7c02b8685364c2570895b52b0162a27`。输入为上轮已核验的 `work/extracted/DeepBot.app`。NSH 0.4.0 `e626a8d`，内置 Darwin arm64 Node 26.13.1。 [上轮报告](../../../../dist/macos-1.0.0-20261126.221609/report.md) · [上轮 ZIP、官方 Node 归档及冻结清单复核](logs/source-and-node-digests.log)
- 工作区：同一基准提交上的本地 [打包脚本](../../../../scripts/release/package-local-macos.py)、[安装及打包指南](../../../../docs/local-macos.md) 和入口索引，另有任务开始前的并行源码。`verify` 验证当前工作区；成品内的应用以冻结源码和上一包为基准。

## 产物和安装

**`DeepBot-1.0.0-20261126.221609-macos-arm64.dmg`**，338,485,054 字节（约 323 MiB），macOS 14 Sonoma 及更新版本、Apple Silicon。双击 DMG，把 `DeepBot.app` 拖入窗口内的 `Applications`，再从「应用程序」打开。 [DMG](../../../../dist/local-macos-dmg/1.0.0-20261126.221609/DeepBot-1.0.0-20261126.221609-macos-arm64.dmg) · [安装说明](../../../../dist/local-macos-dmg/1.0.0-20261126.221609/INSTALL.md) · [打包端 SHA-256](artifacts/dmg-sha256.txt)

## 真实入口和成品检查

| 操作 | 退出码 / 实际结果 | 证据 |
| --- | --- | --- |
| 用 `package-local-macos.py`、冻结的 `DeepBot.app` 和官方 Node 参照在空环境变量表（仅设置 `PATH` 和 `LC_ALL`）中生成成品 | 0。只读 UDRO 容器的 `koly`、区块与 CRC 通过 7-Zip。镜像 App 的 13,633 个后代条目与暂存 App 的字节、权限和符号链接一致。 | [实际打包输出](logs/package-final.log) |
| 用 `dmg2img` 独立展开交付镜像，执行 `fsck.hfsplus -fn`，读取 HFSX 目录 | 0。卷 `DeepBot` 的目录、分配位图、扩展属性和卷信息通过检查。根目录有 `DeepBot.app` 与符号链接 `Applications`，后者在镜像中的目标为 `/Applications`。 | [容器展开](logs/dmg2img-final.log) · [文件系统](logs/fsck-hfsplus-final.log) · [镜像目录](logs/hfs-root.log) |
| 从独立展开的 HFSX 读回 App，重新执行上一轮归档验证器 | 0。Finder 短版 `1.0.0`，构建号 `2026.11.26`，完整版本在 `Info.plist`、NSH 与运行时一致。主程序与 Node 是 arm64 Mach-O，可执行位分别为 `0775`、`0755`。Agent 的 43 个源码文件与冻结源码一致。 | [版本和权限](artifacts/app-version-from-dmg.json) · [归档复核](logs/verify-app-from-dmg.log) |
| 检查从镜像读出的签名 | 主程序 CodeDirectory 的 ad hoc 标志 `0x2` 和空 CMS 匹配上轮记录。复算主程序 13,749 页、Node 35,695 页及 App 的 12,403 项资源封印。Node 与工具链固定摘要对应的官方二进制等字节，`rcodesign verify` 对 Node 返回成功。 | [上一包签名对照](../../../../dist/macos-1.0.0-20261126.221609/adhoc-signature-comparison.log) · [本轮签名和封印复核](logs/verify-app-from-dmg.log) |
| 用 `--agent` 重走本地组装、无身份签名与 DMG 流程 | 0。从冻结的 NSH App 取出已构建的 runner 和 NSH 资源，衍生未嵌入运行时的 `1.0.1-dmg-smoke` 测试输入。脚本组装生产 Agent、调用空配置 `rcodesign` 为 App 生成 ad hoc 签名并保留 Node 原签名，镜像中的新版本和内容通过验证。 | [下一版本格式及组装验证](logs/assembly-smoke.log) |
| 向同一输出路径重试 | 1，提示已有同名文件，原成品摘要保持一致。 | [重试输出](logs/existing-output.log) |
| 运行从交付镜像取出的 Agent | 0。Bubblewrap 私有网络与临时数据库中，Linux x64 Node 26.13.1 启动包内 Agent。无命令得到 `ready` v2 和 `snapshot`，发送 `sync` 后多返回一份 `snapshot`，SQLite `quick_check` 为 `ok`。 | [脱敏协议结果](artifacts/dmg-agent-smoke.json) |

Linux 路径选择只读 UDRO。实测这版写入器的 UDZO 结果在 7-Zip 上有容器数据区 CRC 告警，最终交付的 UDRO 镜像通过了无告警检查。macOS 脚本分支使用 `hdiutil` 自带的 UDZO。

## verify

- `runId` 为 `58d9049cc2e83065`，工作区源码指纹 `6b1fa9ee19a6bae6425ecfc097e262f0c7b17940eda38374e9c2d56195564acf`，隔离 Node Agent 已返回 ready。 [实例信息](artifacts/verify-env-start.json)
- `pnpm --silent verify check --run 58d9049cc2e83065` 退出码 `0`，9/9 项为 `passed`。Agent 136 项和桌面 122 项测试全部通过。 [检查 JSON](artifacts/verify-check.json) · [退出码](logs/verify-check.exit)
- `verify evidence report` 返回 `fresh: true`、`status: incomplete`，缺项为原生界面场景及看图复核。此次修改的是打包入口，产物验证见上表。隔离实例已停止。 [verify 场景报告](artifacts/verify-evidence-report.json) · [停止结果](artifacts/verify-env-stop.json)

## 原生验证范围

T3 未列出已链接环境，本机为 Linux x86_64。Apple `hdiutil verify/attach`、`codesign --verify --deep --strict`、Finder 展示和拖入、macOS 原生启动及 Gatekeeper 行为均未实测。DMG 内容检查来自 Linux 上对实际交付文件的两种读取路径。Apple `hdiutil` 手册记录双击只读镜像默认打开 Finder 卷根目录。 [SDK 附带的 hdiutil 手册摘录](logs/apple-hdiutil-autoopen-reference.txt)

本地 ad hoc 签名无需 Apple Developer ID、身份私钥、签名密码、GitHub token 或 Apple 公证凭据。Gatekeeper 仍可能拦截此未经公证的包。
