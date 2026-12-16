import { signal } from "nsh";
import { command, runtime } from "./runtime";
import { readLocalJson, writeLocalJson } from "./local-json";
import type { ExecutorSettings, Permissions } from "../../../../packages/agent/src/protocol";
import { arrayOf, boolean, hasKey, nullable, number, oneOf, shape, string } from "../../../../packages/agent/src/wire-values";
import type { PetSavedPosition } from "../services/desktop-pet";

export type FocusDndPreset = "off" | "30m" | "1h" | "always";

/** Canonical persisted sentinel for indefinite Focus DND (JSON cannot encode Infinity). */
export const FOCUS_DND_ALWAYS = -1;
export const FOCUS_DND_30M_MS = 30 * 60_000;
export const FOCUS_DND_1H_MS = 60 * 60_000;

/** Local display preferences persist in NSH Storage; execution permissions come from the sidecar. */
export interface Preferences {
  /** 打开对话时展开 Bot 信息 */
  autoOpenInfo: boolean;
  /** 启用操作系统原生桌面通知（关闭即免打扰） */
  desktopNotifications: boolean;
  /** 仅在应用窗口未聚焦或处于后台时发送系统通知 */
  desktopNotificationsOnlyWhenInactive: boolean;
  /** 已开启消息免打扰的 Bot ID 列表 */
  mutedNotificationBotIds: string[];
  hiddenPeerDevices: string[];
  /** 启用桌面宠物悬浮窗口（默认关闭，保持原有通知与关窗行为不变） */
  desktopPetEnabled: boolean;
  /** 全屏与专注免打扰时自动隐藏桌面宠物 */
  desktopPetHideOnFullscreen: boolean;
  /** 桌面宠物按住说话识别成功后是否自动直接发送（关闭时填入主窗口输入框草稿） */
  desktopPetVoiceAutoSend: boolean;
  /** 空闲时自动播放桌面宠物日常小动作（吃饭、听歌、睡觉、伸懒腰、巡视晃悠） */
  desktopPetIdleActionsEnabled: boolean;
  /** 桌面宠物独立选定的发信目标 Bot ID（为空或目标已删除时选取列表首个可用 Bot） */
  desktopPetTargetBotId: string;
  /** 桌面宠物最近一次停靠/拖动落位（跨重启与多屏恢复） */
  desktopPetPosition: PetSavedPosition | null;
  /** 专注免打扰截止时间：null = 关闭，-1 = 持续开启，正时间戳 = 定时到期自动恢复 */
  focusDndUntil: number | null;
}

export type PermissionId = keyof Permissions;

export const permissionList: { id: PermissionId; label: string; description: string }[] = [
  { id: "files", label: "读取和保存本地文件", description: "仅限你连接的文件夹" },
  { id: "browser", label: "使用浏览器", description: "读取网页；外发内容按发布权限确认" },
  { id: "confirmPublish", label: "发布或发送前先问我", description: "发布或发送具体内容前先确认" },
  { id: "deleteFiles", label: "允许删除文件", description: "默认关闭，删除无法撤销" },
];

export const herdrApprovalPermission: { id: "herdrBotApproval"; label: string; description: string } = {
  id: "herdrBotApproval",
  label: "允许 Bot 自主代审执行器权限",
  description: "开启后，本机 Herdr、T3 Code 与 OpenCode Dev 发起权限审批时由负责事项的 Bot 结合上下文自主决定同意、选择选项或拒绝；高风险或拿不准时仍转交你处理",
};

const defaults: Preferences = {
  autoOpenInfo: false,
  desktopNotifications: true,
  desktopNotificationsOnlyWhenInactive: false,
  mutedNotificationBotIds: [],
  hiddenPeerDevices: [],
  desktopPetEnabled: false,
  desktopPetHideOnFullscreen: true,
  desktopPetVoiceAutoSend: true,
  desktopPetIdleActionsEnabled: true,
  desktopPetTargetBotId: "",
  desktopPetPosition: null,
  focusDndUntil: null,
};
const savedPetPosition = shape({
  monitorKey: string,
  edge: oneOf("left", "right", "free"),
  relX: number,
  relY: number,
  absX: number,
  absY: number,
});
const savedPreferences = shape({}, {
  autoOpenInfo: boolean,
  desktopNotifications: boolean,
  desktopNotificationsOnlyWhenInactive: boolean,
  mutedNotificationBotIds: arrayOf(string),
  hiddenPeerDevices: arrayOf(string),
  desktopPetEnabled: boolean,
  desktopPetHideOnFullscreen: boolean,
  desktopPetVoiceAutoSend: boolean,
  desktopPetIdleActionsEnabled: boolean,
  desktopPetTargetBotId: string,
  desktopPetPosition: nullable(savedPetPosition),
  focusDndUntil: nullable(number),
});
export const preferences = signal<Preferences>(defaults);
void readLocalJson("preferences", savedPreferences).then(saved => {
  if (!saved) return;
  const value = { ...defaults };
  for (const key of Object.keys(defaults)) {
    if (hasKey(saved, key)) Object.assign(value, { [key]: saved[key] });
  }
  if (
    value.focusDndUntil !== null &&
    value.focusDndUntil !== FOCUS_DND_ALWAYS &&
    (!Number.isFinite(value.focusDndUntil) || value.focusDndUntil <= Date.now())
  ) {
    value.focusDndUntil = null;
  }
  preferences.set(value);
});

export function isFocusDndActive(until: number | null | undefined, now = Date.now()): boolean {
  if (until === null || until === undefined) return false;
  if (until === FOCUS_DND_ALWAYS || until === Infinity) return true;
  return Number.isFinite(until) && until > now;
}

export function focusDndPreset(until: number | null | undefined, now = Date.now()): FocusDndPreset {
  if (!isFocusDndActive(until, now)) return "off";
  if (until === FOCUS_DND_ALWAYS || until === Infinity) return "always";
  return (until as number) - now <= 35 * 60_000 ? "30m" : "1h";
}

export function focusDndUntilForPreset(preset: FocusDndPreset, now = Date.now()): number | null {
  switch (preset) {
    case "off":
      return null;
    case "30m":
      return now + FOCUS_DND_30M_MS;
    case "1h":
      return now + FOCUS_DND_1H_MS;
    case "always":
      return FOCUS_DND_ALWAYS;
  }
}

export function formatFocusDndRemaining(until: number | null | undefined, now = Date.now()): string {
  if (!isFocusDndActive(until, now)) return "";
  if (until === FOCUS_DND_ALWAYS || until === Infinity) return "持续开启";
  const mins = Math.max(1, Math.ceil(((until as number) - now) / 60_000));
  return `剩余约 ${mins} 分钟`;
}

export function setFocusDndPreset(preset: FocusDndPreset, now = Date.now()) {
  setPreference("focusDndUntil", focusDndUntilForPreset(preset, now));
}

export function clearFocusDnd() {
  if (preferences().focusDndUntil !== null) {
    setPreference("focusDndUntil", null);
  }
}

export function setPreference<K extends keyof Preferences>(key: K, value: Preferences[K]) {
  preferences.set({ ...preferences(), [key]: value });
  writeLocalJson("preferences", preferences());
}

export function isBotNotificationMuted(botId: string): boolean {
  return preferences().mutedNotificationBotIds.includes(botId);
}

export function setBotNotificationMuted(botId: string, muted: boolean) {
  const current = preferences().mutedNotificationBotIds;
  const exists = current.includes(botId);
  if (muted === exists) return;
  const next = muted ? [...current, botId] : current.filter(id => id !== botId);
  setPreference("mutedNotificationBotIds", next);
}

function deviceKey(hostId: string) {
  const account = runtime().account;
  return JSON.stringify([account?.coordinatorUrl, account?.accountId, hostId]);
}
export function showsDeviceBots(hostId: string) {
  return !preferences().hiddenPeerDevices.includes(deviceKey(hostId));
}
export function showDeviceBots(hostId: string, visible: boolean) {
  const key = deviceKey(hostId);
  const hidden = preferences().hiddenPeerDevices.filter(id => id !== key);
  setPreference("hiddenPeerDevices", visible ? hidden : [...hidden, key]);
}

export function setPermission(id: PermissionId, on: boolean) {
  command({ type: "settings.update", settings: { permissions: { ...runtime().settings.permissions, [id]: on } } });
}

export function setExecutor<K extends keyof ExecutorSettings>(key: K, value: ExecutorSettings[K]) {
  command({ type: "settings.update", settings: { executor: { ...runtime().settings.executor, [key]: value } } });
}
