// Entry: window chrome, then the UI.
import { mount, openUrl, platform } from "nsh";
import { isAvailable, Window } from "nsh/desktop";
import { AppShell } from "./ui/AppShell";
import { Agent, ChatFiles, DesktopLinks, DesktopNotifications, DesktopPet, DesktopVoice, FolderPicker, LocalFiles } from "deepbot/native";
import { setAgentTransport, setPreferFileImages } from "./ui/services/agent";
import { setDesktopNotificationTransport } from "./ui/services/desktop-notifications";
import { createNativeDesktopPetTransport, setDesktopPetTransport } from "./ui/services/desktop-pet";
import { createNativeDesktopVoiceTransport, setDesktopVoiceTransport } from "./ui/services/desktop-voice";
import { setT3DesktopOpener } from "./ui/state/t3-thread";
import { setOpenCodeOpener } from "./ui/state/work-context-menu";
import { setChatFileSource } from "./ui/services/chat-file-picker";
import { setFolderPickerSource } from "./ui/services/folder-picker";
import { setLocalFileSource } from "./ui/services/local-file";

export const TITLE_BAR_HEIGHT = 64;

if (isAvailable) {
  Window.setTitle("DeepBot");
  // The app draws edge to edge; the system keeps its window buttons, which the layout leaves room
  // for with titleBar() (nsh/desktop).
  Window.setTitleBar({ style: "hidden", height: TITLE_BAR_HEIGHT });
  Window.setFrame({ size: { width: 1280, height: 800 } });
}

setPreferFileImages(platform.os !== "web");
setAgentTransport(Agent);
setDesktopNotificationTransport(DesktopNotifications);
setDesktopPetTransport(createNativeDesktopPetTransport(DesktopPet));
setDesktopVoiceTransport(createNativeDesktopVoiceTransport(DesktopVoice));
setChatFileSource(ChatFiles);
setFolderPickerSource({
  pick: (title) => FolderPicker.pick(title ?? null),
  pickFile: (title, extensions) => FolderPicker.pickFile(title ?? null, extensions ?? null),
  saveFile: (title, defaultName) => FolderPicker.saveFile(title ?? null, defaultName ?? null),
});
setLocalFileSource(LocalFiles);
setT3DesktopOpener(platform.os === "linux" ? DesktopLinks.openT3Thread : async url => (await openUrl(url)).opened);
setOpenCodeOpener(platform.os === "linux" ? DesktopLinks.openOpencodeSession : async url => (await openUrl(url)).opened);
mount(AppShell);
