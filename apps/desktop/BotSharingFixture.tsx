import { createHash } from "crypto";
import { host, mount, Storage, View } from "nsh";
import { emptySnapshot } from "../../packages/agent/src/defaults";
import type { Attention, Bot, EventPayload, HostMessage, Message, MessageAuthor, PanelResult, PanelTopic, ShareGrant, Snapshot } from "../../packages/agent/src/protocol";
import { decodeHostMessage } from "../../packages/agent/src/wire";
import { AppShell } from "./ui/AppShell";
import { Button } from "./ui/components";
import { CreateBotDialog } from "./ui/features/create-bot/CreateBotDialog";
import { setAgentTransport } from "./ui/services/agent";
import { connectAgent, respond, runtime } from "./ui/state/runtime";
import { openModal } from "./ui/state/ui";

const localHost = { hostId: "local-host", label: "本机", platform: "linux" };
const owner: Bot = { id: "xiaocai", threadId: "dm:xiaocai", name: "小菜", shape: "flower", color: "#14B3A0",
  homeHostId: localHost.hostId, instructions: "", folders: [], workspace: "", modelConfigId: "default" };
const grant: ShareGrant = { grantId: "fixture", ownerAccountId: "owner", guestAccountId: "guest",
  ownerName: "林夏", guestName: "周屿", botId: "test", botName: "小器", scope: "chat", createdAt: 1 };
const peerPrefix = "peer/share%3Afixture/";
const guest: Bot = { ...owner, id: peerPrefix + "test", threadId: peerPrefix + "dm:test", name: grant.botName,
  shape: "octopus", color: "#905afa", avatarExpression: "curious", avatarMaterial: "sticker",
  homeHostId: "share:fixture", ownershipStatus: "remote_online", runningWorkCount: 1, doneWorkCount: 0, recentDoneWorkIds: [],
  share: { role: "guest", grantId: grant.grantId, ownerAccountId: grant.ownerAccountId, ownerName: grant.ownerName, hostLabel: "工作室电脑" } };
const remote: Bot = { ...owner, id: "remote", threadId: "dm:remote", name: "异地 Bot", homeHostId: "other-host", ownershipStatus: "remote_online" };
const personMessage = (id: string, author: MessageAuthor, bot: Bot, text: string): Message => ({
  id, threadId: bot.threadId, kind: "text", text, author, requestId: id, createdAt: 1,
});
const sharedCard: Attention = {
  id: peerPrefix + "own", threadId: guest.threadId, botId: guest.id,
  kind: "approval", state: "open", question: "确认我发起的事项", options: ["批准", "拒绝"],
  createdAt: 2, viewerMayAnswer: true, requestedBy: "acct:guest", requestedByName: "周屿",
};
const ownerRuleCard: Attention = {
  id: peerPrefix + "owner-rule", threadId: guest.threadId, botId: guest.id,
  kind: "rule", state: "open", question: "确认新规矩：代码任务交给后端", options: ["确认", "取消"],
  createdAt: 2.5, viewerMayAnswer: true, requestedBy: "me", requestedByName: "林夏",
};
const foreignCard: Attention = {
  id: peerPrefix + "foreign", threadId: guest.threadId, botId: guest.id,
  kind: "approval", state: "open", question: "其他人的私有问题", options: ["批准", "拒绝"],
  createdAt: 2, requestedBy: "acct:other", requestedByName: "其他人",
};
const waiting: NonNullable<Snapshot["attentionPlaceholders"]>[number] = { id: peerPrefix + "waiting", kind: "approval", state: "open", requestedByName: "林夏" };
const guestMessages: Snapshot["messages"] = [
  personMessage("other-person", { kind: "person", id: "me", name: "林夏" }, guest, "分享前的消息"),
  personMessage("viewer-person", { kind: "person", id: "acct:guest", name: "周屿" }, guest, "我从受邀端发的消息"),
  ...[waiting.id, peerPrefix + "confirmed", peerPrefix + "rejected"].map((id, index): Message => ({
    id: id + "-msg", threadId: guest.threadId, requestId: id, kind: "ask", text: "",
    author: { kind: "bot", id: guest.id }, attentionId: id, createdAt: 3 + index,
  })),
];
const localMessages = [personMessage("own-old", { kind: "person", id: "me" }, owner, "我从本机发的消息"),
  personMessage("guest-attributed", { kind: "person", id: "acct:guest", name: "周屿" }, owner, "周屿从受邀端发的消息")];
const activeWork = { id: "owner-work", kind: "work", title: "所有者事项", state: "进行中" } as const;
const panels: Partial<Record<PanelTopic, Omit<PanelResult, "version">>> = {
  activity: { rows: [activeWork] }, running: { rows: [activeWork] },
  done: { rows: [{ ...activeWork, state: "完成" }] },
  work: { sections: [{ title: "进展", rows: ["已核对两条"] }] },
  library: { rows: [{ id: "owner-memory", kind: "memory", title: "登记顺序" }] },
  memory: { sections: [{ title: "记住的事", rows: ["按到场顺序登记"] }] },
  configuration: { sections: [{ title: "人设与工作要求", rows: ["先核对再归档"] }] },
};
const fixtureSnapshot: Snapshot = {
  ...emptySnapshot(), localHost, bots: [owner, remote, ...(host.params.importOnly ? [] : [guest])],
  messages: [...localMessages, ...(host.params.importOnly ? [] : guestMessages)],
  attentions: host.params.importOnly ? [] : [sharedCard, ownerRuleCard, foreignCard],
  attentionPlaceholders: [waiting, { ...waiting, id: peerPrefix + "confirmed", state: "resolved", resolution: "confirmed" },
    { ...waiting, id: peerPrefix + "rejected", state: "resolved", resolution: "rejected" }],
  hosts: [{ ...localHost, self: true, online: true, transport: "local", botCount: 1, lastSeenAt: 0, ...(host.params.oldHost ? {} : { shareVersion: 1 }) }],
  ...(host.params.signedOut ? {} : { account: { accountId: "guest", email: "周屿@fixture.test", loggedIn: true, connected: true } }),
};
let current = fixtureSnapshot;
let seq = 0;
const commands: HostMessage[] = [];
const lines: string[] = [];
let reader: ((line: string) => void) | undefined;
function send(event: EventPayload) {
  const line = JSON.stringify({ ...event, seq: ++seq });
  if (reader) { const deliver = reader; reader = undefined; deliver(line); }
  else lines.push(line);
}
const refresh = () => send({ type: "snapshot", snapshot: current });
function revoke(revokedBy: "owner" | "guest", requestId?: string) {
  current = { ...current, bots: current.bots.filter(b => b.id !== guest.id), messages: localMessages, attentions: [], attentionPlaceholders: [] };
  send({ type: "share.revoked", botId: guest.id, threadId: guest.threadId, grant: { ...grant, revokedBy, revokedAt: 100 },
    ...(requestId ? { requestId } : {}), ...(revokedBy === "owner" ? { message: "林夏 已停止分享「小器」" } : {}) });
  refresh();
}
setAgentTransport({
  start() {},
  next: () => Promise.resolve(lines.shift() ?? new Promise<string>(resolve => { reader = resolve; })),
  send(line) {
    const command = decodeHostMessage(JSON.parse(line));
    const { requestId } = command;
    commands.push(command);
    void Storage.setItem("commands", JSON.stringify(commands));
    switch (command.type) {
      case "sync": refresh(); return;
      case "share.inspect":
        if (command.link !== "valid") {
          setTimeout(() => send({ type: "error", requestId, code: command.link, message: "分享链接检查失败" }), host.params.stale ? 900 : 0);
          return;
        }
        send({ type: "share.inspected", requestId, preview: { ownerAccountId: grant.ownerAccountId,
          card: {
            botId: grant.botId,
            name: grant.botName,
            shape: guest.shape,
            color: guest.color,
            ...(guest.avatarExpression ? { avatarExpression: guest.avatarExpression } : {}),
            ...(guest.avatarMaterial ? { avatarMaterial: guest.avatarMaterial } : {}),
            ownerName: grant.ownerName,
            hostLabel: "工作室电脑",
          },
          online: true, remainingSeconds: 300, expiresAt: Date.now() + 300000 } });
        break;
      case "share.list": send({ type: "share.listed", requestId, owned: [], received: [] }); break;
      case "share.create":
        send({ type: "error", requestId, code: "SHARE_OWNER_UPDATE_REQUIRED", message: "更新设备", deviceNames: ["旧电脑", "旧手机"] });
        return;
      case "share.redeem":
        if (host.params.redeemError) {
          send({ type: "error", requestId, code: "SHARE_INVITE_USED", message: "已被使用" });
          return;
        }
        send({ type: "share.redeemed", requestId, grant, botId: guest.id, existing: false });
        current = { ...fixtureSnapshot, bots: [owner, remote, guest], messages: [...localMessages, ...guestMessages] };
        refresh();
        break;
      case "share.revoke": revoke("guest", requestId); break;
      case "message.history":
        send({ type: "message.history.loaded", requestId, threadId: command.threadId,
          messages: current.messages.filter(message => message.threadId === command.threadId), hasMore: false });
        return;
      case "panel.query": {
        const { close, after, topic } = command.query;
        if (after && !close) return;
        const done = current.bots.find(b => b.id === guest.id)?.doneWorkCount === 1;
        const result = done && topic === "work" ? { workDone: true, sections: [{ title: "结果", rows: ["登记已完成"] }] } : panels[topic];
        send({ type: "panel.result", requestId, panel: close ? { version: "" } : { version: topic, reset: true, ...result } });
        return;
      }
      case "attention.reply":
        current = { ...current, attentions: current.attentions.map(a => a.id === command.attentionId
          ? { ...a, state: "resolved", value: command.value, answeredVia: { kind: "person", id: "acct:guest" } } : a) };
        refresh();
        break;
    }
    send({ type: "ack", requestId });
  },
});
host.on("revoke", () => revoke("owner"));
host.on("restore", () => { current = fixtureSnapshot; refresh(); });
host.on("confirm-guest-send", via => {
  const cmd = commands.findLast(c => c.type === "message.send");
  if (cmd?.type !== "message.send" || cmd.botId !== guest.id) throw new Error("Missing guest send");
  const message = {
    ...personMessage("confirmed-" + cmd.requestId, { kind: "person", id: "acct:guest" }, guest, cmd.text),
    requestId: `share:${grant.grantId}:${createHash("sha256").update(cmd.requestId).digest("hex")}`,
    createdAt: Date.now(),
  };
  current = { ...current, messages: [...current.messages, message] };
  if (via === "snapshot") refresh();
  else send({ type: "thread.delta", threadId: guest.threadId, typing: true, messages: [message] });
});
host.on("complete-shared-work", () => {
  current = { ...current, bots: current.bots.map(b => b.id === guest.id ? { ...b, runningWorkCount: 0, doneWorkCount: 1,
    recentDoneWorkIds: [{ id: activeWork.id, at: 100 }] } : b) };
  refresh();
});
host.on("try-reply", id => { if (typeof id === "string") respond(peerPrefix + id, "批准"); });
host.on("delta", () => send({ type: "thread.delta", threadId: guest.threadId, typing: false, messages: [],
  attentionPlaceholders: [{ ...waiting, state: "resolved", resolution: "confirmed" }] }));
host.on("read-shared-chat", () => { void Storage.setItem("shared-chat", JSON.stringify(runtime().messages.filter(m => m.threadId === guest.threadId))); });
if (host.params.measure) connectAgent();
mount(() => host.params.measure ? <View class="flex-1">
  <Button label="创建入口" testID="sidebar-create" onPress={() => openModal("createBot")} />
  <CreateBotDialog onLayout={event => { void Storage.setItem("layout", JSON.stringify(event.bounds.size)); }} />
</View> : <AppShell />);
