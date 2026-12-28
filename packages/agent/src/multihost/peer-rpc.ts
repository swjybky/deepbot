import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  isChatSend,
  REMOTE_HISTORY_PAGE_SIZE,
  type Attention,
  type Bot,
  type ChatFile,
  type ChatFileUpload,
  type HostMessage,
  type Message,
  type Snapshot,
  type ThreadRunState,
} from "../protocol.ts";
import { saveTransferredChatFile } from "../runtime/chat-files.ts";
import { atomicWriteBytes, sha256Json } from "./bundle.ts";
import type { AppMultihostBridge } from "./manager.ts";
import type { PendingImageDownload } from "./migration-coordinator.ts";
import type { PanelHub } from "./panel.ts";
import { peerId } from "./peer-directory.ts";
import type { RelayClient } from "./relay-client.ts";
import { ownerOnly, projectShareHistory, shareUnavailable, type GuestPrincipal } from "./share-access.ts";
import { isShareCommand } from "./share-link.ts";
import type { ShareCoordinator } from "./share-coordinator.ts";
import type { PeerThreadWindow } from "./thread-sync.ts";
import type { AccountCredentials, BotLeaseInfo, ControlPacket, DeviceDirectoryEntry, HostIdentity, PeerBotView } from "./types.ts";
import { historyWindowDigest } from "./window-digest.ts";

const REMOTE_RPC_TIMEOUT_MS = 18_000;

type ThreadHistoryRead = {
  messages: Message[];
  hasMore: boolean;
  nextCursor?: string;
  attentions?: Attention[];
  seq: number;
  run?: ThreadRunState;
  runError?: string;
};

export interface PeerRpcHost {
  readonly identity: HostIdentity;
  readonly bridge: AppMultihostBridge;
  readonly panels: PanelHub;
  readonly shares: ShareCoordinator;
  readonly peerViews: Map<string, PeerBotView>;
  readonly directoryLeases: Map<string, BotLeaseInfo>;
  readonly pendingImages: Map<string, PendingImageDownload>;
  readonly peerSubscriptions: Map<string, string>;
  readonly outboundStreams: Map<string, { requestId: string; ordinal: number }>;
  readonly syncViewers: Set<string>;
  credentials(): AccountCredentials | undefined;
  relay(): RelayClient | undefined;
  isConnected(): boolean;
  directoryDevices(): DeviceDirectoryEntry[];
  lastLocalSeq(): number;
  nextEmitSeq(localSeq: number): number;
  prunePeerWindows(host: string, view: PeerBotView): Map<string, PeerThreadWindow> | undefined;
  authorizedSyncPeer(host: string, session: AccountCredentials | undefined): boolean;
  assertLocalTarget(bot: Bot | undefined, expectedEpoch: number | undefined, threadId?: string): void;
  sendRpc(targetHostId: string, requestId: string, packet: ControlPacket, timeoutMs: number): Promise<ControlPacket>;
}

/** Handles command ownership routing, peer command/history execution, dispatch file transfer, and image/panel RPCs. */
export class PeerRpcCoordinator {
  private readonly host: PeerRpcHost;

  constructor(host: PeerRpcHost) {
    this.host = host;
  }

  private get hostId(): string {
    return this.host.identity.hostId;
  }

  async resolveCommandOwner(cmd: HostMessage): Promise<
    | { location: "local" }
    | { location: "multihost" }
    | { location: "remote"; targetHostId: string; expectedEpoch?: number }
  > {
    if (isShareCommand(cmd)) return { location: "multihost" };
    if (cmd.type === "preview.resolve" || cmd.type === "preview.release" ||
        cmd.type === "file.inspect" || cmd.type === "file.download" || cmd.type === "file.download.cancel") {
      return { location: "multihost" };
    }
    if (cmd.type === "panel.query" || cmd.type === "message.history.close") return { location: "multihost" };
    if (
      cmd.type === "account.login" ||
      cmd.type === "account.logout" ||
      cmd.type === "host.rename" ||
      cmd.type === "host.revoke" ||
      cmd.type === "bot.promote" ||
      cmd.type === "bot.migrate" ||
      cmd.type === "bot.migrate.cancel" ||
      cmd.type === "bot.reverify"
    ) {
      return { location: "multihost" };
    }
    if (cmd.type === "message.image" || cmd.type === "message.open-file" || cmd.type === "message.reveal-file") {
      for (const peer of this.host.shares.receivedShares.keys()) {
        if (cmd.messageId.startsWith(peerId(peer, ""))) {
          return { location: "remote", targetHostId: peer };
        }
      }
      if (cmd.messageId.startsWith("peer/share%3A")) throw shareUnavailable();
      const device = this.host.directoryDevices().find(
        d => d.hostId !== this.hostId && !d.revokedAt && cmd.messageId.startsWith(peerId(d.hostId, "")),
      );
      if (device) return { location: "remote", targetHostId: device.hostId };
      const hasLocalMsg = this.host.bridge.hasLocalMessage
        ? await this.host.bridge.hasLocalMessage(cmd.messageId)
        : (await this.host.bridge.readLocalState()).snapshot.messages.some((m) => m.id === cmd.messageId);
      if (hasLocalMsg) {
        return { location: "local" };
      }
    }
    const botId = this.targetBotIdForCommand(cmd);
    if (cmd.type === "attention.reply" && !botId && cmd.attentionId.startsWith("peer/share%3A")) {
      for (const peer of this.host.shares.receivedShares.keys()) {
        if (cmd.attentionId.startsWith(peerId(peer, ""))) throw ownerOnly();
      }
      throw shareUnavailable();
    }
    if (!botId) return { location: "local" };

    const hasBot = this.host.bridge.hasLocalBot
      ? await this.host.bridge.hasLocalBot(botId)
      : (await this.host.bridge.readLocalState()).snapshot.bots.some((b) => b.id === botId);
    if (hasBot) {
      return { location: "local" };
    }
    const remoteOwner = this.findRemoteHostForBot(botId);
    if (remoteOwner) {
      return {
        location: "remote",
        targetHostId: remoteOwner.hostId,
        ...(remoteOwner.ownerEpoch !== undefined ? { expectedEpoch: remoteOwner.ownerEpoch } : {}),
      };
    }
    if (botId.startsWith("peer/share%3A")) throw shareUnavailable();
    if (botId.startsWith("peer/")) throw new Error("远端设备不可用，请刷新后重试");
    return { location: "local" };
  }

  targetBotIdForCommand(cmd: HostMessage): string | undefined {
    switch (cmd.type) {
      case "message.send":
      case "message.send-images":
      case "message.send-files":
        return cmd.botId;
      case "message.history":
        return this.findBotIdForThread(cmd.threadId);
      case "message.image":
      case "message.open-file":
      case "message.reveal-file":
        return this.findBotIdForMessage(cmd.messageId);
      case "attention.reply":
        return this.findBotIdForAttention(cmd.attentionId);
      case "work.cancel":
      case "work.reassign":
      case "work.open-herdr":
        return this.findBotIdForWork(cmd.workId);
      case "artifact.preview":
      case "artifact.open":
        return this.findBotIdForArtifact(cmd.artifactId);
      case "bot.upsert":
        return cmd.bot.id;
      case "bot.delete":
      case "bot.skill.set":
      case "bot.approval-policy.set":
      case "bot.read":
      case "rule.delete":
      case "routine.delete":
        return cmd.botId;
      case "rule.upsert":
        return cmd.rule.botId;
      case "routine.upsert":
        return cmd.routine.botId;
      case "memory.upsert":
        return cmd.memory.botId;
      case "memory.delete":
        return this.findBotIdForMemory(cmd.memoryId);
      default:
        return undefined;
    }
  }

  private findBotIdForThread(threadId: string): string | undefined {
    for (const view of this.host.peerViews.values()) {
      const bot = view.bots.find((b) => b.threadId === threadId);
      if (bot) return bot.id;
    }
    return undefined;
  }

  private findBotIdForMessage(messageId: string): string | undefined {
    for (const [host, view] of this.host.peerViews) {
      for (const window of this.host.prunePeerWindows(host, view)?.values() ?? []) {
        if (window.messages.some(m => m.id === messageId)) return window.botId;
      }
    }
    return undefined;
  }

  private findBotIdForAttention(attentionId: string): string | undefined {
    for (const [host, view] of this.host.peerViews) {
      for (const window of this.host.prunePeerWindows(host, view)?.values() ?? []) {
        if (window.attentions.some(a => a.id === attentionId)) return window.botId;
      }
    }
    return undefined;
  }

  private findBotIdForWork(workId: string): string | undefined {
    for (const view of this.host.peerViews.values()) {
      const work = view.works.find((w) => w.id === workId);
      if (work) return work.ownerBotId;
    }
    return undefined;
  }

  private findBotIdForArtifact(artifactId: string): string | undefined {
    for (const view of this.host.peerViews.values()) {
      const art = view.artifacts.find((a) => a.id === artifactId);
      if (art) {
        const work = view.works.find((w) => w.id === art.workId);
        if (work) return work.ownerBotId;
      }
    }
    return undefined;
  }

  private findBotIdForMemory(memoryId: string): string | undefined {
    for (const view of this.host.peerViews.values()) {
      const mem = view.memories.find((m) => m.id === memoryId);
      if (mem) return mem.botId;
    }
    return undefined;
  }

  findRemoteHostForBot(botId: string): { hostId: string; ownerEpoch?: number } | undefined {
    for (const [peer, entry] of this.host.shares.receivedShares) {
      if (botId === peerId(peer, entry.grant.botId)) {
        return { hostId: peer, ownerEpoch: entry.home.ownerEpoch };
      }
    }
    const lease = this.host.directoryLeases.get(botId);
    if (lease && lease.homeHostId !== this.hostId && this.host.peerViews.has(lease.homeHostId)) {
      return { hostId: lease.homeHostId, ownerEpoch: lease.ownerEpoch };
    }
    for (const dev of this.host.directoryDevices()) {
      if (dev.hostId === this.hostId || dev.revokedAt !== undefined) continue;
      const view = this.host.peerViews.get(dev.hostId);
      const hit = view?.bots.find((b) => b.id === botId && (!lease || lease.homeHostId === dev.hostId));
      if (hit) {
        return {
          hostId: dev.hostId,
          ...(lease?.ownerEpoch !== undefined ? { ownerEpoch: lease.ownerEpoch } : hit.ownerEpoch !== undefined ? { ownerEpoch: hit.ownerEpoch } : {}),
        };
      }
    }
    return undefined;
  }

  async fetchRemoteImageBinary(
    cmd: Extract<HostMessage, { type: "message.image" }>,
    targetHostId: string,
  ): Promise<void> {
    const shared = this.host.shares.receivedShares.get(targetHostId);
    const relay = this.host.relay();
    if (!relay) throw new Error("未连接到协调服务");
    await relay.ensureBulkConnected();
    const streamId = `img:${randomUUID()}`;
    const reqId = `imgreq:${cmd.requestId}`;

    const imageData = await new Promise<{ mimeType: string; bytes: Buffer }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.host.pendingImages.delete(streamId);
        reject(new Error("拉取远端图片超时"));
      }, REMOTE_RPC_TIMEOUT_MS);
      this.host.pendingImages.set(streamId, { resolve, reject, streamId, timer, hostId: targetHostId });
      try {
        this.host.relay()?.sendControlPacket(
          targetHostId,
          {
            kind: "image.req",
            requestId: reqId,
            messageId: cmd.messageId,
            imageId: cmd.imageId,
            streamId,
          },
          reqId,
        );
      } catch (error) {
        clearTimeout(timer);
        this.host.pendingImages.delete(streamId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });

    const localSeq = this.host.bridge.readLocalSeq
      ? await this.host.bridge.readLocalSeq()
      : (await this.host.bridge.readLocalState()).seq;
    if (shared && this.host.shares.receivedShares.get(targetHostId)?.home.ownerEpoch !== shared.home.ownerEpoch) throw shareUnavailable();
    const seq = this.host.nextEmitSeq(localSeq);
    let imagePayload: string;
    if (cmd.delivery === "file" && !shared) {
      if (!/^[a-f0-9]{64}$/.test(cmd.imageId)) throw new Error("远端图片标识无效");
      const ext = imageData.mimeType === "image/png" ? "png" : imageData.mimeType === "image/webp" ? "webp" : "jpg";
      const filePath = join(this.host.bridge.dataDir, "cache", "remote-images", `${cmd.imageId}.${ext}`);
      atomicWriteBytes(filePath, imageData.bytes, 0o600);
      imagePayload = filePath;
    } else {
      imagePayload = `data:${imageData.mimeType};base64,${imageData.bytes.toString("base64")}`;
    }
    this.host.bridge.emitRaw({
      type: "message.image.loaded",
      requestId: cmd.requestId,
      seq,
      file: { kind: "image", image: imagePayload },
    });
  }

  async transferDispatchFiles(
    environmentId: string,
    botId: string,
    files: readonly ChatFile[],
    read: (file: ChatFile) => ChatFileUpload,
  ): Promise<string[]> {
    const session = this.host.credentials(), relay = this.host.relay();
    const peers = this.host.directoryDevices().filter(
      device => device.hostId !== this.hostId && this.host.authorizedSyncPeer(device.hostId, session),
    );
    const targets = (await Promise.all(peers.map(async peer => {
      const requestId = randomUUID();
      const result = await this.host.sendRpc(peer.hostId, requestId, { kind: "dispatch.files.locate", requestId }, 5000).catch(() => undefined);
      return result?.kind === "dispatch.files.res" && result.environmentId === environmentId ? peer.hostId : undefined;
    }))).filter((host): host is string => host !== undefined);
    const [target] = targets;
    if (!target || targets.length !== 1 || !this.host.authorizedSyncPeer(target, session) || relay !== this.host.relay()) {
      throw new Error("找不到与远端执行器对应的唯一在线 DeepBot 电脑，请确认两台电脑登录同一账号，且目标电脑已连接本机 T3 Code");
    }
    const paths: string[] = [];
    for (const file of files) {
      if (relay !== this.host.relay() || !this.host.authorizedSyncPeer(target, session)) throw new Error("远端附件连接已变化，请重试派工");
      const requestId = randomUUID();
      const result = await this.host.sendRpc(target, requestId, {
        kind: "dispatch.files.put", requestId, environmentId, botId, fileId: file.id, ...read(file),
      }, 75_000);
      if (result.kind !== "dispatch.files.res" || typeof result.path !== "string" || !/^(?:\/|[a-z]:[\\/])/i.test(result.path) ||
        /[\r\n\0]/.test(result.path)) {
        throw new Error(result.kind === "dispatch.files.res" && result.error || "归属电脑未确认附件保存");
      }
      paths.push(result.path);
    }
    return paths;
  }

  async receiveDispatchFile(peer: string, packet: Extract<ControlPacket, { kind: "dispatch.files.locate" | "dispatch.files.put" }>): Promise<void> {
    const session = this.host.credentials(), relay = this.host.relay(), { requestId } = packet;
    const active = () => relay === this.host.relay() && this.host.isConnected() && this.host.authorizedSyncPeer(peer, session);
    if (peer === this.hostId || !active() || typeof requestId !== "string" || requestId.length > 256) return;
    let response: Extract<ControlPacket, { kind: "dispatch.files.res" }>;
    try {
      const local = await this.host.bridge.localExecutorEnvironment?.();
      if (!active()) return;
      if (packet.kind === "dispatch.files.locate") {
        response = { kind: "dispatch.files.res", requestId, ...(local ? { environmentId: local } : {}) };
      } else {
        if (!local || local !== packet.environmentId) throw new Error("远端执行器与附件保存电脑不匹配");
        if (typeof packet.botId !== "string" || !packet.botId || packet.botId.length > 256 ||
          typeof packet.fileId !== "string" || typeof packet.name !== "string" || typeof packet.data !== "string") {
          throw new Error("远端附件参数无效");
        }
        // A source Bot's files live in a private workspace, even if this host has a different Bot with the same id.
        const folderId = sha256Json([session!.accountId, peer, packet.botId]);
        const workspace = join(this.host.bridge.dataDir, "bots", `dispatch-${folderId}`, "workspace");
        const path = saveTransferredChatFile(workspace, packet.fileId, packet);
        response = { kind: "dispatch.files.res", requestId, path };
      }
    } catch (error) {
      response = { kind: "dispatch.files.res", requestId, error: error instanceof Error ? error.message : "无法保存远端附件" };
    }
    if (active()) relay?.sendControlPacket(peer, response, requestId);
  }

  async respondToPanel(
    peer: string,
    packet: Extract<ControlPacket, { kind: "panel.req" }>,
    active: () => boolean,
    guest?: { principal: GuestPrincipal; epoch: number },
  ): Promise<void> {
    const relay = this.host.relay(), { requestId, botId, epoch, query } = packet;
    let response: Extract<ControlPacket, { kind: "panel.res" }>;
    try {
      if (guest && (botId !== guest.principal.botId || epoch !== guest.epoch)) throw ownerOnly();
      const access = guest ? {
        kind: "guest" as const, active,
        assertOwner: (bot: Bot) => this.host.assertLocalTarget(bot, guest.epoch, `dm:${guest.principal.botId}`),
      } : { kind: "account" as const, active, fileRefs: packet.previewVersion === 1 };
      const result = await this.host.panels.read(this.host.bridge, peer, this.hostId, this.host.identity.label, botId, epoch, query, access);
      response = { kind: "panel.res", requestId, result };
    } catch (error) {
      response = { kind: "panel.res", requestId, error: error instanceof Error ? error.message : "读取失败" };
    }
    if (active() && relay === this.host.relay()) relay?.sendControlPacket(peer, response, requestId);
  }

  async servePeerImage(peer: string, packet: Extract<ControlPacket, { kind: "image.req" }>, guest?: GuestPrincipal): Promise<void> {
    const relay = this.host.relay();
    const active = () => relay === this.host.relay() && (!guest || guest.active());
    const { requestId, streamId, imageId, messageId } = packet;
    try {
      const { mimeType, bytes, sha256 } = await this.host.bridge.readLocalMessageImage(messageId, imageId, guest);
      if (!active()) return;
      relay?.sendControlPacket(peer, { kind: "image.meta", requestId, streamId, mimeType, totalBytes: bytes.length, sha256 });
      await relay?.sendBulkBuffer({ toHostId: peer, streamId, channel: "image", assetKind: "image", assetName: imageId, data: bytes });
    } catch (error) {
      if (active()) relay?.sendControlPacket(peer, { kind: "image.err", requestId, streamId, message: error instanceof Error ? error.message : String(error) });
    }
  }

  async handleForwardedCommand(
    fromHostId: string,
    packet: Extract<ControlPacket, { kind: "command.fwd" }>,
  ): Promise<void> {
    const cmd = packet.command;
    if (cmd.type === "bot.create") {
      const relay = this.host.relay();
      let response: Extract<ControlPacket, { kind: "command.res" }>;
      try {
        if (typeof cmd.requestId !== "string" || !cmd.requestId || cmd.requestId.length > 256 ||
          typeof cmd.name !== "string" || !cmd.name.trim() || cmd.name.trim().length > 24) throw new Error("Bot 名字须为 1 到 24 个字");
        const botId = "bot-" + createHash("sha256").update(cmd.requestId).digest("hex").slice(0, 32);
        const result = await this.host.bridge.executeLocalCommand({
          type: "bot.upsert", requestId: cmd.requestId,
          bot: {
            id: botId,
            name: cmd.name.trim(),
            migratable: true,
            ...(typeof cmd.shape === "string" && cmd.shape.trim() ? { shape: cmd.shape.trim() } : {}),
            ...(typeof cmd.color === "string" && cmd.color.trim() ? { color: cmd.color.trim() } : {}),
            ...(typeof cmd.avatarExpression === "string" && cmd.avatarExpression.trim() ? { avatarExpression: cmd.avatarExpression.trim() } : {}),
            ...(typeof cmd.avatarMaterial === "string" && cmd.avatarMaterial.trim() ? { avatarMaterial: cmd.avatarMaterial.trim() } : {}),
            ...(typeof cmd.avatarView === "string" && cmd.avatarView.trim() ? { avatarView: cmd.avatarView.trim() } : {}),
          },
        });
        response = { kind: "command.res", requestId: packet.requestId, seq: result.seq, ok: true, botId };
      } catch (e) {
        response = {
          kind: "command.res", requestId: packet.requestId, seq: this.host.lastLocalSeq(), ok: false,
          error: e instanceof Error ? e.message : "创建失败",
        };
      }
      if (relay === this.host.relay()) relay?.sendControlPacket(fromHostId, response, packet.requestId);
      return;
    }
    if (cmd.type === "artifact.open" || cmd.type === "message.open-file" || cmd.type === "message.reveal-file") {
      this.host.relay()?.sendControlPacket(
        fromHostId,
        { kind: "command.res", requestId: packet.requestId, ok: false, seq: 0, error: "远端主机不支持直接打开本机文件" },
        packet.requestId,
      );
      return;
    }
    if (cmd.type === "work.open-herdr") {
      this.host.relay()?.sendControlPacket(
        fromHostId,
        { kind: "command.res", requestId: packet.requestId, ok: false, seq: 0, error: "远端主机不支持直接打开本机 Herdr 终端" },
        packet.requestId,
      );
      return;
    }
    if (cmd.type === "preview.resolve" || cmd.type === "preview.release" ||
        cmd.type === "file.inspect" || cmd.type === "file.download" || cmd.type === "file.download.cancel") {
      this.host.relay()?.sendControlPacket(
        fromHostId,
        { kind: "command.res", requestId: packet.requestId, ok: false, seq: 0, error: "远端主机不支持直接转发此文件通道命令" },
        packet.requestId,
      );
      return;
    }
    if (cmd.type === "message.history") {
      await this.handlePeerHistory(fromHostId, packet, cmd);
      return;
    }
    let bot: Bot | undefined;
    let localSeq: number;
    if (isChatSend(cmd) && this.host.bridge.findLocalBot) {
      const found = await this.host.bridge.findLocalBot(cmd.botId);
      bot = found.bot;
      localSeq = found.seq;
    } else {
      const localSnapshot = await this.host.bridge.readLocalState();
      localSeq = localSnapshot.seq;
      const targetBotId = this.targetBotIdForLocalCommand(cmd, localSnapshot.snapshot);
      bot = targetBotId ? localSnapshot.snapshot.bots.find((b) => b.id === targetBotId) : undefined;
    }
    try {
      this.host.assertLocalTarget(bot, packet.expectedEpoch, isChatSend(cmd) ? cmd.threadId : undefined);
    } catch (error) {
      this.host.relay()?.sendControlPacket(
        fromHostId,
        {
          kind: "command.res",
          requestId: packet.requestId,
          ok: false,
          seq: localSeq,
          error: error instanceof Error ? error.message : String(error),
        },
        packet.requestId,
      );
      return;
    }

    try {
      if (cmd.type === "artifact.preview") {
        const res = await this.host.bridge.readLocalArtifactPreview(cmd.artifactId);
        this.host.relay()?.sendControlPacket(
          fromHostId,
          {
            kind: "command.res",
            requestId: packet.requestId,
            ok: true,
            seq: res.seq,
            event: { type: "artifact.previewed", requestId: cmd.requestId, file: res.file },
          },
          packet.requestId,
        );
        return;
      }
      const res = await this.host.bridge.executeLocalCommand(cmd);
      this.host.relay()?.sendControlPacket(
        fromHostId,
        {
          kind: "command.res",
          requestId: packet.requestId,
          ok: true,
          seq: res.seq,
          // Mutation events are delivered by the subscription, scoped to the owner thread.
        },
        packet.requestId,
      );
    } catch (error) {
      const errSeq = this.host.bridge.readLocalSeq
        ? await this.host.bridge.readLocalSeq()
        : (await this.host.bridge.readLocalState()).seq;
      this.host.relay()?.sendControlPacket(
        fromHostId,
        {
          kind: "command.res",
          requestId: packet.requestId,
          ok: false,
          seq: errSeq,
          error: error instanceof Error ? error.message : String(error),
        },
        packet.requestId,
      );
    }
  }

  async handlePeerHistory(
    fromHostId: string,
    packet: Extract<ControlPacket, { kind: "command.fwd" }>,
    cmd: Extract<HostMessage, { type: "message.history" }>,
    guest?: GuestPrincipal,
  ): Promise<void> {
    const relay = this.host.relay(), session = this.host.credentials();
    const sync = !cmd.beforeMessageId && (guest !== undefined || this.host.syncViewers.has(fromHostId));
    if (sync && !(guest ? guest.active() : this.host.authorizedSyncPeer(fromHostId, session))) return;
    const limit = Math.min(cmd.limit ?? REMOTE_HISTORY_PAGE_SIZE, REMOTE_HISTORY_PAGE_SIZE);
    let seq = this.host.lastLocalSeq(), subscribed = false, owner: Bot | undefined;
    const current = () => relay === this.host.relay() && (guest ? guest.active() : !sync || this.host.authorizedSyncPeer(fromHostId, session));
    const authorize = (bot: Bot | undefined, readSeq: number) => {
      if (!current()) throw new Error("连接已变更");
      seq = readSeq;
      this.host.assertLocalTarget(bot, packet.expectedEpoch, cmd.threadId);
      owner = bot;
      if (!cmd.beforeMessageId && !subscribed) {
        this.host.peerSubscriptions.set(fromHostId, cmd.threadId);
        this.host.outboundStreams.set(fromHostId, { requestId: cmd.requestId, ordinal: 0 });
        subscribed = true;
      }
    };
    try {
      let res: ThreadHistoryRead;
      if (this.host.bridge.readLocalPeerHistory) {
        res = await this.host.bridge.readLocalPeerHistory(cmd.threadId, cmd.beforeMessageId, limit, authorize, guest);
      } else {
        const local = await this.host.bridge.readLocalState();
        authorize(local.snapshot.bots.find(b => b.threadId === cmd.threadId), local.seq);
        res = await this.host.bridge.readLocalThreadHistory(cmd.threadId, cmd.beforeMessageId, limit);
      }
      if (!current()) throw new Error("连接已变更");
      // Re-check the in-memory lease gate after the async read before serving its result.
      this.host.assertLocalTarget(owner, packet.expectedEpoch, cmd.threadId);
      const projected = guest ? projectShareHistory(guest, res.messages, res.attentions ?? []) : { messages: res.messages, attentions: res.attentions };
      const placeholders = "attentionPlaceholders" in projected ? projected.attentionPlaceholders : undefined;
      const windowDigest = sync ? historyWindowDigest({
        hostId: this.hostId, botId: owner!.id, threadId: cmd.threadId,
        ownerEpoch: owner!.ownerEpoch ?? 0, messages: projected.messages, hasMore: res.hasMore,
        ...(guest ? { viewer: guest.grantId } : {}), ...(placeholders?.length ? { attentionPlaceholders: placeholders } : {}),
        ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}), ...(projected.attentions ? { attentions: projected.attentions } : {}),
      }) : undefined;
      const base = { type: "message.history.loaded" as const, requestId: cmd.requestId, threadId: cmd.threadId };
      const run = guest ? { typing: res.run?.typing ?? false } : { ...res.run, ...(res.runError ? { error: res.runError } : {}) };
      relay?.sendControlPacket(fromHostId, {
        kind: "command.res", requestId: packet.requestId, ok: true, seq: res.seq,
        event: windowDigest && cmd.known?.digest === windowDigest ? {
          ...base, mode: "unchanged", windowDigest, ...run,
        } : {
          ...base, messages: projected.messages, hasMore: res.hasMore,
          ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
          ...(projected.attentions?.length ? { attentions: projected.attentions } : {}),
          ...(placeholders?.length ? { attentionPlaceholders: placeholders } : {}),
          ...(windowDigest ? { mode: "window" as const, windowDigest, ...run } : cmd.beforeMessageId ? {} : res.run),
        },
      }, packet.requestId);
    } catch (e) {
      if (subscribed && this.host.outboundStreams.get(fromHostId)?.requestId === cmd.requestId) {
        this.host.peerSubscriptions.delete(fromHostId);
        this.host.outboundStreams.delete(fromHostId);
      }
      if (current()) relay?.sendControlPacket(fromHostId, {
        kind: "command.res", requestId: packet.requestId, ok: false, seq, error: e instanceof Error ? e.message : String(e),
      }, packet.requestId);
    }
  }

  private targetBotIdForLocalCommand(cmd: HostMessage, snapshot: Snapshot): string | undefined {
    switch (cmd.type) {
      case "message.history": return snapshot.bots.find(b => b.threadId === cmd.threadId)?.id;
      case "artifact.preview": return snapshot.works.find(w => w.id === snapshot.artifacts.find(a => a.id === cmd.artifactId)?.workId)?.ownerBotId;
      case "message.send":
      case "message.send-images":
      case "message.send-files":
        return cmd.botId;
      case "rule.upsert":
        return cmd.rule.botId;
      case "routine.upsert":
        return cmd.routine.botId;
      case "memory.upsert":
        return cmd.memory.botId;
      case "memory.delete":
        return snapshot.memories.find((m) => m.id === cmd.memoryId)?.botId;
      case "attention.reply":
        return snapshot.attentions.find((a) => a.id === cmd.attentionId)?.botId;
      case "work.cancel":
      case "work.reassign":
        return snapshot.works.find((w) => w.id === cmd.workId)?.ownerBotId;
      case "bot.upsert":
        return cmd.bot.id;
      case "bot.delete":
      case "bot.skill.set":
      case "bot.approval-policy.set":
      case "bot.read":
      case "rule.delete":
      case "routine.delete":
        return cmd.botId;
      default:
        return undefined;
    }
  }
}
