import { Button, Group, ListRow, SectionLabel, Switch } from "../../../components";
import {
  isPetActive,
  petAvailability,
  petCapability,
  petStatusSummary,
  petUnavailableDescription,
  resetDesktopPetLocation,
  resumeDesktopPet,
} from "../../../state/desktop-pet";
import { notify } from "../../../state/feedback";
import { clearFocusDnd, preferences, setPreference } from "../../../state/preferences";

export function DesktopPetSettings() {
  const cap = () => petCapability();
  const avail = () => petAvailability();
  const isXwayland = () => {
    const c = cap();
    return c.supported && c.backend === "linux-xwayland";
  };

  const enableDescription = () => {
    const c = cap();
    if (!c.supported) return petUnavailableDescription(c.reason, c.detail);
    return "开启透明置顶的 DeepBot 经典悬浮宠物；关闭主窗口时最小化隐藏至后台，按 Ctrl+Q 或宠物右键菜单可彻底退出";
  };

  const fullscreenDescription = () =>
    isXwayland()
      ? "本机主窗口全屏与专注免打扰时自动隐藏；第三方 Wayland 全屏应用可通过宠物右键菜单暂时隐藏"
      : "检测到全屏或开启专注免打扰时自动隐藏宠物，退出后自动恢复";

  const statusTrailing = () => {
    const state = avail();
    if (isPetActive(state)) {
      return (
        <Button
          label="重置位置"
          variant="secondary"
          size="sm"
          onPress={() => {
            void resetDesktopPetLocation().then((pos) => {
              if (pos) notify("info", "已重置桌面宠物位置");
            });
          }}
          testID="settings-pet-reset-position"
        />
      );
    }
    if (state.status === "paused" && state.reason === "manual_hide") {
      return (
        <Button
          label="恢复显示"
          variant="secondary"
          size="sm"
          onPress={() => {
            resumeDesktopPet();
            notify("info", "已恢复桌面宠物显示");
          }}
          testID="settings-pet-resume"
        />
      );
    }
    if (state.status === "paused" && state.reason === "focus_dnd") {
      return (
        <Button
          label="结束专注"
          variant="secondary"
          size="sm"
          onPress={() => {
            clearFocusDnd();
            notify("info", "已关闭专注免打扰");
          }}
          testID="settings-pet-resume"
        />
      );
    }
    return undefined;
  };

  return (
    <>
      <SectionLabel title="桌面宠物" />
      <Group>
        <ListRow
          title="启用桌面宠物"
          description={enableDescription()}
          trailing={
            <Switch
              label="启用桌面宠物"
              checked={preferences().desktopPetEnabled && cap().supported}
              disabled={!cap().supported}
              onChange={(on) => setPreference("desktopPetEnabled", on)}
              testID="settings-pet-enabled"
            />
          }
        />
        <ListRow
          title="运行状态"
          description={petStatusSummary(avail(), cap())}
          testID="settings-pet-status"
          trailing={statusTrailing()}
        />
        <ListRow
          title="全屏与专注时自动隐藏"
          description={fullscreenDescription()}
          trailing={
            <Switch
              label="全屏与专注时自动隐藏"
              checked={preferences().desktopPetHideOnFullscreen}
              onChange={(on) => setPreference("desktopPetHideOnFullscreen", on)}
              testID="settings-pet-hide-fullscreen"
            />
          }
        />
        <ListRow
          title="语音识别后直接发送"
          description="开启后按住说话识别完成直接发给目标 Bot；关闭时填入主窗口输入框草稿以便确认"
          trailing={
            <Switch
              label="语音识别后直接发送"
              checked={preferences().desktopPetVoiceAutoSend}
              onChange={(on) => setPreference("desktopPetVoiceAutoSend", on)}
              testID="settings-pet-voice-auto-send"
            />
          }
        />
        <ListRow
          title="空闲小动作"
          description="空闲超过 2 分钟自动戴耳机听歌，超过 15 分钟或深夜自动睡觉；点击、拖拽、提醒或有任务时立即打断"
          trailing={
            <Switch
              label="空闲小动作"
              checked={preferences().desktopPetIdleActionsEnabled}
              onChange={(on) => setPreference("desktopPetIdleActionsEnabled", on)}
              testID="settings-pet-idle-actions"
            />
          }
        />
      </Group>
    </>
  );
}
