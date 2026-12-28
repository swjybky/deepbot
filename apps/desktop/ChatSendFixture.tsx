/** Controllable chat-send fixture for optimistic send, ordering, failure/retry, and entrance tests. */
import { host, mount, Storage } from "nsh";
import { defaultSettings, emptySnapshot } from "../../packages/agent/src/defaults";
import type { EventPayload, HostMessage, Message, Snapshot } from "../../packages/agent/src/protocol";
import { decodeHostMessage } from "../../packages/agent/src/wire";
import { isRecord } from "../../packages/agent/src/wire-values";
import { AppShell } from "./ui/AppShell";
import { setAgentTransport } from "./ui/services/agent";
import { consumedSendEntranceCount, hasPendingEntrance } from "./ui/state/pending-sends";

const xiaocai = {
  id: "xiaocai",
  threadId: "dm:xiaocai",
  name: "小菜",
  shape: "flower",
  color: "#9EC5A7",
  pinned: true,
  instructions: "协助完成任务",
  modelConfigId: "default",
  folders: [],
  workspace: "/tmp/deepbot-chat-send/xiaocai",
};

const other = {
  ...xiaocai,
  id: "other",
  threadId: "dm:other",
  name: "另一个 Bot",
  pinned: false,
  workspace: "/tmp/deepbot-chat-send/other",
};

const baseTime = typeof host.params.seedTimestamp === "number" ? host.params.seedTimestamp : 1000;
const seedMessages: Message[] = [
  { id: "seed-1", threadId: "dm:xiaocai", author: { kind: "person", id: "me" }, kind: "text", text: "历史用户消息", createdAt: baseTime, requestId: "seed-1" },
  { id: "seed-2", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "历史回复消息", createdAt: baseTime + 10, requestId: "seed-2" },
  { id: "other-1", threadId: "dm:other", author: { kind: "bot", id: "other" }, kind: "text", text: "另一个会话历史", createdAt: baseTime + 20, requestId: "other-1" },
];

let snapshot: Snapshot = {
  ...emptySnapshot(),
  localHost: { hostId: "host-local", label: "本机", platform: "linux" },
  modelConfigs: [{ id: "default", name: "默认模型", provider: "openai", model: "fixture", api: "openai-responses", baseUrl: "", apiKeyEnv: "", useCodexAuth: false, hasApiKey: false }],
  defaultModelConfigId: "default",
  bots: [xiaocai, other],
  messages: seedMessages,
  settings: defaultSettings(),
};

let seq = 0;
const queue: (string | null)[] = [];
let wake: ((line: string | null) => void) | undefined;
function push(event: EventPayload | null) {
  const line = event === null ? null : JSON.stringify({ ...event, seq: ++seq });
  if (wake) {
    const next = wake;
    wake = undefined;
    next(line);
  } else {
    queue.push(line);
  }
}

const commands: HostMessage[] = [];
const heldSends = new Map<string, Extract<HostMessage, { type: "message.send" }>>();
let msgCounter = 0;

function recordState() {
  void Storage.setItem("commands", JSON.stringify(commands));
  void Storage.setItem("entranceCount", String(consumedSendEntranceCount()));
}

setAgentTransport({
  start() {
    push({ type: "ready", version: 2, storage: "fixture" });
    push({ type: "snapshot", snapshot });
  },
  next() {
    return queue.length ? Promise.resolve(queue.shift()!) : new Promise((resolve) => { wake = resolve; });
  },
  send(line) {
    const cmd = decodeHostMessage(JSON.parse(line));
    commands.push(cmd);
    recordState();
    if (cmd.type === "message.send") {
      // Hold text sends so tests can observe optimistic UI before confirming or failing them.
      heldSends.set(cmd.requestId, cmd);
      return;
    }
    push({ type: "ack", requestId: cmd.requestId });
  },
});

host.on("confirm-send", (value) => {
  const opts = isRecord(value) ? value : {};
  const reqId = typeof opts.requestId === "string" ? opts.requestId : "";
  const cmd = heldSends.get(reqId);
  if (!cmd) return;
  heldSends.delete(reqId);
  const createdAt = typeof opts.createdAt === "number" ? opts.createdAt : Date.now() + 50;
  const persisted: Message = {
    id: typeof opts.id === "string" ? opts.id : `srv-${++msgCounter}`,
    threadId: cmd.threadId,
    author: { kind: "person", id: "me" },
    kind: "text",
    text: cmd.text,
    createdAt,
    requestId: cmd.requestId,
    ...(cmd.replyTo === undefined ? {} : { replyTo: cmd.replyTo }),
    ...(cmd.workId === undefined ? {} : { workId: cmd.workId }),
  };
  snapshot = { ...snapshot, messages: [...snapshot.messages, persisted] };
  if (opts.via === "snapshot") {
    push({ type: "snapshot", snapshot });
  } else {
    push({ type: "thread.delta", threadId: cmd.threadId, messages: [persisted], typing: false });
  }
  push({ type: "ack", requestId: cmd.requestId });
  recordState();
});

host.on("fail-send", (value) => {
  const opts = isRecord(value) ? value : {};
  const reqId = typeof opts.requestId === "string" ? opts.requestId : "";
  const message = typeof opts.message === "string" ? opts.message : "网络异常，发送失败";
  heldSends.delete(reqId);
  push({ type: "error", requestId: reqId, message });
  recordState();
});

host.on("refresh-snapshot", () => {
  push({ type: "snapshot", snapshot });
  recordState();
});

host.on("read-metrics", (value) => {
  const rowKey = typeof value === "string" ? value : "";
  void Storage.setItem("metrics", JSON.stringify({
    entranceCount: consumedSendEntranceCount(),
    hasPendingEntrance: rowKey ? hasPendingEntrance(rowKey) : false,
  }));
});

mount(AppShell);
