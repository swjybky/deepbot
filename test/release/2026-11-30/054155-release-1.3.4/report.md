# DeepBot 1.3.4 本地打包验收

从 `main` 主工作树构建 Linux x64、macOS arm64 和 Android。三份归档通过 SHA-256 校验。Linux 从成品隔离安装并启动，macOS DMG 通过 arm64、版本、签名封印和镜像内容回读。 [交付清单](/home/swj/.local/share/deepbot-deliveries/release-1.3.4-20261130-054155/SHA256SUMS) · [验收报告](/home/swj/.local/share/deepbot-deliveries/release-1.3.4-20261130-054155/evidence/report.md)

Android 登记为 `1.3.4` / `13`，交付 APK SHA-256 为 `9c0bc942f334c0f59e61fc681cbfbc5d73bffd0410bccef7eb8ead076b23f256`。按用户确认沿用 1.3.3 的 `Android Debug` 证书，证书 SHA-256 为 `9102934878e7345c613e26e40f7d364ec733c49099ddc20f888735d4784341bf`。Android 15 x86_64 模拟器从 v12 覆盖升级至 v13，保留登录、聊天历史和草稿，安装后回读的 APK 摘要与交付一致。 [Android APK](/home/swj/.local/share/deepbot-deliveries/release-1.3.4-20261130-054155/DeepBot-1.3.4-android.apk) · [签名证据](/home/swj/.local/share/deepbot-deliveries/release-1.3.4-20261130-054155/evidence/logs/android-signatures.log)

使用上一版归档的 1.3.3 Linux x64 中继，Linux 成品 Agent 和 Android 模拟器通过跨账号分享、重连及原会话继续收发。macOS 实机、Android 真机和生产网关未实测。 [共享和重连证据](/home/swj/.local/share/deepbot-deliveries/release-1.3.4-20261130-054155/evidence/relay-compatibility.json)
