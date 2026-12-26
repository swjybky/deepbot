import { expect, open, test } from "nsh/test";
import { defaultSettings, emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Assignment, Bot, Brief, ConnectorStatus, Snapshot, Work, WorkPhase } from "../../../packages/agent/src/protocol";

const viewport = { width: 1280, height: 860, platform: "linux" } as const;
const fixture = "../FixtureApp.tsx";
const badgeTrigger = "id:chat-header-work-badge";
const popover = "id:chat-header-activity-popover";

const commands = (app: { storage(): Record<string, string> }): Record<string, unknown>[] =>
  JSON.parse(app.storage().commands ?? "[]");

function makeBot(id: string, fields: Partial<Bot> = {}): Bot {
  return {
    id,
    threadId: `dm:${id}`,
    name: id,
    shape: "flower",
    color: "#9EC5A7",
    instructions: "",
    modelConfigId: "default",
    folders: [],
    workspace: "/tmp/project",
    ...fields,
  };
}

function makeBrief(workId: string, fields: Partial<Brief> = {}): Brief {
  return {
    workId,
    botId: "xiaocai",
    botName: "小菜",
    threadId: "dm:xiaocai",
    goal: "测试任务目标",
    criteria: ["有结果"],
    scope: "当前目录",
    cwd: "/tmp/project",
    instructions: "",
    model: "m",
    provider: "openai",
    permissions: defaultSettings().permissions,
    connectedFolders: [],
    context: "",
    ...fields,
  };
}

function makeWork(id: string, phase: WorkPhase, fields: Partial<Work> = {}): Work {
  const ended = phase === "done" || phase === "failed" || phase === "cancelled";
  return {
    id,
    ownerBotId: "xiaocai",
    threadId: "dm:xiaocai",
    title: `事项-${id}`,
    goal: "测试任务目标",
    criteria: [],
    scope: "",
    state: ended ? "ended" : "open",
    phase,
    ...(ended ? { outcome: phase } : {}),
    revision: 1,
    artifactIds: [],
    progress: "正在执行",
    createdAt: 1,
    updatedAt: 1,
    reviewAttempts: 0,
    sourceMessageIds: [],
    cwd: "/tmp/project",
    ...fields,
  };
}

function makeAssignment(id: string, workId: string, assignee: string, fields: Partial<Assignment> = {}): Assignment {
  return {
    id,
    workId,
    assignee,
    brief: makeBrief(workId),
    state: "running",
    attempt: 1,
    inputIds: [],
    createdAt: 1,
    ...fields,
  };
}

const defaultConnectors: ConnectorStatus[] = [
  {
    id: "herdr",
    name: "Herdr",
    transport: "acp",
    builtin: true,
    description: "Herdr",
    available: true,
    dispatch: { steer: true, cancel: true, reattach: true, permissionRelay: false, stream: false },
    herdr: { controlExisting: true, agents: [], desktopAvailable: false },
  },
  {
    id: "t3code",
    name: "T3 Code",
    transport: "http",
    builtin: true,
    description: "Local T3",
    available: true,
    dispatch: { steer: true, cancel: true, reattach: true, permissionRelay: true, stream: true },
    t3: { localPort: "13773", runtimeMode: "approval-required", approvalAvailable: true, desktopLocal: true },
  },
  {
    id: "t3-remote-office",
    name: "办公机 T3",
    transport: "http",
    builtin: false,
    removable: true,
    description: "Remote T3",
    available: true,
    dispatch: { steer: true, cancel: true, reattach: true, permissionRelay: true, stream: true },
    remoteT3: { url: "https://office.t3.example", enabled: true, hasApprovalCredential: false },
  },
  {
    id: "opencode",
    name: "OpenCode Dev",
    transport: "http",
    builtin: true,
    description: "OpenCode",
    available: true,
    dispatch: { steer: true, cancel: true, reattach: true, permissionRelay: true, stream: true },
    opencode: { activeUrl: "http://127.0.0.1:49374", hasPassword: false },
  },
];

async function openManual(params: Record<string, string | boolean> = {}) {
  const app = await open(fixture, { ...viewport, host: { params: { manualSync: true, noReady: true, ...params } } });
  await app.host.send("agent", { type: "ready", version: 2, storage: "fixture" });
  return app;
}

function sync(app: Awaited<ReturnType<typeof open>>, fields: Partial<Snapshot>) {
  const base: Snapshot = {
    ...emptySnapshot(),
    localHost: { hostId: "local", label: "本机", platform: "linux" },
    bots: [makeBot("xiaocai", { name: "小菜", pinned: true })],
    connectors: defaultConnectors,
    works: [],
    assignments: [],
    routines: [],
  };
  return app.host.send("agent", { type: "snapshot", snapshot: { ...base, ...fields } });
}

test("header popover right-click jumps to target Herdr space & session inside DeepBot and expands collapsed space", async () => {
  const app = await openManual();
  await app.host.send("herdr-workspaces", {
    workspaces: [
      {
        workspace_id: "hc:ws-alpha",
        name: "alpha-space",
        cwd: "/tmp/alpha",
        panes: [
          {
            pane_id: "hc:t1",
            tab_id: "tab:t1",
            workspace_id: "hc:ws-alpha",
            workspace_name: "alpha-space",
            tab_title: "t1",
            title: "Alpha 会话",
            cwd: "/tmp/alpha",
            agent: "claude",
            status: "idle",
          },
        ],
      },
      {
        workspace_id: "hc:ws-beta",
        name: "beta-space",
        cwd: "/tmp/beta",
        panes: [
          {
            pane_id: "hc:t9",
            tab_id: "tab:t9",
            workspace_id: "hc:ws-beta",
            workspace_name: "beta-space",
            tab_title: "t9",
            title: "Beta 目标会话",
            cwd: "/tmp/beta",
            agent: "claude",
            status: "working",
          },
        ],
      },
    ],
  });

  await app.press("id:surface-tab-herdr");
  await app.waitFor("id:herdr-ws-toggle-hc:ws-beta");
  await app.press("id:herdr-pane-row-hc:t1");
  await app.press("id:herdr-ws-toggle-hc:ws-beta");
  await app.waitFor("id:herdr-pane-row-hc:t9", { state: "gone" });
  await app.press("id:surface-tab-bot");
  await app.waitFor(badgeTrigger);

  const herdrWork = makeWork("w-herdr", "running", {
    title: "修复 Herdr 任务",
    assignmentId: "a-herdr",
    cwd: "/tmp/beta",
    herdrLaunch: { assignee: "herdr", space: "hc:ws-beta", spaceName: "beta-space" },
  });
  const herdrAssignment = makeAssignment("a-herdr", "w-herdr", "herdr", {
    sessionRef: { assignee: "herdr", id: "a-herdr", conversationId: "t9" },
  });
  await sync(app, { works: [herdrWork], assignments: [herdrAssignment] });
  await app.waitFor("id:chat-header-work-badge >> text:1");

  await app.press(badgeTrigger);
  await app.waitFor("id:chat-header-work-w-herdr");
  await app.rightClick("id:chat-header-work-w-herdr");
  expect(app.menu()?.map((item) => ({ label: item.label, disabled: item.disabled }))).toEqual([
    { label: "跳转", disabled: false },
    { label: "停止", disabled: false },
  ]);

  await app.chooseMenuItem("跳转");
  await app.waitFor(popover, { state: "gone" });
  await app.waitFor("id:herdr-sidebar");
  await app.waitFor("id:herdr-pane");
  await app.waitFor("id:herdr-pane-row-hc:t9");
  await app.waitFor("id:herdr-pane >> text:Beta 目标会话");
  expect(app.openedUrls()).toEqual([]);
  expect(app.shows("id:feedback-error")).toBe(false);
});

test("header popover right-click jumps local and remote T3 Code conversations", async () => {
  const localT3Url = "https://app.t3.codes/threads/env-local/mcp%3Athread-local";
  const remoteT3Url = "https://office.t3.example/threads/env-remote/mcp%3Athread-remote";

  const app = await openManual();
  const works = [
    makeWork("w-t3-local", "running", { title: "本地 T3 事项", assignmentId: "a-t3-local" }),
    makeWork("w-t3-remote", "running", { title: "远端 T3 事项", assignmentId: "a-t3-remote" }),
  ];
  const assignments = [
    makeAssignment("a-t3-local", "w-t3-local", "t3code", {
      sessionRef: { assignee: "t3code", id: "a-t3-local", conversationId: "mcp:thread-local", url: localT3Url },
    }),
    makeAssignment("a-t3-remote", "w-t3-remote", "t3-remote-office", {
      sessionRef: { assignee: "t3-remote-office", id: "a-t3-remote", conversationId: "mcp:thread-remote", url: remoteT3Url },
    }),
  ];
  await sync(app, { works, assignments });

  await app.press(badgeTrigger);
  await app.waitFor("id:chat-header-work-w-t3-local");
  await app.rightClick("id:chat-header-work-w-t3-local");
  expect(app.menu()?.map((item) => ({ label: item.label, disabled: item.disabled }))).toEqual([
    { label: "跳转", disabled: false },
    { label: "停止", disabled: false },
  ]);
  await app.chooseMenuItem("跳转");
  await app.waitUntil(() => app.openedUrls().length === 1);
  expect(app.openedUrls()[0]).toBe("t3code://threads/env-local/mcp%3Athread-local");
  await app.waitFor(popover, { state: "gone" });

  await app.press(badgeTrigger);
  await app.waitFor("id:chat-header-work-w-t3-remote");
  await app.rightClick("id:chat-header-work-w-t3-remote");
  await app.chooseMenuItem("跳转");
  await app.waitUntil(() => app.openedUrls().length === 2);
  expect(app.openedUrls()[1]).toBe(remoteT3Url);
});

test("local T3 Code jump falls back to browser URL when desktop launcher fails", async () => {
  const localT3Url = "https://app.t3.codes/threads/env-local/mcp%3Athread-local";
  const work = makeWork("w-t3-local", "running", { title: "本地 T3 事项", assignmentId: "a-t3-local" });
  const assignment = makeAssignment("a-t3-local", "w-t3-local", "t3code", {
    sessionRef: { assignee: "t3code", id: "a-t3-local", conversationId: "mcp:thread-local", url: localT3Url },
  });

  const app = await openManual({ t3DesktopOpenFail: "false" });
  await sync(app, { works: [work], assignments: [assignment] });
  await app.press(badgeTrigger);
  await app.waitFor("id:chat-header-work-w-t3-local");
  await app.rightClick("id:chat-header-work-w-t3-local");
  await app.chooseMenuItem("跳转");
  await app.waitUntil(() => app.openedUrls().length === 1);
  expect(app.openedUrls()).toEqual([localT3Url]);
});

test("header popover right-click jumps OpenCode sessions via deep link, legacy conversationId fallback, and web URL", async () => {
  const opencodeUrl = "opencode-rune://session?id=ses_explicit_1";
  const opencodeWebUrl = "http://127.0.0.1:49374/session/ses_web_1";

  const app = await openManual();
  const works = [
    makeWork("w-oc-url", "running", { title: "OpenCode 带链接事项", assignmentId: "a-oc-url" }),
    makeWork("w-oc-legacy", "running", { title: "OpenCode 历史事项", assignmentId: "a-oc-legacy" }),
    makeWork("w-oc-web", "running", { title: "OpenCode 网页事项", assignmentId: "a-oc-web" }),
  ];
  const assignments = [
    makeAssignment("a-oc-url", "w-oc-url", "opencode", {
      sessionRef: { assignee: "opencode", id: "a-oc-url", conversationId: "ses_explicit_1", url: opencodeUrl },
    }),
    makeAssignment("a-oc-legacy", "w-oc-legacy", "opencode", {
      sessionRef: { assignee: "opencode", id: "a-oc-legacy", conversationId: "ses_legacy/1" },
    }),
    makeAssignment("a-oc-web", "w-oc-web", "opencode", {
      sessionRef: { assignee: "opencode", id: "a-oc-web", conversationId: "ses_web_1", url: opencodeWebUrl },
    }),
  ];
  await sync(app, { works, assignments });

  await app.press(badgeTrigger);
  await app.waitFor("id:chat-header-work-w-oc-url");
  await app.rightClick("id:chat-header-work-w-oc-url");
  await app.chooseMenuItem("跳转");
  await app.waitUntil(() => app.openedUrls().length === 1);
  expect(app.openedUrls()[0]).toBe(opencodeUrl);
  await app.waitFor(popover, { state: "gone" });

  await app.press(badgeTrigger);
  await app.waitFor("id:chat-header-work-w-oc-legacy");
  await app.rightClick("id:chat-header-work-w-oc-legacy");
  await app.chooseMenuItem("跳转");
  await app.waitUntil(() => app.openedUrls().length === 2);
  expect(app.openedUrls()[1]).toBe("opencode-rune://session?id=ses_legacy%2F1");
  await app.waitFor(popover, { state: "gone" });

  await app.press(badgeTrigger);
  await app.waitFor("id:chat-header-work-w-oc-web");
  await app.rightClick("id:chat-header-work-w-oc-web");
  await app.chooseMenuItem("跳转");
  await app.waitUntil(() => app.openedUrls().length === 3);
  expect(app.openedUrls()[2]).toBe(opencodeWebUrl);
});

test("header popover right-click hides jump for self, unbound, and mismatched links and cancels running work", async () => {
  const app = await openManual();
  const works = [
    makeWork("w-self-run", "running", { title: "内置分身运行中", assignmentId: "a-self-run" }),
    makeWork("w-t3-unbound", "running", { title: "T3 未绑定", assignmentId: "a-t3-unbound" }),
    makeWork("w-t3-bad", "running", { title: "T3 链接异常", assignmentId: "a-t3-bad" }),
    makeWork("w-oc-unbound", "running", { title: "OpenCode 未绑定", assignmentId: "a-oc-unbound" }),
    makeWork("w-oc-bad", "running", { title: "OpenCode 链接不匹配", assignmentId: "a-oc-bad" }),
  ];
  const assignments = [
    makeAssignment("a-self-run", "w-self-run", "self", {
      sessionRef: { assignee: "self", id: "a-self-run", conversationId: "12" },
    }),
    makeAssignment("a-t3-unbound", "w-t3-unbound", "t3code", { state: "pending" }),
    makeAssignment("a-t3-bad", "w-t3-bad", "t3code", {
      sessionRef: {
        assignee: "t3code",
        id: "a-t3-bad",
        conversationId: "mcp:other",
        url: "https://app.t3.codes/threads/env-1/mcp%3Athread-1",
      },
    }),
    makeAssignment("a-oc-unbound", "w-oc-unbound", "opencode", { state: "pending" }),
    makeAssignment("a-oc-bad", "w-oc-bad", "opencode", {
      sessionRef: {
        assignee: "opencode",
        id: "a-oc-bad",
        conversationId: "ses_expected",
        url: "opencode-rune://session?id=ses_wrong",
      },
    }),
  ];
  await sync(app, { works, assignments });

  await app.press(badgeTrigger);
  await app.waitFor("id:chat-header-work-w-self-run");
  for (const id of ["w-t3-unbound", "w-t3-bad", "w-oc-unbound", "w-oc-bad"]) {
    await app.rightClick(`id:chat-header-work-${id}`);
    expect(app.menu()?.map((item) => ({ label: item.label, disabled: item.disabled }))).toEqual([
      { label: "停止", disabled: false },
    ]);
  }
  expect(app.openedUrls()).toEqual([]);

  await app.rightClick("id:chat-header-work-w-self-run");
  expect(app.menu()?.map((item) => ({ label: item.label, disabled: item.disabled }))).toEqual([
    { label: "停止", disabled: false },
  ]);
  await app.chooseMenuItem("停止");
  expect(commands(app).at(-1)).toMatchObject({ type: "work.cancel", workId: "w-self-run" });
});

test("bot info panel right-click hides jump when unbound, disables stop on ended works, and preserves left-click detail", async () => {
  const app = await openManual();
  const works = [
    makeWork("w-herdr-unbound", "queued", { title: "Herdr 排队中", assignmentId: "a-herdr-unbound" }),
    makeWork("w-self-done", "done", { title: "内置分身已结束", assignmentId: "a-self-done" }),
    makeWork("w-t3-done", "done", { title: "T3 已结束可回看", assignmentId: "a-t3-done" }),
  ];
  const assignments = [
    makeAssignment("a-herdr-unbound", "w-herdr-unbound", "herdr", { state: "pending" }),
    makeAssignment("a-self-done", "w-self-done", "self", { state: "ended" }),
    makeAssignment("a-t3-done", "w-t3-done", "t3-remote-office", {
      state: "ended",
      sessionRef: {
        assignee: "t3-remote-office",
        id: "a-t3-done",
        conversationId: "mcp:done-thread",
        url: "https://office.t3.example/threads/env-r/mcp%3Adone-thread",
      },
    }),
  ];
  await sync(app, { works, assignments });

  await app.press("id:bot-pill");
  await app.waitFor("id:work-w-herdr-unbound");

  // Left-click still opens WorkDetailDialog.
  await app.press("id:work-w-herdr-unbound");
  await app.waitFor("id:work-detail-dialog");
  await app.press("id:work-detail-dialog >> label:关闭");
  await app.waitFor("id:work-detail-dialog", { state: "gone" });

  await app.rightClick("id:work-w-herdr-unbound");
  expect(app.menu()?.map((item) => ({ label: item.label, disabled: item.disabled }))).toEqual([
    { label: "停止", disabled: false },
  ]);
  await app.chooseMenuItem("停止");
  expect(commands(app).at(-1)).toMatchObject({ type: "work.cancel", workId: "w-herdr-unbound" });

  await sync(app, { works, assignments });
  await app.press("id:works-ended-toggle");
  await app.waitFor("id:works-ended >> id:work-w-self-done");
  await app.rightClick("id:work-w-self-done");
  expect(app.menu()?.map((item) => ({ label: item.label, disabled: item.disabled }))).toEqual([
    { label: "停止", disabled: true },
  ]);

  await app.rightClick("id:work-w-t3-done");
  expect(app.menu()?.map((item) => ({ label: item.label, disabled: item.disabled }))).toEqual([
    { label: "跳转", disabled: false },
    { label: "停止", disabled: true },
  ]);
  await app.chooseMenuItem("跳转");
  await app.waitUntil(() => app.openedUrls().length === 1);
  expect(app.openedUrls()).toEqual(["https://office.t3.example/threads/env-r/mcp%3Adone-thread"]);
});

test("chat message More menu copies text, preserves quote reply, and hides jump when unlinked", async () => {
  const app = await openManual();
  const works = [
    makeWork("w-msg-self", "running", { title: "消息内置事项", assignmentId: "a-msg-self" }),
    makeWork("w-msg-unbound", "running", { title: "消息未绑定 Herdr", assignmentId: "a-msg-unbound" }),
  ];
  const assignments = [
    makeAssignment("a-msg-self", "w-msg-self", "self"),
    makeAssignment("a-msg-unbound", "w-msg-unbound", "herdr", { state: "pending" }),
  ];
  const now = Date.now();
  await sync(app, {
    works,
    assignments,
    messages: [
      { id: "m-plain", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "普通聊天消息", requestId: "req-m-plain", createdAt: now - 3000 },
      { id: "m-self", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "内置事项进展", workId: "w-msg-self", requestId: "req-m-self", createdAt: now - 2000 },
      { id: "m-unbound", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "Herdr 启动中", workId: "w-msg-unbound", requestId: "req-m-unbound", createdAt: now - 1000 },
    ],
  });

  // Plain, self-work, and unbound-herdr messages only show "复制".
  for (const id of ["m-plain", "m-self", "m-unbound"]) {
    await app.hover(`id:message-content-${id}`);
    await app.waitFor(`id:message-more-${id}`);
    expect(app.shows(`id:reply-${id}`)).toBe(true);
    await app.press(`id:message-more-${id}`);
    expect(app.menu()?.map((item) => item.label)).toEqual(["复制"]);
    if (id === "m-unbound") await app.chooseMenuItem("复制");
  }
  expect(app.clipboard()).toBe("Herdr 启动中");

  // Reply button beside More menu keeps working as quote reply.
  await app.hover("id:message-content-m-plain");
  await app.press("id:reply-m-plain");
  await app.waitFor("text:回复：普通聊天消息");
  await app.press("text:取消引用");
  await app.waitFor("text:回复：普通聊天消息", { state: "gone" });
});

test("chat message More menu jumps to linked Herdr and T3 sessions", async () => {
  const localT3Url = "https://app.t3.codes/threads/env-msg/mcp%3Athread-msg";
  const app = await openManual();
  await app.host.send("herdr-workspaces", {
    workspaces: [
      {
        workspace_id: "hc:ws-msg",
        name: "msg-space",
        cwd: "/tmp/msg",
        panes: [
          {
            pane_id: "hc:t7",
            tab_id: "tab:t7",
            workspace_id: "hc:ws-msg",
            workspace_name: "msg-space",
            tab_title: "t7",
            title: "消息关联 Herdr 会话",
            cwd: "/tmp/msg",
            agent: "claude",
            status: "working",
          },
        ],
      },
    ],
  });

  const works = [
    makeWork("w-msg-herdr", "running", {
      title: "消息 Herdr 事项",
      assignmentId: "a-msg-herdr",
      cwd: "/tmp/msg",
      herdrLaunch: { assignee: "herdr", space: "hc:ws-msg", spaceName: "msg-space" },
    }),
    makeWork("w-msg-t3", "done", {
      title: "消息 T3 事项",
      assignmentId: "a-msg-t3",
    }),
  ];
  const assignments = [
    makeAssignment("a-msg-herdr", "w-msg-herdr", "herdr", {
      sessionRef: { assignee: "herdr", id: "a-msg-herdr", conversationId: "t7" },
    }),
    makeAssignment("a-msg-t3", "w-msg-t3", "t3code", {
      state: "ended",
      sessionRef: { assignee: "t3code", id: "a-msg-t3", conversationId: "mcp:thread-msg", url: localT3Url },
    }),
  ];
  const now = Date.now();
  await sync(app, {
    works,
    assignments,
    messages: [
      { id: "m-t3", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "result", text: "T3 交付正文", workId: "w-msg-t3", requestId: "req-m-t3", createdAt: now - 2000 },
      { id: "m-herdr", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "Herdr 执行进展", workId: "w-msg-herdr", requestId: "req-m-herdr", createdAt: now - 1000 },
      { id: "m-img-herdr", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "", images: [{ id: "img-1", name: "shot.png", mimeType: "image/png" }], workId: "w-msg-herdr", requestId: "req-m-img-herdr", createdAt: now },
    ],
  });

  // T3-linked delivery message shows "复制" and "跳转", and jumps to T3 desktop link.
  await app.hover("id:message-content-m-t3");
  await app.waitFor("id:message-more-m-t3");
  await app.press("id:message-more-m-t3");
  expect(app.menu()?.map((item) => item.label)).toEqual(["复制", "跳转"]);
  await app.chooseMenuItem("跳转");
  await app.waitUntil(() => app.openedUrls().length === 1);
  expect(app.openedUrls()[0]).toBe("t3code://threads/env-msg/mcp%3Athread-msg");

  // Image-only message with linked Herdr work shows only "跳转".
  await app.hover("id:message-content-m-img-herdr");
  await app.waitFor("id:message-more-m-img-herdr");
  await app.press("id:message-more-m-img-herdr");
  expect(app.menu()?.map((item) => item.label)).toEqual(["跳转"]);

  // Text + Herdr message shows both "复制" and "跳转", copies text, and jumps to Herdr pane.
  await app.hover("id:message-content-m-herdr");
  await app.waitFor("id:message-more-m-herdr");
  await app.press("id:message-more-m-herdr");
  expect(app.menu()?.map((item) => item.label)).toEqual(["复制", "跳转"]);
  await app.chooseMenuItem("复制");
  expect(app.clipboard()).toBe("Herdr 执行进展");

  await app.press("id:message-more-m-herdr");
  await app.chooseMenuItem("跳转");
  await app.waitFor("id:herdr-pane >> text:消息关联 Herdr 会话");
  expect(app.shows("id:feedback-error")).toBe(false);
});
