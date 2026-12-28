import { expect, open, test } from "nsh/test";
import {
  clearHerdrBridge,
  closeHerdrPane,
  createHerdrAgentSession,
  herdrBridge,
  herdrChat,
  herdrCommands,
  herdrComposerDrafts,
  herdrConnected,
  herdrModels,
  herdrOnline,
  herdrPendingPaneAgents,
  herdrViewMode,
  herdrWorkspaces,
  loadAndFollowPaneChat,
  resolvePaneAgent,
  selectedHerdrPane,
  selectedHerdrPaneId,
  selectHerdrPane,
  sendHerdrPrompt,
  type HerdrPaneInfo,
  type HerdrWorkspaceGroup,
} from "../ui/state/herdr";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;

function makeWorkspace(panes: HerdrPaneInfo[] = []): HerdrWorkspaceGroup {
  return {
    workspace_id: "hc:ws1",
    name: "deepbot",
    cwd: "/home/swj/project/deepbot",
    panes,
  };
}

function resetHerdrState() {
  clearHerdrBridge();
  herdrWorkspaces.set([]);
  herdrPendingPaneAgents.set({});
  herdrComposerDrafts.set({});
  herdrModels.set(null);
  herdrCommands.set([]);
  herdrViewMode.set("chat");
  selectedHerdrPaneId.set("");
  herdrChat.set({
    paneId: "",
    archiveId: "",
    sessionId: "",
    items: [],
    start: 0,
    end: 0,
    loading: false,
    loadingEarlier: false,
    hasTranscript: true,
    error: "",
    queued: [],
    todos: [],
    settings: null,
    home: "",
  });
}

test("pi session creation switches immediately to optimistic ready chat view before fast_open launch responds and promotes seamlessly", async () => {
  const origFetch = globalThis.fetch;
  let resolveLaunch: ((res: Response) => void) | null = null;
  const launchBodies: Record<string, unknown>[] = [];

  try {
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/herdr/launch")) {
        if (typeof init?.body === "string") {
          launchBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return new Promise<Response>((resolve) => {
          resolveLaunch = resolve;
        });
      }
      if (url.includes("/api/herdr/models")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              models: [{ id: "openai/gpt-5", label: "GPT-5" }],
              efforts: ["low", "medium", "high"],
              current: { model: "openai/gpt-5", effort: "medium" },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        );
      }
      if (url.includes("/api/herdr/commands")) {
        return Promise.resolve(
          new Response(JSON.stringify({ commands: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } })
      );
    }) as typeof fetch;

    herdrBridge.set({ url: "http://127.0.0.1:41234", token: "tok-test" });
    herdrConnected.set(true);
    herdrOnline.set(true);
    herdrWorkspaces.set([makeWorkspace([])]);

    // Kick off creating a pi session while backend HTTP is still pending
    const createPromise = createHerdrAgentSession({
      workspaceId: "hc:ws1",
      cwd: "/home/swj/project/deepbot",
      agent: "pi",
      prompt: "",
      worktree: false,
    });

    // BEFORE backend even responds, an optimistic pi pane is already selected and ready for chat input!
    const tempId = selectedHerdrPaneId();
    expect(tempId.startsWith("pending:pi:")).toBe(true);
    expect(selectedHerdrPane()?.pane_id).toBe(tempId);
    expect(resolvePaneAgent(selectedHerdrPane(), tempId)).toBe("pi");
    expect(herdrViewMode()).toBe("chat");
    expect(herdrChat().paneId).toBe(tempId);
    expect(herdrChat().loading).toBe(false);
    expect(herdrChat().hasTranscript).toBe(true);
    expect(launchBodies[0]?.fast_open).toBe(true);
    expect(launchBodies[0]?.agent).toBe("pi");

    // Backend returns real pane_id immediately after tab.create
    resolveLaunch!(
      new Response(JSON.stringify({ state: "starting", pane_id: "hc:pi-99" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );

    const ok = await createPromise;
    expect(ok).toBe(true);
    expect(selectedHerdrPaneId()).toBe("hc:pi-99");
    expect(selectedHerdrPane()?.pane_id).toBe("hc:pi-99");
    expect(resolvePaneAgent(selectedHerdrPane(), "hc:pi-99")).toBe("pi");
    expect(herdrViewMode()).toBe("chat");
    expect(herdrChat().paneId).toBe("hc:pi-99");
    expect(herdrChat().loading).toBe(false);
    expect(herdrChat().hasTranscript).toBe(true);
    // Temp optimistic pane was replaced cleanly without leaving duplicates
    expect(herdrWorkspaces()[0]!.panes.map((p) => p.pane_id)).toEqual(["hc:pi-99"]);
  } finally {
    globalThis.fetch = origFetch;
    resetHerdrState();
  }
});

test("non-pi agents keep original /api/herdr/launch contract without fast_open or optimistic pending pane", async () => {
  const origFetch = globalThis.fetch;
  let resolveLaunch: ((res: Response) => void) | null = null;
  const launchBodies: Record<string, unknown>[] = [];

  try {
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/herdr/launch") && typeof init?.body === "string") {
        launchBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        return new Promise<Response>((resolve) => {
          resolveLaunch = resolve;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } })
      );
    }) as typeof fetch;

    herdrBridge.set({ url: "http://127.0.0.1:41234", token: "tok-test" });
    herdrWorkspaces.set([makeWorkspace([])]);

    const p = createHerdrAgentSession({
      workspaceId: "hc:ws1",
      cwd: "/home/swj/project/deepbot",
      agent: "claude",
      prompt: "",
      worktree: false,
    });

    expect(selectedHerdrPaneId()).toBe("");
    expect(launchBodies[0]?.agent).toBe("claude");
    expect(launchBodies[0]?.fast_open).toBeUndefined();

    resolveLaunch!(
      new Response(JSON.stringify({ state: "done", pane_id: "hc:claude-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    expect(await p).toBe(true);
    expect(selectedHerdrPaneId()).toBe("hc:claude-1");
  } finally {
    globalThis.fetch = origFetch;
    resetHerdrState();
  }
});

test("snapshot race where new pi pane still has empty agent never flips view to terminal and keeps ready chat state", async () => {
  const origFetch = globalThis.fetch;

  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/herdr/chat")) {
        return new Response(
          JSON.stringify({ error: { code: "no_agent_session", message: "no chat transcript for this pane" } }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("/api/herdr/models")) {
        return new Response(JSON.stringify({ models: [], efforts: [], current: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/herdr/commands")) {
        return new Response(JSON.stringify({ commands: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/herdr/prompt")) {
        return new Response(JSON.stringify({ prompt: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    herdrBridge.set({ url: "http://127.0.0.1:41234", token: "tok-test" });
    herdrConnected.set(true);
    herdrOnline.set(true);
    // Simulate snapshot arriving before herdr-core detects pi foreground (agent === "")
    const rawPane: HerdrPaneInfo = {
      pane_id: "hc:pi-race",
      tab_id: "tab:hc:pi-race",
      workspace_id: "hc:ws1",
      workspace_name: "deepbot",
      tab_title: "1",
      title: "~/project/deepbot",
      cwd: "/home/swj/project/deepbot",
      agent: "",
      status: "unknown",
    };
    herdrWorkspaces.set([makeWorkspace([rawPane])]);
    herdrPendingPaneAgents.set({ "hc:pi-race": "pi" });

    selectHerdrPane("hc:pi-race");
    await loadAndFollowPaneChat("hc:pi-race");

    // Must remain in chat view with clean ready state instead of flipping to terminal!
    expect(herdrViewMode()).toBe("chat");
    expect(herdrChat().loading).toBe(false);
    expect(herdrChat().hasTranscript).toBe(true);
    expect(herdrChat().error).toBe("");
  } finally {
    globalThis.fetch = origFetch;
    resetHerdrState();
  }
});

test("first prompt on fresh pi pane reconnects transcript quickly without waiting 1500ms", async () => {
  const origFetch = globalThis.fetch;
  let promptSent = false;

  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/herdr/rpc")) {
        promptSent = true;
        return new Response(JSON.stringify({ result: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/herdr/chat")) {
        if (!promptSent) {
          return new Response(
            JSON.stringify({ error: { code: "transcript_not_found", message: "no chat transcript for this pane" } }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            session_id: "sess-pi-1",
            page: {
              items: [{ id: "u1", kind: "user", text: "你好 pi" }],
              start: 0,
              end: 1,
            },
            queued: [],
            todos: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ models: [], efforts: [], commands: [], prompt: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    herdrBridge.set({ url: "http://127.0.0.1:41234", token: "tok-test" });
    const piPane: HerdrPaneInfo = {
      pane_id: "hc:pi-first-msg",
      tab_id: "tab:hc:pi-first-msg",
      workspace_id: "hc:ws1",
      workspace_name: "deepbot",
      tab_title: "Pi",
      title: "~/project/deepbot",
      cwd: "/home/swj/project/deepbot",
      agent: "pi",
      status: "idle",
    };
    herdrWorkspaces.set([makeWorkspace([piPane])]);
    selectHerdrPane("hc:pi-first-msg");
    await loadAndFollowPaneChat("hc:pi-first-msg");
    expect(herdrChat().hasTranscript).toBe(true);
    expect(herdrChat().items).toHaveLength(0);

    const t0 = Date.now();
    const sent = await sendHerdrPrompt("你好 pi");
    expect(sent).toBe(true);

    // Wait up to 600ms (well below the old 1500ms stall) for transcript reconnect
    let attached = false;
    for (let i = 0; i < 20; i++) {
      if (herdrChat().items.length === 1 && herdrChat().items[0]?.text === "你好 pi") {
        attached = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    const elapsed = Date.now() - t0;
    expect(attached).toBe(true);
    expect(elapsed).toBeLessThan(600);
  } finally {
    globalThis.fetch = origFetch;
    resetHerdrState();
  }
});

test("worktree pi launch opens composer immediately in 0ms and queues early sendHerdrPrompt onto the promoted real pane", async () => {
  const origFetch = globalThis.fetch;
  let resolveLaunch: ((res: Response) => void) | null = null;
  const rpcCalls: { method: string; params: Record<string, unknown> }[] = [];

  try {
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/herdr/launch")) {
        return new Promise<Response>((resolve) => {
          resolveLaunch = resolve;
        });
      }
      if (url.includes("/api/herdr/rpc") && typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { method: string; params: Record<string, unknown> };
        rpcCalls.push(parsed);
        return Promise.resolve(
          new Response(JSON.stringify({ result: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } })
      );
    }) as typeof fetch;

    herdrBridge.set({ url: "http://127.0.0.1:41234", token: "tok-test" });
    herdrConnected.set(true);
    herdrOnline.set(true);
    herdrWorkspaces.set([makeWorkspace([])]);

    // Worktree pi returns immediately so UI & dialogs unlock at ~0ms
    const ok = await createHerdrAgentSession({
      workspaceId: "hc:ws1",
      cwd: "/home/swj/project/deepbot",
      agent: "pi",
      prompt: "",
      worktree: true,
    });
    expect(ok).toBe(true);
    const tempId = selectedHerdrPaneId();
    expect(tempId.startsWith("pending:pi:")).toBe(true);

    // User sends first message BEFORE worktree tab.create even finishes
    const sendPromise = sendHerdrPrompt("你好 pi");
    expect(rpcCalls).toHaveLength(0);

    // Now worktree tab.create resolves
    resolveLaunch!(
      new Response(JSON.stringify({ state: "starting", pane_id: "hc:pi-wt-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );

    const sent = await sendPromise;
    expect(sent).toBe(true);
    expect(selectedHerdrPaneId()).toBe("hc:pi-wt-1");
    expect(rpcCalls).toEqual([
      { method: "agent.prompt", params: { target: "hc:pi-wt-1", text: "你好 pi" } },
    ]);
  } finally {
    globalThis.fetch = origFetch;
    resetHerdrState();
  }
});

test("closing a pending pi pane before launch completes cancels cleanly and closes the backend pane on arrival", async () => {
  const origFetch = globalThis.fetch;
  let resolveLaunch: ((res: Response) => void) | null = null;
  const closedPanes: string[] = [];

  try {
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/herdr/launch")) {
        return new Promise<Response>((resolve) => {
          resolveLaunch = resolve;
        });
      }
      if (url.includes("/api/herdr/close") && typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { pane?: string };
        if (parsed.pane) closedPanes.push(parsed.pane);
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } })
      );
    }) as typeof fetch;

    herdrBridge.set({ url: "http://127.0.0.1:41234", token: "tok-test" });
    herdrWorkspaces.set([makeWorkspace([])]);

    await createHerdrAgentSession({
      workspaceId: "hc:ws1",
      cwd: "/home/swj/project/deepbot",
      agent: "pi",
      prompt: "",
      worktree: true,
    });
    const tempId = selectedHerdrPaneId();
    expect(tempId.startsWith("pending:pi:")).toBe(true);

    await closeHerdrPane(tempId);
    expect(selectedHerdrPaneId()).toBe("");
    expect(herdrWorkspaces()[0]!.panes).toHaveLength(0);

    resolveLaunch!(
      new Response(JSON.stringify({ state: "starting", pane_id: "hc:pi-canceled" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(closedPanes).toEqual(["hc:pi-canceled"]);
    expect(herdrWorkspaces()[0]!.panes).toHaveLength(0);
  } finally {
    globalThis.fetch = origFetch;
    resetHerdrState();
  }
});

test("UI renders ready Pi chat composer immediately on optimistic pane without blocking on backend and preserves draft on promotion", async () => {
  const app = await open("../HerdrPiFastLaunchFixture.tsx", desktop);
  await app.waitFor("id:herdr-pane-row-hc:p1");

  // Click real "+ -> pi" menu path while backend /api/herdr/launch stays pending
  await app.press("id:herdr-new-space");
  await app.waitFor("id:herdr-new-chat-popover");
  await app.press("id:herdr-new-chat-agent-pi");

  // Chat view & Pi composer are immediately interactive while fast_open launch is still pending!
  await app.waitFor("label:给 Pi 发消息");
  expect(app.shows("id:herdr-chat-view")).toBe(true);
  expect(app.shows("id:herdr-composer-input")).toBe(true);
  expect(app.texts().some((t) => t.includes("会话已就绪"))).toBe(true);
  expect(app.texts().some((t) => t.includes("正在同步对话记录"))).toBe(false);

  // User starts typing before backend responds
  await app.type("id:herdr-composer-input", "先输入草稿");

  // Backend finishes tab.create and promotes pane seamlessly
  await app.host.send("resolve-launch", { pane_id: "hc:pi-live-ui" });
  await app.waitFor("id:herdr-pane-row-hc:pi-live-ui");

  // Simulate snapshot race where herdr-core still reports empty agent + no transcript yet
  await app.host.send("simulate-empty-agent-snapshot", { pane_id: "hc:pi-live-ui" });
  await new Promise((r) => setTimeout(r, 40));

  // Composer stays mounted in Chat mode and preserves typed draft!
  expect(app.shows("id:herdr-chat-view")).toBe(true);
  expect(app.shows("id:herdr-composer-input")).toBe(true);
  expect(app.shows("id:herdr-terminal-view")).toBe(false);
  expect(app.texts().some((t) => t.includes("会话已就绪"))).toBe(true);

  await app.host.send("read-state");
  await app.waitUntil(() => Boolean(app.storage().state));
  const state = JSON.parse(app.storage().state ?? "{}") as {
    selectedPaneId?: string;
    viewMode?: string;
    drafts?: Record<string, string>;
  };
  expect(state.selectedPaneId).toBe("hc:pi-live-ui");
  expect(state.viewMode).toBe("chat");
  expect(state.drafts?.["hc:pi-live-ui"]).toBe("先输入草稿");
});
