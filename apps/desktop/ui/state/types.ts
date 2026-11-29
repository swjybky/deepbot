import type { AvatarShapeId } from "../theme/avatar";
import type { BotOwnershipStatus, ChatImage } from "../../../../packages/agent/src/protocol";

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
  tasks: BotTask[];
  library: LibraryItem[];
  messages: ChatMessage[];
}

export interface BotTask {
  id: string;
  name: string;
  enabled: boolean;
  schedule: string;
}

export interface LibraryItem {
  name: string;
  meta: string;
}

export type ChatMessage =
  | { id: string; role: "user" | "assistant"; kind: "text"; text: string; requestId?: string; createdAt?: number; workId?: string; workTitle?: string; attentionId?: string; replyTo?: string; replyText?: string; reactions?: readonly string[]; images?: readonly ChatImage[]; pendingStatus?: "sending" | "failed"; pendingError?: string }
  | { id: string; role: "user" | "assistant"; kind: "link"; host: string; url: string };
