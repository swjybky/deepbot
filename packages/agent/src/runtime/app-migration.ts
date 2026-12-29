import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  configure,
  LiveDoc,
  type Conversation,
  type ConversationId,
  type EntryDraft,
  type EntryId,
  type Tx,
} from "@earendil-works/pi-durable";
import type { Assignment, Bot, Message, PreviewRef } from "../protocol.ts";
import { type ArchivedWork, archivedWorks, ledgerWithWork, restoreAllWorks } from "./work-archive.ts";
import { changed, copy, MessageArchivePageDoc, messageArchiveKey } from "../work/ledger.ts";
import { normalizeRoutine, normalizeRoutines } from "../work/routine.ts";
import { replaceBotInTeams } from "../bot/team.ts";
import { updateMcpBotAccess } from "../connectors/managed-mcp.ts";
import { chatImagePath } from "./chat-images.ts";
import { inspectPreviewSource, openPreviewSource } from "./preview-source.ts";
import { previewArtifactFile } from "./artifact-files.ts";
import { ctx } from "./conversation-values.ts";
import {
  archiveUnreferencedImages,
  atomicWriteBytes,
  collectBotImageIds,
  computeImageChecksums,
  computeWorkspaceChecksums,
  rewriteStructuredPaths,
  rewriteWorkspacePrefix,
  sha256Buffer,
  sha256Json,
} from "../multihost/bundle.ts";
import type { AppMultihostBridge } from "../multihost/manager.ts";
import { guestCanReadAttachment, ownerOnly, type GuestPrincipal } from "../multihost/share-access.ts";
import type {
  BotMigrationBundle,
  CutoverReceipt,
  FreezeReceipt,
  SerializedConversationEntry,
} from "../multihost/types.ts";
import type { DeepBotApp } from "./app.ts";

function rewriteAssignmentWorkspace(
  a: Assignment,
  oldWs: string,
  newWs: string,
  workerConvMap: ReadonlyMap<string, string>,
  overrides?: { botId?: string; threadId?: string; modelConfigId?: string },
): Assignment {
  const next = copy(a);
  if (overrides?.botId !== undefined) next.brief.botId = overrides.botId;
  if (overrides?.threadId !== undefined) next.brief.threadId = overrides.threadId;
  if (overrides?.modelConfigId !== undefined) next.brief.modelConfigId = overrides.modelConfigId;
  next.brief.cwd = rewriteWorkspacePrefix(next.brief.cwd, oldWs, newWs);
  next.brief.scope = rewriteWorkspacePrefix(next.brief.scope, oldWs, newWs);
  if (next.brief.dispatch) {
    if ("scope" in next.brief.dispatch && next.brief.dispatch.scope !== undefined) {
      next.brief.dispatch.scope = rewriteWorkspacePrefix(next.brief.dispatch.scope, oldWs, newWs);
    }
    if ("artifacts" in next.brief.dispatch && next.brief.dispatch.artifacts) {
      next.brief.dispatch.artifacts = next.brief.dispatch.artifacts.map((art) => ({
        ...art,
        ...(art.path ? { path: rewriteWorkspacePrefix(art.path, oldWs, newWs) } : {}),
      }));
    }
  }
  delete next.taskId;
  if (next.assignee === "self" && next.sessionRef?.conversationId) {
    next.sessionRef.conversationId = workerConvMap.get(next.sessionRef.conversationId) ?? next.sessionRef.conversationId;
  }
  return next;
}

function previewInputs(
  app: DeepBotApp,
  ref: PreviewRef,
  active: () => boolean,
  options?: { local?: boolean; guest?: GuestPrincipal },
) {
  return {
    ref,
    active,
    local: options?.local === true && !options.guest,
    guest: Boolean(options?.guest),
    hostId: app.multihost.hostId,
    dataDir: app.options.dataDir,
    images: app.imageProcessor,
    ledger: (workId?: string) => ledgerWithWork(app, workId),
    message: async (id: string, thread: string) => {
      const message = await app.findMessage(id, thread);
      if (message && options?.guest && !guestCanReadAttachment(options.guest, message, (await app.ledgerSnapshot()).data.attentions)) return undefined;
      return message;
    },
    roots: (bot: Bot, l: Awaited<ReturnType<DeepBotApp["ledgerSnapshot"]>>) => app.rootsOf(bot, l),
    assertOwner: (bot: Bot) => app.multihost.assertBotExecutable(bot),
  };
}

export function createMultihostBridge(app: DeepBotApp): AppMultihostBridge {
  return {
    dataDir: app.options.dataDir,
    hostGuardEnv: app.options.hostGuardEnv ?? process.env,
    emitRaw: (event) => {
      if (event.type === "snapshot") app.wakePump();
      app.options.emit?.(event);
    },
    readLocalSeq: async () => app.sequence(),
    hasLocalBot: async (botId) => (await app.ledgerSnapshot()).data.bots.some((b) => b.id === botId),
    hasLocalMessage: async (messageId) => (await app.ledgerSnapshot()).data.messages.some((m) => m.id === messageId),
    findLocalBot: async (botId) => {
      const l = await app.ledgerSnapshot();
      const bot = l.data.bots.find((b) => b.id === botId);
      return { ...(bot ? { bot: copy(bot) } : {}), seq: l.seq };
    },
    readLocalState: async () => {
      const l = await app.ledgerSnapshot();
      return {
        seq: l.seq,
        snapshot: {
          ...copy(l.data),
          localAgents: app.localAgents.statuses(),
          skills: app.skills.entries(),
          skillsFolder: app.skills.root,
        },
        localBootstrapped: Boolean(l.localBootstrapped),
        knownRemoteBotIds: copy(l.knownRemoteBotIds ?? []),
      };
    },
    syncLocalBotsMetadata: async (updates, knownRemoteBotIds) => {
      if (app.closing) return;
      await app.mutateState((l) => {
        let touched = false;
        for (const bot of l.data.bots) {
          const patch = updates.get(bot.id);
          if (!patch) continue;
          const before = JSON.stringify({
            homeHostId: bot.homeHostId,
            ownerEpoch: bot.ownerEpoch,
            placement: bot.placement,
            migratable: bot.migratable,
            ownershipStatus: bot.ownershipStatus,
          });
          if (patch.homeHostId !== undefined) bot.homeHostId = patch.homeHostId;
          if (patch.ownerEpoch !== undefined) bot.ownerEpoch = patch.ownerEpoch;
          if (patch.placement !== undefined) bot.placement = patch.placement;
          if (patch.migratable !== undefined) bot.migratable = patch.migratable;
          if (patch.ownershipStatus !== undefined) bot.ownershipStatus = patch.ownershipStatus;
          const after = JSON.stringify({
            homeHostId: bot.homeHostId,
            ownerEpoch: bot.ownerEpoch,
            placement: bot.placement,
            migratable: bot.migratable,
            ownershipStatus: bot.ownershipStatus,
          });
          if (before !== after) touched = true;
        }
        if (knownRemoteBotIds) {
          const merged = [...new Set([...(l.knownRemoteBotIds ?? []), ...knownRemoteBotIds])].sort();
          if (JSON.stringify(l.knownRemoteBotIds ?? []) !== JSON.stringify(merged)) {
            l.knownRemoteBotIds = merged;
            touched = true;
          }
        }
        if (touched) changed(l);
      });
    },
    executeLocalCommand: (cmd) => app.executeLocalCommand(cmd, true),
    localExecutorEnvironment: () => app.localExecutorEnvironment(),
    executeGuestCommand: (cmd, principal) => app.executeLocalCommand({
      ...cmd,
      requestId: `share:${principal.grantId}:${createHash("sha256").update(cmd.requestId).digest("hex")}`,
    }, true, principal),
    syncLocalShareCounts: counts => app.mutateState(l => {
      for (const bot of l.data.bots) {
        const guests = counts.get(bot.id) ?? 0;
        if (guests) {
          if (bot.share?.role === "owner" && bot.share.guests === guests) continue;
          bot.share = { role: "owner", guests };
        } else {
          if (!bot.share) continue;
          delete bot.share;
        }
        changed(l);
      }
    }),
    pendingShareDeletions: async () => (await app.ledgerSnapshot()).pendingShareDeletions ?? [],
    completeShareDeletion: deletion => app.mutateState(l => {
      l.pendingShareDeletions = l.pendingShareDeletions?.filter(entry => entry.botId !== deletion.botId || entry.ownerEpoch !== deletion.ownerEpoch ||
        entry.accountId !== deletion.accountId || entry.coordinatorUrl !== deletion.coordinatorUrl) ?? [];
    }),
    readPanelState: async () => ({
      ...(await app.ledgerSnapshot()).data,
      skills: app.skills.entries(),
      skillsFolder: app.skills.root,
    }),
    readPanelReports: owners => app.detailReports(owners),
    readLocalThreadHistory: (threadId, beforeMessageId, limit) =>
      app.readThreadHistory(threadId, beforeMessageId, limit),
    readLocalPeerHistory: (threadId, beforeMessageId, limit, authorize, guest) =>
      app.readPeerThreadHistory(threadId, beforeMessageId, limit, authorize, guest),
    openPreview: (ref, active, options) => openPreviewSource(previewInputs(app, ref, active, options)),
    inspectPreview: (ref, active, options) => inspectPreviewSource(previewInputs(app, ref, active, options)),
    readLocalArtifactPreview: async (artifactId) => {
      const l = await app.ledgerSnapshot();
      const artifact = l.data.artifacts.find((item) => item.id === artifactId);
      const work = artifact && l.data.works.find((item) => item.id === artifact.workId);
      if (!artifact?.path || !work) throw new Error("找不到可读取的文件产物");
      const file = await previewArtifactFile(app.artifactContext(l, work), artifact.path);
      return { file, seq: l.seq };
    },
    readLocalMessageImage: async (messageId, imageId, guest) => {
      const message = await app.findMessage(messageId, guest ? `dm:${guest.botId}` : undefined);
      const { data } = await app.ledgerSnapshot();
      if (guest && (!message || !guestCanReadAttachment(guest, message, data.attentions))) throw ownerOnly();
      const owner = data.bots.find(b => b.threadId === message?.threadId);
      if (!owner || (owner.homeHostId && owner.homeHostId !== app.multihost.hostId)) throw new Error("图片所属会话不可用");
      app.multihost.assertBotExecutable(owner);
      const image = message?.images?.find((i) => i.id === imageId);
      if (!image) throw new Error("找不到该消息的图片");
      const bytes = await readFile(chatImagePath(app.options.dataDir, image.id));
      return { mimeType: image.mimeType, bytes, sha256: sha256Buffer(bytes) };
    },
    countBotInFlight: (botId) => countBotInFlight(app, botId),
    exportBotBundle: (params) => exportBotBundle(app, params),
    activateStagedBot: (params) => activateStagedBot(app, params),
    archiveAndEvictBot: (params) => archiveAndEvictBot(app, params),
    promoteLocalBot: (params) => promoteLocalBot(app, params),
  };
}

export async function countBotInFlight(app: DeepBotApp, botId: string): Promise<number> {
  const l = await app.ledgerSnapshot();
  const bot = l.data.bots.find((b) => b.id === botId);
  if (!bot) return 0;
  const thread = l.data.threads.find((t) => t.id === bot.threadId);
  const live = thread
    ? await app.harness.snapshot(LiveDoc, Number(thread.conversationId) as ConversationId, ctx)
    : undefined;
  const workIds = new Set(l.data.works.filter((w) => w.ownerBotId === bot.id).map((w) => w.id));
  const assignmentIds = new Set(l.data.assignments.filter((a) => workIds.has(a.workId)).map((a) => a.id));
  let count = 0;
  if (live?.run) count += 1;
  if (app.agyRuntime.hasActiveFrontTurn(bot.threadId)) count += 1;
  if (l.data.typing[bot.threadId]) count += 1;
  count += l.data.works.filter((w) => w.ownerBotId === bot.id && w.state !== "ended").length;
  count += l.data.assignments.filter((a) => workIds.has(a.workId) && a.state !== "ended").length;
  count += l.inbox.filter((i) => i.threadId === bot.threadId).length;
  count += l.effects.filter((e) => assignmentIds.has(e.assignmentId)).length;
  return count;
}

async function serializeConversationEntries(app: DeepBotApp, cid: ConversationId): Promise<SerializedConversationEntry[]> {
  const conv = await app.harness.conversation(cid, ctx);
  if (!conv) return [];
  const collected: SerializedConversationEntry[] = [];
  let cursor: Parameters<Conversation["entries"]>[2];
  for (;;) {
    const page = await conv.entries({ order: "ascending" }, 250, cursor, ctx);
    for (const e of page.items) {
      collected.push({
        id: Number(e.id),
        kind: e.kind,
        ...(e.model !== undefined ? { model: copy(e.model) } : {}),
        ...(e.data !== undefined ? { data: copy(e.data) } : {}),
        ...(e.head !== undefined ? { head: Number(e.head) } : {}),
        ...(e.edits !== undefined
          ? {
              edits: e.edits.map((ed) => ({
                ...copy(ed),
                target: Number(ed.target),
              })),
            }
          : {}),
      });
    }
    if (!page.next) break;
    cursor = page.next;
  }
  return collected;
}

async function cloneEntriesIntoNewConversation(
  tx: Tx,
  entries: readonly SerializedConversationEntry[],
  oldWs: string,
  newWs: string,
): Promise<{ newCid: ConversationId; idMap: Map<number, EntryId>; lastEntryId?: EntryId }> {
  const newConv = await tx.createConversation({ ownership: { kind: "ownerless" } });
  const idMap = new Map<number, EntryId>();
  let lastEntryId: EntryId | undefined;
  for (const e of entries) {
    const rewrittenModel = e.model !== undefined ? rewriteStructuredPaths(e.model, oldWs, newWs) : undefined;
    const rewrittenData = e.data !== undefined ? rewriteStructuredPaths(e.data, oldWs, newWs) : undefined;
    const mappedHead =
      e.head === undefined ? undefined : e.head === e.id ? ("self" as const) : idMap.get(e.head);
    const mappedEdits: NonNullable<EntryDraft["edits"]> | undefined = e.edits?.map((ed) => {
      const target = idMap.get(ed.target) ?? (Number(ed.target) as EntryId);
      return ed.action === "omit"
        ? { target, action: "omit" as const }
        : {
            target,
            action: "replace" as const,
            messages: (Array.isArray(ed.messages) ? copy(ed.messages) : []) as NonNullable<EntryDraft["model"]>,
          };
    });
    const draft: EntryDraft = {
      kind: e.kind,
      ...(rewrittenModel !== undefined ? { model: rewrittenModel as NonNullable<EntryDraft["model"]> } : {}),
      ...(rewrittenData !== undefined ? { data: rewrittenData as NonNullable<EntryDraft["data"]> } : {}),
      ...(mappedHead !== undefined ? { head: mappedHead } : {}),
      ...(mappedEdits !== undefined ? { edits: mappedEdits } : {}),
    };
    const appended = await tx.appendEntry(newConv.id, draft);
    idMap.set(e.id, appended.id);
    lastEntryId = appended.id;
  }
  return { newCid: newConv.id, idMap, ...(lastEntryId !== undefined ? { lastEntryId } : {}) };
}

export async function exportBotBundle(
  app: DeepBotApp,
  params: {
    migrationId: string;
    botId: string;
    fromHostId: string;
    toHostId: string;
    expectedEpoch: number;
    targetEpoch: number;
  },
): Promise<{
  bundle: BotMigrationBundle;
  imagePaths: Map<string, string>;
  workspaceDir: string;
}> {
  const l = await app.ledger();
  const bot = l.data.bots.find((b) => b.id === params.botId);
  if (!bot) throw new Error("找不到要导出的 Bot");
  const thread = l.data.threads.find((t) => t.id === bot.threadId);
  if (!thread) throw new Error("找不到 Bot 的常驻会话");

  const archiveMeta = l.messageArchives?.[thread.id];
  const archivedPages: { chunkIndex: number; messages: Message[] }[] = [];
  for (let i = 0; i < (archiveMeta?.chunkCount ?? 0); i += 1) {
    const page = await app.harness.snapshot(
      MessageArchivePageDoc,
      app.root.id,
      messageArchiveKey(thread.id, i),
      ctx,
    );
    if (page) archivedPages.push({ chunkIndex: i, messages: copy(page.messages) });
  }

  const frontEntries = await serializeConversationEntries(app, Number(thread.conversationId) as ConversationId);
  // Archived works travel as ordinary rows; the receiving ledger archives them again by its own window.
  const older: ArchivedWork[] = [];
  for await (const entry of archivedWorks(app, bot.id)) older.unshift(entry);
  const works = [...older.map((e) => e.work), ...l.data.works.filter((w) => w.ownerBotId === bot.id || w.threadId === thread.id)];
  const workIds = new Set(works.map((w) => w.id));
  const assignments = [...older.flatMap((e) => e.assignments), ...l.data.assignments.filter((a) => workIds.has(a.workId))];
  const assignmentIds = new Set(assignments.map((a) => a.id));

  const workers: Record<string, { oldConversationId: string; entries: SerializedConversationEntry[] }> = {};
  for (const a of assignments) {
    const oldCid = a.sessionRef?.conversationId;
    if (a.assignee === "self" && oldCid && !oldCid.startsWith("agy:") && !(oldCid in workers)) {
      workers[oldCid] = {
        oldConversationId: oldCid,
        entries: await serializeConversationEntries(app, Number(oldCid) as ConversationId),
      };
    }
  }

  const liveMessages = l.data.messages.filter((m) => m.threadId === thread.id);
  const allMessages = [...archivedPages.flatMap((p) => p.messages), ...liveMessages];
  const imageIds = collectBotImageIds(allMessages);
  const imageChecksums = computeImageChecksums(app.options.dataDir, imageIds);
  const imagePaths = new Map<string, string>();
  for (const id of Object.keys(imageChecksums)) {
    imagePaths.set(id, chatImagePath(app.options.dataDir, id));
  }
  const workspaceChecksums = computeWorkspaceChecksums(bot.workspace);
  const cfg = l.data.modelConfigs.find((c) => c.id === bot.modelConfigId);
  const modelHint = {
    provider: cfg?.provider ?? app.options.provider,
    model: cfg?.model ?? app.options.modelId,
    api: cfg?.api ?? "test",
    name: cfg?.name ?? "默认模型",
  };

  const bundleWithoutSha = {
    schemaVersion: 1 as const,
    migrationId: params.migrationId,
    sourceHostId: params.fromHostId,
    targetHostId: params.toHostId,
    sourceEpoch: params.expectedEpoch,
    targetEpoch: params.targetEpoch,
    exportedAt: Date.now(),
    bot: copy(bot),
    modelHint,
    thread: copy(thread),
    liveMessages: copy(liveMessages),
    archivedPages,
    ...(archiveMeta ? { archiveMeta: copy(archiveMeta) } : {}),
    works: copy(works),
    assignments: copy(assignments),
    artifacts: copy([...older.flatMap((e) => e.artifacts), ...l.data.artifacts.filter((a) => workIds.has(a.workId))]),
    attentions: copy(l.data.attentions.filter((a) => a.botId === bot.id || a.threadId === thread.id)),
    rules: copy(l.data.rules.filter((r) => r.botId === bot.id)),
    routines: copy(l.data.routines.filter((r) => r.botId === bot.id)),
    memories: copy(l.data.memories.filter((m) => m.botId === bot.id)),
    reports: copy([...older.flatMap((e) => e.reports), ...l.reports.filter((r) => assignmentIds.has(r.assignmentId))]),
    approvals: copy(l.approvals.filter((a) => workIds.has(a.workId))),
    conversations: {
      foreground: {
        oldConversationId: thread.conversationId,
        entries: frontEntries,
      },
      workers,
    },
    imageChecksums,
    workspaceChecksums,
  };
  const manifestSha256 = sha256Json(bundleWithoutSha);
  return {
    bundle: { ...bundleWithoutSha, manifestSha256 },
    imagePaths,
    workspaceDir: bot.workspace,
  };
}

export async function activateStagedBot(
  app: DeepBotApp,
  params: {
    migrationId: string;
    bundle: BotMigrationBundle;
    stagedDir: string;
    freezeReceipt: FreezeReceipt;
    cutoverReceipt: CutoverReceipt;
    localHostId: string;
  },
): Promise<{ seq: number }> {
  if (params.freezeReceipt.inFlightCount !== 0 || params.freezeReceipt.migrationId !== params.migrationId) {
    throw new Error("缺少有效停稳冻结证明，拒绝在目标机激活");
  }
  if (params.cutoverReceipt.migrationId !== params.migrationId || params.cutoverReceipt.homeHostId !== params.localHostId) {
    throw new Error("缺少权威所有权切换证明，拒绝在目标机激活");
  }

  const pre = await app.ledgerSnapshot();
  const existing = pre.data.bots.find((b) => b.id === params.bundle.bot.id);
  if (existing && existing.homeHostId === params.localHostId && (existing.ownerEpoch ?? 0) >= params.cutoverReceipt.ownerEpoch) {
    return { seq: pre.seq };
  }

  // Publish verified images & workspace files atomically before committing ledger.
  mkdirSync(join(app.options.dataDir, "chat-images"), { recursive: true, mode: 0o700 });
  for (const [imgId, meta] of Object.entries(params.bundle.imageChecksums)) {
    const stagedFile = join(params.stagedDir, "images", imgId.replace(/[^a-zA-Z0-9._-]/g, "_"));
    const bytes = readFileSync(stagedFile);
    if (bytes.length !== meta.bytes || sha256Buffer(bytes) !== meta.sha256) {
      throw new Error(`目标激活前图片完整性校验失败：${imgId}`);
    }
    atomicWriteBytes(chatImagePath(app.options.dataDir, imgId), bytes, 0o600);
  }

  const newWorkspace = app.workspaceOf(params.bundle.bot.id);
  mkdirSync(newWorkspace, { recursive: true, mode: 0o700 });
  for (const [relPath, meta] of Object.entries(params.bundle.workspaceChecksums)) {
    const stagedWs = join(params.stagedDir, "workspace", relPath);
    const bytes = readFileSync(stagedWs);
    if (bytes.length !== meta.bytes || sha256Buffer(bytes) !== meta.sha256) {
      throw new Error(`目标激活前工作区文件校验失败：${relPath}`);
    }
    atomicWriteBytes(join(newWorkspace, relPath), bytes, 0o600);
  }

  const seq = await app.mutate(async (l, tx) => {
    const already = l.data.bots.find((b) => b.id === params.bundle.bot.id);
    if (already && already.homeHostId === params.localHostId && (already.ownerEpoch ?? 0) >= params.cutoverReceipt.ownerEpoch) {
      return l.seq;
    }

    if (already) await restoreAllWorks(app, tx, l, already.id);
    const oldWs = params.bundle.bot.workspace;
    const matchedModelConfigId =
      l.data.modelConfigs.find(
        (c) => c.provider === params.bundle.modelHint.provider && c.model === params.bundle.modelHint.model,
      )?.id ?? l.data.defaultModelConfigId;

    for (const page of params.bundle.archivedPages) {
      const chunkDoc = await tx.doc(
        MessageArchivePageDoc,
        app.root.id,
        messageArchiveKey(params.bundle.thread.id, page.chunkIndex),
        null,
      );
      chunkDoc.messages = copy(page.messages);
      app.rememberChunkHints(params.bundle.thread.id, page.chunkIndex, page.messages);
    }

    const clonedFront = await cloneEntriesIntoNewConversation(
      tx,
      params.bundle.conversations.foreground.entries,
      oldWs,
      newWorkspace,
    );
    const workerConvMap = new Map<string, string>();
    for (const [oldCid, wData] of Object.entries(params.bundle.conversations.workers)) {
      const clonedWorker = await cloneEntriesIntoNewConversation(tx, wData.entries, oldWs, newWorkspace);
      workerConvMap.set(oldCid, String(clonedWorker.newCid));
    }

    const importedBot: Bot = {
      ...copy(params.bundle.bot),
      workspace: newWorkspace,
      modelConfigId: matchedModelConfigId,
      folders: [],
      detachedFolders: [...(params.bundle.bot.detachedFolders ?? []), ...params.bundle.bot.folders],
      homeHostId: params.localHostId,
      ownerEpoch: params.cutoverReceipt.ownerEpoch,
      placement: "active",
      migratable: true,
      ownershipStatus: "active",
    };
    const importedThread = { ...copy(params.bundle.thread), conversationId: String(clonedFront.newCid) };
    const importedWorks = params.bundle.works.map((w) => ({
      ...copy(w),
      cwd: rewriteWorkspacePrefix(w.cwd, oldWs, newWorkspace),
      scope: rewriteWorkspacePrefix(w.scope, oldWs, newWorkspace),
    }));
    const importedAssignments = params.bundle.assignments.map((a) =>
      rewriteAssignmentWorkspace(a, oldWs, newWorkspace, workerConvMap, { modelConfigId: matchedModelConfigId }),
    );
    const importedArtifacts = params.bundle.artifacts.map((art) => ({
      ...copy(art),
      ...(art.path ? { path: rewriteWorkspacePrefix(art.path, oldWs, newWorkspace) } : {}),
    }));

    await configure(tx, clonedFront.newCid, {
      ...app.frontAgent(importedBot, l),
      maxTurns: l.data.settings.foregroundMaxTurns,
    });

    if (already) {
      l.data.bots[l.data.bots.indexOf(already)] = importedBot;
      const existingThreadIdx = l.data.threads.findIndex((t) => t.id === importedThread.id);
      if (existingThreadIdx >= 0) l.data.threads[existingThreadIdx] = importedThread;
      else l.data.threads.push(importedThread);
    } else {
      l.data.bots.push(importedBot);
      l.data.threads.push(importedThread);
    }
    l.data.messages = l.data.messages
      .filter((m) => m.threadId !== importedThread.id)
      .concat(copy(params.bundle.liveMessages));
    const existingWorkIds = new Set(importedWorks.map((w) => w.id));
    l.data.works = l.data.works.filter((w) => !existingWorkIds.has(w.id)).concat(importedWorks);
    const existingAssignmentIds = new Set(importedAssignments.map((a) => a.id));
    l.data.assignments = l.data.assignments.filter((a) => !existingAssignmentIds.has(a.id)).concat(importedAssignments);
    const existingArtifactIds = new Set(importedArtifacts.map((a) => a.id));
    l.data.artifacts = l.data.artifacts.filter((a) => !existingArtifactIds.has(a.id)).concat(importedArtifacts);
    l.data.attentions = l.data.attentions.filter((a) => a.botId !== importedBot.id).concat(copy(params.bundle.attentions));
    l.data.rules = l.data.rules.filter((r) => r.botId !== importedBot.id).concat(copy(params.bundle.rules));
    l.data.routines = l.data.routines.filter((r) => r.botId !== importedBot.id).concat(normalizeRoutines(params.bundle.routines));
    l.data.memories = l.data.memories.filter((m) => m.botId !== importedBot.id).concat(copy(params.bundle.memories));
    l.reports.push(...copy(params.bundle.reports.filter((r) => !l.reports.some((er) => er.id === r.id))));
    l.approvals.push(...copy(params.bundle.approvals.filter((a) => !l.approvals.some((ea) => ea.id === a.id))));
    if (params.bundle.archiveMeta) {
      l.messageArchives = { ...(l.messageArchives ?? {}), [importedThread.id]: copy(params.bundle.archiveMeta) };
    }
    if (clonedFront.lastEntryId !== undefined) {
      l.projectedEntries[importedThread.id] = String(clonedFront.lastEntryId);
    }
    updateMcpBotAccess(l, importedBot.id, true);
    l.knownRemoteBotIds = (l.knownRemoteBotIds ?? []).filter((id) => id !== importedBot.id);
    l.localBootstrapped = true;
    app.syncThreadHistorySummary(l);
    changed(l);
    return l.seq;
  });
  return { seq };
}

export async function archiveAndEvictBot(
  app: DeepBotApp,
  params: {
    botId: string;
    migrationId: string;
    targetHostId: string;
    targetEpoch: number;
  },
): Promise<{ seq: number }> {
  const pre = await app.ledgerSnapshot();
  const targetBot = pre.data.bots.find((b) => b.id === params.botId);
  if (!targetBot) return { seq: pre.seq };

  const archivedMsgs: Message[] = [];
  const archiveMetaPre = pre.messageArchives?.[targetBot.threadId];
  for (let i = 0; i < (archiveMetaPre?.chunkCount ?? 0); i += 1) {
    const page = await app.harness.snapshot(
      MessageArchivePageDoc,
      app.root.id,
      messageArchiveKey(targetBot.threadId, i),
      ctx,
    );
    if (page) archivedMsgs.push(...page.messages);
  }
  const evictedImageIds = collectBotImageIds([
    ...archivedMsgs,
    ...pre.data.messages.filter((m) => m.threadId === targetBot.threadId),
  ]);

  const archiveRoot = join(
    app.options.dataDir,
    "archive",
    "migrations",
    params.migrationId,
    params.botId.replace(/[^a-zA-Z0-9_-]/g, "_"),
  );
  mkdirSync(archiveRoot, { recursive: true, mode: 0o700 });
  atomicWriteBytes(
    join(archiveRoot, "manifest.json"),
    Buffer.from(
      JSON.stringify(
        {
          botId: targetBot.id,
          botName: targetBot.name,
          migrationId: params.migrationId,
          targetHostId: params.targetHostId,
          targetEpoch: params.targetEpoch,
          archivedAt: Date.now(),
          messageCount: archivedMsgs.length + pre.data.messages.filter((m) => m.threadId === targetBot.threadId).length,
        },
        null,
        2,
      ),
      "utf8",
    ),
    0o600,
  );

  const { seq, survivingBots, survivingMessages, survivingArchiveMetas } = await app.mutate(async (l, tx) => {
    const bot = l.data.bots.find((b) => b.id === params.botId);
    if (!bot) {
      return {
        seq: l.seq,
        survivingBots: copy(l.data.bots),
        survivingMessages: copy(l.data.messages),
        survivingArchiveMetas: [] as { threadId: string; chunkCount: number }[],
      };
    }

    await restoreAllWorks(app, tx, l, bot.id);
    const works = l.data.works.filter((w) => w.ownerBotId === bot.id || w.threadId === bot.threadId);
    const workIds = new Set(works.map((w) => w.id));
    const assignmentIds = new Set(l.data.assignments.filter((a) => workIds.has(a.workId)).map((a) => a.id));

    const archives = l.messageArchives;
    const meta = archives?.[bot.threadId];
    if (meta && archives) {
      for (let i = 0; i < meta.chunkCount; i += 1) {
        await tx.retireDoc(MessageArchivePageDoc, app.root.id, messageArchiveKey(bot.threadId, i));
      }
      delete archives[bot.threadId];
    }
    if (l.data.threadHistory) delete l.data.threadHistory[bot.threadId];
    for (const [id, hint] of app.messageChunkHint) {
      if (hint.threadId === bot.threadId) app.messageChunkHint.delete(id);
    }

    l.data.bots = l.data.bots.filter((b) => b.id !== bot.id);
    // Do NOT strip bot.id from surviving supervisors' memberBotIds: it remains usable cross-host!
    l.knownRemoteBotIds = [...new Set([...(l.knownRemoteBotIds ?? []), bot.id])];
    updateMcpBotAccess(l, bot.id, false);
    l.data.threads = l.data.threads.filter((t) => t.id !== bot.threadId);
    l.data.messages = l.data.messages.filter((m) => m.threadId !== bot.threadId);
    l.data.works = l.data.works.filter((w) => !workIds.has(w.id));
    l.data.assignments = l.data.assignments.filter((a) => !assignmentIds.has(a.id));
    l.data.artifacts = l.data.artifacts.filter((a) => !workIds.has(a.workId));
    l.data.attentions = l.data.attentions.filter((a) => a.botId !== bot.id && a.threadId !== bot.threadId);
    l.data.rules = l.data.rules.filter((r) => r.botId !== bot.id);
    l.data.routines = l.data.routines.filter((r) => r.botId !== bot.id);
    l.data.memories = l.data.memories.filter((m) => m.botId !== bot.id);
    l.reports = l.reports.filter((r) => !assignmentIds.has(r.assignmentId));
    l.approvals = l.approvals.filter((a) => !workIds.has(a.workId));
    l.inbox = l.inbox.filter((i) => i.threadId !== bot.threadId);
    l.effects = l.effects.filter((e) => !assignmentIds.has(e.assignmentId));
    delete l.projectedEntries[bot.threadId];
    delete l.data.typing[bot.threadId];
    if (l.data.chatActivity) delete l.data.chatActivity[bot.threadId];
    if (l.data.chatTools) delete l.data.chatTools[bot.threadId];
    delete l.data.errors[bot.threadId];
    if (l.activeSources) delete l.activeSources[bot.threadId];
    l.localBootstrapped = true;
    app.syncThreadHistorySummary(l);
    changed(l);
    const survivingArchiveMetas = l.data.bots
      .map((b) => ({ threadId: b.threadId, chunkCount: l.messageArchives?.[b.threadId]?.chunkCount ?? 0 }))
      .filter((x) => x.chunkCount > 0);
    return {
      seq: l.seq,
      survivingBots: copy(l.data.bots),
      survivingMessages: copy(l.data.messages),
      survivingArchiveMetas,
    };
  });

  const survivingArchivedMsgs: Message[] = [];
  for (const meta of survivingArchiveMetas) {
    for (let i = 0; i < meta.chunkCount; i += 1) {
      const page = await app.harness.snapshot(
        MessageArchivePageDoc,
        app.root.id,
        messageArchiveKey(meta.threadId, i),
        ctx,
      );
      if (page) survivingArchivedMsgs.push(...page.messages);
    }
  }

  if (existsSync(targetBot.workspace)) {
    renameSync(targetBot.workspace, join(archiveRoot, "workspace"));
  }
  archiveUnreferencedImages({
    dataDir: app.options.dataDir,
    evictedImageIds,
    survivingBots,
    survivingMessages: [...survivingArchivedMsgs, ...survivingMessages],
    archiveDir: join(archiveRoot, "chat-images"),
  });
  return { seq };
}

export async function promoteLocalBot(
  app: DeepBotApp,
  params: {
    oldBotId: string;
    newBotId: string;
    localHostId: string;
    migratable: boolean;
    ownerEpoch: number;
  },
): Promise<{ newBot: Bot; seq: number }> {
  const exported = await exportBotBundle(app, {
    migrationId: `promote:${params.oldBotId}:${params.newBotId}`,
    botId: params.oldBotId,
    fromHostId: params.localHostId,
    toHostId: params.localHostId,
    expectedEpoch: 0,
    targetEpoch: params.ownerEpoch,
  });
  const oldBot = exported.bundle.bot;
  const oldThreadId = oldBot.threadId;
  const newThreadId = `dm:${params.newBotId}`;
  const newWorkspace = app.workspaceOf(params.newBotId);

  mkdirSync(newWorkspace, { recursive: true, mode: 0o700 });
  for (const rel of Object.keys(exported.bundle.workspaceChecksums)) {
    const dst = join(newWorkspace, rel);
    mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
    copyFileSync(join(oldBot.workspace, rel), dst);
  }

  const { newBot, seq } = await app.mutateState(async (l, tx) => {
    for (const page of exported.bundle.archivedPages) {
      const chunkDoc = await tx.doc(
        MessageArchivePageDoc,
        app.root.id,
        messageArchiveKey(newThreadId, page.chunkIndex),
        null,
      );
      chunkDoc.messages = page.messages.map((m) => ({ ...copy(m), threadId: newThreadId }));
      app.rememberChunkHints(newThreadId, page.chunkIndex, chunkDoc.messages);
    }

    const clonedFront = await cloneEntriesIntoNewConversation(
      tx,
      exported.bundle.conversations.foreground.entries,
      oldBot.workspace,
      newWorkspace,
    );
    const workerConvMap = new Map<string, string>();
    for (const [oldCid, wData] of Object.entries(exported.bundle.conversations.workers)) {
      const clonedWorker = await cloneEntriesIntoNewConversation(tx, wData.entries, oldBot.workspace, newWorkspace);
      workerConvMap.set(oldCid, String(clonedWorker.newCid));
    }

    const promotedBot: Bot = {
      ...copy(oldBot),
      id: params.newBotId,
      threadId: newThreadId,
      workspace: newWorkspace,
      homeHostId: params.localHostId,
      ownerEpoch: params.ownerEpoch,
      placement: "active",
      migratable: params.migratable,
      ownershipStatus: "active",
    };

    await restoreAllWorks(app, tx, l, oldBot.id);
    const oldWorkIds = new Set(exported.bundle.works.map((w) => w.id));
    const oldAssignmentIds = new Set(exported.bundle.assignments.map((a) => a.id));

    for (let i = 0; i < (exported.bundle.archiveMeta?.chunkCount ?? 0); i += 1) {
      await tx.retireDoc(MessageArchivePageDoc, app.root.id, messageArchiveKey(oldThreadId, i));
    }
    if (l.messageArchives) {
      delete l.messageArchives[oldThreadId];
      if (exported.bundle.archiveMeta) {
        l.messageArchives[newThreadId] = copy(exported.bundle.archiveMeta);
      }
    }

    for (const b of l.data.bots) {
      if (b.memberBotIds?.includes(oldBot.id)) {
        b.memberBotIds = b.memberBotIds.map((id) => (id === oldBot.id ? params.newBotId : id));
      }
    }
    replaceBotInTeams(l.data.teams, oldBot.id, params.newBotId);
    if (l.activeRelays) delete l.activeRelays[oldThreadId];

    l.data.bots = l.data.bots.filter((b) => b.id !== oldBot.id).concat(promotedBot);
    l.data.threads = l.data.threads.filter((t) => t.id !== oldThreadId).concat({
      id: newThreadId,
      kind: "dm",
      members: [
        { kind: "person", id: "me" },
        { kind: "bot", id: params.newBotId },
      ],
      conversationId: String(clonedFront.newCid),
    });
    l.data.messages = l.data.messages
      .filter((m) => m.threadId !== oldThreadId)
      .concat(
        exported.bundle.liveMessages.map((m) => ({
          ...copy(m),
          threadId: newThreadId,
          ...(m.author.kind === "bot" && m.author.id === oldBot.id ? { author: { kind: "bot", id: params.newBotId } } : {}),
        })),
      );
    l.data.works = l.data.works
      .filter((w) => !oldWorkIds.has(w.id))
      .concat(
        exported.bundle.works.map((w) => ({
          ...copy(w),
          ownerBotId: params.newBotId,
          threadId: newThreadId,
          cwd: rewriteWorkspacePrefix(w.cwd, oldBot.workspace, newWorkspace),
          scope: rewriteWorkspacePrefix(w.scope, oldBot.workspace, newWorkspace),
        })),
      );
    l.data.assignments = l.data.assignments
      .filter((a) => !oldAssignmentIds.has(a.id))
      .concat(
        exported.bundle.assignments.map((a) =>
          rewriteAssignmentWorkspace(a, oldBot.workspace, newWorkspace, workerConvMap, {
            botId: params.newBotId,
            threadId: newThreadId,
          }),
        ),
      );
    l.data.attentions = l.data.attentions
      .filter((a) => a.botId !== oldBot.id)
      .concat(exported.bundle.attentions.map((a) => ({ ...copy(a), botId: params.newBotId, threadId: newThreadId })));
    l.data.rules = l.data.rules
      .filter((r) => r.botId !== oldBot.id)
      .concat(exported.bundle.rules.map((r) => ({ ...copy(r), botId: params.newBotId })));
    l.data.routines = l.data.routines
      .filter((r) => r.botId !== oldBot.id)
      .concat(exported.bundle.routines.map((r) => ({ ...normalizeRoutine(r), botId: params.newBotId })));
    l.data.memories = l.data.memories
      .filter((m) => m.botId !== oldBot.id)
      .concat(exported.bundle.memories.map((m) => ({ ...copy(m), botId: params.newBotId })));

    if (clonedFront.lastEntryId !== undefined) {
      l.projectedEntries[newThreadId] = String(clonedFront.lastEntryId);
    }
    delete l.projectedEntries[oldThreadId];
    delete l.data.typing[oldThreadId];
    if (l.data.chatActivity) delete l.data.chatActivity[oldThreadId];
    if (l.data.chatTools) delete l.data.chatTools[oldThreadId];
    delete l.data.errors[oldThreadId];
    updateMcpBotAccess(l, oldBot.id, false);
    updateMcpBotAccess(l, params.newBotId, true);
    await configure(tx, clonedFront.newCid, {
      ...app.frontAgent(promotedBot, l),
      maxTurns: l.data.settings.foregroundMaxTurns,
    });
    l.localBootstrapped = true;
    app.syncThreadHistorySummary(l);
    changed(l);
    return { newBot: copy(promotedBot), seq: l.seq };
  });

  const archivePromoted = join(
    app.options.dataDir,
    "archive",
    "promoted",
    `${oldBot.id.replace(/[^a-zA-Z0-9_-]/g, "_")}-${Date.now()}`,
  );
  mkdirSync(archivePromoted, { recursive: true, mode: 0o700 });
  if (existsSync(oldBot.workspace)) {
    renameSync(oldBot.workspace, join(archivePromoted, "workspace"));
  }
  return { newBot, seq };
}
