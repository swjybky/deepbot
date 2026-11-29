# DeepBot 桌面与中继冻结发布验收

桌面版本为 `1.0.0-20261127.063500`，中继版本为 `0.1.1-r20261127143500`。Linux、Apple Silicon DMG 和中继均已从同一冻结提交构建并回读验证。**本机生产桌面尚未切换**。07:33 PST 读取进程表时，桌面和 Agent 都在运行 `1.0.0-20261127.014434`。本轮在独立 Linux 用户目录、Android 模拟器和隔离 Docker 服务器上完成验证。线上域名由部署者现场核验。[运行进程](artifacts/live-observation.json) · [交付摘要](../../../../dist/local-1.0.0-20261127.063500/delivery/SHA256SUMS)

## 交付文件

| 用途 | 文件 | SHA-256 |
| --- | --- | --- |
| Linux x86_64 桌面 | [自包含发布包](../../../../dist/local-1.0.0-20261127.063500/delivery/desktop/DeepBot-1.0.0-20261127.063500-linux-amd64.tar.gz) | `66b1f106827afcfb361b57dad006f4b34a6cf9b150b2b1c09df572d3cc024677` |
| macOS 14+ Apple Silicon | [拖入 Applications 的 DMG](../../../../dist/local-1.0.0-20261127.063500/delivery/desktop/DeepBot-1.0.0-20261127.063500-macos-arm64.dmg) | `3dccb4037925a36d6ac2744d72c77483c1e8e11b991d1001af6edaca8392dc88` |
| 中继 Linux amd64 | [Docker 离线升级包](../../../../dist/local-1.0.0-20261127.063500/delivery/coordinator/deepbot-coordinator-0.1.1-r20261127143500-docker-linux-amd64.tar.gz) | `2889562ceaadbfddc860024a2f35957686ed291cc3e551b30da0e6c4eb8977d3` |
| 沿用本次配套的 Android 客户端 | [已验收的原 APK](../../../../dist/mobile/DeepBot-Android.apk) | `778613888367e75854607568bb2aaaf59d96833e174a609d937e6f57f75b447c` |

堡垒机网页上传中继压缩包和 **coordinator 目录里的 SHA256SUMS** 到 `/root/upload`，从教程第一步开始。文档中包含旧配置、两处端口、网关、移动授权、WebSocket、备份和回退的核对命令。[中文部署教程](../../../../dist/local-1.0.0-20261127.063500/delivery/coordinator/UPGRADE-DOCKER.md) · [上传用校验文件](../../../../dist/local-1.0.0-20261127.063500/delivery/coordinator/SHA256SUMS)

## 源码和覆盖范围

基线 `98c73115061b6469949aa9d3dadcf8cf072a329c` 来自上次已发布的隔离副本，733 项原始摘要均已复算。最终冻结提交为 `88fbcd4fbd832db8fdf7fd5aa686b3fc25d10070`，759 个受跟踪文件的 SHA-256 清单指纹为 `363c505a39897865611b97212b37d855ae4b7f0ce419304fa14d959c4a9a27a6`。[冻结源码](../../../../dist/local-1.0.0-20261127.063500/source) · [文件指纹清单](../../../../dist/local-1.0.0-20261127.063500/evidence/source-files.sha256) · [输入补丁与原始包摘要](artifacts/source-origins.json)

侧栏先按已验收的同存对照合入所属电脑图标、顶边置顶和点击远端 Bot 后维持顺序；聊天的成功与失败工具回执回到原单聊。再按共同祖先合并中继断线重试、心跳、移动端配对、新建、收发与远端电脑按需详情。主工作树的磁盘架构和独立拖选实验留在原处。存储代码、事项账本、Rust 桌面宿主、vendor 和依赖锁与上版无差异。[最终改动清单](../../../../dist/local-1.0.0-20261127.063500/evidence/accepted-diff.txt) · [逐文件移动端合并记录](artifacts/mobile-integration.json)

双机原生场景曾停在远端置顶步骤。轻量目录省略了 `pinned` 和 `pinnedAt`。补齐两个字段，并加入置顶与取消置顶的往返测试后，同一原生场景通过。[修复前](logs/compact-pin-before.log) · [修复后](logs/compact-pin-after.log) · [目录投影](../../../../dist/local-1.0.0-20261127.063500/source/packages/agent/src/multihost/peer-directory.ts)

## 运行检查

Linux 验证在 x86_64、内核 `7.0.0-43-generic`、NSH `0.4.0 (e626a8d)`、私有 X11 显示和原生 NSH 桌面上运行。verify 编译缓存与临时数据定向到本次项目工作目录。场景使用正常 sidecar 和本地测试模型。runId 为 `b7d7ce6987dcd867`，verify 的 sourceVersion 为 `df75e9d5f43e4553999e71ac62290641be489e04446aea11522411d69876a94d`。

| 命令或入口 | 结果 | 证据 |
| --- | --- | --- |
| `pnpm --silent verify check --run b7d7ce6987dcd867` | 退出 0，9/9，Agent 172 例、桌面 128 例 | [门禁明细](artifacts/full-check.json) |
| verify 原生 peer-directory、chat-send、account-form-refresh、sidebar-switch | 四个场景通过，12 张桌面截图逐张复核。evidence report 为 `passed`、`fresh=true` | [验证报告](artifacts/verify-report.json) · [逐项观察](artifacts/visual-observations.json) |
| Coordinator 类型与测试、Android 类型和冻结源码重编 | Coordinator 11 例通过；Android 的 app.json、能力清单和字节码均与原 APK 逐字节一致。APK 的 v3 签名和 16 KiB zipalign 检查通过 | [中继测试](logs/coordinator-tests.log) · [APK 源码比对](artifacts/android-source-bytecode.json) · [APK 签名](logs/android-signature.log) |
| Android 系统安装、正常 Activity 和控件 | API 35 x86_64 模拟器通过原 APK 配对、新建、发送、接收测试模型回复、打开配置与返回历史。已读回安装后的 APK 并复算摘要 | [设备结果](artifacts/android-device.json) · [首页](screenshots/android-01-home.png) · [聊天](screenshots/android-02-chat.png) · [配置](screenshots/android-03-panel.png) |

原生截图中，打开行李助手后列表仍按地图、行李、行程排列。对端把行李助手置顶后，它出现在上方置顶区并显示所属电脑图标。测试偏好出现在资料库里，原单聊同时可见成功和失败的工具回执。设置页在后台刷新后仍能在当前设备名字段继续输入。[历史和列表](screenshots/peer-directory-bag-history.png) · [置顶后的界面](screenshots/peer-directory-recent.png) · [原聊天回执和侧栏](screenshots/chat-send-01-receipt-and-memory.png) · [后台刷新后的输入框](screenshots/account-form-refresh-01-continued-typing.png)

![双机原生截图，远端行李助手已置顶](screenshots/peer-directory-recent.png)

## 安装、镜像和回退

- **Linux** 在独立 HOME 中经 `gtk-launch com.example.deepbot` 启动旧版、安装新版并启动、再切回旧版。对照 desktop 与 Node 进程的可执行文件、桌面入口、聊天控件、数据库 inode 及停机备份。合成数据中的 2 个 Bot、2 个会话、1 条消息在三个阶段均可读取，缺失记录 0，SQLite quick_check 为 ok。[安装与回退](artifacts/linux-rehearsal.json)
- **独立切换脚本** 核对压缩包及解包文件，等任务可停和草稿空闲，正常关闭旧窗口，一致备份 SQLite、数据文件、桌面偏好与存在的主机绑定，再安装。隔离演练连续 35 秒检查桌面、Agent、锁和 launcher。另在有一个同名错误安装的情况下演练失败回退，旧入口、旧进程和原数据库均已验证。生产入口默认观察 90 秒。当前没有用它操作真实 HOME、GNOME 会话或 T3 后台任务。[项目内独立切换入口](../../../../dist/local-1.0.0-20261127.063500/linux-switch/run-independent.sh) · [连续观察](artifacts/isolated-switch.json) · [故障回退](artifacts/isolated-switch-rollback.json)
- **macOS** 对 DMG 做完整性测试，HFSX 卷顶层为 DeepBot.app 与指向 /Applications 的链接。核对 arm64、最低 macOS 14、App 的 ad hoc 签名、12,375 项签名资源，以及 Node 的原始 CMS 签名和上游二进制。回读 13,590 个 App 条目，内容、模式和链接与暂存逐项相同。Linux 与 Mac 的桌面字节码和 12,365 个 Agent 文件或链接相同。没有在真实 Mac 上启动，也没有开发者 ID 公证。[签名和镜像回读](logs/dmg-verify.log) · [跨产物比对](artifacts/package-audit.json)
- **中继** 用 QEMU/KVM 隔离运行 Linux 4.15、宿主 glibc 2.23、Docker 26.0.1。旧版由原中继源码重建，在原槽位上从 `127.0.0.1:8787` 升级。对照教程全部五个命令块执行，保留 site 配置、原账户、租约、挂载与升级后新增数据。容器 TCP 监听和 Docker 宿主发布分别实测为 `0.0.0.0:8787`，再重启仍生效。测试 HTTPS 网关使用非回环地址访问 8787，域名 health 返回 200、mobileProtocol 为 1，移动授权与只读撤权、带票据 control 和 bulk、断线恢复均通过。主动回退和故意制造端口占用的自动回退均保留后写入的数据。[演练摘要](artifacts/gateway-rehearsal.json) · [脱敏输出](logs/guest-gateway.log)
- **包内容** 回读 Linux、Mac 与离线 Docker 包，核对 OCI 配置及每层摘要、基础层固定摘要、八个中继源码文件和部署脚本。应用和新增 Docker 层未检出纳入扫描的数据库、暂存目录及私钥或凭据模式。生产数据不参与打包。[逐包审计](artifacts/package-audit.json)

## 本机待处理

用户已明确同意本机切换与清理。在 T3 分别申请本机目录预检、执行独立切换脚本和仅删除固定清单内的残留。当前线程策略 `sandbox_approval=false`、`request_permissions=false`，三次申请均在命令执行前被拒绝，未生成批准卡。已发送包含具体目录及删除开关的人工设置请求。生产桌面切换、真实数据与后台续接、GNOME 稳定性仍待现场权限生效后验收。[权限请求回执](artifacts/live-permission-requests.json) · [闲置复核](artifacts/cleanup-recheck.json)

盘点按具体的 Rust 增量目录、已经被替代的打包暂存、单用途模拟器签名文件和私有演练磁盘进行，同用户进程的 cwd、exe、fd 和 maps 均无命中。按实际分配块对硬链接去重，22 个候选共 31,573,385,216 字节（29.41 GiB）。实际删除 0 项，回收 0 B。源码、依赖、有效交付、用户数据、回退物料和验证证据保留。[逐路径盘点](artifacts/cleanup-inventory.json)
