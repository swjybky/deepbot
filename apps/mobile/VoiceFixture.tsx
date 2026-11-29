// Headless fixture for the chat's voice input (voice.test.tsx): two Bots' drafts, the real recognizer controller,
// and buttons that play the user. The Android host's recorder and the cloud service are the test's stubs.
import { mount, signal, Text, View } from "nsh";
import { Pressable } from "../desktop/ui/components/Pressable";
import { ChatDraft } from "./ui/drafts.ts";
import { createVoiceInput, voiceConfig } from "./ui/voice.ts";
import { defaultVoiceConfig, type VoiceProvider, type VoiceSendMode } from "./ui/voice-config.ts";

const notices = signal<string[]>([]);
const report = (e: unknown) => notices.set([...notices(), e instanceof Error ? e.message : String(e)]);
const drafts = { a: new ChatDraft("bot-a", report), b: new ChatDraft("bot-b", report) };
void drafts.a.open(); void drafts.b.open();
const shown = signal<"a" | "b" | "">("a");
const sendable = signal(true);
const sent = signal<string[]>([]);
const mounted = signal(true);

function configure(provider: VoiceProvider | "", sendMode: VoiceSendMode) {
  const c = defaultVoiceConfig();
  c.provider = provider; c.sendMode = sendMode;
  if (provider) c.providers[provider].apiKey = "test-key-" + provider;
  voiceConfig.set(c);
}

function Composer() {
  const draft = () => shown() ? drafts[shown() as "a" | "b"] : null;
  const v = createVoiceInput({
    draft, onScreen: draft, canSend: sendable,
    // The chat's send: what the draft holds leaves, then the draft clears.
    send: () => { const d = draft()!; sent.set([...sent(), `${d.key}:${d.text()}`]); d.setText(""); },
    error: message => notices.set([...notices(), "error:" + message]),
    info: message => notices.set([...notices(), "info:" + message]),
  });
  return <View class="gap-1">
    <Text testID="phase" class="text-body text-foreground">{"phase:" + v.phase()}</Text>
    <Text testID="levels" class="text-body text-foreground">{"levels:" + v.levels().slice(-2).join(",")}</Text>
    <Pressable testID="start" accessibilityLabel="start" onPress={() => { void v.start(); }}><Text class="text-body text-foreground">start</Text></Pressable>
    <Pressable testID="finish" accessibilityLabel="finish" onPress={() => { void v.finish(); }}><Text class="text-body text-foreground">finish</Text></Pressable>
    <Pressable testID="cancel" accessibilityLabel="cancel" onPress={() => v.cancel("已取消")}><Text class="text-body text-foreground">cancel</Text></Pressable>
  </View>;
}

function Harness() {
  const button = (id: string, press: () => void) => <Pressable testID={id} accessibilityLabel={id} onPress={press}><Text class="text-body text-foreground">{id}</Text></Pressable>;
  return <View class="flex-1 gap-1 p-4">
    <If when={mounted()}><Composer/></If>
    {button("direct-xiaomi", () => configure("xiaomi", "direct"))}
    {button("confirm-aliyun", () => configure("aliyun", "confirm"))}
    {button("unconfigured", () => configure("", "direct"))}
    {button("show-a", () => shown.set("a"))}
    {button("show-b", () => shown.set("b"))}
    {button("leave", () => { mounted.set(false); shown.set(""); })}
    {button("blocked-send", () => sendable.set(false))}
    {button("type-a", () => drafts.a.setText("草稿"))}
    <Text testID="a" class="text-body text-foreground">{"a:" + drafts.a.text()}</Text>
    <Text testID="b" class="text-body text-foreground">{"b:" + drafts.b.text()}</Text>
    <Text testID="sent" class="text-body text-foreground">{"sent:" + sent().join("|")}</Text>
    <Text testID="notices" class="text-body text-foreground">{"notices:" + notices().join("|")}</Text>
  </View>;
}
mount(Harness);
