import type { AvatarShapeId } from "../theme/avatar";
import type { Bot as ProtocolBot, BotOwnershipStatus, ChatFile, ChatImage } from "../../../../packages/agent/src/protocol";

export interface Bot {
  id: string;
  name: string;
  shape: AvatarShapeId;
  /** A hex from botColors; also the accent color while the bot is open. */
  color: string;
  pinned?: boolean;
  pinnedAt?: number;
  hidden?: boolean;
  createdAt?: number;
  /** Set by the owning host when the Bot posts; drives the unpinned sidebar order. */
  lastReplyAt?: number;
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
  library: LibraryItem[];
  messages: ChatMessage[];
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

export interface LibraryItem {
  name: string;
  meta: string;
}

export type ChatMessage =
  | { id: string; role: "user" | "assistant" | "participant"; kind: "text"; text: string; authorName?: string; requestId?: string; createdAt?: number; workId?: string; resultWorkId?: string; workTitle?: string; attentionId?: string; replyTo?: string; replyText?: string; reactions?: readonly string[]; images?: readonly ChatImage[]; files?: readonly ChatFile[]; pendingStatus?: "sending" | "failed"; pendingError?: string }
  | { id: string; role: "user" | "assistant"; kind: "link"; host: string; url: string };
