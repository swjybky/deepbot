export type LaneName = "control" | "bulk";

export type DeviceInfo = {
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

export type ShareCard = {
  botId: string;
  name: string;
  shape: string;
  color: string;
  avatarExpression?: string;
  avatarMaterial?: string;
  avatarView?: string;
  ownerName: string;
  hostLabel: string;
};
export type ShareRevocation = "owner" | "guest" | "bot_deleted";
export type ShareGrant = {
  grantId: string;
  ownerAccountId: string;
  guestAccountId: string;
  ownerName: string;
  guestName: string;
  botId: string;
  botName: string;
  scope: "chat";
  createdAt: number;
  revokedAt?: number;
  revokedBy?: ShareRevocation;
};
export type ShareDeviceKey = Pick<DeviceInfo, "hostId" | "signPubKey" | "boxPubKey">;
export type ShareHome = ShareDeviceKey & { ownerEpoch: number; online: boolean };
export type SharePreview = {
  ownerAccountId: string;
  card: ShareCard;
  cardSignature: string;
  home: ShareHome;
  expiresAt: number;
  remainingSeconds: number;
};
export type ShareDirectory = {
  owned: { grant: ShareGrant; homeHostId: string; ownerEpoch: number; devices: ShareDeviceKey[] }[];
  received: { grant: ShareGrant; card: ShareCard; home: ShareHome }[];
};

export type BotLeaseRecord = {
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

export type MigrationStatus = "FROZEN" | "COMMITTED" | "ABORTED";

export type MigrationRecord = {
  migrationId: string;
  accountId: string;
  botId: string;
  fromHostId: string;
  toHostId: string;
  expectedEpoch: number;
  status: MigrationStatus;
  freezeReceipt?: FreezeReceipt;
  cutoverReceipt?: CutoverReceipt;
  abortReceipt?: AbortReceipt;
  createdAt: number;
  updatedAt: number;
};

export type LeaseRegistrationItem = {
  botId: string;
  ownerEpoch: number;
  migratable: boolean;
  placement: "active" | "migrating_out" | "archived_out";
  activeMigrationId?: string;
};

export type LeaseVerificationOutcome =
  | { status: "ACTIVE"; homeHostId: string; ownerEpoch: number; migratable: boolean }
  | { status: "NOT_MIGRATABLE"; homeHostId: string; ownerEpoch: number; migratable: false }
  | { status: "FENCED_OUT"; reason: string; authoritative: BotLeaseRecord }
  | { status: "MIGRATING_FROZEN"; migrationId?: string; authoritative: BotLeaseRecord };

export type CoordinatorMetrics = {
  rssBytes: number;
  heapUsedBytes: number;
  cpuUserMicros: number;
  cpuSystemMicros: number;
  controlConnections: number;
  bulkConnections: number;
  controlRxBytes: number;
  controlTxBytes: number;
  controlRxFrames: number;
  controlTxFrames: number;
  bulkRxBytes: number;
  bulkTxBytes: number;
  bulkRxFrames: number;
  bulkTxFrames: number;
  bulkThrottleEvents: number;
  uptimeMs: number;
};
