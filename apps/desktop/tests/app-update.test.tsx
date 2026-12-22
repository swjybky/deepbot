import { expect, open, test } from "nsh/test";
import type { UpdateState } from "../../../packages/agent/src/protocol";
import { createDesktopPetStubTransport, resetDesktopPetTransport, setDesktopPetTransport } from "../ui/services/desktop-pet";
import { appUpdateDescription, receiveAppUpdate } from "../ui/state/app-update";

const action = "id:settings-update-action";

async function section() {
  const app = await open("../AppUpdateFixture.tsx", { width: 700, height: 300 });
  const sent = (): string[] => JSON.parse(app.storage().sent ?? "[]");
  return {
    app, sent,
    async show(update: UpdateState, text: string) {
      await app.host.send("update", update);
      await app.waitUntil(() => app.texts().some(line => line.includes(text)));
    },
    async press(command: string) {
      await app.press(action);
      await app.waitUntil(() => sent().at(-1) === command);
    },
  };
}

test("update settings offer nothing when running from source", async () => {
  const { app, sent } = await section();
  await app.waitFor("text:从源码运行，不能在这里更新");
  expect(sent()).toEqual([]);
  expect(app.count(action)).toBe(0);
});

test("one button walks from checking to restarting", async () => {
  const { app, sent, show, press } = await section();
  await show({ phase: "idle", currentVersion: "1.3.21" }, "从 GitHub 获取新版本");
  await press("update.check");
  await show({ phase: "checking", currentVersion: "1.3.21" }, "正在检查新版本");
  expect(app.enabled(action)).toBe(false);
  await show({ phase: "available", currentVersion: "1.3.21", latestVersion: "1.4.0", bytes: 41_250_000, method: "install" }, "可以更新到 1.4.0，41.3 MB");
  await press("update.install");
  await show({ phase: "downloading", currentVersion: "1.3.21", latestVersion: "1.4.0", bytes: 41_250_000, received: 12_000_000 }, "正在下载 1.4.0，12.0 / 41.3 MB");
  expect(app.enabled(action)).toBe(false);
  await show({ phase: "installed", currentVersion: "1.3.21", latestVersion: "1.4.0" }, "1.4.0 已装好，重启后生效");
  await press("update.restart");
  expect(sent()).toEqual(["update.check", "update.install", "update.restart"]);
});

test("a failed update can be checked again", async () => {
  const { show, press } = await section();
  await show({ phase: "error", currentVersion: "1.3.21", message: "下载中断，请检查网络后重试" }, "下载中断，请检查网络后重试");
  await press("update.check");
});

test("macOS and Windows are told to install the downloaded package", () => {
  expect(appUpdateDescription({ phase: "available", currentVersion: "1.3.21", latestVersion: "1.4.0", bytes: 43_000_000, method: "download",
    downloadUrl: "https://github.com/swjybky/deepbot/releases/download/v1.4.0/DeepBot-1.4.0-macos-arm64.dmg" }))
    .toBe("可以更新到 1.4.0，43.0 MB。下载后打开安装包，替换当前版本");
});

test("DeepBot closes only when the restart was prepared", async () => {
  let quits = 0;
  setDesktopPetTransport({ ...createDesktopPetStubTransport().transport, quitApp: async () => { quits++; } });
  try {
    receiveAppUpdate({ phase: "installed", currentVersion: "1.3.21", latestVersion: "1.4.0" });
    expect(quits).toBe(0);
    receiveAppUpdate({ phase: "restarting", currentVersion: "1.3.21", latestVersion: "1.4.0" });
    expect(quits).toBe(1);
  } finally { resetDesktopPetTransport(); }
});
