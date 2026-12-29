import { expect, open, test } from "nsh/test";
import {
  herdrBridge, herdrComposerFocusTick, herdrReplyQuote, herdrWorkspaces,
  parseHerdrSnapshot, selectedHerdrPaneId,
} from "../ui/state/herdr";
import {
  activeHerdrDockSection, activeHerdrDockTabId, closeHerdrDockTab, dispatchHerdrDockIntent,
  forgetClosedTerminals, herdrDockFilesState, herdrDockTabs, mountedTerminals, openHerdrDockKind,
  requestTerminalClose, selectHerdrDockTab, spawnHerdrDockTerminal, toggleHerdrDock,
} from "../ui/state/herdr-dock";
import { handleTerminalMessage } from "../ui/features/herdr/herdr-terminal-message";
import { formatHerdrPrompt } from "../ui/features/herdr/dock/herdr-file-ref";

function selectSession(workspace: string, panes: string[]) {
  herdrWorkspaces.set(parseHerdrSnapshot({
    workspaces: [{ workspace_id: workspace, folder: "/project" }],
    panes: panes.map(pane_id => ({ pane_id, workspace_id: workspace, cwd: "/project", agent: "pi" })),
  }, []));
  selectedHerdrPaneId.set(panes[0]!);
}

test("Agent is pinned and shells remain attached when switching panels, sessions or collapsing", () => {
  selectSession("hc:one", ["hc:t1", "hc:t2"]);
  dispatchHerdrDockIntent({ kind: "openTerminal" });
  const primary = herdrDockTabs()[0]!;
  expect(primary.paneId).toBe("hc:t1");
  closeHerdrDockTab(primary);
  expect(herdrDockTabs()).toHaveLength(1);
  for (let i = 0; i < 2; i++) openHerdrDockKind("terminal", { forceNew: true });
  expect(herdrDockTabs().map(t => t.terminal?.slot)).toEqual(["agent", 1, 2]);
  const first = herdrDockTabs()[1]!;
  selectHerdrDockTab(first);
  openHerdrDockKind("files");
  toggleHerdrDock();
  expect(mountedTerminals()).toHaveLength(3);
  openHerdrDockKind("terminal");
  expect(activeHerdrDockTabId()).toBe(first.id);
  selectedHerdrPaneId.set("hc:t2");
  openHerdrDockKind("terminal");
  expect(herdrDockTabs().map(t => t.paneId)).toEqual(["hc:t2"]);
  expect(mountedTerminals()).toHaveLength(4);
  selectedHerdrPaneId.set("hc:t1");
  expect(activeHerdrDockTabId()).toBe(first.id);
  selectSession("hc:one", ["hc:t2"]);
  forgetClosedTerminals();
  expect(mountedTerminals().map(t => t.paneId)).toEqual(["hc:t2"]);
});

test("shell inherits the original session cwd, busy close rechecks foreground, idle close is immediate", async () => {
  selectSession("hc:spawn", ["hc:t3", "hc:t4"]);
  openHerdrDockKind("terminal");
  const g = globalThis as unknown as { fetch: typeof fetch };
  const previous = g.fetch;
  const bridge = herdrBridge();
  const calls: unknown[] = [];
  let job: string | null = "sleep";
  let count = 0;
  try {
    herdrBridge.set({ url: "http://127.0.0.1", token: "fixture" });
    g.fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body || "{}"));
      calls.push(init?.body ? body : url.split("?")[1]);
      if (url.endsWith("/spawn")) return new Response(JSON.stringify({ pane: "hc:s" + ++count }));
      if (url.includes("/fg?")) return new Response(JSON.stringify({ process: job }));
      return new Response(JSON.stringify({ closed: !job || body.confirm === job, process: job }));
    };
    expect(await requestTerminalClose(herdrDockTabs()[0]!)).toBe(null);
    expect(calls).toHaveLength(0);
    openHerdrDockKind("terminal", { forceNew: true });
    const spawn = spawnHerdrDockTerminal(herdrDockTabs()[1]!);
    selectedHerdrPaneId.set("hc:t4");
    await spawn;
    expect(calls[0]).toEqual({ cwd: "/project", workspaceId: "hc:spawn", owner: "hc:t3" });
    expect(herdrDockTabs()).toHaveLength(0);
    selectedHerdrPaneId.set("hc:t3");
    const tab = herdrDockTabs()[1]!;
    expect(tab.paneId).toBe("hc:s1");
    expect(await requestTerminalClose(tab)).toBe("sleep");
    expect(calls[1]).toBe("pane=hc%3As1");
    expect(calls).toHaveLength(2);
    job = "vim";
    expect(await requestTerminalClose(tab, "sleep")).toBe("vim");
    expect(herdrDockTabs()).toHaveLength(2);
    expect(await requestTerminalClose(tab, "vim")).toBe(null);
    expect(herdrDockTabs()).toHaveLength(1);
    job = null;
    openHerdrDockKind("terminal", { forceNew: true });
    await spawnHerdrDockTerminal(herdrDockTabs()[1]!);
    expect(await requestTerminalClose(herdrDockTabs()[1]!)).toBe(null);
    expect(calls.at(-1)).toEqual({ pane: "hc:s2" });
    expect(herdrDockTabs()).toHaveLength(1);
  } finally {
    herdrBridge.set(bridge);
    g.fetch = previous;
  }
});

test("WebView links highlight the file line, open loopback and return a bounded quote to the composer", () => {
  selectSession("hc:links", ["hc:t5"]);
  const emit = (data: unknown, active = true) => handleTerminalMessage(JSON.stringify(data), active, () => {}, () => {});
  emit({ type: "file", path: "/project/src/main.ts", line: 17 });
  expect(activeHerdrDockSection()).toBe("files");
  expect(herdrDockFilesState().selectedPath).toBe("src/main.ts");
  expect(herdrDockFilesState().jump?.line).toBe(17);
  emit({ type: "url", url: "javascript:alert(0)" });
  expect(activeHerdrDockSection()).toBe("files");
  const url = "http://127.0.0.1:8080/path";
  emit({ type: "url", url });
  expect(activeHerdrDockSection()).toBe("browser");
  expect(herdrDockTabs()[0]?.url).toBe(url);
  const tick = herdrComposerFocusTick();
  emit({ type: "quote", text: "stale" }, false);
  expect(herdrReplyQuote()).toBe(null);
  emit({ type: "quote", text: "日志\n测试" });
  expect(herdrReplyQuote()).toEqual({ source: "terminal", text: "日志\n测试" });
  expect(herdrComposerFocusTick()).toBe(tick + 1);
  expect(formatHerdrPrompt("解释", herdrReplyQuote(), [], [])).toBe("> 日志\n> 测试\n\n解释");
  emit({ type: "quote", text: "row\n".repeat(300) });
  expect(herdrReplyQuote()?.text.split("\n")).toHaveLength(200);
});

test("terminal header never offers close on the first tab and failed launches can be dismissed", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280, height: 800, platform: "linux", reducedMotion: true,
    host: { params: { herdrDemo: true } },
  });
  await app.press("id:surface-tab-herdr");
  await app.keyboard.press("mod+j");
  await app.waitFor("id:herdr-dock-subtab-agent");
  expect(app.shows("id:herdr-dock-tab-close-agent")).toBe(false);
  await app.press("id:herdr-dock-add");
  await app.waitFor("id:herdr-dock-subtab-1");
  await app.waitFor("text:重试");
  await app.press("id:herdr-dock-tab-close-1");
  await app.waitUntil(() => !app.shows("id:herdr-dock-subtab-1"));
  expect(app.shows("id:herdr-dock-subtab-agent")).toBe(true);
});
