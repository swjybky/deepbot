import { signal } from "nsh";
import type { ReadonlyDeep, UpdateState } from "../../../../packages/agent/src/protocol";
import { quitDesktopApp } from "../services/desktop-pet";
import { sendCommand } from "../services/agent";

export type AppUpdate = ReadonlyDeep<UpdateState>;
const state = signal<AppUpdate>({ phase: "idle" });
export const appUpdate = () => state();

export function receiveAppUpdate(update: AppUpdate) {
  state.set(update);
  // The Agent has a helper waiting for this window to close. It then opens the new version.
  if (update.phase === "restarting") void quitDesktopApp();
}

export const checkAppUpdate = () => { sendCommand({ type: "update.check" }); };
export const installAppUpdate = () => { sendCommand({ type: "update.install" }); };
export const restartForUpdate = () => { sendCommand({ type: "update.restart" }); };

const megabytes = (bytes: number) => (bytes / 1e6).toFixed(1);

export function appUpdateDescription(update: AppUpdate): string {
  const { phase, currentVersion, latestVersion = "", bytes = 0, received = 0 } = update;
  if (!currentVersion) return "从源码运行，不能在这里更新";
  if (phase === "checking") return "正在检查新版本";
  if (phase === "latest") return "已是最新版本";
  if (phase === "available") {
    const size = `可以更新到 ${latestVersion}，${megabytes(bytes)} MB`;
    return update.method === "install" ? size : `${size}。下载后打开安装包，替换当前版本`;
  }
  if (phase === "downloading") return `正在下载 ${latestVersion}，${megabytes(received)} / ${megabytes(bytes)} MB`;
  if (phase === "installing") return `正在安装 ${latestVersion}`;
  if (phase === "installed") return `${latestVersion} 已装好，重启后生效`;
  if (phase === "restarting") return "正在重启";
  if (phase === "error") return update.message ?? "更新失败";
  return "从 GitHub 获取新版本";
}
