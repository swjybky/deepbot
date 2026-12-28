/** Isolated desktop test fixture for Herdr Phase 3 deep capabilities without touching FixtureApp.tsx. */
import { host, mount, Storage, View } from "nsh";
import { isAvailable, Window } from "nsh/desktop";
import { FeedbackHost } from "./ui/components";
import { HerdrPane } from "./ui/features/herdr/HerdrPane";
import { HerdrSidebar } from "./ui/features/herdr/HerdrSidebar";
import {
  herdrArchivedChats,
  herdrBridge,
  herdrChat,
  herdrChatFindOpen,
  herdrChatFindQuery,
  herdrComposerDrafts,
  herdrConnected,
  herdrLanded,
  herdrMutes,
  herdrOnline,
  herdrPaneLastSeen,
  herdrPendingEditResend,
  herdrPins,
  herdrPrompt,
  herdrPrs,
  herdrSidebarMode,
  herdrUnreadOnly,
  herdrViewMode,
  herdrWorkspaces,
  openHerdrRenamePaneDialog,
  selectedHerdrArchiveId,
  selectedHerdrPaneId,
  type HerdrChatItem,
  type HerdrLandedInfo,
  type HerdrPaneInfo,
  type HerdrPRInfo,
  type HerdrWorkspaceGroup,
} from "./ui/state/herdr";
import { setAppSurface } from "./ui/state/ui";

if (isAvailable) {
  Window.setTitle("DeepBot Herdr Phase 3");
  Window.setFrame({ size: { width: 1280, height: 800 } });
}

interface RecordedRequest {
  method: string;
  url: string;
  body?: unknown;
}

const requests: RecordedRequest[] = [];
function recordRequest(method: string, url: string, body?: unknown) {
  requests.push({ method, url, ...(body !== undefined ? { body } : {}) });
  void Storage.setItem("herdrPhase3Requests", JSON.stringify(requests));
}

const now = Date.now();
const startOfToday = new Date(new Date(now).getFullYear(), new Date(now).getMonth(), new Date(now).getDate()).getTime();
const params = (host.params ?? {}) as Record<string, unknown>;

const pane1: HerdrPaneInfo = {
  pane_id: "hc:p1",
  tab_id: "tab:hc:p1",
  workspace_id: "hc:ws-main",
  workspace_name: "deepbot",
  tab_title: "重构 Herdr 渲染与侧栏",
  title: "重构 Herdr 渲染与侧栏",
  cwd: "/home/swj/project/deepbot",
  agent: "claude",
  session_agent: "claude",
  session_kind: "id",
  session_id: "sess-p1",
  status: params.liveWorking === true ? "working" : "done",
  last_active_at: now - 45_000,
  pinned: true,
  ...(params.healthMode === "disconnected"
    ? {
        status: "blocked",
        blocked_kind: "disconnected",
        disconnected: {
          agent: "claude",
          session_id: "sess-p1",
          command: "claude --resume sess-p1",
          reason: "Agent 进程已断开并退回到 Shell",
        },
      }
    : {}),
  ...(params.healthMode === "usage_limit"
    ? {
        status: "blocked",
        blocked_kind: "usage_limit",
        usage_limit: {
          message: "You have hit your 5-hour usage limit.",
          reset_text: "04:30 AM",
          reset_at: now + 45 * 60_000,
          window_kind: "5h",
        },
      }
    : {}),
};

const pane2: HerdrPaneInfo = {
  pane_id: "hc:p2",
  tab_id: "tab:hc:p2",
  workspace_id: "hc:ws-main",
  workspace_name: "deepbot",
  tab_title: "审批数据库迁移脚本",
  title: "审批数据库迁移脚本",
  cwd: "/home/swj/project/deepbot",
  agent: "codex",
  session_agent: "codex",
  session_kind: "id",
  session_id: "sess-p2",
  status: "blocked",
  last_active_at: now - 2 * 60_000,
};

const pane3: HerdrPaneInfo = {
  pane_id: "hc:p3",
  tab_id: "tab:hc:p3",
  workspace_id: "hc:ws-other",
  workspace_name: "docs-site",
  tab_title: "编写 Phase 3 单元测试",
  title: "编写 Phase 3 单元测试",
  cwd: "/home/swj/project/docs",
  agent: "pi",
  session_agent: "pi",
  session_kind: "id",
  session_id: "sess-p3",
  status: "working",
  last_active_at: now - 15_000,
};

const pane4: HerdrPaneInfo = {
  pane_id: "hc:p4",
  tab_id: "tab:hc:p4",
  workspace_id: "hc:ws-other",
  workspace_name: "docs-site",
  tab_title: "离线排查构建缓存",
  title: "离线排查构建缓存",
  cwd: "/home/swj/project/docs",
  agent: "agy",
  session_agent: "agy",
  session_kind: "id",
  session_id: "sess-p4",
  status: "done",
  last_active_at: startOfToday - 12 * 3600_000,
};

const prMap: Record<string, HerdrPRInfo> = {
  "hc:p1": {
    number: 204,
    url: "https://github.com/deepbot/repo/pull/204",
    title: "feat(herdr): Phase 3 deep capabilities",
    state: "OPEN",
    draft: false,
    branch: "feat/herdr-phase3",
    base: "main",
    checks: "success",
    mergeable: "MERGEABLE",
    review: "APPROVED",
  },
};

const landedMap: Record<string, HerdrLandedInfo> = {
  "hc:p1": { state: "dirty", branch: "feat/herdr-phase3", base: "origin/main", ahead: 1, changes: 3 },
  "hc:p2": { state: "ahead", branch: "feat/migration", base: "origin/main", ahead: 2, changes: 0 },
  "hc:p4": { state: "landed", branch: "main", base: "origin/main", ahead: 0, changes: 0 },
};

const workspaces: HerdrWorkspaceGroup[] = [
  {
    workspace_id: "hc:ws-main",
    name: "deepbot",
    cwd: "/home/swj/project/deepbot",
    gitRepo: true,
    panes: [pane1, pane2],
  },
  {
    workspace_id: "hc:ws-other",
    name: "docs-site",
    cwd: "/home/swj/project/docs",
    gitRepo: true,
    panes: [pane3, pane4],
  },
];

const initialItems: HerdrChatItem[] = [
  {
    id: "u1",
    kind: "user",
    time: "2026-12-28T08:10:00.000Z",
    text: "请优化 Herdr 聊天区工具 Diff 呈现，并修复滚动抢夺问题",
  },
  {
    id: "th1",
    kind: "thinking",
    time: "2026-12-28T08:10:02.000Z",
    text: "**分析步骤**\n- 检查 `HerdrChatView.tsx` 滚动控制逻辑\n- 为 `Edit` / `MultiEdit` 工具增加行号着色 Diff",
  },
  {
    id: "t-edit-1",
    kind: "tool",
    time: "2026-12-28T08:10:08.000Z",
    tool: {
      id: "tool-edit-1",
      name: "Edit",
      summary: "apps/desktop/ui/features/herdr/HerdrChatView.tsx",
      input: {
        file_path: "apps/desktop/ui/features/herdr/HerdrChatView.tsx",
        old_string: "if (key !== lastKey || len > lastCount) {\n  scroll?.scrollToEnd({ animated: false });\n}",
        new_string: "if (scrollMachine.shouldAutoScroll(nextSig)) {\n  scroll?.scrollToEnd({ animated: false });\n}",
      },
      result: "Updated apps/desktop/ui/features/herdr/HerdrChatView.tsx",
      done: true,
    },
  },
  {
    id: "t-bash-1",
    kind: "tool",
    time: "2026-12-28T08:10:18.000Z",
    tool: {
      id: "tool-bash-1",
      name: "Bash",
      summary: "pnpm --silent verify test desktop",
      input: {
        command: "pnpm --silent verify test desktop",
        description: "Run desktop typecheck and tests",
      },
      result: "✓ apps/desktop/tests/herdr-phase3-features.test.tsx (14 passed)\nAll checks passed.",
      done: true,
    },
  },
  {
    id: "t-ask-1",
    kind: "tool",
    time: "2026-12-28T08:10:22.000Z",
    tool: {
      id: "tool-ask-1",
      name: "AskUserQuestion",
      summary: "确认侧栏默认排序模式",
      input: {
        questions: [
          {
            header: "侧栏模式",
            question: "默认展示工作区树还是注意力分层？",
            options: [{ label: "工作区树" }, { label: "注意力分层" }],
          },
        ],
      },
      result: "工作区树",
      done: true,
    },
  },
  {
    id: "a1",
    kind: "assistant",
    time: "2026-12-28T08:10:28.000Z",
    text: "已完成滚动防抢夺状态机与工具 Diff 卡片改造，核心改动见 `apps/desktop/ui/features/herdr/HerdrChatView.tsx:42`。",
  },
  ...(params.liveWorking === true
    ? [
        {
          id: "u2",
          kind: "user" as const,
          time: "2026-12-28T08:11:00.000Z",
          text: "继续跑完原生 GTK 截图验收",
        },
        {
          id: "t-live-1",
          kind: "tool" as const,
          time: "2026-12-28T08:11:02.000Z",
          tool: {
            id: "tool-live-1",
            name: "Bash",
            summary: "pnpm --silent verify quick",
            input: { command: "pnpm --silent verify quick" },
            done: false,
          },
        },
      ]
    : []),
];

let mutesState = { workspaces: [] as string[], tabs: ["tab:hc:p4"] };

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

  if (url.includes("/api/herdr/landed")) {
    return jsonResponse({ landed: landedMap });
  }
  if (url.includes("/api/herdr/mutes") && method === "PUT") {
    const b = (parsedBody ?? {}) as Record<string, unknown>;
    const muted = b.muted !== false;
    if (typeof b.tab === "string") {
      mutesState = {
        ...mutesState,
        tabs: muted
          ? Array.from(new Set([...mutesState.tabs, b.tab]))
          : mutesState.tabs.filter((t) => t !== b.tab),
      };
    }
    if (typeof b.workspace === "string") {
      mutesState = {
        ...mutesState,
        workspaces: muted
          ? Array.from(new Set([...mutesState.workspaces, b.workspace]))
          : mutesState.workspaces.filter((w) => w !== b.workspace),
      };
    }
    return jsonResponse(mutesState);
  }
  if (url.includes("/api/herdr/mutes")) {
    return jsonResponse(mutesState);
  }
  if (url.includes("/api/herdr/resume-now")) {
    return jsonResponse({ resumed: true, had_schedule: false });
  }
  if (url.includes("/api/herdr/schedule-resume") && method === "POST") {
    return jsonResponse({ result: parsedBody });
  }
  if (url.includes("/api/herdr/schedule-resume") && method === "DELETE") {
    return jsonResponse({ cancelled: true });
  }
  if (url.includes("/api/herdr/branch")) {
    return jsonResponse({ ok: true, pane_id: "hc:p-branch-1" });
  }
  if (url.includes("/api/herdr/rewind")) {
    return jsonResponse({ ok: true });
  }
  if (url.includes("/api/herdr/answer")) {
    const b = (parsedBody ?? {}) as Record<string, unknown>;
    if (b.submit === true) {
      return jsonResponse({ ok: true, next: null });
    }
    const optNum = typeof b.option === "number" ? b.option : 1;
    const cur = herdrPrompt();
    if (cur?.multiple) {
      const next = {
        ...cur,
        options: cur.options.map((o, i) => ((o.number ?? i + 1) === optNum ? { ...o, selected: !o.selected } : o)),
      };
      return jsonResponse({ ok: true, next });
    }
    return jsonResponse({ ok: true, next: null });
  }
  if (url.includes("/api/herdr/rpc")) {
    return jsonResponse({ ok: true, result: { ok: true } });
  }
  return jsonResponse({ ok: true });
};

setAppSurface("herdr");
herdrBridge.set({ url: "http://127.0.0.1:45998", token: "phase3-test-token" });
herdrConnected.set(true);
herdrOnline.set(true);
herdrViewMode.set("chat");
herdrSidebarMode.set(params.attentionMode === true ? "attention" : "workspaces");
herdrUnreadOnly.set(false);
herdrPaneLastSeen.set({ "hc:p1": now });
herdrPins.set({ tabs: ["tab:hc:p1"], workspaces: ["hc:ws-main"] });
herdrPrs.set(prMap);
herdrLanded.set(landedMap);
herdrMutes.set(mutesState);
herdrComposerDrafts.set({ "hc:p2": "确认迁移脚本前请先备份" });
herdrPendingEditResend.set(null);
herdrWorkspaces.set(workspaces);
herdrArchivedChats.set([]);
selectedHerdrArchiveId.set("");
selectedHerdrPaneId.set("hc:p1");
herdrChatFindOpen.set(params.openFind === true);
herdrChatFindQuery.set(typeof params.findQuery === "string" ? params.findQuery : "");
herdrPrompt.set(
  params.multiPrompt === true
    ? {
        title: "选择要启用的验证项",
        question: "请勾选需要一并执行的检查（支持多选）",
        detail: "pnpm --silent verify test desktop && pnpm --silent verify ui run herdr-surface",
        multiple: true,
        options: [
          { number: 1, label: "桌面端类型检查与单测", selected: true },
          { number: 2, label: "原生 GTK 截图验证", selected: false },
          { number: 3, label: "协议与 Bridge 回归", selected: false },
        ],
      }
    : null
);
herdrChat.set({
  paneId: "hc:p1",
  archiveId: "",
  sessionId: "sess-p1",
  items: initialItems,
  start: 0,
  end: initialItems.length,
  loading: false,
  loadingEarlier: false,
  hasTranscript: true,
  error: "",
  queued: [],
  todos: [
    { content: "实现智能粘底滚动状态机", status: "completed" },
    { content: "补齐 Edit/MultiEdit 行号着色 Diff 与改动汇总条", status: "in_progress", activeForm: "正在补齐 Edit/MultiEdit Diff 与改动汇总条" },
    { content: "落地侧栏注意力分层与 Landed 徽标", status: "pending" },
  ],
  settings: {
    model: "claude-opus-4-6",
    effort: "high",
    cwd: "/home/swj/project/deepbot",
    gitBranch: "feat/herdr-phase3",
    permissionMode: "ask",
    contextTokens: 31200,
  },
  home: "/home/swj",
});

if (params.openRenameDialog === true) {
  openHerdrRenamePaneDialog(pane1);
}

function HerdrPhase3FixtureApp() {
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

mount(HerdrPhase3FixtureApp);
