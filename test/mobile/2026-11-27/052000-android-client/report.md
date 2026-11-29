# Android 与远端 PC 实测记录

本次在 Android 15 的已安装 APK、两台独立数据目录的 Linux PC 和回环 Coordinator 上验收。手机由已登录的电脑配对，模型、Bot 账本、工具和执行权限均保留在归属 PC。

[可安装 APK](../../../../dist/mobile/DeepBot-Android.apk) · [配套源码压缩包](../../../../dist/mobile/DeepBot-Android-source.zip) · [构建和配对说明](../../../../apps/mobile/README.md) · [文件校验值](../../../../dist/mobile/SHA256SUMS)

## 三页界面

![同一客户端的首页、聊天、详情](screenshots/three-pages.png)

已打开三张原始截图，对照交接的三页设计和最后的删字要求。首页顶栏为头像和加号，置顶区呈现大头像，普通行保留名字、摘要、时间。聊天页在消息流下方保留输入框和发送按钮。第三页的动态、资料库、配置沿用桌面右栏顺序。已在聊天中段记录 7 个实际可见消息的原生坐标，进入详情再返回后各坐标相同。[首页](screenshots/01-home.png) · [聊天](screenshots/02-chat.png) · [详情](screenshots/03-details.png) · [阅读位置对照](artifacts/reading.json)

## 授权、归属和重复提交

1. 在原生桌面「我的设置 → 电脑」生成一次性配对码，在手机输入服务地址和配对码。两台 PC 使用同一隔离账号，主机身份、账本和数据目录各自独立。手机凭据只能访问移动接口。[原生配对记录](logs/desktop-pair.log) · [授权回归](logs/coordinator-test.log)
2. 手机点加号，选择「旅行电脑」，创建 River Guide。隔离代理丢弃第一次创建回执，手机提示重试。第二次提交后归属电脑只有一个匹配 Bot。通过同一手机发送 19 × 23 的问题，丢弃首个发送回执后强停并重新打开 APK，从待确认操作重试，本地 Bonsai 27B 返回 437。两台 PC 的 SQLite 只读检查显示，创建和发送的请求 ID 只出现在旅行电脑。消息和回执标识均可在证据中对照。[归属、真实消息和账本回执](artifacts/actual-chat.json) · [创建重试](screenshots/create-retry.png) · [发送重试](screenshots/send-retry.png)
3. 在最终 APK 上再次从首页创建 Orbit Guide，在同一归属电脑发送 13 × 29，重启带有待确认发送的手机，恢复后仅有一条提问和一条回复 377。[最终 APK 的写入复测](artifacts/actual-chat-final.json)
4. 原生只读授权下，手机仍能打开配置，创建和发送均未落到归属 PC。签发 PC 撤权后，停在配置页的手机回到配对页。两不同账号的隔离回归还验证了目标宿主限制、一次性兑换、写权限、签发者撤权和手机凭据换取宿主票据被拒绝。[手机撤权与只读结果](artifacts/readonly.json) · [Coordinator 5 项测试](logs/coordinator-test.log)

## 首次目录与按需面板

核对了 Android → Coordinator → 归属 PC，以及 NSH 桌面 → 本机 sidecar → Coordinator → 归属 PC。原桌面 v2 首次同步为有空集合的轻量快照，右栏从本地投影读取，无法呈现远端资料。开发初版 Android 打开第三页时，一笔 `details` 取回三个标签，尚未装入大数据的隔离样本响应为 1,650 B。交付版两端协商轻量目录，聊天选择与面板订阅分别管理。

手机目录行字段为 id、name、shape、color、pinned、pinnedAt、summary、time、epoch。首次手机主机发现另传设备名、在线状态和验证对端信封所需的公钥。桌面新协议用 `directory.page` 传 Bot 显示和归属元数据，接收端本地构造原有界面需要的空快照。工作进展、报告、资料正文、模型和连接器配置均未进入首次目录。

归属 PC 的合成数据含 **128 个事项（112 个进行中、16 个已结束）、64 条记忆、40 份资料、1 份报告**，正文共 **1,236,015 B**。在真实 APK 和 Linux NSH 桌面正常入口逐项操作，双方首次事项列表各 16 行。翻页各新增 16 行，单项打开时只出现该项的独立正文标记。资料库首页同时包含记忆与资料摘要。配置使用可显示字段白名单，测试凭据标记未进入返回值。测量针对两种查看端通过网络收取的内容，归属 PC 保留自身执行所需的本地账本与运行快照。[合成数据生成代码](artifacts/fixture.mjs) · [逐项测量](artifacts/measurements.json) · [原始通信元数据](artifacts/wire-samples.jsonl)

| 操作 | Android 请求 / 响应 · 时间 | 远端 PC 请求 / 响应 · 时间 |
| --- | --- | --- |
| 首次 Bot 目录 | 714 / 2,849 B · 33 ms | 842 / 1,960 B · 48 ms |
| 事项首页 | 845 / 2,858 B · 9 ms | 917 / 3,019 B · 13 ms |
| 追加下一页事项 | 909 / 3,492 B · 10 ms | 981 / 3,655 B · 18 ms |
| 点开单个事项和报告 | 870 / 29,662 B · 45 ms | 933 / 29,822 B · 53 ms |
| 资料库首页 | 845 / 4,322 B · 18 ms | 918 / 4,483 B · 11 ms |
| 点开一条记忆 | 870 / 14,866 B · 28 ms | 934 / 15,027 B · 37 ms |
| 点开一份资料 | 874 / 11,986 B · 36 ms | 934 / 12,147 B · 37 ms |
| 进入配置 | 856 / 1,310 B · 20 ms | 926 / 1,471 B · 29 ms |
| 后台修改一行 | 894 / 834 B · 46 ms | 965 / 995 B · 52 ms |

字节为实际加密 JSON 的 UTF-8 载荷，未计 HTTP、WebSocket、TLS、TCP 的头部。两端在回环隔离环境测量，普通查询记录一次请求到响应的用时。最后一行按归属电脑开始写入至响应到达手机 HTTP 测量点或 PC 中继出口计时。在此之前的长轮询等待单列在 JSON。该行仅有一个更新的摘要，未发送排序数组或其他正文。完整 UI 出现时间受渲染与测试驱动读取控件的耗时影响。这些数字用于检查传输边界，不能外推为公网延迟保证。

## 订阅和版本

- 在界面后台更新同一行，两端均收到增量。停留无变化时应答仅确认版本，离开显式关闭。手机切到 Android 后台 14 秒没有新的面板读取，重新进入恢复。归属 PC 下线，两端显示离线，归属 PC 恢复后自动重新读取。[订阅与前后台](artifacts/lifecycle.json) · [PC 掉线测试](logs/desktop-offline.log)
- 故意延迟旧 Bot 的单项正文，Android 延迟 12 秒，PC 延迟 5 秒。切换至另一 Bot，旧回执到达后当前页面仍显示新 Bot。客户端按页面世代丢弃旧结果，归属电脑按查看者、订阅 ID、Bot 和 epoch 约束请求。[Android 切换后](screenshots/android-after-switch.png) · [PC 切换后](screenshots/pc-after-switch.png) · [PC 原生测试](logs/desktop-switch.log)
- PC 到 PC 沿用同账号控制中继、端到端加密和原有分块。新增查询和目录是端侧消息，中继不解析业务正文。手机端须由配套 Coordinator 提供独立授权、撤销和加密信封转发，由目标 PC 提供移动能力与 `panelVersion: 1`。旧 PC 不会触发全量详情回退。旧账本沿用原格式，服务首次启动只增建移动授权表。旧中继与本版 PC 的单独混搭部署未经现场实测。[协议、服务与升级条件](../../../../apps/mobile/README.md)

## 检查和边界

- `verify check` 的 9 项门禁全部通过，原生双机和浏览器聊天场景通过，本轮 `evidence report` 为 **passed**。桌面共 125 个用例，Agent 共 169 个用例。另运行了 Coordinator 的类型检查与 5 项测试、Android 类型检查和签名校验。[全量检查](artifacts/verify-check.json) · [场景和视觉验收](artifacts/verify-report.json) · [面板回归](logs/panel-test.log)
- APK 使用调试签名，通过 v3 签名与 16 KiB zipalign 校验。模拟器通过 Android 系统安装并从 launcher Activity 启动，已安装包与交付文件的 SHA-256 均为 `778613888367e75854607568bb2aaaf59d96833e174a609d937e6f57f75b447c`。源码包校验值为 `ddf5e2a25ec56e653f8a0fe38e7b0b41eddfafe7ee138ba2857bd93441b6fcde`。[构建与设备信息](artifacts/build.json)
- 实测 Android 15 / API 35 x86_64 和 Linux 原生 PC，包内另含 arm64-v8a。实体 ARM 手机、最低 API 28、真实公网 HTTPS、Windows/macOS PC 及商店上架未验证。所有写入、断线和撤权操作均在隔离实例完成。原型和并行开发工作树保留在原处，本次未发布服务或替换用户安装版。
