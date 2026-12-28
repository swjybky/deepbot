import { expect, open, test } from "nsh/test";
import {
  buildLineDiff,
  classifyHerdrAttentionBucket,
  computeTurnChangedFiles,
  createHerdrScrollMachine,
  describeHerdrLanded,
  extractAskUserQuestions,
  extractHerdrTurnGroupIds,
  extractToolCodeBlock,
  extractToolDiffBlocks,
  findHerdrChatMatches,
  groupHerdrChatItems,
  isHerdrPaneUnread,
  parseInlineFileLink,
  stripMarkdownToPlainText,
} from "../ui/features/herdr/herdr-chat-model";
import {
  branchHerdrConversation,
  cancelHerdrResume,
  clearHerdrBridge,
  closeHerdrChatFind,
  fetchHerdrLanded,
  fetchHerdrMutes,
  herdrBridge,
  herdrComposerDrafts,
  herdrImageUrl,
  herdrLanded,
  herdrMutes,
  herdrPaneLastSeen,
  herdrPendingEditResend,
  herdrWorkspaces,
  isHerdrPaneMuted,
  isHerdrWorkspaceMuted,
  markAllHerdrRead,
  markHerdrPaneSeen,
  parseHerdrSnapshot,
  renameHerdrPane,
  resumeHerdrNow,
  retryHerdrTurn,
  scheduleHerdrResume,
  selectedHerdrArchiveId,
  selectedHerdrPaneId,
  toggleHerdrPaneMute,
  toggleHerdrWorkspaceMute,
  type HerdrChatItem,
  type HerdrPaneInfo,
} from "../ui/state/herdr";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;

function makePane(overrides: Partial<HerdrPaneInfo> = {}): HerdrPaneInfo {
  return {
    pane_id: "hc:p1",
    tab_id: "tab:hc:p1",
    workspace_id: "hc:ws1",
    workspace_name: "deepbot",
    tab_title: "测试会话",
    title: "测试会话",
    cwd: "/home/swj/project/deepbot",
    agent: "claude",
    session_agent: "claude",
    session_kind: "id",
    session_id: "sess-1",
    status: "idle",
    ...overrides,
  };
}

function withMockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>
): () => void {
  const g = globalThis as unknown as { fetch: typeof fetch };
  const orig = g.fetch;
  g.fetch = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input);
    return Promise.resolve(handler(url, init));
  };
  return () => {
    g.fetch = orig;
  };
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function resetUnitState() {
  clearHerdrBridge();
  closeHerdrChatFind();
  herdrWorkspaces.set([]);
  herdrLanded.set({});
  herdrMutes.set({ workspaces: [], tabs: [] });
  herdrPaneLastSeen.set({});
  herdrComposerDrafts.set({});
  herdrPendingEditResend.set(null);
  selectedHerdrPaneId.set("");
  selectedHerdrArchiveId.set("");
}

test("Phase 3 diff, code, ask-question, and turn changed-files models compute accurate summaries", () => {
  const diff = buildLineDiff("const a = 1;\nconst b = 2;\nconst c = 3;", "const a = 1;\nconst b = 20;\nconst d = 4;\nconst c = 3;");
  expect(diff.added).toBe(2);
  expect(diff.removed).toBe(1);
  expect(diff.lines.some((l) => l.kind === "del" && l.text === "const b = 2;")).toBe(true);
  expect(diff.lines.some((l) => l.kind === "add" && l.text === "const b = 20;")).toBe(true);
  expect(diff.lines.some((l) => l.kind === "ctx" && l.text === "const a = 1;")).toBe(true);

  const multiEditBlocks = extractToolDiffBlocks({
    id: "t-me",
    name: "MultiEdit",
    input: {
      file_path: "src/foo.ts",
      edits: [
        { old_string: "x = 1", new_string: "x = 2" },
        { old_string: "y = 3", new_string: "y = 4\nz = 5" },
      ],
    },
    done: true,
  });
  expect(multiEditBlocks).toHaveLength(1);
  expect(multiEditBlocks[0]!.added).toBe(3);
  expect(multiEditBlocks[0]!.removed).toBe(2);

  const patchBlocks = extractToolDiffBlocks({
    id: "t-patch",
    name: "apply_patch",
    input: {
      patch: "*** Begin Patch\n*** Update File: src/bar.ts\n@@ -1,2 +1,2 @@\n-oldLine\n+newLine\n ctx\n*** End Patch",
    },
    done: true,
  });
  expect(patchBlocks).toHaveLength(1);
  expect(patchBlocks[0]!.filePath).toBe("src/bar.ts");
  expect(patchBlocks[0]!.added).toBe(1);
  expect(patchBlocks[0]!.removed).toBe(1);

  const codeBlock = extractToolCodeBlock({
    id: "t-bash",
    name: "Bash",
    input: { command: "pnpm test", description: "Run tests" },
    done: true,
  });
  expect(codeBlock).toEqual({ lang: "bash", title: "Run tests", code: "pnpm test" });

  const ask = extractAskUserQuestions({
    id: "t-ask",
    name: "AskUserQuestion",
    input: {
      questions: [{ header: "模式", question: "选哪个？", options: [{ label: "A" }, { label: "B" }] }],
    },
    result: "A",
    done: true,
  });
  expect(ask).toHaveLength(1);
  expect(ask[0]!.answer).toBe("A");

  const turnItems: HerdrChatItem[] = [
    { id: "u1", kind: "user", text: "改两处" },
    {
      id: "t1",
      kind: "tool",
      tool: {
        id: "e1",
        name: "Edit",
        input: { file_path: "a.ts", old_string: "old", new_string: "new1\nnew2" },
        done: true,
      },
    },
    {
      id: "t2",
      kind: "tool",
      tool: {
        id: "w1",
        name: "Write",
        input: { file_path: "b.ts", content: "line1\nline2\nline3" },
        done: true,
      },
    },
    { id: "a1", kind: "assistant", text: "改好了" },
  ];
  const changed = computeTurnChangedFiles(turnItems, false).get("a1");
  expect(changed?.files.map((f) => f.path)).toEqual(["a.ts", "b.ts"]);
  expect(changed?.totalAdded).toBe(5);
  expect(changed?.totalRemoved).toBe(1);
});

test("Phase 3 smart scroll machine, find/turn helpers, attention buckets, unread, landed, and link helpers work accurately", () => {
  const sm = createHerdrScrollMachine(60);
  // First pane open scrolls to bottom
  expect(sm.onTranscriptUpdate({ paneKey: "pane:1", itemCount: 2, contentSig: "a:10" }).shouldScrollToEnd).toBe(true);
  // Streaming growth while sticky continues auto-scrolling
  expect(sm.onTranscriptUpdate({ paneKey: "pane:1", itemCount: 2, contentSig: "a:40" }).shouldScrollToEnd).toBe(true);
  // User scrolls up > 60px -> disengages sticky bottom
  const up = sm.onScroll({ offsetY: 200, contentHeight: 1000, viewportHeight: 500 });
  expect(up.stickyBottom).toBe(false);
  expect(up.showJumpToBottom).toBe(true);
  // New item arrives while scrolled up -> does NOT hijack scroll, increments unread
  const inc = sm.onTranscriptUpdate({ paneKey: "pane:1", itemCount: 4, contentSig: "b:20" });
  expect(inc.shouldScrollToEnd).toBe(false);
  expect(inc.unreadCount).toBe(2);
  // Clicking jump to bottom resets sticky & clears unread
  const jumped = sm.onJumpToBottom();
  expect(jumped.shouldScrollToEnd).toBe(true);
  expect(jumped.unreadCount).toBe(0);
  expect(jumped.showJumpToBottom).toBe(false);

  const groups = groupHerdrChatItems([
    { id: "u1", kind: "user", text: "检查 webpack 缓存" },
    { id: "a1", kind: "assistant", text: "已修复 **webpack** 构建设定" },
    { id: "u2", kind: "user", text: "下一步" },
  ]);
  expect(findHerdrChatMatches(groups, "webpack")).toHaveLength(2);
  expect(extractHerdrTurnGroupIds(groups)).toEqual(["u1", "u2"]);

  const now = new Date("2026-12-28T15:00:00.000Z").getTime();
  expect(classifyHerdrAttentionBucket(makePane({ status: "blocked" }), now)).toBe("needs_you");
  expect(classifyHerdrAttentionBucket(makePane({ disconnected: { agent: "claude" } }), now)).toBe("needs_you");
  expect(classifyHerdrAttentionBucket(makePane({ status: "working" }), now)).toBe("working");
  expect(classifyHerdrAttentionBucket(makePane({ status: "idle", last_active_at: now - 3600_000 }), now)).toBe("today");
  expect(classifyHerdrAttentionBucket(makePane({ status: "idle", last_active_at: now - 30 * 3600_000 }), now)).toBe("yesterday");

  const donePane = makePane({ pane_id: "hc:p9", status: "done", last_active_at: 2000_000_000_000 });
  expect(isHerdrPaneUnread(donePane, {}, "hc:p1")).toBe(true);
  expect(isHerdrPaneUnread(donePane, { "hc:p9": 2000_000_000_001 }, "hc:p1")).toBe(false);
  expect(isHerdrPaneUnread(donePane, {}, "hc:p9")).toBe(false);

  expect(describeHerdrLanded({ state: "dirty", branch: "feat", base: "origin/main", ahead: 0, changes: 4 }).badgeText).toBe("~4");
  expect(describeHerdrLanded({ state: "ahead", branch: "feat", base: "origin/main", ahead: 2, changes: 0 }).badgeText).toBe("↑2");
  expect(describeHerdrLanded({ state: "landed", branch: "main", base: "origin/main", ahead: 0, changes: 0 }).badgeText).toBe("✓");

  expect(stripMarkdownToPlainText("## Title\nUse `foo()` and **bold** [link](https://a.b)")).toBe("Title\nUse foo() and bold link");
  expect(parseInlineFileLink("apps/desktop/App.tsx:42")).toEqual({ path: "apps/desktop/App.tsx", line: 42 });
  expect(parseInlineFileLink("file:///home/swj/a.ts#L18")).toEqual({ path: "/home/swj/a.ts", line: 18 });
  expect(parseInlineFileLink("https://example.com")).toBeNull();
});

test("Phase 3 state actions parse health snapshot, wire landed/mutes/rename/resume/schedule/branch/retry, and preserve data URIs", async () => {
  resetUnitState();
  herdrBridge.set({ url: "http://127.0.0.1:45998", token: "tok" });
  expect(herdrImageUrl("data:image/png;base64,abc")).toBe("data:image/png;base64,abc");
  expect(herdrImageUrl("/api/herdr/image/x.png")).toContain("http://127.0.0.1:45998/api/herdr/image/x.png?token=tok");

  const parsed = parseHerdrSnapshot(
    {
      workspaces: [{ workspace_id: "hc:ws1", label: "deepbot", folder: "/repo" }],
      panes: [
        {
          pane_id: "hc:p1",
          tab_id: "tab:hc:p1",
          workspace_id: "hc:ws1",
          agent: "claude",
          agent_status: "blocked",
          blocked_kind: "usage_limit",
          usage_limit: { message: "5h limit reached", reset_text: "05:00 AM", reset_at: 1999999999000, window_kind: "5h" },
          disconnected: { agent: "claude", command: "claude --resume s1", reason: "exited" },
          scheduled_resume: { send_at: 1999999999000, text: "Continue", reason: "usage_limit" },
        },
      ],
    },
    []
  );
  const parsedPane = parsed[0]!.panes[0]!;
  expect(parsedPane.blocked_kind).toBe("usage_limit");
  expect(parsedPane.usage_limit?.window_kind).toBe("5h");
  expect(parsedPane.disconnected?.command).toBe("claude --resume s1");
  expect(parsedPane.scheduled_resume?.send_at).toBe(1999999999000);

  herdrWorkspaces.set(parsed);
  selectedHerdrPaneId.set("hc:p1");

  const calls: { method: string; url: string; body?: unknown }[] = [];
  let failMute = false;
  const restore = withMockFetch((url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });

    if (url.includes("/api/herdr/landed")) {
      return jsonResp({ landed: { "hc:p1": { state: "dirty", branch: "feat", base: "origin/main", ahead: 1, changes: 2 } } });
    }
    if (url.includes("/api/herdr/mutes") && method === "PUT") {
      if (failMute) return jsonResp({ error: { message: "boom" } });
      const b = body as Record<string, unknown>;
      if (b.tab) return jsonResp({ workspaces: [], tabs: b.muted ? [b.tab] : [] });
      if (b.workspace) return jsonResp({ workspaces: b.muted ? [b.workspace] : [], tabs: [] });
    }
    if (url.includes("/api/herdr/mutes")) {
      return jsonResp({ workspaces: [], tabs: [] });
    }
    if (url.includes("/api/herdr/branch")) {
      return jsonResp({ ok: true, pane_id: "hc:p-branch" });
    }
    return jsonResp({ ok: true, result: { ok: true } });
  });

  try {
    const landed = await fetchHerdrLanded();
    expect(landed["hc:p1"]?.changes).toBe(2);

    await fetchHerdrMutes();
    failMute = true;
    expect(await toggleHerdrPaneMute(parsedPane)).toBe(false);
    expect(isHerdrPaneMuted(parsedPane, herdrMutes())).toBe(false);

    failMute = false;
    expect(await toggleHerdrPaneMute(parsedPane)).toBe(true);
    expect(isHerdrPaneMuted(parsedPane, herdrMutes())).toBe(true);
    expect(await toggleHerdrWorkspaceMute("hc:ws1")).toBe(true);
    expect(isHerdrWorkspaceMuted("hc:ws1", herdrMutes())).toBe(true);

    expect(await renameHerdrPane(parsedPane, "自定义新标题")).toBe(true);
    expect(herdrWorkspaces()[0]!.panes[0]!.title).toBe("自定义新标题");

    expect(await scheduleHerdrResume("hc:p1", 1999999999500, "Continue")).toBe(true);
    expect(herdrWorkspaces()[0]!.panes[0]!.scheduled_resume?.send_at).toBe(1999999999500);
    expect(await cancelHerdrResume("hc:p1")).toBe(true);
    expect(herdrWorkspaces()[0]!.panes[0]!.scheduled_resume).toBeUndefined();

    expect(await resumeHerdrNow("hc:p1", "继续", true)).toBe(true);
    expect(herdrWorkspaces()[0]!.panes[0]!.disconnected).toBeUndefined();
    expect(herdrWorkspaces()[0]!.panes[0]!.usage_limit).toBeUndefined();
    expect(herdrWorkspaces()[0]!.panes[0]!.status).toBe("working");

    const branchRes = await branchHerdrConversation("hc:p1", "a1");
    expect(branchRes).toEqual({ ok: true, newPaneId: "hc:p-branch" });

    selectedHerdrPaneId.set("hc:p1");
    expect(await retryHerdrTurn("hc:p1", "重试提问", "u1")).toBe(true);
    expect(calls.some((c) => c.url.includes("/api/herdr/rewind"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/api/herdr/rpc"))).toBe(true);

    markHerdrPaneSeen("hc:p1", 12345);
    expect(herdrPaneLastSeen()["hc:p1"]).toBe(12345);
    markAllHerdrRead(99999);
    expect((herdrPaneLastSeen()["hc:p1"] ?? 0) >= 99999).toBe(true);
  } finally {
    restore();
    resetUnitState();
  }
});

test("Herdr Phase 3 chat UI renders Edit diff, Bash code block, AskUserQuestion card, Changed Files bar, sticky Todo bar, Find bar, and Edit-Resend", async () => {
  const app = await open("../HerdrPhase3Fixture.tsx", desktop);
  await app.waitFor("id:herdr-chat-view");

  // 1. Expand steps group -> verify Edit diff card, Bash code block, AskUserQuestion card, and Thinking markdown
  await app.press("id:herdr-steps-toggle-th1");
  await app.waitFor("id:herdr-tool-tool-edit-1");
  await app.press("id:herdr-tool-tool-edit-1 >> label:Edit apps/desktop/ui/features/herdr/HerdrChatView.tsx");
  await app.waitFor("id:herdr-tool-diff-tool-edit-1");

  await app.waitFor("id:herdr-tool-tool-bash-1");
  await app.press("id:herdr-tool-tool-bash-1 >> label:Bash pnpm --silent verify test desktop");
  await app.waitFor("id:herdr-tool-code-tool-bash-1");

  await app.waitFor("id:herdr-tool-ask-tool-ask-1");

  // 2. Changed Files summary bar expands file list and inline diff
  await app.waitFor("id:herdr-changed-files-a1");
  await app.press("id:herdr-changed-files-toggle-a1");
  await app.waitFor("id:herdr-changed-files-list-a1");
  await app.press("id:herdr-changed-file-a1-apps/desktop/ui/features/herdr/HerdrChatView.tsx");

  // 3. Sticky collapsible Todo progress bar above composer
  await app.waitFor("id:herdr-todo-bar");
  await app.waitFor("id:herdr-todo-progress");
  await app.press("id:herdr-todo-toggle");
  await app.waitFor("id:herdr-todo-list");
  await app.press("id:herdr-todo-dismiss");
  await app.waitFor("id:herdr-todo-bar", { state: "gone" });

  // 4. In-chat Find bar via header button
  await app.press("id:herdr-pane-find-btn");
  await app.waitFor("id:herdr-chat-find-bar");
  await app.type("id:herdr-chat-find-input", "HerdrChatView");
  await app.waitFor("id:herdr-chat-find-count");
  await app.press("id:herdr-chat-find-next");
  await app.press("id:herdr-chat-find-close");
  await app.waitFor("id:herdr-chat-find-bar", { state: "gone" });

  // 5. User message Edit & Resend activates composer edit banner
  await app.press("id:herdr-user-edit-u1");
  await app.waitFor("id:herdr-edit-resend-banner");
  await app.press("id:herdr-edit-resend-cancel");
  await app.waitFor("id:herdr-edit-resend-banner", { state: "gone" });
});

test("Herdr Phase 3 sidebar renders agent icons, Landed/Draft/Mute badges, Attention stratification, Unread filter, and Rename dialog", async () => {
  const app = await open("../HerdrPhase3Fixture.tsx", desktop);
  await app.waitFor("id:herdr-sidebar-controls");

  // 1. Agent icons, Landed badges, Draft badge, Mute icon, Unread dot on hc:p4 (not active hc:p1)
  await app.waitFor("id:herdr-pane-row-icon-hc:p1");
  await app.waitFor("id:herdr-pane-landed-hc:p1");
  await app.waitFor("id:herdr-pane-draft-hc:p2");
  await app.waitFor("id:herdr-pane-muted-hc:p4");
  await app.waitFor("id:herdr-pane-unread-dot-hc:p4");
  expect(app.shows("id:herdr-pane-unread-dot-hc:p1")).toBe(false);

  // 2. Switch to Attention mode -> shows needs_you, working, today, yesterday buckets
  await app.press("id:herdr-sidebar-mode-attention");
  await app.waitFor("id:herdr-attention-list");
  await app.waitFor("id:herdr-attention-bucket-needs_you");
  await app.waitFor("id:herdr-attention-bucket-working");
  await app.waitFor("id:herdr-attention-bucket-yesterday");

  // 3. Toggle Unread-only filter -> working pane (not unread) disappears, blocked & unread remain
  await app.press("id:herdr-sidebar-unread-toggle");
  await app.waitFor("id:herdr-attention-bucket-working", { state: "gone" });
  await app.waitFor("id:herdr-attention-bucket-needs_you");

  // 4. Mark all read clears unread dot on done pane hc:p4
  await app.press("id:herdr-sidebar-unread-toggle");
  await app.press("id:herdr-sidebar-mark-all-read");
  await app.waitFor("id:herdr-pane-unread-dot-hc:p4", { state: "gone" });

  // 5. Rename dialog updates conversation title
  const renameApp = await open("../HerdrPhase3Fixture.tsx", {
    ...desktop,
    host: { params: { openRenameDialog: true } },
  });
  await renameApp.waitFor("id:herdr-rename-pane-dialog");
  await renameApp.clear("id:herdr-rename-pane-input");
  await renameApp.type("id:herdr-rename-pane-input", "Phase 3 深度增强主线");
  await renameApp.press("id:herdr-rename-pane-confirm");
  await renameApp.waitFor("id:herdr-rename-pane-dialog", { state: "gone" });
  await renameApp.waitFor("id:herdr-pane-title-button >> text:Phase 3 深度增强主线");
});

test("Herdr Phase 3 status bars cover Disconnected recovery, Usage Limit schedule/cancel, Live Working bar, and Multi-select Prompt", async () => {
  // 1. Disconnected recovery bar
  const discApp = await open("../HerdrPhase3Fixture.tsx", {
    ...desktop,
    host: { params: { healthMode: "disconnected" } },
  });
  await discApp.waitFor("id:herdr-health-disconnected");
  await discApp.press("id:herdr-health-resume-send");
  await discApp.waitFor("id:herdr-health-disconnected", { state: "gone" });

  // 2. Usage Limit -> Schedule Resume -> Scheduled Resume bar -> Cancel returns to Usage Limit
  const limitApp = await open("../HerdrPhase3Fixture.tsx", {
    ...desktop,
    host: { params: { healthMode: "usage_limit" } },
  });
  await limitApp.waitFor("id:herdr-health-usage-limit");
  await limitApp.press("id:herdr-limit-schedule-resume");
  await limitApp.waitFor("id:herdr-health-scheduled-resume");
  await limitApp.press("id:herdr-scheduled-resume-cancel");
  await limitApp.waitFor("id:herdr-health-usage-limit");

  // 3. Live Working bar with elapsed timer & live step tail
  const workApp = await open("../HerdrPhase3Fixture.tsx", {
    ...desktop,
    host: { params: { liveWorking: true } },
  });
  await workApp.waitFor("id:herdr-working-bar");
  await workApp.waitFor("id:herdr-working-elapsed");
  await workApp.waitFor("id:herdr-steps-live-tail-t-live-1");

  // 4. Multi-select Prompt banner toggles option and submits
  const promptApp = await open("../HerdrPhase3Fixture.tsx", {
    ...desktop,
    host: { params: { multiPrompt: true } },
  });
  await promptApp.waitFor("id:herdr-prompt-multi-card");
  await promptApp.press("id:herdr-prompt-multi-opt-2");
  await promptApp.press("id:herdr-prompt-multi-submit");
  await promptApp.waitFor("id:herdr-prompt-multi-card", { state: "gone" });
});
