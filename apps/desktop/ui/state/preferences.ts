import { signal } from "nsh";
import { command, runtime } from "./runtime";
import { readLocalJson, writeLocalJson } from "./local-json";
import type { ExecutorSettings, Permissions } from "../../../../packages/agent/src/protocol";
import { arrayOf, boolean, hasKey, nullable, number, oneOf, shape, string } from "../../../../packages/agent/src/wire-values";
import type { PetSavedPosition } from "../services/desktop-pet";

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
  /** 桌面宠物按住说话识别成功后是否自动直接发送（关闭时填入主窗口输入框草稿） */
  desktopPetVoiceAutoSend: boolean;
  /** 桌面宠物独立选定的发信目标 Bot ID（为空时回退至主窗口当前 Bot） */
  desktopPetTargetBotId: string;
  /** 桌面宠物最近一次停靠/拖动落位（跨重启与多屏恢复） */
  desktopPetPosition: PetSavedPosition | null;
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
  description: "开启后，本机 Herdr 与 T3 Code 发起权限审批时由负责事项的 Bot 结合上下文自主决定同意、选择选项或拒绝；高风险或拿不准时仍转交你处理",
};

const defaults: Preferences = {
  autoOpenInfo: false,
  desktopNotifications: true,
  desktopNotificationsOnlyWhenInactive: false,
  mutedNotificationBotIds: [],
  hiddenPeerDevices: [],
  desktopPetEnabled: false,
  desktopPetVoiceAutoSend: true,
  desktopPetTargetBotId: "",
  desktopPetPosition: null,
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
  desktopPetVoiceAutoSend: boolean,
  desktopPetTargetBotId: string,
  desktopPetPosition: nullable(savedPetPosition),
});
export const preferences = signal<Preferences>(defaults);
void readLocalJson("preferences", savedPreferences).then(saved => {
  if (!saved) return;
  const value = { ...defaults };
  for (const key of Object.keys(defaults)) {
    if (hasKey(saved, key)) Object.assign(value, { [key]: saved[key] });
  }
  preferences.set(value);
});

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
