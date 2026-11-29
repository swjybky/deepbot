# 已升级 Bot 在 Linux 侧栏缺失的只读调查

现场截图记录到的直接断点是 Linux 当前控制通道没有处于 OPEN。Mac 的行仍存在，说明 Linux 手中已有该设备的目录记录。该行的 `0 个 Bot` 只说明 Linux 当前持有的 Mac 快照中有零个 Bot，或者尚无快照。截图不能确定连接先前保持了多久、哪端发起断开、Mac 的控制连接是否断开，或升级后的目标 UUID 是否已发布。

## 公网入口

2026-11-27 07:50:59 UTC，从调查机使用 `curl -q --noproxy '*' --http1.1` 探测 `nxbot.nxzhnyyjy.com:9082`。当前环境解析为 `198.18.0.25`，IPv6 查询只给出 IPv4 映射地址。结果代表本机所经路径。OpenSSL SNI、证书链和主机名验证通过，TLS 1.2，`ECDHE-ECDSA-AES256-GCM-SHA384`，匹配 `*.nxzhnyyjy.com`。

| 请求 | 实际响应 |
| --- | --- |
| `GET /health` | `200 OK`，`Server: nginx`，JSON `{"ok":true,"status":"ok","version":1,"releaseVersion":"0.1.0"}` |
| `GET /ws/v1/control` 和 `GET /ws/v1/bulk`，分别带合法格式的 HTTP/1.1 WebSocket Upgrade 头，无票据 | 两次均为 `401 Unauthorized`，`Server: nginx`，`Connection: keep-alive`，`Transfer-Encoding: chunked`，空正文，curl TLS 验证码 0 |
| 相同两条 Upgrade 请求直达隔离 Coordinator，无票据 | 两次均返回 `HTTP/1.1 401 Unauthorized\r\n\r\n` |
| 对公网 control 路径发普通 GET，无 Upgrade，07:51:19 UTC | `401`，`Content-Type: application/json`，65 字节，`UNAUTHORIZED / 缺少设备凭证` |

普通 GET 与 Upgrade 在公网返回了两种不同响应，符合冻结版的普通 HTTP 鉴权和 WS 票据鉴权两条代码路径。此次检查没有公网有效票据，公网 `101`、双向加密帧转发、空闲超时和现场 Linux 所经路径仍待现场记录。控制通道承载发现，bulk 用于大文件。示例 nginx 配置单独给两条 WS 路由设 HTTP/1.1 Upgrade 和 3600 秒读写超时，实际网关配置未知。 [握手处理](../../dist/local-1.0.0-20261126.221609/project/packages/coordinator/src/server.ts#L515) · [网关示例](../../dist/local-1.0.0-20261126.221609/project/packages/coordinator/deploy/nginx.conf.example#L44)

## 构建与发现链路

按 `dist/local-1.0.0-20261126.221609/source-files.sha256` 验过安装构建的 15 个相关文件，包括 UI、Agent、多机、Coordinator 及 E2E。包内多机 manager 与冻结源码同散列。Linux 包和 macOS 包的 Agent 源码相同，桌面字节码相同。本次运行的是 Linux 成品 Agent 和随包 Node。测试 Coordinator 用冻结源码，本地归档 `0.1.0` 的 `server.ts`、`leases.ts`、`auth.ts` 与之逐字节一致。公网 `/health` 只提供版本字符串。 [两平台构建对照](../../dist/macos-1.0.0-20261126.221609/report.md)

1. 原机 `bot.promote` 检查登录、控制通道已连接、Bot 在本机且无未结束工作，先注册新 `bot-UUID` 的 `ownerEpoch=1, placement=active` 租约，再复制本地 Bot、替换旧 ID、封存旧工作区并记录本机归属，最后请求目录刷新、发快照及 `ack`。弹窗提交后即关闭。租约注册和本地复制分步完成，单见租约或弹窗关闭都不足以确认完成。 [升级命令](../../dist/local-1.0.0-20261126.221609/project/packages/agent/src/multihost/manager.ts#L1206) · [本机复制](../../dist/local-1.0.0-20261126.221609/project/packages/agent/src/runtime/app.ts#L4154) · [弹窗提交](../../dist/local-1.0.0-20261126.221609/project/apps/desktop/ui/features/sidebar/MigrateBotDialog.tsx#L71)
2. 控制通道打开时服务端标设备在线，发送并广播同账号 `directory.state{devices,leases}`，租约注册也触发广播。接收端从目录取得主机身份、公钥、在线位和归属。初次发现、重连对账、目录显示有遗漏的租约时，请求 `snapshot.sync.req`；源端在 Bot 列表变化时也主动推送。发布视图只选 `migratable=true`，新 Bot 的名字和列表来自宿主快照。 [目录](../../dist/local-1.0.0-20261126.221609/project/packages/coordinator/src/server.ts#L548) · [拉取条件](../../dist/local-1.0.0-20261126.221609/project/packages/agent/src/multihost/manager.ts#L388) · [构建与推送](../../dist/local-1.0.0-20261126.221609/project/packages/agent/src/multihost/manager.ts#L2529)
3. `snapshot.sync.res` 在 control 上单帧加密传送。Coordinator 只向同账号未撤销设备的已打开控制连接转发。接收端要求发送方在其设备目录中，验证账号、收发 host、签名、解密、时间窗（默认五分钟）和防重放。未识别发送方或信封校验失败会静默丢弃。拉取 RPC 超时为八秒，发现回调吞掉错误；心跳本身不重拉快照。控制帧上限 256 KiB，包括加密及序列化开销。若真实关闭码为 `1009`，应查发送侧快照封装字节数。 [接收信封](../../dist/local-1.0.0-20261126.221609/project/packages/agent/src/multihost/relay-client.ts#L278) · [快照请求](../../dist/local-1.0.0-20261126.221609/project/packages/agent/src/multihost/manager.ts#L2513) · [控制帧上限](../../dist/local-1.0.0-20261126.221609/project/packages/coordinator/src/server.ts#L185)
4. 接受快照后按宿主保存 `peerViews` 和缓存。合并时遍历目录中非本机且未撤销的宿主，要求 Bot 可迁移、未 `archived_out`、ID 尚未出现，已知租约的宿主与发送主机一致；未知租约本身不阻挡显示。有缓存时可显示 `remote_offline`。远端设备 `botCount` 在这些过滤之前统计。侧栏以最终 `snapshot.bots` 为源，按置顶、普通、已隐藏分组。 [合并与计数](../../dist/local-1.0.0-20261126.221609/project/packages/agent/src/multihost/manager.ts#L2762) · [侧栏分组](../../dist/local-1.0.0-20261126.221609/project/apps/desktop/ui/state/bots.ts#L226)

## 时间顺序与复现

Bubblewrap 私有网络，独立临时 Coordinator、两个独立数据目录及 hostGuard，本地模型替身。没有挂载用户桌面或实际数据目录。每个用例通过公开 `account.login`、`bot.promote` 命令进入功能，在 Agent 输出到 UI 的合并快照处验收。用例中的连接关闭是主动制造的测试条件。跨版本用 08:05 测试归档 `5a5aae7ca564e075` 的 Agent 源码以及成品依赖，代表该源码组合。未运行两台真实平台的前端。[探针](probe.mjs) · [全部时间线](timing.jsonl)

| 场景 | 观测 |
| --- | --- |
| 接收端先连，双方在线后升级 | 源租约已 active 时接收端仍短暂 0 个，约 5 ms 后新 UUID 进入接收端 `remote_online`。拥有缓存后再断开，接收端看到 `离线 · 1 个`，Bot 仍在列表；重连回在线。 |
| 源端先升级，接收端随后首次连接 | 首次快照可见新 UUID。 |
| 接收端恰在源端升级时断线 | 99 ms 接收端账号断开，自身 `在线 · 7 个`，远端 `离线 · 0 个`，源端账号持续连接；102 ms 原机升级完成、租约 active；456 ms 接收端重连，现 `在线 · 1 个` 和新 UUID。 |
| 早期源端搭配发布版接收端，及反向组合 | 两种组合在小快照、双方在线条件下都收到新 UUID。 |
| 同一接收端 RelayClient 并发连接 | 主动发起两次连接后服务端有两个相同 host 的控制 socket；关闭旧 socket 后仍有一个 OPEN，服务端目录仍在线，但客户端已清除当前心跳定时器。服务端只有最后一条关闭才标记离线；转发按插入顺序选第一条 OPEN。该探针验证并存时的具体竞争，未在正常单连接测试中自发触发，也未观察到网关空闲断开。 |

当前心跳每 15 秒发一次应用层 ping，服务器回 pong。客户端在一般已建立的连接关闭后，按 350 ms 起、最高 8 秒退避重试，成功打开即重置。普通关闭会清空已同步集合、使 RPC 失败并重发本地合并快照；`account.lastError` 可能为空。与长连接有关的网关判断需要真实 `101` 后的连接时长和关闭方。 [客户端连接与心跳](../../dist/local-1.0.0-20261126.221609/project/packages/agent/src/multihost/relay-client.ts#L161) · [断开处理](../../dist/local-1.0.0-20261126.221609/project/packages/agent/src/multihost/manager.ts#L372) · [服务端选取连接](../../dist/local-1.0.0-20261126.221609/project/packages/coordinator/src/server.ts#L674)

## 既有多机测试的边界

早期 GTK 双实例报告有远端聊天、升级弹窗，以及迁移后源端保留远端入口的截图。该测试使用较早源码；截图序列也未独立断言当次升级的新 UUID 在迁移前实时进入接收端。成品的原生 `multi-machine` 场景只验收不可达地址的登录失败反馈；成品包的故障矩阵跑过晋升及迁移。 [早期 GTK 验收](../../test/multi-machine/2026-11-26/074453-multi-machine-mvp/report.md#L88) · [成品验收](../../dist/macos-1.0.0-20261126.221609/report.md)

本次使用成品 Agent 重跑冻结版 E2E 第一条用例，观察而不修改原测试断言。约 15 秒后在 `dm:b-pad` 本机回复处超时，退出码 1。B 仍 connected，本地账本有 1 条 Bot 回复，`thread.delta` 有同一线程 1 条不同 ID 的 Bot 回复，最后一份完整 `snapshot` 有 0 条。断言只查看最后一份完整快照。此处尚未创建后面用于浏览的 `bot-alpha`，其后的远端浏览和迁移断言在该次运行均未执行。 [原断言](../../dist/local-1.0.0-20261126.221609/project/packages/coordinator/tests/e2e-multihost.test.ts#L188) · [观察器](observe-e2e.mjs) · [复跑日志](e2e-observed.log)

## 最少现场信息

- 先取一次翻转前后的同一时段。两端各记完整构建号、时间及「账号与多机同步」整行（包括中继状态）；Linux 再记 Mac 行的在线状态、Bot 数。账号和设备可用稳定别名。若仅 Linux 账号卡翻转而 Mac 账号卡持续已连接，优先定位 Linux 到 Coordinator 的 control；若 Linux 账号持续已连接而 Mac 行翻转，再看源端 control 和目录事件。
- 对该时段，只需已有的脱敏网关/Coordinator 记录里 Linux `/api/v1/ws-ticket` 和 `/ws/v1/control` 的时间、HTTP/上游状态、连接持续时间、已有的关闭码/原因，以及同一匿名 host 的同时连接数（若有）。移除整个查询串、Authorization 和账号内容。持续无法拿到 `101` 查票据与转发；反复 `101` 后定时关闭查关闭方、心跳及 idle；两条连接重叠再查旧连接的关闭时序。普通 nginx access log 未必含 WS 关闭码。
- 如果两端账号在一个完整同步窗口内持续已连接而仍为 0，再比同一目标的几项元数据。源端的新 UUID（可映射成 X）、`migratable`、`homeHostId`、`ownerEpoch`、`placement`，以及相同 X 的租约归属。Linux 端取 Mac 行 `snapshotPending`/`botCount`，快照中是否收到 X、最终 `bots` 是否含 X 及 `hidden`。若有现成日志，只取 `snapshot.sync.req/res` 的方向、时间、字节数。缺这组数据时，无法从 UI 的零计数单独区分未收、收空或收到的快照不含目标。已知租约冲突、归档或重复 ID 会发生在计数之后，隐藏分组更晚。无需聊天正文、票据或密钥。
