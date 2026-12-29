import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CoordinatorServer } from "../src/server.ts";
import { DeepBotApp } from "../../agent/src/runtime/app.ts";
import type { Connector, DispatchPort } from "../../agent/src/connectors/port.ts";
import { previewImageKey, previewLinkKey, type AgentMessage, type Attention, type Brief, type ConnectorStatus, type DispatchCapabilities, type PanelQuery,
  type Report, type SessionRef } from "../../agent/src/protocol.ts";
import { HOST_COMMAND_TYPES } from "../../agent/src/wire.ts";
import type { ControlPacket } from "../../agent/src/multihost/types.ts";
import { guestMayAnswer, triggerRequester } from "../../agent/src/multihost/share-access.ts";
import { addMessage, changed } from "../../agent/src/work/ledger.ts";
import { createDeterministicTestModels } from "../../agent/test/multihost-models.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const ownerOnly = { code: "SHARE_OWNER_ONLY" }, unavailable = { code: "SHARE_UNAVAILABLE" };
const bot = "share-e2e", thread = `dm:${bot}`, ownerSecret = "OWNER_CARD_PRIVATE_PAYLOAD", externalSecret = "OWNER_EXTERNAL_PRIVATE_PAYLOAD";

async function findEventually<T>(label: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (let at = Date.now(); Date.now() - at < 8000; await delay(20)) {
    const found = await read();
    if (found !== undefined) return found;
  }
  assert.fail(`Timed out: ${label}`);
}

class ApprovalDispatcher implements Connector, DispatchPort {
  readonly id = "share-fixture-dispatch";
  readonly name = "共享审批替身";
  readonly dispatch = this;
  readonly approvals: { reportId: string; value: string }[] = [];
  private readonly reports = new Map<string, Report>();
  capabilities(): DispatchCapabilities { return { steer: true, cancel: true, reattach: true, permissionRelay: true, stream: true }; }
  async available() { return { available: true }; }
  async status(): Promise<ConnectorStatus> {
    return { id: this.id, name: this.name, transport: "acp", builtin: false, available: true, description: "", dispatch: this.capabilities() };
  }
  async start(input: { assignmentId: string; brief: Brief }): Promise<SessionRef> {
    if (input.brief.goal === "等待审批后继续演练") this.reports.set(input.assignmentId, {
      id: "permission-" + input.assignmentId, assignmentId: input.assignmentId, kind: "permission", createdAt: Date.now(),
      text: "确认修改共享排期", action: { kind: "files", path: "synthetic-schedule.txt", description: "把排期后移两天" },
      remoteRequest: { kind: "approval", options: ["批准", "拒绝"] },
    });
    return { assignee: this.id, id: input.assignmentId };
  }
  async send() {}
  async cancel() {}
  async reattach() { return "alive" as const; }
  async *events(session: SessionRef, cursor?: string) {
    const report = this.reports.get(session.id);
    if (report && cursor !== report.id) yield report;
  }
  async respondRequest(_session: SessionRef, reportId: string, input: { value: string }) {
    this.approvals.push({ reportId, value: input.value });
    return { value: input.value, resolvedBy: "self" as const };
  }
}

const attention = (id: string, kind: Attention["kind"], patch: Partial<Attention> = {}): Omit<Attention, "state" | "createdAt"> => ({
  id, kind, botId: bot, threadId: thread, question: ownerSecret, options: [ownerSecret, "拒绝"], ...patch,
});

test("Bot sharing request attribution treats legacy and mixed inputs as the owner", () => {
  assert.deepEqual(triggerRequester([]), { requestedBy: "me" });
  const sample = { id: "test", threadId: thread, kind: "text", text: "", createdAt: 1, requestId: "fixture" } as const;
  const guest = { ...sample, author: { kind: "person", id: "acct:demo", name: "周屿" } } as const;
  assert.deepEqual(triggerRequester([guest]), { requestedBy: "acct:demo", requestedByName: "周屿" });
  assert.deepEqual(triggerRequester([guest, { ...sample, author: { kind: "person", id: "me" } }]), { requestedBy: "me" });
  const card = { ...attention("legacy", "approval"), state: "open", createdAt: 1 } as const;
  const principal = { kind: "guest", active: () => true, botId: bot, grantId: "demo", guestAccountId: "demo",
    guestName: "周屿", ownerName: "林夏" } as const;
  assert.equal(guestMayAnswer(principal, card), true);
  const guestCard: Attention = { ...card, requestedBy: "acct:demo" };
  assert.equal(guestMayAnswer(principal, guestCard), true);
  for (const extra of [
    { kind: "decision" },
    { kind: "rule" },
    { kind: "approval", assignmentId: "a-1", remoteRequest: { kind: "approval", options: ["批准", "拒绝"] } },
    { routineDeletion: { id: "routine", name: "测试", prompt: "测试" } },
    { rule: { id: "rule", botId: bot, name: "测试", match: {}, assignee: "self", askFirst: false, enabled: false, confirmed: false } },
    { requestedBy: "me" },
  ] satisfies Partial<Attention>[]) assert.equal(guestMayAnswer(principal, { ...guestCard, ...extra }), true);
  for (const extra of [{ botId: "other" }, { threadId: "dm:other" }, { kind: "external" },
    { remoteRequest: { kind: "external" } },
  ] satisfies Partial<Attention>[]) assert.equal(guestMayAnswer(principal, { ...guestCard, ...extra }), false);
  assert.equal(guestMayAnswer({ ...principal, active: () => false }, guestCard), false);
});

test("Bot sharing E2E uses two sidecars for readonly panels, work updates, chat, scoped approval and revocation", { timeout: 60_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-sharing-e2e-"));
  const coordinator = new CoordinatorServer({ dbPath: join(root, "coordinator.sqlite"), singleAccount: false });
  const apps: DeepBotApp[] = [];
  t.after(async () => {
    try { await Promise.all(apps.map(app => app.close())); }
    finally { await coordinator.close(); rmSync(root, { recursive: true, force: true }); }
  });
  const { baseUrl: coordinatorUrl } = await coordinator.start();
  const password = "sharing-e2e-fixture-only";
  for (const name of ["linxia", "zhouyu"]) coordinator.auth.provisionAccount(`${name}@example.test`, password);
  const dispatcher = new ApprovalDispatcher();
  const collabFolder = join(root, "collab-project");
  mkdirSync(collabFolder, { recursive: true });
  const canonicalCollabFolder = realpathSync(collabFolder);
  let targetWorkIdForCollab = "";
  const guestQuestion = "我选方案二，先走这个";
  let guestQuestionTurns = 0;
  const ownerModels = createDeterministicTestModels("owner-host", { script: ({ prompt, toolResults }) => {
    if (!toolResults && prompt.includes(guestQuestion)) guestQuestionTurns++;
    if (prompt.includes("派活结构化汇报")) return [{ type: "toolCall", id: "share-pass", name: "pass", arguments: {} }];
    const msgId = prompt.match(/"messageId":"([^"]+)"/)?.[1];
    if (!toolResults && prompt.includes("协作者保存共享记忆")) return [{ type: "toolCall", id: "share-mem-set", name: "memory_set",
      arguments: { id: "guest-shared-memory", text: "周屿新增的团队记忆", sourceMessageIds: msgId ? [msgId] : [] } }];
    if (!toolResults && prompt.includes("协作者删除共享记忆")) return [{ type: "toolCall", id: "share-mem-forget", name: "memory_forget",
      arguments: { id: "guest-shared-memory" } }];
    if (!toolResults && prompt.includes("协作者关联工作文件夹")) return [{ type: "toolCall", id: "share-folder-add", name: "folder_remember",
      arguments: { path: collabFolder } }];
    if (!toolResults && prompt.includes("协作者解除工作文件夹")) return [{ type: "toolCall", id: "share-folder-del", name: "folder_forget",
      arguments: { path: collabFolder } }];
    if (!toolResults && prompt.includes("协作者提出共享规矩")) return [{ type: "toolCall", id: "share-route-propose", name: "route_propose",
      arguments: { name: "协作者共享规矩", keywords: ["排期"], assignee: dispatcher.id, askFirst: false } }];
    if (!toolResults && prompt.includes("协作者新增共享例行")) return [{ type: "toolCall", id: "share-routine-set", name: "routine_set",
      arguments: { id: "guest-e2e-routine", name: "协作者例行", prompt: "巡检排期", enabled: false, nextRunAt: String(Date.now() + 3600_000) } }];
    if (!toolResults && prompt.includes("协作者查看共享例行")) return [{ type: "toolCall", id: "share-routine-list", name: "routine_list",
      arguments: {} }];
    if (!toolResults && prompt.includes("协作者删除共享例行")) return [{ type: "toolCall", id: "share-routine-del", name: "routine_delete",
      arguments: { routineId: "guest-e2e-routine" } }];
    if (!toolResults && prompt.includes("开始共享审批演练")) return [{ type: "toolCall", id: "share-dispatch", name: "work_start",
      arguments: { title: "共享排期演练", goal: "等待审批后继续演练", criteria: ["收到批准"], assignee: dispatcher.id, reply: "已发起排期演练" } }];
    if (!toolResults && targetWorkIdForCollab && prompt.includes("协作者补充演练事项")) return [{ type: "toolCall", id: "share-work-send", name: "work_send",
      arguments: { workId: targetWorkIdForCollab, text: "协作者补充：请附排期摘要" } }];
    if (!toolResults && targetWorkIdForCollab && prompt.includes("协作者改派演练事项")) return [{ type: "toolCall", id: "share-work-reassign", name: "work_reassign",
      arguments: { workId: targetWorkIdForCollab, assignee: "self" } }];
    if (!toolResults && targetWorkIdForCollab && prompt.includes("协作者取消演练事项")) return [{ type: "toolCall", id: "share-work-cancel", name: "work_cancel",
      arguments: { workId: targetWorkIdForCollab } }];
    return undefined;
  } });
  const open = async (name: string, role: "owner" | "guest") => {
    const dataDir = join(root, name), env = { DEEPBOT_HOST_GUARD_DIR: join(root, "guard-" + name) };
    const events: AgentMessage[] = [];
    const app = await DeepBotApp.open({ dataDir, models: role === "owner" ? ownerModels.models : createDeterministicTestModels(name).models,
      provider: "test", modelId: "test-model", hostGuardEnv: env, multihost: { env }, tickMs: 25, debounceMs: 15,
      ...(role === "owner" ? { connectors: [dispatcher] } : {}), emit: event => events.push(event) });
    apps.push(app);
    await app.command({ type: "account.login", requestId: `login-${name}`, coordinatorUrl, email: `${name}@example.test`, password, deviceLabel: role });
    return { app, events, dataDir, last: () => events.findLast(event => event.type === "snapshot")?.snapshot };
  };
  const owner = await open("linxia", "owner"), guest = await open("zhouyu", "guest");
  const viewer = await findEventually("guest account", () => guest.last()?.account?.accountId);
  const guestAuthor = `acct:${viewer}`;
  await owner.app.command({ type: "bot.upsert", requestId: "private-bot", bot: { id: "private", name: "其他 Bot" } });
  await owner.app.command({ type: "bot.upsert", requestId: "make-shared", bot: { id: bot, name: "共享演练", migratable: true,
    instructions: "保留公开备注\nAPI_TOKEN=OWNER_CONFIG_CREDENTIAL\n工作目录：/private/owner/workspace", maxConcurrent: 7,
    supervisor: true, memberBotIds: ["private"] } });
  await owner.app.command({ type: "message.send-images", requestId: "old-image", botId: bot, threadId: thread,
    text: "分享前的历史图片", images: [{ name: "历史.png", data: png }] });
  const ownerLedger = () => owner.app.ledgerSnapshot();
  await findEventually("image reply", async () => (await ownerLedger()).data.messages.find(m => m.threadId === thread && m.author.kind === "bot"));
  const note = join(owner.app.workspaceOf(bot), "sheet.txt");
  const outsideNote = join(root, "outside-note.txt");
  const outsideImage = join(root, "outside-image.png");
  writeFileSync(note, "共享引用附件内容");
  writeFileSync(outsideNote, "归属设备的目录外文件");
  writeFileSync(outsideImage, Buffer.from(png, "base64"));
  const oldImage = (await ownerLedger()).data.messages.find(m => m.requestId === "old-image")!;
  await owner.app.mutateState(l => {
    l.data.memories.push({ id: "owner-memory", botId: bot, text: "共享记忆\n密码：OWNER_MEMORY_CREDENTIAL", sourceMessageIds: [], revision: 1 },
      { id: "private-memory", botId: "private", text: "OTHER_BOT_PRIVATE_PAYLOAD", sourceMessageIds: [], revision: 1 });
    l.data.rules.push({ id: "owner-rule", botId: bot, name: "归档规矩", match: { directory: "/private/rule-directory" },
      assignee: "self", askFirst: true, enabled: true, confirmed: true });
    l.data.routines.push({ id: "owner-routine", botId: bot, name: "每周核对", enabled: false, trigger: { kind: "schedule", nextRunAt: Date.now() + 100000 },
      prompt: "ROUTINE_PRIVATE_PROMPT" });
    addMessage(l, { threadId: thread, author: { kind: "bot", id: bot }, kind: "text",
      text: `[共享参考](${note})\n\n[目录外文件](${outsideNote})\n\n[目录外图片链接](file://${outsideImage})\n\n![目录外图片](${outsideImage})`, requestId: "old-file-link" });
    for (let n = 0; n < 45; n++) addMessage(l, { threadId: thread, author: { kind: "system", id: "notice" }, kind: "notice", text: "OWNER_NOTICE_PRIVATE", requestId: `notice-${n}` });
    addMessage(l, { threadId: "dm:private", author: { kind: "person", id: "me" }, kind: "text", text: "other", images: oldImage.images!, requestId: "private-image" });
    owner.app.openAttention(l, attention("owner-approval", "approval", { action: { kind: "command", description: ownerSecret } }));
    owner.app.openAttention(l, attention("owner-question", "decision", { question: "所有者发起的普通提问", options: ["方案一", "方案二"] }));
    owner.app.openAttention(l, attention("owner-rule", "rule"));
    owner.app.openAttention(l, attention("owner-routine", "approval", { routineDeletion: { id: "routine", name: ownerSecret, prompt: ownerSecret } }));
    owner.app.openAttention(l, attention("owner-external", "decision", { question: externalSecret, options: [externalSecret], remoteRequest: { kind: "external" } }));
    owner.app.openAttention(l, attention("other-bot", "approval", { botId: "private", threadId: "dm:private" }));
    owner.app.openAttention(l, attention("other-thread", "approval", { threadId: "dm:private" }));
    changed(l);
  });

  const invitation = async (requestId: string) => {
    await owner.app.command({ type: "share.create", requestId, botId: bot });
    return owner.events.find(e => e.type === "share.created" && e.requestId === requestId)!;
  };
  const invite = await invitation("create-invite");
  assert.equal(invite.type, "share.created");
  const { link } = invite;
  await guest.app.command({ type: "share.inspect", requestId: "inspect", link });
  const inspection = guest.events.find(e => e.type === "share.inspected" && e.requestId === "inspect");
  assert.ok(inspection?.type === "share.inspected" && inspection.preview.card.name === "共享演练" && inspection.preview.online);
  await guest.app.command({ type: "share.redeem", requestId: "import", link });
  const imported = guest.events.find(e => e.type === "share.redeemed" && e.requestId === "import");
  assert.ok(imported?.type === "share.redeemed" && !imported.existing);
  const { grant, botId } = imported;
  const guestBot = await findEventually("shared Bot projection", () => guest.last()?.bots.find(b => b.id === botId && b.ownershipStatus === "remote_online"));
  const peer = guestBot.homeHostId!, guestThread = guestBot.threadId;
  const guestCommands = guest.app.multihost;
  await findEventually("encrypted shared directory", () => guestCommands["peerDirectoryProofs"].has(peer) ? true : undefined);
  assert.equal(guestBot.share?.role, "guest");
  assert.equal(guest.last()?.bots.some(b => b.name === "其他 Bot"), false);
  assert.ok(!guest.last()?.hosts?.some(h => h.hostId === owner.app.multihost.hostId));
  assert.ok(!(await guest.app.ledgerSnapshot()).data.bots.some(b => b.id === botId));
  await findEventually("owner share count stored", async () => (await ownerLedger()).data.bots.find(b => b.id === bot && b.share?.role === "owner"));

  const tx = (packet: ControlPacket, id = "raw" + crypto.randomUUID()) => guestCommands["sendRpc"](peer, id, { ...packet, requestId: id } as ControlPacket, 2000);
  const queryPanel = async (query: PanelQuery, target = botId) => {
    const requestId = crypto.randomUUID();
    await guest.app.command({ type: "panel.query", botId: target, requestId, query });
    const result = guest.events.find(e => e.type === "panel.result" && e.requestId === requestId);
    assert.ok(result?.type === "panel.result");
    return result.panel;
  };
  const panel = (topic: PanelQuery["topic"], item?: string) => queryPanel({ watch: crypto.randomUUID(), topic,
    ...(item ? { item } : {}) });
  const forwarded = (type: string, fields: Record<string, unknown> = {}) => tx({ kind: "command.fwd", requestId: "raw", expectedEpoch: guestBot.ownerEpoch!,
    command: { type, requestId: "body-" + crypto.randomUUID(), ...fields } } as ControlPacket);
  const whitelist = new Set(["message.history", "message.send", "message.send-images", "message.send-files", "attention.reply"]);
  let refused = 0;
  for (const kind of [...HOST_COMMAND_TYPES, "bot.create"]) {
    if (whitelist.has(kind)) continue;
    const reply = await forwarded(kind);
    assert.ok(reply.kind === "command.res" && !reply.ok && reply.code === "SHARE_OWNER_ONLY", kind);
    refused++;
  }
  for (const kind of ["snapshot.sync.req", "migrate.stage.init", "migrate.verify.req", "migrate.commit.req", "dispatch.files.locate", "dispatch.files.put"] as const) {
    const reply = await tx({ kind, requestId: "denied" } as ControlPacket);
    assert.ok(reply.kind === "command.res" && !reply.ok && reply.code === "SHARE_OWNER_ONLY", kind);
  }
  for (const attentionId of ["owner-external", "other-bot", "other-thread"]) {
    const reply = await forwarded("attention.reply", { attentionId, value: "批准" });
    assert.ok(reply.kind === "command.res" && !reply.ok && reply.code === "SHARE_OWNER_ONLY", attentionId);
  }
  for (const [kind, fields] of [["message.send", { botId: "private", threadId: thread, text: "bad" }],
    ["message.history", { threadId: "dm:private" }]] as const) {
    const reply = await forwarded(kind, fields);
    assert.ok(reply.kind === "command.res" && !reply.ok && reply.code === "SHARE_OWNER_ONLY", kind);
  }

  const config = JSON.stringify(await panel("configuration"));
  assert.match(config, /保留公开备注/);
  assert.match(config, /归档规矩/);
  assert.match(config, /"事项并发上限","rows":\["7"\]/);
  assert.doesNotMatch(config, /OWNER_CONFIG_CREDENTIAL|private\/|其他 Bot|主管|工作目录.*workspace|apiKeyEnv|baseUrl/);
  const memory = JSON.stringify(await panel("memory", "owner-memory"));
  assert.match(memory, /共享记忆/);
  assert.doesNotMatch(memory, /OWNER_MEMORY_CREDENTIAL/);
  assert.doesNotMatch(JSON.stringify(await panel("activity")), /ROUTINE_PRIVATE_PROMPT/);
  assert.doesNotMatch(JSON.stringify(await panel("library")), /OTHER_BOT_PRIVATE_PAYLOAD/);
  await assert.rejects(panel("memory", "private-memory"), /此 Bot 没有该记忆/);
  for (const [target, epoch] of [["private", guestBot.ownerEpoch!], [bot, guestBot.ownerEpoch! + 1]] as const) {
    const reply = await tx({ kind: "panel.req", requestId: "panel", botId: target, epoch, query: { watch: crypto.randomUUID(), topic: "configuration" } });
    assert.ok(reply.kind === "panel.res" && !reply.result && reply.error?.includes("仅限所有者"));
  }

  const ownerWork = await owner.app.createWork(bot, { title: "所有者创建的共享事项", goal: "核对所有者的排期",
    criteria: ["产出合成结果"], assignee: dispatcher.id }, "owner-visible-work");
  await owner.app.command({
    type: "routine.upsert",
    requestId: "owner-work-relay-routine",
    routine: {
      id: "owner-relay-routine",
      botId: bot,
      name: "共享事项后续接力",
      prompt: "RELAY_PRIVATE_PROMPT_SECRET",
      enabled: true,
      trigger: { kind: "work_done", workId: ownerWork.id },
    },
  });
  // Guest must be rejected on topic "routine" (owner-only privacy boundary) and never see routine.prompt anywhere.
  await assert.rejects(panel("routine", "owner-relay-routine"), /仅限所有者/);
  await assert.rejects(panel("routine", "owner-routine"), /仅限所有者/);
  const guestActivityWithRelay = JSON.stringify(await panel("activity"));
  assert.match(guestActivityWithRelay, /共享事项后续接力 · 等待「所有者创建的共享事项」完成/);
  assert.doesNotMatch(guestActivityWithRelay, /RELAY_PRIVATE_PROMPT_SECRET|ROUTINE_PRIVATE_PROMPT/);
  const guestRoutines = JSON.stringify(await panel("routines"));
  assert.match(guestRoutines, /共享事项后续接力/);
  assert.doesNotMatch(guestRoutines, /RELAY_PRIVATE_PROMPT_SECRET|ROUTINE_PRIVATE_PROMPT/);
  const privateWork = await owner.app.createWork("private", { title: "其他 Bot 的事项", goal: "OTHER_BOT_PRIVATE_PAYLOAD",
    criteria: ["私有验收"], assignee: dispatcher.id }, "private-work");
  const running = await findEventually("owner work is running on the real sidecar", async () =>
    (await ownerLedger()).data.works.find(w => w.id === ownerWork.id && w.phase === "running" && w.assignmentId));
  await findEventually("guest counts owner work without opening a chat", () =>
    guest.last()?.bots.find(b => b.id === botId && b.runningWorkCount === 1 && b.doneWorkCount === 0));
  assert.equal(guestCommands["activePeerThreads"].has(peer), false);
  assert.deepEqual((await panel("running")).rows?.map(w => w.id), [ownerWork.id]);
  await assert.rejects(panel("work", privateWork.id), /此 Bot 没有该事项/);
  const workQuery: PanelQuery = { topic: "work", item: ownerWork.id, watch: crypto.randomUUID() };
  const runningDetail = await queryPanel(workQuery);
  assert.match(JSON.stringify(runningDetail), /核对所有者的排期/);
  assert.match(JSON.stringify(runningDetail), /完成后接力/);
  assert.match(JSON.stringify(runningDetail), /共享事项后续接力 · 等待中/);
  assert.doesNotMatch(JSON.stringify(runningDetail), /RELAY_PRIVATE_PROMPT_SECRET/);
  const updated = queryPanel({ ...workQuery, after: runningDetail.version });
  await owner.app.acceptReport({ id: "shared-progress", assignmentId: running.assignmentId!, kind: "progress",
    text: "已走完第一步", createdAt: Date.now() });
  assert.match(JSON.stringify(await updated), /已走完第一步/);
  await owner.app.acceptReport({ id: "owner-private-approval-for-work", assignmentId: running.assignmentId!, kind: "permission",
    text: ownerSecret, action: { kind: "files", path: note, description: ownerSecret },
    remoteRequest: { kind: "approval", options: ["批准", "拒绝"] }, createdAt: Date.now() });
  const waiting = JSON.stringify(await queryPanel(workQuery));
  assert.match(waiting, /等待确认/);
  assert.doesNotMatch(waiting, new RegExp(ownerSecret));
  assert.deepEqual((await panel("running")).rows, []);
  await owner.app.command({ type: "attention.reply", requestId: "answer-owner-work",
    attentionId: "report-attention:owner-private-approval-for-work", value: "批准" });
  await findEventually("owner work approval resolved", async () =>
    (await ownerLedger()).data.works.find(w => w.id === ownerWork.id && w.phase === "running"));
  await owner.app.acceptReport({ id: "shared-ready", assignmentId: running.assignmentId!, kind: "ready", text: "合成执行报告",
    evidence: [{ text: "共享文字产物" }, { path: note }], createdAt: Date.now() });
  const fileArtifact = (await ownerLedger()).data.artifacts.find(a => a.workId === ownerWork.id && a.path === note)!;
  const textArtifact = (await ownerLedger()).data.artifacts.find(a => a.workId === ownerWork.id && a.text === "共享文字产物")!;
  const library = await panel("library");
  assert.ok(library.rows?.some(r => r.id === textArtifact.id) && library.rows.some(r => r.id === fileArtifact.id));
  assert.match(JSON.stringify(await panel("artifact", textArtifact.id)), /共享文字产物/);
  assert.doesNotMatch(JSON.stringify(await panel("artifact", fileArtifact.id)), /共享引用附件内容|\bfiles\b|\/workspace/);
  await assert.rejects(guest.app.command({ type: "preview.resolve", requestId: "shared-artifact-cannot-read",
    ref: { ownerHostId: peer, ownerEpoch: guestBot.ownerEpoch, botId, source: { kind: "artifact", artifactId: fileArtifact.id } } }), ownerOnly);
  assert.ok(await owner.app.reviewWork(ownerWork.id, true, ["验收有据"], "正式交付合成排期", "owner-shared-delivery"));
  await findEventually("guest summary contains the owner's exact completion ID", () =>
    guest.last()?.bots.find(b => b.id === botId && b.runningWorkCount === 0 && b.doneWorkCount === 1 && b.recentDoneWorkIds?.[0]?.id === ownerWork.id));
  assert.deepEqual((await panel("done")).rows?.map(w => w.id), [ownerWork.id]);
  const doneDetail = await queryPanel(workQuery);
  assert.equal(doneDetail.workDone, true);
  assert.match(JSON.stringify(doneDetail), /正式交付合成排期/);
  assert.doesNotMatch(JSON.stringify(doneDetail), new RegExp(ownerSecret));
  await queryPanel({ ...workQuery, close: true });

  const firstSharedWindow = await forwarded("message.history", { threadId: thread });
  assert.ok(firstSharedWindow.kind === "command.res" && firstSharedWindow.event?.type === "message.history.loaded" && firstSharedWindow.event.mode === "window");
  const digest = firstSharedWindow.event.windowDigest;
  await owner.app.mutateState(l => {
    l.data.attentions.find(a => a.id === "owner-external")!.question += " 私有内容更新";
    changed(l);
  });
  const sameSharedWindow = await forwarded("message.history", { threadId: thread, known: { digest } });
  assert.ok(sameSharedWindow.kind === "command.res" && sameSharedWindow.event?.type === "message.history.loaded" && sameSharedWindow.event.mode === "unchanged");
  await guest.app.command({ type: "message.history", requestId: "read-history", threadId: guestThread });
  const history = guest.events.find(e => e.type === "message.history.loaded" && e.requestId === "read-history");
  assert.ok(history?.type === "message.history.loaded");
  const messages = [...history.messages];
  if (history.hasMore && history.nextCursor) {
    await guest.app.command({ type: "message.history", requestId: "read-older-history", threadId: guestThread, beforeMessageId: history.nextCursor });
    const older = guest.events.find(e => e.type === "message.history.loaded" && e.requestId === "read-older-history");
    assert.ok(older?.type === "message.history.loaded");
    messages.push(...older.messages);
  }
  const image = messages.find(m => m.images?.length)!;
  assert.equal(history.messages.find(m => m.text === "正式交付合成排期")?.workId, ownerWork.id);
  assert.equal(image.text, "分享前的历史图片");
  assert.deepEqual(image.author, { kind: "person", id: "me", name: "linxia" });
  assert.equal(history.messages.some(m => m.kind === "notice"), false);
  assert.equal(JSON.stringify(history).includes(externalSecret), false);
  const hidden = history.attentionPlaceholders?.find(p => p.id.endsWith("/owner-external"));
  assert.ok(hidden && hidden.state === "open" && hidden.requestedByName === "linxia");
  assert.deepEqual(Object.keys(hidden).sort(), ["id", "kind", "requestedByName", "state"]);
  assert.ok(history.attentions?.some(a => a.id.endsWith("/owner-question") && a.viewerMayAnswer === true));
  await assert.rejects(guest.app.command({ type: "attention.reply", requestId: "viewer-refuses", attentionId: hidden.id, value: "批准" }), ownerOnly);
  await guest.app.command({ type: "message.image", requestId: "read-image", messageId: image.id, imageId: image.images![0]!.id, delivery: "file" });
  const downloaded = guest.events.find(e => e.type === "message.image.loaded" && e.requestId === "read-image");
  assert.ok(downloaded?.type === "message.image.loaded" && downloaded.file.image.startsWith("data:image/png;base64,"));
  assert.equal(existsSync(join(guest.dataDir, "cache", "remote-images")), false);
  const otherImage = (await ownerLedger()).data.messages.find(m => m.requestId === "private-image")!;
  await assert.rejects(guest.app.command({ type: "message.image", requestId: "private-image-probe",
    messageId: image.id.replace(/[^/]+$/, otherImage.id), imageId: otherImage.images![0]!.id }), /此操作仅限所有者/);
  const linkMessage = messages.find(m => m.text.includes("共享参考"))!;
  await guest.app.command({ type: "preview.resolve", requestId: "read-file", ref: { ownerHostId: peer, ownerEpoch: guestBot.ownerEpoch, botId,
    source: { kind: "messageLink", messageId: linkMessage.id, linkKey: await previewLinkKey(note) } } });
  const preview = guest.events.find(e => e.type === "preview.ready" && e.requestId === "read-file");
  assert.ok(preview?.type === "preview.ready" && preview.file.content === "共享引用附件内容");
  for (const type of ["message.open-file", "message.reveal-file"] as const) {
    await assert.rejects(guest.app.command({ type, requestId: "no-" + type, messageId: linkMessage.id, path: note }), ownerOnly);
  }
  const outsideNoteRef = {
    ownerHostId: peer,
    ownerEpoch: guestBot.ownerEpoch,
    botId,
    source: { kind: "messageLink" as const, messageId: linkMessage.id, linkKey: await previewLinkKey(outsideNote) },
  };
  const outsideImageLinkRef = {
    ownerHostId: peer,
    ownerEpoch: guestBot.ownerEpoch,
    botId,
    source: { kind: "messageLink" as const, messageId: linkMessage.id, linkKey: await previewLinkKey(`file://${outsideImage}`) },
  };
  const outsideInlineImageRef = {
    ownerHostId: peer,
    ownerEpoch: guestBot.ownerEpoch,
    botId,
    source: { kind: "messageImage" as const, messageId: linkMessage.id, imageKey: await previewImageKey(outsideImage) },
  };
  await guest.app.command({ type: "preview.resolve", requestId: "outside-messageLink", ref: outsideNoteRef });
  const outsidePreview = guest.events.find(e => e.type === "preview.ready" && e.requestId === "outside-messageLink");
  assert.ok(outsidePreview?.type === "preview.ready" && outsidePreview.file.content === "归属设备的目录外文件");
  await guest.app.command({ type: "preview.resolve", requestId: "outside-imageLink", ref: outsideImageLinkRef });
  const outsideImageLinkPreview = guest.events.find(e => e.type === "preview.ready" && e.requestId === "outside-imageLink");
  assert.ok(outsideImageLinkPreview?.type === "preview.ready" && outsideImageLinkPreview.file.meta.kind === "image");
  await guest.app.command({ type: "preview.resolve", requestId: "outside-messageImage", ref: outsideInlineImageRef });
  const outsideInlinePreview = guest.events.find(e => e.type === "preview.ready" && e.requestId === "outside-messageImage");
  assert.ok(outsideInlinePreview?.type === "preview.ready" && outsideInlinePreview.file.meta.kind === "image");

  await guest.app.command({ type: "file.inspect", requestId: "outside-inspect-note", ref: outsideNoteRef });
  const outsideNoteInspected = guest.events.find(e => e.type === "file.inspected" && e.requestId === "outside-inspect-note");
  assert.ok(outsideNoteInspected?.type === "file.inspected" && outsideNoteInspected.info.downloadable && outsideNoteInspected.info.downloadName === "outside-note.txt");
  const guestDownloadedNote = join(root, "guest-outside-note.txt");
  await guest.app.command({ type: "file.download", requestId: "outside-download-note", ref: outsideNoteRef, destinationPath: guestDownloadedNote });
  const outsideNoteDownloaded = guest.events.find(e => e.type === "file.downloaded" && e.requestId === "outside-download-note");
  assert.ok(outsideNoteDownloaded?.type === "file.downloaded" && outsideNoteDownloaded.path === guestDownloadedNote);
  assert.equal(readFileSync(guestDownloadedNote, "utf8"), "归属设备的目录外文件");

  const guestDownloadedImage = join(root, "guest-outside-image.png");
  await guest.app.command({ type: "file.download", requestId: "outside-download-image", ref: outsideImageLinkRef, destinationPath: guestDownloadedImage });
  const outsideImageDownloaded = guest.events.find(e => e.type === "file.downloaded" && e.requestId === "outside-download-image");
  assert.ok(outsideImageDownloaded?.type === "file.downloaded" && outsideImageDownloaded.path === guestDownloadedImage);
  assert.deepEqual(readFileSync(guestDownloadedImage), Buffer.from(png, "base64"));

  const send = (requestId: string, text: string) => guest.app.command({ type: "message.send", requestId, botId, threadId: guestThread, text });
  // Settle initial pre-share open cards via owner, keeping owner-question and adding owner-question-bot so we test both card reply and question_answer
  await owner.app.mutateState(l => {
    for (const id of ["owner-approval", "owner-rule", "owner-routine"]) {
      const card = l.data.attentions.find(a => a.id === id);
      if (card) { card.state = "resolved"; card.value = "已忽略"; }
    }
    owner.app.openAttention(l, attention("owner-question-bot", "decision", { question: "所有者发起的代答提问", options: ["方案二", "方案三"] }));
    changed(l);
  });

  // Collaborator sends a chat message while 2 decision cards are open (so it stays in chat), answers owner-question via card, then answers owner-question-bot via question_answer
  const chatRequest = "guest-chat-choice";
  await send(chatRequest, guestQuestion);
  const acceptedChat = await findEventually("normal guest message", async () => (await ownerLedger()).data.messages.find(m => m.text === guestQuestion && m.author.kind === "person"));
  assert.deepEqual(acceptedChat.author, { kind: "person", id: guestAuthor, name: "zhouyu" });
  assert.equal(acceptedChat.requestId, `share:${grant.grantId}:${createHash("sha256").update(chatRequest).digest("hex")}`);
  await findEventually("guest question processed", () => guestQuestionTurns || undefined);
  await send(chatRequest, guestQuestion);
  const replayed = await ownerLedger();
  assert.equal(replayed.data.messages.filter(m => m.author.kind === "person" && m.text === guestQuestion).length, 1);
  assert.ok(!replayed.inbox.some(i => i.messageIds.includes(acceptedChat.id)));
  assert.equal(guestQuestionTurns, 1);
  const ownerQCard = history.attentions?.find(a => a.id.endsWith("/owner-question"))!;
  await guest.app.command({ type: "attention.reply", requestId: "guest-card-owner-q", attentionId: ownerQCard.id, value: "方案一" });
  assert.deepEqual((await ownerLedger()).data.attentions.find(a => a.id === "owner-question")?.answeredVia, { kind: "person", id: guestAuthor });
  const ownerQuestionRes = await owner.app.answerAttentionAsBot(bot, { attentionId: "owner-question-bot", answers: "方案二",
    sourceMessageIds: [acceptedChat.id] }, "guest-answers-owner-question");
  assert.equal(ownerQuestionRes.status, "resolved_local");
  assert.deepEqual((await ownerLedger()).data.attentions.find(a => a.id === "owner-question-bot")?.answeredVia, {
    kind: "person", id: guestAuthor, messageIds: [acceptedChat.id],
  });

  // Collaborator memory_set & memory_forget
  await send("guest-memory-set", "协作者保存共享记忆");
  await findEventually("collaborator memory_set persisted", async () =>
    (await ownerLedger()).data.memories.find(m => m.id === "guest-shared-memory" && m.text === "周屿新增的团队记忆"));
  await send("guest-memory-forget", "协作者删除共享记忆");
  await findEventually("collaborator memory_forget deleted", async () =>
    !(await ownerLedger()).data.memories.some(m => m.id === "guest-shared-memory") ? true : undefined);

  // Collaborator folder_remember & folder_forget
  await send("guest-folder-remember", "协作者关联工作文件夹");
  await findEventually("collaborator folder_remember added", async () =>
    (await ownerLedger()).data.bots.find(b => b.id === bot)?.folders.includes(canonicalCollabFolder) ? true : undefined);
  await send("guest-folder-forget", "协作者解除工作文件夹");
  await findEventually("collaborator folder_forget removed", async () =>
    !(await ownerLedger()).data.bots.find(b => b.id === bot)?.folders.includes(canonicalCollabFolder) ? true : undefined);

  // Collaborator route_propose & confirming rule card
  await send("guest-route-propose", "协作者提出共享规矩");
  const guestRuleCard = await findEventually("collaborator rule card projected", () =>
    guest.events.flatMap(e => e.type === "thread.delta" ? e.attentions ?? [] : []).find(a => a.kind === "rule" && a.question.includes("协作者共享规矩")));
  assert.equal(guestRuleCard.viewerMayAnswer, true);
  await guest.app.command({ type: "attention.reply", requestId: "guest-confirm-rule", attentionId: guestRuleCard.id, value: "确认" });
  await findEventually("collaborator confirmed rule enabled", async () =>
    (await ownerLedger()).data.rules.find(r => r.name === "协作者共享规矩" && r.confirmed && r.enabled));

  // Collaborator routine_set, routine_list, routine_delete & confirming deletion card
  await send("guest-routine-set", "协作者新增共享例行");
  await findEventually("collaborator routine_set persisted", async () =>
    (await ownerLedger()).data.routines.find(r => r.id === "guest-e2e-routine"));
  await send("guest-routine-list", "协作者查看共享例行");
  await findEventually("collaborator routine_list returned routine", () =>
    ownerModels.requests.flat().find(m => m.role === "toolResult" && m.toolName === "routine_list" && JSON.stringify(m.content).includes("guest-e2e-routine")));
  await send("guest-routine-delete", "协作者删除共享例行");
  const guestRoutineDelCard = await findEventually("collaborator routine delete card projected", () =>
    guest.events.flatMap(e => e.type === "thread.delta" ? e.attentions ?? [] : []).find(a => a.routineDeletion?.id === "guest-e2e-routine"));
  assert.equal(guestRoutineDelCard.viewerMayAnswer, true);
  await guest.app.command({ type: "attention.reply", requestId: "guest-confirm-routine-del", attentionId: guestRoutineDelCard.id, value: "删除" });
  await findEventually("collaborator routine deleted", async () =>
    !(await ownerLedger()).data.routines.some(r => r.id === "guest-e2e-routine") ? true : undefined);

  // Collaborator work_start + approval card + work_send + work_reassign + work_cancel
  await send("guest-work", "开始共享审批演练");
  const work = await findEventually("work from guest source", async () => (await ownerLedger()).data.works.find(w => w.title === "共享排期演练"));
  assert.equal(work.requestedBy, guestAuthor);
  const card = await findEventually("guest's full approval on view", () => guest.events.findLast(e => e.type === "thread.delta" &&
    e.attentions?.some(a => a.kind === "approval" && a.requestedBy === guestAuthor && a.remoteRequest?.kind === "approval")));
  assert.equal(card.type, "thread.delta");
  const own = card.attentions?.find(a => a.kind === "approval" && a.requestedBy === guestAuthor && a.remoteRequest?.kind === "approval")!;
  assert.equal(own.viewerMayAnswer, true);
  assert.equal(own.requestedByName, "zhouyu");
  assert.deepEqual(own.remoteRequest, { kind: "approval", options: ["批准", "拒绝"] });
  await guest.app.command({ type: "attention.reply", requestId: "guest-approves", attentionId: own.id, value: "批准" });
  await findEventually("dispatcher continued after guest approval", () => dispatcher.approvals.find(a => a.reportId.startsWith("permission-")));
  const settled = await findEventually("guest approval recorded", async () => (await ownerLedger()).data.attentions.find(a => a.id.startsWith("report-attention:permission-") && a.state === "resolved"));
  assert.deepEqual(settled.answeredVia, { kind: "person", id: guestAuthor });
  assert.equal((await ownerLedger()).data.works.find(w => w.id === work.id)?.phase, "running");

  targetWorkIdForCollab = work.id;
  await send("guest-work-send", "协作者补充演练事项");
  await findEventually("collaborator work_send queued/delivered", async () =>
    (await ownerLedger()).data.works.find(w => w.id === work.id && w.guestTouched === true));
  await send("guest-work-reassign", "协作者改派演练事项");
  await findEventually("collaborator work_reassign switched to self", async () => {
    const l = await ownerLedger();
    const w = l.data.works.find(item => item.id === work.id);
    const a = l.data.assignments.find(item => item.id === w?.assignmentId);
    return a?.assignee === "self" ? true : undefined;
  });
  await send("guest-work-cancel", "协作者取消演练事项");
  await findEventually("collaborator work_cancel cancelled work", async () =>
    (await ownerLedger()).data.works.find(w => w.id === work.id && w.outcome === "cancelled"));

  // Ensure none of the collaborator business tools hit "此操作仅限所有者"
  const ownerOnlyToolErrors = ownerModels.requests.flat().filter(m =>
    m.role === "toolResult" && m.isError && JSON.stringify(m.content).includes("此操作仅限所有者"));
  assert.deepEqual(ownerOnlyToolErrors, []);

  const child = await owner.app.createWork(bot, { title: "子事项", goal: "承接审批演练", criteria: ["继承归属"], parentWorkId: work.id,
    assignee: dispatcher.id }, "child");
  assert.equal(child.requestedBy, guestAuthor);
  await owner.app.mutateState(l => {
    owner.app.openAttention(l, attention("guest-decision", "decision", { workId: child.id, question: "选择颜色", options: ["蓝色", "绿色"] }));
  });
  const decision = await findEventually("guest decision", () => guest.events.flatMap(e => e.type === "thread.delta" ? e.attentions ?? [] : []).find(a => a.id.endsWith("/guest-decision")));
  assert.equal(decision.viewerMayAnswer, true);
  await guest.app.command({ type: "attention.reply", requestId: "guest-decides", attentionId: decision.id, value: "蓝色" });
  assert.deepEqual((await ownerLedger()).data.attentions.find(a => a.id === "guest-decision")?.answeredVia, { kind: "person", id: guestAuthor });

  await owner.app.mutateState(l => { owner.app.openAttention(l, attention("remaining-guest-card", "decision", { workId: child.id, question: "等待所有者或受邀者" })); });
  const pending = await findEventually("remaining guest card", () => guest.events.flatMap(e => e.type === "thread.delta" ? e.attentions ?? [] : []).find(a => a.id.endsWith("/remaining-guest-card")));
  const libraryQuery: PanelQuery = { watch: crypto.randomUUID(), topic: "library" };
  const beforeRevoke = await queryPanel(libraryQuery);
  const pendingPanel = assert.rejects(queryPanel({ ...libraryQuery, after: beforeRevoke.version }), unavailable);
  await findEventually("open panel request", () => [...guestCommands["pendingRpc"].keys()].find(id => id.startsWith("panel:")));
  await owner.app.command({ type: "share.revoke", requestId: "owner-revokes", grantId: grant.grantId });
  await pendingPanel;
  const revoked = await findEventually("revoke event", () => guest.events.find(e => e.type === "share.revoked" && e.grant.grantId === grant.grantId));
  assert.ok(revoked.type === "share.revoked" && revoked.message?.includes("已停止分享"));
  await findEventually("guest window removed", () => guest.last() && !guest.last()!.bots.some(b => b.id === botId) ? true : undefined);
  await assert.rejects(send("post-revoke", "这条不能送达"), unavailable);
  await assert.rejects(panel("configuration"), unavailable);
  await assert.rejects(guest.app.command({ type: "attention.reply", attentionId: pending.id, requestId: "late-answer", value: "批准" }), unavailable);
  await assert.rejects(owner.app.answerAttentionAsBot(bot, { attentionId: "remaining-guest-card", answers: "确认",
    sourceMessageIds: [acceptedChat.id] }, "late-bot-answer"), ownerOnly);
  await owner.app.command({ type: "attention.reply", attentionId: "remaining-guest-card", requestId: "owner-finishes", value: "确认" });
  assert.equal((await ownerLedger()).data.attentions.find(a => a.id === "remaining-guest-card")?.state, "resolved");

  const second = await invitation("second-invite");
  assert.equal(second.type, "share.created");
  await guest.app.command({ type: "share.redeem", requestId: "second-import", link: second.link });
  const secondGrant = guest.events.find(e => e.type === "share.redeemed" && e.requestId === "second-import");
  assert.ok(secondGrant?.type === "share.redeemed");
  await findEventually("re-import projected", () => guest.last()?.bots.find(b => b.id === secondGrant.botId && b.doneWorkCount === 1));
  const relay = guestCommands["relay"]!;
  relay["controlWs"]!.close(1000, "verify active share reconnect");
  await findEventually("active share viewer offline", () => !guestCommands.isConnected && guest.last()?.bots.find(b =>
    b.id === secondGrant.botId && b.ownershipStatus === "remote_offline") || undefined);
  await findEventually("active share work summary restored on reconnect", () => guestCommands.isConnected && guest.last()?.bots.find(b =>
    b.id === secondGrant.botId && b.ownershipStatus === "remote_online" && b.recentDoneWorkIds?.[0]?.id === ownerWork.id) || undefined);
  const restored = await queryPanel({ topic: "work", item: ownerWork.id, watch: crypto.randomUUID() }, secondGrant.botId);
  assert.equal(restored.workDone, true);
  relay["controlWs"]!.close(1000, "verify offline revocation");
  await findEventually("guest offline", () => !guestCommands.isConnected ? true : undefined);
  await owner.app.command({ type: "share.revoke", requestId: "offline-revoke", grantId: secondGrant.grant.grantId });
  await findEventually("guest cleared grant on reconnect", () => guest.last()?.account?.connected && !guest.last()?.bots.some(b => b.id === secondGrant.botId) ? true : undefined);
  assert.ok(guest.events.some(e => e.type === "share.revoked" && e.grant.grantId === secondGrant.grant.grantId));
  const disposable = "deletable-share";
  await owner.app.command({ type: "bot.upsert", requestId: "create-disposable", bot: { id: disposable, name: "可删除共享 Bot" } });
  await owner.app.command({ type: "share.create", requestId: "invite-disposable", botId: disposable });
  const disposableInvite = owner.events.find(e => e.type === "share.created" && e.requestId === "invite-disposable");
  assert.ok(disposableInvite?.type === "share.created");
  await guest.app.command({ type: "share.redeem", requestId: "redeem-disposable", link: disposableInvite.link });
  await findEventually("disposable shared bot visible", () => guest.last()?.bots.find(b => b.name === "可删除共享 Bot"));
  await owner.app.command({ type: "bot.delete", requestId: "delete-shared", botId: disposable });
  const deleted = await findEventually("real Bot deletion revokes", () => guest.events.find(e => e.type === "share.revoked" && e.grant.botId === disposable));
  assert.ok(deleted.type === "share.revoked" && deleted.grant.revokedBy === "bot_deleted");
  t.diagnostic(`Denied ${refused} forwarded command types, ${dispatcher.approvals.length} actual dispatcher approval, pre-share image and file preview delivered, online/offline revocation and Bot deletion verified`);
});
