# 系统图标：扁平 2D、主体放大（Android / macOS）验证记录

- 时间与时区：2026-11-28 18:40–19:20，本机时区
- 验证人：Claude（Opus 5.5）
- 目标/触发条件：用户反馈手机与 Mac 图标中的角色太小，要求去掉 3D、改 2D、铺满。负责人首轮验收未通过，要求如下：
  - macOS 用专用资源路径
  - Linux 外观不变
  - 两端各自验证解析到的资源
  - 补 Android 模拟器启动器实图
- 代码：基于 4a5ac0b，主工作树有大量他人未提交改动
- 环境：
  - Ubuntu，Android SDK build-tools 36.0.0，JDK 17
  - AVD `deepbot_qa_api35`（Android 15，1080×2400，420dpi），以 `-read-only` 启动，改动不落盘
  - NSH 0.4.0
- 参照：旧图标为 HEAD 的 `apps/desktop/assets/deepbot.png`（1254² 透明 3D 果冻，SHA-256 `933b709e…`）
- 总结论：
  - Android：启动器实拍通过
  - macOS：包内资源回读通过。测试包未完成签名；真机 Dock 显示未验证，对照为模拟
  - Linux：保持原样，已核对
  - 同一稳定源码状态下 `verify check` 10/10

## 根因

旧图标是一张透明、不规则轮廓的 PNG，所有平台共用：

- Android：manifest 指向非 adaptive 的 PNG，启动器把它缩进白色托盘。实拍可见，见下图左
- macOS 26：会把不在圆角方形网格上的图标缩进灰色底板

## 改动

| 平台 | 文件 | 说明 |
| --- | --- | --- |
| macOS | 新增 `apps/desktop/assets/deepbot-macos.svg` 与 `deepbot-macos.png`（1024²） | 平涂 `#6A2CF0` 角色，放在 824 圆角方形网格（超椭圆 n=5）、`#EEE8FF` 底上；角色高约 686px |
| macOS | `scripts/release/package.mjs`，`docs/local-macos.md` | 仅 `--target macos` 时传 `--icon apps/desktop/assets/deepbot-macos.png` |
| Linux | `apps/desktop/assets/deepbot.png`，`nsh.json` | 均未改。PNG 已恢复为 HEAD 原文件，`git status` 无改动 |
| Android | 新增 `res/drawable-anydpi-v26/deepbot.xml` 和 `res/drawable/deepbot_{foreground,background,monochrome}.xml` | adaptive icon，外加单色层。角色外接圆半径 33dp，在 108dp 画布的 66dp 安全圆内 |
| Android | 重绘 `res/drawable/deepbot.png`（192²） | 只作 API<26 的回退 |
| Android | `AndroidManifest.xml`、`build.sh` | 未改 |
| 文档 | `apps/desktop/README.md` | 更新图标段 |

## 代码与构建检查

| 命令 | 退出码 | 结果 | 日志 |
| --- | --- | --- | --- |
| `JAVA_HOME=…java-17… apps/mobile/android-host/build.sh /var/tmp/deepbot-icon-test/DeepBot-Android.apk`（README 规定的入口，脚本未改） | 0 | APK 签名校验通过，SHA-256 `fa9e9fda…`。首轮失败是本机 `JAVA_HOME` 指向 JDK 11 所致 | [android-build-jdk17.log](logs/android-build-jdk17.log) · [首轮失败](logs/android-build-sh.log) |
| aapt2 `dump badging` | 0 | `application icon='res/drawable-anydpi-v26/deepbot.xml'`，adaptive 三层齐全 | 首轮记录 |
| `nsh package apps/desktop --target macos --icon apps/desktop/assets/deepbot-macos.png`（PATH 只加 1.1.0 发布用的 `sips`、`iconutil`、`codesign` 替身） | 1 | 失败在最后的签名步骤，见下方说明；`.app` 已生成 | [mac-package.log](logs/mac-package.log) |
| 同上，检查 `Info.plist` 与 icns | — | `CFBundleIconFile=AppIcon`；`AppIcon.icns` 含 16–1024 共 8 档；1024 档与 `deepbot-macos.png` 像素差 0.0，与 Linux `deepbot.png` 差 70.7 | [mac-info-plist-icon.txt](logs/mac-info-plist-icon.txt) |
| 对照：1.1.0 发布 DMG 的 `AppIcon.icns` | — | 与旧 `deepbot.png` 差 0.0，即改前 Mac 用的是旧图 | — |
| `nsh package apps/desktop --target linux` | 0 | 包内 `com.example.deepbot.png` SHA-256 `933b709e…`，与 HEAD 的 `deepbot.png` 一致；本机已安装的启动器图标同为此哈希 | [linux-package.log](logs/linux-package.log) |
| `pnpm --silent verify check`（首轮，改动落地后） | 0 | 10/10 passed | 首轮记录 |
| `pnpm --silent verify check`（并行改动稳定后，19:34:23–19:39:04） | 0 | **10/10 passed**，`sourceVersion` `b47a36dd…`。检查前后源码指纹同为 `6c64c8a4…`；指纹覆盖 apps、packages、scripts、rules、tools、文档等全部源码 | [verify-check.json](logs/verify-check.json) · [verify-check-attempts.log](logs/verify-check-attempts.log) |
| `node scripts/check-rules.mjs`（主工作树） | 0 | 24 条机器规则登记通过 | 本次工具输出 |

verify check 历次结果：

- 19:00 前后一次为 7/10。当时并行的 Android 界面与 T3 子智能体改动仍在写入 `apps/mobile/tests/*` 和 `packages/agent/*`
- 之后等源码静默 8 分钟以上，自动重跑：
  - 第 1 次（19:24–19:30）期间源码又被改动，指纹前后不同，结果作废
  - 第 2 次前后指纹一致，10/10 通过，以此为准
- 本次未改并行事项的文件

macOS 签名失败的说明：本机缓存的 macOS runner 是 Linux ELF。完整交叉编译需要 1.1.0 发布时整套 cargo 交叉工具链，本次未搭。图标的打包与解析在签名之前完成，不受影响。

## 截图与对照

两端合图。Android 部分是实拍；macOS Dock 部分标注为模拟；macOS 包内 icns 是测试包中实际提取的资源：

![两端对照](screenshots/two-platform-before-after.png)

Android 15 模拟器应用抽屉，原生截图：

- 改前（已安装的 1.2.0）：[android-launcher-before.png](screenshots/android-launcher-before.png)
- 改后（测试 APK 1.3.0 覆盖安装）：[android-launcher-after.png](screenshots/android-launcher-after.png)

图标放大 3× 裁图：

![Android 实拍裁图](screenshots/android-launcher-crop-x3.png)

实拍中紫色像素占图标面积：0.24 → 0.44。改后鳍尖、身体圆角和两眼完整，无裁切。

这台模拟器的启动器使用圆角方形图标形状，系统里没有可切换的图标形状 overlay。圆形、水滴等形状仍按几何关系（角色在安全圆内）和合成图验证：

![Android 各蒙版模拟](screenshots/android-before-after.png)
![macOS 模拟](screenshots/macos-before-after.png)

## 未验证项与清理

- 真实 Mac 的 Dock 和 Finder 显示：没有可用的 Mac，测试包也未完成签名
- Android 圆形等其它图标形状、Android 13+ 主题图标：只有合成图
- 模拟器以 `-read-only` 运行，已 `adb emu kill`，覆盖安装不留在 AVD 中
- 测试产物在 `/var/tmp/deepbot-icon-test/`，未写入 `dist/`，未发布
