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
  revokedAt?: number;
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
