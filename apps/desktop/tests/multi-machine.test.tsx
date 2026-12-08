import { expect, open, test } from "nsh/test";
import { emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Bot, Snapshot } from "../../../packages/agent/src/protocol";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;
const commands = (app: { storage(): Record<string, string> }): Record<string, unknown>[] =>
  JSON.parse(app.storage().commands ?? "[]");

test("computer settings renders login form cleanly, preserves connected folders, and manages bound devices", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { computerPage: true } } });
  await app.waitFor("id:account-login-form");
  expect(app.shows("id:connected-folder-input")).toBe(true);
  expect(app.shows("id:connected-folder-add")).toBe(true);

  await app.type("id:coord-url-input", "https://sync.example.com");
  await app.type("id:account-email-input", "owner@example.com");
  await app.type("id:account-password-input", "strong-pass-123");
  await app.type("id:device-label-input", "我的办公机");
  await app.press("id:account-login-submit");

  await app.waitFor("id:account-logout");
  expect(commands(app).find((c) => c.type === "account.login")).toMatchObject({
    coordinatorUrl: "https://sync.example.com",
    email: "owner@example.com",
    deviceLabel: "我的办公机",
  });

  await app.waitFor("id:host-rename-host-local");
  await app.press("id:host-rename-host-local");
  await app.waitFor("id:host-rename-bar");
  await app.clear("id:host-rename-input");
  await app.type("id:host-rename-input", "改名后的办公机");
  await app.press("id:host-rename-save");

  await app.waitFor("text:改名后的办公机（这台电脑）");
  expect(commands(app).find((c) => c.type === "host.rename")).toMatchObject({
    hostId: "host-local",
    label: "改名后的办公机",
  });
});

test("sidebar host icons identify remote Bots and reveal device names on hover", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { multiMachine: true } } });
  const remoteIcon = "id:bot-name-remote-b >> id:bot-host-remote-b";
  await app.waitFor(remoteIcon);
  expect(app.shows("id:bot-remote-b >> label:所属电脑：便携电脑 B")).toBe(true);
  expect(app.shows("id:bot-host-remote-offline")).toBe(true);
  expect(app.shows("id:bot-host-xiaocai")).toBe(false);
  expect(app.shows("id:bot-host-other")).toBe(false);
  expect(app.shows("text:办公电脑 A")).toBe(false);
  expect(app.shows("text:便携电脑 B")).toBe(false);
  expect(app.shows("text:家里台式机 C")).toBe(false);

  await app.hover(remoteIcon);
  await app.waitFor("text:便携电脑 B");
  await app.host.send("refresh-snapshot");
  expect(app.shows("text:便携电脑 B")).toBe(true);
  await app.press(remoteIcon);
  await app.waitFor("id:bot-pill >> text:远端助手 B");
  await app.hover("id:bot-other");
  await app.waitFor("text:便携电脑 B", { state: "gone" });
  expect(app.shows("text:办公电脑 A")).toBe(false);

  await app.hover("id:bot-host-remote-offline");
  await app.waitFor("text:家里台式机 C");
  await app.rightClick("id:bot-host-remote-offline");
  expect(app.shows("id:bot-pill >> text:远端助手 B")).toBe(true);
  await app.chooseMenuItem("置顶");
  await app.waitFor("id:sidebar-pinned-zone >> id:bot-host-remote-offline");
  await app.hover("id:bot-host-remote-offline");
  await app.waitFor("text:家里台式机 C");
  await app.rightClick("id:bot-host-remote-offline");
  await app.chooseMenuItem("从侧边栏隐藏");
  await app.press("id:sidebar-hidden-toggle");
  await app.hover("id:bot-host-remote-offline");
  await app.waitFor("text:家里台式机 C");
  await app.press("id:bot-host-remote-offline");
  await app.waitFor("id:bot-pill >> text:离线助手 C");
});

test("the same sidebar Bot changes its marker with the viewing host even when device names match", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { manualSync: true } } });
  const bot: Bot = {
    id: "shared", name: "小助手", threadId: "dm:shared", shape: "flower", color: "#9EC5A7",
    modelConfigId: "default", instructions: "", folders: [], workspace: "/tmp/shared", homeHostId: "a",
  };
  const hosts = ["a", "b"].map(hostId => ({ hostId, label: "linux" }));
  const viewFrom = (hostId: string, directory = hosts) => app.host.send("agent", {
    type: "snapshot", snapshot: {
      ...emptySnapshot(), bots: [bot], account: { loggedIn: true, connected: true }, localHost: { hostId, label: "linux", platform: "linux" },
      hosts: directory.map(host => ({
        ...host, self: host.hostId === hostId, transport: host.hostId === hostId ? "local" : "relay",
        platform: "linux", online: true, lastSeenAt: 1, botCount: host.hostId === bot.homeHostId ? 1 : 0,
      })),
    } satisfies Snapshot,
  });
  await app.waitFor("id:bot-xiaocai");
  await viewFrom("a");
  await app.waitFor("id:bot-shared");
  expect(app.shows("id:bot-host-shared")).toBe(false);
  expect(app.shows("text:linux")).toBe(false);
  await viewFrom("b");
  await app.hover("id:bot-host-shared");
  await app.waitFor("text:linux");
  await viewFrom("b", hosts.map(host => host.hostId === "a" ? { ...host, label: "书房工作站" } : host));
  await app.waitFor("text:书房工作站");
  await viewFrom("b", []);
  await app.waitFor("text:远端电脑");
  expect(app.shows("text:linux")).toBe(false);
  await viewFrom("a");
  await app.waitFor("id:bot-host-shared", { state: "gone" });
  expect(app.shows("text:远端电脑")).toBe(false);
});

test("bound device toggles only its remote rows and survives a background refresh", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { multiMachine: true } } });
  await app.waitFor("id:bot-remote-b");
  await app.rightClick("id:bot-xiaocai");
  expect(app.menu()?.some(m => /迁移|升级/.test(m.label))).toBe(false);
  await app.chooseMenuItem("复制对话 ID");
  await app.press("id:sidebar-account");
  await app.press("id:settings-computer");
  expect(app.shows("id:host-revoke-host-b")).toBe(false);
  expect(app.shows("id:host-show-host-local")).toBe(false);
  await app.press("id:host-show-host-b");
  await app.host.send("refresh-snapshot");
  await app.press("label:关闭设置");
  await app.waitFor("id:bot-remote-b", { state: "gone" });
  expect(app.shows("id:bot-xiaocai")).toBe(true);
  expect(app.shows("id:bot-remote-offline")).toBe(true);
  const reopened = await open("../FixtureApp.tsx", { ...desktop, storage: app.storage(), host: { params: { multiMachine: true } } });
  await reopened.waitFor("id:bot-remote-offline");
  expect(reopened.shows("id:bot-remote-b")).toBe(false);
  await app.press("id:sidebar-account");
  await app.press("id:settings-computer");
  await app.press("id:host-show-host-b");
  await app.press("label:关闭设置");
  await app.waitFor("id:bot-remote-b");
});

test("returning to a remote chat retains older history for an overlapping recent window", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { multiMachine: true, remoteHistory: true } } });
  await app.waitFor("id:bot-remote-b");
  await app.press("id:bot-remote-b");
  await app.waitFor("id:message-rb-m1");
  await app.press("id:chat-load-more");
  await app.waitFor("id:message-rb-old");
  await app.press("id:bot-xiaocai");
  await app.press("id:bot-remote-b");
  await app.waitFor("id:message-rb-old");
  expect(app.shows("id:message-rb-m1")).toBe(true);
  expect(commands(app).filter(c => c.type === "message.history" && c.threadId === "dm:remote-b" && !c.beforeMessageId)).toHaveLength(2);
});

test("retrying a failed recent read reopens the subscription even with a cached pagination cursor", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { multiMachine: true } } });
  await app.waitFor("id:bot-remote-b");
  await app.host.send("fail-history-next");
  await app.press("id:bot-remote-b");
  await app.waitFor("id:chat-history-error");
  await app.press("id:chat-load-more");
  await app.waitFor("id:chat-history-error", { state: "gone" });
  const reads = commands(app).filter((c) => c.type === "message.history" && c.threadId === "dm:remote-b");
  expect(reads).toHaveLength(2);
  expect(reads.map((c) => c.beforeMessageId ?? null)).toEqual([null, null]);
});

test("computer settings and readonly banner reflect relay reconnecting, pending directory, and keep rename draft across refresh", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { manualSync: true } } });
  await app.waitFor("id:bot-xiaocai");
  const baseBot: Bot = {
    id: "remote-b",
    name: "远端助手 B",
    threadId: "dm:remote-b",
    shape: "flower",
    color: "#9EC5A7",
    modelConfigId: "default",
    instructions: "",
    folders: [],
    workspace: "/tmp/remote-b",
    homeHostId: "host-b",
    ownerEpoch: 2,
    migratable: true,
    placement: "active",
    ownershipStatus: "remote_offline",
  };
  await app.host.send("agent", {
    type: "snapshot",
    snapshot: {
      ...emptySnapshot(),
      localHost: { hostId: "host-local", label: "办公电脑 A", platform: "linux" },
      account: { loggedIn: true, coordinatorUrl: "https://sync.example.com", email: "owner@example.com", accountId: "acc-1", connected: false, reconnecting: true },
      hosts: [
        { hostId: "host-local", label: "办公电脑 A", platform: "linux", online: true, transport: "local", lastSeenAt: 1, self: true, botCount: 1 },
        { hostId: "host-b", label: "便携电脑 B", platform: "linux", online: false, transport: "relay", lastSeenAt: 1, self: false, botCount: 1 },
      ],
      bots: [baseBot],
    } satisfies Snapshot,
  });
  await app.press("id:bot-remote-b");
  await app.waitFor("id:bot-readonly-banner >> text:本机正在自动重连协调服务，暂时只能查看已同步记录");
  expect(app.shows("id:chat-load-more")).toBe(false);

  await app.press("id:sidebar-account");
  await app.press("id:settings-computer");
  await app.waitFor("text:https://sync.example.com · 正在自动重连协调服务");
  await app.waitFor("text:linux · 等待中继重连 · 1 个 Bot");

  await app.press("id:host-rename-host-b");
  await app.waitFor("id:host-rename-bar");
  await app.clear("id:host-rename-input");
  await app.type("id:host-rename-input", "新名字草稿");

  await app.host.send("agent", {
    type: "snapshot",
    snapshot: {
      ...emptySnapshot(),
      localHost: { hostId: "host-local", label: "办公电脑 A", platform: "linux" },
      account: { loggedIn: true, coordinatorUrl: "https://sync.example.com", email: "owner@example.com", accountId: "acc-1", connected: true },
      hosts: [
        { hostId: "host-local", label: "办公电脑 A", platform: "linux", online: true, transport: "local", lastSeenAt: 1, self: true, botCount: 1 },
        { hostId: "host-b", label: "便携电脑 B", platform: "linux", online: true, transport: "relay", lastSeenAt: 2, self: false, botCount: 1, snapshotPending: true },
      ],
      bots: [{ ...baseBot, ownershipStatus: "remote_online" }],
    } satisfies Snapshot,
  });
  await app.waitFor("text:https://sync.example.com · 中继已连接");
  await app.waitFor("text:linux · 在线 · 正在同步 Bot 目录");
  expect(app.value("id:host-rename-input")).toBe("新名字草稿");
});

test("offline remote and offline_unverified bots lock composer, expose reverify, and display detached folders", async () => {
  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    host: { params: { multiMachine: true, unverifiedBot: true, detachedFolders: true, botConfiguration: true } },
  });
  await app.waitFor("id:bot-readonly-banner");
  expect(app.shows("id:bot-reverify")).toBe(true);
  expect(app.shows("id:bot-detached-folders")).toBe(true);
  expect(app.shows("id:bot-detached-folders >> text:/old-work/")).toBe(true);

  // Trying to send while locked is disabled and does not emit message.send.
  let sendDisabled = false;
  try {
    await app.press("id:composer-send");
  } catch {
    sendDisabled = true;
  }
  expect(sendDisabled).toBe(true);
  expect(commands(app).filter((c) => c.type === "message.send")).toHaveLength(0);

  // Clicking reverify sends bot.reverify and unlocks local bot.
  await app.press("id:bot-reverify");
  await app.waitFor("id:bot-readonly-banner", { state: "gone" });
  expect(commands(app).find((c) => c.type === "bot.reverify")).toMatchObject({ botId: "xiaocai" });

  // Switching to offline remote bot keeps composer locked without reverify button for remote host.
  await app.press("id:bot-remote-offline");
  await app.waitFor("id:bot-readonly-banner");
  expect(app.shows("id:bot-readonly-banner >> text:所属电脑当前离线，仅可只读查看已同步记录")).toBe(true);
});

test("logged-out sidebar right-click menu remains unchanged without migration entry", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:bot-other");
  await app.rightClick("id:bot-other");
  expect(app.menu()?.map((m) => m.label)).toEqual([
    "置顶",
    "标为未读",
    "消息免打扰",
    "重命名 Bot",
    "设为主管",
    "组建/管理团队",
    "复制对话 ID",
    "从侧边栏隐藏",
    "删除",
  ]);
});

test("sidebar renders remote bot previews without loaded messages, updates on snapshot and thread delta, and preserves local previews", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { manualSync: true } } });
  await app.waitFor("id:bot-xiaocai");

  const baseBot = {
    shape: "flower",
    color: "#9EC5A7",
    modelConfigId: "default",
    instructions: "",
    folders: [] as string[],
    pinned: false,
  };
  const localChat: Bot = {
    ...baseBot,
    id: "local-chat",
    threadId: "dm:local-chat",
    name: "本机对话",
    workspace: "/tmp/local-chat",
    homeHostId: "host-local",
    createdAt: 500,
  };
  const localEmpty: Bot = {
    ...baseBot,
    id: "local-empty",
    threadId: "dm:local-empty",
    name: "本机空闲",
    workspace: "/tmp/local-empty",
    homeHostId: "host-local",
    createdAt: 400,
  };
  const remotePreview: Bot = {
    ...baseBot,
    id: "remote-preview",
    threadId: "dm:remote-preview",
    name: "远端预览",
    workspace: "/tmp/remote-preview",
    homeHostId: "host-b",
    ownershipStatus: "remote_online",
    createdAt: 300,
    lastReplyAt: 100,
    preview: { text: "远端同步的预览", time: 100 },
  };
  const remoteEmpty: Bot = {
    ...baseBot,
    id: "remote-empty",
    threadId: "dm:remote-empty",
    name: "远端空闲",
    workspace: "/tmp/remote-empty",
    homeHostId: "host-b",
    ownershipStatus: "remote_online",
    createdAt: 200,
  };
  const remoteCached: Bot = {
    ...baseBot,
    id: "remote-cached",
    threadId: "dm:remote-cached",
    name: "远端缓存",
    workspace: "/tmp/remote-cached",
    homeHostId: "host-b",
    ownershipStatus: "remote_online",
    createdAt: 100,
    lastReplyAt: 100,
  };
  const hosts: Snapshot["hosts"] = [
    { hostId: "host-local", label: "办公电脑 A", platform: "linux", online: true, transport: "local", lastSeenAt: 1, self: true, botCount: 2 },
    { hostId: "host-b", label: "便携电脑 B", platform: "linux", online: true, transport: "relay", lastSeenAt: 1, self: false, botCount: 3 },
  ];
  const baseSnapshot: Snapshot = {
    ...emptySnapshot(),
    localHost: { hostId: "host-local", label: "办公电脑 A", platform: "linux" },
    account: { loggedIn: true, coordinatorUrl: "https://sync.example.com", email: "owner@example.com", accountId: "acc-1", connected: true },
    hosts,
    bots: [localChat, localEmpty, remotePreview, remoteEmpty, remoteCached],
    messages: [
      { id: "lc-1", threadId: "dm:local-chat", author: { kind: "bot", id: "local-chat" }, kind: "text", text: "本机最后一条消息", createdAt: 100, requestId: "req-lc-1" },
      { id: "rc-1", threadId: "dm:remote-cached", author: { kind: "bot", id: "remote-cached" }, kind: "text", text: "内存缓存的旧消息", createdAt: 100, requestId: "req-rc-1" },
    ],
  };

  await app.host.send("agent", { type: "snapshot", snapshot: baseSnapshot });
  await app.waitFor("id:bot-remote-cached");

  expect(app.shows("id:bot-remote-preview >> text:远端同步的预览")).toBe(true);
  expect(app.shows("id:bot-remote-preview >> text:打个招呼，或交代一件事")).toBe(false);
  expect(app.shows("id:bot-remote-empty >> text:打个招呼，或交代一件事")).toBe(true);
  expect(app.shows("id:bot-remote-cached >> text:内存缓存的旧消息")).toBe(true);
  expect(app.shows("id:bot-local-chat >> text:本机最后一条消息")).toBe(true);
  expect(app.shows("id:bot-local-empty >> text:打个招呼，或交代一件事")).toBe(true);

  await app.host.send("agent", {
    type: "snapshot",
    snapshot: {
      ...baseSnapshot,
      bots: baseSnapshot.bots.map((b) =>
        b.id === "remote-preview"
          ? { ...b, preview: { text: "远端刚发的用户消息", time: 150 } }
          : b.id === "remote-cached"
            ? { ...b, preview: { text: "目录推送的更新预览", time: 200 } }
            : b),
    } satisfies Snapshot,
  });
  await app.waitFor("id:bot-remote-preview >> text:远端刚发的用户消息");
  expect(app.shows("id:bot-remote-preview >> text:远端同步的预览")).toBe(false);
  await app.waitFor("id:bot-remote-cached >> text:目录推送的更新预览");
  expect(app.shows("id:bot-remote-cached >> text:内存缓存的旧消息")).toBe(false);

  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:remote-cached",
    messages: [
      { id: "rc-2", threadId: "dm:remote-cached", author: { kind: "bot", id: "remote-cached" }, kind: "text", text: "实时推送的最新消息", createdAt: 300, requestId: "req-rc-2" },
    ],
    typing: false,
  });
  await app.waitFor("id:bot-remote-cached >> text:实时推送的最新消息");
  expect(app.shows("id:bot-remote-cached >> text:目录推送的更新预览")).toBe(false);
});

test("sidebar syncs unread dot from owner readAt and markedUnread for remote bots and emits bot.read", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { manualSync: true } } });
  await app.waitFor("id:bot-xiaocai");

  const baseBot = {
    shape: "flower",
    color: "#9EC5A7",
    modelConfigId: "default",
    instructions: "",
    folders: [] as string[],
    pinned: false,
  };
  const hosts: Snapshot["hosts"] = [
    { hostId: "host-local", label: "Mac", platform: "macos", online: true, transport: "local", lastSeenAt: 1, self: true, botCount: 1 },
    { hostId: "host-b", label: "Linux", platform: "linux", online: true, transport: "relay", lastSeenAt: 1, self: false, botCount: 1 },
  ];
  const makeSnapshot = (remoteFields: Partial<Bot>): Snapshot => ({
    ...emptySnapshot(),
    localHost: { hostId: "host-local", label: "Mac", platform: "macos" },
    account: { loggedIn: true, coordinatorUrl: "https://sync.example.com", email: "owner@example.com", accountId: "acc-1", connected: true },
    hosts,
    bots: [
      { ...baseBot, id: "local-bot", threadId: "dm:local-bot", name: "本机助手", pinned: true, workspace: "/tmp/local", homeHostId: "host-local", readAt: 0 },
      {
        ...baseBot,
        id: "remote-sync",
        threadId: "dm:remote-sync",
        name: "远端同步助手",
        workspace: "/tmp/remote-sync",
        homeHostId: "host-b",
        ownershipStatus: "remote_online",
        lastReplyAt: 200,
        readAt: 100,
        ...remoteFields,
      },
    ],
  });

  // Remote bot has unread reply (lastReplyAt 200 > readAt 100) without loaded messages.
  await app.host.send("agent", { type: "snapshot", snapshot: makeSnapshot({}) });
  await app.waitFor("id:unread-remote-sync");

  // Another device reads it -> owner readAt advances to 200 -> desktop clears dot immediately.
  await app.host.send("agent", { type: "snapshot", snapshot: makeSnapshot({ readAt: 200 }) });
  await app.waitUntil(() => !app.shows("id:unread-remote-sync"));

  // Another device manually marks unread -> desktop shows dot.
  await app.host.send("agent", { type: "snapshot", snapshot: makeSnapshot({ readAt: 200, markedUnread: true }) });
  await app.waitFor("id:unread-remote-sync");

  // Clicking the remote bot clears the dot and sends bot.read to the owner.
  await app.press("id:bot-remote-sync");
  await app.waitUntil(() => !app.shows("id:unread-remote-sync"));
  expect(commands(app).some((c) => c.type === "bot.read" && c.botId === "remote-sync" && c.readAt === 200 && c.markedUnread === false)).toBe(true);

  // Marking unread from context menu shows dot and sends bot.read(markedUnread: true).
  await app.rightClick("id:bot-remote-sync");
  await app.chooseMenuItem("标为未读");
  await app.waitFor("id:unread-remote-sync");
  expect(commands(app).some((c) => c.type === "bot.read" && c.botId === "remote-sync" && c.markedUnread === true)).toBe(true);
});
