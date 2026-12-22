# 本地 macOS Apple Silicon 打包

正式的 Mac 安装包由 GitHub 上的 Mac runner 构建，见[发布指南](release.md)。本文用于没有推送代码时在本机出一个测试包。

## 安装

在 macOS 14 Sonoma 或更新版本的 Apple Silicon Mac 上双击 DMG，将 `DeepBot.app` 拖到同一窗口里的 `Applications`，再从「应用程序」打开 DeepBot。

本地包的 DeepBot 使用无身份私钥的 ad hoc 签名，内置 Node 保留官方签名。包未经 Apple 公证，Gatekeeper 可能阻止首次启动。确认包来自可信来源后，若系统提供「仍要打开」，可在「系统设置 → 隐私与安全性」中选择它。设备管理策略可能限制此选项。 [Apple 打开提示说明](https://support.apple.com/zh-cn/102445)

## 打包已有 App

准备 Python 3.11+ 和已组装的 arm64 `DeepBot.app`，例如已核验的 Linux 交叉构建产物。macOS 使用系统自带的 `hdiutil` 和 `codesign`。Linux 使用 7-Zip 26.00 和固定版本的 [JetBrains go-dmg-writer](https://github.com/JetBrains/go-dmg-writer/tree/48284c0071ae40dbd2770ed68a40ffcfee53cde2) 命令行工具。已有工具可以直接指定路径。首次准备 Linux 工具时，可用 Go 1.26 将它构建到项目的输出目录。

```bash
mkdir -p dist/macos-tools
GOBIN="$PWD/dist/macos-tools" go install github.com/jetbrains/go-dmg-writer/examples/mkdmg@v0.0.0-20260914114223-48284c0071ae
```

```bash
python3 scripts/release/package-local-macos.py /path/to/DeepBot.app \
  --output dist/local-macos-dmg \
  --mkdmg "$PWD/dist/macos-tools/mkdmg"  # macOS 可省略 --mkdmg
```

成品命名为 `DeepBot-<版本>-macos-arm64.dmg`。脚本检查 App 三处版本和最低系统版本、两个 Mach-O 的架构、可执行位、签名及资源封印，再从成品镜像核对 App 文件和 `Applications -> /Applications`，通过后输出 DMG 路径及打包端 SHA-256。同名成品已存在时，可另选输出目录。可用 `--node-dist /path/to/node-v26.13.1-darwin-arm64` 增加与官方 Node 二进制的逐字节对照。

Linux 输出只读 UDRO/HFSX 并使用 7-Zip 验证容器和 HFS 目录。UDRO 不压缩，所以 Linux 上打的 DMG 有 200 MB 左右。macOS 输出 LZMA 压缩的 ULMO，并在临时目录只读挂载、验签和卸载。挂载检查不涉及 Finder、安装或启动。

## 用新的 NSH App 打包

从同一份源码准备 NSH 的 arm64 `DeepBot.app` 和生产 Agent。在 Apple Silicon Mac 上可运行以下命令。在 Linux 上使用已配置的 `aarch64-apple-darwin` NSH 交叉构建产出的 App，工具链和源快照记录见[交叉构建报告](../dist/macos-1.0.0-20261126.221609/report.md)。

```bash
pnpm install --frozen-lockfile
node scripts/release/bundle-agent.mjs dist/local-macos-agent
nsh package apps/desktop --target macos --app-version 1.0.1 --icon apps/desktop/assets/deepbot-macos.png -o dist/local-macos-nsh
```

准备经摘要校验并解包的官方 **Darwin arm64** Node 归档，版本及归档摘要见[工具链记录](../scripts/release/toolchain.mjs)。打包脚本从 NSH 产物读版本，复制 App 后装入 Agent 和 Node，再自动签名。Linux 补充上一条的 `--mkdmg` 和 `--rcodesign /path/to/rcodesign`，也可在 `PATH` 上提供这两个工具。

```bash
python3 scripts/release/package-local-macos.py dist/local-macos-nsh/DeepBot.app \
  --agent dist/local-macos-agent \
  --node-dist /path/to/node-v26.13.1-darwin-arm64 \
  --output dist/local-macos-dmg
```

重签只用于本地组装后的 App。Linux 的 `rcodesign` 使用空配置并排除 `Contents/MacOS/node`，macOS 使用 `codesign --sign -`。本地打包无需 Apple Developer ID、证书私钥、签名密码、GitHub token 或 Apple 公证凭据。

产物归档并核验完成后，运行 `node scripts/release/prune-dist.mjs` 清理 `dist/local-macos-agent`、`dist/local-macos-nsh`、`dist/local-macos-dmg` 等临时目录和过期版本残留（会保留 `dist/macos-tools`）。
