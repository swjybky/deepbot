import type { AvatarShapeId, AvatarStyleId, BloubExpressionId, BloubMaterialId, BloubViewId } from "../theme/avatar";
import type { Bot as ProtocolBot, BotOwnershipStatus, BotPreview, ChatFile, ChatImage, MessageWorkRole } from "../../../../packages/agent/src/protocol";

export interface Bot {
  id: string;
  name: string;
  shape: AvatarShapeId;
  /** Legacy built-in 2D avatar style. */
  avatarStyle?: AvatarStyleId;
  /** Bloub resting expression ID. */
  avatarExpression?: BloubExpressionId;
  /** Bloub material ID. */
  avatarMaterial?: BloubMaterialId;
  /** Bloub camera view preset. */
  avatarView?: BloubViewId;
  /** Optional persisted custom local avatar image data URI. */
  avatarImage?: string;
  /** A hex from botColors; also the accent color while the bot is open. */
  color: string;
  pinned?: boolean;
  pinnedAt?: number;
  hidden?: boolean;
  createdAt?: number;
  /** Set by the owning host when the Bot posts; drives the unpinned sidebar order. */
  lastReplyAt?: number;
  readAt?: number;
  markedUnread?: boolean;
  unreadCount?: number;
  preview?: Readonly<BotPreview>;
  supervisor?: boolean;
  memberBotIds?: readonly string[];
  threadId?: string;
  hostLabel?: string;
  isRemote?: boolean;
  ownershipStatus?: BotOwnershipStatus;
  migratable?: boolean;
  readOnlyReason?: string;
  share?: ProtocolBot["share"];
  tasks: BotTask[];
}

export interface BotTask {
  id: string;
  name: string;
  enabled: boolean;
  schedule: string;
  description: string;
  triggerKind: "schedule" | "work_done";
  canToggle: boolean;
  workId?: string;
}

export type ChatMessage = {
  id: string;
  role: "user" | "assistant" | "participant";
  kind: "text";
  text: string;
  authorName?: string;
  requestId?: string;
  createdAt?: number;
  workId?: string;
  resultWorkId?: string;
  workTitle?: string;
  workRole?: MessageWorkRole;
  attentionId?: string;
  replyTo?: string;
  replyText?: string;
  reactions?: readonly string[];
  images?: readonly ChatImage[];
  files?: readonly ChatFile[];
  pendingStatus?: "sending" | "failed";
  pendingError?: string;
};
