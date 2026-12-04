import { signal } from "nsh";
import { command, runtime } from "./runtime";
import { readLocalJson, writeLocalJson } from "./local-json";
import type { ExecutorSettings, Permissions } from "../../../../packages/agent/src/protocol";
import { arrayOf, boolean, hasKey, shape, string } from "../../../../packages/agent/src/wire-values";

/** Local display preferences persist in NSH Storage; execution permissions come from the sidecar. */
export interface Preferences {
  /** 打开对话时展开 Bot 信息 */
  autoOpenInfo: boolean;
  hiddenPeerDevices: string[];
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
  label: "允许 Bot 自主代审 Herdr 权限",
  description: "开启后，Herdr 发起权限审批时由负责事项的 Bot 结合上下文自主决定同意、选择选项或拒绝；拿不准时仍转交你处理",
};

const defaults: Preferences = {
  autoOpenInfo: false,
  hiddenPeerDevices: [],
};
const savedPreferences = shape({}, {
  autoOpenInfo: boolean,
  hiddenPeerDevices: arrayOf(string),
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
