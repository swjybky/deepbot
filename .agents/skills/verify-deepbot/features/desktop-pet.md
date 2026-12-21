# 桌面宠物与语音识别

在「我的设置 → 通用」内集中管理通知免打扰（含定时/持续专注免打扰）、桌面宠物开关与运行/降级状态、全屏与专注时自动隐藏、语音识别后直接发送，以及按住说话用的语音识别服务（小米 MiMo / 阿里云百炼 / DeepSeek / 本地离线 GGUF 模型）。当宠物处于暂停隐藏状态（手动暂时隐藏、专注免打扰或全屏隐藏）时，侧栏左下角出现「宠物已隐藏 · 点击恢复」胶囊，随时一键恢复。

## Sub-features

- `desktop-pet-avatar` 在宠物环形菜单选择 Bot，宠物立即换造型与配色。主窗口切换对话、收到和点击其他 Bot 的通知都不改变宠物目标。删除目标后选中首个可发信 Bot。

- `desktop-pet-degradation` 在纯 Wayland 无 Xwayland 的隔离无头 GNOME Shell 中，「启用桌面宠物」开关置灰且状态行清晰提示已自动降级为系统通知。
- `desktop-pet-focus-dnd` 在「通用 → 通知与免打扰」切换「专注免打扰」（关闭 / 30 分钟 / 1 小时 / 持续开启），即时显示免打扰状态并静默系统通知与宠物气泡；定时到期自动恢复。
- `desktop-pet-toggles` 切换「全屏与专注时自动隐藏」「语音识别后直接发送」「空闲小动作」并持久化。
- `desktop-pet-idle-actions` 桌面宠物空闲无任务和提醒时，按时长递进与深夜规则自动播放 2 种小动作（空闲 2 分钟内保持眨眼/转眼待命，超过 2 分钟进入戴耳机听歌，超过 15 分钟或 23:00–07:00 深夜自动睡觉），点击、拖拽、长按说话、右键菜单、通知气泡、后台任务或关闭开关时立即打断恢复待命，窗口不可见或锁屏时零帧暂停；跨进程 `flock` + X11 selection 单实例锁与进程内窗口去重确保桌面上始终最多一个宠物。
- `desktop-pet-voice-config` 在「通用 → 语音识别」切换小米 MiMo / 阿里云百炼 / DeepSeek / 本地模型（DeepSeek 自动隐藏模型与识别语言；本地模型自动扫描 Voice Space 本地 GGUF 模型，复用 Voice Space 或 T3 Code 自带的 transcribe.cpp 引擎并支持手动选择模型文件/目录与路径校验，识别全程离线不联网），保存后后端写入 `0600` `voice.json`，快照仅暴露脱敏 `hasApiKey: true` 或本地 `local.modelPath`、不含明文密钥。
- `desktop-pet-paused-restore` 宠物处于手动暂时隐藏或专注免打扰隐藏时，侧栏底部显示恢复胶囊，点击一键恢复（仅在支持悬浮窗的桌面环境或带桩单测中触发悬浮窗激活）。

## How to get to it (user POV)

- 侧栏左下角账号行（`id:sidebar-account`）→ `id:settings` → 默认打开「通用」（`id:settings-general`），向下滚动 `id:settings-scroll` 可依次看到「通知与免打扰」「桌面宠物」「语音识别」。
- 宠物处于暂停隐藏态时，侧栏账号行上方出现 `id:sidebar-pet-paused-pill`。

## Driving it with verify CLI

Preconditions:

- `env doctor --run <run>` 全部通过。

- **桌面宠物设置与语音识别配置。** 运行 `pnpm --silent verify ui run desktop-pet --run <run>`。
  - 验证纯 Wayland 无头实例中 `id:settings-pet-enabled` 置灰禁用，且 `id:settings-pet-status` 显示「已自动降级为系统通知」（`settings-general-top.png`）。
  - 在 `id:settings-focus-dnd` 选择「30 分钟」，验证出现「专注免打扰中」（`settings-focus-dnd-active.png`），再恢复「关闭」。
  - 滚动 `id:settings-scroll` 展开桌面宠物与语音识别区（`settings-pet-and-voice.png`），切换 `id:settings-pet-hide-fullscreen`、`id:settings-pet-voice-auto-send` 与 `id:settings-pet-idle-actions`。
  - 依次切换 `id:settings-voice-provider-deepseek`（断言 `id:settings-voice-model` 消失）、`id:settings-voice-provider-aliyun`（断言 `id:settings-voice-model` 出现）、`id:settings-voice-provider-local`（断言 `id:settings-voice-local-panel` 出现、`id:settings-voice-api-key` 消失，向 `id:settings-voice-local-path` 填入不存在路径并点 `id:settings-voice-local-validate` 验证「本地模型路径不存在」提示，`settings-voice-local.png`）、`id:settings-voice-provider-xiaomi`，向 `id:settings-voice-api-key` 填入测试密钥并按 `id:settings-voice-save`，等待出现「已配置密钥」（`settings-voice-saved.png`）。
- **持久化与密钥脱敏旁证。** 运行 `pnpm --silent verify api snapshot --run <run> --pick voiceConfig`，核对 `provider` 为 `"xiaomi"`、`providers.xiaomi.hasApiKey` 为 `true`，且输出中不包含明文 `apiKey` 字段。
- **悬浮窗切换。** 在仓库根目录运行 `bash tools/verify/scenarios/desktop-pet-avatar.sh`。需要 Xwayland、xcompmgr、xdotool、ImageMagick 7。脚本自建并停止独立实例，输出 run 和证据目录。对比 `picker.png` 和 `blue.png`，小菜的珊瑚鲨变为海蓝的水滴鲨。核对 `main-unchanged.png` 仍为小菜，点键盘图标后 `quick-input.png` 为海蓝。
- **通知与回退。** 关闭「仅在窗口未聚焦时提醒」，让另外两个 Bot 在离开其聊天后回复。核对气泡向上堆叠并各自显示来源，点其中一条只切换主窗口。在隔离实例的侧栏删除宠物目标，核对宠物回退、主窗口保留原对话。
- **无法在隔离无头实例直接覆盖的实机项。** 多屏拖拽吸边、真实麦克风硬件采集、真实云端 ASR 网络连通、第三方全屏应用自动隐藏、真实系统锁屏信号需在实机桌面环境验证；纯逻辑、空闲动作调度与 UI 状态流转由 `apps/desktop/tests/desktop-pet-settings.test.tsx`、`desktop-pet.test.tsx`、`pet-idle.test.tsx`、`pet-bubbles.test.tsx`、`desktop-voice.test.tsx`、`desktop-notifications.test.tsx` 与 `cargo test` 覆盖。

## Gotchas

- `verify` 隔离守护进程默认以 `gnome-shell --headless --wayland --no-x11` 启动，因此 `id:settings-pet-enabled` 在 `desktop-pet` 场景里按设计处于禁用降级态，这本身就是纯 Wayland 自动降级为系统通知的原生实测证据。
- `desktop-pet` 场景设置了 `"order": 80`，且结束前会将「全屏与专注时自动隐藏」「语音识别后直接发送」与「专注免打扰」恢复默认，避免干扰其他场景。
