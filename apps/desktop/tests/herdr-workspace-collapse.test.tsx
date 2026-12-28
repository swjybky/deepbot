import { expect, open, test } from "nsh/test";
import {
  emptyHerdrWorkspaceTreeMemory,
  HERDR_WORKSPACE_TREE_STORAGE_KEY,
  mergeHydratedTreeMemory,
  parseHerdrWorkspaceTreeMemory,
  resolveClosedWorkspaceOpen,
  resolveLiveWorkspaceCollapsed,
  setClosedWorkspaceMemory,
  setLiveWorkspaceMemory,
} from "../ui/features/herdr/workspace-collapse";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;

function makeWorkspace(id: string, name: string, cwd: string, paneId: string, paneTitle: string) {
  return {
    workspace_id: id,
    name,
    cwd,
    panes: [
      {
        pane_id: paneId,
        tab_id: `tab:${paneId}`,
        workspace_id: id,
        workspace_name: name,
        tab_title: "Claude",
        title: paneTitle,
        cwd,
        agent: "claude",
        session_agent: "claude",
        session_kind: "id",
        session_id: `sess-${paneId}`,
        last_active_at: Date.now() - 60_000,
        status: "idle",
      },
    ],
  };
}

test("workspace collapse domain model handles defaults, explicit records, search override, and hydration merge", () => {
  let state = emptyHerdrWorkspaceTreeMemory();

  // First-seen live workspaces default to expanded; closed workspaces default to collapsed unless selected.
  expect(resolveLiveWorkspaceCollapsed(state, "hc:new-ws")).toBe(false);
  expect(resolveClosedWorkspaceOpen(state, "old::/tmp/old")).toBe(false);
  expect(resolveClosedWorkspaceOpen(state, "old::/tmp/old", { hasSelected: true })).toBe(true);

  // Explicit collapse/expand records are strictly respected.
  state = setLiveWorkspaceMemory(state, "hc:ws1", "collapsed");
  state = setLiveWorkspaceMemory(state, "hc:ws2", "expanded");
  expect(resolveLiveWorkspaceCollapsed(state, "hc:ws1")).toBe(true);
  expect(resolveLiveWorkspaceCollapsed(state, "hc:ws2")).toBe(false);
  expect(resolveLiveWorkspaceCollapsed(state, "hc:ws3")).toBe(false);

  // Active search temporarily expands collapsed spaces without mutating saved state.
  expect(resolveLiveWorkspaceCollapsed(state, "hc:ws1", { searchActive: true })).toBe(false);
  expect(resolveLiveWorkspaceCollapsed(state, "hc:ws1", { searchActive: false })).toBe(true);

  // Closed workspace explicit record overrides default even when selected.
  state = setClosedWorkspaceMemory(state, "old::/tmp/old", "collapsed");
  expect(resolveClosedWorkspaceOpen(state, "old::/tmp/old", { hasSelected: true })).toBe(false);
  expect(resolveClosedWorkspaceOpen(state, "old::/tmp/old", { searchActive: true })).toBe(true);

  // Invalid or partial payloads parse safely.
  expect(parseHerdrWorkspaceTreeMemory(null)).toEqual(emptyHerdrWorkspaceTreeMemory());
  expect(parseHerdrWorkspaceTreeMemory({ workspaces: { "hc:ws1": "invalid" } })).toEqual(emptyHerdrWorkspaceTreeMemory());
  expect(
    parseHerdrWorkspaceTreeMemory({
      version: 1,
      workspaces: { " hc:ws1 ": "collapsed", "": "expanded" },
    })
  ).toEqual({
    version: 1,
    workspaces: { "hc:ws1": "collapsed" },
    closedWorkspaces: {},
  });

  // Early user toggles before async hydration finish take precedence over stale storage while preserving other keys.
  const saved = parseHerdrWorkspaceTreeMemory({
    version: 1,
    workspaces: { "hc:ws1": "collapsed", "hc:ws2": "collapsed" },
    closedWorkspaces: { "arch::/tmp/a": "expanded" },
  });
  const current = setLiveWorkspaceMemory(emptyHerdrWorkspaceTreeMemory(), "hc:ws2", "expanded");
  const merged = mergeHydratedTreeMemory(saved, current, new Set(["hc:ws2"]), new Set());
  expect(merged).toEqual({
    version: 1,
    workspaces: { "hc:ws1": "collapsed", "hc:ws2": "expanded" },
    closedWorkspaces: { "arch::/tmp/a": "expanded" },
  });
});

test("switching between Bot and Herdr preserves collapsed workspace state and snapshot refreshes do not reset it", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { herdrDemo: true } } });
  const ws1 = makeWorkspace("hc:ws1", "deepbot", "/home/swj/project/deepbot", "hc:p1", "主空间对话");
  const ws2 = makeWorkspace("hc:ws2", "docs-repo", "/home/swj/project/docs", "hc:p2", "文档空间对话");

  await app.waitFor("id:surface-tab-herdr");
  await app.host.send("herdr-workspaces", { workspaces: [ws1, ws2] });

  await app.press("id:surface-tab-herdr");
  await app.waitFor("id:herdr-pane-row-hc:p1");
  await app.waitFor("id:herdr-pane-row-hc:p2");

  // Collapse ws1 (which contains the currently selected pane hc:p1) and leave ws2 expanded.
  await app.press("id:herdr-ws-toggle-hc:ws1");
  await app.waitFor("id:herdr-pane-row-hc:p1", { state: "gone" });
  expect(app.shows("id:herdr-pane-row-hc:p2")).toBe(true);

  // Incoming Herdr snapshot update must not forcibly re-expand ws1.
  await app.host.send("herdr-workspaces", { workspaces: [ws1, ws2] });
  await app.waitFor("id:herdr-ws-toggle-hc:ws1");
  expect(app.shows("id:herdr-pane-row-hc:p1")).toBe(false);
  expect(app.shows("id:herdr-pane-row-hc:p2")).toBe(true);

  // Switch to Bot view and back to Herdr view: ws1 remains collapsed, ws2 remains expanded.
  await app.press("id:surface-tab-bot");
  await app.waitFor("id:sidebar-list-zone");
  await app.press("id:surface-tab-herdr");
  await app.waitFor("id:herdr-sidebar");
  await app.waitFor("id:herdr-pane-row-hc:p2");
  expect(app.shows("id:herdr-pane-row-hc:p1")).toBe(false);
  expect(app.shows("label:展开工作区 deepbot")).toBe(true);
  expect(app.shows("label:收起工作区 docs-repo")).toBe(true);

  // Search temporarily shows matching chats in a collapsed space, and closing search restores collapse state.
  await app.press("id:herdr-header-menu");
  await app.waitFor("id:herdr-header-menu-popover");
  await app.press("id:herdr-header-menu-search");
  await app.waitFor("id:herdr-search-input");
  await app.type("id:herdr-search-input", "主空间");
  await app.waitFor("id:herdr-pane-row-hc:p1");
  await app.press("id:herdr-search-close");
  await app.waitFor("id:herdr-search-input", { state: "gone" });
  await app.waitFor("id:herdr-pane-row-hc:p1", { state: "gone" });
  expect(app.shows("id:herdr-pane-row-hc:p2")).toBe(true);
});

test("workspace expand/collapse state persists across desktop restart and defaults newly appearing spaces to expanded", async () => {
  const ws1 = makeWorkspace("hc:ws1", "deepbot", "/home/swj/project/deepbot", "hc:p1", "主空间对话");
  const ws2 = makeWorkspace("hc:ws2", "docs-repo", "/home/swj/project/docs", "hc:p2", "文档空间对话");
  const ws3 = makeWorkspace("hc:ws3", "brand-new", "/home/swj/project/new", "hc:p3", "新空间对话");

  // Session 1: collapse ws1, explicitly toggle ws2 collapsed then expanded.
  const first = await open("../FixtureApp.tsx", { ...desktop, host: { params: { herdrDemo: true } } });
  await first.waitFor("id:surface-tab-herdr");
  await first.host.send("herdr-workspaces", { workspaces: [ws1, ws2] });
  await first.press("id:surface-tab-herdr");
  await first.waitFor("id:herdr-pane-row-hc:p1");
  await first.waitFor("id:herdr-pane-row-hc:p2");

  await first.press("id:herdr-ws-toggle-hc:ws1");
  await first.waitFor("id:herdr-pane-row-hc:p1", { state: "gone" });
  await first.press("id:herdr-ws-toggle-hc:ws2");
  await first.waitFor("id:herdr-pane-row-hc:p2", { state: "gone" });
  await first.press("id:herdr-ws-toggle-hc:ws2");
  await first.waitFor("id:herdr-pane-row-hc:p2");

  const savedStorage = first.storage();
  const persisted = JSON.parse(savedStorage[HERDR_WORKSPACE_TREE_STORAGE_KEY] ?? "{}");
  expect(persisted).toEqual({
    version: 1,
    workspaces: {
      "hc:ws1": "collapsed",
      "hc:ws2": "expanded",
    },
    closedWorkspaces: {},
  });

  // Session 2 (restart): restore ws1 collapsed, ws2 expanded, and show first-seen ws3 expanded by default.
  const reopened = await open("../FixtureApp.tsx", {
    ...desktop,
    storage: savedStorage,
    host: { params: { herdrDemo: true } },
  });
  await reopened.waitFor("id:surface-tab-herdr");
  await reopened.host.send("herdr-workspaces", { workspaces: [ws1, ws2, ws3] });
  await reopened.press("id:surface-tab-herdr");
  await reopened.waitFor("id:herdr-pane-row-hc:p2");
  await reopened.waitFor("id:herdr-pane-row-hc:p3");
  await reopened.waitFor("label:展开工作区 deepbot");
  expect(reopened.shows("id:herdr-pane-row-hc:p1")).toBe(false);

  // Collapse the newly appearing ws3 and verify it also persists on a subsequent restart.
  await reopened.press("id:herdr-ws-toggle-hc:ws3");
  await reopened.waitFor("id:herdr-pane-row-hc:p3", { state: "gone" });

  const third = await open("../FixtureApp.tsx", {
    ...desktop,
    storage: reopened.storage(),
    host: { params: { herdrDemo: true } },
  });
  await third.waitFor("id:surface-tab-herdr");
  await third.host.send("herdr-workspaces", { workspaces: [ws1, ws2, ws3] });
  await third.press("id:surface-tab-herdr");
  await third.waitFor("id:herdr-pane-row-hc:p2");
  await third.waitFor("label:展开工作区 deepbot");
  await third.waitFor("label:展开工作区 brand-new");
  expect(third.shows("id:herdr-pane-row-hc:p1")).toBe(false);
  expect(third.shows("id:herdr-pane-row-hc:p3")).toBe(false);
});

test("corrupted persisted workspace collapse storage falls back safely to defaults", async () => {
  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    storage: { [HERDR_WORKSPACE_TREE_STORAGE_KEY]: "{not-valid-json" },
    host: { params: { herdrDemo: true } },
  });
  await app.waitFor("id:surface-tab-herdr");
  await app.press("id:surface-tab-herdr");
  await app.waitFor("id:herdr-pane-row-hc:p1");

  await app.press("id:herdr-ws-toggle-hc:ws1");
  await app.waitFor("id:herdr-pane-row-hc:p1", { state: "gone" });
  expect(JSON.parse(app.storage()[HERDR_WORKSPACE_TREE_STORAGE_KEY] ?? "{}").workspaces?.["hc:ws1"]).toBe("collapsed");
});
