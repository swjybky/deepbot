import { randomUUID } from "node:crypto";
import { isBloubExpressionId, isBloubMaterialId, isBloubViewId, resolveBotBloub } from "../bloub-avatar.ts";
import {
  isChatSend,
  type Attention,
  type Bot,
  type EventPayload,
  type Message,
  type ShareGrant,
  type Snapshot,
} from "../protocol.ts";
import { decodeHostMessage, previewRef } from "../wire.ts";
import type { FilePreviews } from "./file-previews.ts";
import { coordinatorRequest, CoordinatorHttpError } from "./http-client.ts";
import type { HostIdentityStore } from "./identity.ts";
import type { AppMultihostBridge } from "./manager.ts";
import { doneCounts, doneSummary, emptyDirectory, peerId, runningCounts } from "./peer-directory.ts";
import type { RelayClient } from "./relay-client.ts";
import {
  assertGuestThread,
  grantPeer,
  guestMayAnswer,
  guestPrincipal,
  isGuestCommand,
  ownerOnly,
  projectShareHistory,
  sharedPreviewMessageId,
  shareUnavailable,
  shareWorkBelongsToBot,
  type GuestCommand,
  type GuestPrincipal,
} from "./share-access.ts";
import {
  createShareProof,
  parseShareLink,
  shareDisplayName,
  verifySharePreview,
  type ShareCommand,
} from "./share-link.ts";
import type { ThreadDelta } from "./thread-sync.ts";
import type {
  AccountCredentials,
  ControlPacket,
  DirectoryEntry,
  HostIdentity,
  PeerBotView,
  PendingShareDeletion,
  RelayShareDirectory,
  RelaySharePreview,
} from "./types.ts";

export interface ShareHost {
  readonly store: HostIdentityStore;
  readonly identity: HostIdentity;
  readonly bridge: AppMultihostBridge;
  readonly filePreviews: FilePreviews;
  readonly peerViews: Map<string, PeerBotView>;
  readonly syncedPeers: Set<string>;
  readonly panelPeers: Set<string>;
  readonly panelV2Peers: Set<string>;
  readonly directoryRequests: Map<string, Promise<PeerBotView | undefined>>;
  readonly directorySignatures: Map<string, string>;
  readonly peerDirectoryProofs: Map<string, string>;
  readonly activePeerThreads: Map<string, string>;
  readonly recentRequests: Map<string, string>;
  readonly peerSubscriptions: Map<string, string>;
  readonly outboundStreams: Map<string, { requestId: string; ordinal: number }>;
  credentials(): AccountCredentials | undefined;
  relay(): RelayClient | undefined;
  isConnected(): boolean;
  isClosing(): boolean;
  accountScope(): string;
  lastLocalSeq(): number;
  prevLocalSnapshot(): { snapshot: Snapshot | undefined; seq: number };
  nextEmitSeq(localSeq: number): number;
  clearPeerSession(peer: string, rejectError?: Error): void;
  assertLocalTarget(bot: Bot | undefined, expectedEpoch: number | undefined, threadId?: string): void;
  sendRpc(targetHostId: string, requestId: string, packet: ControlPacket, timeoutMs?: number): Promise<ControlPacket>;
  resumePeerThread(hostId: string, view: PeerBotView): void;
  respondToPanel(
    peer: string,
    packet: Extract<ControlPacket, { kind: "panel.req" }>,
    active: () => boolean,
    guest?: { principal: GuestPrincipal; epoch: number },
  ): Promise<void>;
  servePeerImage(
    peer: string,
    packet: Extract<ControlPacket, { kind: "image.req" }>,
    guest?: GuestPrincipal,
  ): Promise<void>;
  handlePeerHistory(
    fromHostId: string,
    packet: Extract<ControlPacket, { kind: "command.fwd" }>,
    cmd: Extract<GuestCommand, { type: "message.history" }>,
    guest?: GuestPrincipal,
  ): Promise<void>;
  emitMergedSnapshotNow(bumpOffset?: boolean): void;
}

/** Manages cross-account Bot share directories, guest authorization, and share commands. */
export class ShareCoordinator {
  private readonly host: ShareHost;
  ownedShares = new Map<string, RelayShareDirectory["owned"][number]>();
  receivedShares = new Map<string, RelayShareDirectory["received"][number]>();
  guestPeers = new Map<string, { grantId: string; epoch: number }>();
  freshShareDirectory = false;
  private shareDeletions: Promise<void> | undefined;

  constructor(host: ShareHost) {
    this.host = host;
  }

  private get hostId(): string {
    return this.host.identity.hostId;
  }

  updateShareDirectory(directory: RelayShareDirectory): void {
    this.freshShareDirectory = true;
    const nextOwned = new Map(directory.owned.map(entry => [entry.grant.grantId, entry]));
    const nextReceived = new Map(directory.received.map(entry => [grantPeer(entry.grant.grantId), entry]));
    for (const [id, entry] of this.ownedShares) {
      if (!nextOwned.has(id)) this.removeShare({ ...entry.grant, revokedAt: Date.now(), revokedBy: "owner" });
    }
    for (const [peer, entry] of this.receivedShares) {
      if (!nextReceived.has(peer)) this.removeShare({ ...entry.grant, revokedAt: Date.now(), revokedBy: "owner" });
    }
    this.ownedShares = nextOwned;
    const nextGuests = new Map<string, { grantId: string; epoch: number }>();
    for (const { grant, homeHostId, ownerEpoch, devices } of nextOwned.values()) {
      if (homeHostId !== this.hostId) continue;
      for (const { hostId } of devices) nextGuests.set(grantPeer(grant.grantId, hostId), { grantId: grant.grantId, epoch: ownerEpoch });
    }
    for (const [peer, previous] of this.guestPeers) {
      if (nextGuests.get(peer)?.epoch !== previous.epoch) this.host.clearPeerSession(peer, shareUnavailable());
    }
    this.guestPeers = nextGuests;
    const previousReceived = this.receivedShares;
    this.receivedShares = nextReceived;
    for (const [peer, { card, home, grant }] of nextReceived) {
      const previous = previousReceived.get(peer);
      if (previous && (previous.home.hostId !== home.hostId || previous.home.ownerEpoch !== home.ownerEpoch)) {
        const selected = this.host.activePeerThreads.get(peer);
        this.host.clearPeerSession(peer, shareUnavailable());
        if (selected) this.host.activePeerThreads.set(peer, selected);
      }
      const botId = peerId(peer, grant.botId), threadId = peerId(peer, `dm:${grant.botId}`);
      const current = this.host.peerViews.get(peer);
      const bot: Bot = {
        id: botId, threadId, name: card.name, color: card.color, shape: card.shape,
        ...(card.avatarExpression ? { avatarExpression: card.avatarExpression } : {}),
        ...(card.avatarMaterial ? { avatarMaterial: card.avatarMaterial } : {}),
        ...(card.avatarView ? { avatarView: card.avatarView } : {}),
        instructions: "", folders: [], workspace: "", modelConfigId: "", ownerEpoch: home.ownerEpoch, homeHostId: peer,
        ...(current?.bots[0] ? { ...current.bots[0], ownerEpoch: home.ownerEpoch } : {}),
        share: { role: "guest", grantId: grant.grantId, ownerAccountId: grant.ownerAccountId, ownerName: grant.ownerName, hostLabel: card.hostLabel },
      };
      if (!home.online) {
        this.host.syncedPeers.delete(peer);
        this.host.panelPeers.delete(peer);
      }
      if (!this.host.syncedPeers.has(peer)) {
        delete bot.runningWorkCount;
        delete bot.doneWorkCount;
        delete bot.recentDoneWorkIds;
      }
      const view = emptyDirectory(peer, card.hostLabel, current?.seq ?? 0, [bot]);
      view.accountScope = this.host.accountScope();
      this.host.peerViews.set(peer, view);
      if (home.online) {
        this.host.filePreviews.capable.add(peer);
        if (!this.host.syncedPeers.has(peer)) void this.syncSharedDirectory(peer, home.ownerEpoch).catch(() => {});
        this.host.resumePeerThread(peer, view);
      } else {
        this.host.recentRequests.delete(peer);
        this.host.filePreviews.revoke(peer);
      }
    }
    this.persistShareCounts();
    this.host.emitMergedSnapshotNow();
  }

  private async syncSharedDirectory(peer: string, epoch: number): Promise<void> {
    if (this.host.directoryRequests.has(peer)) return;
    const requestId = `share-dir:${randomUUID()}`;
    const pending = this.host.sendRpc(peer, requestId, {
      kind: "directory.sync.req", requestId, directoryVersion: 2,
      panelVersion: 1, previewVersion: 1, syncVersion: 1,
    }, 8_000).then(() => {
      const view = this.host.peerViews.get(peer);
      return view?.bots[0]?.ownerEpoch === epoch && this.host.syncedPeers.has(peer) ? view : undefined;
    });
    this.host.directoryRequests.set(peer, pending);
    try { await pending; } finally { if (this.host.directoryRequests.get(peer) === pending) this.host.directoryRequests.delete(peer); }
  }

  applySharedDirectory(peer: string, packet: Extract<ControlPacket, { kind: "share.directory.res" }>): void {
    const entry = this.receivedShares.get(peer), view = this.host.peerViews.get(peer), current = view?.bots[0];
    const b = packet.bot;
    if (!this.freshShareDirectory || !entry || !view || !current || !b || !this.host.relay()?.isPeerOnline(peer) ||
        b.id !== entry.grant.botId || b.threadId !== `dm:${b.id}` || b.ownerEpoch !== entry.home.ownerEpoch ||
        b.ownerEpoch !== current.ownerEpoch || !Number.isSafeInteger(packet.seq) || packet.seq < 0 ||
        this.host.syncedPeers.has(peer) && packet.seq < view.seq ||
        typeof b.name !== "string" || typeof b.color !== "string" || typeof b.shape !== "string") return;
    const {
      runningWorkCount: _running,
      doneWorkCount: _done,
      recentDoneWorkIds: _ids,
      avatarStyle: _style,
      avatarExpression: _expr,
      avatarMaterial: _mat,
      avatarView: _view,
      avatarImage: _img,
      ...bot
    } = current;
    const { name, color, shape, avatarStyle, avatarExpression, avatarMaterial, avatarView, avatarImage, runningWorkCount, createdAt, lastReplyAt } = b;
    const replied = Math.max(bot.lastReplyAt ?? 0, Number.isFinite(lastReplyAt) ? lastReplyAt! : 0);
    this.host.peerViews.set(peer, {
      ...view,
      seq: packet.seq,
      bots: [{
        ...bot, name, color, shape,
        ...(typeof avatarStyle === "string" && avatarStyle ? { avatarStyle } : {}),
        ...(isBloubExpressionId(avatarExpression) ? { avatarExpression } : {}),
        ...(isBloubMaterialId(avatarMaterial) ? { avatarMaterial } : {}),
        ...(isBloubViewId(avatarView) ? { avatarView } : {}),
        ...(typeof avatarImage === "string" && avatarImage ? { avatarImage } : {}),
        ...(runningWorkCount !== undefined && Number.isSafeInteger(runningWorkCount) && runningWorkCount >= 0 ? { runningWorkCount } : {}),
        ...(createdAt !== undefined && Number.isFinite(createdAt) ? { createdAt } : {}), ...(replied ? { lastReplyAt: replied } : {}),
        ...(packet.panelVersion === 1 || packet.panelVersion === 2 ? doneSummary(b) : {}),
      }],
    });
    this.host.syncedPeers.add(peer);
    this.host.peerDirectoryProofs.set(peer, "share-v1");
    if (packet.panelVersion === 1 || packet.panelVersion === 2) this.host.panelPeers.add(peer);
    else this.host.panelPeers.delete(peer);
    if (packet.panelVersion === 2) this.host.panelV2Peers.add(peer);
    else this.host.panelV2Peers.delete(peer);
    if (packet.fileTransferVersion === 1) this.host.filePreviews.downloadCapable.add(peer);
    else this.host.filePreviews.downloadCapable.delete(peer);
    this.host.emitMergedSnapshotNow();
  }

  private persistShareCounts(): void {
    const counts = new Map<string, number>();
    for (const { grant, homeHostId } of this.ownedShares.values()) {
      if (homeHostId === this.hostId) counts.set(grant.botId, (counts.get(grant.botId) ?? 0) + 1);
    }
    void this.host.bridge.syncLocalShareCounts?.(counts).catch(() => {});
  }

  clearShareSession(): void {
    this.freshShareDirectory = false;
    for (const peer of [...this.receivedShares.keys(), ...this.guestPeers.keys()]) {
      this.host.clearPeerSession(peer, shareUnavailable());
    }
    this.ownedShares.clear();
    this.receivedShares.clear();
    this.guestPeers.clear();
  }

  removeShare(grant: ShareGrant, requestId?: string): void {
    this.host.relay()?.forgetShare(grant.grantId);
    const wasOwned = this.ownedShares.delete(grant.grantId);
    const peer = grantPeer(grant.grantId), wasReceived = this.receivedShares.delete(peer);
    for (const [viewer, scope] of this.guestPeers) if (scope.grantId === grant.grantId) {
      this.guestPeers.delete(viewer);
      this.host.clearPeerSession(viewer, shareUnavailable());
    }
    if (wasReceived) this.host.clearPeerSession(peer, shareUnavailable());
    if (wasOwned) this.persistShareCounts();
    if (!wasOwned && !wasReceived && !requestId) return;
    const viewer = this.host.credentials()?.accountId === grant.guestAccountId;
    const message = wasReceived && grant.revokedBy !== "guest" ? `${grant.ownerName} 已停止分享「${grant.botName}」` : undefined;
    this.host.bridge.emitRaw({
      type: "share.revoked",
      seq: this.host.nextEmitSeq(this.host.lastLocalSeq()),
      grant,
      botId: viewer ? peerId(peer, grant.botId) : grant.botId,
      threadId: viewer ? peerId(peer, `dm:${grant.botId}`) : `dm:${grant.botId}`,
      ...(requestId ? { requestId } : {}),
      ...(message ? { message } : {}),
    });
    this.host.emitMergedSnapshotNow();
  }

  principalForGuestMessage(message: Message): GuestPrincipal | undefined {
    const entry = message.shareGrantId ? this.ownedShares.get(message.shareGrantId) : undefined;
    if (!entry || message.author.kind !== "person" || message.author.id !== `acct:${entry.grant.guestAccountId}` ||
      message.threadId !== `dm:${entry.grant.botId}` || entry.homeHostId !== this.hostId) return undefined;
    return guestPrincipal(entry.grant, () => this.host.isConnected() && this.ownedShares.get(entry.grant.grantId)?.homeHostId === this.hostId);
  }

  pendingGuestApproval(grantId: string, attention: Attention): "pending-directory" | "revoked" | "active" {
    if (!this.host.isConnected() || !this.freshShareDirectory) return this.host.credentials() ? "pending-directory" : "revoked";
    const entry = this.ownedShares.get(grantId);
    return entry && guestMayAnswer(guestPrincipal(entry.grant, () => entry.homeHostId === this.hostId), attention) ? "active" : "revoked";
  }

  sharedOwnerName(botId: string): string | undefined {
    const entry = [...this.ownedShares.values()].find(({ grant, homeHostId }) => grant.botId === botId && homeHostId === this.hostId);
    return entry?.grant.ownerName;
  }

  shareDeletionFor(bot: Bot): PendingShareDeletion | undefined {
    const guard = this.host.store.readHostGuard();
    const creds = this.host.credentials();
    const accountId = creds?.accountId ?? guard.boundAccountId;
    const coordinatorUrl = creds?.coordinatorUrl ?? guard.boundCoordinatorUrl;
    return accountId && coordinatorUrl ? { botId: bot.id, ownerEpoch: bot.ownerEpoch ?? 0, accountId, coordinatorUrl } : undefined;
  }

  async flushShareDeletions(): Promise<void> {
    if (this.shareDeletions) return this.shareDeletions;
    const credentials = this.host.credentials();
    if (!credentials || !this.host.isConnected() || !this.host.bridge.pendingShareDeletions) return;
    this.shareDeletions = (async () => {
      for (const deletion of await this.host.bridge.pendingShareDeletions!()) {
        if (credentials !== this.host.credentials() || !this.host.isConnected()) return;
        if (deletion.accountId !== credentials.accountId || deletion.coordinatorUrl !== credentials.coordinatorUrl) continue;
        try {
          await coordinatorRequest({
            baseUrl: credentials.coordinatorUrl, path: "/api/v1/shares/bot-deleted", method: "POST",
            token: credentials.deviceToken, body: { botId: deletion.botId, ownerEpoch: deletion.ownerEpoch },
          });
        } catch (e) {
          if (!(e instanceof CoordinatorHttpError) || e.code !== "SHARE_HOME_REQUIRED") throw e;
          // A migration moved this lease away before the old copy's deletion reached the coordinator.
        }
        await this.host.bridge.completeShareDeletion?.(deletion);
      }
    })();
    try { await this.shareDeletions; } finally { this.shareDeletions = undefined; }
  }

  async handleShareCommand(cmd: ShareCommand): Promise<void> {
    const credentials = this.host.credentials(), relay = this.host.relay();
    if (!credentials) throw new CoordinatorHttpError(401, "SHARE_LOGIN_REQUIRED", "登录账号后可以分享或导入 Bot");
    const request = <T extends Record<string, unknown>>(action: string, body?: Record<string, unknown>) => coordinatorRequest<T>({
      baseUrl: credentials.coordinatorUrl, path: `/api/v1/shares/${action}`, method: body ? "POST" : "GET",
      token: credentials.deviceToken, ...(body ? { body } : {}),
    });
    const { requestId } = cmd;
    let event: EventPayload | undefined;
    switch (cmd.type) {
      case "share.create": {
        const found = await this.host.bridge.findLocalBot?.(cmd.botId);
        if (!found?.bot || found.bot.threadId !== `dm:${cmd.botId}`) throw new CoordinatorHttpError(403, "SHARE_HOME_REQUIRED", "请在 Bot 的归属电脑上分享");
        const { id: botId, name, color, ownerEpoch = 0 } = found.bot;
        const resolvedAvatar = resolveBotBloub(found.bot);
        this.host.assertLocalTarget(found.bot, ownerEpoch);
        await this.flushShareDeletions();
        const proof = createShareProof({
          botId,
          name,
          shape: resolvedAvatar.shape,
          color,
          avatarExpression: resolvedAvatar.expression,
          avatarMaterial: resolvedAvatar.material,
          ...(found.bot.avatarView ? { avatarView: resolvedAvatar.view } : {}),
          ownerName: shareDisplayName(credentials.email),
          hostLabel: this.host.identity.label,
        }, ownerEpoch, credentials, this.host.identity);
        const { inviteId, expiresAt } = await request<{ inviteId: string; expiresAt: number }>("create", proof.body);
        event = { type: "share.created", requestId, botId, link: `deepbot://share/${inviteId}#${proof.secret}.${proof.hostKeyFp}`, expiresAt };
        break;
      }
      case "share.inspect":
      case "share.redeem": {
        const link = parseShareLink(cmd.link, credentials.coordinatorUrl);
        const { inviteId, secret, hostKeyFp } = link;
        const { preview } = await request<{ preview: RelaySharePreview }>("inspect", { inviteId, secret });
        verifySharePreview(preview, link);
        if (cmd.type === "share.inspect") {
          event = {
            type: "share.inspected", requestId,
            preview: {
              ownerAccountId: preview.ownerAccountId, card: preview.card,
              expiresAt: preview.expiresAt, remainingSeconds: preview.remainingSeconds, online: preview.home.online,
            },
          };
          break;
        }
        if (!relay) throw shareUnavailable();
        relay.beginShareRedeem();
        let pin: { grantId: string; home: RelaySharePreview["home"] } | undefined;
        try {
          const result = await request<{ grant: ShareGrant; preview: RelaySharePreview; existing: boolean }>("redeem", { inviteId, secret, hostKeyFp });
          const { grant, existing } = result;
          if (grant.ownerAccountId !== preview.ownerAccountId || grant.botId !== preview.card.botId || grant.guestAccountId !== credentials.accountId) throw shareUnavailable();
          pin = { grantId: grant.grantId, home: preview.home };
          verifySharePreview(result.preview, link);
          event = { type: "share.redeemed", requestId, grant, existing, botId: peerId(grantPeer(grant.grantId), grant.botId) };
        } finally {
          relay.finishShareRedeem(pin?.grantId, pin?.home);
        }
        break;
      }
      case "share.revoke": {
        const { grant } = await request<{ grant: ShareGrant }>("revoke", { grantId: cmd.grantId });
        if (credentials !== this.host.credentials()) throw shareUnavailable();
        this.removeShare(grant, requestId);
        break;
      }
      case "share.list": {
        const { owned, received } = await request<{ owned: ShareGrant[]; received: ShareGrant[] }>("list");
        const filtered = cmd.botId ? owned.filter(g => g.botId === cmd.botId && this.ownedShares.get(g.grantId)?.homeHostId === this.hostId) : owned;
        event = { type: "share.listed", requestId, owned: filtered, received: cmd.botId ? [] : received };
        break;
      }
    }
    if (credentials !== this.host.credentials()) throw shareUnavailable();
    const seq = this.host.nextEmitSeq(this.host.lastLocalSeq());
    if (event) this.host.bridge.emitRaw({ ...event, seq });
    this.host.bridge.emitRaw({ type: "ack", requestId, seq });
  }

  async handleGuestPacket(peer: string, epoch: number, principal: GuestPrincipal, packet: ControlPacket): Promise<void> {
    const relay = this.host.relay();
    const send = (response: ControlPacket, requestId?: string) => {
      if (principal.active() && relay === this.host.relay()) relay?.sendControlPacket(peer, response, requestId);
    };
    if (!principal.active()) return;
    switch (packet.kind) {
      case "directory.sync.req": {
        const { snapshot, seq } = await this.host.bridge.readLocalState();
        if (!principal.active() || relay !== this.host.relay()) return;
        const bot = this.sharedDirectoryBot(snapshot, principal.botId, epoch);
        if (bot) {
          send({ kind: "share.directory.res", requestId: packet.requestId, seq, previewVersion: 1, shareVersion: 1, panelVersion: 1, fileTransferVersion: 1, bot }, packet.requestId);
          this.host.directorySignatures.set(peer, JSON.stringify(bot));
          if (packet.panelVersion === 1 || packet.panelVersion === 2) this.host.panelPeers.add(peer);
          else this.host.panelPeers.delete(peer);
          const prev = this.host.prevLocalSnapshot();
          if (prev.snapshot && prev.seq > seq) this.pushSharedDirectories(principal.botId);
        }
        return;
      }
      case "panel.req":
        await this.host.respondToPanel(peer, packet, principal.active, { principal, epoch });
        return;
      case "command.fwd": {
        const requestId = packet.requestId;
        try {
          if (!packet.command || !isGuestCommand(packet.command)) throw ownerOnly();
          const command = decodeHostMessage(packet.command);
          if (!isGuestCommand(command)) throw ownerOnly();
          if (packet.expectedEpoch !== epoch) throw shareUnavailable();
          await this.handleGuestCommand(peer, epoch, principal, requestId, command);
        } catch (error) {
          send({
            kind: "command.res", requestId, seq: this.host.lastLocalSeq(), ok: false,
            error: error instanceof Error ? error.message : String(error),
            ...(error instanceof CoordinatorHttpError ? { code: error.code } : {}),
          }, requestId);
        }
        return;
      }
      case "thread.unwatch":
        if (this.host.peerSubscriptions.get(peer) === packet.threadId) {
          this.host.peerSubscriptions.delete(peer);
          this.host.outboundStreams.delete(peer);
        }
        return;
      case "image.req":
        await this.host.servePeerImage(peer, packet, principal);
        return;
      case "preview.req":
      case "preview.ping":
      case "preview.credit":
      case "preview.cancel":
      case "preview.inspect.req":
        if ((packet.kind === "preview.req" || packet.kind === "preview.inspect.req") &&
            (!previewRef(packet.ref) || packet.ref.botId !== principal.botId ||
            packet.ref.ownerEpoch !== epoch || !sharedPreviewMessageId(packet.ref.source))) {
          send(packet.kind === "preview.inspect.req"
            ? { kind: "preview.inspect.res", requestId: packet.requestId, error: ownerOnly().message }
            : { kind: "preview.error", requestId: packet.requestId, message: ownerOnly().message });
          return;
        }
        this.host.filePreviews.receive(peer, packet, {
          authorized: principal.active,
          open: (ref, active) => this.host.bridge.openPreview(ref, active, { guest: principal }),
          inspect: (ref, active) => this.host.bridge.inspectPreview(ref, active, { guest: principal }),
        });
        return;
      default:
        if ("requestId" in packet && typeof packet.requestId === "string") {
          const { requestId } = packet;
          send({ kind: "command.res", requestId, seq: this.host.lastLocalSeq(), ok: false, code: "SHARE_OWNER_ONLY", error: ownerOnly().message }, requestId);
        }
    }
  }

  private async handleGuestCommand(peer: string, epoch: number, principal: GuestPrincipal, requestId: string, cmd: GuestCommand): Promise<void> {
    if (cmd.type === "message.history") {
      assertGuestThread(principal, principal.botId, cmd.threadId);
      await this.host.handlePeerHistory(peer, { kind: "command.fwd", requestId, expectedEpoch: epoch, command: cmd }, cmd, principal);
      return;
    }
    if (isChatSend(cmd)) {
      assertGuestThread(principal, cmd.botId, cmd.threadId);
    }
    const found = await this.host.bridge.findLocalBot?.(principal.botId);
    this.host.assertLocalTarget(found?.bot, epoch, `dm:${principal.botId}`);
    if (!principal.active() || !this.host.bridge.executeGuestCommand) throw shareUnavailable();
    const result = await this.host.bridge.executeGuestCommand(cmd, principal);
    if (principal.active()) this.host.relay()?.sendControlPacket(peer, { kind: "command.res", requestId, seq: result.seq, ok: true }, requestId);
  }

  private sharedDirectoryBot(snapshot: Snapshot, botId: string, epoch: number): DirectoryEntry | undefined {
    const bot = snapshot.bots.find(b => b.id === botId);
    if (!bot) return;
    this.host.assertLocalTarget(bot, epoch, `dm:${botId}`);
    const { id, threadId, name, color, shape, avatarStyle, avatarExpression, avatarMaterial, avatarView, avatarImage, createdAt, lastReplyAt } = bot;
    const base = {
      id, threadId, name, color, shape, ownerEpoch: epoch,
      ...(avatarStyle !== undefined ? { avatarStyle } : {}),
      ...(avatarExpression !== undefined ? { avatarExpression } : {}),
      ...(avatarMaterial !== undefined ? { avatarMaterial } : {}),
      ...(avatarView !== undefined ? { avatarView } : {}),
      ...(avatarImage !== undefined ? { avatarImage } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}), ...(lastReplyAt !== undefined ? { lastReplyAt } : {}),
    };
    if (bot.hidden) return base;
    const works = snapshot.works.filter(w => shareWorkBelongsToBot(w, bot));
    return {
      ...base, runningWorkCount: runningCounts(works).get(id) ?? 0,
      ...(doneCounts(works).get(id) ?? { doneWorkCount: 0, recentDoneWorkIds: [] }),
    };
  }

  pushSharedDirectories(botId?: string): void {
    const relay = this.host.relay(), prev = this.host.prevLocalSnapshot();
    const snapshot = prev.snapshot;
    if (!relay?.controlConnected || !this.freshShareDirectory || this.host.isClosing() || !snapshot) return;
    for (const [peer, { grantId, epoch }] of this.guestPeers) {
      const owner = this.ownedShares.get(grantId)?.grant.botId;
      if (!owner || botId && owner !== botId || !this.host.panelPeers.has(peer) || !relay.isPeerOnline(peer)) continue;
      try {
        const bot = this.sharedDirectoryBot(snapshot, owner, epoch);
        if (!bot) continue;
        const signature = JSON.stringify(bot);
        if (signature === this.host.directorySignatures.get(peer)) continue;
        relay.sendControlPacket(peer, {
          kind: "share.directory.res", requestId: `share-dir-push:${randomUUID()}`,
          seq: prev.seq, previewVersion: 1, shareVersion: 1, panelVersion: 1, fileTransferVersion: 1, bot,
        });
        this.host.directorySignatures.set(peer, signature);
      } catch {
        // The lease or connection changed while publishing.
      }
    }
  }

  broadcastGuestDelta(seq: number, event: ThreadDelta): void {
    const relay = this.host.relay(), snapshot = this.host.prevLocalSnapshot().snapshot;
    if (!relay?.controlConnected || !snapshot || !this.guestPeers.size) return;
    const bot = snapshot.bots.find(b => b.threadId === event.threadId);
    if (!bot) return;
    const count = runningCounts(snapshot.works).get(bot.id) ?? 0;
    const selectedCards = new Set([...(event.attentions ?? []).map(a => a.id), ...event.messages.flatMap(m => m.attentionId ? [m.attentionId] : [])]);
    const attentionById = new Map(snapshot.attentions.filter(a => a.threadId === event.threadId).map(a => [a.id, a]));
    for (const attention of event.attentions ?? []) attentionById.set(attention.id, attention);
    for (const [peer, { grantId, epoch }] of this.guestPeers) {
      const entry = this.ownedShares.get(grantId), stream = this.host.outboundStreams.get(peer);
      if (!entry || entry.grant.botId !== bot.id || this.host.peerSubscriptions.get(peer) !== event.threadId || !stream || !relay.isPeerOnline(peer)) continue;
      const principal = guestPrincipal(entry.grant, () => this.guestPeers.has(peer) && relay === this.host.relay() && relay.isPeerOnline(peer));
      try {
        this.host.assertLocalTarget(bot, epoch, event.threadId);
        const projected = projectShareHistory(principal, event.messages, [...attentionById.values()]);
        const { threadId, typing, lastReplyAt } = event;
        relay.sendControlPacket(peer, {
          kind: "event.push", fromHostId: this.hostId, seq,
          stream: { requestId: stream.requestId, ordinal: ++stream.ordinal, ownerEpoch: epoch },
          event: {
            type: "thread.delta", threadId, typing, messages: projected.messages,
            ...(!this.host.panelPeers.has(peer) ? { runningWorkCount: count } : {}),
            attentions: projected.attentions.filter(a => selectedCards.has(a.id)),
            attentionPlaceholders: projected.attentionPlaceholders.filter(a => selectedCards.has(a.id)),
            ...(lastReplyAt !== undefined ? { lastReplyAt } : {}),
          },
        });
      } catch {
        // The authoritative lease or connection changed while publishing.
      }
    }
  }
}
