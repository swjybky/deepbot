import type {
  Artifact,
  Assignment,
  Attention,
  BloubExpressionId,
  BloubMaterialId,
  BloubViewId,
  Bot,
  BotOwnershipStatus,
  BotPlacement,
  ChatToolProgress,
  EventPayload,
  HostMessage,
  HistoryUnchanged,
  Memory,
  Message,
  MigrationJobState,
  PanelQuery, PanelResult, Report,
  RouteRule,
  Routine,
  ShareCard,
  ShareGrant,
  Thread,
  ThreadHistorySummary,
  Work,
} from "../protocol.ts";

export type ShareDeviceKey = Pick<DeviceDirectoryEntry, "hostId" | "signPubKey" | "boxPubKey">;
export type RelayShareHome = ShareDeviceKey & { ownerEpoch: number; online: boolean };
export type RelaySharePreview = { ownerAccountId: string; card: ShareCard; cardSignature: string; home: RelayShareHome; expiresAt: number; remainingSeconds: number };
export type RelayShareDirectory = {
  owned: { grant: ShareGrant; homeHostId: string; ownerEpoch: number; devices: ShareDeviceKey[] }[];
  received: { grant: ShareGrant; card: ShareCard; home: RelayShareHome }[];
};
export type PendingShareDeletion = { botId: string; ownerEpoch: number; accountId: string; coordinatorUrl: string };

export type ExportedApproval = {
  id: string;
  workId: string;
  assignmentId: string;
  fingerprint: string;
  used: boolean;
  approved: boolean;
};

export type DeviceDirectoryEntry = {
  hostId: string;
  accountId: string;
  deviceId: string;
  label: string;
  platform: string;
  signPubKey: string;
  boxPubKey: string;
  pubKeyFingerprint: string;
  online: boolean;
  lastSeenAt: number;
  createdAt: number;
  shareVersion?: 1;
  revokedAt?: number;
};

export type BotLeaseInfo = {
  accountId: string;
  botId: string;
  homeHostId: string;
  ownerEpoch: number;
  migratable: boolean;
  placement: "active" | "migrating_out" | "archived_out";
  activeMigrationId?: string;
  updatedAt: number;
};

export type FreezeReceipt = {
  migrationId: string;
  botId: string;
  fromHostId: string;
  toHostId: string;
  expectedEpoch: number;
  inFlightCount: 0;
  frozenAt: number;
};

export type CutoverReceipt = {
  migrationId: string;
  botId: string;
  fromHostId: string;
  homeHostId: string;
  ownerEpoch: number;
  committedAt: number;
};

export type AbortReceipt = {
  migrationId: string;
  botId: string;
  homeHostId: string;
  ownerEpoch: number;
  abortedAt: number;
};

export type HostIdentity = {
  version: 1;
  hostId: string;
  deviceId: string;
  label: string;
  platform: string;
  signPubKey: string;
  signPrivKey: string;
  boxPubKey: string;
  boxPrivKey: string;
  pubKeyFingerprint: string;
  createdAt: number;
};

export type AccountCredentials = {
  version: 1;
  coordinatorUrl: string;
  accountId: string;
  email: string;
  hostId: string;
  deviceId: string;
  deviceToken: string;
  loggedInAt: number;
};

export type LocalBotPlacement = {
  botId: string;
  homeHostId: string;
  ownerEpoch: number;
  placement: BotPlacement;
  migratable: boolean;
  activeMigrationId?: string;
  freezeReceipt?: FreezeReceipt;
  cutoverReceipt?: CutoverReceipt;
  promotedToBotId?: string;
  updatedAt: number;
};

export type PlacementStateFile = {
  version: 1;
  bots: Record<string, LocalBotPlacement>;
};

export type HostGuardRecord = {
  version: 1;
  dataDir: string;
  boundAccountId?: string;
  boundCoordinatorUrl?: string;
  boundHostId?: string;
  migratableBots: Record<string, {
    migratable: true;
    maxEpochSeen: number;
    lastKnownHomeHostId: string;
    lastKnownPlacement: BotPlacement;
    activeMigrationId?: string;
    updatedAt: number;
  }>;
  promotedSourceBots: Record<string, {
    newBotId: string;
    promotedAt: number;
  }>;
};

export type BootGateStatus =
  | "ACTIVE"
  | "PENDING_LEASE_VERIFY"
  | "OFFLINE_UNVERIFIED_LOCKED"
  | "FROZEN_MIGRATING"
  | "FENCED_OUT"
  | "PROMOTED_SUPERSEDED";

export type ArchivedMessagePageExport = {
  chunkIndex: number;
  messages: Message[];
};

export type SerializedConversationEntry = {
  id: number;
  kind: string;
  model?: unknown;
  data?: unknown;
  head?: number;
  edits?: { target: number; [key: string]: unknown }[];
};

export type BotModelHint = {
  provider: string;
  model: string;
  api: string;
  name: string;
};

export type BotMigrationBundle = {
  schemaVersion: 1;
  migrationId: string;
  sourceHostId: string;
  targetHostId: string;
  sourceEpoch: number;
  targetEpoch: number;
  exportedAt: number;
  bot: Bot;
  modelHint: BotModelHint;
  thread: Thread;
  liveMessages: Message[];
  archivedPages: ArchivedMessagePageExport[];
  archiveMeta?: { chunkCount: number; archivedCount: number; lastChunkSize: number };
  works: Work[];
  assignments: Assignment[];
  artifacts: Artifact[];
  attentions: Attention[];
  rules: RouteRule[];
  routines: Routine[];
  memories: Memory[];
  reports: Report[];
  approvals: ExportedApproval[];
  conversations: {
    foreground: {
      oldConversationId: string;
      entries: SerializedConversationEntry[];
    };
    workers: Record<string, {
      oldConversationId: string;
      entries: SerializedConversationEntry[];
    }>;
  };
  imageChecksums: Record<string, { bytes: number; sha256: string }>;
  workspaceChecksums: Record<string, { bytes: number; sha256: string }>;
  manifestSha256: string;
};

export type PeerBotView = {
  accountScope?: string;
  hostId: string;
  hostLabel: string;
  seq: number;
  bots: Bot[];
  threads: Thread[];
  messages: Message[];
  works: Work[];
  assignments: Assignment[];
  attentions: Attention[];
  artifacts: Artifact[];
  rules: RouteRule[];
  routines: Routine[];
  memories: Memory[];
  typing: Record<string, boolean>;
  chatActivity?: Record<string, "processing" | "thinking" | "tool" | "dispatch" | "reply">;
  chatTools?: Record<string, ChatToolProgress>;
  threadHistory?: Record<string, ThreadHistorySummary>;
  errors: Record<string, string>;
};

export type EncryptedEnvelope = {
  v: 1;
  envelopeId: string;
  accountId: string;
  grantId?: string;
  fromHostId: string;
  toHostId: string;
  seq: number;
  purpose: string;
  sentAt: number;
  ephPubKey: string;
  iv: string;
  tag: string;
  ciphertext: string;
  sig: string;
};

export type DirectoryEntry = Pick<Bot, "id" | "threadId" | "name" | "color" | "shape" | "avatarStyle" | "avatarExpression" | "avatarMaterial" | "avatarView" | "avatarImage" | "createdAt" | "pinned" | "pinnedAt" | "lastReplyAt" | "readAt" | "markedUnread" | "unreadCount" | "seenDoneWorkIds" | "preview" | "supervisor" | "ownerEpoch" | "migratable" | "runningWorkCount" | "doneWorkCount" | "recentDoneWorkIds" | "hidden">;
type PeerResponseEvent = Exclude<EventPayload, { type: "message.history.loaded" }> | HistoryUnchanged |
  (Extract<EventPayload, { type: "message.history.loaded" }> & { mode?: "window"; windowDigest?: string; error?: string });

export type ControlPacket = import("../preview.ts").PreviewPacket
  | { kind: "share.directory.res"; requestId: string; seq: number; bot: DirectoryEntry; previewVersion: 1; shareVersion: 1; panelVersion?: 1 | 2; routineVersion?: 2; fileTransferVersion?: 1 }
  | { kind: "directory.page"; requestId: string; seq: number; label: string; bots: DirectoryEntry[]; canCreate?: true; previewVersion?: 1; panelVersion?: 1 | 2; syncVersion?: 1; signature?: string; routineVersion?: 2; fileTransferVersion?: 1 }
  | { kind: "directory.unchanged"; requestId: string; seq: number; syncVersion: 1; signature: string; panelVersion?: 1 | 2; routineVersion?: 2; fileTransferVersion?: 1 }
  | { kind: "panel.req"; requestId: string; botId: string; epoch: number; query: PanelQuery; previewVersion?: 1 }
  | { kind: "panel.res"; requestId: string; result?: PanelResult; error?: string }
  | { kind: "thread.unwatch"; threadId: string }
  | { kind: "control.chunk"; streamId: string; index: number; count: number; data: string }
  | { kind: "snapshot.sync.req" | "directory.sync.req"; requestId: string; sinceSeq?: number; directoryVersion?: 2; panelVersion?: 1 | 2; previewVersion?: 1; previews?: boolean; syncVersion?: 1; known?: { signature: string }; routineVersion?: 2 }
  | { kind: "snapshot.sync.res"; requestId: string; snapshot: PeerBotView; directoryVersion?: 2; panelVersion?: 1 | 2; previewVersion?: 1; routineVersion?: 2; fileTransferVersion?: 1 }
  | { kind: "event.push"; fromHostId: string; seq: number; event: EventPayload; stream?: { requestId: string; ordinal: number; ownerEpoch?: number } }
  | {
      kind: "command.fwd";
      requestId: string;
      expectedEpoch?: number;
      command:
        | HostMessage
        | {
            type: "bot.create";
            requestId: string;
            name: string;
            shape?: string;
            color?: string;
            avatarExpression?: BloubExpressionId;
            avatarMaterial?: BloubMaterialId;
            avatarView?: BloubViewId;
          };
    }
  | { kind: "command.res"; requestId: string; ok: boolean; seq: number; botId?: string; event?: PeerResponseEvent; error?: string; code?: string }
  | { kind: "dispatch.files.locate"; requestId: string }
  | { kind: "dispatch.files.put"; requestId: string; environmentId: string; botId: string; fileId: string; name: string; data: string }
  | { kind: "dispatch.files.res"; requestId: string; environmentId?: string; path?: string; error?: string }
  | { kind: "image.req"; requestId: string; messageId: string; imageId: string; streamId: string }
  | { kind: "image.meta"; requestId: string; streamId: string; mimeType: string; totalBytes: number; sha256: string }
  | { kind: "image.err"; requestId: string; streamId: string; message: string }
  | { kind: "migrate.stage.init"; requestId: string; migrationId: string; botId: string; fromHostId: string; toHostId: string; expectedEpoch: number; freezeReceipt: FreezeReceipt; totalAssets: number; totalBytes: number; bundleStreamId: string }
  | { kind: "migrate.stage.ready"; requestId: string; migrationId: string; ok: boolean; missingChunks?: number[]; error?: string }
  | { kind: "migrate.chunk.ack"; migrationId: string; streamId: string; chunkIndex: number; ok: boolean; error?: string }
  | { kind: "migrate.verify.req"; requestId: string; migrationId: string }
  | { kind: "migrate.verify.res"; requestId: string; migrationId: string; ok: boolean; error?: string }
  | { kind: "migrate.commit.req"; requestId: string; migrationId: string }
  | {
      kind: "migrate.commit.res";
      requestId: string;
      migrationId: string;
      ok: boolean;
      cutoverReceipt?: CutoverReceipt;
      code?: string;
      error?: string;
    }
  | { kind: "migrate.abort.notice"; requestId: string; migrationId: string; abortReceipt: AbortReceipt }
  | { kind: "migrate.commit.notice"; requestId: string; migrationId: string; cutoverReceipt: CutoverReceipt };

export type BulkFrameHeader = {
  v: 1;
  kind: "relay.bulk";
  envelopeId: string;
  accountId: string;
  grantId?: string;
  fromAccountId?: string;
  fromHostId: string;
  toHostId: string;
  streamId: string;
  channel: "image" | "migration" | "preview";
  assetKind?: "bundle" | "image" | "workspace";
  assetName?: string;
  seq: number;
  chunkIndex: number;
  totalChunks: number;
  plainBytes: number;
  plainSha256: string;
  sentAt: number;
  ephPubKey: string;
  iv: string;
  tag: string;
  sig: string;
};

export type MigrationJobDisk = {
  migrationId: string;
  botId: string;
  botName: string;
  role: "source" | "target";
  fromHostId: string;
  toHostId: string;
  expectedEpoch: number;
  state: MigrationJobState;
  freezeReceipt?: FreezeReceipt;
  cutoverReceipt?: CutoverReceipt;
  abortReceipt?: AbortReceipt;
  progressBytes?: number;
  totalBytes?: number;
  error?: string;
  updatedAt: number;
};
