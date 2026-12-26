import { expect, open, test } from "nsh/test";
import {
  resolveHerdrComposerControls,
  resolveNewChatAgentEntries,
} from "../ui/features/herdr/herdr-chat-model";
import {
  createHerdrAgentSession,
  herdrBridge,
  herdrChat,
  herdrCommands,
  herdrConnected,
  herdrInstalledAgents,
  herdrModels,
  herdrOnline,
  herdrPendingPaneAgents,
  herdrWorkspaces,
  loadAndFollowPaneChat,
  resolvePaneAgent,
  selectHerdrPane,
  selectedHerdrPaneId,
  switchHerdrEffort,
  switchHerdrModel,
  type HerdrPaneInfo,
  type HerdrWorkspaceGroup,
} from "../ui/state/herdr";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;

function makePane(
  paneId: string,
  agent: string,
  title: string,
  workspaceId = "hc:ws1",
  cwd = "/home/swj/project/deepbot"
): HerdrPaneInfo {
  return {
    pane_id: paneId,
    tab_id: `tab:${paneId}`,
    workspace_id: workspaceId,
    workspace_name: "deepbot",
    tab_title: title,
    title,
    cwd,
    agent,
    ...(agent ? { session_agent: agent, session_kind: "id", session_id: `sess-${paneId}` } : {}),
    last_active_at: Date.now() - 10_000,
    status: "idle",
  };
}

function makeWorkspace(panes: HerdrPaneInfo[]): HerdrWorkspaceGroup {
  return {
    workspace_id: "hc:ws1",
    name: "deepbot",
    cwd: "/home/swj/project/deepbot",
    panes,
  };
}

test("clicking workspace new-chat button opens agent selection popover instead of blind-creating a chat", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { herdrDemo: true } } });
  await app.waitFor("id:surface-tab-herdr");
  await app.press("id:surface-tab-herdr");
  await app.waitFor("id:herdr-ws-row-hc:ws1");

  await app.hover("id:herdr-ws-row-hc:ws1");
  await app.waitFor("id:herdr-ws-new-chat-hc:ws1");
  await app.press("id:herdr-ws-new-chat-hc:ws1");

  // Must present the agent picker popover before launching any session.
  await app.waitFor("id:herdr-new-chat-popover");
  expect(app.shows("id:herdr-new-chat-agent-terminal")).toBe(true);
  expect(app.shows("id:herdr-new-chat-agent-claude")).toBe(true);
  expect(app.shows("id:herdr-new-chat-agent-codex")).toBe(true);
  expect(app.shows("id:herdr-new-chat-agent-pi")).toBe(true);
  expect(app.shows("id:herdr-new-chat-agent-opencode")).toBe(true);
  expect(app.shows("id:herdr-new-chat-agent-agy")).toBe(true);
  expect(app.shows("id:herdr-new-chat-agent-grok")).toBe(true);
  expect(app.shows("id:herdr-new-chat-worktree")).toBe(true);
  expect(app.shows("id:herdr-new-chat-more")).toBe(true);
  expect(app.shows("id:herdr-new-chat-new-space")).toBe(true);

  // Clicking "更多选项" opens the full NewHerdrAgentDialog preselected on this workspace.
  await app.press("id:herdr-new-chat-more");
  await app.waitFor("id:new-herdr-agent-dialog");
  await app.press("id:new-herdr-agent-dialog >> text:取消");
  await app.waitFor("id:new-herdr-agent-dialog", { state: "gone" });
});

test("switching from Claude pane to Antigravity pane clears Claude model/effort instead of leaking them", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { herdrDemo: true } } });
  const claudePane = makePane("hc:p1", "claude", "Claude 会话");
  const agyPane = makePane("hc:p-agy", "agy", "Antigravity 会话");

  await app.waitFor("id:surface-tab-herdr");
  await app.host.send("herdr-workspaces", { workspaces: [makeWorkspace([claudePane, agyPane])] });
  await app.press("id:surface-tab-herdr");
  await app.waitFor("id:herdr-pane-row-hc:p1");
  await app.waitFor("id:herdr-pane-row-hc:p-agy");

  // Initially on Claude pane hc:p1: Claude Opus 5.6 and effort 超高 are visible.
  expect(app.texts().some((t) => t.includes("Opus 5.6"))).toBe(true);
  expect(app.texts().some((t) => t.includes("超高"))).toBe(true);

  // Switch to Antigravity pane hc:p-agy.
  await app.press("id:herdr-pane-row-hc:p-agy");
  await app.waitFor("label:给 Antigravity 发消息");

  // Previous Claude pane's model & effort must NOT leak into Antigravity's composer footer.
  expect(app.texts().some((t) => t.includes("Opus 5.6"))).toBe(false);
  expect(app.texts().some((t) => t.includes("Opus 5.5"))).toBe(false);
  expect(app.texts().some((t) => t.includes("超高"))).toBe(false);
  expect(app.shows("id:herdr-composer-model")).toBe(false);
  expect(app.shows("id:herdr-composer-effort")).toBe(false);
});

test("loadAndFollowPaneChat passes agent and cwd to /api/herdr/models and /api/herdr/commands and clears stale catalog", async () => {
  const origFetch = globalThis.fetch;
  const requestedUrls: string[] = [];

  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes("/api/herdr/models")) {
        const parsed = new URL(url);
        const agent = parsed.searchParams.get("agent") ?? "";
        if (agent === "agy") {
          return new Response(
            JSON.stringify({
              models: [{ id: "gemini-4-neon-high", label: "Gemini Neon (High)" }],
              efforts: ["low", "medium", "high", "xhigh", "max"],
              current: { model: "gemini-4-neon-high", effort: "high" },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            models: [{ id: "opus", label: "Opus" }],
            efforts: ["low", "medium", "high"],
            current: { model: "claude-opus-5-5", effort: "low" },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("/api/herdr/commands")) {
        return new Response(JSON.stringify({ commands: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/herdr/chat")) {
        return new Response(
          JSON.stringify({
            session_id: "sess-agy",
            page: { items: [], start: 0, end: 0 },
            queued: [],
            todos: [],
            settings: null,
            home: "/home/swj",
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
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
    herdrWorkspaces.set([makeWorkspace([makePane("hc:p-claude", "claude", "Claude"), makePane("hc:p-agy", "agy", "Antigravity")])]);
    herdrModels.set({
      paneId: "hc:p-claude",
      agent: "claude",
      models: [{ id: "opus", label: "Opus" }],
      efforts: ["low", "medium", "high"],
      currentModel: "claude-opus-5-5",
      currentEffort: "low",
    });
    herdrCommands.set([{ name: "claude-only", description: "Claude cmd" }]);

    selectHerdrPane("hc:p-agy");
    await loadAndFollowPaneChat("hc:p-agy");
    await new Promise((r) => setTimeout(r, 20));

    const modelsReq = requestedUrls.find((u) => u.includes("/api/herdr/models"));
    const commandsReq = requestedUrls.find((u) => u.includes("/api/herdr/commands"));
    expect(modelsReq).toBeTruthy();
    expect(commandsReq).toBeTruthy();

    const modelsUrl = new URL(modelsReq!);
    expect(modelsUrl.searchParams.get("agent")).toBe("agy");
    expect(modelsUrl.searchParams.get("cwd")).toBe("/home/swj/project/deepbot");
    expect(modelsUrl.searchParams.get("fast")).toBe("1");

    const commandsUrl = new URL(commandsReq!);
    expect(commandsUrl.searchParams.get("agent")).toBe("agy");

    expect(herdrModels()?.paneId).toBe("hc:p-agy");
    expect(herdrModels()?.agent).toBe("agy");
    expect(herdrModels()?.currentModel).toBe("gemini-4-neon-high");
    expect(herdrModels()?.currentEffort).toBe("high");
    expect(herdrCommands()).toEqual([]);
  } finally {
    globalThis.fetch = origFetch;
    herdrBridge.set(null);
    herdrWorkspaces.set([]);
    herdrModels.set(null);
    herdrCommands.set([]);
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
    selectedHerdrPaneId.set("");
    herdrInstalledAgents.set([]);
  }
});

test("switchHerdrModel and switchHerdrEffort only send compatible slash commands per agent", async () => {
  const origFetch = globalThis.fetch;
  const sentPrompts: { pane: string; text: string }[] = [];

  try {
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.body && typeof init.body === "string") {
        const payload = JSON.parse(init.body) as { method?: string; params?: { target?: string; text?: string } };
        if (payload.method === "agent.prompt" && payload.params?.target && payload.params?.text) {
          sentPrompts.push({ pane: payload.params.target, text: payload.params.text });
        }
      }
      return new Response(JSON.stringify({ result: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    herdrBridge.set({ url: "http://127.0.0.1:41234", token: "tok-test" });
    const panes = [
      makePane("hc:p-agy", "agy", "Antigravity"),
      makePane("hc:p-codex", "codex", "Codex"),
      makePane("hc:p-opencode", "opencode", "OpenCode"),
      makePane("hc:p-grok", "grok", "Grok"),
      makePane("hc:p-claude", "claude", "Claude"),
      makePane("hc:p-pi", "pi", "pi"),
      makePane("hc:p-omp", "omp", "OMP"),
    ];
    herdrWorkspaces.set([makeWorkspace(panes)]);

    // Antigravity, Codex, OpenCode, Grok must NOT receive /model or /effort slash commands.
    for (const unsupportedPane of ["hc:p-agy", "hc:p-codex", "hc:p-opencode", "hc:p-grok"]) {
      selectedHerdrPaneId.set(unsupportedPane);
      await switchHerdrModel("some-model");
      await switchHerdrEffort("high");
    }
    expect(sentPrompts).toEqual([]);

    // Claude uses /model and /effort.
    selectedHerdrPaneId.set("hc:p-claude");
    await switchHerdrModel("sonnet");
    await switchHerdrEffort("high");

    // pi uses /model and /thinking.
    selectedHerdrPaneId.set("hc:p-pi");
    await switchHerdrModel("openai/gpt-5");
    await switchHerdrEffort("medium");

    // omp uses /switch and /thinking.
    selectedHerdrPaneId.set("hc:p-omp");
    await switchHerdrModel("anthropic/claude-sonnet");
    await switchHerdrEffort("xhigh");

    expect(sentPrompts).toEqual([
      { pane: "hc:p-claude", text: "/model sonnet" },
      { pane: "hc:p-claude", text: "/effort high" },
      { pane: "hc:p-pi", text: "/model openai/gpt-5" },
      { pane: "hc:p-pi", text: "/thinking medium" },
      { pane: "hc:p-omp", text: "/switch anthropic/claude-sonnet" },
      { pane: "hc:p-omp", text: "/thinking xhigh" },
    ]);
  } finally {
    globalThis.fetch = origFetch;
    herdrBridge.set(null);
    herdrWorkspaces.set([]);
    selectedHerdrPaneId.set("");
  }
});

test("resolveNewChatAgentEntries lists Terminal plus installed agents in canonical order and falls back to core set when unknown", () => {
  const unknown = resolveNewChatAgentEntries(null);
  expect(unknown.map((e) => e.id)).toEqual(["", "claude", "codex", "pi", "opencode", "agy", "grok"]);
  expect(unknown.map((e) => e.menuLabel)).toEqual([
    "终端",
    "Claude Code",
    "Codex",
    "pi",
    "OpenCode",
    "Antigravity",
    "Grok Build",
  ]);

  const installed = resolveNewChatAgentEntries(["grok", "antigravity", "claude", "agy", "custom-bot"]);
  expect(installed.map((e) => e.id)).toEqual(["", "claude", "agy", "grok", "custom-bot"]);
  expect(installed.map((e) => e.menuLabel)).toEqual(["终端", "Claude Code", "Antigravity", "Grok Build", "Custom-bot"]);
});

test("resolveHerdrComposerControls isolates per-agent model/effort display and interactivity across all agents", () => {
  const emptyChat = { paneId: "hc:p-agy", archiveId: "", settings: null };
  const staleClaudeCatalog = {
    paneId: "hc:p-claude",
    agent: "claude",
    models: [{ id: "opus", label: "Opus" }],
    efforts: ["low", "medium", "high"],
    currentModel: "claude-opus-5-5",
    currentEffort: "low",
  };

  // Stale Claude catalog must never bleed into Antigravity pane.
  const agyWithStale = resolveHerdrComposerControls({
    paneId: "hc:p-agy",
    archiveId: "",
    agent: "agy",
    readOnly: false,
    chat: emptyChat,
    catalog: staleClaudeCatalog,
  });
  expect(agyWithStale.agentName).toBe("Antigravity");
  expect(agyWithStale.showModel).toBe(false);
  expect(agyWithStale.showEffort).toBe(false);
  expect(agyWithStale.canSwitchModel).toBe(false);
  expect(agyWithStale.canSwitchEffort).toBe(false);

  // Antigravity's own catalog displays clean model + effort as read-only (no duplicate "(High)" suffix, no switcher).
  const agyOwn = resolveHerdrComposerControls({
    paneId: "hc:p-agy",
    archiveId: "",
    agent: "agy",
    readOnly: false,
    chat: emptyChat,
    catalog: {
      paneId: "hc:p-agy",
      agent: "agy",
      models: [{ id: "gemini-4-neon-high", label: "Gemini Neon (High)" }],
      efforts: ["low", "medium", "high", "xhigh", "max"],
      currentModel: "gemini-4-neon-high",
      currentEffort: "high",
    },
  });
  expect(agyOwn.modelLabel).toBe("Gemini Neon");
  expect(agyOwn.effortLabel).toBe("高");
  expect(agyOwn.showModel).toBe(true);
  expect(agyOwn.showEffort).toBe(true);
  expect(agyOwn.canSwitchModel).toBe(false);
  expect(agyOwn.canSwitchEffort).toBe(false);

  // pi model with efforts: [] disables effort switching while keeping model switching enabled.
  const piNoThinking = resolveHerdrComposerControls({
    paneId: "hc:p-pi",
    archiveId: "",
    agent: "pi",
    readOnly: false,
    chat: {
      paneId: "hc:p-pi",
      archiveId: "",
      settings: { model: "openai/gpt-4o-mini", effort: "", cwd: "/tmp", gitBranch: "", permissionMode: "", contextTokens: 0 },
    },
    catalog: {
      paneId: "hc:p-pi",
      agent: "pi",
      models: [{ id: "openai/gpt-4o-mini", label: "gpt-4o-mini", efforts: [] }],
      efforts: ["off", "low", "medium", "high"],
      currentModel: "openai/gpt-4o-mini",
      currentEffort: "",
    },
  });
  expect(piNoThinking.modelLabel).toBe("gpt-4o-mini");
  expect(piNoThinking.canSwitchModel).toBe(true);
  expect(piNoThinking.canSwitchEffort).toBe(false);
  expect(piNoThinking.showEffort).toBe(false);

  // OpenCode with empty catalog shows nothing instead of Claude fallback.
  const opencodeEmpty = resolveHerdrComposerControls({
    paneId: "hc:p-oc",
    archiveId: "",
    agent: "opencode",
    readOnly: false,
    chat: { paneId: "hc:p-oc", archiveId: "", settings: null },
    catalog: { paneId: "hc:p-oc", agent: "opencode", models: [], efforts: [], currentModel: "", currentEffort: "" },
  });
  expect(opencodeEmpty.showModel).toBe(false);
  expect(opencodeEmpty.showEffort).toBe(false);
  expect(opencodeEmpty.canSwitchModel).toBe(false);
  expect(opencodeEmpty.canSwitchEffort).toBe(false);
});

test("createHerdrAgentSession launches chosen agent with worktree flag and tracks pending pane agent before snapshot arrives", async () => {
  const origFetch = globalThis.fetch;
  const launches: Record<string, unknown>[] = [];
  try {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/herdr/launch") && typeof init?.body === "string") {
        launches.push(JSON.parse(init.body) as Record<string, unknown>);
        return new Response(JSON.stringify({ state: "done", pane_id: "hc:new-agy" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    herdrBridge.set({ url: "http://127.0.0.1:41234", token: "tok-test" });
    herdrWorkspaces.set([makeWorkspace([])]);

    const ok = await createHerdrAgentSession({
      workspaceId: "hc:ws1",
      cwd: "/home/swj/project/deepbot",
      agent: "agy",
      prompt: "",
      worktree: true,
    });
    expect(ok).toBe(true);
    expect(launches).toHaveLength(1);
    expect(launches[0]?.workspace_id).toBe("hc:ws1");
    expect(launches[0]?.agent).toBe("agy");
    expect(launches[0]?.worktree).toBe(true);
    expect(selectedHerdrPaneId()).toBe("hc:new-agy");
    expect(resolvePaneAgent(undefined, "hc:new-agy")).toBe("agy");
  } finally {
    globalThis.fetch = origFetch;
    herdrBridge.set(null);
    herdrWorkspaces.set([]);
    herdrPendingPaneAgents.set({});
    selectedHerdrPaneId.set("");
  }
});
