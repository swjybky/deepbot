// The app's design-system layer: every screen builds from these, not from raw nsh/base controls.
export { avatarHover, BotAvatar, type AvatarMood, type BotAvatarActionTrigger } from "./BotAvatar";
export {
  BloubPreviewStage,
  BotAvatarEditor,
  createBloubPreviewController,
  loadBotAvatarImageFile,
  type BloubPreviewController,
  type BotAvatarMode,
} from "./BotAvatarEditor";
export { resolveUnreadBadge, resolveUnreadBadgeColor, UNREAD_BADGE_BG, UNREAD_BADGE_COLORS, UnreadBadge, unreadBadgeAccessibilityLabel, type UnreadBadgeDisplay, type UnreadBadgeProps, type UnreadBadgeSize } from "./UnreadBadge";
export { resolveWorkBadge, resolveWorkBadgeColor, WORK_BADGE_COLORS, WorkBadge, workBadgeAccessibilityLabel, type WorkBadgeDisplay, type WorkBadgeProps, type WorkBadgeSize, type WorkBadgeTone } from "./WorkBadge";
export { Button } from "./Button";
export { Pressable, pressCursor } from "./Pressable";
export { Icon } from "./Icon";
export { IconButton } from "./IconButton";
export { ActionRow, Card, EmptyState, Group, IconTile, ListRow, SectionLabel, StatusDot } from "./List";
export { AddTileCard, TileCard, TileGrid } from "./TileCard";
export { NavItem, NavList } from "./Nav";
export { Modal, ModalBody, ModalCloseButton, ModalFooter, ModalHeader } from "./Modal";
export { SegmentedTabs } from "./SegmentedTabs";
export { SelectField, type SelectOption } from "./SelectField";
export { MultiSelectField } from "./MultiSelectField";
export { Switch } from "./Switch";
export { TextField } from "./TextField";
export { UserAvatar } from "./UserAvatar";
export { MessageInput } from "./MessageInput";
export { MarkdownText } from "./MarkdownText";
export { MarkdownTable } from "./MarkdownTable";
export { MarkdownImage, type MarkdownImageSource } from "./MarkdownImage";
export { ActivityCard } from "./ActivityCard";
export { AutoField } from "./AutoField";

export { FormField, FormRow } from "./FormField";
export { DisclosureRow } from "./DisclosureRow";

export { FeedbackHost } from "./FeedbackHost";
export { ThinkingIndicator } from "./ThinkingIndicator";
export { PulsingDots } from "./PulsingDots";
export { ResizableColumns } from "./ResizableColumns";

export { FloatingHeader } from "./FloatingHeader";
export { ChoiceCard } from "./ChoiceCard";
export { BotMemberChecklist } from "./BotMemberChecklist";
export { BotModelSelector, type BotModelSelectionPatch } from "./BotModelSelector";
export {
  computeFlip,
  configureSectionLayout,
  CONTINUOUS_CSS_EASE,
  CONTINUOUS_EASE,
  DirectionalPane,
  measureRect,
  MOTION_MS,
  MOVE_EASE,
  popoverAnchorStyle,
  popoverEdgeStyle,
  popoverOrigin,
  StaggerRow,
  type FlipDelta,
  type ScreenRect,
} from "./motion";
