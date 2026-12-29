import { signal, untracked } from "nsh";
import type { ScreenRect } from "../components/motion";
import { currentBot, currentBotId } from "./bots";
import { preferences } from "./preferences";
import { markRead } from "./unread";
import type { Artifact, Memory } from "./runtime";

export type ModalName = "settings" | "createBot" | "renameBot" | "libraryPreview" | "workDetail" | "botConfiguration" | "supervisorMembers" | "shareBot" | "teamManagement" | "newHerdrAgent" | "newHerdrSpace" | "herdrSpaceManage";
export type AppSurface = "bot" | "herdr";
export type SidebarMode = "list" | "team";
export type TeamManagementTarget = { teamId?: string; focusBotId?: string; mode?: "create" | "edit" };
export type BotConfigurationSection = "rules" | "routines" | "avatar" | "instructions" | "skills";
export type BotConfigurationOpenOptions = {
  itemId?: string;
  createNew?: boolean;
};
export type PreviewGalleryItem = {
  ref: import("../../../../packages/agent/src/protocol").PreviewRef;
  name: string;
};
export type PreviewGallery = {
  items: readonly PreviewGalleryItem[];
  index: number;
};
type LibraryEntry =
  | { kind: "file"; ref: import("../../../../packages/agent/src/protocol").PreviewRef; name: string; systemPath?: string; gallery?: PreviewGallery }
  | { kind: "artifact"; item: Artifact }
  | { kind: "memory"; item: Memory; mode?: "view" | "edit" }
  | { kind: "memoryCreate"; botId: string };
export type SettingsSection = "general" | "models" | "agents" | "executors" | "tools" | "skills" | "computer" | "permissions";
export type InfoTab = "activity" | "library" | "configuration";
export type OverviewWorkList = "running" | "done";

/** Top-level desktop surface switched by the sidebar header oval tab (Bot <-> Herdr). */
export const appSurface = signal<AppSurface>("bot");
export function setAppSurface(next: AppSurface) {
  if (untracked(appSurface) === next) return;
  appSurface.set(next);
}

/** The right-hand bot info panel (点击头像拉出). */
export const infoPanelOpen = signal(false);
export const infoTab = signal<InfoTab>("activity");
export const sharedWorkList = signal<{ botId: string; topic: OverviewWorkList; selection: number } | null>(null);
let workListSelection = 0;
/** At most one modal is open at a time. */
export const modal = signal<ModalName | null>(null);
const nativeModals = signal(0);
export const modalCoversChat = () => modal() !== null || nativeModals() > 0;
export async function duringNativeModal<T>(show: () => Promise<T>) {
  nativeModals.set(untracked(nativeModals) + 1);
  try { return await show(); }
  finally { nativeModals.set(untracked(nativeModals) - 1); }
}
export const libraryPreview = signal<LibraryEntry | null>(null);
export const workDetailId = signal<string | null>(null);
export const modalSourceRect = signal<ScreenRect | null>(null);
export const botPillOriginRect = signal<ScreenRect | null>(null);
export const botConfiguration = signal<{
  botId: string;
  section: BotConfigurationSection;
  itemId?: string;
  createNew?: boolean;
} | null>(null);
export const supervisorMembersBotId = signal<string | null>(null);
export const sidebarMode = signal<SidebarMode>("list");
export const teamManagementTarget = signal<TeamManagementTarget | null>(null);
export const settingsSection = signal<SettingsSection>("general");
/** The Bot the 重命名 dialog edits. */
export const renamingBotId = signal("");
export const sharingBotId = signal("");
export const managingHerdrWorkspaceId = signal("");
export const newHerdrAgentWorkspaceId = signal("");
export const chatScrollToBottomSeq = signal(0);
export const composerFocusRequest = signal<{ seq: number; returnToHidden: boolean }>({
  seq: 0,
  returnToHidden: false,
});
export const composerDraftAppend = signal<{ seq: number; botId: string; text: string }>({
  seq: 0,
  botId: "",
  text: "",
});

export function appendComposerDraft(botId: string, text: string) {
  const trimmed = text.trim();
  if (!botId.trim() || !trimmed) return;
  const prev = untracked(composerDraftAppend);
  composerDraftAppend.set({ seq: prev.seq + 1, botId: botId.trim(), text: trimmed });
}

export function requestChatScrollToBottom() {
  chatScrollToBottomSeq.set(untracked(chatScrollToBottomSeq) + 1);
}

export function requestComposerFocus(options?: { returnToHidden?: boolean }) {
  const prev = untracked(composerFocusRequest);
  composerFocusRequest.set({
    seq: prev.seq + 1,
    returnToHidden: options?.returnToHidden === true,
  });
}

export function clearComposerReturnToHidden() {
  const prev = untracked(composerFocusRequest);
  if (!prev.returnToHidden) return;
  composerFocusRequest.set({ seq: prev.seq, returnToHidden: false });
}

export function setInfoPanel(open: boolean) {
  if (!open) sharedWorkList.set(null);
  if (open === infoPanelOpen()) return;
  infoPanelOpen.set(open);
}

export function setSidebarMode(mode: SidebarMode) {
  sidebarMode.set(mode);
}

export function openBot(id: string, overview?: OverviewWorkList) {
  setAppSurface("bot");
  if (modal() === "workDetail" || modal() === "botConfiguration" || modal() === "libraryPreview" || modal() === "supervisorMembers" || modal() === "teamManagement") closeModal();
  currentBotId.set(id);
  markRead(id);
  infoTab.set("activity");
  const topic = overview && currentBot().share?.role === "guest" ? overview : undefined;
  sharedWorkList.set(topic ? { botId: id, topic, selection: ++workListSelection } : null);
  if (topic || preferences().autoOpenInfo) setInfoPanel(true);
}

export function openModal(name: ModalName) {
  modal.set(name);
}

export function openShareBot(id: string) {
  sharingBotId.set(id);
  openModal("shareBot");
}

export function openLibraryPreview(entry: LibraryEntry, sourceRect?: ScreenRect | null) {
  modalSourceRect.set(sourceRect ?? null);
  libraryPreview.set(entry);
  openModal("libraryPreview");
}

export function stepLibraryPreviewGallery(delta: -1 | 1) {
  const entry = untracked(libraryPreview);
  if (entry?.kind !== "file" || !entry.gallery) return;
  const nextIndex = entry.gallery.index + delta;
  if (nextIndex < 0 || nextIndex >= entry.gallery.items.length) return;
  const next = entry.gallery.items[nextIndex]!;
  libraryPreview.set({
    ...entry,
    name: next.name,
    ref: next.ref,
    gallery: {
      ...entry.gallery,
      index: nextIndex,
    },
  });
}

export function openWorkDetail(id: string, sourceRect?: ScreenRect | null) {
  modalSourceRect.set(sourceRect ?? null);
  workDetailId.set(id);
  openModal("workDetail");
}

export function openBotConfiguration(section: BotConfigurationSection, options?: BotConfigurationOpenOptions) {
  const botId = currentBot().id;
  if (!botId) return;
  botConfiguration.set({
    botId,
    section,
    ...(options?.itemId ? { itemId: options.itemId } : {}),
    ...(options?.createNew ? { createNew: true } : {}),
  });
  openModal("botConfiguration");
}

export function openBotConfigurationPanel(id: string) {
  closeModal();
  currentBotId.set(id);
  markRead(id);
  infoTab.set("configuration");
  setInfoPanel(true);
}

export function openSupervisorMembers(botId: string) {
  if (!botId) return;
  openBotConfigurationPanel(botId);
  supervisorMembersBotId.set(botId);
  openModal("supervisorMembers");
}

export function openTeamManagement(target: TeamManagementTarget = {}) {
  teamManagementTarget.set(target);
  openModal("teamManagement");
}

export function openHerdrSpaceManage(workspaceId: string) {
  if (!workspaceId) return;
  managingHerdrWorkspaceId.set(workspaceId);
  openModal("herdrSpaceManage");
}

export function openNewHerdrAgent(workspaceId = "") {
  newHerdrAgentWorkspaceId.set(workspaceId);
  openModal("newHerdrAgent");
}

export function closeModal() {
  modal.set(null);
  modalSourceRect.set(null);
  libraryPreview.set(null);
  workDetailId.set(null);
  botConfiguration.set(null);
  supervisorMembersBotId.set(null);
  teamManagementTarget.set(null);
  sharingBotId.set("");
  managingHerdrWorkspaceId.set("");
  newHerdrAgentWorkspaceId.set("");
}
