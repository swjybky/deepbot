# DeepBot 桌面宠物（悬浮窗）可行性验证报告

> 对应阶段：第一阶段可行性验证（只读调研 + 隔离原型实测，未修改任何业务代码）
> 本机实测环境：Ubuntu Linux（内核 `7.0.0-48-generic`），当前会话 `XDG_SESSION_TYPE=wayland`、`XDG_CURRENT_DESKTOP=ubuntu:GNOME`、`WAYLAND_DISPLAY=wayland-0`、`DISPLAY=:0`（启用 Xwayland），GNOME Shell `50.1` / Mutter `50.1`，GTK `4.22.4`（`gtk4-wayland` + `gtk4-x11`），Xwayland `24.1.10`
> 隔离实测环境：独立 `dbus-run-session` + 无头 `gnome-shell --headless --wayland`（单屏 `1280x800`、双屏 `1280x800×2` 及 `--no-x11` 纯 Wayland 模式），零接触真实 `~/.deepbot` 与运行中桌面会话
> 原生截图证据目录：`/var/tmp/deepbot-verify-1000/evidence/desktop-pet-feasibility/`（临时原型源码 `/tmp/deepbot-pet-proto/` 验证后已删除）
> 事实标签：下文每项结论均标明 **实测**（本机实际运行验证）、**代码审查**（核对仓库源码）或 **推断**（基于平台 API/协议规范分析）。

---

## 1. 总结结论

**总体判断：部分可行（主流桌面环境可完整落地，纯 GNOME Wayland 无 Xwayland 场景不可行并须自动降级）。**

| 运行环境 | 可行性 | 核心能力达标情况 | 结论与策略 |
| --- | --- | --- | --- |
| **Linux · Wayland + Xwayland**（如 Ubuntu/Fedora 默认 GNOME，**本机实测**） | **可行** | 无边框透明、始终置顶、拖拽记位吸边、透明区穿透、多屏、独立于主窗口 **全部实测通过** | **主推方案**：同进程双 Display（主窗口保持原生 Wayland，宠物窗口走 `GdkX11Display` / Xwayland） |
| **Linux · 纯 X11 会话**（启用合成器，推断） | **可行** | 与 Xwayland 走同一套 GTK4 X11 + EWMH + XShape 实现，无需双 Display | 复用同一套 X11 后端；启动前探测 `_NET_WM_CM_S0` 确认合成器存在 |
| **Linux · 纯 Wayland 无 Xwayland**（GNOME `--no-x11`，**实测**） | **不可行** | GNOME/Mutter 不提供 `zwlr_layer_shell_v1` 与全局窗口坐标协议，**无法置顶、无法定位吸边、无法隐藏任务栏图标** | 启动能力探测识别无 X11 Display，**自动降级为系统原生通知** |
| **Linux · 纯 Wayland（KDE Plasma 6 / wlroots 系，推断）** | **有条件可行** | 合成器支持 `zwlr_layer_shell_v1`（可置顶/锚点定位/穿透），但不覆盖 GNOME | 作为后续可选后端（`gtk4-layer-shell`），不阻塞首期落地 |
| **macOS**（代码审查 + API 推断） | **完全可行** | `NSPanel` + `Borderless` + `clearColor` + `NSFloatingWindowLevel` + 自动透明穿透 + NSH 已有 `keep_alive_on_close` | 同进程 Rust 原生层（复用已有 `objc2-app-kit`） |
| **Windows**（代码审查 + API 推断） | **完全可行** | `WS_POPUP` + `WS_EX_LAYERED \| TOPMOST \| TOOLWINDOW \| NOACTIVATE` + `UpdateLayeredWindow` / DirectComposition | 同进程 Rust 原生层（Win32 API） |

**推荐实现路径**：在 `apps/desktop/src/` 新增跨平台 Rust 原生模块（`DesktopPet`，通过 `deepbot/native` 暴露给 TSX），配合在 `vendor/nsh-platform-linux` 与 `vendor/nsh-platform-windows` 补齐与 macOS 对齐的 `keep_alive_on_close`（关闭主窗口改为隐藏、保活 sidecar）。Linux 下采用**同进程双 Display（主窗口原生 Wayland + 宠物窗口 X11/Xwayland）**，探测到无 Xwayland 或无合成器时自动退回现有系统通知。

---

## 2. 本机环境与现有代码基线

### 2.1 本机桌面协议实测探测（实测）

1. **会话类型**：`XDG_SESSION_TYPE=wayland`、`XDG_CURRENT_DESKTOP=ubuntu:GNOME`、`WAYLAND_DISPLAY=wayland-0`、`DISPLAY=:0`。
2. **GNOME Shell 50.1 Wayland `wl_registry` 全局协议清单（实测）**：
   - 已暴露：`wl_compositor v6`、`wl_subcompositor v1`、`xdg_wm_base v7`、`gtk_shell1 v7`、`xdg_activation_v1 v1`、`zxdg_output_manager_v1 v3`、`wp_fractional_scale_manager_v1 v1` 等 41 个协议。
   - **未暴露**：`zwlr_layer_shell_v1`、`ext_layer_shell`、任何全局窗口定位/置顶协议。
3. **Xwayland（`DISPLAY=:0`）EWMH 能力（实测 `xprop -root _NET_SUPPORTED`）**：
   - 完整支持 `_NET_WM_STATE_ABOVE`、`_NET_WM_STATE_STICKY`、`_NET_WM_STATE_SKIP_TASKBAR`、`_NET_WM_STATE_SKIP_PAGER`、`_NET_WM_WINDOW_TYPE_UTILITY`、`_NET_WM_WINDOW_TYPE_DOCK`、`_NET_MOVERESIZE_WINDOW`、`_NET_WORKAREA` 等核心 EWMH 原子。

### 2.2 现有 NSH 与 DeepBot 原生能力盘点（代码审查）

- **NSH `nsh/desktop` 能力边界**（[desktop.d.ts](../apps/desktop/.nsh/types/nsh/desktop.d.ts)、[chrome.rs](../vendor/nsh-platform-linux/src/chrome.rs#L182-L205)）：
  - NSH 是单主窗口框架，TSX 层无「新建第二窗口」「无边框透明背景」「自定义输入穿透区域」接口。
  - Linux 端 `DesktopCommand::SetLevel(_)` 为空实现（源码注释 `// GTK 4 has no window levels.`），`SetFrame` 仅支持修改尺寸、忽略 `(x, y)` 定位。
  - macOS 端（[macos/chrome.rs](../vendor/nsh-platform-macos/src/chrome.rs#L327-L347)）和 Windows 端（[windows/chrome.rs](../vendor/nsh-platform-windows/src/chrome.rs#L377-L395)）已实现了 `WindowLevel::Floating` 与 `SetFrame(x, y, w, h)`，但同样仅作用于单一主窗口且无透明穿透。
- **桌面原生 Rust 层扩展机制**（[apps/desktop/src/lib.rs](../apps/desktop/src/lib.rs)、[apps/desktop/Cargo.toml](../apps/desktop/Cargo.toml)）：
  - DeepBot 已通过 `#[native_module("deepbot/native")]` 挂载 `Agent`、`DesktopNotifications`、`FolderPicker` 等原生模块，直接依赖 `gtk4 = "0.11"`（Linux）、`objc2-app-kit = "0.3"`（macOS），且 `.cargo/config.toml` 已将四个 `vendor/nsh-*` crate 覆写到本地。
  - 这意味着桌面端既可直接调用 GTK4 / AppKit / Win32 建独立原生窗口，也可对 `vendor/nsh-platform-*` 做极小补丁补齐关闭保活能力。
- **现有通知与防打扰体系**（[apps/desktop/src/notifications.rs](../apps/desktop/src/notifications.rs)、[apps/desktop/ui/state/desktop-notifications.ts](../apps/desktop/ui/state/desktop-notifications.ts)）：
  - 已具备跨平台原生通知（Linux Freedesktop D-Bus、macOS `UNUserNotificationCenter`、Windows WinRT Toast）与 `evaluateNotificationPolicy`（全局开关、Bot 静音、仅非活跃时提醒、当前焦点对话抑制、3 秒冷却）。
  - 注意：`apps/desktop/src/notifications.rs:674-682` 的 `focus_gtk_window()` 当前直接从 `gtk4::Window::list_toplevels()` 取首个可见窗口调用 `present()`，引入宠物窗口后需改为精准定位主窗口。

---

## 3. 七项核心验证点实测结果与分析

### 3.1 验证点 ①：无边框、透明背景、始终置顶的小窗口（实测：X11/Xwayland 通过，纯 Wayland 置顶不通过）

- **同进程双 Display 关键突破（实测）**：
  - 在默认 Wayland 会话下，同一 GTK 4.22.4 进程打开 `gdk_display_get_default()`（`GdkWaylandDisplay`）承载主窗口（`GdkWaylandToplevel`），同时调用 `gdk_display_open($DISPLAY)` 打开 `GdkX11Display` 并通过 `gtk_window_set_display()` 创建宠物窗口（`GdkX11Toplevel`）。
  - 实测两者在同一 GLib 主循环下稳定共存渲染，主窗口完全保留原生 Wayland 体验（清晰字体、分数缩放、原生 IME）。
- **无边框 + 透明背景（实测）**：
  - `gtk_window_set_decorated(FALSE)`、`gtk_window_set_resizable(FALSE)`，对该 Display 挂载 CSS `window.deepbot-pet-window { background-color: transparent; box-shadow: none; border: none; }`，绘图区以 `CAIRO_OPERATOR_SOURCE` + `rgba(0,0,0,0)` 清屏。
  - 实测呈现纯 RGBA 透明悬浮效果，无边框、无系统阴影、无白底矩形，底层窗口内容清晰透出。
- **始终置顶 + 不占任务栏 + 跨工作区（实测）**：
  - 获取 `gdk_x11_surface_get_xid(surface)` 后设置 `_NET_WM_WINDOW_TYPE = _NET_WM_WINDOW_TYPE_UTILITY`，并向 Root 窗口发送 `_NET_WM_STATE` ClientMessage 添加 `_NET_WM_STATE_ABOVE`、`_NET_WM_STATE_STICKY`、`_NET_WM_STATE_SKIP_TASKBAR`、`_NET_WM_STATE_SKIP_PAGER`。
  - GNOME Shell 50.1 实测窗口属性与层级：
    - 主窗口（Native Wayland）：`hasFocus=true, above=false, layer=2 (NORMAL), idx=0`
    - 宠物窗口（X11/Xwayland）：`hasFocus=false, above=true, skipTaskbar=true, sticky=true, layer=4 (TOP), idx=1`
  - 实测激活底层原生 Wayland 主窗口后，Xwayland 宠物依然稳定压在主窗口正上方，且底部 Dock 不显示宠物图标点。

![Xwayland 宠物在活跃原生 Wayland 主窗口之上透明悬浮](/var/tmp/deepbot-verify-1000/evidence/desktop-pet-feasibility/01-xwayland-pet-above-wayland-main.png)

### 3.2 验证点 ②：可拖动、记住位置与吸边（实测：X11/Xwayland 通过，纯 Wayland 不可行）

- **真实指针拖拽与自动吸边（实测）**：
  - 在宠物 `GtkDrawingArea` 上挂载 `GtkGestureDrag`：按下时通过 `XTranslateCoordinates` 与 `XQueryPointer` 记录窗口与全局指针起点；拖动中实时调用 `XMoveWindow` 跟手移动（实测连续触发 8 帧 `drag-update` 无抖动）；松手时按距屏幕边缘阈值（如 `<= 48px`）吸附至左/右边缘并避开顶部状态栏与底部 Dock（通过 `_NET_WORKAREA` 或 `GdkMonitor` 几何区域计算）。
  - 实测拖拽至右侧边缘附近后，自动吸附落位至 `(1010, 480)`（`1280 - 270 = 1010`）。
- **位置持久化与恢复（实测）**：
  - 销毁宠物窗口 `pet1`（保存坐标 `(1010, 480)`）并新建宠物窗口 `pet2` 应用 `XMoveWindow(1010, 480)`，回读 `XTranslateCoordinates` 与 GNOME Shell `MetaWindow.get_frame_rect()` 均为精确 `(1010, 480)`，零偏移。
- **纯 Wayland 限制（实测 + 协议确认）**：
  - `GdkWaylandToplevel` 仅能调用 `gdk_toplevel_begin_move` 交由合成器代拖，应用无法查询当前全局 `(x, y)`，也无法在下次启动或松手时设置坐标，因此无法实现记位与吸边。

![宠物拖拽吸附至屏幕右边缘并保留气泡与环形菜单](/var/tmp/deepbot-verify-1000/evidence/desktop-pet-feasibility/03-edge-snapped.png)

### 3.3 验证点 ③：透明区域点击穿透（实测通过，发现关键 GTK 4.22 陷阱）

- **实测发现的关键陷阱（必须规避）**：
  - GTK 4 的 `GtkWindow` 在布局与映射周期内会自动重设 `GdkSurface` 输入区域。若仅在 `gtk_window_present()` 后调用一次 `gdk_surface_set_input_region()`，实测 `XShapeGetRectangles(ShapeInput)` 立即退化为 `1` 个整窗矩形，导致透明角落阻挡底层点击。
  - **正确做法（实测有效）**：通过 `g_signal_connect_after(surface, "layout", ...)` 在 GTK 自身布局完成后重新写入 `cairo_region_t`（由宠物本体圆形扫描线矩形 + 气泡矩形 + 展开时的环形菜单矩形并集构成）。实测 `XShapeGetRectangles(ShapeInput)` 稳定维持 `43` 个精确输入矩形。
- **Mutter 合成器级拾取验证（实测）**：
  - 设置宠物窗口包围盒 `[400..660, 200..420]`，仅右下 `[120..260, 120..220]` 纳入输入区域、左上 `[0..120, 0..120]` 留空：
    - 宠物外部 `(300, 250)` → Mutter `Clutter.PickMode.REACTIVE` 拾取到 `MetaWindowActorWayland(MainWL)`。
    - 宠物包围盒内透明左上角 `(430, 230)` → **直接穿透宠物，拾取到底层 `MetaWindowActorWayland(MainWL)`**。
    - 宠物不透明实体 `(580, 360)` → 拾取到 `MetaWindowActorX11(PetX11)` 并实测触发 `PET_PRESS #1 at local (180,160)`。
- **动态交互区切换**：通知气泡出现/消失、右侧环形菜单展开/收起时，重新计算并更新 `cairo_region_t`，保证非活动透明区域始终可穿透操作底层代码编辑器与浏览器。

### 3.4 验证点 ④：X11 与 Wayland（GNOME 等）表现对比与限制

| 能力维度 | 纯 X11（有合成器，推断） | Wayland + Xwayland 双 Display（GNOME 50.1 **实测**） | 纯 GNOME Wayland（`--no-x11` **实测**） | KDE Plasma 6 / wlroots 纯 Wayland（`wlr-layer-shell`，推断） |
| --- | --- | --- | --- | --- |
| 无边框 + RGBA 透明 | 支持 | **实测支持** | **实测支持** | 支持 |
| 始终置顶（压过活跃窗口） | 支持（`_NET_WM_STATE_ABOVE`） | **实测支持**（`layer=4 > 2`） | **实测不支持**（焦点切换即被主窗口遮挡） | 支持（`LAYER_TOP`） |
| 拖动 + 记住位置 + 吸边 | 支持（`XMoveWindow`） | **实测支持**（像素级恢复） | **实测不支持**（无全局坐标读写） | 部分支持（用 `anchor + margin` 模拟，拖拽需自行映射） |
| 透明区域点击穿透 | 支持（XShape `ShapeInput`） | **实测支持**（需 `surface::layout` 后置刷新） | 支持（`wl_surface.set_input_region`） | 支持（`wl_surface.set_input_region`） |
| 跳过任务栏 / 全工作区 | 支持（EWMH） | **实测支持**（Dock 零图标） | **实测不支持**（Dock 多出一个窗口点） | 支持（layer surface 默认不进任务栏） |
| 额外依赖 | `libX11`（系统自带） | 仅需 Xwayland 开启（主流桌面默认开启） | 无解（除非装 GNOME 扩展） | 需 `gtk4-layer-shell` 动态库 |

下图为同一 GNOME Shell 50.1 环境下**纯 Wayland 宠物对照组**实测截图：主窗口获得焦点后，纯 Wayland 宠物立刻被完全遮挡，且底部 Dock 出现了两个窗口指示点。

![纯 Wayland 宠物对照：主窗口聚焦后宠物被彻底埋在底层且 Dock 多出窗口点](/var/tmp/deepbot-verify-1000/evidence/desktop-pet-feasibility/06-wayland-pet-buried.png)

**实测与已知的 Xwayland 限制**：
1. **无 Xwayland 环境不可用（实测 `--no-x11`）**：`DISPLAY` 为空、`gdk_display_open` 返回 `NULL`，无法创建 X11 宠物窗口，必须自动降级为系统通知。
2. **分数缩放清晰度与坐标换算（推断）**：在 GNOME 开启实验性分数缩放（如 125%/150%）且未开启 `xwayland-native-scaling` 时，Xwayland 窗口会以整数倍率绘制再由合成器缩放，细字可能略微发虚，且 X11 像素坐标与逻辑坐标需统一按 monitor `scale_factor` 换算。
3. **快捷输入框中文 IME 风险（推断）**：Xwayland 下的 GTK4 文本输入框在部分发行版 IBus/Fcitx5 配置下可能出现候选框偏移或无法切中文。**规避策略**：宠物本体与环形菜单走 Xwayland，当用户点击「快捷输入框」时，可在原生 Wayland Display 上弹出轻量输入条（或直接唤起主窗口聚焦输入），彻底绕开 Xwayland 输入法兼容问题。
4. **纯 X11 无合成器环境（推断）**：若用户在极简 X11 WM（无 picom/compton 等合成器）下运行，RGBA 透明背景会退化为黑色实底框，启动前需检测 `_NET_WM_CM_S0` 拥有者，缺失时降级系统通知。

### 3.5 验证点 ⑤：全屏应用与多显示器行为（实测）

- **全屏应用（实测，超出常规预期的重要发现）**：
  - 分别测试了**同进程主窗口全屏**与**第三方独立进程 Wayland 应用全屏**（`ext_fs`）：
    - 在 GNOME Shell 50.1 / Mutter 50.1 中，全屏窗口处于 `layer=2`，而设置了 `_NET_WM_STATE_ABOVE` 的 Xwayland 宠物处于 `layer=4 (TOP)`（`UTILITY` 与 `DOCK` 类型表现一致）。
    - **实测结果：宠物会持续浮在全屏应用之上**（见下方截图）。
  - **产品策略建议**：看全屏视频/演示/游戏时一直浮着宠物容易打扰用户。正式实现需：
    1. 提供「全屏/专注时隐藏宠物」开关与一键隐藏/恢复快捷键或右键菜单；
    2. X11 会话下可直接轮询或订阅 `_NET_ACTIVE_WINDOW` 的 `_NET_WM_STATE_FULLSCREEN` 自动隐身；Wayland 会话下无特权应用无法枚举第三方全屏窗口，因此需依赖「免打扰模式联动自动隐身 / 最小化收边 + 显式专注模式开关」。

![第三方独立进程 Wayland 全屏应用下 Xwayland 宠物仍浮在最上层](/var/tmp/deepbot-verify-1000/evidence/desktop-pet-feasibility/05-external-fullscreen.png)

- **多显示器（实测）**：
  - 在隔离 GNOME Shell 双虚拟屏（`1280x800 + 1280x800 = 2560x800`）实测：
    - `gdk_display_get_monitors(x11_disp)` 完整返回 2 块屏：`m0=(0,0,1280x800,scale=1)`、`m1=(1280,0,1280x800,scale=1)`。
    - `XMoveWindow(2290, 440)` 将宠物精准移动到副屏右边缘，GNOME Shell 报告 `monitor=1, rect={x:2290, y:440, w:270, h:230}, above=true`，主窗口留在 `monitor=0`。
  - **边界处理要求**：
    - 持久化位置时同时记录「显示器标识/相对边缘比例 + 绝对坐标」；
    - 监听 `GdkDisplay::monitors` 的 `items-changed` 信号，拔掉外接显示器或分辨率缩小时自动将宠物坐标钳制（clamp）回当前可用主屏工作区，防止宠物丢失在屏幕外。

![双虚拟显示器（2560x800）下主窗口在左屏、宠物独立悬浮并吸附于右屏边缘](/var/tmp/deepbot-verify-1000/evidence/desktop-pet-feasibility/07-multimonitor-pet-on-mon2.png)

### 3.6 验证点 ⑥：与主窗口共存及主窗口关闭/最小化时独立存在（实测 + 代码审查）

- **现状生命周期耦合点（代码审查）**：
  1. Linux NSH 启动入口（[vendor/nsh-platform-linux/src/app.rs](../vendor/nsh-platform-linux/src/app.rs#L437-L463) 与 [L520-L527](../vendor/nsh-platform-linux/src/app.rs#L520-L527)）：主窗口通过 `unsafe_keep` 在 `connect_destroy` 时调用 `view.stop()` 停止 QuickJS 引擎；同时 `gtk::Application` 在最后一个绑定窗口销毁时退出事件循环。
  2. Sidecar 退出链（[apps/desktop/src/sidecar.rs](../apps/desktop/src/sidecar.rs) 与 [packages/agent/src/main.ts](../packages/agent/src/main.ts#L139-L177)）：桌面进程退出 → Node sidecar 的 `stdin` 收到 EOF → `for await (const line of lines)` 结束 → sidecar 释放 `agent.lock` 并退出。
  3. **好消息**：macOS 侧 NSH 已内置 `AppOptions::keep_alive_on_close`（[vendor/nsh-platform-macos/src/app.rs](../vendor/nsh-platform-macos/src/app.rs#L153)），关闭主窗口仅隐藏而不停引擎。
- **共存与隐藏实测（实测）**：
  - 最小化主窗口：宠物窗口与主循环完全不受影响。
  - 隐藏主窗口（`gtk_widget_set_visible(main_win, FALSE)`，即 `close-request` 拦截为 `hide_on_close`）：实测主窗口从桌面与 Dock 消失，宠物窗口继续悬浮于 `(1010, 480)` 且保持交互响应，进程与引擎不退出（见下图）。
- **落地改造点（最小侵入）**：
  - 启用桌面宠物时，为 Linux（`connect_close_request` 返回 `Propagation::Stop` + `set_visible(false)`）和 Windows（拦截 `WM_CLOSE` 执行 `ShowWindow(SW_HIDE)`）补齐 `keep_alive_on_close`。
  - 此时 QuickJS 状态机、通知控制器、多机同步和 Node sidecar **全程保活零中断**，用户点击宠物、点击通知气泡或托盘图标可瞬间 `present()` 唤回主窗口；仅当用户主动点击「退出 DeepBot」或 `Ctrl+Q` 时，才真正销毁全部窗口并让 sidecar 优雅退出。

![主窗口隐藏后，桌面宠物独立悬浮于桌面且 Dock 不留残留图标](/var/tmp/deepbot-verify-1000/evidence/desktop-pet-feasibility/04-main-hidden-pet-alive.png)

### 3.7 验证点 ⑦：macOS 与 Windows 同等能力评估（代码审查 + 平台 API 推断）

| 验证维度 | macOS（AppKit / `objc2-app-kit`） | Windows（Win32 / DirectComposition） |
| --- | --- | --- |
| 无边框透明置顶 | `NSPanel` + `Borderless \| NonactivatingPanel`，`setOpaque(false)`，`backgroundColor = clearColor`，`hasShadow = false`，`level = NSFloatingWindowLevel` | `CreateWindowExW` + `WS_POPUP` + `WS_EX_LAYERED \| WS_EX_TOPMOST \| WS_EX_TOOLWINDOW \| WS_EX_NOACTIVATE` |
| 透明区点击穿透 | 原生支持：透明像素（alpha ≈ 0）自动穿透到底层应用，必要时配合 `setIgnoresMouseEvents` 动态控制 | `UpdateLayeredWindow` 32-bit 预乘 ARGB 位图中 `alpha == 0` 像素系统自动鼠标穿透；或 DirectComposition + `WM_NCHITTEST` 返回 `HTTRANSPARENT` |
| 拖拽 / 记位 / 吸边 | 完备：`mouseDown`/`mouseDragged` 或 `performWindowDragWithEvent`，`setFrameOrigin` + `NSScreen.screens` `visibleFrame`（自动避开菜单栏与 Dock） | 完备：`SetWindowPos` + `EnumDisplayMonitors` / `GetMonitorInfoW`（`rcWork` 自动避开任务栏），原生支持 Per-Monitor DPI v2 |
| 全屏与多空间 | `collectionBehavior = CanJoinAllSpaces \| FullScreenAuxiliary` 可控是否跨空间或覆盖全屏；支持显式策略控制全屏隐藏 | `HWND_TOPMOST` 常规覆盖普通窗口；独占全屏游戏自动在上方，无边框全屏可通过 `SHQueryUserNotificationState` 探测 `QUNS_BUSY` / `QUNS_RUNNING_D3D_FULL_SCREEN` 自动隐藏 |
| 主窗口关闭保活 | **NSH 已内置** `keep_alive_on_close`（[macos/app.rs](../vendor/nsh-platform-macos/src/app.rs#L153)） | 需在 [windows/window.rs](../vendor/nsh-platform-windows/src/window.rs) 拦截 `WM_CLOSE` 转 `SW_HIDE` |
| 整体工程难度 | **低**（仓库已引入 `objc2`、`objc2-app-kit`、`objc2-foundation`） | **低～中**（Win32 API 成熟稳定，需处理高 DPI 与按需重绘） |

**跨平台一致性结论**：macOS 与 Windows 的原生悬浮窗能力比 Linux 更统一、限制更少，不存在 X11/Wayland 协议分裂，完全可以与 Linux 共享同一套 TSX 状态模型与 `DesktopPet` 原生接口契约。

---

## 4. 实现路径对比与推荐架构

| 方案 | 原理 | 优点 | 缺点与风险 | 结论 |
| --- | --- | --- | --- | --- |
| **A. 仅用 NSH 现有 TSX 能力** | 直接用 `nsh/desktop` 现有 API | 无 Rust 改动 | 不支持多窗口、无透明无框、Linux 无置顶无定位无穿透 | **不可行** |
| **B. 同进程 Rust 原生模块 + 最小 NSH 生命周期补丁（推荐）** | `apps/desktop/src/pet/` 按平台实现原生悬浮窗（Linux 同进程双 Display：主窗 Wayland + 宠物 X11/Xwayland；macOS `NSPanel`；Windows Layered Window），通过 `deepbot/native` 双向通信；补齐 Linux/Win `keep_alive_on_close` | 零多进程 IPC、零孤儿进程风险、直接共享 sidecar 与通知状态机、内存增量极小（单 Cairo/原生窗口）、主窗口保留原生 Wayland 零回归 | Linux 宠物渲染需用 GTK4/Cairo 原生绘制（不能直接复用 TSX 节点）；需在 Cargo.toml 增加极薄 X11 绑定（如 `gdk4-x11` + `x11rb`/`x11` 或动态 `libX11` FFI） | **强烈推荐** |
| **C. 独立宠物子进程** | 另起独立二进制（如 `GDK_BACKEND=x11` 的轻量进程），通过本地 Socket 与主进程/sidecar 通信 | 进程隔离，单进程双 Display 出现极端显卡驱动 bug 时可作兜底 | `packages/agent/src/main.ts` 当前为单一 `stdin/stdout` + `agent.lock`，需额外建主从代理协议、处理僵尸进程与双进程同步，维护成本翻倍 | **不推荐首选（保留为极端故障逃生方案）** |
| **D. GNOME Shell 扩展** | 写 GNOME JS Extension 接管置顶与定位 | 理论上可在纯 GNOME Wayland 下置顶 | 需用户手工装扩展、GNOME 每版破坏 API、不兼容 KDE/XFCE/Sway | **不推荐** |

### 推荐架构关键设计细节

1. **统一原生接口边界（`deepbot/native` → `DesktopPet`）**：
   - `probe() -> PetCapability`：返回 `{ supported, backend, reason? }`。
   - `show(state)` / `hide()` / `update(state)`：TSX 侧推送统一数据快照（当前选中 Bot、整体情绪/工作状态、未读数、气泡内容、是否展开环形菜单、是否处于免打扰）。
   - `next_event() -> Option<PetEvent>`：原生宠物窗口回传用户交互事件（点击宠物唤起主窗、点击气泡跳转对应 Bot/事项、切换当前 Bot、触发快捷输入、按住/松开语音录制、位置变更持久化、右键退出/隐藏）。
2. **Linux 后端分派顺序**：
   - 若本身为 X11 会话（`GdkX11Display`）：校验合成器（`_NET_WM_CM_S0`），通过则直接复用默认 Display。
   - 若为 Wayland 会话：检查 `$DISPLAY` 并尝试 `gdk::Display::open` 打开 Xwayland Display；成功即启用「同进程双 Display」模式；失败（纯 Wayland 无 Xwayland）返回 `supported: false, reason: "wayland_without_xwayland"`，触发自动降级。
   - 后续 P2 如需覆盖 KDE/wlroots 纯 Wayland 用户，仅需在此分派层新增 `layer-shell` 分支，上层业务零改动。
3. **快捷输入框防 IME 风险设计**：
   - 宠物形象、气泡、状态表情和环形按钮直接用 Cairo/GTK4 画在 Xwayland 透明窗口上；
   - 点击「快捷输入框」时，在主进程默认 **Native Wayland Display** 上弹出一个轻量无装饰聚焦输入条（或直接聚焦主窗口快捷区），避免 Xwayland 文本输入框的中文输入法偏移问题。
4. **修复现有通知聚焦假设**：
   - 更新 [apps/desktop/src/notifications.rs](../apps/desktop/src/notifications.rs#L674-L682) 的 `focus_gtk_window()`，仅聚焦主窗口（如给主窗口加固定 CSS class 或保存 `WeakRef`），防止点击系统通知错误激活宠物窗口。

---

## 5. 降级策略与双通道通知路由设计

严格承接「宠物通道 + 系统通知通道 + 高风险双发 + 遵守免打扰」长期目标：

1. **可用性状态机**：
   - `unavailable`：启动能力探测失败（纯 Wayland 无 Xwayland、纯 X11 无合成器、或原生窗口创建失败）。
   - `disabled`：用户未在设置中启用桌面宠物。
   - `active`：开关启用且宠物窗口存活（`healthy`）。
   - `paused`：用户临时隐藏/进入专注模式或全屏自动隐藏。
2. **通知路由矩阵**（在现有 `evaluateNotificationPolicy` 过滤之后执行）：

| 消息类型 | 宠物状态 = `active` | 宠物状态 = `unavailable` / `disabled` / `paused` |
| --- | --- | --- |
| **普通回复 / 事项完成 / 事项失败** | 走 **宠物通道**（宠物气泡 + 角标 + 状态表情），不再重复弹系统通知 | **自动退回系统原生通知**（复用 `DesktopNotifications.send`） |
| **审批 / 提问 / 高风险类（`ask` / permission approval）** | **双通道同时触发**：宠物紧急气泡与角标 **+** 系统原生通知 | 走 **系统原生通知** |
| **免打扰 / Bot 静音 / 当前会话已聚焦 / 3s 冷却命中** | 遵循现有 `evaluateNotificationPolicy` 抑制弹窗（宠物可保留轻量无声状态点变化，不弹打扰气泡） | 与现有系统通知一致，静默抑制 |

3. **设置页透明度与降级提示**：
   - 在设置页「通知 / 桌面宠物」区显示真实能力探测结果：
     - 正常时显示当前后端（例如「已启用 · Linux Xwayland 悬浮模式」）；
     - 不可用时置灰开关或提示具体原因（例如「当前为纯 Wayland 会话且未启用 Xwayland，桌面宠物暂不可用，所有通知将自动通过系统通知送达」），不报错、不崩溃、不影响主功能。

---

## 6. 实测截图与证据索引

全部原生截图均在隔离无头 GNOME Shell 50.1 合成器中实时拍摄，保存在 `/var/tmp/deepbot-verify-1000/evidence/desktop-pet-feasibility/`：

| 证据文件 | 验证内容 | 关键实测指标 |
| --- | --- | --- |
| `01-xwayland-pet-above-wayland-main.png` | 同进程双 Display + 无边框透明 + 始终置顶压过活跃 Wayland 主窗口 | `MAIN=GdkWaylandToplevel(layer=2, focus=true)`，`PET=GdkX11Toplevel(layer=4, above=true, skipTaskbar=true, sticky=true)` |
| `03-edge-snapped.png` | 拖拽吸边与坐标读写 | 真实 `GtkGestureDrag` 连续 8 帧拖动跟手；吸附至右边缘 `(1010, 480)`，销毁重建精确复原 `(1010, 480)` |
| `04-main-hidden-pet-alive.png` | 主窗口隐藏后宠物独立悬浮 | 主窗口 `visible=false` 后宠物继续在 `(1010, 480)` 存活，Dock 零图标 |
| `05-external-fullscreen.png` | 第三方独立进程 Wayland 全屏应用叠加行为 | 第三方全屏窗口 `layer=2`，宠物 `layer=4` 仍可见（证实需全屏免打扰策略） |
| `06-wayland-pet-buried.png` | 纯 Wayland 宠物对照组 | 主窗口聚焦后纯 Wayland 宠物 `layer=2, idx=0 < 1` 被彻底遮挡，且 Dock 多出第二个窗口点 |
| `07-multimonitor-pet-on-mon2.png` | 双显示器（`2560x800`）跨屏定位 | `gdk_display_get_monitors` 识别 2 屏，宠物精准定位并吸附于副屏 `monitor=1` 右边缘 `(2290, 440)` |
| `exp.log` / `mm.log` | GNOME Shell 窗口栈、XShape 矩形数与坐标原始日志 | `XShapeGetRectangles=43`；Mutter `REACTIVE` 拾取证实透明角穿透命中底层 `MainWL`、实体区命中 `PetX11` |
