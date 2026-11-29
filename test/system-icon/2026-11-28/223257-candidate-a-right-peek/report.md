# 系统图标方案 A 纯白底右下探头镜像版（Linux / Android / macOS）验证记录

- 时间与时区：2026-11-28 22:32–22:41，本机时区（America/Los_Angeles）
- 验证人：Antigravity（Gemini Pro Orchestrator）
- 目标/触发条件：
  用户确认将已交付的白底方案 A 水平镜像（「可以改成从右面探头吗」），让品牌紫 `#6A2CF0` Bot 主体从**右下角探头**、纯白 `#FFFFFF` 留白在**左侧**、背鳍朝左上弯折、双眼保持纯白 `#FFFFFF`。将水平镜像同步落地到 **Linux、Android、macOS** 三端正式应用图标源码（包括 Android API < 26 兼容图与 Android 13+ 主题单色镂空路径），保留应用内 Bot 头像不变，交付源码、验证证据与三端对照主图。
- 代码：Git HEAD `4a5ac0b`（主工作树保留其他并行未提交改动）；三端统一最新源码 `verify check run` 指纹 `ece758fe550cbe645bcecf1e005af2304cf34161c11740882ebd8c8cf1a974c5`（`runId: 0124c6ad59706dfc`）
- 环境：
  - Linux x86_64；Google Chrome headless、Python 3（Pillow `11.0.0`、`cairosvg`）、`nsh 0.4.0 (e626a8d)`、Node `v26.13.1`、`desktop-file-validate`
  - Android SDK build-tools `36.0.0`、OpenJDK 17（`/usr/lib/jvm/java-17-openjdk-amd64`）、AVD `deepbot_qa_api35`（Android 15，1080×2400，420dpi，`-read-only -no-snapshot-save`）
- 数据与参照：
  - 镜像前基线存档：[artifacts/prev-left-peek-macos.png](artifacts/prev-left-peek-macos.png) · [artifacts/prev-left-peek-android-legacy.png](artifacts/prev-left-peek-android-legacy.png)
  - 上一轮记录：[220614-candidate-a-white-bg/report.md](../220614-candidate-a-white-bg/report.md)
- 总结论：
  - **三端正式图标源码（6 个修改文件 + 保持 `deepbot_background.xml` 纯白 `#FFFFFF` 与 `apps/desktop/README.md` 同步）全部更新并核验通过**，镜像像素误差 `MAE < 0.02`，应用内 Bot 头像（`BotAvatar.tsx`、`avatar.ts`）、桌面配置、Android 入口清单及用户 `~/.local/share/` 前后哈希完全一致，`dist/` 为空。
  - **真实已验证**：
    - 镜像与单色镂空像素核对：macOS/Linux `1024×1024` 镜像 `MAE = 0.016067`，Android `deepbot.png` `192×192` 镜像 `MAE = 0.012546`；`deepbot_monochrome.xml` `cairosvg` 实测双眼中心 `alpha = 0`（透明镂空）、紫色轮廓 `alpha = 255`、左侧留白 `alpha = 0`；
    - Linux：`nsh package apps/desktop --target linux`（退出码 `0`）产出 `DeepBot/com.example.deepbot.png` 与源码 `deepbot.png` / `deepbot-macos.png` SHA-256 逐字节一致（`929a7b54...`，`MAE = 0.0000`）；隔离 `XDG_DATA_HOME` 运行 `node scripts/install-desktop.mjs`（退出码 `0`）；
    - macOS：临时 `PATH="/var/tmp/deepbot-icon-test/tools:$PATH" nsh package --target macos --icon apps/desktop/assets/deepbot-macos.png` 生成 `DeepBot.app`，在最后 Linux ELF codesign 阶段按预期失败（退出码 `1`）；提取 `Info.plist`（`CFBundleIconFile=AppIcon`）与 `AppIcon.icns`（8 档尺寸齐全，1024px 档与 `deepbot-macos.png` / `deepbot.png` 均 `MAE = 0.0000`）；
    - Android：`build.sh`（OpenJDK 17）打包并通过 v3 签名与 `zipalign -c`，`aapt2 dump badging` / `dump xmltree` 与 APK 内 `deepbot.png` 核对 `MAE = 0.0000`；装入 `-read-only` Android 15 模拟器（`deepbot_qa_api35`）实拍应用抽屉（`DeepBot` 实测框 `119×119px`，紫体 `57.1%`、纯白 `40.0%`，左半 `52.5%` vs 右半 `61.7%` 印证右下探头）；
    - 仓库全量门禁：`nsh check apps/mobile`、`check-rules` / `check-feature-map` / `check-rules.test.mjs`（7/7）与 `verify check run --run 0124c6ad59706dfc` **10/10 passed**。
  - **规则模拟覆盖**：Linux GNOME/Ubuntu Dock 与浅色网格及 64/48/32px 缩略、Android 圆形/方圆/水滴蒙版与 66dp 安全圆及 Material You 单色浅/深着色、macOS 浅/深 Dock 与 80/64/48/32px Finder 梯队。
  - **未验证（范围外）**：真机 Mac 上完整签名与 Dock/Finder 显示效果、Linux 宿主真实桌面（`~/.local/share`）安装重启、物理 Android 手机与第三方 OEM 启动器、正式多端发布打包与安装。

## 正式源码改动与未改动基线

### 已修改的正式文件（6 个图标源码）

| 平台 | 文件 | 说明 | SHA-256 |
| --- | --- | --- | --- |
| macOS | `apps/desktop/assets/deepbot-macos.svg` | 水平镜像 `x' = 100 - x` 并保持 CW 方向：右下探头 `#6A2CF0` 紫体（背鳍朝左上）+ `#FFFFFF` 纯白底与双眼（824px `n=5` 超椭圆网格与阴影） | `97e816ebe50a3f5e11b372e62159208d1a77c2c9f4a6edd1b3608f2a29da6544` |
| macOS | `apps/desktop/assets/deepbot-macos.png` | 无头 Chrome 渲染 `1024×1024` RGBA，四角透明 `alpha=0`，左留白 `(255,255,255)`，镜像误差 `MAE=0.016067` | `929a7b54f14262f5c5c47241ccfe0d2c2b248d07a7c804f61cb060699b061a87` |
| Linux | `apps/desktop/assets/deepbot.png` | 同步复制自 `deepbot-macos.png`（与 macOS 1024×1024 RGBA 逐字节一致） | `929a7b54f14262f5c5c47241ccfe0d2c2b248d07a7c804f61cb060699b061a87` |
| Android | `apps/mobile/android-host/res/drawable/deepbot_foreground.xml` | 108dp `<vector>`（`[0..100]` 映射 `[18..90]`），同步右下探头 CW 主体路径与纯白竖瞳路径 | `f483cb8962ba71dc3942674929a731ed07fcc8aa7a9c2ab403d2f16e910c0610` |
| Android | `apps/mobile/android-host/res/drawable/deepbot_monochrome.xml` | 108dp `<vector>`，右下探头 CW 外轮廓 + 反向缠绕 CCW 双眼镂空（`nonZero` 规则下双眼透明） | `d9237b580a26af9e262c597128afee1ed766ac475c532987c36558f011102ee7` |
| Android | `apps/mobile/android-host/res/drawable/deepbot.png` | API < 26 兼容回退 PNG（`192×192` RGBA，圆角方蒙版 + 柔和阴影，镜像误差 `MAE=0.012546`） | `32077fdd02373dd5ac0d53f6793330ce51e5f9d6987a257ac4abc37c2b20ef72` |

### 保持不变的基线（改动前后 SHA-256 逐字一致）

| 类别 | 文件 | SHA-256 |
| --- | --- | --- |
| Android 背景层 | `apps/mobile/android-host/res/drawable/deepbot_background.xml` | `c6606f38957eb27846d316b540ad108711f96a2e0526aa252cc4182fdb2ef923` |
| Android Adaptive 入口 | `apps/mobile/android-host/res/drawable-anydpi-v26/deepbot.xml` | `4234a019f5c0d192d41195f1ea460042104216e504366782b027913a42094e9e` |
| 应用内 Bot 头像 | `apps/desktop/ui/components/BotAvatar.tsx` | `a95a558cf392ae2e9cc19bd901734b3bc8b1b4890fb3b0abf44ff70ba7386ea4` |
| 头像主题资产 | `apps/desktop/ui/theme/avatar.ts` | `b4a9299d56e1b5182c39598265c8b4f4714dddcff5622fb1bef768c4fd6103c0` |
| 桌面配置与文档 | `apps/desktop/nsh.json`（文档 `apps/desktop/README.md` 同步未改） | `34e8e7aa5a081d268b4039354c8d45e1ff5bc40111767e0615b469370b2b64a1` |
| Android 清单与构建 | `apps/mobile/android-host/AndroidManifest.xml` / `build.sh` | `2a4f35ba...` / `b431a655...` |
| 用户本机启动器（未触碰） | `~/.local/share/applications/com.example.deepbot.desktop` / `~/.local/share/icons/com.example.deepbot.png` | `75c7fc32...` / `933b709e...` |

## 代码与构建检查

| 命令 | 退出码 | 结果 | 日志 |
| --- | --- | --- | --- |
| 像素与单色矢量镜像校验（Python） | 0 | `deepbot.png == deepbot-macos.png`；macOS 镜像 `MAE=0.016067`；Android 回退镜像 `MAE=0.012546`；单色双眼 `alpha=0` / 紫体 `alpha=255` | [pixel-mirror-verify.txt](logs/pixel-mirror-verify.txt) |
| `nsh package apps/desktop --target linux -o /var/tmp/deepbot-icon-right-peek-verify/linux` | 0 | 打包成功；`DeepBot/com.example.deepbot.png` SHA-256 `929a7b54...`（与 `deepbot.png` / `deepbot-macos.png` `MAE=0.0000`），`.desktop` 含 `Icon=com.example.deepbot` | [linux-package.log](logs/linux-package.log) · [linux-icon-verify.txt](logs/linux-icon-verify.txt) |
| `XDG_DATA_HOME=/var/tmp/deepbot-icon-right-peek-verify/linux-xdg node scripts/install-desktop.mjs` | 0 | 隔离注册 `.desktop` 与图标通过校验，图标 SHA-256 `929a7b54...`；用户 `~/.local/share/` 前后未改动 | [linux-install-desktop-isolated.log](logs/linux-install-desktop-isolated.log) · [user-local-share-baseline.txt](logs/user-local-share-baseline.txt) · [user-local-share-after.txt](logs/user-local-share-after.txt) |
| `PATH="/var/tmp/deepbot-icon-test/tools:$PATH" nsh package apps/desktop --target macos --icon apps/desktop/assets/deepbot-macos.png -o /var/tmp/deepbot-icon-right-peek-verify/mac` | 1（预期） | `.app`、资源与 `AppIcon.icns` 生成完整；失败在最后签名阶段（Linux ELF runner 魔数 `0x7f454c46`） | [mac-package.log](logs/mac-package.log) |
| 提取 macOS 测试包 `Info.plist` 与 `AppIcon.icns` | 0 | `CFBundleIconFile=AppIcon`；含 8 档尺寸（`16@2x`–`512@2x`）；1024px 档与 `deepbot-macos.png` / `deepbot.png` `MAE=0.0000` | [mac-icon-verify.txt](logs/mac-icon-verify.txt) · [mac-icns-1024.png](artifacts/mac-icns-1024.png) |
| `JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64 apps/mobile/android-host/build.sh /var/tmp/deepbot-icon-right-peek-verify/DeepBot-Android.apk` | 0 | APK v3 签名校验通过、`zipalign -c` 通过，SHA-256 `db179650...` | [android-build.log](logs/android-build.log) |
| `aapt2 dump badging` / `dump xmltree` + APK zip `res/drawable/deepbot.png` 像素核对 | 0 | 入口 `res/drawable-anydpi-v26/deepbot.xml`；背景 `#ffffffff`；前景 `M18.0 132.0...` + 白眼 `M31.10...`；单色 CW+CCW 镂空完整；APK 内 `deepbot.png` 与源码 `MAE=0.0000` | [android-aapt2.log](logs/android-aapt2.log) |
| `deepbot_qa_api35`（`-read-only -no-snapshot-save`）APK 安装与抽屉实拍 | 0 | `adb install -r` 成功，应用抽屉截取全屏并定位 `DeepBot` 图标框；拍完立即 `adb emu kill` 回收 | [android-adb-install.log](logs/android-adb-install.log) · [android-launcher-bounds.txt](logs/android-launcher-bounds.txt) |
| `nsh check apps/mobile` | 0 | 移动端前端检查通过 | [nsh-check-mobile.log](logs/nsh-check-mobile.log) |
| `node scripts/check-rules.mjs && node scripts/check-feature-map.mjs && node --test scripts/check-rules.test.mjs` | 0 | 24 条防错规则、14 页 61 入口功能地图、7/7 规则测试全部通过 | [check-rules.log](logs/check-rules.log) |
| `pnpm --silent verify check run --run 0124c6ad59706dfc` | 0 | **10/10 passed**（`feature-map`、`source-rules`、`source-copies`、`rules-tests`、`agent-types`、`agent-tests`、`desktop-clippy`、`desktop-types`、`desktop-tests`、`control-tests` 全过） | [verify-check-run.json](logs/verify-check-run.json) · [verify-env-stop.json](logs/verify-env-stop.json) |
| 未改基线前后对比 + `ls -la dist` | 0 | 全部未改基线哈希一致，`dist/` 目录仍为空 | [untouched-baseline-before.txt](logs/untouched-baseline-before.txt) · [untouched-baseline-after.txt](logs/untouched-baseline-after.txt) · [dist-check-after.txt](logs/dist-check-after.txt) |

## 三端对照主图与实拍证据

- **三端统一右下探头对照主图**（含改前左探头对比、真实包资源/实拍与规则模拟清晰分区）：[three-platform-right-peek-comparison.png](screenshots/three-platform-right-peek-comparison.png)（1360×1775，已开图检查无文字重叠或裁切，单色浅/深模式双眼镂空正常）
- **Linux 打包实提图标**：[linux-packaged-icon.png](artifacts/linux-packaged-icon.png)（1024×1024 RGBA，SHA-256 `929a7b54...`）
- **Android 15 模拟器实拍原图**：[android-15-launcher-real.png](screenshots/android-15-launcher-real.png)（1080×2400 @420dpi，`uiautomator` 定位 `DeepBot` `[864,294][1080,609]`，图标实测框 `(912,356,1031,475)` 119×119px，紫体占比 `57.1%`，纯白 `40.0%`，左右分半紫色占比左 `52.5%` vs 右 `61.7%`）
- **Android 实拍裁图**：[android-15-cell-crop.png](artifacts/android-15-cell-crop.png) · [android-15-icon-crop.png](artifacts/android-15-icon-crop.png) · [android-15-icon-crop-x3.png](artifacts/android-15-icon-crop-x3.png)
- **对照图生成脚本**：[generate_three_platform_comparison.py](artifacts/generate_three_platform_comparison.py)

![三端统一白底右下探头对照主图](screenshots/three-platform-right-peek-comparison.png)

## 真实与模拟覆盖边界及未验证项

- **真实覆盖**：
  - 源码级水平镜像与 `cairosvg` 单色镂空像素核对；
  - Linux `nsh package --target linux` 打包输出校验 + 隔离 `XDG_DATA_HOME` 执行 `scripts/install-desktop.mjs`；
  - macOS 测试打包产物 `Info.plist` 与 `AppIcon.icns` 全档位提取及无损像素比对；
  - Android 正式资源 `aapt2` 编译解析、APK 打包签名与 Android 15 模拟器（`deepbot_qa_api35` `-read-only`）应用抽屉实装截屏；
  - `nsh check apps/mobile`、防错规则与功能地图校验、全仓 `verify check run`（10/10）。
- **规则模拟覆盖**：
  - Linux GNOME/Ubuntu 深色 Dock、浅色应用网格与 64/48/32px 尺寸梯队；
  - Android 圆形 / 方圆 / 水滴系统蒙版、66dp 安全圆校验、Android 13+ Material You 浅/深主题单色渲染；
  - macOS 浅色 / 深色 Dock 并排预览与 80/64/48/32px Finder 尺寸梯队。
- **未验证项（范围外）**：
  - 真实 Apple Silicon Mac 上的签名构建与 Dock / Finder 实际显示效果；
  - Linux 宿主桌面（`~/.local/share`）真实安装后的启动器重载与窗口托盘显示；
  - 物理 Android 真机或第三方 OEM 启动器实拍；
  - 正式多端发布包构建、公证或安装到用户设备（临时构建保留于 `/var/tmp/deepbot-icon-right-peek-verify/`，`dist/` 为空）。
