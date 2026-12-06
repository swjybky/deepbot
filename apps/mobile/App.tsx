import { cleanup, computed, effect, host, lifecycle, mount, token, untracked, View } from "nsh";
import { BackHandler } from "nsh/mobile";
import * as m from "./ui/client";
import * as voice from "./ui/voice";
import { AccountPage, CreateScreen, VoicePage } from "./ui/screens/AccountScreens";
import { ChatScreen } from "./ui/screens/ChatScreen";
import { DetailScreen, FileLinkDownloadModal, FilePreviewOverlay } from "./ui/screens/DetailScreen";
import { HomeScreen } from "./ui/screens/HomeScreen";
import { LoginScreen } from "./ui/screens/LoginScreen";

function App() {
  const home = computed(() => m.page() === "home" || m.page() === "chat" || m.page() === "detail");
  const homeObscured = computed(() => m.page() === "chat" || m.page() === "detail");
  const conversation = computed(() => {
    const key = m.composer()?.key;
    return key && (m.page() === "chat" || m.page() === "detail") ? [key] : [];
  });
  const details = computed(() => m.page() === "detail");
  const overlayOpen = computed(() => Boolean(m.previewEntry() || m.fileLinkDialog()));
  const dialogOpen = computed(() => Boolean(m.fileLinkDialog()));
  BackHandler.on("press", m.back);
  void m.init();
  void voice.loadVoiceConfig();
  effect(() => { const foreground = lifecycle() === "active"; untracked(() => m.setActive(foreground)); });
  cleanup(host.on("network.changed", m.networkChanged));
  cleanup(() => m.setActive(false));
  return <View class="flex-1 bg-background" style={{ backgroundColor: token("background") }}>
    <View class="flex-1" style={{ pointerEvents: overlayOpen() ? "none" : "auto" }}
      importantForAccessibility={overlayOpen() ? "no-hide-descendants" : "auto"} accessibilityElementsHidden={overlayOpen()}>
      <If when={m.page() === "login"}><LoginScreen /></If>
      <If when={home()}><HomeScreen obscured={homeObscured()} /></If>
      <If when={m.page() === "account"}><AccountPage /></If>
      <If when={m.page() === "voice"}><VoicePage /></If>
      <If when={m.page() === "create"}><CreateScreen /></If>
      <Each of={conversation()} key={key => key}>{() => <ChatScreen />}</Each>
      <If when={details()}><DetailScreen /></If>
    </View>
    <View class="absolute inset-0" style={{ pointerEvents: m.previewEntry() && !dialogOpen() ? "box-none" : "none" }}
      importantForAccessibility={dialogOpen() ? "no-hide-descendants" : "auto"} accessibilityElementsHidden={dialogOpen()}>
      <If when={m.previewEntry()}>{entry => <FilePreviewOverlay entry={entry()} />}</If>
    </View>
    <If when={m.fileLinkDialog()}>{dlg => <FileLinkDownloadModal state={dlg()} />}</If>
  </View>;
}

mount(App);
