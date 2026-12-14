import { FeedbackHost, ResizableColumns } from "./components";
import { GlobalMarkdownLinkHint } from "./components/MarkdownLinks";
import { infoPanelOpen, modal, sharingBotId } from "./state/ui";
import { View } from "nsh";
import { connectAgent } from "./state/runtime";
import { connectDesktopNotifications } from "./state/desktop-notifications";
import { connectDesktopPet } from "./state/desktop-pet";
import { BotInfoPanel } from "./features/bot-info/BotInfoPanel";
import { BotConfigurationDialog } from "./features/bot-info/BotConfiguration";
import { SupervisorMembersDialog } from "./features/bot-info/SupervisorMembersDialog";
import { LibraryPreviewDialog } from "./features/bot-info/LibraryPreviewDialog";
import { WorkDetailDialog } from "./features/bot-info/WorkDetail";
import { ChatPane } from "./features/chat/ChatPane";
import { ShareBotDialog } from "./features/bot-sharing/ShareBotDialog";
import { CreateBotDialog } from "./features/create-bot/CreateBotDialog";
import { SettingsDialog } from "./features/settings/SettingsDialog";
import { RenameBotDialog } from "./features/sidebar/RenameBotDialog";
import { Sidebar } from "./features/sidebar/Sidebar";
import { TeamManagementDialog } from "./features/sidebar/TeamManagementDialog";
import { watchSharedGuests } from "./state/sharing";

/**
 * The window: resizable sidebar | conversation | bot info, and the modals over
 * everything. Layout rules: design/layout.md
 */
export function AppShell() {
  connectAgent();
  connectDesktopPet();
  connectDesktopNotifications();
  watchSharedGuests(() => modal() === "shareBot" ? sharingBotId() : "");
  return (
    <View class="flex-1 flex-row bg-background">
      <ResizableColumns leading={<Sidebar />} trailing={<BotInfoPanel />} trailingVisible={infoPanelOpen()}>
        <ChatPane />
      </ResizableColumns>
      <SettingsDialog />
      <CreateBotDialog />
      <ShareBotDialog />
      <RenameBotDialog />
      <LibraryPreviewDialog />
      <WorkDetailDialog />
      <BotConfigurationDialog />
      <SupervisorMembersDialog />
      <TeamManagementDialog />
      <GlobalMarkdownLinkHint />
      {modal() === null ? <FeedbackHost /> : null}
    </View>
  );
}
