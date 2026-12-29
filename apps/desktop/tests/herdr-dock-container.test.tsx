import { expect, open, test } from "nsh/test";
import { herdrArchivedChats, herdrWorkspaces, selectedHerdrArchiveId, selectedHerdrPaneId } from "../ui/state/herdr";
import {
  activeHerdrDockCwd,
  activeHerdrDockSection,
  activeHerdrDockTabId,
  closeHerdrDockTab,
  dispatchHerdrDockIntent,
  herdrDockFilesState,
  herdrDockOpen,
  herdrDockTabs,
  patchHerdrDockFiles,
  updateHerdrDockTab,
} from "../ui/state/herdr-dock";

const options = {
  width: 1280,
  height: 800,
  platform: "linux",
  host: { params: { herdrDemo: true } },
  reducedMotion: true,
} as const;

test("Dock restores each workspace's section, selected path and expansion without sharing pending terminal results", () => {
  herdrWorkspaces.set(["one", "two", "remote"].map((name) => ({
    workspace_id: name,
    name,
    cwd: "/project",
    panes: [{
      pane_id: name === "remote" ? "hc:box/t3" : name,
      workspace_id: name, workspace_name: name, tab_id: name, tab_title: name, title: name,
      cwd: "/project", agent: "", status: "idle",
    }],
  })));
  selectedHerdrPaneId.set("one");
  dispatchHerdrDockIntent({ kind: "openFile", path: "src/one.ts", collapseTree: true });
  patchHerdrDockFiles({ expandedDirs: ["src"] });
  expect(herdrDockFilesState().explorerOpen).toBe(false);
  dispatchHerdrDockIntent({ kind: "focusFileSearch" });
  expect(herdrDockFilesState().explorerOpen).toBe(true);
  expect(herdrDockFilesState().searchRequest).toBe(1);
  dispatchHerdrDockIntent({ kind: "revealInTree", path: "src/two.ts" });
  expect(herdrDockFilesState().revealRequest).toBe(1);
  dispatchHerdrDockIntent({ kind: "openTerminal" });
  const terminal = activeHerdrDockTabId()!;

  selectedHerdrPaneId.set("two");
  expect(herdrDockOpen()).toBe(false);
  expect(herdrDockFilesState().selectedPath).toBe(null);
  expect(herdrDockFilesState().expandedDirs).toEqual([]);
  dispatchHerdrDockIntent({ kind: "openBrowser", url: "http://localhost:3000" });
  dispatchHerdrDockIntent({ kind: "openBrowser", url: "http://localhost:4000" });
  updateHerdrDockTab(terminal, { paneId: "shell-1" });
  expect(herdrDockTabs()).toHaveLength(1);
  expect(herdrDockTabs()[0]!.url).toBe("http://localhost:4000");
  dispatchHerdrDockIntent({ kind: "openBrowser", url: "http://localhost:5000", newTab: true });
  closeHerdrDockTab(herdrDockTabs()[1]!);
  expect(herdrDockOpen()).toBe(true);
  closeHerdrDockTab(herdrDockTabs()[0]!);
  expect(herdrDockOpen()).toBe(false);

  selectedHerdrPaneId.set("one");
  expect(activeHerdrDockSection()).toBe("terminal");
  expect(herdrDockTabs()[0]!.paneId).toBe("shell-1");
  expect(herdrDockFilesState().selectedPath).toBe("src/two.ts");
  expect(herdrDockFilesState().expandedDirs).toEqual(["src"]);
  selectedHerdrPaneId.set("hc:box/t3");
  expect(activeHerdrDockCwd()).toBe("");
  herdrArchivedChats.set([{
    id: "archived", workspace_id: "archive", workspace: "archive", folder: "/archive", cwd: "/archive",
    title: "archived", agent: "claude", session: "old", archived_at: 1, last_active_at: 1,
  }]);
  selectedHerdrArchiveId.set("archived");
  expect(activeHerdrDockCwd()).toBe("/archive");
  expect(herdrDockFilesState().selectedPath).toBe(null);
});

test("Herdr shortcuts preserve the browser draft through section switches, collapse, focus and Escape", async () => {
  const app = await open("../FixtureApp.tsx", options);
  await app.press("id:surface-tab-herdr");
  await app.keyboard.press("mod+shift+b");
  await app.waitFor("id:herdr-browser-url");
  await app.type("id:herdr-browser-url", "localhost:5173");
  await app.keyboard.press("mod+alt+f");
  await app.waitFor("label:退出全宽");
  expect(app.shows("id:column-divider-1")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitFor("id:column-divider-1");
  await app.keyboard.press("mod+shift+d");
  await app.waitFor("id:herdr-dock-changes");
  await app.keyboard.press("mod+p");
  await app.waitFor("id:herdr-dock-files");
  await app.keyboard.press("mod+alt+b");
  await app.waitFor("id:herdr-dock-toggle");
  await app.keyboard.press("mod+shift+b");
  await app.waitFor("id:herdr-browser-url");
  expect(app.value("id:herdr-browser-url")).toBe("localhost:5173");
  await app.press("id:herdr-dock-tab-close-browser");
  await app.waitFor("id:herdr-dock-toggle");
});

test("Pinned Dock and resized width survive a fresh app and double click restores 480", async () => {
  const app = await open("../FixtureApp.tsx", options);
  await app.press("id:surface-tab-herdr");
  await app.press("id:herdr-dock-toggle");
  await app.press("id:herdr-dock-pin");
  await app.drag("id:column-divider-1", { x: -60, y: 0 });
  const key = "deepbot:herdr:dockWidth";
  await app.waitUntil(() => Number(app.storage()[key]) === 540);
  const reopened = await open("../FixtureApp.tsx", { ...options, storage: app.storage() });
  await reopened.press("id:surface-tab-herdr");
  await reopened.waitFor("label:取消固定工作区");
  await reopened.drag("id:column-divider-1", { x: 60, y: 0 });
  await reopened.waitUntil(() => Number(reopened.storage()[key]) === 480);
  await reopened.drag("id:column-divider-1", { x: 500, y: 0 });
  await reopened.waitUntil(() => Number(reopened.storage()[key]) === 320);
  await reopened.drag("id:column-divider-1", { x: 0, y: 0 });
  await reopened.drag("id:column-divider-1", { x: 0, y: 0 });
  await reopened.waitUntil(() => Number(reopened.storage()[key]) === 480);
  await reopened.press("id:herdr-dock-pin");
  const unpinned = await open("../FixtureApp.tsx", { ...options, storage: reopened.storage() });
  await unpinned.press("id:surface-tab-herdr");
  await unpinned.waitFor("id:herdr-dock-toggle");
});
