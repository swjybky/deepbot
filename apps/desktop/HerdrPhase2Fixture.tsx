/** Isolated test fixture for Herdr Phase 2 data rendering and bridge actions without touching FixtureApp.tsx. */
import { host, mount, Storage, View } from "nsh";
import { FeedbackHost } from "./ui/components";
import { HerdrPane } from "./ui/features/herdr/HerdrPane";
import { HerdrSidebar } from "./ui/features/herdr/HerdrSidebar";
import {
  herdrArchivedChats,
  herdrBridge,
  herdrChat,
  herdrConnected,
  herdrOnline,
  herdrPins,
  herdrPrs,
  herdrSearchOpen,
  herdrViewMode,
  herdrWorkspaces,
  openHerdrDeletePaneDialog,
  openHerdrPrMergeDialog,
  selectedHerdrArchiveId,
  selectedHerdrPaneId,
  type HerdrChatItem,
  type HerdrPaneInfo,
  type HerdrPRInfo,
  type HerdrWorkspaceGroup,
} from "./ui/state/herdr";
import { setAppSurface } from "./ui/state/ui";

interface RecordedRequest {
  method: string;
  url: string;
  body?: unknown;
}

const requests: RecordedRequest[] = [];

function recordRequest(method: string, url: string, body?: unknown) {
  requests.push({ method, url, ...(body !== undefined ? { body } : {}) });
  Storage.setItem("herdrRequests", JSON.stringify(requests));
}

const SAMPLE_PNG_DATA =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

let pinsState = {
  tabs: ["tab:hc:p1"],
  workspaces: ["hc:ws-main"],
};

const prMap: Record<string, HerdrPRInfo> = {
  "hc:p1": {
    number: 128,
    url: "https://github.com/deepbot/repo/pull/128",
    title: "feat(herdr): Phase 2 data rendering and bridge actions",
    state: "OPEN",
    draft: false,
    branch: "feat/herdr-phase2",
    base: "main",
    checks: "success",
    mergeable: "MERGEABLE",
    review: "APPROVED",
  },
  "hc:p2": {
    number: 131,
    url: "https://github.com/deepbot/repo/pull/131",
    title: "fix: flaky test on linux",
    state: "OPEN",
    draft: false,
    branch: "fix/ci-flake",
    base: "main",
    checks: "failure",
    mergeable: "MERGEABLE",
    review: null,
  },
};

const pane1: HerdrPaneInfo = {
  pane_id: "hc:p1",
  tab_id: "tab:hc:p1",
  workspace_id: "hc:ws-main",
  workspace_name: "deepbot",
  tab_title: "Phase 2 主会话",
  title: "Phase 2 主会话",
  cwd: "/home/swj/project/deepbot",
  agent: "claude",
  session_agent: "claude",
  session_kind: "id",
  session_id: "sess-p1",
  status: "idle",
  last_active_at: Date.now() - 60_000,
  pinned: true,
};

const pane2: HerdrPaneInfo = {
  pane_id: "hc:p2",
  tab_id: "tab:hc:p2",
  workspace_id: "hc:ws-other",
  workspace_name: "docs-repo",
  tab_title: "CI 排查会话",
  title: "CI 排查会话",
  cwd: "/home/swj/project/docs",
  agent: "codex",
  session_agent: "codex",
  session_kind: "id",
  session_id: "sess-p2",
  status: "working",
  last_active_at: Date.now() - 120_000,
};

const workspaces: HerdrWorkspaceGroup[] = [
  {
    workspace_id: "hc:ws-other",
    name: "docs-repo",
    cwd: "/home/swj/project/docs",
    panes: [pane2],
  },
  {
    workspace_id: "hc:ws-main",
    name: "deepbot",
    cwd: "/home/swj/project/deepbot",
    gitRepo: true,
    panes: [pane1],
  },
];

const initialItems: HerdrChatItem[] = [
  {
    id: "cmd-in-1",
    kind: "notice",
    command: "input",
    time: "2026-12-28T08:00:00.000Z",
    text: "/status",
  },
  {
    id: "cmd-out-1",
    kind: "notice",
    command: "output",
    time: "2026-12-28T08:00:01.000Z",
    text: [
      "Model: Claude Opus 4.6",
      "Context: 24.5k / 200k",
      "Branch: feat/herdr-phase2",
      "Line 4 detail",
      "Line 5 detail",
      "Line 6 detail",
      "Line 7 expanded-command-tail",
    ].join("\n"),
  },
  {
    id: "u1",
    kind: "user",
    time: "2026-12-28T08:01:00.000Z",
    text: "帮我检查截图并跑子智能体分析",
  },
  {
    id: "tool-shot",
    kind: "tool",
    time: "2026-12-28T08:01:05.000Z",
    tool: {
      id: "t-shot",
      name: "Bash",
      summary: "capture-ui-screenshot.sh",
      input: { command: "./scripts/capture-ui-screenshot.sh" },
      result: "Captured 2 PNG frames",
      result_images: [
        { url: SAMPLE_PNG_DATA, media_type: "image/png" },
        { url: `${SAMPLE_PNG_DATA}#frame2`, media_type: "image/png" },
      ],
      done: true,
    },
  },
  {
    id: "tool-sub",
    kind: "tool",
    time: "2026-12-28T08:01:15.000Z",
    tool: {
      id: "t-sub-1",
      name: "Agent",
      summary: "分析 Herdr 路由与渲染差距",
      input: {
        subagent_type: "Explore",
        description: "分析 Herdr 路由与渲染差距",
      },
      result: "子智能体已完成 6 项路由核对",
      done: true,
    },
  },
  {
    id: "a1",
    kind: "assistant",
    time: "2026-12-28T08:01:30.000Z",
    text: "已完成截图检查与子智能体分析。",
  },
];

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

(globalThis as unknown as { fetch: typeof fetch }).fetch = async (
  input: Parameters<typeof fetch>[0],
  init?: RequestInit
) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input);
  const method = (init?.method ?? "GET").toUpperCase();
  let parsedBody: unknown;
  if (typeof init?.body === "string" && init.body) {
    try {
      parsedBody = JSON.parse(init.body);
    } catch {
      parsedBody = init.body;
    }
  }
  recordRequest(method, url, parsedBody);

  if (url.includes("/api/herdr/pins") && method === "PUT") {
    const b = (parsedBody ?? {}) as Record<string, unknown>;
    const pinned = b.pinned !== false;
    if (typeof b.tab === "string") {
      pinsState = {
        ...pinsState,
        tabs: pinned
          ? Array.from(new Set([b.tab, ...pinsState.tabs]))
          : pinsState.tabs.filter((t) => t !== b.tab),
      };
    }
    if (typeof b.workspace === "string") {
      pinsState = {
        ...pinsState,
        workspaces: pinned
          ? Array.from(new Set([b.workspace, ...pinsState.workspaces]))
          : pinsState.workspaces.filter((w) => w !== b.workspace),
      };
    }
    return jsonResponse(pinsState);
  }

  if (url.includes("/api/herdr/pins")) {
    return jsonResponse(pinsState);
  }

  if (url.includes("/api/herdr/search")) {
    const match = /[?&]q=([^&]+)/.exec(url);
    const q = match ? decodeURIComponent(match[1]!) : "";
    if (q.toLowerCase().includes("webpack") || q.toLowerCase().includes("ci")) {
      return jsonResponse({
        hits: [
          {
            pane: "hc:p2",
            snippet: "…修复 webpack 构建在 CI 环境下的超时报错…",
          },
        ],
      });
    }
    return jsonResponse({ hits: [] });
  }

  if (url.includes("/api/herdr/subagent")) {
    return jsonResponse({
      agent: {
        type: "Explore",
        description: "分析 Herdr 路由与渲染差距",
        finished: true,
      },
      page: {
        start: 0,
        end: 2,
        items: [
          { id: "sub-u1", kind: "user", text: "请列出所有已挂载的 bridge 路由" },
          { id: "sub-a1", kind: "assistant", text: "共核实 77 条 HTTP 路由，全部就绪。" },
        ],
      },
    });
  }

  if (url.includes("/api/herdr/rewind/points")) {
    return jsonResponse({
      supported: true,
      conversation: true,
      code: true,
      agent: "claude",
      points: [
        {
          id: "u0",
          text: "初始化项目配置",
          time: "2026-12-28T07:55:00.000Z",
          code: false,
          modes: ["conversation"],
        },
        {
          id: "u1",
          text: "帮我检查截图并跑子智能体分析",
          time: "2026-12-28T08:01:00.000Z",
          code: true,
          modes: ["both", "conversation", "code"],
        },
      ],
    });
  }

  if (url.includes("/api/herdr/rewind/preview")) {
    return jsonResponse({
      changes: {
        files: 2,
        insertions: 18,
        deletions: 4,
        paths: ["apps/desktop/ui/features/herdr/HerdrChatView.tsx", "apps/desktop/ui/state/herdr.ts"],
      },
    });
  }

  if (url.includes("/api/herdr/rewind") && method === "POST") {
    return jsonResponse({
      ok: true,
      text: "帮我检查截图并跑子智能体分析",
      conversation: true,
      code: true,
      files: 2,
    });
  }

  if (url.includes("/api/herdr/delete") && method === "POST") {
    return jsonResponse({ ok: true, removed: ["/tmp/mock-session.jsonl"] });
  }

  if (url.includes("/api/herdr/pr/merge") && method === "POST") {
    return jsonResponse({ ok: true });
  }

  if (url.includes("/api/herdr/prs")) {
    return jsonResponse({ prs: prMap });
  }

  if (url.includes("/api/herdr/chat")) {
    return jsonResponse({
      session_id: "sess-p1",
      page: { items: initialItems, start: 0, end: 100 },
      queued: [
        { id: "q1", text: "下一轮请顺便补充回归测试" },
        { id: "q2", text: "再检查下 PR 合并按钮样式" },
      ],
      todos: [],
      settings: {
        model: "claude-opus-4-6",
        effort: "high",
        cwd: "/home/swj/project/deepbot",
        gitBranch: "feat/herdr-phase2",
        permissionMode: "ask",
        contextTokens: 24500,
      },
      home: "/home/swj",
    });
  }

  return jsonResponse({});
};

setAppSurface("herdr");
herdrBridge.set({ url: "http://127.0.0.1:45999", token: "phase2-test-token" });
herdrConnected.set(true);
herdrOnline.set(true);
herdrPins.set({ ...pinsState });
herdrPrs.set({ ...prMap });
herdrWorkspaces.set(workspaces);
herdrArchivedChats.set([
  {
    id: "arch-old-1",
    archived_at: Date.now() - 86_400_000,
    last_active_at: Date.now() - 86_400_000,
    workspace_id: "hc:ws-main",
    workspace: "deepbot",
    folder: "/home/swj/project/deepbot",
    title: "旧版性能调研记录",
    agent: "claude",
    session: "sess-old-1",
    cwd: "/home/swj/project/deepbot",
  },
]);
selectedHerdrArchiveId.set("");
selectedHerdrPaneId.set("hc:p1");
herdrViewMode.set("chat");
herdrChat.set({
  paneId: "hc:p1",
  archiveId: "",
  sessionId: "sess-p1",
  items: initialItems,
  start: 0,
  end: 100,
  loading: false,
  loadingEarlier: false,
  hasTranscript: true,
  error: "",
  queued: [
    { id: "q1", text: "下一轮请顺便补充回归测试" },
    { id: "q2", text: "再检查下 PR 合并按钮样式" },
  ],
  todos: [],
  settings: {
    model: "claude-opus-4-6",
    effort: "high",
    cwd: "/home/swj/project/deepbot",
    gitBranch: "feat/herdr-phase2",
    permissionMode: "ask",
    contextTokens: 24500,
  },
  home: "/home/swj",
});

if (host.params.openSearch === true) {
  herdrSearchOpen.set(true);
}
if (host.params.openDeleteDialog === true) {
  openHerdrDeletePaneDialog(pane1);
}
if (host.params.openPrMergeDialog === true) {
  openHerdrPrMergeDialog(pane1, prMap["hc:p1"]!);
}

function HerdrPhase2Fixture() {
  return (
    <View class="flex-1 flex-row bg-background">
      <View class="w-[280px] shrink-0 border-r border-edge">
        <HerdrSidebar />
      </View>
      <View class="min-w-0 flex-1">
        <HerdrPane />
      </View>
      <FeedbackHost />
    </View>
  );
}

mount(HerdrPhase2Fixture);
