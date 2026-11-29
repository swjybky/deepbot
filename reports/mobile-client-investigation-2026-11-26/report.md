# DeepBot 统一 NSH 0.4.0 手机端（Android 优先）详细设计与隔离验证报告

- **调研日期**：2026-11-26
- **目标版本与形态**：与 PC 端同属 DeepBot 仓库、分别开发与打包、**统一采用 NSH 0.4.0（QuickJS + 原生视图引擎）框架**，首期交付**可独立安装 Android APK**（`apps/mobile`）。
- **硬边界声明**：
  1. **架构锁定**：正式移除 HTTPS 网页/PWA/添加到主屏幕/Caddy 静态网页/WebView 壳，以及 Kotlin + Jetpack Compose、React Native/Expo、Flutter 等非 NSH 产品备选方案；PC（`apps/desktop`）与手机端（`apps/mobile`）统一使用 NSH TSX，仅以桌面/移动各自入口、独立布局与最小 NSH 原生桥区分平台差异。
  2. **零本地执行铁律**：手机端完全不在本机运行 Bot（无 Node Sidecar、Pi Durable、SQLite 权威账本、模型/Agent/例行/执行器、MCP/T3/ACP 或工作区，不存任何模型/连接器 API Key）。
  3. **服务端强制授权边界（已吸纳上轮验收返工）**：设备角色 `role`（`host` | `client`）与权限作用域 `scopes` 完全由协调服务端授权流程签发并绑定设备凭证，**严禁由登录入参选择，严禁仅凭 HTTP `User-Agent` 或 `platform` 推断物理设备**；普通账号口令登录新 `deviceId` 一律仅发 `role: "client"`（`scopes: ["viewer:read"]`），显式请求 `host` 必拒 `403 HOST_ENROLLMENT_REQUIRED`；新 `host` 必须走受信任独立登记流程（VPS 一次性 CLI bootstrap token 或已有可信 `host` 签发审批码）。
  4. **首版范围与可选拆分**：首版默认严格只读浏览（Bot 目录、在线状态、近期 40 条、历史分页、按需图片、事项与产物预览、只读待确认卡片）；发消息、派工、取消/改派、审批回复、零明文通知唤醒与已读跨端同步单列为默认关闭的可选演进能力。
- **范围说明**：本轮严格保持调研设计 + `/tmp` 隔离合成与本地工具链验证，**未修改任何产品代码、未变更部署或账号、未操作真实手机，也未改动桌面并发线程文件**；所有实验证据见 [`probe.mjs`](file:///home/swj/project/deepbot/reports/mobile-client-investigation-2026-11-26/probe.mjs)、[`synthetic-evidence.json`](file:///home/swj/project/deepbot/reports/mobile-client-investigation-2026-11-26/synthetic-evidence.json) 与 [`t3-mobile-evidence.json`](file:///home/swj/project/deepbot/reports/mobile-client-investigation-2026-11-26/t3-mobile-evidence.json)。

---

## §1 结论摘要与实测/待验证总览

| 维度 | 核心设计结论 | 验证状态 |
|---|---|---|
| **统一框架与交付形态** | 同仓双端统一 **NSH 0.4.0** TSX：`apps/desktop` 与 `apps/mobile` 独立入口、独立构建打包；Android 首版通过 `nsh package --target android` 可快速产出开发验证 APK，**生产版通过嵌有 `nsh.aar` `NshView` 的轻量薄壳 `apps/mobile/android-host` 提供硬件 Keystore、无备份安全缓存与切网监听桥**（UI 与业务逻辑仍 100% 运行于 NSH QuickJS）。 | **已实测**：`nsh package --target android` 生成并签出 ARM64 APK（`37,220,957 B`）；`nsh.aar` Java 桥接接口经 `javap` 核查；**待验证**：Gradle 编译薄壳工程及真机运行。 |
| **同账号登录与授权隔离** | Coordinator 双端复用；普通账号口令登录（即使新 `deviceId` 省略 `role` 或伪造桌面 UA/`platform`）仅得 `client`；请求 `host` 必拒；新 `host` 须一次性 bootstrap token 或可信 `host` 审批；宿主端解密网关再按白名单拦截非只读命令与 `migrate.*`。 | **已实测**（探针 H1）：6 类只读放行，16 类写/执行/配置/`file` 图片与全量 `migrate.*` 全部拒绝，主机账本 0 变动。 |
| **端到端加密与传输复用** | 直接复用现有 Caddy HTTPS + Coordinator `/ws/v1/control`、`/ws/v1/bulk`（30s `?ticket=` 免握手头限制）与 `crypto.ts` E2EE 信封格式；NSH QuickJS `crypto.subtle` 原生支持 `Ed25519`、`X25519`、`HKDF-SHA256`、`AES-256-GCM`、`SHA-256`。 | **已实测**（探针 H2）：Linux `nsh test` QuickJS 与 Node [`crypto.ts`](file:///home/swj/project/deepbot/packages/agent/src/multihost/crypto.ts) 双向 JSON 信封与 `['D','B',1]` 二进制分块全量互通；**待验证**：Android 真机 ARM64 `libnsh.so` + Keystore 硬件 KEK。 |
| **轻量化与离线重路由** | L1 目录 + L2 近期 40 条 + L3 游标分页，剥离密钥与宿主机绝对路径；宿主离线可读 AES-GCM 本地加密缓存并横幅提示只读缓存；Bot 迁移切主（`ownerEpoch + 1`）后目录更新自动重加密切流至新宿主。 | **已实测**（探针 H3/H4）：L1 缩减 `95.3%`（`606 B` vs `12,821 B`）、L2 缩减 `31.8%`（`8,743 B`）、敏感字段泄漏 `0`。 |
| **Android ABI / 16 KB / 签名** | `nsh 0.4.0` 预置原生库为 `arm64-v8a`/`armeabi-v7a`/`x86_64`，`minSdk=28`（Android 9+）、`targetSdk=35`，`extractNativeLibs=false`、`enableOnBackInvokedCallback=true`，`libnsh.so` 4 个 ELF `LOAD` 段全 `0x4000`（16 KB）对齐且通过 `zipalign -P 16`。 | **已实测**（探针 H5）：`aapt2`、`apksigner`、`zipalign -P 16`、`readelf` 全部通过；同时实测暴露 `nsh package` 仅签 v3（`v2=false`）且缺 `allowBackup="false"`；**待验证**：真机/AVD `adb install`、Doze 断网实测。 |

> **关键边界说明**：本机未连 Android 真机（`adb devices` 为空）、无本地 AVD 且 T3 `device_list` 未开启设备中心；同时仓库正在由桌面并发线程开发多机宿主功能，本轮零产品源码修改，故未运行仓库级 `pnpm --silent verify check`。上述实测均在 `/tmp`（`os.tmpdir()`）与独立进程下完成，**不得**将 Linux `nsh test` 或静态签名校验等同于真机运行通过。

---

## §2 同仓目录、依赖与现有源码复用映射

### 2.1 目标仓库结构与包依赖流向

按照「同仓、统一 NSH、两端独立开发与打包」原则，后续工程落地采用 **共享纯 TS 核心包 + 共享 NSH UI Kit + 桌面/移动双独立入口**：

```mermaid
flowchart TB
  AGENT["packages/agent (仅纯 TS 协议子集)<br/>protocol.ts / wire.ts / wire-values.ts / defaults.ts / multihost/types.ts"]
  CORE["packages/client-core (新建纯 TS，兼容 QuickJS+Node)<br/>ClientTransport / Coordinator API / WebCrypto E2EE / DBv1 分块 / L1-L2-L3 投影与窗口状态"]
  UIKIT["packages/ui-kit (新建纯 NSH TSX 设计系统)<br/>tokens / theme.json / BotAvatar / MarkdownText / ActivityCard / ChoiceCard / List 原子"]
  DESK["apps/desktop (独立入口与打包)<br/>App.tsx + nsh.json(rust='.') + Sidecar(src/lib.rs)<br/>三栏 AppShell + nsh/desktop(Window/Menu/titleBar) + Writer/Composer"]
  MOB["apps/mobile (独立入口与打包)<br/>App.tsx + nsh.json(无 rust) + 单栏 MobileShell(NavStack + TabBar + BackHandler)<br/>+ 轻量 Android Host (apps/mobile/android-host 嵌 nsh.aar 仅补 Keystore/缓存/网络桥)"]

  AGENT -->|"仅 import 类型与纯常量/校验"| CORE
  CORE --> DESK
  CORE --> MOB
  UIKIT --> DESK
  UIKIT --> MOB
```

目标目录规范如下（注意：**仅**列出规划布局，本轮未创建或修改下列目录）：

- `packages/agent/`（现有：权威服务端、Pi Durable、SQLite、Sidecar、多机宿主 `MultiHostManager`；**禁止** `apps/mobile` 与 `packages/client-core` 引入 `packages/agent/src/{runtime,storage,policy,multihost/manager.ts,multihost/crypto.ts}` 任何 `node:*` 模块）
- `packages/client-core/`（新建共享纯 TS 包，配置 `nsh` + Node 双测试兼容）：
  - `src/transport.ts`（抽象 `ClientTransport` + 命令-响应/重放/重连核心状态机，取代仅桌面绑定的耦合）
  - `src/coordinator-http.ts`（`fetch` 对接 `/api/v1/auth/login`、`/api/v1/ws-ticket`、`/api/v1/devices`、`/api/v1/leases`、`/api/v1/devices/:id/revoke`）
  - `src/e2ee-webcrypto.ts`（基于 `crypto.subtle` 实现与 `packages/agent/src/multihost/crypto.ts` 字节级兼容的 JSON 信封加解密、Ed25519 签名验签、`['D','B',1]` 二进制分块解析、`ReplayGuard`）
  - `src/relay-transport.ts`（基于 NSH `websocket` + `ws-ticket` 的双通道 `/ws/v1/control` & `/ws/v1/bulk` 连接与断线重连实现）
  - `src/state/{history-window.ts,projection-types.ts,unread-model.ts,image-lru.ts}`
- `packages/ui-kit/`（新建跨端无桌面专属依赖的 NSH TSX 设计系统）：
  - `theme.json`（与桌面一致的设计 token）、`theme/{avatar.ts,icons.ts}`、`components/*`（25+ 跨端基础组件）
- `apps/desktop/`（保持现状：[`App.tsx`](file:///home/swj/project/deepbot/apps/desktop/App.tsx)、[`nsh.json`](file:///home/swj/project/deepbot/apps/desktop/nsh.json)、[`src/lib.rs`](file:///home/swj/project/deepbot/apps/desktop/src/lib.rs)、[`ui/AppShell.tsx`](file:///home/swj/project/deepbot/apps/desktop/ui/AppShell.tsx)）
- `apps/mobile/`（新建独立 NSH TSX 应用，无 `"rust"` 字段）：
  - `nsh.json`（含 `capabilities.network.hosts`、`capabilities.host`、`capabilities.clipboard`、`capabilities.openUrl`、`capabilities.statusBar`）
  - `App.tsx` + `ui/MobileShell.tsx` + `ui/screens/{LoginScreen,BotListScreen,ChatScreen,WorkDetailScreen,ArtifactPreviewScreen,DeviceSecurityScreen}.tsx`
  - `ui/bridge/native-vault.ts`（封装对 `host.call("keystore.*", ...)`、`host.call("cache.*", ...)`、`host.on("network.changed", ...)` 的安全调用与降级）
  - `android-host/`（轻量 Gradle 工程引入 `~/.nsh/embed/android/nsh.aar`，仅含 `MainActivity.kt`、`KeystoreBridge.kt`、`CacheBridge.kt`、`NetworkMonitor.kt`、`AndroidManifest.xml` 与 `data_extraction_rules.xml`，零原生业务 UI）

### 2.2 现有源码逐模块对照与复用清单

通过代码与导入审计实测：[`apps/desktop/ui/components/`](file:///home/swj/project/deepbot/apps/desktop/ui/components/index.ts) 下 29 个组件文件 **0 个**引入 `nsh/desktop`、`deepbot/native` 或 `packages/agent`；全桌面端仅 4 个文件依赖 `nsh/desktop`、仅 1 个文件依赖 `deepbot/native`。逐模块划分如下：

| 模块分类 | 现有源码文件路径 | 与移动端关系 | 具体处理方式与原因 |
|---|---|---|---|
| **纯协议契约与默认值** | [`packages/agent/src/protocol.ts`](file:///home/swj/project/deepbot/packages/agent/src/protocol.ts)、[`wire.ts`](file:///home/swj/project/deepbot/packages/agent/src/wire.ts)、[`wire-values.ts`](file:///home/swj/project/deepbot/packages/agent/src/wire-values.ts)、[`defaults.ts`](file:///home/swj/project/deepbot/packages/agent/src/defaults.ts) | **直接复用** | 零 `node:*` 依赖；直接向移动 TSX 导出 `CHAT_RECENT_WINDOW=40`、`CHAT_HISTORY_PAGE_SIZE=40`、`isAgentMessage`、类型守卫、30 个 `Command` 类型与校验逻辑。 |
| **多机线格式与加密规范** | [`packages/agent/src/multihost/types.ts`](file:///home/swj/project/deepbot/packages/agent/src/multihost/types.ts) | **直接复用**（扩充 `ClientDeviceRole` 等投影类型） | `EncryptedEnvelope`、`BulkFrameHeader`、`ControlPacket` 结构体纯类型定义直接复用。 |
| **Node E2EE 实现** | [`packages/agent/src/multihost/crypto.ts`](file:///home/swj/project/deepbot/packages/agent/src/multihost/crypto.ts) | **协议复用 / WebCrypto 适配实现** | 原文件依赖 `node:crypto`，NSH QuickJS 运行时无完整 `node:crypto` 非对称原语；将其 `buildAad` / `transcriptDigest` / `['D','B',1]` 逻辑移植到 `packages/client-core/src/e2ee-webcrypto.ts`（桌面远端模式后续也可共享）。 |
| **Agent/Host 运行与存储层** | `packages/agent/src/{runtime,storage,policy}/**`、`multihost/{manager.ts,bundle.ts,identity.ts,relay-client.ts}`、`apps/desktop/src/lib.rs` | **仅桌面与宿主保留（手机严禁引入）** | 依赖 Node SQLite、本机文件系统、`ws` 与 Sidecar；手机端零执行、零迁移导出、零本地持久化账本。 |
| **传输与命令通道** | [`apps/desktop/ui/services/agent.ts`](file:///home/swj/project/deepbot/apps/desktop/ui/services/agent.ts) | **抽取适配** | `sendCommand` / `pendingRequests` 超时关联 / `readMessageHistory` / `readMessageImage` / `readArtifactPreview` 抽取为双端共享 `RpcClient`；`preferFileImages` 仅桌面端设为 `platform.os !== "web"`，移动端固定走 `delivery: "data"` 或 `/ws/v1/bulk`。 |
| **历史窗口与未读计算** | [`apps/desktop/ui/state/history.ts`](file:///home/swj/project/deepbot/apps/desktop/ui/state/history.ts)、[`unread.ts`](file:///home/swj/project/deepbot/apps/desktop/ui/state/unread.ts)、[`feedback.ts`](file:///home/swj/project/deepbot/apps/desktop/ui/state/feedback.ts)、[`types.ts`](file:///home/swj/project/deepbot/apps/desktop/ui/state/types.ts)、[`routine-time.ts`](file:///home/swj/project/deepbot/apps/desktop/ui/state/routine-time.ts) | **抽取适配** | `reconcileHistorySnapshot` 短断线保留旧分页 vs 长断线清空重置窗口、`mergeMessages` 去重排序、`ToastManager` 提示队列均为纯 NSH/TS 逻辑，可直接抽入 `packages/client-core` 供双端共享。 |
| **图片队列与缓存** | [`apps/desktop/ui/state/chat-images.ts`](file:///home/swj/project/deepbot/apps/desktop/ui/state/chat-images.ts) | **抽取适配 + 磁盘桥接扩展** | 内存 LRU（`MAX_CACHE_ITEMS=256`, `24 MiB`, 4 并发优先级队列）抽到共享层；移动端在 `loadChatImage` 下层挂接 `noBackupFilesDir` AES-GCM 磁盘缓存（100–200 MiB LRU）。 |
| **运行时全局状态** | [`apps/desktop/ui/state/runtime.ts`](file:///home/swj/project/deepbot/apps/desktop/ui/state/runtime.ts)、[`bots.ts`](file:///home/swj/project/deepbot/apps/desktop/ui/state/bots.ts)、[`ui.ts`](file:///home/swj/project/deepbot/apps/desktop/ui/state/ui.ts)、[`local-json.ts`](file:///home/swj/project/deepbot/apps/desktop/ui/state/local-json.ts)、[`preferences.ts`](file:///home/swj/project/deepbot/apps/desktop/ui/state/preferences.ts)、[`t3-thread.ts`](file:///home/swj/project/deepbot/apps/desktop/ui/state/t3-thread.ts) | **抽取适配 / 移动端独立实现** | 桌面 `runtime.ts` 持有完整 `Snapshot`（含 `modelConfigs`/`connectors`）及桌面编辑命令；移动端新建轻量化 `mobile-runtime.ts`（多宿主目录 + Bot 租约映射 + 按 Bot `L2Projection` + 离线加密缓存状态），`bots.ts` 消息投影与分组排序可抽纯函数复用。 |
| **主题与通用 UI 原子** | [`apps/desktop/theme.json`](file:///home/swj/project/deepbot/apps/desktop/theme.json)、`apps/desktop/ui/theme/{avatar.ts,icons.ts}`、通用组件 25 个（`ActivityCard`、`AutoField`、`BotAvatar`、`Button`、`ChoiceCard`、`DisclosureRow`、`FeedbackHost`、`FloatingHeader`、`FormField`、`Icon`、`IconButton`、`List`、`MarkdownText`、`Modal`、`MultiSelectField`、`Nav`、`Pressable`、`PulsingDots`、`SegmentedTabs`、`SelectField`、`Switch`、`TextField`、`ThinkingIndicator`、`TileCard`、`UserAvatar`） | **直接复用（抽入 `packages/ui-kit`）** | 实测全部零 `nsh/desktop` 依赖；[`MarkdownText.tsx`](file:///home/swj/project/deepbot/apps/desktop/ui/components/MarkdownText.tsx) 基于跨端 `nsh/base` `TextView`，`BotAvatar` 与 `Icon` 基于跨端 `Canvas` + `Path2D`，两端视觉零漂移。 |
| **桌面专有组件** | `ResizableColumns.tsx`、`DragSource.tsx`、`T3ThreadButtons.tsx`、`MessageInput.tsx` | **仅桌面保留** | 三栏可调宽度、桌面拖拽置顶、T3 桌面唤醒及富编辑框不在移动端首版（只读）启用；P1 可选发消息再单做移动单栏输入栏。 |
| **入口与功能页** | [`apps/desktop/App.tsx`](file:///home/swj/project/deepbot/apps/desktop/App.tsx)、[`AppShell.tsx`](file:///home/swj/project/deepbot/apps/desktop/ui/AppShell.tsx)、[`Sidebar.tsx`](file:///home/swj/project/deepbot/apps/desktop/ui/features/sidebar/Sidebar.tsx)、[`ChatPane.tsx`](file:///home/swj/project/deepbot/apps/desktop/ui/features/chat/ChatPane.tsx) | **移动端独立实现** | 桌面使用 `Window` / `titleBar` / `Menu`（右键菜单）；移动端改用 `NavStack` + `TabBar` + `BackHandler` + `<List>`，去除右键菜单和编辑控件。 |
| **消息卡片与详情页** | [`MessageBubble.tsx`](file:///home/swj/project/deepbot/apps/desktop/ui/features/chat/MessageBubble.tsx)、`MessageImage.tsx`、[`AttentionCard.tsx`](file:///home/swj/project/deepbot/apps/desktop/ui/features/chat/AttentionCard.tsx)、[`BotInfoPanel.tsx`](file:///home/swj/project/deepbot/apps/desktop/ui/features/bot-info/BotInfoPanel.tsx)、[`WorkDetail.tsx`](file:///home/swj/project/deepbot/apps/desktop/ui/features/bot-info/WorkDetail.tsx)、[`ArtifactCard.tsx`](file:///home/swj/project/deepbot/apps/desktop/ui/features/bot-info/ArtifactCard.tsx)、`LibraryPreviewDialog.tsx` | **抽取适配 / 裁剪桌面菜单与写入口** | `MessageBubble.tsx` 去掉 `import { Menu } from "nsh/desktop"` 改为长按/操作 `Sheet` 仅提供复制与查看链接；`AttentionCard` 首版只读展示状态，禁用回复按钮；`WorkDetail` 隐藏改派与取消控件；`ArtifactCard` 点击入栈或弹页预览。 |
| **桌面创建/配置弹窗** | `features/create-bot/*`、`features/settings/*`（模型/连接器/权限 editor 等） | **仅桌面保留** | 移动端禁止创建/配置 Bot、编辑模型/连接器或更改执行器权限；移动端单独实现 `DeviceSecurityScreen` 与 `LoginScreen`。 |

---

## §3 NSH 0.4.0 Android 启动、导航、返回、前后台、列表与图片实际 API 设计

### 3.1 NSH Android 能力映射清单（严格区分已查证与待验证）

依据本仓库 NSH 类型定义（[`nsh/index.d.ts`](file:///home/swj/project/deepbot/apps/desktop/.nsh/types/nsh/index.d.ts)、[`nsh/mobile.d.ts`](file:///home/swj/project/deepbot/apps/desktop/.nsh/types/nsh/mobile.d.ts)、[`nsh/base.d.ts`](file:///home/swj/project/deepbot/apps/desktop/.nsh/types/nsh/base.d.ts#L5837-L5986)、[`nsh/types.d.ts`](file:///home/swj/project/deepbot/apps/desktop/.nsh/types/nsh/types.d.ts#L886-L1084)）及本轮 H5 实测打包结果：

| 移动场景 | 选用 NSH 0.4.0 实际 API | 用法与行为设计 | 查证与验证边界 |
|---|---|---|---|
| **应用启动与宿主挂载** | `mount(App)`（`nsh`）<br/>独立打包：`AppActivity`；薄壳集成：`NshView.loadAssetBundle(...)` + `setStorageDirectory(...)` | 纯 TSX 验证版由 `nsh` 默认入口启动；生产安全版由轻量 Android `MainActivity` 先初始化硬件 Keystore & 网络监听器再调用 `NshView.loadAssetBundle("nsh/bundle.nshc")`。通过 `platform.os === "android"` 与 `platform.desktop === false` 分流平台配置。 | **已查证**：`.d.ts` + `javap NshView` + `nsh package` 输出 `bundle.nshc` 与 `AppActivity`；**待验证**：真机首帧冷启动耗时。 |
| **安全区、键盘与主题** | `safeArea()` / `safeAreaInsets()`、`keyboardFrame()`、`windowSize()`、`colorScheme()`、`setColorScheme("system")`（`nsh`） | 根容器避让状态栏与底部手势条（`safeArea()`）；`nsh.json` 设 `appearance: "system"` 跟随 Android 深浅色，通过 `statusBar: { foreground: "auto" }` 动态配合页面顶栏。 | **已查证**：`.d.ts` 声明 + H5 测试编译通过；**待验证**：真机异形屏刘海/全面屏手势条内边距精确像素。 |
| **单栏导航与顶栏** | `createNavStack<MobileRoute>(initial)`、`<NavStack state={stack}>`、`<NavPage title headerLeft headerRight headerStyle popOnBack popOnSwipe>`（`nsh/base`） | 彻底替换桌面 `ResizableColumns` 三栏，采用原生 `NavStack`（声明文档注明 Android 对应原生 Toolbar 与预测返回栈，页面入栈保持 mounted 与状态）。从列表进入 Bot 聊天传 `hidesBottomBarWhenPushed: true` 隐藏底部 TabBar，腾出全屏阅读高度。 | **已查证**：`nsh/base.d.ts#L5837-L5944` + `H5 App.tsx` 通过 QuickJS 字节码编译；**待验证**：Android 原生 Toolbar 样式渲染与入栈动画流畅度。 |
| **底部主 Tab** | `<TabBar items={[{ title, icon }]} selectedIndex onChange hidden />`（`nsh/mobile`） | 在主壳底部分为两个一级 Tab：「Bot 列表」与「设备与安全」，切换 `selectedIndex` 并对应维护双 root 或切页状态；`icon` 从 Android drawable 名称注入。 | **已查证**：`nsh/mobile.d.ts#L5-L25` + `H5 App.tsx` 打包验证；**待验证**：Material 3 NavigationBar 真机高度与 icon drawable 打包合并。 |
| **系统返回键与预测返回** | `BackHandler.on("press", () => boolean)` / `BackHandler.exitApp()`（`nsh/mobile`）；`NavPage.popOnBack` / `onBackPress`；薄壳 `NshView.handleBack()` | Manifest 已自动包含 `android:enableOnBackInvokedCallback="true"`（H5 已实测）。事件拦截优先级：1) 已打开 `<Dialog>`/`<Sheet>` 返回 `true` 先关闭弹窗；2) 二级/三级页面栈 `stack.routes().length > 1` 执行 `stack.pop()` 返回 `true`；3) 一级「设备」Tab 按返回先回「Bot 列表」Tab；4) 根页按默认返回退出或双击退出。若嵌入 `NshView`，`OnBackPressedCallback` 调 `if (!nshView.handleBack()) finish()`。 | **已查证**：`mobile.d.ts#L28-L68` + `AndroidManifest` `enableOnBackInvokedCallback=true` 实测；**待验证**：Android 14/15 真机侧滑预测返回交互。 |
| **弹窗、操作表与只读菜单** | `<Dialog>`、`<Sheet>`、`<Overlay>`（`nsh/base`） | 桌面右键菜单（`Menu` 来自 `nsh/desktop`）移动端不可用：改为消息长按触发跨端 `<Sheet>`，首版仅展示「复制文本」「查看原文」「打开外部链接（已审核 http/https）」，不提供删除/编辑/迁移入口。 | **已查证**：`nsh/base.d.ts#L4405,L5858` 声明；**待验证**：真机底部 Sheet 拖拽阻尼手感。 |
| **前后台切换感知** | `lifecycle()` signal（`"active" | "inactive" | "background"`）（`nsh`）+ 原生 `host.on("network.changed")` 补充 | `effect(() => ...)` 监听到从 `"background"` 切回 `"active"` 时：1) 检查 WSS 存活与心跳过期；2) 触发增量重连或全窗重置补齐；3) 若宿主处于离线索态立即重新校验租约与目录。 | **已查证**：`nsh/index.d.ts#L840` 声明 + `nsh test` 确认 `typeof lifecycle === "function"`；**待验证**：Android Doze 挂起唤醒或系统杀进程重启场景。 |
| **虚拟化列表与聊天上拉分页** | `<List each keyExtractor estimatedItemSize maintainVisibleContentPosition={{ autoscrollToBottomThreshold }} onLoadMoreAtStart loadMoreAtStartThreshold refreshing onRefresh initialScrollIndex ref />`（`nsh`） | **重要架构调整**：桌面 [`ChatPane.tsx`](file:///home/swj/project/deepbot/apps/desktop/ui/features/chat/ChatPane.tsx) 使用全量 `<Scroll>` 渲染消息。移动端为控制内存，聊天主列表必须切换为原生虚拟化回收视图 `<List>`：**非反转布局**配合 `maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 48 }}`（新消息流式到达自动滚底；用户上翻看历史时保持视口位置不变；头部插入历史页不跳动），靠近顶部阈值触发 `onLoadMoreAtStart` 拉取 `message.history` 上一页；Bot 列表启用 `refreshing` / `onRefresh` 下拉手动刷新目录。 | **已查证**：`nsh/index.d.ts#L465-L514`、`types.d.ts#L952-L988` 声明 + H5 `List` 编译通过；**待验证**：真机高速滑动回收复用及 prepend 历史页不闪烁（`RecyclerView` 锚定实测）。 |
| **图片按需渲染与双指缩放** | `<Image src onLoad onError>` + `Image.prefetch` / `Image.getSize`（`nsh`）；`URL.createObjectURL(new Blob([bytes], { type }))` + `URL.revokeObjectURL`（全局标准 Web API）；`<Scroll zoomable minimumZoomScale={1} maximumZoomScale={4} centerContent>` | 聊天流只拉文本与图片元信息（`id, name, mimeType`），占位展示文件名与尺寸；用户点开缩略图或进入视口且符合流控时，优先读 `noBackupFilesDir` 本地解密缓存，未命中再向宿主按需请求图片密文，解码为 `Uint8Array` 后生成 `blob:` URL 给 `<Image>`，弹窗看图嵌套 `<Scroll zoomable>` 支持双指缩放，关闭弹窗即 `revokeObjectURL` 释放内存。 | **已查证**：`nsh/index.d.ts#L191-L196,L435-L439`、`globals.d.ts#L287-L288`、`types.d.ts#L922-L936`；**待验证**：大图快速切换下原生内存峰值与双指缩放顺滑度。 |

### 3.2 最小 Android 界面流程（默认全只读）与可选操作隔离

```mermaid
flowchart LR
  S1["1. 登录与协调地址页<br/>(HTTPS URL + 同账号口令)<br/>明确提示：仅登记为只读客户端"] --> S2["2. Bot 列表页 (L1 Catalog)<br/>Tab1: 置顶/活跃 Bot、所属宿主徽标<br/>(在线 / 宿主离线 / 迁移中)、未读提示<br/>点击进入单个 Bot"]
  S2 --> S3["3. 单栏聊天浏览页 (L2+L3)<br/>近期 40 条 + 上拉 onLoadMoreAtStart<br/>底部：只读状态提示条 (无输入框)<br/>点开图片缩略图看图 / 查看只读待确认卡片"]
  S2 --> S5["5. 设备与安全设置页 (Tab2)<br/>当前 client 凭证与指纹<br/>在线桌面宿主列表、撤销其他手机设备<br/>加密缓存大小与清理 / 退出登录"]
  S3 --> S4["4. Bot 信息与事项产物页<br/>右上角详情入口 -> 基本信息(只读)、<br/>事项进度与验收标准、产物列表与文本/图片预览"]
```

- **可选远程操作独立演进边界（默认关闭、绝不假定已授权）**：
  - **P1 可选（显式授权发送消息）**：仅当用户在受信任桌面宿主为特定已登录 `client` 设备**单独勾选并下发 `chat:send` 作用域**后，服务端与宿主端双层放行 `message.send` / `message.send-images`，聊天底部才由服务端能力信号动态解锁轻型输入框。
  - **P2 可选（审批回复 / 事项干预 / 跨端已读）**：需独立授予 `attention:reply`、`work:control` 或 `unread:sync` scope；默认状态下手机端连 `attention.reply` UI 提交入口都不渲染。
  - **P3 可选（零明文唤醒推送）**：由 FCM（或开源自建 UnifiedPush）仅推送无内容提示 `{ accountId, hostId, botId, hint: "new_activity" }`，唤醒后由 App 自行建立 WSS 拉取 E2EE 信封解密展示，推送通道绝不接触对话明文。

---

## §4 登录、设备授权、目录、重连、历史图片与迁移重路由详细设计

### 4.1 仅客户端角色与服务端强制权限模型（修复上轮 R1 安全缺陷）

**核心安全铁律**：设备 `role`（`host` | `client`）和 `scopes` 是**协调服务端签发并绑定至设备凭证的授权属性**，**绝不是客户端自行声明的参数，也绝不能依据 HTTP `User-Agent` 或 `platform` 猜物理形态**。

| 场景 | 请求入口与凭证验证 | 服务端裁决逻辑与错误码 |
|---|---|---|
| **普通账号口令登录（新 `deviceId`）** | `POST /api/v1/auth/login`（即使请求伪造 `platform: "linux-x64"`、`User-Agent: DeepBot-Desktop/1.0` 并**省略 `role`**） | 若该 `deviceId` 尚未登记且客户端省略 `role` 或传入 `"client"`：**一律只颁发 `role: "client"`、`scopes: ["viewer:read"]`**；若入参显式传 `role: "host"`，直接拒收返回 **`403 HOST_ENROLLMENT_REQUIRED`**（H1 实测已覆盖）。 |
| **既有受信任 `host` 复登** | `POST /api/v1/auth/login`（携带既有 `hostId`/`deviceId` + 本地签名公钥） | 必须校验 `existing.accountId === accountId`、`revokedAt === null` 且 **`existing.signPubKey === input.signPubKey`**（防同号撞 `deviceId` 冒充，不匹配拒 **`403 DEVICE_KEY_MISMATCH`**）；验证通过维持原绑定 `role: "host"`。 |
| **新桌面 `host` 受信任登记** | **独立端点** `POST /api/v1/hosts/enroll` | 二选一凭据才允许创建 `role: "host"`：<br/>1) VPS 管理端 CLI 签发的短时一次性 `bootstrapToken`（用完即作废，重放拒 `ENROLLMENT_TOKEN_CONSUMED`）；<br/>2) 账号下**已有 `role === "host"` 且未撤销的设备**调用 `POST /api/v1/hosts/approvals` 生成一次性 `approvalCode` 并绑定目标机器 `pubKeyFingerprint`（`client` 设备请求签发审批码直接拒 **`403 CLIENT_ROLE_FORBIDDEN`**）。 |
| **运行期越权封锁（双层门禁）** | **第一层 Coordinator HTTP/WSS + 第二层宿主解密后网关** | 1) Coordinator 拒绝 `client` 调用 `/api/v1/leases/register`、主机能力上报、`/api/v1/migrations/{freeze,commit,abort,force-takeover}`（作为源或目标均拒），且迁移候选清单强制仅列 `role = 'host'` 设备；<br/>2) 桌面宿主在 [`manager.ts`](file:///home/swj/project/deepbot/packages/agent/src/multihost/manager.ts#L1453-L1510) 解密控制信封后核查发件 `deviceId` 角色：对 `client` 拒收全部 `migrate.*`、写消息、改配置、建模型与本机文件打开命令（统一返回 `FORBIDDEN_FOR_CLIENT_ROLE`），且对 `message.image` 禁传 `delivery: "file"`。 |

### 4.2 端到端全链路时序与边界规范

```mermaid
sequenceDiagram
  autonumber
  actor U as 用户（Android 手机）
  participant NSH as apps/mobile<br/>NSH TSX + WebCrypto
  participant BRIDGE as nsh.aar 原生桥<br/>Keystore + Cache + Net
  participant COORD as VPS Caddy + Coordinator<br/>(packages/coordinator)
  participant H1 as Host A (Linux Desktop)<br/>MultiHostManager
  participant H2 as Host B (另一台桌面)

  Note over U,BRIDGE: 1. 首次登录与本地凭证保护
  NSH->>NSH: crypto.subtle 生成 Ed25519 + X25519 密钥对
  NSH->>BRIDGE: host.call("keystore.wrap", privKeys+token 前准备)
  NSH->>COORD: POST /api/v1/auth/login (email/pass, deviceId, signPubKey, boxPubKey)
  COORD-->>NSH: { accountId, deviceId, role: "client", scopes: ["viewer:read"], deviceToken }
  NSH->>BRIDGE: host.call("keystore.wrap", { deviceToken, signPrivKey, boxPrivKey, cacheDek })

  Note over NSH,H1: 2. 目录拉取、WSS 订阅与 L1/L2 首屏加载
  NSH->>COORD: GET /api/v1/devices & GET /api/v1/leases (Bearer deviceToken)
  COORD-->>NSH: 仅同 accountId 的 hosts[] 与 bot_leases[]
  NSH->>COORD: POST /api/v1/ws-ticket ({ lane: "control" })
  COORD-->>NSH: { ticket } (30s 一次性)
  NSH->>COORD: WSS connect /ws/v1/control?ticket=...
  NSH->>H1: E2EE control envelope ("projection.catalog" / "projection.bot", afterSeq)
  H1->>H1: 核查 sender.role === "client" + scope 允许 + 脱敏宿主机绝对路径
  H1-->>NSH: E2EE L1 目录 (95.3% 瘦身) + 目标 Bot L2 近期 40 条 + 事项/待确认卡片
  NSH->>BRIDGE: host.call("cache.write", AES-GCM(encrypted L1/L2 snapshot))

  Note over NSH,H1: 3. 上拉历史分页与按需看图
  U->>NSH: 滑至顶部 (onLoadMoreAtStart)
  NSH->>H1: E2EE command.fwd { type: "message.history", threadId, beforeMessageId, limit: 40 }
  H1-->>NSH: message.history.loaded (messages[], hasMore, nextCursor)
  U->>NSH: 点击缩略图查看原图
  NSH->>BRIDGE: cache.read(imageId) -> 未命中再经 E2EE 拉取 message.image (data) 或 /ws/v1/bulk ['D','B',1] 分块

  Note over H1,H2: 4. 宿主离线 & Bot 迁移无缝重路由
  H1-->>COORD: POST /api/v1/migrations/freeze (bot-alpha -> host-b, epoch=1)
  COORD-->>NSH: WSS directory/lease push: placement="migrating_out" (UI 标示迁移中)
  H2-->>COORD: POST /api/v1/migrations/commit (homeHostId="host-b", ownerEpoch=2)
  COORD-->>NSH: WSS lease push: { botId, homeHostId: "host-b", ownerEpoch: 2, placement: "active" }
  NSH->>H2: 自动改用 host-b 的 boxPubKey 封装 E2EE projection.bot 请求（不重启 App）

  Note over U,H1: 5. 前后台切网与设备撤销
  BRIDGE-->>NSH: host.on("network.changed") / lifecycle() === "active"
  NSH->>COORD: 重新换取 ws-ticket 并重连 /ws/v1/control
  alt 后台短断线（新近期 40 条与旧 40 条仍有重叠）
    NSH->>H1: 按 seq 增量补齐，保留已翻看的历史分页
  else 长断线（对话推进超 40 条无重叠）
    NSH->>NSH: 清空陈旧 olderMessages 缓存并重置为最新 40 条窗口（防消息断层）
  end
```

### 4.3 离线降级、换机撤销、账号隔离与流量缓存策略

1. **宿主离线降级**：当目标 Bot 归属宿主不在线，Coordinator 对路由/直连返回 `HOST_OFFLINE`（或在目录广播 `online: false`）。手机端自动解除解密自存的 `cacheDek`，读取本地 AES-256-GCM 加密的 L1/L2 缓存展示近期 40 条及事项快照，顶部显示固定横幅「**宿主离线 · 当前仅显示本地加密缓存（最后同步时间）**」；上拉历史分页、未缓存大图与产物原文明确提示「需桌面宿主在线」。
2. **换机与远程撤销**：用户换新手机生成新 `deviceId` 与密钥对登录。可在桌面端或任意已登录终端「设备管理」调用 `POST /api/v1/devices/:id/revoke`。Coordinator 严格校验 `caller.accountId === target.accountId` 后立即写入 `revoked_at`、废弃名下所有 `device_sessions` 与 `ws-ticket` 并主动断开其 WSS；宿主收到撤销广播后把该 `deviceId` 拉入拒收列表（哪怕拿着未过期信封重放也拒绝）。
3. **账号严格隔离**：`accountId` 贯穿 `devices`、`device_sessions`、`bot_leases`、WSS 转发校验以及 E2EE 信封 AAD 明文认证段（`acc=<accountId>`）；跨账号尝试路由或伪造 `accountId` 分别在 Coordinator（`ACCOUNT_ISOLATION_DENIED`）和宿主解密 `ReplayGuard` 两级阻断。
4. **投影瘦身、路径脱敏与流量缓存边界**：
   - 基于探针 H3 对实时 `DeepBotApp` 的实测基准：全量桌面快照为 **`12,821 B`**，剥离 `modelConfigs`（含 `apiKeyEnv`/`hasApiKey`）、`connectors`（含 `useCodexAuth`）、`settings`、宿主机绝对路径（`workspace`、`folders`、`sharedFolder`、`connectedFolders`、`work.cwd`）后：
     - **L1 Bot 目录投影**仅 **`606 B`**（减少 **`95.3%`**）；
     - **L2 单 Bot 近期 40 条 + 事项/产物元信息投影**为 **`8,743 B`**（减少 **`31.8%`**，且不含归档历史与大图字节）；
     - **L3 单页历史消息（`limit=40`）** 实测 **`4,021 B`**；
     - **传输编码选型**：当单图或文本附件通过 JSON `data:` URL 返回时，Base64 编码带来稳定 **`+33.3%`** 膨胀（实测 1 MiB 原始二进制膨胀为 `1,398,104 B`，`70 B` PNG DataURL 为 `118 B`）；故小图缩略图与首期 PoC 可走 E2EE JSON `delivery: "data"`，大图（>256 KiB）与图库二期全面切到 [`server.ts`](file:///home/swj/project/deepbot/packages/coordinator/src/server.ts#L16-L20) 已实现的 `/ws/v1/bulk` 二进制分块帧（`['D','B',1]`，单帧上限 8 MiB、2 MiB 高水位流控）。
   - **本地磁盘缓存上限与清退**：仅缓存文本投影与按需已浏览图片，设 LRU 总上限 **150 MiB**（位于仅应用私有的 `noBackupFilesDir`，内容已由 Keystore 保护的 `cacheDek` 做 AES-256-GCM 加密）；用户点「退出登录」时同步销毁 Android Keystore 主密钥别名 + 擦除全部加密缓存文件与 `Storage`。

---

## §5 Keystore、加密、WSS 能力核查、最小原生桥与 NSH 工具链依赖

### 5.1 NSH 0.4.0 现成能力 vs 缺口与最小桥接定义

| 能力域 | NSH 0.4.0 现成可用接口（经实测/查证） | 实测缺口与坑点 | 最小解决与桥接方案（严守 NSH 运行时） |
|---|---|---|---|
| **HTTPS API 请求** | 全局 `fetch(url, init)`（`nsh.json` 配置 `capabilities.network.hosts` 白名单，支持 `https://` 与 TLS 校验证书） | 仅按域名授权，需禁止生产包使用 `http://` 明文。 | 直接使用内置 `fetch` 对接 Coordinator `/api/v1/*`，无需额外桥接。 |
| **WSS 与二进制分块** | `import ws from "websocket"`（[`websocket.d.ts`](file:///home/swj/project/deepbot/apps/desktop/.nsh/types/websocket.d.ts#L4-L35)：`connect`/`write`/`read`/`close`，单帧高达 `8 MiB`，同时支持 `string` 与 `Uint8Array`，与 Coordinator [`server.ts`](file:///home/swj/project/deepbot/packages/coordinator/src/server.ts#L16) 8 MiB 上限精确吻合）。 | 握手选项**拒绝** `Authorization`/`Cookie` 请求头。 | Coordinator 已采用 **`POST /api/v1/ws-ticket`（30s 一次性 `?ticket=`）** 建连鉴权，与 NSH `websocket` 天然零冲突！ |
| **端到端密码学原语** | NSH QuickJS + LLRT `crypto.subtle`（H2 在真实 `nsh test` 下**实测通过**）：<br/>• `Ed25519`（SPKI DER 44 B / PKCS8 DER 83 B 签名/验签）<br/>• `X25519`（SPKI DER 44 B / PKCS8 DER 48 B 密钥协商）<br/>• `HKDF` (SHA-256) + `AES-GCM` (256-bit, AAD) + `SHA-256` + `crypto.randomUUID` | 1) LLRT `Buffer` 无 `.equals()` 方法（实测 `typeof Buffer.prototype.equals === "undefined"`）；<br/>2) WebCrypto `ECDH` + `X25519` 抛未初始化异常（必须直接用算法名 `"X25519"` 或 `{ name: "X25519" }`）。 | `packages/client-core` 统一使用纯 `Uint8Array` 恒定时间比对函数与 `X25519` 标准接口，**无需为 E2EE 算法单独写 JNI/C 桥**！ |
| **密钥硬件保护** | **缺口**。[`nsh/index.d.ts#L227-L242`](file:///home/swj/project/deepbot/apps/desktop/.nsh/types/nsh/index.d.ts#L227-L242) 的 `Storage` 是上限 5 MB 的普通明文 KV，**无任何硬件 Keystore API**；且 H5 实测 `nsh package` 生成的 `AndroidManifest.xml` **缺失 `android:allowBackup="false"`**。 | NSH 默认单仓打包允许 ADB/云备份读取应用目录且无硬件级防提取存储。 | **最小桥接 `keystore.*`**（仅 ~80 行 Kotlin）：在 `nsh.aar` 薄壳中用 Android Keystore `AES/GCM/NoPadding` 硬件 KEK（优先 StrongBox，回退 TEE，`setUnlockedDeviceRequired(true)`；NSH `minSdk=28` 全覆盖 API 28–36 均原生支持硬件 AES-GCM KEK，不受 API 33 才加硬件 Curve25519 制约）对 `{ deviceToken, signPrivKey, boxPrivKey, cacheDek }` 进行封包/解封。 |
| **大体积离线缓存** | `Storage` 仅限 5 MB，不足以存 150 MB 加密图片与消息投影缓存。 | 直接存入 `Storage` 会触发 `ERR_NSH_QUOTA_EXCEEDED`。 | **最小桥接 `cache.*`**：把 QuickJS 内已用 `cacheDek` 做完 AES-GCM 加密的密文块按 key 读写进 `context.noBackupFilesDir/deepbot-cache/`，Kotlin 侧只管字节落盘与 LRU 统计，不感知任何明文。 |
| **后台切网与重连触发** | TSX `lifecycle()` 已能感知前后台，但缺失蜂窝/Wi-Fi 切换实时回调与锁屏唤醒。 | 前台网络突然切换（电梯断网恢复 / Wi-Fi 切 5G）时若仅靠退避定时器可能多等数十秒。 | **最小桥接事件 `network.changed`**：薄壳用 Android `ConnectivityManager.registerDefaultNetworkCallback` 向 `nshView.send("network.changed", ...)` 推送网络变化，TSX `host.on("network.changed", ...)` 立即唤醒重连。 |

### 5.2 最小 NSH 原生桥契约定义（基于实测 `nsh.aar` `javap` 签名）

通过 `javap` 检查 `~/.nsh/embed/android/nsh.aar` 内 [`classes.jar`](file:///home/swj/.nsh/embed/android/nsh.aar)，确认官方已完整暴露双向宿主桥：
- 注册方法：`NshView.handle(String name, NshView.HostHandler handler)` -> 对应 TSX `host.call(name, args)`（需在 `nsh.json` `capabilities.host` 声明白名单方法名）。
- 事件下发：`NshView.send(String event, Object payload)` -> 对应 TSX `host.on(event, fn)`。
- 返回转发：`NshView.handleBack(): boolean`。
- 权限隔离：`NshView.setGrantedCapabilities(String json)` + `NshView.setStorageDirectory(File dir)`。

**最小桥接接口清单（共 8 个方法 + 1 个事件，仅用于安全与系统事件，严禁承载业务 UI 或网络协议）**：

```typescript
// apps/mobile/ui/bridge/native-vault.ts 对接 host.call / host.on 的契约
// nsh.json -> capabilities.host 仅授权以下精确命名，拒绝任何未列举调用：
export interface AndroidVaultBridge {
  // 1) Android Keystore 硬件 KEK (alias="deepbot.master.kek.v1") 加密/解密敏感凭据 JSON
  "keystore.wrap"(req: { alias: string; plainB64: string }): Promise<{ cipherBlobB64: string; ivB64: string; strongBox: boolean }>;
  "keystore.unwrap"(req: { alias: string; cipherBlobB64: string; ivB64: string }): Promise<{ plainB64: string }>;
  "keystore.delete"(req: { alias: string }): Promise<{ deleted: boolean }>;
  "keystore.info"(req: { alias: string }): Promise<{ hardwareBacked: boolean; strongBox: boolean; unlockedRequired: boolean; apiLevel: number }>;

  // 2) noBackupFilesDir 加密缓存桶（TSX 层已完成 AES-GCM 加密后传入，桥接层只落密文+LRU）
  "cache.write"(req: { bucket: "proj" | "img"; key: string; cipherB64: string }): Promise<{ bytes: number }>;
  "cache.read"(req: { bucket: "proj" | "img"; key: string }): Promise<{ cipherB64: string | null }>;
  "cache.delete"(req: { bucket?: "proj" | "img"; key?: string; clearAll?: boolean }): Promise<{ freedBytes: number }>;
  "cache.stats"(): Promise<{ totalBytes: number; itemCount: number }>;
}
// 3) 原生网络切换推送（MainActivity ConnectivityManager -> NshView.send）
// host.on<{ connected: boolean; transport: "wifi" | "cellular" | "other" | "none" }>("network.changed", ...)
```

> **开发降级兼容性**：当运行于本机无宿主的纯 TSX CLI 测试模式（`host.available() === false` 或 `nsh test`）时，`native-vault.ts` 自动识别测试模式并注入内存/mock `Vault`，保证业务流无需真机即可在 `nsh test` 与 `nsh package`（纯 TSX 快速验证包）上独立回归；而**发布级 APK（含 `allowBackup="false"` 与硬件 Keystore）** 走 `apps/mobile/android-host`（嵌 `nsh.aar`）。

### 5.3 E2EE 精确信任边界

- 与已否决的 HTTPS 网页/PWA 路线不同，独立签名 APK 不再面临「协调服务端或 Caddy 每次访问动态下发远程 JS 脚本即可静默篡改解密代码」的同源脚本投毒风险；客户端代码完整性锁定在 **开发者私钥签名的本地字节码包 `assets/nsh/bundle.nshc` 与 Android APK V2/V3 签名校验证书**。
- 协调服务端依然仅可见密文信封与路由外层信头（`accountId`、`fromHostId`、`toHostId`、`purpose`、`online`、帧大小）；但安全前提仍包括：发布签名私钥离线受控、Android 设备未 Root 绕过系统沙盒/TEE、以及桌面宿主本身未被攻陷。

### 5.4 对 NSH 工具链、本机环境与上游演进的依赖核查

1. **无需交叉编译 Rust（已破除潜在阻塞）**：本机 `rustup` 当前仅有 Linux 与 WASM target，无 Android target；但因为采用 **`apps/mobile` 纯 NSH TSX（无 `nsh.json` `"rust"` 字段） + 预编译 `libnsh.so`（`~/.nsh/runtime/android/release` 及 `~/.nsh/embed/android/nsh.aar`）+ Java/Kotlin `NshView.handle` 原生桥**，全程 **0 行自定义 Rust crate，完全不需要安装 `aarch64-linux-android` Rust 工具链或配置 NDK Cargo linker**。
2. **本机 JDK 双版本陷阱（已实测定位）**：本机默认环境变量 `JAVA_HOME=/usr/lib/jvm/java-11-openjdk-amd64`（OpenJDK 11），但 Android SDK `build-tools/35.0.0`（`apksigner`/`d8`）与 Gradle AGP 8/9 依赖 OpenJDK 17；本机已在 `/usr/lib/jvm/java-17-openjdk-amd64` 装好 **OpenJDK `17.0.21.1`**。所有 Android 打包、签名、验证脚本必须显式注入 `JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64`。
3. **NSH 上游可收敛优化（非阻塞建议）**：若 NSH 上游后续在 `nsh.json` 支持配置 `android.allowBackup = false`、`v2 + v3` 双签名及内置标准 `SecureStorage` 模块，未来 `apps/mobile` 可直接收敛为纯 `nsh package --target android` 单步产包而零业务 TSX 修改。

---

## §6 可复跑的 NSH 最小 APK 构建、签名、ABI/16 KB、安装与验收全流程

### 6.1 可复跑构建、签名与 16 KB 检查命令手册

下列步骤已在隔离临时目录中完整跑通并写入 [`probe.mjs`](file:///home/swj/project/deepbot/reports/mobile-client-investigation-2026-11-26/probe.mjs)：

```bash
# 0. 环境固定（规避本机默认 JDK 11 导致的 apksigner/AGP 不兼容）
export JAVA_HOME="/usr/lib/jvm/java-17-openjdk-amd64"
export ANDROID_HOME="/home/swj/Android/Sdk"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/build-tools/35.0.0:$ANDROID_HOME/platform-tools:$PATH"

# 1. NSH 无头 TSX 测试（含 UI 挂载 + WebCrypto 协议自检）
nsh test apps/mobile

# 2A. 纯 NSH 开发/冒烟 APK 打包（调试签名）
nsh package --target android --abi arm64-v8a -o /tmp/out-debug apps/mobile

# 2B. 纯 NSH 指定正式包名/版本号/测试发布密钥打包
keytool -genkeypair -alias deepbot-rel -keyalg RSA -keysize 2048 -validity 365 \
  -storetype PKCS12 -keystore /tmp/deepbot-rel.p12 -storepass "$KS_PASS" -keypass "$KS_PASS" \
  -dname "CN=DeepBotTest,O=DeepBot,C=CN"

nsh package --target android --abi arm64-v8a \
  --id app.deepbot.mobile.probe --app-version 0.1.0 --build 2 \
  --keystore /tmp/deepbot-rel.p12 --key-alias deepbot-rel --keystore-password "$KS_PASS" \
  -o /tmp/out-release apps/mobile

# 3. 核查 Manifest、权限、ABI 与双签名/16KB 页对齐
aapt2 dump badging /tmp/out-release/DeepBotMobile.apk
aapt2 dump xmltree /tmp/out-release/DeepBotMobile.apk --file AndroidManifest.xml
apksigner verify --verbose --print-certs /tmp/out-release/DeepBotMobile.apk
zipalign -c -P 16 -v 4 /tmp/out-release/DeepBotMobile.apk

# 4. 解包核验原生 .so ELF 16 KB PT_LOAD 对齐（必须全为 0x4000）
unzip -o /tmp/out-release/DeepBotMobile.apk lib/arm64-v8a/libnsh.so -d /tmp/inspect-so
readelf -lW /tmp/inspect-so/lib/arm64-v8a/libnsh.so | grep -E "Type|LOAD"

# 5. （生产薄壳阶段）若补齐 v2+v3 双签名，Gradle release 配置或补签命令：
# apksigner sign --ks ... --v2-signing-enabled true --v3-signing-enabled true --out signed.apk aligned.apk

# 6. 真机安装、覆盖升级与联调（待连接手机/AVD后执行）
adb devices -l
adb install -r /tmp/out-release/DeepBotMobile.apk
# 本机联调 Coordinator 时建立反向端口转发：
adb reverse tcp:8787 tcp:8787
# 模拟 Android 深度休眠 Doze 与断网恢复压测：
adb shell dumpsys deviceidle force-idle
adb shell dumpsys deviceidle unforce
adb logcat -s NshView:V DeepBotVault:V AndroidRuntime:E
```

### 6.2 升级与兼容规则

1. **应用包名与版本单调递增**：开发预览可使用独立 `id`（如 `app.deepbot.mobile.debug`）与正式版并存；正式发行 `applicationId`（如 `app.deepbot.mobile`）与签名私钥必须终身一致，每次更新 `nsh.json` 的 `build`（即 `android:versionCode`）严格递增，否则覆盖安装必定报错 `INSTALL_FAILED_UPDATE_INCOMPATIBLE`。
2. **签名方案细节（实测重要发现）**：本机实测 `nsh package` 仅签 **APK Signature Scheme v3**（`v1=false, v2=false, v3=true`），由于 NSH `minSdk=28`（Android 9.0），系统原生已支持 v3，因此 Android 9+ 可正常校验安装；而在 `apps/mobile/android-host` 薄壳 Gradle 正式打包时可同时开启 `enableV2Signing = true` 与 `enableV3Signing = true`，兼顾各类侧载分发器检查工具。
3. **ABI 与 Android 15/16 16 KB 内存页兼容**：`nsh.aar` 及 `runtime/android/release` 内包含 `arm64-v8a`（49.2 MB / 37.0 MB）、`armeabi-v7a`、`x86_64` 三个 ABI，且实测所有 4 个 ELF `LOAD` 段全部对齐 **`0x4000`（16 KB）**；量产直发包可先单打 `--abi arm64-v8a`（覆盖绝大多数现代 Android 真机，包体从双 ABI ~63 MB 降至 `37.2 MB`），必要时再追加 `x86_64` 供桌面模拟器测试。

### 6.3 本轮合成与工具链实测证据汇总（探针 H1–H5）

以下全部数据均直接来自执行通过后的 [`synthetic-evidence.json`](file:///home/swj/project/deepbot/reports/mobile-client-investigation-2026-11-26/synthetic-evidence.json)（`status: "passed"`，`2026-11-26T15:11:06.231Z`，Node `v26.13.1`）：

| 探针组 | 验证内容与实际调用组件 | 实测关键指标与结果 |
|---|---|---|
| **H1：双层权限边界与 R1 返工修复** | `MobileAwareCoordinator`（Node `scrypt` 登录、`bootstrapToken`、可信宿主 `approvalCode`、`leases`、`migrations`、`revokeDevice`） + 宿主解密命令白名单门禁 | • 新 `deviceId` 同口令省略 `role` 并伪造桌面 UA/`platform` -> 强制得 `client`（`["viewer:read"]`），占租约拒 `CLIENT_ROLE_FORBIDDEN`<br/>• 新 `deviceId` 显式传 `role: "host"` -> 拒 `HOST_ENROLLMENT_REQUIRED`<br/>• `host` 需 CLI 一次性 `bootstrapToken` 或可信 `host` `approvalCode`（重放均拒 `ENROLLMENT_TOKEN_CONSUMED`）；已有 `host` 复登匹配 `signPubKey` 保持 `host`，密钥不匹配拒 `DEVICE_KEY_MISMATCH`<br/>• `client` 审批宿主/升权/抢租约/上报能力/作为迁移源或目标全部拒绝，迁移候选列表仅剩 `["host-b"]`<br/>• 跨账号隔离拒 `ACCOUNT_ISOLATION_DENIED`；撤销后 `ws-ticket` 与路由拒 `DEVICE_REVOKED`<br/>• 宿主命令网关：**6** 项只读命令放行、**16** 项写/执行/配置/`file` 图片全部拒 `FORBIDDEN_FOR_CLIENT_ROLE`，账本消息与事项数量 `0` 变动 |
| **H2：NSH QuickJS `crypto.subtle` ↔ Node `crypto.ts` E2EE 实测互通** | 真实 Linux **`nsh test`（NSH 0.4.0 QuickJS+LLRT）** ↔ 真实仓库 [`crypto.ts`](file:///home/swj/project/deepbot/packages/agent/src/multihost/crypto.ts) | • NSH 运行时核查：`lifecycle`、`Storage`、`host.call`、`NavStack`/`NavPage`、`TabBar`/`BackHandler`、`fetch`、`WebSocket`、`crypto.subtle` 均就绪；实测发现 LLRT `llrtBufferHasEquals: false`<br/>• NSH 生成标准密钥：`Ed25519` SPKI `44 B` / PKCS8 `83 B`，`X25519` SPKI `44 B` / PKCS8 `48 B`<br/>• **双向全通**：Node `sealJsonEnvelope`（L2 投影）-> NSH 验签解密精确一致；NSH 加密签名只读命令 -> Node `openJsonEnvelope` 精确一致；Node `sealBinaryChunk` (`['D','B',1]` PNG 分块) -> NSH 校验 `SHA-256` 并解密字节一致<br/>• 防重放与防篡改：`E2EE_REPLAY_DETECTED`、发送方不一致与密文 1-bit 篡改全部被拒 |
| **H3：真实 DeepBot 数据投影、分页与流量瘦身** | 真实仓库 `DeepBotApp.live`（含真 SQLite、58 条消息 18 条归档、1 PNG 附图、1 已完成事项及产物 `notes.txt`） | • 近期窗口固定 `40` 条，游标分页完整召回归档 `18` 条与首条 PNG 消息，`delivery: "data"` 返回完整 `data:image/png;base64,...`，`artifact.preview` 读取产物全文命中<br/>• 敏感/路径字段泄漏数：**`0`**（成功过滤密钥、连接器与宿主机绝对路径）<br/>• 体积实测：全量桌面快照 **`12,821 B`** -> L1 目录 **`606 B`（-95.3%）** -> L2 Bot 40 条 **`8,743 B`（-31.8%）** -> L3 单页 **`4,021 B`**；`1 MiB` 二进制转 Base64 膨胀为 `1,398,104 B`（**+33.3%**） |
| **H4：离线解密缓存、迁移重路由与断线重连** | AES-256-GCM 本地加密缓存 + Coordinator 迁移 CAS 切主 + 滑动窗口对齐算法 | • 宿主离线返回 `HOST_OFFLINE` -> 切换只读离线横幅并从加密缓存恢复 40 条消息与 1 条事项<br/>• 迁移冻结中为 `migrating_out`，Host B 提交切主后目录更新为 `host-b` / `ownerEpoch: 2` / `active`<br/>• 短断线（仅 3 条增量且新旧 40 条窗口重叠）保留原有 `olderMessages` 并增补 3 条；长断线无重叠自动重置防断层 |
| **H5：真实 NSH Android TSX APK 打包、Manifest、签名与 16 KB 对齐** | 真实 `nsh 0.4.0`（`nsh init` + 含 `NavStack`/`TabBar`/`BackHandler`/`List`/`Image` 的移动 `App.tsx`） + OpenJDK 17 `keytool` + Android SDK `build-tools/35.0.0` | • 调试与测试签名双 APK 均打包成功，单 ABI `arm64-v8a` APK 为 **`37,220,957 B`**（内含 `bundle.nshc` `2,907 B`、`libnsh.so` `37,015,424 B`、`classes.dex` `377,928 B`）<br/>• Manifest：`package=app.deepbot.mobile.probe`、`versionCode=2`、`minSdk=28`、`targetSdk=35`、`INTERNET` 权限、`extractNativeLibs=false`、`enableOnBackInvokedCallback=true`、`allowBackupExplicitlyFalse=false`<br/>• `apksigner verify` 通过，调试签名 `CN=Android Debug`，测试发布签名 `CN=DeepBotTest, O=DeepBot, C=CN`（仅 `v3=true, v2=false`）<br/>• 16 KB 页对齐：`zipalign -c -P 16 -v 4` 通过（`lib/arm64-v8a/libnsh.so` ZIP 偏移 `196608 = 12 * 16384`），`readelf -lW` 检验 APK 与 `nsh.aar` 内全部 4 个 `LOAD` 段均为 **`Align 0x4000`** |

### 6.4 明确区分：已验证 vs 待验证清单

- **已在本轮完成隔离验证**：NSH 0.4.0 移动 TSX 编译与测试、WebCrypto ↔ `crypto.ts` 全套加密互通、R1–R2 双层权限防提权矩阵、真实 DeepBot SQLite 数据瘦身与分页读取、NSH `package --target android` 真打包及 `aapt2`/`apksigner`/`zipalign -P 16`/`readelf` 静态/二进制合规检查。
- **尚未验证（后续真机阶段必跑清单）**：
  1. `apps/mobile/android-host` Gradle 工程编译与 `nsh.aar` + Keystore/Cache/NetworkMonitor Kotlin 桥真机执行（StrongBox/TEE 硬件回退与 `allowBackup="false"` 生效检验）；
  2. 物理 Android 手机或 AVD 上执行 `adb install -r` 覆盖升级与冷/热启动、系统侧滑预测返回、`List` 上拉 `onLoadMoreAtStart` 防抖动与双指图片缩放手感；
  3. 真实公网 VPS（Caddy TLS + `packages/coordinator`）+ 真实手机 Doze 模式、切后台与 Wi-Fi/5G 切换压测；
  4. 仓库级 [`pnpm --silent verify check`](file:///home/swj/project/deepbot/package.json)（因本轮零产品源码修改且桌面并发线程正在活跃重构 `packages/agent/src/runtime/`，为避免干扰和误判主动未执行）。

---

## §7 可核查 T3 手机客户端参考与限制

| 信息层级 | 核查来源与客观事实 | 对 DeepBot NSH Android 客户端的设计借鉴 |
|---|---|---|
| **本机环境实测** | • 查阅前置多机调研 [`t3-readonly-evidence.json`](file:///home/swj/project/deepbot/reports/multi-machine-bot-migration-2026-11-26/t3-readonly-evidence.json)：当前 T3 运行环境为 `nxnj`（`linux x64`），`t3_environment_links` 为空。<br/>• 本轮调用 `device_list` 返回不可用（设备中心未开启）；`adb devices` 为空、无 AVD 镜像。 | DeepBot 验证工具链初期无现成真机调试槽位，必须在独立真机介入前把「TSX 逻辑测试（`nsh test`）+ WebCrypto 向量互通 + `aapt2`/`apksigner`/`zipalign`」固化进 CI 自动化门禁。 |
| **T3 公开文档与代码事实** | • 公开仓库 `pingdotgg/t3code` 的 `apps/mobile` 明确定义**手机仅为轻量客户端**（不计入执行宿主配额，所有 Git/进程/Agent 留在主机）。<br/>• 公开 Issue 与架构实践记录了三类移动端典型痛点：1) React Native `expo-network` 在系统切网/切后台回前台时偶发卡在 offline checking 假断网；2) `expo-secure-store` 异常处理不当导致开屏启动页卡死；3) 桌面端关窗即停本地服务导致手机端失联。 | 1) DeepBot 通过统一 NSH + 薄壳原生 `ConnectivityManager.NetworkCallback` 与 `lifecycle()` 双驱动重连，**彻底避开跨 JS/Expo 网络检测僵死**；<br/>2) 薄壳 Keystore 桥在任何密文异常/解锁失败时**永不卡死启动屏**，优雅退回重新登录页并清理坏密钥；<br/>3) 默认预留**宿主离线本地加密缓存 + 明确离线横幅**应对桌面端合盖或关机。 |

---

## §8 分阶段实施路线、任务依赖与桌面并发线程最小预留

### 8.1 给桌面并发开发线程的 6 项最小兼容预留（R1–R6，防并行冲突）

并行桌面研发线程 [`[小器（DeepBot） 用户批准基于多机调研方案开始开发。用 /ccs-mode feature 剧本和 verify 分阶段实现最小闭环：同账号登录与设备注册、两台 DeepBot 互相浏览在线 Bot 最近对话与分页、远程发消息派工并确认在所属主机执行、右键迁往另一台在线电脑、保存历史与原机封存清出可用区。先从设备身份、宿主归属、协调服务与双实例远程操作开始，之后实现迁移。技术默认选型：仓]`](t3-thread://v2/34627e16-86eb-46bb-87fe-b564ceb2383d/mcp:launch:ece3e31b6d2385a4333f30496597022a0281c5b5745e94e40b94ae6202476079) 已完成 [`packages/coordinator/src/`](file:///home/swj/project/deepbot/packages/coordinator/src/server.ts) 与 [`packages/agent/src/multihost/`](file:///home/swj/project/deepbot/packages/agent/src/multihost/manager.ts) 的主干建设。为确保手机端后续接入无需重构桌面服务端，桌面线程**仅需按下表落实 6 项最小预留（零侵入现有 PC 间迁移与 Caddyfile）**：

| 编号 | 精准代码落点与行号 | 最小兼容要求 | 可观察验收判据 |
|---|---|---|---|
| **R1（角色与授权隔离）** | [`packages/coordinator/src/db.ts#L54-L67`](file:///home/swj/project/deepbot/packages/coordinator/src/db.ts#L54-L67)<br/>[`types.ts#L3-L16`](file:///home/swj/project/deepbot/packages/coordinator/src/types.ts#L3-L16)<br/>[`auth.ts#L211-L291`](file:///home/swj/project/deepbot/packages/coordinator/src/auth.ts#L211-L291) | `devices` 表增设 `role`（`'host' \| 'client'`）与 `scopes`；`POST /api/v1/auth/login` 对新 `deviceId` 一律仅签 `client` + `viewer:read`，传 `role: 'host'` 直接拒 **`403 HOST_ENROLLMENT_REQUIRED`**，**绝不读取 `User-Agent`/`platform` 赋予宿主权**；新增受信任 `POST /api/v1/hosts/enroll`（支持一次性 CLI bootstrap token 或已有可信 `host` `POST /api/v1/hosts/approvals`）；既有绑定 `host` 凭匹配 `signPubKey` 保持 `host` 兼容（库迁移 `DEFAULT 'host'` 仅限历史存量行）。 | 同账号口令更换 `deviceId` 无论省略 `role`、传 `host` 或伪造桌面 UA，均无法获得 `host` 凭证。 |
| **R2（租约/迁移宿主排他）** | [`packages/coordinator/src/leases.ts#L60-L529`](file:///home/swj/project/deepbot/packages/coordinator/src/leases.ts#L60-L529)<br/>[`server.ts`](file:///home/swj/project/deepbot/packages/coordinator/src/server.ts) | `registerBotLeases`、主机能力上报、`registerFreeze`/`commitCutover`/`abort`/`forceTakeover` 强校验调用方、`fromHostId` 与 `toHostId` 均满足 `device.role === 'host'`；设备目录与迁移候选列表标注并按 `role` 过滤，桌面迁移目标下拉框自动剔除 `client`。 | `client` 设备调用注册租约或作为迁移源/目标时协调服务稳定拒收，且不影响桌面 Host A ↔ Host B 互迁。 |
| **R3（跳过非宿主全量推送）** | [`packages/agent/src/multihost/manager.ts#L365-L369,L691-L696`](file:///home/swj/project/deepbot/packages/agent/src/multihost/manager.ts#L365-L369) | 在 `onDirectoryState` 与 `reconcileWithCoordinator` 遍历在线设备调用 `syncPeerSnapshot` 前，增加 `d.role === 'host'` 判断，跳过 `client`。 | 手机连上协调服务后，桌面宿主不会向手机发起多余 `snapshot.sync.req`。 |
| **R4（宿主解密网关权限校验）** | [`packages/agent/src/multihost/manager.ts#L1423-L1426,L1453-L1510`](file:///home/swj/project/deepbot/packages/agent/src/multihost/manager.ts#L1453-L1510) | `handleIncomingControlPacket` 与 `handleForwardedCommand` 解密后查询发件方 `deviceId` 在目录中的 `role` 与 `scopes`：发件方为 `client` 时拒绝一切 `migrate.*` 分包，白名单外命令（含写消息、审批、设模型、改配置与本地打开）一律回 `FORBIDDEN_FOR_CLIENT_ROLE`；`message.image` 禁带 `delivery: "file"`。 | `client` 伪造 `command.fwd` 发送 `message.send`/`work.cancel`/`bot.upsert` 或 `message.image(file)` 均被宿主拒绝且本地账本无任何变化。 |
| **R5（轻量脱敏投影与按需查询）** | [`packages/agent/src/multihost/types.ts#L213-L231`](file:///home/swj/project/deepbot/packages/agent/src/multihost/types.ts#L213-L231)<br/>[`manager.ts#L2384-L2414`](file:///home/swj/project/deepbot/packages/agent/src/multihost/manager.ts#L2384-L2414) | 在 `buildLocalPeerView` 与控制信道协议预留 `projection.catalog`（L1 列表）及 `projection.bot`（L2 近期 40 条投影）；面向 `client` 的输出除继续剥离 `modelConfigs`/`connectors`/`settings` 外，额外剥离宿主机本地路径（`Bot.workspace`、`Bot.folders`、`Work.cwd`、`Assignment.brief.cwd`）。 | 面向 `client` 响应 JSON 中 0 出现宿主机本地目录或敏感配置键。 |
| **R6（票据与二进制帧向后兼容）** | [`packages/coordinator/src/server.ts`](file:///home/swj/project/deepbot/packages/coordinator/src/server.ts)<br/>[`deploy/Caddyfile`](file:///home/swj/project/deepbot/packages/coordinator/deploy/Caddyfile) | 维持 `POST /api/v1/ws-ticket`、`['D','B',1]` 二进制分块帧与 `crypto.ts` AAD/信封格式向后兼容；**`Caddyfile` 保持现有纯协调 API+WSS 反向代理，严禁添加任何静态网页或前端路由**。 | NSH 手机端 `websocket` 与 `crypto.subtle` 无缝接入现有 VPS，无需改动反向代理。 |

### 8.2 后续手机端独立分阶段实施任务、依赖与验收产物（M1–M4）

| 阶段与依赖 | 核心实施任务拆解 | 可交付与可验收产物 | 可观察验收标准 |
|---|---|---|---|
| **M0：桌面并发预留合入**（前置依赖） | 桌面线程合入 §8.1 预留点 R1–R6（本报告不直接实施）。 | 更新后的 Coordinator 与桌面宿主多机模块。 | Coordinator 集成测试通过 H1 同等防提权与命令隔离断言。 |
| **M1：同仓共享包抽离 + 纯 NSH TSX 只读 APK**（依赖 M0） | 1. 新建 `packages/client-core`（协议/WebCrypto E2EE/`ws-ticket`/L1-L2-L3 窗口状态）与 `packages/ui-kit`（抽离 25+ 跨端基础组件与 `theme.json`，确保零影响 `apps/desktop` 测试）。<br/>2. 新建 `apps/mobile` 入口、`LoginScreen`、`BotListScreen`、`ChatScreen`（`List` + `onLoadMoreAtStart`）、`WorkDetailScreen`、`ArtifactPreviewScreen`、`DeviceSecurityScreen`（全部纯只读）。<br/>3. 用 `nsh test` 与 `nsh package --target android` 打通纯 TSX 调试与测试签名包。 | `packages/client-core/`、`packages/ui-kit/`、`apps/mobile/`、`apps/desktop` 回归通过、可安装的纯 TSX 验证 APK。 | 1) `pnpm --silent test` 与 `nsh test apps/desktop`、`nsh test apps/mobile` 全绿；<br/>2) 在真机完成同账号登录只读浏览 40 条消息、上拉历史、点击读图与产物预览，`client` 无法升级 `host` 或发起执行命令。 |
| **M2：`nsh.aar` 薄壳安全加固与正式发布 APK**（依赖 M1） | 1. 搭建 `apps/mobile/android-host`（引入 `nsh.aar` `NshView`，仅约 150 行 Kotlin 桥接 `keystore.*`、`cache.*`、`network.changed`）。<br/>2. 强制配置 `allowBackup="false"`、`dataExtractionRules`、APK V2+V3 双签名与固定发布密钥。<br/>3. 启用 `/ws/v1/bulk` `['D','B',1]` 二进制大图流、离线 AES-GCM 本地缓存与 `noBackupFilesDir` 150 MiB LRU、Doze 断网重连与宿主迁移切流。 | 生产发布签名的独立 Android APK（支持 `adb install -r` 覆盖更新），含 Android Instrumented Keystore 单元测试报告。 | 1) `apksigner` v2+v3 与 `zipalign -P 16` 全绿；<br/>2) `adb shell dumpsys deviceidle force-idle` + 切网 20 次均在回到前台/联网 5s 内自动重连补齐无断层；<br/>3) Bot 迁往另一桌面宿主时手机无需重启即改用新宿主 `boxPubKey`；<br/>4) `adb backup` 导出为空且 Root 前常规取证无法解出 Keystore 凭据或加密缓存；<br/>5) 递增 `build` 覆盖安装保留已绑定只读身份平滑升级。 |
| **M3：可选远程操作（默认关闭，严格授权）**（依赖 M2 稳定运行） | 仅在用户显式启用时按独立开关实现：<br/>• `chat:send` scoped 文本/选图（NSH `Picker.pickImages`）发送<br/>• `attention:reply` / `work:control` 有限审批回复<br/>• 零明文推送唤醒服务（FCM / 自建 UnifiedPush） | 桌面宿主「授权移动端操作」开关弹窗、`apps/mobile` 动态能力解锁逻辑。 | 未在桌面端明确授予对应 scope 前，服务端与宿主端双层返回 `FORBIDDEN_FOR_CLIENT_ROLE`；推送信道抓取日志不含任何明文文本。 |
| **M4：后续 iOS 平台延展（不阻塞 Android）**（依赖 M2） | 直接复用同一 `apps/mobile`（仅在 iOS 平台下补充 `NshAppView` + iOS Keychain `NSDataProtectionCompleteThisDeviceOnly` 桥与同套 `host.call` 契约，必要时调整 `nsh/mobile` 样式适配）。 | 共享一套 `apps/mobile` NSH TSX 业务代码的 iOS 工程包。 | 业务 TSX 状态与界面代码复用率 >90%，协议与服务端 0 改动。 |

---

## §9 交付产物索引

- 完整工程调研与详细设计报告（本文）：[`report.md`](file:///home/swj/project/deepbot/reports/mobile-client-investigation-2026-11-26/report.md)
- 隔离合成与 NSH 工具链验证探针脚本：[`probe.mjs`](file:///home/swj/project/deepbot/reports/mobile-client-investigation-2026-11-26/probe.mjs)
- H1–H5 隔离实测结果 JSON：[`synthetic-evidence.json`](file:///home/swj/project/deepbot/reports/mobile-client-investigation-2026-11-26/synthetic-evidence.json)
- 仓库源码、T3 与 NSH Android 工具链只读核查记录：[`t3-mobile-evidence.json`](file:///home/swj/project/deepbot/reports/mobile-client-investigation-2026-11-26/t3-mobile-evidence.json)
