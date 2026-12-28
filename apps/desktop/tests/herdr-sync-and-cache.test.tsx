import { signal } from "nsh";
import { expect, test } from "nsh/test";
import {
  applyHerdrSnapshotDelta,
  clearHerdrBridge,
  clearHerdrChatCache,
  closeHerdrPane,
  connectHerdr,
  herdrBridge,
  herdrChat,
  herdrCommands,
  herdrConnected,
  herdrModels,
  herdrOnline,
  herdrPendingPaneAgents,
  herdrViewMode,
  herdrWorkspaces,
  loadEarlierHerdrChat,
  selectedHerdrArchiveId,
  selectedHerdrPaneId,
  selectHerdrPane,
} from "../ui/state/herdr";

interface MockWsInstance {
  url: string;
  closed: boolean;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  emitOpen(): void;
  emitJson(payload: unknown): void;
  close(): void;
}

function installMockWebSocket() {
  const g = globalThis as unknown as { WebSocket?: unknown };
  const origWs = g.WebSocket;
  const instances: MockWsInstance[] = [];
  const closedUrls: string[] = [];

  class MockWebSocket implements MockWsInstance {
    url: string;
    closed = false;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(url: string) {
      this.url = String(url);
      instances.push(this);
    }

    emitOpen() {
      if (!this.closed) this.onopen?.();
    }

    emitJson(payload: unknown) {
      if (!this.closed) this.onmessage?.({ data: JSON.stringify(payload) });
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      closedUrls.push(this.url);
      this.onclose?.();
    }
  }

  g.WebSocket = MockWebSocket;

  return {
    instances,
    closedUrls,
    eventsSockets: () => instances.filter((ws) => ws.url.includes("/ws/herdr?")),
    chatSockets: () => instances.filter((ws) => ws.url.includes("/ws/herdr/chat?")),
    restore() {
      g.WebSocket = origWs;
    },
  };
}

function resetState() {
  clearHerdrBridge();
  clearHerdrChatCache();
  herdrWorkspaces.set([]);
  herdrPendingPaneAgents.set({});
  herdrModels.set(null);
  herdrCommands.set([]);
  herdrViewMode.set("chat");
  selectedHerdrArchiveId.set("");
  selectedHerdrPaneId.set("");
  herdrConnected.set(false);
  herdrOnline.set(false);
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

function flushMicrotasks(ms = 25) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeRawSnapshot(panes: Record<string, unknown>[]) {
  return {
    workspaces: [
      {
        workspace_id: "hc:ws1",
        label: "deepbot",
        folder: "/home/swj/project/deepbot",
      },
    ],
    tabs: panes.map((p) => ({
      tab_id: p.tab_id,
      workspace_id: "hc:ws1",
      label: p.terminal_title_stripped ?? "Chat",
      agent_status: p.agent_status ?? "idle",
    })),
    panes,
  };
}

test("snapshot status updates never close or reconnect /ws/herdr/chat, never re-fire 4 HTTP requests, and preserve loaded earlier history", async () => {
  const origFetch = globalThis.fetch;
  const mockWs = installMockWebSocket();
  const requests: string[] = [];
  let disposeRoot: (() => void) | null = null;

  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push(url);
      if (url.includes("/api/herdr/chat?") && url.includes("before=100")) {
        return new Response(
          JSON.stringify({
            session_id: "sess-a",
            page: {
              items: [{ id: "m0", kind: "user", text: "older message" }],
              start: 0,
              end: 100,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("/api/herdr/chat?")) {
        return new Response(
          JSON.stringify({
            session_id: "sess-a",
            page: {
              items: [
                { id: "m1", kind: "user", text: "hello" },
                { id: "m2", kind: "assistant", text: "world" },
              ],
              start: 100,
              end: 500,
            },
            queued: [],
            todos: [],
            settings: { model: "claude-sonnet", effort: "medium", cwd: "/home/swj/project/deepbot", gitBranch: "main", permissionMode: "ask", contextTokens: 1200 },
            home: "/home/swj",
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("/api/herdr/models?")) {
        return new Response(
          JSON.stringify({
            models: [{ id: "claude-sonnet", label: "Sonnet" }],
            efforts: ["low", "medium", "high"],
            current: { model: "claude-sonnet", effort: "medium" },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("/api/herdr/commands?")) {
        return new Response(JSON.stringify({ commands: [{ name: "compact" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/herdr/prompt?")) {
        return new Response(JSON.stringify({ prompt: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ installed: ["claude", "pi"], chats: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const active = signal(true);
    disposeRoot = connectHerdr(() => active());

    herdrBridge.set({ url: "http://127.0.0.1:41234", token: "tok-test" });
    await flushMicrotasks();

    const evWs = mockWs.eventsSockets()[0];
    expect(evWs).toBeDefined();
    expect(evWs!.url).toContain("delta=1");
    evWs!.emitOpen();

    const paneA = {
      pane_id: "hc:pA",
      tab_id: "tab:pA",
      workspace_id: "hc:ws1",
      agent: "claude",
      agent_status: "idle",
      agent_session: { agent: "claude", kind: "id", value: "sess-a" },
      cwd: "/home/swj/project/deepbot",
      terminal_title_stripped: "Task A",
      last_active: 1000,
    };
    evWs!.emitJson({ type: "snapshot", seq: 1, snapshot: makeRawSnapshot([paneA]) });
    await flushMicrotasks();

    expect(selectedHerdrPaneId()).toBe("hc:pA");
    expect(mockWs.chatSockets()).toHaveLength(1);
    expect(mockWs.chatSockets()[0]!.closed).toBe(false);

    // Load earlier history so we verify snapshots do not wipe it out
    await loadEarlierHerdrChat();
    expect(herdrChat().items.map((i) => i.id)).toEqual(["m0", "m1", "m2"]);
    expect(herdrChat().start).toBe(0);

    // Snapshot baseline counts before status refreshes arrive
    const reqCountBefore = requests.length;
    const chatWsCountBefore = mockWs.chatSockets().length;

    // Push 3 topology refreshes (both full snapshot and snapshot_delta changing status/title/other panes)
    evWs!.emitJson({
      type: "snapshot_delta",
      seq: 2,
      lists: {
        panes: {
          upsert: [{ ...paneA, agent_status: "working", last_active: 2000 }],
        },
      },
    });
    await flushMicrotasks();

    evWs!.emitJson({
      type: "snapshot_delta",
      seq: 3,
      lists: {
        panes: {
          upsert: [
            { ...paneA, agent_status: "done", terminal_title_stripped: "Task A done", last_active: 3000 },
            {
              pane_id: "hc:pB",
              tab_id: "tab:pB",
              workspace_id: "hc:ws1",
              agent: "pi",
              agent_status: "working",
              cwd: "/home/swj/project/deepbot",
              terminal_title_stripped: "Task B",
              last_active: 3100,
            },
          ],
          order: ["hc:pA", "hc:pB"],
        },
      },
    });
    await flushMicrotasks();

    evWs!.emitJson({
      type: "snapshot",
      seq: 4,
      snapshot: makeRawSnapshot([
        { ...paneA, agent_status: "idle", last_active: 4000 },
        {
          pane_id: "hc:pB",
          tab_id: "tab:pB",
          workspace_id: "hc:ws1",
          agent: "pi",
          agent_status: "done",
          cwd: "/home/swj/project/deepbot",
          terminal_title_stripped: "Task B",
          last_active: 4100,
        },
      ]),
    });
    await flushMicrotasks();

    // Verify zero reconnects and zero re-fired HTTP requests
    expect(mockWs.chatSockets()).toHaveLength(chatWsCountBefore);
    expect(mockWs.chatSockets()[0]!.closed).toBe(false);
    expect(requests.slice(reqCountBefore)).toEqual([]);
    // Earlier loaded history stays intact
    expect(herdrChat().items.map((i) => i.id)).toEqual(["m0", "m1", "m2"]);
    expect(herdrChat().start).toBe(0);
    // And topology delta actually updated workspaces with Pane B!
    expect(herdrWorkspaces()[0]!.panes.map((p) => p.pane_id)).toEqual(["hc:pA", "hc:pB"]);
  } finally {
    disposeRoot?.();
    mockWs.restore();
    globalThis.fetch = origFetch;
    resetState();
  }
});

test("switching panes restores cached history at 0ms, catches up incrementally with since=, skips redundant models/commands, and evicts LRU past 8 panes", async () => {
  const origFetch = globalThis.fetch;
  const mockWs = installMockWebSocket();
  const chatUrls: string[] = [];
  const modelUrls: string[] = [];
  const commandUrls: string[] = [];
  let releaseSlowCatchup: (() => void) | null = null;
  let holdNextPaneACatchup = false;
  let paneACatchupMode: "incremental" | "session_changed" = "incremental";
  let disposeRoot: (() => void) | null = null;

  try {
    globalThis.fetch = ((input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/herdr/models?")) {
        modelUrls.push(url);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              models: [{ id: "gpt-5", label: "GPT-5" }],
              efforts: ["low", "high"],
              current: { model: "gpt-5", effort: "high" },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        );
      }
      if (url.includes("/api/herdr/commands?")) {
        commandUrls.push(url);
        return Promise.resolve(
          new Response(JSON.stringify({ commands: [{ name: "status" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        );
      }
      if (url.includes("/api/herdr/chat?")) {
        chatUrls.push(url);
        const parsed = new URL(url);
        const pane = parsed.searchParams.get("pane") ?? "";
        const before = parsed.searchParams.get("before");
        const since = parsed.searchParams.get("since");

        if (pane === "hc:pA" && before === "100") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                session_id: "sess-a",
                page: { items: [{ id: "a0", kind: "user", text: "earliest A" }], start: 0, end: 100 },
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            )
          );
        }

        if (pane === "hc:pA" && since !== null) {
          const makeResponse = () => {
            if (paneACatchupMode === "session_changed") {
              return new Response(
                JSON.stringify({
                  session_id: "sess-a-v2",
                  page: {
                    items: [{ id: "a-new-1", kind: "user", text: "fresh session" }],
                    start: 0,
                    end: 120,
                  },
                  queued: [],
                  todos: [],
                }),
                { status: 200, headers: { "content-type": "application/json" } }
              );
            }
            return new Response(
              JSON.stringify({
                session_id: "sess-a",
                page: {
                  items: [{ id: "a3", kind: "assistant", text: "arrived while away" }],
                  start: Number(since),
                  end: 650,
                },
                queued: [],
                todos: [],
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            );
          };
          if (holdNextPaneACatchup) {
            holdNextPaneACatchup = false;
            return new Promise<Response>((resolve) => {
              releaseSlowCatchup = () => resolve(makeResponse());
            });
          }
          return Promise.resolve(makeResponse());
        }

        if (pane === "hc:pA") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                session_id: paneACatchupMode === "session_changed" ? "sess-a-v2" : "sess-a",
                page: {
                  items:
                    paneACatchupMode === "session_changed"
                      ? [{ id: "a-new-1", kind: "user", text: "fresh session" }]
                      : [
                          { id: "a1", kind: "user", text: "msg 1" },
                          { id: "a2", kind: "assistant", text: "reply 1" },
                        ],
                  start: paneACatchupMode === "session_changed" ? 0 : 100,
                  end: paneACatchupMode === "session_changed" ? 120 : 500,
                },
                queued: [],
                todos: [],
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            )
          );
        }

        return Promise.resolve(
          new Response(
            JSON.stringify({
              session_id: `sess-${pane}`,
              page: {
                items: [{ id: `${pane}-1`, kind: "user", text: `hello ${pane}` }],
                start: 0,
                end: 200,
              },
              queued: [],
              todos: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ prompt: null, installed: ["claude", "pi"], chats: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      );
    }) as typeof fetch;

    const active = signal(true);
    disposeRoot = connectHerdr(() => active());

    herdrBridge.set({ url: "http://127.0.0.1:41234", token: "tok-test" });
    await flushMicrotasks();

    const evWs = mockWs.eventsSockets()[0]!;
    evWs.emitOpen();

    const paneIds = ["hc:pA", "hc:pB", "hc:p3", "hc:p4", "hc:p5", "hc:p6", "hc:p7", "hc:p8", "hc:p9"];
    evWs.emitJson({
      type: "snapshot",
      seq: 1,
      snapshot: makeRawSnapshot(
        paneIds.map((pid, idx) => ({
          pane_id: pid,
          tab_id: `tab:${pid}`,
          workspace_id: "hc:ws1",
          agent: "pi",
          agent_status: "idle",
          agent_session: { agent: "pi", kind: "id", value: pid === "hc:pA" ? "sess-a" : `sess-${pid}` },
          cwd: "/home/swj/project/deepbot",
          terminal_title_stripped: `Pane ${idx}`,
          last_active: 1000 - idx,
        }))
      ),
    });
    await flushMicrotasks();

    // Load Pane A + earlier history
    expect(selectedHerdrPaneId()).toBe("hc:pA");
    await loadEarlierHerdrChat();
    expect(herdrChat().items.map((i) => i.id)).toEqual(["a0", "a1", "a2"]);
    expect(herdrChat().start).toBe(0);
    expect(herdrChat().end).toBe(500);

    // Switch to Pane B
    selectHerdrPane("hc:pB");
    await flushMicrotasks();
    expect(herdrChat().paneId).toBe("hc:pB");
    expect(herdrChat().items.map((i) => i.id)).toEqual(["hc:pB-1"]);

    // Hold Pane A's catch-up request so we can assert 0ms synchronous cache restore BEFORE HTTP returns!
    holdNextPaneACatchup = true;
    const modelsBeforeReturn = modelUrls.length;
    const commandsBeforeReturn = commandUrls.length;

    selectHerdrPane("hc:pA");

    // 0ms synchronous instant restore from LRU cache!
    expect(herdrChat().paneId).toBe("hc:pA");
    expect(herdrChat().loading).toBe(false);
    expect(herdrChat().items.map((i) => i.id)).toEqual(["a0", "a1", "a2"]);
    expect(herdrModels()?.paneId).toBe("hc:pA");
    expect(herdrCommands().map((c) => c.name)).toEqual(["status"]);

    await flushMicrotasks();
    // Catch-up MUST use since=500, and models/commands MUST be skipped on fresh cache hit!
    const lastChatUrl = chatUrls[chatUrls.length - 1] ?? "";
    expect(lastChatUrl).toContain("pane=hc%3ApA");
    expect(lastChatUrl).toContain("since=500");
    expect(modelUrls.length).toBe(modelsBeforeReturn);
    expect(commandUrls.length).toBe(commandsBeforeReturn);

    // Release catch-up response -> merges new item while keeping earlier history [a0..a3]
    const release = releaseSlowCatchup as (() => void) | null;
    if (release) release();
    await flushMicrotasks();
    expect(herdrChat().items.map((i) => i.id)).toEqual(["a0", "a1", "a2", "a3"]);
    expect(herdrChat().start).toBe(0);
    expect(herdrChat().end).toBe(650);
    expect(mockWs.chatSockets().at(-1)?.url).toContain("from=650");

    // Switch to Pane B and back when Pane A's session changed -> must replace cleanly, never mix old+new session!
    selectHerdrPane("hc:pB");
    await flushMicrotasks();
    paneACatchupMode = "session_changed";
    selectHerdrPane("hc:pA");
    await flushMicrotasks();
    expect(herdrChat().sessionId).toBe("sess-a-v2");
    expect(herdrChat().items.map((i) => i.id)).toEqual(["a-new-1"]);

    // LRU cap test (max 8 panes): visit pB..p9 (8 other panes) -> pA gets evicted from cache
    for (const pid of ["hc:pB", "hc:p3", "hc:p4", "hc:p5", "hc:p6", "hc:p7", "hc:p8", "hc:p9"]) {
      selectHerdrPane(pid);
      await flushMicrotasks();
    }
    const chatCountBeforeEvictedA = chatUrls.length;
    selectHerdrPane("hc:pA");
    // Evicted -> cache miss -> no stale items synchronously, and fetch has NO since=
    expect(herdrChat().items).toHaveLength(0);
    await flushMicrotasks();
    const evictedUrl = chatUrls[chatCountBeforeEvictedA] ?? "";
    expect(evictedUrl).toContain("pane=hc%3ApA");
    expect(evictedUrl).not.toContain("since=");

    // Closing a pane evicts it from cache
    await closeHerdrPane("hc:p9");
    selectHerdrPane("hc:p9");
    expect(herdrChat().items).toHaveLength(0);
  } finally {
    disposeRoot?.();
    mockWs.restore();
    globalThis.fetch = origFetch;
    resetState();
  }
});

test("snapshot_delta seq gap closes events socket to trigger full-snapshot redial, and late-arriving session_id still attaches chat stream", async () => {
  const origFetch = globalThis.fetch;
  const mockWs = installMockWebSocket();
  let transcriptReady = false;
  let disposeRoot: (() => void) | null = null;

  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/herdr/chat?")) {
        if (!transcriptReady) {
          return new Response(
            JSON.stringify({ error: { code: "no_agent_session", message: "no chat transcript for this pane" } }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            session_id: "sess-late-1",
            page: {
              items: [{ id: "pi:1:0", kind: "assistant", text: "ready!" }],
              start: 0,
              end: 90,
            },
            queued: [],
            todos: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ models: [], efforts: [], commands: [], prompt: null, installed: ["pi"], chats: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const active = signal(true);
    disposeRoot = connectHerdr(() => active());

    herdrBridge.set({ url: "http://127.0.0.1:41234", token: "tok-test" });
    await flushMicrotasks();

    const evWs = mockWs.eventsSockets()[0]!;
    evWs.emitOpen();

    const freshPi = {
      pane_id: "hc:pi1",
      tab_id: "tab:pi1",
      workspace_id: "hc:ws1",
      agent: "pi",
      agent_status: "idle",
      cwd: "/home/swj/project/deepbot",
      terminal_title_stripped: "Pi",
    };
    evWs.emitJson({ type: "snapshot", seq: 1, snapshot: makeRawSnapshot([freshPi]) });
    await flushMicrotasks();

    // No transcript yet -> no chat WS open
    expect(mockWs.chatSockets()).toHaveLength(0);

    // Late session_id arrives via snapshot_delta -> must attach chat stream!
    transcriptReady = true;
    evWs.emitJson({
      type: "snapshot_delta",
      seq: 2,
      lists: {
        panes: {
          upsert: [
            {
              ...freshPi,
              agent_status: "working",
              agent_session: { agent: "pi", kind: "id", value: "sess-late-1" },
            },
          ],
        },
      },
    });
    await flushMicrotasks();

    expect(mockWs.chatSockets()).toHaveLength(1);
    expect(herdrChat().items.map((i) => i.text)).toEqual(["ready!"]);

    // Seq gap (jumping from 2 -> 5) must close events socket so client redials for a whole snapshot
    evWs.emitJson({
      type: "snapshot_delta",
      seq: 5,
      lists: { panes: { upsert: [{ ...freshPi, agent_status: "done" }] } },
    });
    expect(evWs.closed).toBe(true);
  } finally {
    disposeRoot?.();
    mockWs.restore();
    globalThis.fetch = origFetch;
    resetState();
  }
});

test("applyHerdrSnapshotDelta patches set/unset/lists upsert/remove/order and rejects mismatched order", () => {
  const base = {
    version: 1,
    obsolete: true,
    workspaces: [{ workspace_id: "w1", label: "a" }],
    panes: [
      { pane_id: "p1", agent_status: "idle" },
      { pane_id: "p2", agent_status: "working" },
    ],
  };

  const next = applyHerdrSnapshotDelta(base, {
    set: { version: 2 },
    unset: ["obsolete"],
    lists: {
      panes: {
        upsert: [
          { pane_id: "p1", agent_status: "done" },
          { pane_id: "p3", agent_status: "idle" },
        ],
        remove: ["p2"],
        order: ["p3", "p1"],
      },
    },
  });
  expect(next).not.toBeNull();
  expect(next!.version).toBe(2);
  expect("obsolete" in next!).toBe(false);
  expect((next!.panes as { pane_id: string; agent_status: string }[]).map((p) => `${p.pane_id}:${p.agent_status}`)).toEqual([
    "p3:idle",
    "p1:done",
  ]);

  // New item without order naming it must return null (triggers full-snapshot redial)
  const invalid = applyHerdrSnapshotDelta(base, {
    lists: {
      panes: {
        upsert: [{ pane_id: "p3", agent_status: "idle" }],
      },
    },
  });
  expect(invalid).toBeNull();
});
