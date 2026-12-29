import { expect, open, test } from "nsh/test";
import {
  computeTurnEnds,
  formatCompactTokens,
  formatEffortLabel,
  formatElapsedDuration,
  formatModelDisplayName,
  formatPermissionLabel,
  groupHerdrChatItems,
  resolveConversationTitle,
  summarizeStepGroup,
} from "../ui/features/herdr/herdr-chat-model";
import { matchArchiveToWorkspace, parseHerdrSnapshot, pickPreferredPane, resolveQuickAgentForWorkspace } from "../ui/state/herdr";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;

test("sidebar header removes work overview icons, places oval Bot|Herdr toggle on left and team button on right", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:sidebar-surface-tabs");
  await app.waitFor("id:sidebar-team-mode");
  await app.waitFor("id:sidebar-create");

  expect(app.shows("id:sidebar-work-overview")).toBe(false);
  expect(app.shows("id:work-overview-running-total")).toBe(false);
  expect(app.shows("id:work-overview-unseen-total")).toBe(false);

  expect(app.shows("id:surface-tab-bot")).toBe(true);
  expect(app.shows("id:surface-tab-herdr")).toBe(true);
  expect(app.shows("id:sidebar-list-zone")).toBe(true);

  await app.press("id:sidebar-team-mode");
  await app.waitFor("id:sidebar-team-zone");
  await app.press("id:sidebar-team-mode");
  await app.waitFor("id:sidebar-list-zone");
});

test("oval tab switches cleanly between Bot and Herdr surfaces and opens New Herdr Space dialog", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:surface-tab-herdr");

  await app.press("id:bot-pill");
  await app.waitFor("id:bot-info-tab-activity");

  await app.press("id:surface-tab-herdr");
  await app.waitFor("id:herdr-sidebar");
  await app.waitFor("id:herdr-pane");
  expect(app.shows("id:sidebar-list-zone")).toBe(false);
  expect(app.shows("id:bot-info-tab-activity")).toBe(false);
  // Top bar has only two Herdr buttons (menu + new workspace); no standalone refresh or permanent search input
  expect(app.shows("id:herdr-header-menu")).toBe(true);
  expect(app.shows("id:herdr-new-space")).toBe(true);
  expect(app.shows("id:herdr-refresh")).toBe(false);
  expect(app.shows("id:herdr-new-agent")).toBe(false);
  expect(app.shows("id:herdr-search-input")).toBe(false);

  await app.press("id:herdr-new-space");
  await app.waitFor("id:herdr-new-chat-popover");
  await app.press("id:herdr-new-chat-new-space");
  await app.waitFor("id:new-herdr-space-dialog");
  await app.type("id:new-herdr-space-cwd", "/home/swj/project/deepbot");
  await app.type("id:new-herdr-space-extra-input", "/home/swj/project/alama");
  await app.press("id:new-herdr-space-extra-add");
  await app.waitFor("id:new-herdr-space-extra-row-/home/swj/project/alama");
  await app.press("id:new-herdr-space-dialog >> text:取消");
  await app.waitFor("id:new-herdr-space-dialog", { state: "gone" });

  await app.press("id:surface-tab-bot");
  await app.waitFor("id:sidebar-list-zone");
  await app.waitFor("id:bot-info-tab-activity");
  expect(app.shows("id:herdr-pane")).toBe(false);
});

test("parseHerdrSnapshot parses last_active, agent_session, permission_mode, extra_dirs, and strips shell/spinner titles", () => {
  const groups = parseHerdrSnapshot(
    {
      workspaces: [
        {
          workspace_id: "hc:sp1",
          label: "deepbot",
          folder: "/home/swj/project/deepbot",
          extra_dirs: ["/home/swj/project/alama", "/home/swj/project/deepbot"],
        },
      ],
      tabs: [
        {
          tab_id: "hc:tab1",
          workspace_id: "hc:sp1",
          label: "1",
          agent_status: "idle",
        },
      ],
      panes: [
        {
          pane_id: "hc:t1",
          workspace_id: "hc:sp1",
          tab_id: "hc:tab1",
          agent: null,
          agent_status: "unknown",
          cwd: "/home/swj/project/deepbot",
          terminal_title_stripped: "swj@nxnj: ~/project/deepbot",
        },
        {
          pane_id: "hc:t103",
          workspace_id: "hc:sp1",
          tab_id: "hc:tab1",
          agent: "claude",
          agent_status: "idle",
          agent_session: { agent: "claude", kind: "id", value: "sess-507" },
          last_active: 1798181520000,
          permission_mode: "auto",
          cwd: "/home/swj/project/deepbot",
          terminal_title_stripped: "✳ 我还有几个问题使用 CCS",
        },
      ],
    },
    ["hc:tab1"]
  );

  expect(groups).toHaveLength(1);
  expect(groups[0]!.extraDirs).toEqual(["/home/swj/project/alama"]);
  const shellPane = groups[0]!.panes[0]!;
  const claudePane = groups[0]!.panes[1]!;

  expect(shellPane.title).toBe("~/project/deepbot");
  expect(shellPane.last_active_at).toBeUndefined();
  expect(claudePane.title).toBe("我还有几个问题使用 CCS");
  expect(claudePane.session_agent).toBe("claude");
  expect(claudePane.session_kind).toBe("id");
  expect(claudePane.session_id).toBe("sess-507");
  expect(claudePane.last_active_at).toBe(1798181520000);
  expect(claudePane.permission_mode).toBe("auto");
  expect(claudePane.pinned).toBe(true);

  // Preferred pane picks active Claude conversation over bare shell
  expect(pickPreferredPane(groups[0]!.panes)).toBe("hc:t103");
  // Quick-create agent resolves the workspace's previous agent
  expect(resolveQuickAgentForWorkspace(groups[0]!)).toBe("claude");
  // Archive matching groups past chats under their owning workspace by id, folder, or name
  expect(
    matchArchiveToWorkspace(
      {
        id: "arch-1",
        archived_at: 1000,
        last_active_at: 1000,
        workspace_id: "",
        workspace: "deepbot",
        folder: "/home/swj/project/alama",
        title: "Old chat",
        agent: "codex",
        session: "s-old",
        cwd: "/home/swj/project/alama",
      },
      groups
    )
  ).toBe("hc:sp1");
});

test("herdr-chat-model folds tool steps, summarizes in Chinese, computes turn footers, and formats badges", () => {
  const items = [
    { id: "u1", kind: "user" as const, time: "2026-12-22T09:00:00.000Z", text: "帮我打包发布" },
    { id: "t1", kind: "tool" as const, time: "2026-12-22T09:00:05.000Z", tool: { id: "c1", name: "Bash", summary: "pnpm test", done: true } },
    { id: "t2", kind: "tool" as const, time: "2026-12-22T09:00:15.000Z", tool: { id: "c2", name: "Bash", summary: "node package.mjs", done: true } },
    { id: "t3", kind: "tool" as const, time: "2026-12-22T09:00:20.000Z", tool: { id: "c3", name: "mcp__ccd_turn__update_plan", done: true } },
    { id: "a1", kind: "assistant" as const, time: "2026-12-22T09:00:28.000Z", text: "已打包完成。" },
  ];

  const groups = groupHerdrChatItems(items);
  expect(groups).toHaveLength(3);
  expect(groups[1]!.isSteps).toBe(true);
  expect(groups[1]!.spanSeconds).toBe(23);
  expect(summarizeStepGroup(groups[1]!.items).label).toBe("运行了 2 条命令, Update plan");

  const ends = computeTurnEnds(items, false);
  const end = ends.get("a1");
  expect(end?.text).toBe("已打包完成。");
  expect(end?.workedSeconds).toBe(28);

  expect(formatModelDisplayName("claude-opus-5-6")).toBe("Opus 5.6");
  expect(formatEffortLabel("xhigh")).toBe("超高");
  expect(formatPermissionLabel("auto")).toBe("自动模式");
  expect(formatCompactTokens(246710)).toBe("247k");
  expect(formatElapsedDuration(1359)).toBe("22m 39s");
  expect(
    resolveConversationTitle({
      terminalTitle: "claude",
      firstPrompt: "如何优化构建体积？",
      cwd: "/home/swj/project/deepbot",
    })
  ).toBe("如何优化构建体积？");
});

test("Herdr surface renders workspace tree with nested archives, header menu search, quick actions, and clean dock", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { herdrDemo: true } } });
  await app.waitFor("id:surface-tab-herdr");

  await app.press("id:surface-tab-herdr");
  await app.waitFor("id:herdr-pane-title");
  await app.waitFor("id:herdr-chat-view");
  expect(app.shows("id:herdr-pane-close")).toBe(false);
  expect(app.shows("id:herdr-offline-card")).toBe(false);

  // Redundant dock shortcut icons are removed from the middle header bar; dock toggle stays
  expect(app.shows("id:herdr-head-dock-changes")).toBe(false);
  expect(app.shows("id:herdr-head-dock-files")).toBe(false);
  expect(app.shows("id:herdr-head-dock-terminal")).toBe(false);
  expect(app.shows("id:herdr-head-dock-browser")).toBe(false);
  expect(app.shows("id:herdr-dock-toggle")).toBe(true);

  // Workspace-grouped tree replaces horizontal chips and flat time buckets; past chats live under their workspace
  expect(app.shows("id:herdr-workspace-chips")).toBe(false);
  expect(app.shows("id:herdr-search-input")).toBe(false);
  expect(app.shows("id:herdr-workspace-tree")).toBe(true);
  expect(app.shows("id:herdr-ws-group-hc:ws1")).toBe(true);
  expect(app.shows("id:herdr-ws-extra-hc:ws1")).toBe(true);
  // Workspace row action icons stay hidden until hovered
  expect(app.shows("id:herdr-ws-manage-hc:ws1")).toBe(false);
  expect(app.shows("id:herdr-ws-new-chat-hc:ws1")).toBe(false);
  expect(app.shows("id:herdr-pane-row-hc:p1")).toBe(true);
  expect(app.shows("id:herdr-pane-row-hc:p2")).toBe(true);
  expect(app.shows("id:herdr-pane-row-hc:p3")).toBe(true);
  expect(app.shows("id:herdr-archive-row-past:claude:old-1")).toBe(true);

  // Collapse and re-expand workspace row
  await app.press("id:herdr-ws-toggle-hc:ws1");
  await app.waitFor("id:herdr-pane-row-hc:p1", { state: "gone" });
  expect(app.shows("id:herdr-archive-row-past:claude:old-1")).toBe(false);
  await app.press("id:herdr-ws-toggle-hc:ws1");
  await app.waitFor("id:herdr-pane-row-hc:p1");

  // Header shows git branch and Alma-style composer controls (model, effort, permission, context meter)
  expect(app.shows("id:herdr-pane-branch")).toBe(true);
  expect(app.shows("id:herdr-composer-card")).toBe(true);
  expect(app.shows("id:herdr-composer-model")).toBe(true);
  expect(app.shows("id:herdr-composer-effort")).toBe(true);
  expect(app.shows("id:herdr-composer-permission")).toBe(true);
  expect(app.shows("id:herdr-composer-context")).toBe(true);
  expect(app.texts().some((t) => t.includes("Opus 5.6"))).toBe(true);
  expect(app.texts().some((t) => t.includes("超高"))).toBe(true);
  expect(app.texts().some((t) => t.includes("自动模式"))).toBe(true);
  expect(app.texts().some((t) => t.includes("247k"))).toBe(true);

  // Folded step group expands on click to reveal thinking + tool call detail
  expect(app.shows("id:herdr-steps-th1")).toBe(true);
  expect(app.shows("id:herdr-tool-tool-1")).toBe(false);
  await app.press("id:herdr-steps-toggle-th1");
  await app.waitFor("id:herdr-tool-tool-1");
  await app.waitFor("id:herdr-thinking-th1");

  // Turn footer + elapsed duration + approval prompt card
  expect(app.shows("id:herdr-turn-footer-a1")).toBe(true);
  expect(app.shows("id:herdr-worked-a1")).toBe(true);
  expect(app.shows("id:herdr-prompt-card")).toBe(true);
  expect(app.texts().some((t) => t.includes("已完成侧栏布局检查"))).toBe(true);
  expect(app.texts().some((t) => t.includes("允许运行 pnpm test 吗？"))).toBe(true);

  // Header menu consolidates Search, Refresh, and Manage Workspace; opening Search filters conversations and closes cleanly
  await app.press("id:herdr-header-menu");
  expect(app.menu()?.map((m) => m.label)).toEqual(["搜索对话", "刷新状态", "管理工作区（deepbot）"]);
  await app.chooseMenuItem("搜索对话");
  await app.waitFor("id:herdr-search-input");
  await app.type("id:herdr-search-input", "单元测试");
  await app.waitFor("id:herdr-pane-row-hc:p1", { state: "gone" });
  expect(app.shows("id:herdr-pane-row-hc:p2")).toBe(true);
  await app.press("id:herdr-search-close");
  await app.waitFor("id:herdr-search-input", { state: "gone" });
  await app.waitFor("id:herdr-pane-row-hc:p1");

  // Switch between chat and terminal mode via top pill
  await app.press("id:herdr-mode-terminal");
  await app.waitFor("id:herdr-terminal-view");
  await app.press("id:herdr-mode-chat");
  await app.waitFor("id:herdr-chat-view");

  // Open right-side dock panel via top-right toggle button and verify launcher items
  await app.press("id:herdr-dock-toggle");
  await app.waitFor("id:herdr-dock-panel");
  await app.waitFor("id:herdr-dock-launcher");
  expect(app.shows("id:herdr-dock-launch-changes")).toBe(true);
  expect(app.shows("id:herdr-dock-launch-browser")).toBe(true);
  expect(app.shows("id:herdr-dock-launch-files")).toBe(true);
  expect(app.shows("id:herdr-dock-launch-terminal")).toBe(true);

  await app.press("id:herdr-dock-launch-changes");
  await app.waitFor("id:herdr-dock-changes");
  await app.press("id:herdr-dock-add");
  await app.waitFor("id:herdr-dock-launcher");
  await app.press("id:herdr-dock-launch-files");
  await app.waitFor("id:herdr-dock-files");
  await app.press("id:herdr-dock-add");
  await app.waitFor("id:herdr-dock-launcher");
  await app.press("id:herdr-dock-launch-browser");
  await app.waitFor("id:herdr-dock-browser");

  await app.press("id:herdr-dock-collapse");
  await app.waitFor("id:herdr-dock-toggle");

  // Hovering the workspace row reveals manage and quick-create icons; clicking manage opens HerdrSpaceManageDialog
  await app.hover("id:herdr-ws-row-hc:ws1");
  await app.waitFor("id:herdr-ws-manage-hc:ws1");
  expect(app.shows("id:herdr-ws-new-chat-hc:ws1")).toBe(true);
  await app.press("id:herdr-ws-manage-hc:ws1");
  await app.waitFor("id:herdr-space-manage-dialog");
  expect(app.shows("id:herdr-space-extra-row-/home/swj/project/alama")).toBe(true);
  await app.type("id:herdr-space-manage-extra-input", "/home/swj/project/shared");
  await app.press("id:herdr-space-manage-extra-add");
  await app.waitFor("id:herdr-space-extra-row-/home/swj/project/shared");
  await app.press("id:herdr-space-manage-dialog >> text:取消");
  await app.waitFor("id:herdr-space-manage-dialog", { state: "gone" });
  expect(app.shows("id:herdr-ws-manage-hc:ws1")).toBe(false);
});

test("AttentionCard renders Herdr space close confirmation card with folders and disallows free-text other", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { herdrSpaceCloseCard: true } } });
  await app.waitFor("id:attention-herdr-close-1");
  const allTexts = app.texts();
  expect(allTexts.some((t) => t.includes("确认关闭 Herdr 空间「支付联调」"))).toBe(true);
  expect(allTexts.some((t) => t.includes("/home/swj/project/backend"))).toBe(true);
  expect(allTexts.some((t) => t.includes("/home/swj/project/frontend"))).toBe(true);
  expect(allTexts.some((t) => t.includes("关闭空间"))).toBe(true);
  expect(allTexts.some((t) => t.includes("取消"))).toBe(true);
});
