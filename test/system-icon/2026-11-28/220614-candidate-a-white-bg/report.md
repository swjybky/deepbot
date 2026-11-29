# 系统图标方案 A 纯白底三端统一正式版（Linux / Android / macOS）验证记录

- 时间与时区：2026-11-28 22:05–22:23，本机时区（America/Los_Angeles）
- 验证人：Antigravity（Gemini Pro Orchestrator）
- 目标/触发条件：
  1. 用户选定方案 A 并明确要求「背景是白色，和眼睛一个色」；
  2. 随后用户进一步明确「Linux也改了，都改了哈，统一图标」。
  基于候选源 [candidate-a](../../211500-minimal-bold-icon-candidates/artifacts/candidate-a/)，将纯白底 `#FFFFFF`、白眼 `#FFFFFF`、紫色 `#6A2CF0` 贴边探头统一落地到 Linux、Android、macOS 三端正式应用图标源码与桌面文档，核对三端启动器/打包引用资源，保留应用内 Bot 头像不变。
- 代码：Git HEAD `4a5ac0b`（主工作树保留其他并行未提交改动）；三端统一最新源码 `verify check run` 指纹 `af90dfca10dfa930451cf30fd0ada32729f8b4c3c48bdcd333d4700c34408472`
- 环境：
  - Linux x86_64；Google Chrome headless、Python 3（Pillow 11.0.0、`cairosvg`）、`nsh 0.4.0 (e626a8d)`、Node `v26.13.1`、`desktop-file-validate`
  - Android SDK build-tools `36.0.0`、OpenJDK 17（`/usr/lib/jvm/java-17-openjdk-amd64`）、AVD `deepbot_qa_api35`（Android 15，1080×2400，420dpi，`-read-only -no-snapshot-save`）
- 数据与参照：
  - 候选源：`test/system-icon/2026-11-28/211500-minimal-bold-icon-candidates/artifacts/candidate-a/`
  - 上一轮记录：[211500-minimal-bold-icon-candidates/report.md](../../211500-minimal-bold-icon-candidates/report.md)、[184500-flat-2d-platform-icons/report.md](../../184500-flat-2d-platform-icons/report.md)
- 总结论：
  - **三端正式图标源码（7 个图标文件）与说明文档（`apps/desktop/README.md`）全部更新并核验通过**，应用内 Bot 头像、桌面配置、Android 入口清单保持原哈希不变，`dist/` 为空，用户 `~/.local/share/` 未改动。
  - **真实已验证**：
    - Linux：`nsh package apps/desktop --target linux`（退出码 `0`）产出 `DeepBot/com.example.deepbot.png` 与 `apps/desktop/assets/deepbot.png`、`deepbot-macos.png` SHA-256 逐字节一致（`eb67b7e6...`，`MAE=0.0000`）；隔离 `XDG_DATA_HOME` 运行 `node scripts/install-desktop.mjs`（退出码 `0`，`desktop-file-validate` 通过）；
    - Android：`build.sh`（OpenJDK 17）打包并通过 `aapt2` 与像素核对（`#ffffffff` 底、`#ff6a2cf0` 紫体、`#ffffffff` 双眼、`deepbot.png` `MAE=0.0000`），且在 `-read-only` Android 15 模拟器（`deepbot_qa_api35`）实装并抓取应用抽屉原图；
    - macOS：临时 `nsh package --target macos --icon apps/desktop/assets/deepbot-macos.png` 生成 `DeepBot.app`，提取 `Info.plist`（`CFBundleIconFile=AppIcon`）与 `AppIcon.icns`（8 档位齐全，1024px 档 `MAE=0.0000`）；
    - 仓库全量门禁：三端统一最新源码 `verify check run --run 5cc08b686d3ffb62` **10/10 passed**。
  - **规则模拟覆盖**：Linux GNOME/Ubuntu Dock 与网格及 64/48/32px 缩略、Android 圆形/方圆/水滴蒙版与 66dp 安全圆及 Material You 单色浅深着色、macOS 浅深 Dock 与 80/64/48/32px Finder 梯队。
  - **未验证（范围外）**：真机 Mac Dock/Finder 显示与 macOS 完整签名、Linux 宿主真实安装启动器重启、物理 Android 手机及正式发布包安装。

## 正式源码改动与未改动基线

### 已修改的正式文件（7 个图标源码 + 1 个文档）

| 平台 | 文件 | 说明 | SHA-256 |
| --- | --- | --- | --- |
| Linux | `apps/desktop/assets/deepbot.png` | 由旧 3D 果冻紫 Bot（`933b709e...`）统一为方案 A 纯白底 1024×1024 RGBA PNG，与 `deepbot-macos.png` 逐字节一致 | `eb67b7e64e580f063d123b01d564a8b1c32abee00bd7c449e3b498970feda236` |
| macOS | `apps/desktop/assets/deepbot-macos.svg` | 824px `n=5` 超椭圆网格与阴影滤镜、贴边探头 `#6A2CF0` 紫体与 `#FFFFFF` 双眼，底色 `fill="#FFFFFF"` | `c39e94b3f2944edeea7ceb7b8cc7b4c30eb26c56c841fd9465ae11fddd43b894` |
| macOS | `apps/desktop/assets/deepbot-macos.png` | 无头 Chrome 渲染 `1024×1024` RGBA，四角透明 `alpha=0`，底色 `(255,255,255)` | `eb67b7e64e580f063d123b01d564a8b1c32abee00bd7c449e3b498970feda236` |
| Android | `apps/mobile/android-host/res/drawable/deepbot_background.xml` | Adaptive icon 背景层改为纯白 `android:color="#FFFFFF"` | `c6606f38957eb27846d316b540ad108711f96a2e0526aa252cc4182fdb2ef923` |
| Android | `apps/mobile/android-host/res/drawable/deepbot_foreground.xml` | 108dp `<vector>`，`[0..100]` 映射 `[18..90]`，方案 A `#6A2CF0` 贴边探头与 `#FFFFFF` 竖瞳 | `c06e4e3a4f57dad7c43657e58bdaf77953ab06fbe8f7a4b46a55275d6dd8d53e` |
| Android | `apps/mobile/android-host/res/drawable/deepbot_monochrome.xml` | 108dp `<vector>`，反向缠绕双眼镂空（无底色，遵循 Android 13+ 主题单色规则） | `4f36912969e8dcba7726078b14178e4e071df04e72c8927fccca02927bc323d3` |
| Android | `apps/mobile/android-host/res/drawable/deepbot.png` | API < 26 兼容回退 PNG（`192×192` RGBA，圆角方蒙版 + 柔和阴影，纯白底） | `799a65366cfacab484a96dc30c5d0c86e98bd0ff5525ccd54c1e8e69b0eeee1e` |
| 文档 | `apps/desktop/README.md` | 更新图标段说明：Linux `deepbot.png` 与 macOS `deepbot-macos.png` 统一由 `deepbot-macos.svg` 渲染并保持与 Android 向量同步 | — |

### 引用链条核对与保持不变的基线文件

- **引用链条核对**（无需改动脚本/配置）：
  - `apps/desktop/nsh.json`：`icon` 指向 `assets/deepbot.png`；
  - `scripts/install-desktop.mjs`：读取 `nsh.json` 的 `icon`，复制到 `$XDG_DATA_HOME/icons/com.example.deepbot.png` 并写入 `.desktop` `Icon=`；
  - `scripts/release/install-linux.sh`：将 `.desktop` `Icon=` 指向安装目录下的 `com.example.deepbot.png`（与 `nsh package --target linux` 输出文件名一致）；
  - `scripts/release/package.mjs`：macOS 传 `--icon apps/desktop/assets/deepbot-macos.png`，Linux 使用 `nsh.json` 的 `icon`。
- **保持不变的基线（前后 SHA-256 一致）**：

| 类别 | 文件 | SHA-256 |
| --- | --- | --- |
| 应用内 Bot 头像 | `apps/desktop/ui/components/BotAvatar.tsx` | `a95a558cf392ae2e9cc19bd901734b3bc8b1b4890fb3b0abf44ff70ba7386ea4` |
| 头像主题资产 | `apps/desktop/ui/theme/avatar.ts` | `b4a9299d56e1b5182c39598265c8b4f4714dddcff5622fb1bef768c4fd6103c0` |
| 桌面配置 | `apps/desktop/nsh.json` | `34e8e7aa5a081d268b4039354c8d45e1ff5bc40111767e0615b469370b2b64a1` |
| Android Adaptive 入口 | `apps/mobile/android-host/res/drawable-anydpi-v26/deepbot.xml` | `4234a019f5c0d192d41195f1ea460042104216e504366782b027913a42094e9e` |
| Android 清单与构建 | `apps/mobile/android-host/AndroidManifest.xml` / `build.sh` | `2a4f35ba...` / `b431a655...` |
| 用户本机启动器（未触碰） | `~/.local/share/applications/com.example.deepbot.desktop` / `~/.local/share/icons/com.example.deepbot.png` | `75c7fc32...` / `933b709e...` |

## 代码与构建检查

| 命令 | 退出码 | 结果 | 日志 |
| --- | --- | --- | --- |
| `nsh package apps/desktop --target linux -o /var/tmp/deepbot-icon-white-verify/linux` | 0 | 打包成功；`DeepBot/com.example.deepbot.png` SHA-256 `eb67b7e6...`（与 `deepbot.png` / `deepbot-macos.png` `MAE=0.0000`），`.desktop` 含 `Icon=com.example.deepbot` | [linux-package.log](logs/linux-package.log) · [linux-icon-verify.txt](logs/linux-icon-verify.txt) |
| `XDG_DATA_HOME=/var/tmp/deepbot-icon-white-verify/linux-xdg node scripts/install-desktop.mjs` | 0 | 隔离注册 `.desktop` 与图标通过 `desktop-file-validate` 与 `update-desktop-database`，图标 SHA-256 `eb67b7e6...`；用户 `~/.local/share/` 未改动 | [linux-install-desktop-isolated.log](logs/linux-install-desktop-isolated.log) · [user-local-share-baseline.txt](logs/user-local-share-baseline.txt) |
| `JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64 apps/mobile/android-host/build.sh /var/tmp/deepbot-icon-white-verify/DeepBot-Android.apk` | 0 | APK v3 签名校验通过、`zipalign -c` 通过，SHA-256 `a412b28a...` | [android-build.log](logs/android-build.log) |
| `aapt2 dump badging` / `dump xmltree` + APK zip `res/drawable/deepbot.png` 像素核对 | 0 | 入口 `res/drawable-anydpi-v26/deepbot.xml`（含三层）；背景 `#ffffffff`；前景 `#ff6a2cf0`+`#ffffffff`；单色镂空路径完整；APK 内 `deepbot.png` 与源码 `MAE=0.0000` | [android-aapt2.log](logs/android-aapt2.log) |
| `PATH="/var/tmp/deepbot-icon-test/tools:$PATH" nsh package apps/desktop --target macos --icon apps/desktop/assets/deepbot-macos.png -o /var/tmp/deepbot-icon-white-verify/mac` | 1（预期） | `.app`、资源与 `AppIcon.icns` 生成完整；失败在最后签名阶段（Linux ELF runner 魔数 `0x7f454c46`） | [mac-package.log](logs/mac-package.log) |
| 提取 macOS 测试包 `Info.plist` 与 `AppIcon.icns` | 0 | `CFBundleIconFile=AppIcon`；含 8 档尺寸（`16@2x`–`512@2x`）；1024px 档与 `deepbot-macos.png` `MAE=0.0000` | [mac-icon-verify.txt](logs/mac-icon-verify.txt) · [mac-icns-1024.png](artifacts/mac-icns-1024.png) |
| `node scripts/check-rules.mjs` / `check-feature-map.mjs` / `node --test scripts/check-rules.test.mjs` / `nsh check apps/mobile` | 0 | 24 条规则、61 入口功能地图、7/7 规则测试、移动端前端检查全部通过 | [check-rules.log](logs/check-rules.log) · [nsh-check-mobile.log](logs/nsh-check-mobile.log) |
| `pnpm --silent verify check run --run 5cc08b686d3ffb62`（三端统一最新源码） | 0 | **10/10 passed**（`feature-map`、`source-rules`、`source-copies`、`rules-tests`、`agent-types`、`agent-tests`、`desktop-clippy`、`desktop-types`、`desktop-tests`、`control-tests` 全过） | [verify-check-run-3plat.json](logs/verify-check-run-3plat.json) |
| `pnpm --silent verify check run --run 232dde59cead0c7f`（前轮双端记录） | 0 | 10/10 passed | [verify-check-run.json](logs/verify-check-run.json) |
| `ls -la dist` | 0 | `dist/` 目录为空，未写入发布产物 | [dist-check.txt](logs/dist-check.txt) |

## 三端对照主图与实拍证据

- **三端统一对照主图**（Linux / Android / macOS，含真实包资源/实拍与规则模拟清晰分区）：[three-platform-white-bg-comparison.png](screenshots/three-platform-white-bg-comparison.png)（1360×1775，已开图检查无文字重叠或裁切）
- **Linux 打包实提图标**：[linux-packaged-icon.png](artifacts/linux-packaged-icon.png)（1024×1024 RGBA，SHA-256 `eb67b7e6...`）
- **Android 15 模拟器实拍原图**：[android-15-launcher-real.png](screenshots/android-15-launcher-real.png)（1080×2400 @420dpi，`uiautomator` 定位 `DeepBot` `[864,294][1080,609]`，图标实测框 `(912,356,1031,475)` 119×119px，紫体占比 `56.8%`，纯白占比 `40.5%`；测试后已 `adb emu kill` 退出只读 AVD）
- **Android 实拍裁图**：[android-15-icon-crop.png](artifacts/android-15-icon-crop.png) · [android-15-icon-crop-x3.png](artifacts/android-15-icon-crop-x3.png)
- **对照图生成脚本**：[generate_three_platform_comparison.py](artifacts/generate_three_platform_comparison.py)

![三端统一白底版对照主图](screenshots/three-platform-white-bg-comparison.png)

## 真实与模拟覆盖边界及未验证项

- **真实覆盖**：
  - Linux `nsh package --target linux` 打包输出校验 + 隔离 `XDG_DATA_HOME` 执行 `scripts/install-desktop.mjs` 与 `desktop-file-validate`；
  - Android 正式资源 `aapt2` 编译解析、APK 打包签名与 Android 15 模拟器（`deepbot_qa_api35` `-read-only`）应用抽屉实装截屏；
  - macOS 测试打包产物 `Info.plist` 与 `AppIcon.icns` 全档位提取及像素无损校验；
  - 三端统一最新源码全量规则/类型/测试检查（`verify check run` 10/10）。
- **规则模拟覆盖**：
  - Linux GNOME/Ubuntu 深色 Dock、浅色应用网格与 64/48/32px 尺寸梯队；
  - Android 圆形 / 方圆 / 水滴系统蒙版、66dp 安全圆校验、Android 13+ Material You 浅/深主题单色渲染；
  - macOS 浅色 / 深色 Dock 并排预览与 80/64/48/32px Finder 尺寸梯队。
- **未验证项（范围外）**：
  - 真实 Apple Silicon Mac 上的签名构建与 Dock / Finder 实际显示效果；
  - Linux 用户桌面（`~/.local/share`）真实安装后的启动器重载与窗口托盘显示；
  - 物理 Android 真机或不同 OEM 第三方启动器实拍；
  - 正式多端发布包构建、公证或安装到用户设备（临时测试构建输出均位于 `/var/tmp/deepbot-icon-white-verify/`，未写入 `dist/`）。
