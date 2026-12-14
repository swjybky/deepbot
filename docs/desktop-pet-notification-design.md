# DeepBot PC 端「桌面宠物 + 通知体系」架构设计方案

> 状态：设计方案（纯设计文档，未修改任何业务代码）
> 上游基线：[docs/desktop-pet-feasibility.md](desktop-pet-feasibility.md)（提交 `6f3b549`，Linux 悬浮窗隔离原型实测结论）
> 适用范围：桌面端 `apps/desktop`（NSH TSX + Rust 原生模块 + NSH 平台最小生命周期补丁）、共享纯逻辑 `apps/shared`、后端 Sidecar `packages/agent`（仅按住说话阶段涉及极小协议增量）
> 事实标签约定：本文结论分别标明 **实测**（上游可行性报告在无头 GNOME Shell 50.1 / Xwayland 实测）、**代码审查**（核对当前 `main` 分支仓库源码）与 **推断**（基于平台 API / 协议规范设计推导）。

---

## 0. 目标、设计原则与核心结论

### 0.1 目标

为 DeepBot PC 端构建一套「**桌面宠物悬浮伴侣 + 统一通知路由与自动降级体系**」，使后续 6 个开发阶段可以直接按本文档拆单实施与验收：

1. **统一通知路由与无感降级**：启用桌面宠物且宿主能力可用时，常规通知走宠物气泡与角标，不再重复弹系统通知；未启用、暂停或环境不支持（纯 Wayland 无 Xwayland、纯 X11 无合成器等）时自动退回现有系统原生通知；**审批类消息始终双通道同时触发（宠物紧急气泡 + 系统原生通知）**。
2. **全 Bot 共用经典形象**：所有 Bot 共用一个 DeepBot 经典果冻鲨鱼形象，不随 Bot 更换物种，统一承载多 Bot 通知汇聚、未读角标、状态表情、拖拽贴边记位、透明区点穿、多屏适配与全屏/专注自动隐藏。
3. **高频轻交互闭环**：宠物右侧环形菜单提供「按住说话」「快捷输入」「Bot 切换」三个高频入口，支持明确指定发信目标 Bot；快捷输入弹回主窗口侧完成以彻底规避 Xwayland 中文输入法风险；按住说话复用手机端云端 ASR 能力。
4. **最小侵入与可分单验证**：前 4 个开发单完全零后端协议改动，仅按住说话阶段引入极薄的 ASR 配置与转写协议，复用现有 `~/.deepbot/` `0600` 密钥安全模型。

### 0.2 指导本次设计的原则

- **Redesign from First Principles（从第一性原理重设计）**：不把宠物通知硬塞进 `DesktopNotificationController` 的 `if/else` 中，而是把现有通知链路拆成「候选归一化 → 防打扰过滤 → 通道路由器 → 双端执行器」三段式管道，使系统通知与桌面宠物成为同一套策略下的平等通道。
- **Model the Domain（为领域建模）**：用显式状态机表达宠物可用性（`unavailable | disabled | paused | active`）、宠物情绪优先级（`recording > recognizing > approval > error > celebrate > working > dnd > idle`）和语音会话生命周期，消除散落布尔判断。
- **Boundary Discipline（边界纪律）**：Rust 原生层只负责平台窗口、Cairo 绘制、输入穿透、音频采集和原始交互事件回传，不持有业务规则；TSX 层负责全部状态聚合与路由决策；ASR API Key 严守后端 `0600` 文件边界，绝不落入 NSH 普通 `Storage` 或协议快照。
- **Experience First（体验优先）**：快捷输入绕开 Xwayland IME 隐患直接在主窗口原生表面完成；审批类消息坚持双发并常驻气泡防漏批；单 Bot 静音不刷角标但审批不因普通静音静默卡死；靠右吸边时环形菜单自动镜像至左侧防裁切。
- **Laziness Protocol（偷懒协议）**：首期快捷输入直接复用主窗口现有 `Composer`（零重复输入框与附件组件），纯逻辑 `voice-config.ts` 抽至 `apps/shared/` 双端复用，Linux/Win 的 `keep_alive_on_close` 对齐 macOS 既有设计做最小补丁。
- **Sequence Work into Verifiable Units（拆成可验证单元）**：拆为 6 张依次递进的开发单，每单边界清晰、独立可测，并标出共享核心区域串行点与阶段复核门禁。

### 0.3 现有代码基线核对（代码审查）

| 现有模块 | 仓库位置 | 现状与本次需衔接/修复的缺口 |
| --- | --- | --- |
| 桌面通知控制器 | `apps/desktop/ui/state/desktop-notifications.ts` | 已有 `DesktopNotificationController`、`evaluateNotificationPolicy`（全局开关、单 Bot 静音、仅非活跃时提醒、焦点会话抑制、3s 冷却）与 10s 事项交付合并。**缺口**：① `kind` 仅区分 `message/ask/work_done/work_failed`，未关联 `next.attentions` 区分「审批类」与普通提问；② 过滤后直接发系统通知，缺少通道路由层。 |
| 桌面原生通知 | `apps/desktop/src/notifications.rs` | 已支持 Linux Freedesktop D-Bus、macOS `UNUserNotificationCenter`、Windows WinRT Toast 及点击激活回传。**缺口**：`focus_gtk_window()`（L674-682）取 `gtk4::Window::list_toplevels()` 首个可见窗口 `present()`，引入宠物窗口后会误激活宠物窗口，必须改为仅聚焦主窗口。 |
| 运行时事件分发 | `apps/desktop/ui/state/runtime.ts` | 仅对 `snapshot`、`thread.delta`（`messages.length > 0`）和 `work.updated` 调用 `emitRuntimeTransition`。**缺口**：`attention.opened`（L320）与仅更新 `attentions` 的 `thread.delta` 未触发 transition，需补齐防漏。 |
| 本地偏好存储 | `apps/desktop/ui/state/preferences.ts` | 持久化在 NSH `Storage`（非加密 JSON），含 `desktopNotifications`、`desktopNotificationsOnlyWhenInactive`、`mutedNotificationBotIds`。适合存放宠物开关、位置、隐藏策略等非敏感偏好，**绝不可存放 API Key**。 |
| 未读状态模型 | `apps/desktop/ui/state/unread.ts` | 以 Bot 为粒度计算 `isUnread(bot)`（同步 `readAt`/`markedUnread` 或本地回退），打开 Bot 时 `openBot()` 自动 `markRead(id)`。宠物角标必须复用此单一真相源。 |
| 主窗口生命周期 | `vendor/nsh-platform-{linux,macos,windows}/` | macOS 已有 `AppOptions::keep_alive_on_close`（`macos/app.rs:153`）；Linux（`linux/app.rs:437-527`）与 Windows（`windows/window.rs`）关窗即销毁引擎并触发 sidecar EOF 退出，需补齐按需保活能力。 |
| 手机端语音识别 | `apps/mobile/ui/voice-config.ts`、`voice.ts` | 已有成熟纯 TS 云端 ASR 封装（小米 MiMo、阿里云百炼、DeepSeek），统一使用 `16kHz / mono / 16-bit PCM WAV`（600ms–60s），含 `silentWav()` 连接测试与错误文案映射，可直接抽至 `apps/shared/` 复用。 |
| 桌面端品牌形象 | `apps/desktop/ui/theme/avatar.ts`、`assets/deepbot-macos.svg`、`ui/components/BotAvatar.tsx` | 经典形象为果冻圆角鲨鱼体 + 背鳍（`jelly` 形态）+ 品牌紫 `#6A2CF0` + 双白色胶囊眼 + 指针跟随弹簧（`eyeLook` / `glide`）。 |

---

## 1. 通知分发与降级体系

### 1.1 三段式通知管道架构

```mermaid
flowchart LR
    RT["RuntimeTransition\n(snapshot / thread.delta / work.updated / attention.opened)"]
    EXT["1. 候选归一化层\nDesktopNotificationController\n(去重 / 10s合并 / 识别 approval)"]
    POL["2. 防打扰策略层\nevaluateNotificationPolicy\n(全局免打扰 / 专注模式 / 单Bot静音 / 焦点抑制 / 3s冷却)"]
    RTR["3. 通道路由层\nrouteNotification\n(结合 PetAvailabilityState)"]
    PET["宠物通道\nDesktopPet\n(气泡 + 角标 + 表情)"]
    SYS["系统原生通知\nDesktopNotifications\n(D-Bus / UNUserNotification / WinRT)"]

    RT --> EXT --> POL --> RTR
    RTR -->|"pet = active\n(普通/完成/失败/普通提问)"| PET
    RTR -->|"pet != active\n(自动降级)"| SYS
    RTR -->|"approval 审批类\n(pet = active 时双发)"| PET
    RTR -->|"approval 审批类\n(始终发系统通知)"| SYS
    PET -.->|"运行时窗口故障回退"| SYS
```

### 1.2 候选事件分类与「审批类」精确判定

将 `NotificationCandidateKind` 扩展为 5 类（优先级从高到低）：

| 类别 | 优先级 | 识别条件（代码审查核对 `protocol.ts` 与 `app-attentions.ts`） | 默认副标题 / 标签 |
| --- | --- | --- | --- |
| `approval` | **4（最高）** | ① `message.kind === "ask"` 且其 `attentionId` 在 `next.attentions` 中对应 `attention.state === "open"`，且满足 `attention.kind === "approval" \|\| attention.kind === "external" \|\| attention.remoteRequest?.kind === "approval"`；② 或直接收到 `attention.opened` 满足上述条件 | 「需要审批」（区分 T3 / Herdr / ACP / 权限确认）；tag `approval:<attentionId>` |
| `work_failed` | 3 | `work` 状态首次转为 `ended` 且 `outcome === "failed"` | 「事项执行失败」；tag `work:<workId>` |
| `work_done` | 3 | `work` 状态首次转为 `ended` 且 `outcome === "done"`（含远端 Bot `recentDoneWorkIds` 增量与 `result` 消息 10s 去重） | 「事项已完成」；tag `work:<workId>` |
| `ask` | 2 | `message.kind === "ask"` 且对应 `Attention` 为 `decision`（普通选择/提问）或 `rule`（规矩确认），或未匹配到 `Attention` | 「需要你确认」；tag `ask:<messageId>` |
| `message` | 1 | 非隐藏、非排除归属 Bot 的普通回复消息（且非同批已合并的 `result`/`notice`） | 无副标题（直接显示 Bot 名 + 正文）；tag `bot:<botId>:message` |

`NotificationEvent` 统一数据形状：

```ts
export type NotificationCandidateKind =
  | "approval"
  | "work_failed"
  | "work_done"
  | "ask"
  | "message";

export interface NotificationEvent {
  id: string;                 // 幂等去重键（approval:<attentionId> / work:<workId> / msg:<messageId>）
  kind: NotificationCandidateKind;
  botId: string;
  botName: string;
  botColor: string;
  threadId: string;
  workId?: string;
  attentionId?: string;
  createdAt: number;
  payload: DesktopNotificationPayload; // 复用现有系统通知载荷结构
}
```

### 1.3 宠物可用性状态机（与可行性报告一致）

```ts
export type PetUnavailableReason =
  | "wayland_without_xwayland"  // 纯 GNOME/Wayland 会话且 DISPLAY 不可用（实测）
  | "x11_no_compositor"         // 纯 X11 会话缺少合成器 _NET_WM_CM_S0（推断）
  | "unsupported_platform"      // 当前构建未启用该平台后端
  | "window_init_failed"        // 窗口创建失败或运行期异常熔断
  | "native_unavailable";       // 非桌面运行环境 / 测试无原生传输

export type PetPauseReason =
  | "manual_hide"               // 用户点击临时隐藏
  | "focus_dnd"                 // 用户开启专注/免打扰模式
  | "fullscreen";               // 检测到全屏应用自动隐藏

export type PetAvailability =
  | { status: "unavailable"; reason: PetUnavailableReason; detail?: string }
  | { status: "disabled" }
  | { status: "paused"; reason: PetPauseReason; until?: number }
  | { status: "active"; backend: "linux-xwayland" | "linux-x11" | "macos-nspanel" | "windows-layered" };
```

### 1.4 通知分发路由真值表与运行时降级

在通过防打扰检查之后，由纯函数 `routeNotification(event, availability)` 决定实际通道：

| 事件类型 | `active`（宠物显示且健康） | `disabled`（用户未开宠物） | `paused`（临时隐藏 / 全屏 / 专注） | `unavailable`（无 Xwayland / 无合成器 / 故障） |
| --- | --- | --- | --- | --- |
| `message` / `work_done` / `work_failed` / `ask` | **仅宠物通道**（气泡 + 角标 + 表情） | **系统原生通知** | **系统原生通知**（若是 `focus_dnd` 已在策略层拦截，则两者皆静默） | **自动降级：系统原生通知** |
| `approval`（审批类） | **双通道同时发**：宠物常驻审批气泡 + 角标脉冲 **+** 系统原生通知 | **系统原生通知** | **系统原生通知**（`focus_dnd` 全局免打扰开启时按免打扰规则静默） | **自动降级：系统原生通知** |

**运行时熔断与兜底**：
- 每次投递宠物气泡时，若 `DesktopPet.update()` 返回错误或原生事件通道报告窗口已销毁（如 Xwayland 服务意外崩溃），路由器立即将运行态切换为 `{ status: "unavailable", reason: "window_init_failed" }`，并将**当次事件立即补发至 `DesktopNotifications.send()`**，确保零丢消息；
- 冷却节流策略调整：`3s` 冷却（`DEFAULT_MESSAGE_COOLDOWN_MS`）**仅对 `message` 生效**；`approval`、`ask`、`work_done`、`work_failed` 不受 `3s` 冷却丢弃。

### 1.5 与现有防打扰控制的衔接规则

| 防打扰条件 | 对普通通知（`message`/`work_*`/`ask`）的影响 | 对审批类通知（`approval`）的影响 | 对宠物未读角标的影响 |
| --- | --- | --- | --- |
| 全局开关关闭（`desktopNotifications === false`）或开启手动专注免打扰 | 彻底静默：不发系统通知、不弹宠物气泡 | 彻底静默：不发系统通知、不弹宠物气泡（用户主动免打扰优先） | 若宠物仍可见，仅静默更新角标数字，不闪动不弹窗 |
| 单 Bot 静音（`mutedNotificationBotIds`） | 静默：不发系统通知、不弹宠物气泡 | **允许穿透提示**（执行器/权限审批会阻塞工作流推进，单 Bot 静音默认仅屏蔽日常对话与进度打扰；在设置说明中明确告知） | 静音 Bot 的普通未读**不计入**宠物角标数字；其待审批数计入审批提示 |
| 仅窗口未聚焦时提醒（`onlyWhenInactive === true`）且主窗口 `active` | 抑制系统通知与主动气泡 | 若当前未聚焦该 Bot 对话，**仍弹出宠物审批气泡**（因审批可能来自其他 Bot 的后台事项），不弹系统通知以免遮挡主窗 | 正常更新角标 |
| 主窗口 `active` 且 `!modalCoversChat` 且 `currentBotId === event.botId` | 抑制（用户正在看该对话） | 抑制（用户正在看该审批卡片） | 无需增加（正在阅读） |

---

## 2. 宠物窗口设计

### 2.1 形象定位：全 Bot 共用 DeepBot 经典形象

- **统一主体**：所有 Bot 共用一个 DeepBot 经典形象——以 [avatar.ts](../apps/desktop/ui/theme/avatar.ts#L45-L52) 的 `jelly`（圆润果冻鲨鱼身 + 右倾背鳍）与品牌紫 `#6A2CF0`（参考 [deepbot-macos.svg](../apps/desktop/assets/deepbot-macos.svg)）为基准，在 Cairo / CoreGraphics / Direct2D 中绘制一致的 3D 果冻高光、底部通透反光与两颗白色胶囊眼。
- **不换形象，只做轻量来源标记**：
  - 宠物本体始终保持经典紫色果冻鲨鱼外观；
  - 在宠物左下/下方（或环形菜单的 Bot 切换按钮上）展示当前选定发信目标 Bot 的小型彩色指示点（`targetBot.color`），气泡弹出时在气泡顶部用彩色圆点 + Bot 名标明消息来源，做到「一眼认出是 DeepBot，又能分清是哪个 Bot」。

### 2.2 窗口几何、透明穿透与 Linux 双 Display 实现

严格承接可行性报告（实测）结论：

1. **Linux 同进程双 Display（实测通过）**：
   - 主窗口继续运行在默认 `GdkWaylandDisplay`（保留清晰字体、原生分数缩放与原生中文 IME）；
   - 启动宠物时探测顺序：
     1. 若默认 Display 本身是 `GdkX11Display`（纯 X11 会话）：校验 X11 根窗口 `_NET_WM_CM_S0` 拥有者（确保合成器在线以支持 RGBA 透明）；缺失则返回 `unavailable(x11_no_compositor)`；
     2. 若默认 Display 是 `GdkWaylandDisplay`（Ubuntu/Fedora 默认 GNOME）：读取 `$DISPLAY` 并调用 `gdk::Display::open` 打开 `GdkX11Display`（Xwayland）；失败（无 Xwayland）返回 `unavailable(wayland_without_xwayland)`；
     3. 后续 P2 如覆盖 KDE Plasma 6 / wlroots 纯 Wayland，仅在分派层新增 `layer_shell` 分支，上层零改动。
2. **窗口无边框、置顶、不占任务栏（实测通过）**：
   - `gtk_window_set_decorated(false)`、`gtk_window_set_resizable(false)`；
   - 挂载仅作用于宠物 Display 的 CSS：`window.deepbot-pet-window { background-color: transparent; box-shadow: none; border: none; }`；
   - 绘图区首步以 `CAIRO_OPERATOR_SOURCE` + `rgba(0,0,0,0)` 清空整帧；
   - 设置 EWMH 属性：`_NET_WM_WINDOW_TYPE = _NET_WM_WINDOW_TYPE_UTILITY`，向 Root 发送 `_NET_WM_STATE` 添加 `_NET_WM_STATE_ABOVE`、`_NET_WM_STATE_STICKY`、`_NET_WM_STATE_SKIP_TASKBAR`、`_NET_WM_STATE_SKIP_PAGER`。
3. **固定锚定透明画布 + 动态 `XShape` 点击穿透（规避 GTK 4.22 实测陷阱）**：
   - **架构选型对比**：
     - *方案 A（动态 Resize 窗口）*：展开气泡或环形菜单时改变窗口宽高并同步反算 `XMoveWindow` 保持宠物视觉不动。风险：Xwayland 下 Resize 与 Move 非原子，极易产生 1–2 帧跳动撕裂。
     - *方案 B（推荐：固定外接画布 + 动态 `cairo_region_t` 输入区）*：宠物窗口维持固定逻辑尺寸（`420 × 280` 逻辑像素），宠物本体锚定在画布中心下方 `(210, 196)`（本体交互圆半径 `40px`），上方预留气泡区（最高 `128px`），左右两侧对称预留环形菜单与 Bot 选择列表区（各 `160px`）。
   - **输入区域精确更新（实测关键）**：
     - 必须在 `GdkSurface` 上使用 **`connect_after("layout", ...)`** 挂接输入区域重算（可行性报告已实测：GTK 4.22 在 `layout` 阶段会重置 `ShapeInput` 为整窗矩形，必须后置覆盖）；
     - 每次气泡显隐、菜单展开/收起或选择面板切换时，重新计算 `cairo::Region`（宠物本体圆形扫描线矩形并集 ∪ 可见气泡圆角矩形 ∪ 展开时的 3 个环形按钮矩形 ∪ Bot 选择列表矩形）并调用 `surface.set_input_region(&region)`；
     - 所有透明空隙完全穿透到底层 IDE / 浏览器，实测可稳定维持精确拾取。
4. **修复主窗口聚焦假设（代码审查关键缺口）**：
   - 给 NSH 主窗口设置固定 CSS class（或在 `apps/desktop/src/` 缓存主窗口标识，排除 `.deepbot-pet-window`），更新 `apps/desktop/src/notifications.rs:674-682` 的 `focus_gtk_window()`，确保点击系统通知、点击宠物气泡或触发快捷输入时永远只唤起主窗口，绝不错误聚焦宠物窗口。

### 2.3 拖拽、自动吸边、位置持久化与多显示器适配

- **拖拽与点击区分**：
  - 监听 `GtkGestureDrag`（按下 `drag-begin` 记录全局指针与窗口原点，采用 `XTranslateCoordinates` + `XQueryPointer` 实测零漂移）；
  - 位移欧氏距离 `< 5px` 视为点击，不进入拖动；`>= 5px` 进入拖动状态并自动收起已展开的环形菜单，实时调用 `XMoveWindow` 跟手移动（按 monitor `scale_factor` 换算 X11 设备像素与逻辑坐标）。
- **贴边吸附规则**：
  - 松手时查询当前宠物中心所在的 `GdkMonitor` 几何区域与 `_NET_WORKAREA` 交集，得到可用工作区 `workArea = { x, y, width, height }`（自动避开顶栏与 Dock/任务栏）；
  - 计算宠物本体视觉外缘到工作区左/右边缘的距离：
    - `distLeft <= 48px` → 平滑缓动（`180ms` ease-out）吸附至左边缘（留 `8px` 呼吸缝），记录 `edge = "left"`；
    - `distRight <= 48px` → 平滑缓动吸附至右边缘（留 `8px` 呼吸缝），记录 `edge = "right"`；
    - 其余位置 → 钳制宠物本体完全位于 `workArea` 内部，记录 `edge = "free"`。
- **位置持久化数据结构（存入本地 `Preferences`）**：

```ts
export interface PetSavedPosition {
  /** 显示器连接器/型号标识（如 "DP-1" / "eDP-1" / "Virtual-2"），跨重启优先匹配 */
  monitorKey: string;
  edge: "left" | "right" | "free";
  /** 宠物本体中心在所在显示器工作区内的归一化比例 [0, 1] */
  relX: number;
  relY: number;
  /** 最近一次落位的逻辑全局坐标（作兜底参考） */
  absX: number;
  absY: number;
}
```

- **多屏热插拔与分辨率变化恢复**：
  - 监听显示器列表变更信号（Linux `GdkDisplay::monitors::items-changed`、macOS `NSApplicationDidChangeScreenParametersNotification`、Windows `WM_DISPLAYCHANGE`）；
  - 启动恢复与热插拔重定位逻辑：
    1. 优先按 `monitorKey` 查找原显示器；若存在，按 `edge`（贴边）或 `(relX, relY)` 还原并钳制在工作区内；
    2. 若外接屏已拔出，自动回落至主显示器（`monitors[0]`），沿用原 `edge` 与 `relY` 落位，绝不丢失在屏幕外；
    3. 设置页提供「重置宠物位置」（归位至主屏右下角安全吸边位置）。

### 2.4 主窗口关闭 / 最小化独立保活

- **最小侵入生命周期改造**（承接可行性报告 3.6 节）：
  - 在 `vendor/nsh-platform-linux/src/app.rs` 与 `vendor/nsh-platform-windows/src/window.rs` 中，为 `AppOptions` / 运行时窗口控制补充可动态开关的 `hide_on_close`（与 `vendor/nsh-platform-macos/src/app.rs:153` 的 `keep_alive_on_close` 语义一致）：
    - **仅当 `desktopPetEnabled === true && petAvailability.status === "active"` 时开启 `hide_on_close`**；
    - 拦截主窗口 `close-request`（Linux 返回 `Propagation::Stop` + `window.set_visible(false)`；Windows 拦截 `WM_CLOSE` 执行 `ShowWindow(SW_HIDE)`），QuickJS 状态机与 Node sidecar 全程保活；
    - 当用户未开宠物或宠物降级不可用时，关闭主窗口保持既有行为（直接退出进程与 sidecar），零行为回归。
  - **显式彻底退出入口**：
    - 主窗口 `Ctrl+Q` / `Cmd+Q`；
    - 宠物右键上下文菜单「退出 DeepBot」；
    - 两者均向宿主发送真正退出指令：先销毁宠物窗口，再解除 `hide_on_close` 并关闭主窗口，触发 `view.stop()` → sidecar `stdin` EOF 优雅释放 `agent.lock` 退出。

### 2.5 表情与状态动画系统

按单一优先级状态机驱动宠物动画（TSX 聚合全局状态，输出单个 `PetMood` 给原生层渲染）：

| 优先级 | `PetMood` | 触发条件 | 视觉表现（果冻鲨鱼本体） | 帧率策略 |
| --- | --- | --- | --- | --- |
| 1 | `recording` | 按住说话录音中 | 背鳍律动 + 身体微倾 + 外围随实时 `voice.level` 伸缩的紫色声波环（拖入取消区切换为红/灰色警示环） | 30fps（驱动声波） |
| 2 | `recognizing` | 语音识别上传/等待中 | 双眼微眯 + 头顶三点/轻柔光弧循环 | 24fps |
| 3 | `approval` | 存在未处理的待审批 `Attention`（非全局免打扰） | 琥珀/红双色呼吸光圈 + 轻快上下弹跳提醒 + 惊讶睁大眼 | 24fps（弹跳 3 次后转柔和脉冲） |
| 4 | `error` | 刚收到事项失败（持续 3s 后回落，保留角标） | 眉眼下垂/轻摇晃两下 | 30fps（3s 后回落） |
| 5 | `celebrate` | 刚收到事项完成（持续 2.5s 后回落） | 双眼弯成开心月牙弧 + 轻盈跃起 | 30fps（2.5s 后回落） |
| 6 | `working` | 任一活跃 Bot 处于 `typing`/`chatActivity` 或存在 `work.state === "open" && phase ∈ {queued,running,review}` | 双眼左右巡视 + 底部轻柔进度呼吸光晕 | 20fps |
| 7 | `dnd` | 全局免打扰或专注模式（且未完全隐藏） | 半闭眯眼 + 透明度降至 `0.72` + 静态省电 | 0fps（静态） |
| 8 | `idle` | 默认待机 | 极缓呼吸微浮 + 每 4–7s 自然眨眼一次；鼠标悬停宠物时双眼平滑跟随指针（复刻 `BotAvatar.tsx` 的临界阻尼弹簧 `glide`） | 仅眨眼/悬停时启帧，其余 0fps 零唤醒 |

### 2.6 全屏 / 专注自动隐藏策略（承接可行性报告发现 ①）

可行性报告已**实测**证实：在 GNOME Shell 50.1 / Mutter 50.1 下，Xwayland 宠物窗口位于 `layer=4`，会浮在第三方全屏 Wayland 应用（`layer=2`，如全屏视频/演示）上方。因此按平台能力做分层自动隐藏：

1. **自动全屏探测**：
   - **同进程主窗口全屏**：所有平台直接监听主窗口全屏态，开启「全屏自动隐藏」时立即隐藏宠物；
   - **纯 X11 会话**：通过 X11 属性事件（或 1s 低频轮询）检查 `_NET_ACTIVE_WINDOW` 的 `_NET_WM_STATE` 是否含 `_NET_WM_STATE_FULLSCREEN`，命中即切入 `paused(fullscreen)`，退出全屏立即恢复；
   - **Windows**：1s 低频调用 `SHQueryUserNotificationState`，命中 `QUNS_BUSY` / `QUNS_RUNNING_D3D_FULL_SCREEN` / `QUNS_PRESENTATION_MODE` 自动隐藏；
   - **macOS**：监听活跃空间变化与全屏窗口状态（或去掉 `FullScreenAuxiliary` 行为标志让系统全屏 Space 自动不显示宠物）；
   - **Linux Wayland + Xwayland 诚实兜底（实测边界）**：GNOME Wayland 不向普通应用暴露第三方窗口全屏状态，因此在设置项旁明确提示说明，并提供三项零摩擦手动方案：
     1. 宠物右键菜单一键「暂时隐藏（30 分钟 / 1 小时 / 直到恢复）」；
     2. 专注免打扰联动（开启专注模式自动隐藏宠物并静默通知）；
     3. 主窗口侧栏底部/状态区提供常驻「宠物已隐藏 · 点击恢复」胶囊，随时一键唤回。

---

## 3. 气泡与未读角标设计

### 3.1 气泡视觉结构与空间自适应

```
         ┌─────────────────────────────────────────┐
         │ ● 小波  [需要审批]                    × │  ← Bot 颜色点 + Bot 名称 + 类别胶囊 + 关闭按钮
         │ 终端请求执行：pnpm build --filter …      │  ← 最多 2 行截断（去 Markdown 噪声）
         │ ─────────────────────────────────────── │  ← 仅当存在合并消息时显示
         │ 还有 2 条未读 · 来自 小菜、架构师         │
         └───────────────────┬─────────────────────┘
                             ▼  (指向宠物本体)
                         [ 经典宠物 ] 🔴3
```

- **方向自适应**：默认在宠物正上方（间隔 `10px`）；当宠物距所在显示器工作区顶边 `< 128px` 时自动翻至宠物下方；水平中心与宠物对齐并向工作区左右边界钳制（距屏边至少留 `12px`），保证气泡永不裁切。
- **按 Bot 区分来源**：
  - 顶行左侧绘制 `8px` 实心圆点（填充 `event.botColor`）与加粗 `event.botName`；
  - 右侧按 `event.kind` 渲染语义胶囊：
    - `approval`：琥珀/红色描边与浅底「需要审批」
    - `work_failed`：红色「事项失败」
    - `work_done`：绿色「事项完成」
    - `ask`：蓝色「需要确认」
    - `message`：不显示额外标签，保持克制简洁
- **气泡停留与自动撤回规则**：

| 事件类别 | 自动消失时长 | 鼠标悬停行为 | 提前自动撤回条件 |
| --- | --- | --- | --- |
| `approval` | **常驻不自动消失** | 保持显示 | 用户点击跳转、点击 `×`、或后端该 `attention.state` 变为 `resolved`（含在手机端/T3/Herdr 已处理） |
| `work_failed` / `ask` | `10s` | 悬停暂停倒计时，移出后 `2s` 消失 | 用户点击跳转、点击 `×`、或对应 Bot 变为已读 |
| `work_done` / `message` | `6s` | 悬停暂停倒计时，移出后 `2s` 消失 | 用户点击跳转、点击 `×`、或对应 Bot 变为已读 |
| 语音发送回执（如「已发送给小波」） | `2.5s` | 悬停暂停 | 新业务气泡到达立即替换 |

### 3.2 气泡合并与抢占规则

同一时刻宠物仅展示 **1 个主气泡**，由前端 `PetBubbleQueue` 纯状态机管理：

1. **优先级抢占**：`approval (4) > work_failed (3) = work_done (3) > ask (2) > message (1) > voice_toast (0)`。
   - 当主气泡正在展示 `approval` 时，新到的低优先级消息**不会顶掉**审批气泡，而是累加进底部汇总栏（`还有 N 条未读 · 来自 …`）和角标；
   - 同优先级（或更高优先级）到达时，主气泡更新为最新一条，旧条若仍未读则计入汇总。
2. **同 Bot 连发合并**：同一 Bot 在当前气泡仍可见期间连发多条 `message`，原地替换为最新摘要，并在 Bot 名旁显示 `(+k)`，不重新制造动画跳闪。
3. **跨 Bot 并发合并**：多个非静音 Bot 短时间连续来消息时，主区域显示优先级最高/最新的一条，底部汇总行展示其余未读来源 Bot 名称（最多列 2 个，其余「等」）。

### 3.3 未读角标计算与同步

- **数据源严格对齐 `unread.ts`（代码审查保障）**：
  - 现有 `apps/desktop/ui/state/unread.ts` 以 Bot 为粒度维护 `isUnread(bot)`（支持多机同步 `readAt` / `markedUnread` 与本地降级），并不存在服务端按消息条数聚合的远端计数。
  - 因此宠物右上角角标定义与主窗口侧栏**100% 同源**：
    - `pendingApprovalCount`：全量活跃、非隐藏 Bot 中 `attention.state === "open"` 且属于审批类（且当前用户有权回答，遵循 `guestViewerOwnsAttention`）的数量；
    - `unreadBotCount`：全量活跃、非隐藏、**非静音（`!isBotNotificationMuted(bot.id)`）** Bot 中 `isUnread(bot) === true` 的数量；
    - **显示优先级**：
      1. `pendingApprovalCount > 0`：显示红色/琥珀高优角标（如 `!2`，超过 9 显示 `!9+`），宠物进入 `approval` 表情态；
      2. 否则若 `unreadBotCount > 0`：显示标准红色圆形/胶囊数字角标（`1`–`99+`）；
      3. 均为 `0`：隐藏角标。
- **已读自动清零**：当用户在主窗口打开某 Bot（或在其他设备上已读同步回来触发 `bot.readAt` 更新），或审批在任意端被处理完毕，角标与对应常驻气泡在下一帧立即同步更新或撤回。

### 3.4 点击跳转与交互约定

| 用户操作 | 行为 |
| --- | --- |
| 点击气泡主体 | ① 若主窗口隐藏/最小化则恢复并置前（仅聚焦主窗口）；② 调用 `openBot(bubble.botId)`（自动关闭阻塞弹窗并 `markRead`）；③ 若是 `work_done` / `work_failed` 且存在 `workId`，按需展开右侧「动态」或定位该事项；若为 `approval` / `ask`，对话滚动到底部直达卡片；④ 收起气泡 |
| 点击气泡 `×` | 仅收起当前气泡并记录 `dismissedBubbleId`，**不调用 `markRead`**，角标仍保留 |
| 点击宠物本体（左键单击） | 展开 / 收起环形菜单（若正在展开则收起） |
| 双击宠物本体 | 直接唤起并置前主窗口（聚焦当前主窗口对话） |
| 拖拽宠物本体（位移 `>= 5px`） | 拖动位置并松手贴边记位 |
| 右键宠物本体 | 打开原生精简菜单：显示主窗口、切换目标 Bot、专注/临时隐藏（30 分钟 / 1 小时 / 直到恢复）、偏好设置、退出 DeepBot |

---

## 4. 右侧环形菜单与 Bot 切换

### 4.1 扇形布局与边缘自适应镜像

```
  [常规 / 贴左边缘：向右展开]             [贴右边缘（右侧空间 < 110px）：自动向左镜像]

              (🎤) -50°                          -130° (🎤)
             /                                              \
  [宠物] ─── (⌨)   0°                              180° (⌨) ─── [宠物]
             \                                              /
              (●) +50°                           +130° (●)
              目标Bot                                 目标Bot
```

- **几何参数**：
  - 环心为宠物本体中心，展开半径 `R = 68px`，按钮直径 `38px`（热区 `42px`），3 个槽位夹角分别为 `-50°`（上：按住说话）、`0°`（中：快捷输入）、`+50°`（下：Bot 切换）；
  - 展开/收起采用 `160ms` ease-out 缩放 + 位移过渡动画；
  - 每次展开前检查宠物中心距所在显示器工作区右边界的距离：若 `< 110px`，自动镜像为左侧扇形（`-130° / 180° / +130°`），并同步更新 `cairo_region_t` 输入穿透区域。
- **自动收起**：点击宠物窗口外部（焦点/指针离开超 `4s` 且未在录音、或外部点击）、按下 `Esc`、或开始拖动宠物时自动收起；**录音进行中锁定不自动收起**，防止手抖打断录音。

### 4.2 三个核心入口交互定义

1. **按住说话（上槽位，麦克风图标）**：
   - 悬停 Tooltip（轻量绘制标签）：`按住向 <目标Bot名> 说话`；
   - 左键按下直接进入 `recording`，无需二次点击；详细流程见第 6 节。
2. **快捷输入（中槽位，键盘/消息图标）**：
   - 悬停标签：`给 <目标Bot名> 快捷输入`；
   - 点击收起环形菜单，并触发主窗口侧快捷输入（详见第 5 节）。
3. **Bot 切换（下槽位，当前目标 Bot 彩色徽章）**：
   - 按钮内部显示当前目标 Bot 的 `color` 圆点 + 名称首字（悬停显示完整名称）；
   - 点击后在按钮外侧展开轻量 **Bot 选择浮层（绘制在同一宠物透明画布内，并纳入 `cairo_region_t`）**：
     - 排序与侧栏完全一致：`pinnedBots` 优先，其次 `otherBots`（按最近活跃排序）；过滤 `hidden` 的 Bot；只读 Bot（如离线远端 Bot）置灰显示原因且不可选为发信目标；
     - 最多直接展示 6 个 Bot，超过时支持鼠标滚轮滚动；每行展示 `Bot 颜色圆点 + Bot 名称 + 未读小红点 + 当前勾选标记`；
     - 点击某 Bot 后立即更新 `petTargetBotId`、持久化至本地偏好、关闭选择浮层并轻闪确认。

### 4.3 `petTargetBotId` 状态与主窗口解耦规则

- 宠物维护独立的 `petTargetBotId`（存入本地 `Preferences`，缺省回退至主窗口 `currentBotId`，若该 Bot 被删除/隐藏/变只读则自动回退到首个可发信 Bot）；
- **单向独立，按需联动**：
  - 在宠物环形菜单里切换 `petTargetBotId`，**只改变宠物的「按住说话」与「快捷输入」目标**，不强行切走用户主窗口里正在浏览的对话；
  - 用户点击宠物的「快捷输入」时，主窗口侧明确切向 `petTargetBotId` 并准备发信；
  - 用户在主窗口正常切换 Bot 时，不覆盖用户在宠物上显式锁定的 `petTargetBotId`（避免用户刚固定把语音发给「小波」又被切主窗时意外改走）。

---

## 5. 快捷输入设计（规避 Xwayland 中文 IME 风险）

### 5.1 为什么不在宠物窗口内直接放文本框（承接可行性报告发现 ②）

可行性报告已指出：Linux 桌面宠物运行在 Xwayland（`GdkX11Display`）中，GTK4 文本框在 Xwayland 下对接 IBus / Fcitx5 中文输入法存在候选框位置偏移或无法切入中文的风险；而 DeepBot 主窗口运行在 **Native Wayland Display**（`GdkWaylandDisplay`）下，中文输入法完全原生正常。因此，快捷输入**必须落在主窗口原生表面内完成**。

### 5.2 两种主窗口侧实现方案对比

| 维度 | 方案 A：唤起主窗口 + 切换至目标 Bot + 自动聚焦现有 `Composer`（推荐首期） | 方案 B：唤起主窗口 + 在主窗口内弹出居中轻量 `QuickInputModal` |
| --- | --- | --- |
| 中文 IME 稳定性 | **100% 原生稳定**（Native Wayland / AppKit / Win32） | **100% 原生稳定** |
| 能力复用度 | **100% 复用现有 `Composer.tsx`**：支持多行、中文输入、剪贴板粘贴图片/文件、引用、草稿保留、只读态提示、回车发送 | 需另写输入框、只读判断与发送逻辑，无法顺手贴图/附件 |
| 上下文连贯性 | 发送后可直接看到目标 Bot 的流式思考与回复，符合用户日常发消息后的直觉 | 不打断主窗口底层原本停留的对话，但发完若想看回复还得再切过去 |
| 改动复杂度 | **极小**（仅给 `MessageInput` 增加可控聚焦钩子 + 主窗口唤起编排） | 中等（新增 Modal、状态与 Esc 关闭编排） |

### 5.3 推荐落地交互流程（方案 A + 预留低打断返回）

1. 用户在宠物环形菜单点击「快捷输入」→ 原生层发出 `PetEvent::QuickInput { target_bot_id }`；
2. TSX 端处理 `handlePetQuickInput(targetBotId)`：
   - 记住唤起前主窗口是否处于隐藏态（`wasMainHidden`）；
   - 通过原生层显示并置前主窗口（先 `set_visible(true)`，再 `present()` / `orderFront()`，仅聚焦主窗口）；
   - 若当前有打开的阻塞弹窗（如设置页/资料预览），先温和收起或保留？→ 遵循 `openBot()` 规则：若处于 `settings` 之外的内容弹窗则关闭，切到目标 Bot `openBot(targetBotId)`；
   - 触发一次 `focusComposerSignal`：在 `MessageInput.tsx`（[MessageInput.tsx](../apps/desktop/ui/components/MessageInput.tsx)）暴露 `ref` 并调用 `input.focus()`，光标自动落到「给 `<目标Bot名>` 发消息」输入框末尾；
   - 若该 Bot 有未发完的草稿，保留原草稿并把光标置尾，不丢失输入。
3. 用户用原生中文输入法输入内容，`Enter` 发送（沿用 `Composer` 既有提交行为）；
4. **快速回到后台**：若主窗口原本是隐藏状态（`wasMainHidden === true`），输入框为空时按 `Esc` 或点击主窗口关闭按钮即可再次隐藏回后台，宠物继续悬浮陪伴。
5. **未来演进预留**：若首期上线后用户高频反馈「快捷发一句不想切走主窗口当前正在看的会话」，可在第 4 阶段之后叠加方案 B（主窗口内轻量 `QuickInputModal`）作为设置可选项，复用同一套 `PetEvent::QuickInput` 事件契约。

---

## 6. 按住说话设计（录音与手机端语音识别复用）

### 6.1 复用手机端 ASR 的架构对比

手机端 [apps/mobile/ui/voice-config.ts](../apps/mobile/ui/voice-config.ts) 已实现小米 MiMo（`mimo-v2.5-asr`）、阿里云百炼（`qwen3-asr-flash`）与 DeepSeek（`/v1/tools/asr`）三大云端语音识别服务的完整纯 TS 封装，输入格式统一为 **16 kHz / 单声道 / 16-bit signed PCM WAV**（时长 `600ms–60s`，60s 体积 `< 2 MiB`）。

对比桌面端承载 ASR 请求与 API Key 存储的三条路径：

| 方案 | 音频采集 | ASR HTTP 请求 | API Key 存储 | 优缺点评估 | 结论 |
| --- | --- | --- | --- | --- | --- |
| **A. Rust `cpal` 录音 + 共享 `apps/shared/voice-config.ts` + Sidecar `packages/agent` 发起 ASR 与保管 `voice.json (0600)`** | Rust `cpal`（Linux/macOS/Windows 跨平台） | Node 24 sidecar 复用 `apps/shared/voice-config.ts` | `~/.deepbot/voice.json`（`0600`，跟随 `DEEPBOT_DATA_DIR`，API Key 绝不进 `Snapshot`） | ① **100% 遵守项目密钥安全红线**（与 `models.json`、`connectors.json` 同源）；② 桌面与手机共享同一份三家 ASR 纯逻辑，零分叉；③ 离线测试可直连 `127.0.0.1` 假 ASR 服务闭环验收；④ 仅需 3 条极薄协议命令 | **推荐采用** |
| **B. Rust `cpal` 录音 + 桌面 TSX `fetch` + NSH `Storage` 存 Key** | Rust `cpal` | 桌面 QuickJS `fetch`（需改 `apps/desktop/nsh.json` 开网络权限） | NSH `storage.json`（普通明文文件，非 `0600` 秘密库） | 密钥暴露在通用 UI 存储中，且不跟随 `DEEPBOT_DATA_DIR`，违背安全与隔离边界 | **不推荐** |
| **C. 全 Rust 实现录音 + HTTP 请求 + 文件存储** | Rust `cpal` | Rust 新增 `reqwest` + TLS 并重写三家 ASR 协议 | Rust 另写一套路径与文件管理 | 引入重 HTTP/TLS 编译依赖，与手机端 TS 逻辑双份维护容易漂移 | **不推荐** |

### 6.2 跨端共享抽取方案

1. 将 [apps/mobile/ui/voice-config.ts](../apps/mobile/ui/voice-config.ts) 迁移至 **`apps/shared/voice-config.ts`**（连同 `silentWav()` 一并迁入纯逻辑模块），确保零 DOM / 零 NSH / 零 Node 专属依赖（仅使用标准 Web API `URL`、`FormData`、`Blob`、`atob`/`btoa`，Node 24 与 QuickJS 均原生可用）；
2. `apps/mobile/ui/voice-config.ts` 保留一行 `export * from "../../shared/voice-config.ts";` 兼容层，保证 `apps/mobile` 全量测试零改动通过；
3. `packages/agent/src/runtime/voice.ts` 直接引入 `apps/shared/voice-config.ts`（或通过相对路径/workspace 解析）执行配置校验、请求构造、响应解析与错误翻译。

### 6.3 桌面端原生录音模块（`apps/desktop/src/voice.rs` → `DesktopVoice`）

- **音频采集栈**：引入轻量 Rust crate `cpal`：
  - Linux：走 ALSA / PulseAudio / PipeWire 默认输入设备；
  - macOS：CoreAudio（打包时在 `Info.plist` 补 `NSMicrophoneUsageDescription`）；
  - Windows：WASAPI。
- **实时处理流水线（独立采集线程，绝不阻塞 GTK/UI 主线程）**：
  1. 读取系统默认麦克风原始流（常见 `44.1kHz` / `48kHz` `f32`/`i16` 多声道）；
  2. 在采集回调中实时混为单声道并线性重采样为 `16kHz i16` PCM 存入有界缓冲（上限 `60s = 960,000 samples ≈ 1.92 MiB`，杜绝内存无限增长）；
  3. 每 `50ms` 计算当前帧 RMS 音量归一化值 `level ∈ [0.0, 1.0]`，经无界限丢弃通道推给宠物窗口绘制声波动画；
  4. 达到 `60s` 自动停止采集并发送 `VoiceNativeEvent::LimitReached`；
  5. `stop()` 时写入 44 字节标准 RIFF/WAVE 头，返回 `{ wav_base64, duration_ms }`；`cancel()` 立即释放麦克风设备句柄并丢弃缓冲。
- **错误码对齐手机端 `recorderErrorMessage`**：`not-allowed`、`blocked`、`audio-capture`、`busy`，确保桌面端报错文案与手机端一致。

### 6.4 按住说话完整状态机与边界处理

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> starting: 按住麦克风按钮 (校验已配置ASR & 非只读)
    starting --> recording: DesktopVoice.start() 成功
    starting --> idle: 权限/设备失败 或 启动期间松手/取消
    recording --> idle: 拖出取消区松手 / Esc / 中断 (voice.cancel)
    recording --> recognizing: 正常松手 或 达60s上限 (duration >= 600ms)
    recording --> idle: 时长 < 600ms (气泡提示"说话时间太短")
    recognizing --> idle: 识别成功 → 自动发送/填草稿 + 短暂回执气泡
    recognizing --> idle: 识别失败 / 超时(30s) / 断线 (气泡提示错误)
```

- **代际防竞态（复用手机端 `voice.ts` 的 `generation` 机制）**：每次开始录音递增 `generation`，异步识别返回时若用户已取消、切换或侧栏断线，严格丢弃过时结果，绝不发错 Bot 或重复发送；
- **拖离取消手势**：在宠物环形菜单按住麦克风按钮期间，若指针移离按钮中心 `>= 64px`（或在按住时按下 `Esc`），宠物声波与按钮立即变为红/灰警示态并显示提示「松手取消录音」，松手后调用 `DesktopVoice.cancel()`；
- **目标 Bot 与投递策略**：
  - 锁定**按下说话那一刻的 `petTargetBotId`**（识别期间即便切换目标也不串台）；
  - 若 `preferences().desktopPetVoiceAutoSend === true`（默认开启）且目标 Bot 可发送（在线、非只读、sidecar 已连接），识别成功后直接调用 `command({ type: "message.send", botId, threadId, text })`，并在宠物上方弹出 `2.5s` 回执气泡「已发给 `<Bot名>`：`<摘要>`」；
  - 若关闭自动发送，或识别完成瞬间目标 Bot 不可发送/断线，则唤起主窗口并将文本用 `joinTranscript` 填入该 Bot 的 `Composer` 草稿，避免语音心血丢失；
  - 若尚未配置 ASR 服务：按住按钮即弹出提示气泡「未配置语音识别，点击前往设置」，点击直达「我的设置 → 通用 → 语音识别」。

---

## 7. 设置开关、免打扰联动与 macOS / Windows 适配

### 7.1 设置页信息架构（最小打扰，融入现有「我的设置 → 通用」）

不新增零散的一级设置分类，直接在 [GeneralSettings.tsx](../apps/desktop/ui/features/settings/sections/GeneralSettings.tsx) 内将现有「系统通知」区平滑演进为三个清晰卡片组：

1. **通知与免打扰**（兼容保留全部现有 `testID`，零破坏现有 `settings-notifications` 场景）：
   - `桌面通知`（总开关 `desktopNotifications`，关闭即全局免打扰）
   - `仅在窗口未聚焦时提醒`（`desktopNotificationsOnlyWhenInactive`）
   - `专注免打扰`（快捷下拉/分段：`关闭` / `30 分钟` / `1 小时` / `持续开启`，开启后同步抑制系统通知与宠物主动气泡，并可联动隐藏宠物）
   - 说明文案明确标注：单 Bot 免打扰在侧栏右键菜单切换；审批类高优请求在开启宠物时会双通道提醒。
2. **桌面宠物**：
   - `启用桌面宠物`（`desktopPetEnabled`，默认 `false`；若 `probe().supported === false`，开关置灰并展示平台降级说明）
   - `运行状态`（只读状态行：如「运行中 · Linux Xwayland 悬浮模式」/「已暂停 · 专注模式隐藏」/「不可用 · 纯 Wayland 无 Xwayland，已自动降级为系统通知」，附「重置位置」按钮）
   - `全屏与专注时自动隐藏`（`desktopPetHideOnFullscreen`，默认 `true`；Linux Wayland 环境下副标题诚实提示「本机主窗口全屏与专注模式将自动隐藏；第三方全屏应用可通过右键菜单快速隐藏」）
   - `语音识别后直接发送`（`desktopPetVoiceAutoSend`，默认 `true`；关闭时填入主窗口草稿确认）
   - 说明行：开启桌面宠物时，关闭主窗口将最小化隐藏至后台，点击宠物或菜单可随时唤回；如需彻底退出请按 `Ctrl+Q` 或在宠物右键菜单点击「退出 DeepBot」。
3. **语音识别**（复用手机端 `AccountScreens.tsx` 的 `VoicePage` 交互模型）：
   - 识别服务分段选择：`小米 MiMo` / `阿里云百炼` / `DeepSeek`
   - API Key（密码掩码输入，已保存时占位符显示「已保存，留空保持不变」，绝不回显明文）
   - 模型名称（DeepSeek 隐藏，其余带常用快捷标签）、服务地址（带常用区域快捷标签）、识别语言（自动/中文/英文）
   - 「测试连接」（发送 1 秒静音 WAV 校验凭据与网络）与「保存」按钮。

### 7.2 偏好数据模型扩展（`apps/desktop/ui/state/preferences.ts`）

```ts
export interface Preferences {
  // 既有字段（完全保持兼容）
  autoOpenInfo: boolean;
  desktopNotifications: boolean;
  desktopNotificationsOnlyWhenInactive: boolean;
  mutedNotificationBotIds: string[];
  hiddenPeerDevices: string[];

  // 新增：桌面宠物与免打扰偏好（仅本机生效，不含敏感凭据）
  desktopPetEnabled: boolean;
  desktopPetHideOnFullscreen: boolean;
  desktopPetVoiceAutoSend: boolean;
  desktopPetTargetBotId: string;
  desktopPetPosition: PetSavedPosition | null;
  focusDndUntil: number | null; // null = 关闭，Infinity/-1 = 持续开启，时间戳 = 定时到期自动恢复
}
```

### 7.3 免打扰与全屏联动真值表

| 场景组合 | 宠物窗口可见性 | 宠物气泡 | 宠物角标 | 系统原生通知 |
| --- | --- | --- | --- | --- |
| 常规开启宠物 + 非免打扰 | 显示（`active`） | 普通/完成/失败/提问/审批均走气泡 | 实时显示 | **仅审批类双发** |
| 全局关闭 `desktopNotifications` | 按宠物开关保持显示（表情切 `dnd` 休眠态） | 静默不弹 | 仅静默更新数字 | 全部静默 |
| 开启「专注免打扰」（`focusDndUntil` 生效） | 若勾选「全屏与专注时自动隐藏」则隐藏（`paused(focus_dnd)`），否则切 `dnd` 态 | 静默不弹 | 静默更新（隐藏时不可见） | 全部静默 |
| 触发「全屏自动隐藏」（非专注免打扰） | 隐藏（`paused(fullscreen)`） | 不可见 | 不可见 | 普通与审批均按既有策略自动退回系统通知 |
| 手动点击「暂时隐藏宠物」（非免打扰） | 隐藏（`paused(manual_hide)`） | 不可见 | 不可见 | 自动退回系统通知 |
| 环境不支持（纯 Wayland 无 Xwayland / 无合成器） | 不创建（`unavailable`） | 不可用 | 不可用 | 全部自动退回系统通知 |

### 7.4 macOS 与 Windows 后续适配思路（与可行性报告 3.7 节一致）

Rust 原生层通过统一 Trait 隔离平台差异，使 TSX 状态机与交互逻辑零改动即可扩展至全平台：

```rust
pub trait PetPlatformBackend {
    fn probe() -> PetCapability;
    fn show(&mut self, state: &PetRenderState, pos: Option<&PetPosition>) -> Result<(), String>;
    fn hide(&mut self) -> Result<(), String>;
    fn update(&mut self, state: &PetRenderState) -> Result<(), String>;
    fn reset_position(&mut self) -> Result<PetPosition, String>;
    fn set_main_window_hide_on_close(&mut self, enabled: bool);
    fn quit_app(&mut self);
}
```

| 维度 | Linux（首期主力） | macOS（二期适配） | Windows（二期适配） |
| --- | --- | --- | --- |
| 悬浮窗口类型 | `GdkX11Display` + `gtk4::Window` + EWMH（`UTILITY` + `ABOVE`/`STICKY`/`SKIP_TASKBAR`） | `NSPanel`（`Borderless \| NonactivatingPanel`、`NSFloatingWindowLevel`、`clearColor`、`hasShadow = false`，复用已有 `objc2-app-kit`） | `CreateWindowExW`（`WS_POPUP` + `WS_EX_LAYERED \| TOPMOST \| TOOLWINDOW \| NOACTIVATE`） |
| 绘制与透明穿透 | Cairo RGBA + `GdkSurface::layout` 后置 `cairo::Region`（XShape） | CoreGraphics / `CALayer` 位图绘制；透明像素（alpha ≈ 0）AppKit 原生自动鼠标穿透 | `UpdateLayeredWindow` 32-bit 预乘 ARGB（alpha == 0 自动穿透），或 Direct2D + `WM_NCHITTEST` |
| 拖拽与多屏工作区 | `GtkGestureDrag` + `XMoveWindow` + `GdkDisplay::monitors` + `_NET_WORKAREA` | `mouseDown/mouseDragged` + `setFrameOrigin` + `NSScreen.screens.visibleFrame` | `SetWindowPos` + `EnumDisplayMonitors` + `rcWork` + Per-Monitor DPI v2 |
| 全屏自动隐藏 | 同进程全屏 + X11 `_NET_WM_STATE_FULLSCREEN` + Wayland 手动/专注兜底 | 去掉 `FullScreenAuxiliary` 使全屏 Space 自动隐藏 + 监听激活空间 | `SHQueryUserNotificationState` 探测 `QUNS_BUSY` / `QUNS_RUNNING_D3D_FULL_SCREEN` |
| 关闭主窗口保活 | `vendor/nsh-platform-linux/src/app.rs` 动态拦截 `close-request` 隐藏 | **已内置** `AppOptions::keep_alive_on_close`（仅需支持按开关动态切换） | `vendor/nsh-platform-windows/src/window.rs` 拦截 `WM_CLOSE` 转 `SW_HIDE` |
| 录音权限与采集 | `cpal`（PulseAudio / PipeWire / ALSA） | `cpal`（CoreAudio）+ `Info.plist` 添加 `NSMicrophoneUsageDescription` | `cpal`（WASAPI） |

---

## 8. 职责划分、协议改动与共享核心区域边界

### 8.1 桌面端 vs 后端职责边界

| 层级 | 所在目录 | 明确职责 | 明确不做 |
| --- | --- | --- | --- |
| **桌面原生层（Rust）** | `apps/desktop/src/pet/`、`apps/desktop/src/voice.rs`、`apps/desktop/src/notifications.rs`、`vendor/nsh-platform-*` | 平台能力探测；悬浮窗创建、Cairo 绘制（形象/表情/气泡/角标/环形菜单/Bot 选择列表/声波）、`XShape` 穿透、拖拽吸边、全屏检测；主窗口精准聚焦与按需关闭隐藏；`cpal` 麦克风采集与 WAV 编码 | 不做防打扰判断；不存 API Key；不直接访问 SQLite 或直接调 LLM/ASR HTTP |
| **桌面界面与状态层（TSX）** | `apps/desktop/ui/state/`、`apps/desktop/ui/services/`、`apps/desktop/ui/features/settings/`、`apps/desktop/ui/features/chat/` | 通知候选归一化、审批识别、防打扰与通道路由；聚合 `PetRenderState` 快照（防高频抖动 diff 后下推）；消费原生交互事件（跳 Bot、切目标、聚焦快捷输入、管理录音状态机）；设置页与偏好持久化 | 不手写平台窗口 FFI；不保存 ASR 明文密钥 |
| **跨端共享纯逻辑** | `apps/shared/voice-config.ts` | 统一维护三大 ASR 提供方配置、URL 白名单校验、请求构造、响应解析、错误翻译与 `silentWav()` | 无任何平台 IO 或状态副作用 |
| **Agent 后端（Sidecar）** | `packages/agent/src/runtime/voice.ts`、`protocol.ts`、`wire.ts` | **仅阶段 5 介入**：维护 `~/.deepbot/voice.json`（`0600` 权限，跟随 `DEEPBOT_DATA_DIR`）；对外暴露脱敏 `voiceConfig` 摘要；执行云端 ASR HTTP 请求（超时 `30s`、限制音频体积 `<= 4 MiB`） | **不感知桌面宠物窗口、位置、气泡、菜单或免打扰偏好**；不把 `voice.json` 纳入多机同步或快照明文 |

### 8.2 Rust 原生模块接口契约（`deepbot/native`）

在 [apps/desktop/src/lib.rs](../apps/desktop/src/lib.rs) 新增两个原生模块，沿用现有 `DesktopNotifications` 的异步事件拉取范式：

```rust
#[module]
pub struct DesktopPet;

#[module]
impl DesktopPet {
    pub async fn probe() -> PetCapability;
    pub async fn show(state: PetRenderState, position: Option<PetPosition>) -> PetOpResult;
    pub async fn hide() -> PetOpResult;
    pub async fn update(state: PetRenderState) -> PetOpResult;
    pub async fn reset_position() -> Result<PetPosition, String>;
    pub async fn set_hide_on_close(enabled: bool) -> Result<(), String>;
    pub async fn focus_main_window() -> Result<(), String>;
    pub async fn quit_app() -> Result<(), String>;
    pub async fn next_event() -> Option<PetNativeEvent>;
}

#[module]
pub struct DesktopVoice;

#[module]
impl DesktopVoice {
    pub async fn probe() -> VoiceCapability;
    pub async fn start() -> Result<(), String>;
    pub async fn stop() -> Result<RecordedWav, String>;
    pub async fn cancel() -> Result<(), String>;
    pub async fn next_event() -> Option<VoiceNativeEvent>;
}
```

关键载荷摘要：
- `PetRenderState`：`mood`、`badgeCount`、`approvalBadgeCount`、`targetBot: { id, name, color }`、`botOptions: [{ id, name, color, unread, disabledReason? }]`、`bubble?: { id, kind, botId, botName, botColor, title, body, count, moreSummary?, persistent }`、`voice?: { phase, elapsedMs, level, cancelling }`、`hideOnFullscreen`、`dnd`。
- `PetNativeEvent`（枚举标签）：`bubble_clicked { bubbleId, botId, workId?, attentionId? }`、`bubble_dismissed { bubbleId }`、`pet_double_clicked`、`quick_input_requested { targetBotId }`、`target_bot_selected { botId }`、`voice_hold_start { targetBotId }`、`voice_hold_cancel_zone { cancelling }`、`voice_hold_end { cancelled }`、`position_changed { position }`、`fullscreen_changed { active }`、`context_action { action: "show_main" | "pause_30m" | "pause_1h" | "pause_manual" | "open_settings" | "quit" }`、`window_lost { reason }`。

### 8.3 协议改动清单（仅阶段 5，前 4 阶段零改动）

严格按 `AGENTS.md` 要求说明旧数据迁移与断线重连语义：

1. **`packages/agent/src/protocol.ts` & `wire.ts` 增量定义**：
   - `Snapshot` 新增可选字段：`voiceConfig?: VoiceConfigSummary`（只含 `provider`、`language`、`providers: Record<VoiceProvider, { model, endpoint, hasApiKey }>`，**绝对不含 `apiKey`**）；
   - `Command` 新增 3 条：
     - `{ type: "voice.config.save"; config: VoiceConfigDraft }`（未填 `apiKey` 时保留原值）
     - `{ type: "voice.config.test"; config: VoiceConfigDraft }`（后端使用 `silentWav()` 发起测试，不落盘）
     - `{ type: "voice.transcribe"; wavBase64: string; durationMs: number }`（后端校验 base64 解码后 `<= 4 MiB` 且为合法 RIFF/WAVE 头）
   - `EventPayload` 新增 2 条：
     - `{ type: "voice.result"; requestId: string; ok: boolean; message: string }`
     - `{ type: "voice.transcribed"; requestId: string; ok: boolean; text?: string; message?: string }`
2. **旧数据迁移与向后兼容**：
   - 旧数据目录不存在 `~/.deepbot/voice.json` 时，后端自动返回默认未配置 `voiceConfig`，无需迁移脚本；
   - 文件权限写入统一为 `0600`（与 `models.json` 一致），损坏 JSON 时安全回退默认并在日志记告警，不阻断 sidecar 启动；
   - `Snapshot.voiceConfig` 为可选字段，手机端、旧版前端或协调服务遇到未知字段自动忽略，且 `voice.json` **不参与多机同步**。
3. **断线重连处理**：
   - 若 sidecar 在 `voice.transcribe` 进行中断开重启，`apps/desktop/ui/state/runtime.ts` 的断线处理会立即将该 `requestId` 标为失败，桌面语音状态机重置回 `idle` 并弹出错误气泡「连接已断开，请重试」；**绝不自动重试发消息**，防止重连后重复发送旧语音。

### 8.4 共享核心区域标注与串行/并行约束

对照 [BOT.md](../BOT.md) 与 [tools/verify/plan.mjs](../tools/verify/plan.mjs#L159-L167)，以下路径属于**共享核心区域**，涉及它们的开发单必须**严格排队串行**，且合并前按要求跑 `verify quick --all`：

| 共享核心区域 | 涉及阶段 | 验证要求 |
| --- | --- | --- |
| `apps/desktop/ui/state/`、`apps/desktop/ui/services/` | 单 1、单 2、单 3、单 4、单 5、单 6 | 触碰 `SHARED`，提交前跑全量回归或登记专项 `COVERAGE` |
| `apps/desktop/App.tsx`、`apps/desktop/ui/AppShell.tsx` | 单 1、单 2、单 4、单 5 | 共享入口，必须串行 |
| `apps/desktop/src/`、`apps/desktop/Cargo.toml`、`vendor/nsh-platform-linux/` | 单 2、单 3、单 4、单 5、单 6 | Rust 原生层与平台补丁，必须串行 |
| `packages/agent/src/protocol.ts`、`wire.ts`、`runtime/` | **仅单 5** | 跨端协议变更，触发 `agent-types`、`agent`、`desktop`、`mobile` 全套件 + `quick --all` |
| `apps/shared/voice-config.ts`、`apps/mobile/ui/voice-config.ts` | **仅单 5** | 双端共享文件，需同时跑 `mobile` 与 `desktop`、`agent` 套件 |

---

## 9. 后续开发拆单顺序与验收计划

整体拆为 **6 张依次可独立交付、独立验证的开发单**。主线串行推进（因共享桌面原生层与状态层）；其中**单 5 的 `apps/shared/voice-config.ts` 抽取 + `packages/agent` 语音接口**可在单 3/4 稳定后提前作为独立子任务与 UI 解耦开发，但合并仍按单 1 → 单 6 顺序验证。

```mermaid
flowchart LR
    T1["单 1\n通知分发层\n(路由/降级/审批双发)"]
    T2["单 2\n宠物窗口基础\n(双Display/拖动/点穿/保活/动画)"]
    T3["单 3\n气泡与未读角标\n(展示/合并/来源/跳转)"]
    T4["单 4\n环形菜单+快捷输入+Bot切换\n(扇形菜单/主窗聚焦输入)"]
    T5["单 5\n按住说话\n(cpal录音/共享ASR/协议)"]
    T6["单 6\n设置/免打扰/回归\n(全屏专注/verify全量覆盖)"]

    T1 --> T2 --> T3 --> T4 --> T5 --> T6
```

---

### 单 1：通知分发层（Notification Router 与审批双发）

- **目标**：在不引入宠物原生窗口的前提下，重构桌面通知链路为「候选归一化 → 防打扰过滤 → 通道路由器」，精准识别审批类通知并实现双发与自动降级纯逻辑，补齐 `attention.opened` 监听。
- **依赖**：无（首单，可在当前 `main` 直接开工）。
- **涉及共享核心区域**：是（`apps/desktop/ui/state/`、`apps/desktop/ui/services/`）。
- **改动文件范围**：
  - [ ] `apps/desktop/ui/state/desktop-notifications.ts`（扩展 `approval` 候选判定与通知路由器 `routeNotification`）
  - [ ] `apps/desktop/ui/state/runtime.ts`（为 `attention.opened` 与仅含 `attentions` 的 `thread.delta` 补发 transition）
  - [ ] `apps/desktop/ui/services/desktop-pet.ts`（新增 `DesktopPetTransport` 接口与 noop/测试桩封装）
  - [ ] `apps/desktop/ui/state/desktop-pet.ts`（新建宠物可用性状态机骨架与运行态降级回退）
  - [ ] `apps/desktop/tests/desktop-notifications.test.tsx`（补充路由矩阵、审批双发、降级与故障回退单测）
- **核心改动**：
  - [ ] 关联 `next.attentions` 精准识别 `approval` 候选（区分普通 `ask`）
  - [ ] 实现 `PetAvailability` 状态机与 `routeNotification` 路由真值表
  - [ ] 实现单 Bot 静音对普通消息静默但允许 `approval` 穿透、全局免打扰全静默规则
  - [ ] 默认宠物未启用时全部走系统通知，保证现有用户行为 100% 兼容
- **可观察结果**：现有系统通知行为完全不变；在测试桩注入 `pet = active` 时，普通消息只发宠物通道、审批消息双通道同时发、`pet = unavailable/paused` 时自动退回系统通知。
- **验收标准**：
  - [ ] **单元**：`pnpm --silent verify test desktop` 全部通过，覆盖 5 类通知 × 4 种宠物状态 × 防打扰组合断言
  - [ ] **实测**：`pnpm --silent verify quick --all` 全绿（特别核对既有 `settings-notifications`、`sidebar-mute`、`attention-ask` 场景无回归）
  - [ ] **性能**：`n/a: 本单仅纯 JS 内存状态路由，单次路由耗时微秒级且不引入额外定时循环或图形渲染`

---

### 单 2：宠物窗口基础（悬浮窗、双 Display、拖动吸边、点穿、多屏、表情与主窗保活）

- **目标**：在 Rust 原生层落地 Linux 悬浮宠物窗口与跨平台 Trait 骨架，实现深紫果冻鲨鱼经典形象、表情与状态动画、透明无边框置顶不占任务栏、拖动贴边记位、透明区点穿、多屏恢复、主窗口精准聚焦修复与关闭主窗隐藏保活。
- **依赖**：依赖单 1（对接 `DesktopPetTransport` 与 `PetAvailability`）。
- **涉及共享核心区域**：是（`apps/desktop/src/`、`apps/desktop/App.tsx`、`apps/desktop/Cargo.toml`、`vendor/nsh-platform-linux/`、`apps/desktop/ui/state/preferences.ts`）。
- **是否需要操作者审核**：**是（改了桌面交互与主窗口关闭行为，完成后请操作者核看原生截图与手感再进单 3）**。
- **改动文件范围**：
  - [ ] `apps/desktop/src/pet/`（新建 `mod.rs`、`linux.rs`、`draw.rs`、`stub.rs`，实现 `PetPlatformBackend`、同进程双 Display、Cairo 绘制、XShape `surface::layout` 后置穿透、拖拽吸边、多屏监听）
  - [ ] `apps/desktop/src/lib.rs`（注册 `DesktopPet` 原生模块）
  - [ ] `apps/desktop/src/notifications.rs`（修复 `focus_gtk_window()` 仅聚焦主窗口）
  - [ ] `apps/desktop/Cargo.toml`（Linux 按需增加极薄 X11 绑定）
  - [ ] `vendor/nsh-platform-linux/src/app.rs`（补充主窗口固定标识与可动态切换的 `hide_on_close` + 真正退出通路）
  - [ ] `apps/desktop/App.tsx`、`apps/desktop/ui/state/preferences.ts`、`apps/desktop/ui/state/desktop-pet.ts`（接入真实 `DesktopPet`、位置持久化、全局状态到 `PetMood` 映射）
  - [ ] Rust 单元测试与 `apps/desktop/tests/desktop-pet.test.tsx`
- **核心改动**：
  - [ ] Linux 能力探测（Xwayland 双 Display / 纯 X11 合成器校验 / 纯 Wayland 无 Xwayland 降级）
  - [ ] Cairo 绘制 DeepBot 经典紫色果冻鲨鱼与 8 种 `PetMood` 表情动画（含空闲 0fps 节能）
  - [ ] 拖拽跟手、松手 48px 吸边、位置持久化与多屏热插拔钳制
  - [ ] 宠物右键菜单（显示主窗口、退出 DeepBot）与双击唤回主窗口
  - [ ] 主窗口关闭拦截隐藏（仅在宠物激活时生效）与 `Ctrl+Q` / 右键彻底退出
- **可观察结果**：在隔离 GNOME Shell（Wayland + Xwayland）中开启宠物后，经典紫色果冻鲨鱼透明悬浮在活跃主窗口上方，Dock 无多余图标；拖动至右边缘自动吸附，重启复原坐标；透明角点击穿透命中主窗口；隐藏主窗口后宠物独立存活；纯 Wayland（`--no-x11`）启动无报错并准确报告 `wayland_without_xwayland`。
- **验收标准**：
  - [ ] **单元**：`cargo test --manifest-path apps/desktop/Cargo.toml --lib`（坐标吸边、多屏钳制、能力探测解析）+ `nsh test apps/desktop/tests/desktop-pet.test.tsx` 通过
  - [ ] **实测**：隔离无头 GNOME Shell 原生验证并附改前/改后成对截图：① 悬浮在主窗之上 + Dock 零残留图标；② 拖拽贴边后位置持久化复原；③ 主窗口隐藏后宠物独立存活；④ `--no-x11` 纯 Wayland 自动降级日志证据；⑤ `pnpm --silent verify quick --all` 全绿
  - [ ] **性能**：测量宠物闲置待机态（无新消息、无悬停）连续 30 秒 CPU 占用增量（对比改动前基线，`idle` 态不应有持续 60fps 轮询，单进程增量 `< 1%` CPU；拖动/动画态帧率稳定 `24–30fps` 不掉帧）

---

### 单 3：气泡与未读角标（展示、合并、来源区分与点击跳转）

- **目标**：在宠物窗口上实现通知气泡与右上角未读/审批角标，完成同 Bot 与跨 Bot 合并、审批常驻气泡、点击气泡精准唤醒主窗跳对应 Bot/事项以及与侧栏已读状态 100% 同步。
- **依赖**：依赖单 1、单 2。
- **涉及共享核心区域**：是（`apps/desktop/src/pet/`、`apps/desktop/ui/state/`）。
- **是否需要操作者审核**：**是（气泡视觉排版、截断与交互体验请操作者看截图确认）**。
- **改动文件范围**：
  - [ ] `apps/desktop/ui/state/pet-bubbles.ts`（新建纯状态机：队列优先级、同 Bot/跨 Bot 合并、停留倒计时、审批常驻与自动撤回）
  - [ ] `apps/desktop/ui/state/desktop-pet.ts`（接入 `isUnread` 与待审批数聚合角标，处理 `bubble_clicked` / `bubble_dismissed`）
  - [ ] `apps/desktop/src/pet/draw.rs`、`linux.rs`（绘制自适应方向气泡、来源色点与标签、右上角数字/审批角标，动态刷新 `XShape` 输入区域与悬停暂停倒计时）
  - [ ] `apps/desktop/tests/pet-bubbles.test.tsx`（单测覆盖合并、抢占、角标同步、点 `×` 不标已读、审批已处理自动撤回）
- **核心改动**：
  - [ ] 气泡自动上下翻转与左右防裁切布局
  - [ ] 优先级抢占（审批不被普通消息顶掉）、同 Bot 连发合并与跨 Bot 汇总行
  - [ ] 未读角标与 `unread.ts` 及静音规则严格对齐
  - [ ] 点击气泡唤醒主窗口并跳转目标 Bot/事项/审批卡片；点击 `×` 仅收起不标已读
- **可观察结果**：非当前 Bot 来新消息时宠物上方弹出带来源 Bot 颜色点与名称的气泡、右上角出现未读角标且不再重复弹系统通知；审批类消息同时弹出常驻审批气泡与系统通知；点击气泡后主窗口自动置前并切到该 Bot、角标立即清零。
- **验收标准**：
  - [ ] **单元**：`nsh test apps/desktop/tests/pet-bubbles.test.tsx` + `desktop-notifications.test.tsx` 全绿
  - [ ] **实测**：隔离无头 GNOME Shell 驱动假模型回复与提问/审批场景，附改前/改后原生截图（气泡展开含来源颜色点与角标 + 点击气泡后主窗口切到目标 Bot 且角标清零）；`pnpm --silent verify quick` 全绿
  - [ ] **性能**：单次气泡更新重绘耗时 `< 4ms`（Cairo 绘制日志实测），快速连发 20 条消息经合并后仅触发有界重绘，不产生内存增长或界面卡顿

---

### 单 4：环形菜单 + 快捷输入 + Bot 切换

- **目标**：实现宠物右侧自适应扇形环形菜单（贴右自动向左镜像）、多 Bot 统一切换选择器（独立维护 `petTargetBotId`），以及主窗口侧「快捷输入」自动唤起与焦点直达（彻底规避 Xwayland 中文 IME 风险）。
- **依赖**：依赖单 2、单 3。
- **涉及共享核心区域**：是（`apps/desktop/src/pet/`、`apps/desktop/ui/components/MessageInput.tsx`、`apps/desktop/ui/features/chat/Composer.tsx`、`apps/desktop/ui/state/`）。
- **是否需要操作者审核**：**是（环形菜单动效、镜像方向与快捷输入闭环需操作者看截图确认）**。
- **改动文件范围**：
  - [ ] `apps/desktop/src/pet/draw.rs`、`linux.rs`（绘制 3 槽位扇形环形菜单、贴边自动镜像、轻量 Bot 选择列表及点击命中/穿透区域动态更新）
  - [ ] `apps/desktop/ui/state/desktop-pet.ts`（维护 `petTargetBotId` 持久化与回退逻辑，处理 `target_bot_selected`、`quick_input_requested`）
  - [ ] `apps/desktop/ui/components/MessageInput.tsx`、`apps/desktop/ui/features/chat/Composer.tsx`（增加可控聚焦钩子 `requestComposerFocus()` 与 `wasMainHidden` Esc 快捷回退支持）
  - [ ] `apps/desktop/tests/desktop-pet.test.tsx`（补充 Bot 切换过滤/排序/独立性、快捷输入聚焦行为单测）
- **核心改动**：
  - [ ] 单击宠物展开/收起扇形菜单（上：麦克风占位/就绪态；中：快捷输入；下：目标 Bot 切换）
  - [ ] 右侧边缘自动镜像向左展开，点击透明外部或按 `Esc` 自动收起
  - [ ] Bot 选择列表支持置顶优先、过滤隐藏、置灰只读、选中持久化且不打断主窗当前阅读
  - [ ] 快捷输入唤起主窗口切换目标 Bot 并自动聚焦原生输入框（保留已有草稿）
- **可观察结果**：单击宠物展开扇形菜单，靠右吸边时自动向左展开不裁切；在菜单中切换目标 Bot 后底部槽位颜色同步变化；点击快捷输入立即拉起主窗口并聚焦到目标 Bot 输入框，可直接原生中文输入并回车发送。
- **验收标准**：
  - [ ] **单元**：`nsh test apps/desktop/tests/desktop-pet.test.tsx` + Rust 扇形命中与镜像坐标单测全绿
  - [ ] **实测**：隔离无头 GNOME Shell 原生实测并附成对截图：① 自由位置右侧展开环形菜单；② 贴右边缘左侧镜像展开 + Bot 选择列表；③ 点击快捷输入拉起主窗口聚焦目标 Bot 输入框并发送消息；`pnpm --silent verify quick` 全绿
  - [ ] **性能**：环形菜单展开/收起 `160ms` 动画维持 `>= 24fps`，且展开前后透明空隙 `XShape` 穿透拾取无退化

---

### 单 5：按住说话（跨端 ASR 复用、Rust `cpal` 录音与 Sidecar 转写协议）

- **目标**：抽取手机端 `voice-config.ts` 到 `apps/shared/` 供全端复用，在 Rust 层落地跨平台 `cpal` 麦克风采集与实时音量波形，在 `packages/agent` 落地 `voice.json (0600)` 凭据管理与云端 ASR 识别命令，打通宠物环形菜单「按住说话 → 松手识别 → 自动发给目标 Bot / 填草稿」完整闭环。
- **依赖**：依赖单 4（环形菜单麦克风槽位与 `petTargetBotId` 已就绪）。
- **涉及共享核心区域**：是（**本系列唯一触碰通信协议的单**：`apps/shared/`、`apps/mobile/ui/voice-config.ts`、`packages/agent/src/protocol.ts`、`wire.ts`、`runtime/`、`apps/desktop/src/`、`apps/desktop/Cargo.toml`）。
- **是否需要操作者审核**：**是（涉及协议变更、音频硬件采集与首次依赖引入）**。
- **改动文件范围**：
  - [ ] `apps/shared/voice-config.ts`（从 `apps/mobile/ui/voice-config.ts` 抽离纯逻辑与 `silentWav()`）
  - [ ] `apps/mobile/ui/voice-config.ts`（改为薄 re-export，保持移动零破坏）
  - [ ] `packages/agent/src/protocol.ts`、`wire.ts`、`runtime/voice.ts`、`runtime/app.ts`（新增 `voice.json (0600)` 存取、`voice.config.save` / `voice.config.test` / `voice.transcribe` 与响应事件）
  - [ ] `apps/desktop/Cargo.toml`、`apps/desktop/src/voice.rs`、`apps/desktop/src/lib.rs`（引入 `cpal`，实现 16kHz mono WAV 录音、60s 上限、实时 RMS 电平推送）
  - [ ] `apps/desktop/ui/state/desktop-voice.ts`、`apps/desktop/ui/state/desktop-pet.ts`、`apps/desktop/src/pet/draw.rs`（录音状态机、声波动画、拖离取消、识别自动发送或回落草稿）
  - [ ] 对应单测：`packages/agent/tests/voice.test.ts`、`apps/desktop/tests/desktop-voice.test.tsx`、Rust WAV 编码与重采样单测
- **核心改动**：
  - [ ] `apps/shared/voice-config.ts` 三端复用，验证 `mobile` 套件零回归
  - [ ] 后端 `~/.deepbot/voice.json` 严格 `0600` 权限，API Key 永不进 `Snapshot`、账本与日志
  - [ ] 按住录音、实时声波、`>= 64px` 拖离取消、`< 600ms` 过短提示、`60s` 自动上限、断线不重发
  - [ ] 识别成功后按开关自动发给按下时刻锁定的 `petTargetBotId`（或填入草稿）并弹简短回执气泡
- **可观察结果**：配置好语音识别后，在宠物环形菜单按住麦克风说话可见声波律动，拖离可取消，松手后自动识别并发送到指定 Bot（气泡回显已发送摘要）；未配置时点击引导前往设置。
- **验收标准**：
  - [ ] **单元**：`pnpm --silent verify test agent-types agent desktop mobile` 全部通过（含本地 `127.0.0.1` 假 ASR HTTP 服务测试 MiMo / 百炼 / DeepSeek 请求格式、错误码、超限拦截与 `0600` 权限）
  - [ ] **实测**：① 隔离实例中用模拟 WAV 注入 + 本地假 ASR 服务跑通端到端识别与发送，附录音态/识别态/回执气泡原生截图；② `pnpm --silent verify quick --all` 全绿；③ **真实硬件麦克风冒烟**（隔离环境无真实麦克风，需在实机上由操作者或本机环境手工做一次真实按住说话→识别→发送验证，严禁把假音频注入宣称为物理麦克风已通过）
  - [ ] **性能**：16kHz mono 重采样与 60s 缓冲内存上限严格 `<= 4 MiB`（`cargo test` 断言）；松手停止录音至发出 HTTP 请求延迟 `< 100ms`

---

### 单 6：设置页整合、免打扰 / 全屏联动与全量回归验收

- **目标**：在「我的设置 → 通用」完整落地桌面宠物开关、运行/降级状态展示、位置重置、专注免打扰、全屏自动隐藏与语音识别配置 UI；补齐平台全屏检测与专注隐藏联动；在 `tools/verify/` 与 `.agents/skills/verify-deepbot/` 登记新场景与 `COVERAGE`，完成全量回归。
- **依赖**：依赖单 1–5 全部完成。
- **涉及共享核心区域**：是（`apps/desktop/ui/features/settings/`、`apps/desktop/ui/state/`、`apps/desktop/src/pet/`、`tools/verify/plan.mjs`）。
- **改动文件范围**：
  - [ ] `apps/desktop/ui/features/settings/sections/GeneralSettings.tsx`（及拆分的子组件 `DesktopPetSettings.tsx`、`VoiceSettings.tsx`）
  - [ ] `apps/desktop/src/pet/linux.rs`（补齐同进程主窗全屏感知与纯 X11 `_NET_WM_STATE_FULLSCREEN` 探测）
  - [ ] `apps/desktop/ui/state/desktop-pet.ts`、`desktop-notifications.ts`（联调 `focusDndUntil` 定时到期恢复、全屏暂停与系统通知回退）
  - [ ] `tools/verify/scenarios/desktop-pet.json`、`tools/verify/plan.mjs`（登记 `COVERAGE`）、`.agents/skills/verify-deepbot/features/desktop-pet.md` 与 `features/README.md`
  - [ ] `apps/desktop/tests/desktop-pet-settings.test.tsx`
- **核心改动**：
  - [ ] 设置页完整展示能力探测与降级文案、宠物开关、位置重置、专注免打扰定时与语音配置测试保存
  - [ ] 主窗口全屏 / 专注模式自动隐藏宠物并按真值表联动通知通道；退出后自动恢复
  - [ ] 宠物右键菜单「暂时隐藏 30 分钟 / 1 小时 / 直到恢复」与主窗口恢复入口闭环
  - [ ] 新增 `desktop-pet` 自动化验收场景并纳入 `verify quick` 增量计划
- **可观察结果**：用户在「我的设置 → 通用」可一站式配置通知、免打扰、桌面宠物与语音识别；主窗口进入全屏或开启专注免打扰时宠物自动隐藏、退出后恢复；不可用环境清晰提示降级原因不报错。
- **验收标准**：
  - [ ] **单元**：`pnpm --silent verify test` 全 5 个离线套件（`agent-types`、`agent`、`desktop`、`mobile`、`verify`）全部通过
  - [ ] **实测**：① 新增 `desktop-pet` 场景在隔离无头 GNOME Shell 下通过，附改前/改后设置页与全屏隐藏/恢复成对原生截图；② 跑一次 `pnpm --silent verify quick --all` 全量回归绿灯；③ 核对 `uncovered` 为空
  - [ ] **性能**：全屏状态探测（纯 X11 1s 轮询）与专注倒计时定时器无泄漏（隐藏/关闭宠物时立即清理定时器），整应用回归期间内存与 CPU 较基线无明显退化

---

## 10. 关键风险、未证明项与后续演进

1. **已证明部分（基于可行性报告实测）**：
   - Ubuntu 默认 GNOME（Wayland + Xwayland）同进程双 Display（主窗原生 Wayland + 宠物 X11/Xwayland）的无边框透明、始终置顶、不占任务栏、拖拽吸边记位、动态 `XShape` 透明穿透、多屏定位、主窗口隐藏保活均已**实测通过**；
   - 纯 GNOME Wayland（`--no-x11`）无法置顶/定位/隐任务栏，自动降级系统通知已**实测确认**。
2. **尚未在真实环境证明的部分（须在对应开发单验收补齐）**：
   - **分数缩放（125%/150%）下的 Xwayland 坐标换算与清晰度**：需在单 2 实测开启分数缩放时的拖拽跟手与吸边偏移；
   - **纯 X11 无合成器环境探测（`_NET_WM_CM_S0`）与全屏属性订阅**：需在单 2 / 单 6 用真实 X11 会话或 Xvfb 核验；
   - **Linux 物理麦克风在 PipeWire / PulseAudio 下的 `cpal` 采集与设备热拔插**：隔离无头环境无真实声卡，需在单 5 做本机实机冒烟；
   - **macOS 与 Windows 原生宠物实现**：本文已完成 Trait 与 API 架构对齐，具体原生编译与实机手感受限于当前开发机（Ubuntu Linux），安排在 Linux 主线 6 单验收稳定后按第 7.4 节单独开端侧适配单实施。
3. **远期可选演进（不阻塞首期 6 单）**：
   - KDE Plasma 6 / wlroots 纯 Wayland 下的 `gtk4-layer-shell` 可选后端；
   - 主窗口内轻量悬浮快捷输入条（不切走当前浏览 Bot）作为可选项；
   - 桌面主窗口 `Composer` 复用 `DesktopVoice` 增加语音输入按钮；
   - 贴边半隐「偷看模式」（专注/看视频时宠物缩进屏幕边缘只露 12px 背鳍，不完全消失）。
