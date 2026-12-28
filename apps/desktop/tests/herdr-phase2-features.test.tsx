import { expect, open, test } from "nsh/test";
import {
  collectStepGroupResultImages,
  computeTurnEnds,
  describeHerdrPr,
  describeRewindMode,
  groupHerdrChatItems,
  isSubagentTool,
  matchesSearchTerms,
} from "../ui/features/herdr/herdr-chat-model";
import {
  askHerdrFixPrCi,
  clearHerdrBridge,
  closeHerdrSearch,
  deleteHerdrPane,
  executeHerdrRewind,
  fetchHerdrPins,
  fetchHerdrPrs,
  fetchHerdrRewindPoints,
  fetchHerdrRewindPreview,
  fetchHerdrSubagentTranscript,
  forgetArchivedHerdrChat,
  herdrArchivedChats,
  herdrBridge,
  herdrChat,
  herdrComposerDrafts,
  herdrContentSearchHits,
  herdrPins,
  herdrPrs,
  herdrWorkspaces,
  isHerdrPanePinned,
  isHerdrWorkspacePinned,
  mergeHerdrPr,
  searchHerdrContent,
  selectedHerdrArchiveId,
  selectedHerdrPaneId,
  setHerdrPanePinned,
  setHerdrWorkspacePinned,
  type HerdrChatItem,
  type HerdrPaneInfo,
  type HerdrPRInfo,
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
  closeHerdrSearch();
  herdrPins.set({ tabs: [], workspaces: [] });
  herdrPrs.set({});
  herdrWorkspaces.set([]);
  herdrArchivedChats.set([]);
  herdrComposerDrafts.set({});
  selectedHerdrPaneId.set("");
  selectedHerdrArchiveId.set("");
}

test("pure Phase 2 helpers classify subagent tools, collect step result images, match search terms, and describe PR/rewind", () => {
  expect(isSubagentTool({ id: "t1", name: "Agent", done: true })).toBe(true);
  expect(isSubagentTool({ id: "t2", name: "Task", done: true })).toBe(true);
  expect(isSubagentTool({ id: "t3", name: "default_api:invoke_subagent", done: true })).toBe(true);
  expect(isSubagentTool({ id: "t4", name: "Bash", done: true })).toBe(false);

  const items: HerdrChatItem[] = [
    {
      id: "u1",
      kind: "user",
      time: "2026-12-28T08:00:00.000Z",
      text: "截个图",
    },
    {
      id: "t1",
      kind: "tool",
      tool: {
        id: "tool-1",
        name: "Bash",
        result_images: [
          { url: "/api/herdr/image/a.png", media_type: "image/png" },
          { url: "/api/herdr/image/b.png", media_type: "image/png" },
        ],
        done: true,
      },
    },
    {
      id: "t2",
      kind: "tool",
      tool: {
        id: "tool-2",
        name: "Bash",
        result_images: [{ url: "/api/herdr/image/a.png", media_type: "image/png" }],
        done: true,
      },
    },
    {
      id: "sub1",
      kind: "tool",
      tool: { id: "sub-call", name: "Agent", summary: "调研", done: true },
    },
    {
      id: "a1",
      kind: "assistant",
      time: "2026-12-28T08:00:20.000Z",
      text: "完成",
    },
  ];

  const groups = groupHerdrChatItems(items);
  // Step group folds t1 + t2, while Agent stays as its own standalone group.
  expect(groups.some((g) => g.isSteps && g.items.length === 2)).toBe(true);
  expect(groups.some((g) => !g.isSteps && g.items[0]?.id === "sub1")).toBe(true);

  const collected = collectStepGroupResultImages(items);
  expect(collected.map((c) => c.image.url)).toEqual(["/api/herdr/image/a.png", "/api/herdr/image/b.png"]);

  const ends = computeTurnEnds(items, false);
  expect(ends.get("a1")?.userItemId).toBe("u1");

  expect(matchesSearchTerms("DeepBot Herdr Phase 2", "herdr phase")).toBe(true);
  expect(matchesSearchTerms("DeepBot Herdr Phase 2", "herdr missing")).toBe(false);

  const openPr = describeHerdrPr({
    number: 42,
    url: "https://example.com/42",
    title: "PR",
    state: "OPEN",
    draft: false,
    branch: "feat/a",
    base: "main",
    checks: "failure",
    mergeable: "MERGEABLE",
    review: null,
  });
  expect(openPr.canMerge).toBe(true);
  expect(openPr.canFixCi).toBe(true);
  expect(openPr.tone).toBe("failed");

  expect(describeRewindMode("both").label).toBe("对话与代码");
  expect(describeRewindMode("conversation").label).toBe("仅回退对话");
  expect(describeRewindMode("code").label).toBe("仅回退代码");
});

test("pinning panes and workspaces syncs via GET/PUT /api/herdr/pins and rolls back on failure", async () => {
  resetUnitState();
  const pane = makePane();
  herdrBridge.set({ url: "http://127.0.0.1:41111", token: "tok" });
  herdrWorkspaces.set([{ workspace_id: "hc:ws1", name: "deepbot", cwd: "/tmp/db", panes: [pane] }]);

  const calls: { method: string; url: string; body?: unknown }[] = [];
  let failNext = false;
  const restore = withMockFetch((url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    if (failNext) return jsonResp({ error: { message: "disk full" } });
    if (method === "GET") return jsonResp({ tabs: ["tab:hc:p1"], workspaces: [] });
    if (body?.tab) return jsonResp({ tabs: body.pinned ? [body.tab] : [], workspaces: herdrPins().workspaces });
    if (body?.workspace) return jsonResp({ tabs: herdrPins().tabs, workspaces: body.pinned ? [body.workspace] : [] });
    return jsonResp({ tabs: [], workspaces: [] });
  });

  try {
    await fetchHerdrPins();
    expect(isHerdrPanePinned(pane, herdrPins())).toBe(true);
    expect(herdrWorkspaces()[0]!.panes[0]!.pinned).toBe(true);

    const unpinOk = await setHerdrPanePinned(pane, false);
    expect(unpinOk).toBe(true);
    expect(isHerdrPanePinned(pane, herdrPins())).toBe(false);
    expect(calls[1]!.method).toBe("PUT");
    expect(calls[1]!.body).toEqual({ tab: "tab:hc:p1", pinned: false });

    const wsPinOk = await setHerdrWorkspacePinned("hc:ws1", true);
    expect(wsPinOk).toBe(true);
    expect(isHerdrWorkspacePinned("hc:ws1", herdrPins())).toBe(true);

    failNext = true;
    const failedPin = await setHerdrPanePinned(pane, true);
    expect(failedPin).toBe(false);
    expect(isHerdrPanePinned(pane, herdrPins())).toBe(false);
  } finally {
    restore();
    resetUnitState();
  }
});

test("content search, delete pane, forget archive, rewind, subagent, and PR bridge actions work end-to-end", async () => {
  resetUnitState();
  const pane = makePane();
  herdrBridge.set({ url: "http://127.0.0.1:41112", token: "tok" });
  herdrWorkspaces.set([{ workspace_id: "hc:ws1", name: "deepbot", cwd: "/tmp/db", panes: [pane] }]);
  herdrArchivedChats.set([
    {
      id: "arch-1",
      archived_at: 100,
      last_active_at: 100,
      workspace_id: "hc:ws1",
      workspace: "deepbot",
      folder: "/tmp/db",
      title: "已归档",
      agent: "claude",
      session: "s-old",
      cwd: "/tmp/db",
    },
  ]);
  selectedHerdrPaneId.set("hc:p1");

  const calls: { method: string; url: string; body?: unknown }[] = [];
  let failDeleteArchive = false;
  const restore = withMockFetch((url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });

    if (url.includes("/api/herdr/search")) {
      return jsonResp({ hits: [{ pane: "hc:p1", snippet: "命中全文关键词" }] });
    }
    if (url.includes("/api/herdr/rewind/points")) {
      return jsonResp({
        supported: true,
        conversation: true,
        code: true,
        points: [{ id: "u1", text: "还原这条消息", code: true, modes: ["both", "conversation"] }],
      });
    }
    if (url.includes("/api/herdr/rewind/preview")) {
      return jsonResp({ changes: { files: 1, insertions: 5, deletions: 2, paths: ["a.ts"] } });
    }
    if (url.includes("/api/herdr/rewind") && method === "POST") {
      return jsonResp({ ok: true, text: "还原这条消息", conversation: true, code: true, files: 1 });
    }
    if (url.includes("/api/herdr/archive/subagent")) {
      return jsonResp({
        agent: { type: "Explore", description: "归档子智能体", finished: true },
        page: { start: 0, end: 1, items: [{ id: "m1", kind: "assistant", text: "归档结论" }] },
      });
    }
    if (url.includes("/api/herdr/subagent")) {
      return jsonResp({
        agent: { type: "Explore", description: "在线子智能体", finished: false },
        page: { start: 0, end: 1, items: [{ id: "m2", kind: "assistant", text: "在线进展" }] },
      });
    }
    if (url.includes("/api/herdr/prs")) {
      const pr: HerdrPRInfo = {
        number: 77,
        url: "https://github.com/org/repo/pull/77",
        title: "Add feature",
        state: "OPEN",
        draft: false,
        branch: "feat/77",
        base: "main",
        checks: "failure",
        mergeable: "MERGEABLE",
        review: "APPROVED",
      };
      return jsonResp({ prs: { "hc:p1": pr } });
    }
    if (url.includes("/api/herdr/pr/merge")) {
      return jsonResp({ ok: true });
    }
    if (url.includes("/api/herdr/rpc")) {
      return jsonResp({ result: { ok: true } });
    }
    if (url.includes("/api/herdr/archive/arch-1") && method === "DELETE") {
      if (failDeleteArchive) return jsonResp({ error: { message: "boom" } });
      return jsonResp({ ok: true });
    }
    if (url.includes("/api/herdr/delete") && method === "POST") {
      return jsonResp({ ok: true, removed: ["/tmp/sess-1.jsonl"] });
    }
    if (url.includes("/api/herdr/archive")) {
      return jsonResp({ chats: [] });
    }
    if (url.includes("/api/herdr/chat")) {
      return jsonResp({ session_id: "sess-2", page: { items: [], start: 0, end: 0 }, queued: [], todos: [] });
    }
    return jsonResp({});
  });

  try {
    // 1. Content search
    const hits = await searchHerdrContent("关键词");
    expect(hits).toHaveLength(1);
    expect(herdrContentSearchHits()[0]!.snippet).toBe("命中全文关键词");

    // 2. Rewind points, preview, execute -> restores prompt into composer draft
    const rwInfo = await fetchHerdrRewindPoints("hc:p1");
    expect(rwInfo.supported).toBe(true);
    expect(rwInfo.points[0]!.id).toBe("u1");
    const rwPreview = await fetchHerdrRewindPreview("hc:p1", "u1");
    expect(rwPreview?.files).toBe(1);
    const rwExec = await executeHerdrRewind("hc:p1", "u1", "both");
    expect(rwExec.ok).toBe(true);
    expect(herdrComposerDrafts()["hc:p1"]).toBe("还原这条消息");

    // 3. Subagent transcript (live & archive)
    const liveSub = await fetchHerdrSubagentTranscript({ paneId: "hc:p1", toolId: "tool-sub-1" });
    expect(liveSub.ok).toBe(true);
    if (liveSub.ok) expect(liveSub.data.items[0]!.text).toBe("在线进展");

    const archSub = await fetchHerdrSubagentTranscript({ archiveId: "arch-1", toolId: "tool-sub-2" });
    expect(archSub.ok).toBe(true);
    if (archSub.ok) expect(archSub.data.items[0]!.text).toBe("归档结论");

    // 4. PRs fetch, Fix CI, and Merge
    const prs = await fetchHerdrPrs();
    expect(prs["hc:p1"]?.number).toBe(77);
    const fixSent = await askHerdrFixPrCi("hc:p1", prs["hc:p1"]!);
    expect(fixSent).toBe(true);
    const mergeRes = await mergeHerdrPr("hc:p1", 77);
    expect(mergeRes.ok).toBe(true);
    expect(herdrPrs()["hc:p1"]?.state).toBe("MERGED");

    // 5. Forget archived chat rollback + success
    failDeleteArchive = true;
    expect(await forgetArchivedHerdrChat("arch-1")).toBe(false);
    expect(herdrArchivedChats()).toHaveLength(1);

    failDeleteArchive = false;
    expect(await forgetArchivedHerdrChat("arch-1")).toBe(true);
    expect(herdrArchivedChats()).toHaveLength(0);

    // 6. Delete pane removes it locally and passes session_record
    expect(await deleteHerdrPane("hc:p1", { sessionRecord: true })).toBe(true);
    expect(herdrWorkspaces()[0]!.panes).toHaveLength(0);
    const deleteCall = calls.find((c) => c.url.includes("/api/herdr/delete"));
    expect(deleteCall?.body).toEqual({ pane: "hc:p1", session_record: true });
  } finally {
    restore();
    resetUnitState();
  }
});

test("Herdr chat view renders queued stack, command input/output, step tool result images with lightbox, and subagent detail dialog", async () => {
  const app = await open("../HerdrPhase2Fixture.tsx", desktop);
  await app.waitFor("id:herdr-chat-view");

  // 1. Queued messages rendered
  await app.waitFor("id:herdr-queued-stack");
  await app.waitFor("id:herdr-queued-item-q1");
  await app.waitFor("id:herdr-queued-item-q2");

  // 2. Command input & collapsible long command output rendered
  await app.waitFor("id:herdr-command-input-cmd-in-1");
  await app.waitFor("id:herdr-command-output-cmd-out-1");
  expect(app.shows("id:herdr-command-toggle-cmd-out-1")).toBe(true);
  await app.press("id:herdr-command-toggle-cmd-out-1");
  await app.waitFor("text:Model: Claude Opus 4.6\nContext: 24.5k / 200k\nBranch: feat/herdr-phase2\nLine 4 detail\nLine 5 detail\nLine 6 detail\nLine 7 expanded-command-tail");

  // 3. Tool result_images visible even while step group is collapsed, and clicking opens lightbox with multi-image stepping
  await app.waitFor("id:herdr-steps-images-tool-shot");
  await app.press("id:herdr-steps-images-tool-shot-item-0");
  await app.waitFor("id:herdr-image-lightbox");
  await app.waitFor("id:herdr-lightbox-img");
  await app.press("id:herdr-lightbox-next");
  await app.press("id:herdr-image-lightbox >> label:关闭");
  await app.waitFor("id:herdr-image-lightbox", { state: "gone" });

  // Expanding step group also shows tool detail images inside the tool card
  await app.press("id:herdr-steps-toggle-tool-shot");
  await app.waitFor("id:herdr-tool-t-shot");
  await app.press("id:herdr-tool-t-shot >> label:Bash capture-ui-screenshot.sh");
  await app.waitFor("id:herdr-tool-images-t-shot");

  // 4. Dedicated subagent card opens HerdrSubagentDialog and renders subagent transcript
  await app.waitFor("id:herdr-subagent-card-t-sub-1");
  await app.press("id:herdr-subagent-open-t-sub-1");
  await app.waitFor("id:herdr-subagent-dialog");
  await app.waitFor("text:请列出所有已挂载的 bridge 路由");
  await app.waitFor("text:共核实 77 条 HTTP 路由，全部就绪。");
  await app.press("id:herdr-subagent-close");
  await app.waitFor("id:herdr-subagent-dialog", { state: "gone" });
});

test("Herdr sidebar & header expose pinned section, pin toggle, full-text search, rewind dialog, delete dialog, and PR merge dialog", async () => {
  // Part A: Pinned section, pin toggle, rewind dialog
  const app = await open("../HerdrPhase2Fixture.tsx", desktop);
  await app.waitFor("id:herdr-pinned-section");
  await app.waitFor("id:herdr-pinned-row-hc:p1");
  await app.waitFor("id:herdr-ws-pin-badge-hc:ws-main");
  await app.waitFor("id:herdr-pane-pinned-icon");
  await app.waitFor("id:herdr-pane-pr-chip");

  // Toggle pin off via header star button -> pinned section disappears
  await app.press("id:herdr-pane-pin-toggle");
  await app.waitFor("id:herdr-pinned-section", { state: "gone" });

  // Open Rewind dialog from header button, check preview, execute rewind
  await app.press("id:herdr-pane-rewind-btn");
  await app.waitFor("id:herdr-rewind-dialog");
  await app.waitFor("id:herdr-rewind-point-u1");
  await app.waitFor("id:herdr-rewind-preview");
  await app.waitFor("text:2 个文件 · +18 / -4");
  await app.press("id:herdr-rewind-mode-conversation");
  await app.press("id:herdr-rewind-confirm");
  await app.waitFor("id:herdr-rewind-dialog", { state: "gone" });

  // Part B: Full-text search via /api/herdr/search jumps to matched pane
  const searchApp = await open("../HerdrPhase2Fixture.tsx", {
    ...desktop,
    host: { params: { openSearch: true } },
  });
  await searchApp.waitFor("id:herdr-search-input");
  await searchApp.type("id:herdr-search-input", "webpack");
  await searchApp.waitFor("id:herdr-search-content-section");
  await searchApp.waitFor("id:herdr-search-hit-hc:p2");
  await searchApp.press("id:herdr-search-hit-hc:p2");
  await searchApp.waitFor("id:herdr-pane-title");
  expect(searchApp.shows("id:herdr-pane-title")).toBe(true);

  // Part C: Delete dialog submits POST /api/herdr/delete with session_record=true
  const deleteApp = await open("../HerdrPhase2Fixture.tsx", {
    ...desktop,
    host: { params: { openDeleteDialog: true } },
  });
  await deleteApp.waitFor("id:herdr-delete-chat-dialog");
  await deleteApp.press("id:herdr-delete-session-record-switch");
  await deleteApp.press("id:herdr-delete-chat-confirm");
  await deleteApp.waitFor("id:herdr-delete-chat-dialog", { state: "gone" });
  expect(deleteApp.shows("id:herdr-pane-row-hc:p1")).toBe(false);

  // Part D: PR Merge dialog submits POST /api/herdr/pr/merge
  const prApp = await open("../HerdrPhase2Fixture.tsx", {
    ...desktop,
    host: { params: { openPrMergeDialog: true } },
  });
  await prApp.waitFor("id:herdr-pr-merge-dialog");
  await prApp.press("id:herdr-pr-merge-confirm");
  await prApp.waitFor("id:herdr-pr-merge-dialog", { state: "gone" });
});
