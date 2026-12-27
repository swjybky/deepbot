import { expect, open, test } from "nsh/test";
import { resolveHerdrComposerControls } from "../ui/features/herdr/herdr-chat-model";
import {
  applyComposerPopupPick,
  groupAndFilterModelOptions,
  resolveComposerPopup,
} from "../ui/features/herdr/herdr-composer-model";
import {
  herdrBridge,
  herdrChat,
  herdrCommands,
  herdrConnected,
  herdrModels,
  herdrOnline,
  herdrPendingPaneAgents,
  herdrViewMode,
  herdrWorkspaces,
  loadAndFollowPaneChat,
  selectedHerdrPaneId,
  setHerdrPermissionMode,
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

test("typing / in Herdr composer opens searchable slash command popover and inserts chosen command", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { herdrDemo: true } } });
  await app.waitFor("id:surface-tab-herdr");
  await app.press("id:surface-tab-herdr");
  await app.waitFor("id:herdr-composer-input");

  // Typing / opens the floating slash command popover with agent commands
  await app.type("id:herdr-composer-input", "/");
  await app.waitFor("id:herdr-slash-popover");
  expect(app.shows("id:herdr-slash-item-compact")).toBe(true);
  expect(app.shows("id:herdr-slash-item-clear")).toBe(true);

  // Typing narrows the list
  await app.type("id:herdr-composer-input", "comp");
  expect(app.shows("id:herdr-slash-item-compact")).toBe(true);
  expect(app.shows("id:herdr-slash-item-clear")).toBe(false);

  // Clicking a command inserts "/compact " and closes the popover
  await app.press("id:herdr-slash-item-compact");
  await app.waitFor("id:herdr-slash-popover", { state: "gone" });
  expect(app.value("id:herdr-composer-input")).toBe("/compact ");

  // Typing a filesystem path must NOT trigger the slash popover
  await app.clear("id:herdr-composer-input");
  await app.type("id:herdr-composer-input", "/Users/me/shot.png");
  expect(app.shows("id:herdr-slash-popover")).toBe(false);

  // Clicking the toolbar slash button opens the popover even when draft is empty
  await app.clear("id:herdr-composer-input");
  await app.press("id:herdr-composer-commands");
  await app.waitFor("id:herdr-slash-popover");
  await app.press("id:herdr-composer-commands");
  await app.waitFor("id:herdr-slash-popover", { state: "gone" });

  // Keyboard navigation: Down moves to /clear, Tab inserts "/clear ", Escape dismisses
  await app.type("id:herdr-composer-input", "/");
  await app.waitFor("id:herdr-slash-popover");
  await app.keyboard.press("down");
  await app.keyboard.press("tab");
  await app.waitFor("id:herdr-slash-popover", { state: "gone" });
  expect(app.value("id:herdr-composer-input")).toBe("/clear ");

  await app.clear("id:herdr-composer-input");
  await app.type("id:herdr-composer-input", "/");
  await app.waitFor("id:herdr-slash-popover");
  await app.keyboard.press("escape");
  await app.waitFor("id:herdr-slash-popover", { state: "gone" });
});

test("Herdr composer opens Alma-style popovers for model, effort, and permission controls", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { herdrDemo: true } } });
  await app.waitFor("id:surface-tab-herdr");
  await app.press("id:surface-tab-herdr");
  await app.waitFor("id:herdr-composer-model");

  // Model popover opens with search input and options
  await app.press("id:herdr-composer-model");
  await app.waitFor("id:herdr-model-popover");
  expect(app.shows("id:herdr-model-search")).toBe(true);
  await app.press("id:herdr-composer-model");
  await app.waitFor("id:herdr-model-popover", { state: "gone" });

  // Effort popover opens with thinking levels
  await app.press("id:herdr-composer-effort");
  await app.waitFor("id:herdr-effort-popover");
  expect(app.shows("id:herdr-effort-option-high")).toBe(true);
  await app.press("id:herdr-composer-effort");
  await app.waitFor("id:herdr-effort-popover", { state: "gone" });

  // Permission popover opens with ask / bypass modes
  await app.press("id:herdr-composer-permission");
  await app.waitFor("id:herdr-permission-popover");
  expect(app.shows("id:herdr-permission-option-ask")).toBe(true);
  expect(app.shows("id:herdr-permission-option-bypass")).toBe(true);
});

test("Herdr composer preserves unsent drafts per pane and never leaks stale controls across agents", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { herdrDemo: true } } });
  const claudePane = makePane("hc:p1", "claude", "Claude 会话");
  const agyPane = makePane("hc:p-agy", "agy", "Antigravity 会话");

  await app.waitFor("id:surface-tab-herdr");
  await app.host.send("herdr-workspaces", { workspaces: [makeWorkspace([claudePane, agyPane])] });
  await app.press("id:surface-tab-herdr");
  await app.waitFor("id:herdr-composer-input");

  // Type a draft on Claude pane
  await app.type("id:herdr-composer-input", "保留给 Claude 的草稿");
  expect(app.value("id:herdr-composer-input")).toBe("保留给 Claude 的草稿");

  // Switch to Antigravity pane: draft clears, Claude's Opus 5.6 does NOT leak,
  // and Antigravity still displays its own model/effort/permission/context controls!
  await app.press("id:herdr-pane-row-hc:p-agy");
  await app.waitFor("label:给 Antigravity 发消息");
  expect(app.value("id:herdr-composer-input")).toBe("");
  expect(app.texts().some((t) => t.includes("Opus 5.6"))).toBe(false);
  expect(app.shows("id:herdr-composer-model")).toBe(true);
  expect(app.shows("id:herdr-composer-effort")).toBe(true);
  expect(app.shows("id:herdr-composer-permission")).toBe(true);
  expect(app.shows("id:herdr-composer-context")).toBe(true);

  // Switch back to Claude pane: Claude's unsent draft is restored
  await app.press("id:herdr-pane-row-hc:p1");
  await app.waitFor("label:给 Claude 发消息");
  expect(app.value("id:herdr-composer-input")).toBe("保留给 Claude 的草稿");
});

test("resolveHerdrComposerControls keeps model/effort controls visible for Codex, Antigravity, Pi, OMP, and Grok", () => {
  const emptyChat = (paneId: string) => ({ paneId, archiveId: "", settings: null });

  // Codex with cold/empty catalog still renders interactive model & effort chips
  const codexCold = resolveHerdrComposerControls({
    paneId: "hc:p-codex",
    archiveId: "",
    agent: "codex",
    readOnly: false,
    chat: emptyChat("hc:p-codex"),
    catalog: null,
  });
  expect(codexCold.showModel).toBe(true);
  expect(codexCold.canSwitchModel).toBe(true);
  expect(codexCold.showEffort).toBe(true);
  expect(codexCold.canSwitchEffort).toBe(true);
  expect(codexCold.effortOptions).toEqual(["low", "medium", "high", "xhigh"]);

  // Antigravity groups per-level model entries into a single model family and enables live switching
  const agyGrouped = resolveHerdrComposerControls({
    paneId: "hc:p-agy",
    archiveId: "",
    agent: "agy",
    readOnly: false,
    chat: emptyChat("hc:p-agy"),
    catalog: {
      paneId: "hc:p-agy",
      agent: "agy",
      models: [
        { id: "gemini-4-neon-low", label: "Gemini Neon (Low)" },
        { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
        { id: "gemini-4-neon-xhigh", label: "Gemini Neon (XHigh)" },
      ],
      efforts: ["low", "medium", "high", "xhigh", "max"],
      currentModel: "gemini-4-neon-high",
      currentEffort: "high",
    },
  });
  expect(agyGrouped.modelLabel).toBe("Gemini Neon");
  expect(agyGrouped.effortLabel).toBe("高");
  expect(agyGrouped.canSwitchModel).toBe(true);
  expect(agyGrouped.canSwitchEffort).toBe(true);
  expect(agyGrouped.modelOptions).toHaveLength(1);
  expect(agyGrouped.modelOptions[0]?.label).toBe("Gemini Neon");
  expect(agyGrouped.effortOptions).toEqual(["low", "high", "xhigh"]);

  // Pi while cold/loading still shows Model & Effort chips instead of blank toolbar
  const piLoading = resolveHerdrComposerControls({
    paneId: "hc:p-pi",
    archiveId: "",
    agent: "pi",
    readOnly: false,
    chat: emptyChat("hc:p-pi"),
    catalog: {
      paneId: "hc:p-pi",
      agent: "pi",
      models: [],
      efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      currentModel: "",
      currentEffort: "",
      loading: true,
    },
  });
  expect(piLoading.showModel).toBe(true);
  expect(piLoading.canSwitchModel).toBe(true);
  expect(piLoading.showEffort).toBe(true);
  expect(piLoading.canSwitchEffort).toBe(true);
});

test("setHerdrPermissionMode sends pane_id payload and switchHerdrModel/Effort emit Alma-aligned commands", async () => {
  const origFetch = globalThis.fetch;
  const sentPrompts: { pane: string; text: string }[] = [];
  const permRequests: Record<string, unknown>[] = [];

  try {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/herdr/permission-mode") && typeof init?.body === "string") {
        permRequests.push(JSON.parse(init.body) as Record<string, unknown>);
        return new Response(JSON.stringify({ result: { permission_mode: "bypass" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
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
    herdrWorkspaces.set([
      makeWorkspace([
        makePane("hc:p-codex", "codex", "Codex"),
        makePane("hc:p-agy", "agy", "Antigravity"),
        makePane("hc:p-omp", "omp", "OMP"),
        makePane("hc:p-grok", "grok", "Grok"),
        makePane("hc:p-opencode", "opencode", "OpenCode"),
      ]),
    ]);

    // Permission mode sends pane_id (not pane) matching herdr-bridge route
    selectedHerdrPaneId.set("hc:p-agy");
    await setHerdrPermissionMode("bypass");
    expect(permRequests).toHaveLength(1);
    expect(permRequests[0]?.pane_id).toBe("hc:p-agy");
    expect(permRequests[0]?.mode).toBe("bypass");

    // Antigravity uses /model and /effort
    await switchHerdrModel("gemini-4-neon-high");
    await switchHerdrEffort("xhigh");

    // Codex uses /model <slug> and /model <slug> --reasoning=<level>
    selectedHerdrPaneId.set("hc:p-codex");
    await switchHerdrModel("gpt-5.4-codex");
    await switchHerdrEffort("high");

    // OMP uses /switch and /effort
    selectedHerdrPaneId.set("hc:p-omp");
    await switchHerdrModel("anthropic/claude-sonnet");
    await switchHerdrEffort("medium");

    // Grok uses /model and /effort
    selectedHerdrPaneId.set("hc:p-grok");
    await switchHerdrModel("grok-code-1");
    await switchHerdrEffort("high");

    // OpenCode still does not accept live slash switches
    selectedHerdrPaneId.set("hc:p-opencode");
    await switchHerdrModel("some-model");
    await switchHerdrEffort("high");

    expect(sentPrompts).toEqual([
      { pane: "hc:p-agy", text: "/model gemini-4-neon-high" },
      { pane: "hc:p-agy", text: "/effort xhigh" },
      { pane: "hc:p-codex", text: "/model gpt-5.4-codex" },
      { pane: "hc:p-codex", text: "/model gpt-5.4-codex --reasoning=high" },
      { pane: "hc:p-omp", text: "/switch anthropic/claude-sonnet" },
      { pane: "hc:p-omp", text: "/effort medium" },
      { pane: "hc:p-grok", text: "/model grok-code-1" },
      { pane: "hc:p-grok", text: "/effort high" },
    ]);
  } finally {
    globalThis.fetch = origFetch;
    herdrBridge.set(null);
    herdrWorkspaces.set([]);
    selectedHerdrPaneId.set("");
  }
});

test("newly launched pending agent pane stays in chat view even when initial transcript returns no_transcript", async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/herdr/chat")) {
        return new Response(JSON.stringify({ error: { code: "no_transcript", message: "no chat transcript for this pane" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ models: [], efforts: [], commands: [], prompt: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    herdrBridge.set({ url: "http://127.0.0.1:41234", token: "tok-test" });
    herdrWorkspaces.set([]);
    herdrPendingPaneAgents.set({ "hc:new-codex": "codex" });
    selectedHerdrPaneId.set("hc:new-codex");
    herdrViewMode.set("chat");

    await loadAndFollowPaneChat("hc:new-codex");
    expect(herdrViewMode()).toBe("chat");
  } finally {
    globalThis.fetch = origFetch;
    herdrBridge.set(null);
    herdrPendingPaneAgents.set({});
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
  }
});

test("resolveComposerPopup supports @ Claude subagents, $ Codex skills, and grouped searchable model options", () => {
  const claudeMention = resolveComposerPopup({
    agent: "claude",
    draft: "请让 @rev",
    hasAttachments: false,
    ownCommands: [],
    mentions: [
      { name: "reviewer", description: "代码审查代理", source: "agent" },
      { name: "planner", description: "规划代理", source: "agent" },
    ],
    dismissedAt: null,
    manualSlashOpen: false,
  });
  expect(claudeMention?.kind).toBe("mention");
  expect(claudeMention?.sigil).toBe("@");
  expect(claudeMention?.items.map((i) => i.name)).toEqual(["reviewer"]);
  expect(applyComposerPopupPick("请让 @rev", claudeMention!, claudeMention!.items[0]!)).toBe("请让 @agent-reviewer ");

  const codexMention = resolveComposerPopup({
    agent: "codex",
    draft: "执行 $ver",
    hasAttachments: false,
    ownCommands: [],
    mentions: [{ name: "verify-deepbot", description: "验证 DeepBot", source: "skill" }],
    dismissedAt: null,
    manualSlashOpen: false,
  });
  expect(codexMention?.kind).toBe("mention");
  expect(codexMention?.sigil).toBe("$");
  expect(applyComposerPopupPick("执行 $ver", codexMention!, codexMention!.items[0]!)).toBe("执行 $verify-deepbot ");

  const grouped = groupAndFilterModelOptions(
    [
      { id: "openai/gpt-5.4", label: "GPT 5.4", group: "openai" },
      { id: "anthropic/claude-opus-5-6", label: "Opus 5.6", group: "anthropic" },
    ],
    "my-custom/model-v1",
    "anthropic/claude-opus-5-6",
    (id) => id
  );
  expect(grouped.rows.some((r) => r.kind === "custom" && r.id === "my-custom/model-v1")).toBe(true);
});
