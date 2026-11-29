import { expect, open, test } from "nsh/test";
import { emptySnapshot } from "../../../packages/agent/src/defaults";
import type { Bot, Message, Snapshot } from "../../../packages/agent/src/protocol";

const makeBot = (id: string, fields: Partial<Bot> = {}): Bot => ({
  id, name: id, threadId: "dm:" + id, color: "#9EC5A7", shape: "flower",
  instructions: "", modelConfigId: "default", workspace: "", folders: [], ...fields,
});

for (const platform of ["linux", "macos"] as const) {
  test(`sidebar preserves pin order and directory ties for older Bots across message windows (${platform})`, async () => {
    const app = await open("../FixtureApp.tsx", { platform, width: 1280, height: 800, host: { params: { manualSync: true } } });
    await app.waitFor("id:bot-xiaocai");
    const directory = [
      makeBot("later-pin", { pinned: true, pinnedAt: 20 }),
      makeBot("first-pin", { pinned: true, pinnedAt: 10 }),
      makeBot("z", { createdAt: 5 }),
      makeBot("a", { createdAt: 5 }),
      makeBot("legacy-z"),
      makeBot("legacy-a"),
      makeBot("hidden-z", { hidden: true }),
      makeBot("hidden-a", { hidden: true }),
    ];
    const refresh = (messages: Message[]) => app.host.send("agent", {
      type: "snapshot", snapshot: { ...emptySnapshot(), bots: directory, messages },
    });
    const history = (id: string): Message => ({
      id: "latest-" + id, threadId: "dm:" + id, author: { kind: "bot", id }, kind: "text",
      text: "从历史读取 " + id, createdAt: 100, requestId: "read-" + id,
    });
    const checkOrder = () => {
      const labels = app.texts();
      const names = directory.map(b => b.name);
      expect([...new Set(labels.filter(label => names.includes(label)))]).toEqual([
        "first-pin", "later-pin", "z", "a", "legacy-z", "legacy-a", "hidden-z", "hidden-a",
      ]);
    };
    await refresh([]);
    await app.press("id:sidebar-hidden-toggle");
    checkOrder();
    await refresh([history("legacy-a"), history("hidden-a")]);
    await app.waitFor("id:bot-legacy-a >> text:从历史读取 legacy-a");
    checkOrder();
    await refresh([history("a")]);
    await app.waitFor("id:bot-a >> text:从历史读取 a");
    checkOrder();
  });

  test(`selecting a remote Linux Bot keeps order while only an owner reply moves it first (${platform})`, async () => {
    const app = await open("../FixtureApp.tsx", { platform, width: 1280, height: 800, host: { params: { manualSync: true } } });
    await app.waitFor("id:bot-xiaocai");
    const hosts: NonNullable<Snapshot["hosts"]> = [
      { hostId: "mac-host", label: "Mac", platform: "macos", online: true, transport: "local", lastSeenAt: 1, self: true, botCount: 0 },
      { hostId: "linux-host", label: "Linux", platform: "linux", online: true, transport: "relay", lastSeenAt: 1, self: false, botCount: 6 },
    ];
    const remoteFields: Partial<Bot> = { homeHostId: "linux-host", ownershipStatus: "remote_online", ownerEpoch: 1, migratable: true };
    const directory = [
      makeBot("pin-late", { ...remoteFields, pinned: true, pinnedAt: 20 }),
      makeBot("pin-early", { ...remoteFields, pinned: true, pinnedAt: 10 }),
      makeBot("newest", { ...remoteFields, createdAt: 30 }),
      makeBot("middle", { ...remoteFields, createdAt: 20 }),
      makeBot("quiet", { ...remoteFields, createdAt: 10, lastReplyAt: 15 }),
      makeBot("legacy", { ...remoteFields }),
    ];
    const names = directory.map(b => b.name);
    const order = () => [...new Set(app.texts().filter(label => names.includes(label)))];
    const sendSnap = (bots: Bot[], messages: Message[]) => app.host.send("agent", {
      type: "snapshot",
      snapshot: {
        ...emptySnapshot(),
        localHost: { hostId: "mac-host", label: "Mac", platform: "macos" },
        account: { loggedIn: true, connected: true },
        hosts,
        bots,
        messages,
      },
    });
    const reply = (id: string, createdAt: number, lastReplyAt?: number) => app.host.send("agent", {
      type: "thread.delta", threadId: "dm:" + id, typing: false,
      messages: [{ id: `reply-${id}-${createdAt}`, threadId: "dm:" + id, author: { kind: "bot", id }, kind: "text",
        text: `回复 ${id} ${createdAt}`, createdAt, requestId: `assistant:${id}:${createdAt}` }],
      ...(lastReplyAt === undefined ? {} : { lastReplyAt }),
    });

    await sendSnap(directory, []);
    await app.waitFor("id:bot-newest");
    expect(order()).toEqual(["pin-early", "pin-late", "newest", "middle", "quiet", "legacy"]);

    // Clicking a remote Linux Bot and loading its recent history window never moves it up.
    await app.press("id:bot-quiet");
    await app.waitFor("id:bot-pill >> text:quiet");
    await sendSnap(directory, [
      { id: "hist-quiet", threadId: "dm:quiet", author: { kind: "bot", id: "quiet" }, kind: "text", text: "远端历史记录", createdAt: 500, requestId: "hist-quiet" },
    ]);
    await app.waitFor("id:bot-quiet >> text:远端历史记录");
    expect(order()).toEqual(["pin-early", "pin-late", "newest", "middle", "quiet", "legacy"]);

    // Sending a user message alone keeps sidebar order unchanged.
    await app.host.send("agent", {
      type: "thread.delta", threadId: "dm:quiet", typing: true,
      messages: [{ id: "user-quiet", threadId: "dm:quiet", author: { kind: "person", id: "me" }, kind: "text", text: "用户发出的消息", createdAt: 600, requestId: "u-quiet" }],
      lastReplyAt: 15,
    });
    await app.waitFor("id:bot-quiet >> text:用户发出的消息");
    expect(order()).toEqual(["pin-early", "pin-late", "newest", "middle", "quiet", "legacy"]);

    await app.press("id:bot-middle");
    await app.waitFor("text:给 middle 发消息");
    await app.type("id:composer-input", "middle 的草稿");

    // An older owner sends no reply time, and a replayed reply carries the time already known.
    await reply("legacy", 700);
    await app.waitFor("id:bot-legacy >> text:回复 legacy 700");
    await reply("quiet", 15, 15);
    await app.waitFor("id:bot-quiet >> text:回复 quiet 15");
    expect(order()).toEqual(["pin-early", "pin-late", "newest", "middle", "quiet", "legacy"]);

    // A genuine new reply from the remote Bot moves it first in unpinned, preserving current chat & draft focus.
    await reply("quiet", 800, 800);
    await app.waitFor("id:bot-quiet >> text:回复 quiet 800");
    expect(order()).toEqual(["pin-early", "pin-late", "quiet", "newest", "middle", "legacy"]);
    await app.keyboard.press("x");
    expect(app.shows("id:bot-pill >> text:middle")).toBe(true);
    expect(app.value("id:composer-input")).toBe("middle 的草稿x");

    // A reply to a pinned Bot keeps the manual pin order.
    await reply("pin-late", 900, 900);
    await reply("newest", 1);
    await app.waitFor("id:bot-newest >> text:回复 newest 1");
    expect(order()).toEqual(["pin-early", "pin-late", "quiet", "newest", "middle", "legacy"]);

    // A directory refresh with history messages only restates the owner's times.
    const refreshed = directory.map(b => b.id === "quiet" ? { ...b, lastReplyAt: 800 } : b.id === "pin-late" ? { ...b, lastReplyAt: 900 } : b);
    await sendSnap(refreshed, [
      { id: "old-newest", threadId: "dm:newest", author: { kind: "bot", id: "newest" }, kind: "text", text: "旧历史", createdAt: 1000, requestId: "old" },
      { id: "old-middle", threadId: "dm:middle", author: { kind: "bot", id: "middle" }, kind: "text", text: "旧历史", createdAt: 1100, requestId: "old-m" },
    ]);
    await app.waitFor("id:bot-newest >> text:旧历史");
    expect(order()).toEqual(["pin-early", "pin-late", "quiet", "newest", "middle", "legacy"]);
    await app.keyboard.press("y");
    expect(app.value("id:composer-input")).toBe("middle 的草稿xy");
  });
}
