import { cleanup, effect, keymap, View } from "nsh";
import { FeedbackHost, ResizableColumns } from "./components";
import { GlobalMarkdownLinkHint } from "./components/MarkdownLinks";
import { appSurface, infoPanelOpen, modal, modalCoversChat, setAppSurface, sharingBotId } from "./state/ui";
import { connectAgent } from "./state/runtime";
import { connectDesktopNotifications } from "./state/desktop-notifications";
import { connectDesktopPet } from "./state/desktop-pet";
import { connectHerdr } from "./state/herdr";
import { herdrDockOpen, openHerdrDockKind } from "./state/herdr-dock";
import { BotInfoPanel } from "./features/bot-info/BotInfoPanel";
import { BotConfigurationDialog } from "./features/bot-info/BotConfiguration";
import { SupervisorMembersDialog } from "./features/bot-info/SupervisorMembersDialog";
import { LibraryPreviewDialog } from "./features/bot-info/LibraryPreviewDialog";
import { WorkDetailDialog } from "./features/bot-info/WorkDetail";
import { ChatPane } from "./features/chat/ChatPane";
import { HerdrPane } from "./features/herdr/HerdrPane";
import { HerdrDockPanel } from "./features/herdr/dock/HerdrDockPanel";
import { HerdrSidebar } from "./features/herdr/HerdrSidebar";
import { NewHerdrAgentDialog } from "./features/herdr/NewHerdrAgentDialog";
import { NewHerdrSpaceDialog } from "./features/herdr/NewHerdrSpaceDialog";
import { HerdrSpaceManageDialog } from "./features/herdr/HerdrSpaceManageDialog";
import { ShareBotDialog } from "./features/bot-sharing/ShareBotDialog";
import { CreateBotDialog } from "./features/create-bot/CreateBotDialog";
import { SettingsDialog } from "./features/settings/SettingsDialog";
import { RenameBotDialog } from "./features/sidebar/RenameBotDialog";
import { Sidebar } from "./features/sidebar/Sidebar";
import { TeamManagementDialog } from "./features/sidebar/TeamManagementDialog";
import { watchSharedGuests } from "./state/sharing";

/**
 * The window: resizable sidebar | conversation (Bot or Herdr) | bot info, and the modals over
 * everything. Layout rules: design/layout.md
 */
export function AppShell() {
  connectAgent();
  connectHerdr(() => appSurface() === "herdr");
  connectDesktopPet();
  connectDesktopNotifications();
  watchSharedGuests(() => (modal() === "shareBot" ? sharingBotId() : ""));

  effect(() => {
    if (modalCoversChat()) return;
    const unbinds = [
      keymap.bind(
        "mod+shift+a",
        () => setAppSurface(appSurface() === "bot" ? "herdr" : "bot"),
        { when: "always" }
      ),
    ];
    if (appSurface() === "herdr") {
      unbinds.push(
        keymap.bind("mod+shift+d", () => openHerdrDockKind("changes", { toggleIfActive: true }), { when: "always" }),
        keymap.bind("mod+shift+b", () => openHerdrDockKind("browser", { toggleIfActive: true }), { when: "always" }),
        keymap.bind("mod+shift+f", () => openHerdrDockKind("files", { toggleIfActive: true }), { when: "always" }),
        keymap.bind("ctrl+`", () => openHerdrDockKind("terminal", { toggleIfActive: true }), { when: "always" }),
      );
    }
    cleanup(() => {
      for (const unbind of unbinds) unbind();
    });
  });

  const isHerdr = () => appSurface() === "herdr";

  return (
    <View class="flex-1 flex-row bg-background">
      <ResizableColumns
        leading={isHerdr() ? <HerdrSidebar /> : <Sidebar />}
        trailing={isHerdr() ? <HerdrDockPanel /> : <BotInfoPanel />}
        trailingVisible={isHerdr() ? herdrDockOpen() : infoPanelOpen()}
        defaultTrailingWidth={isHerdr() ? 460 : 320}
      >
        {isHerdr() ? <HerdrPane /> : <ChatPane />}
      </ResizableColumns>
      <SettingsDialog />
      <CreateBotDialog />
      <NewHerdrAgentDialog />
      <NewHerdrSpaceDialog />
      <HerdrSpaceManageDialog />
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
