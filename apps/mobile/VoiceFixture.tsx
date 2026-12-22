// Headless fixture for both chat voice inputs, with the real controller and two Bots' drafts.
import { mount, signal, Text, View } from "nsh";
import { Pressable } from "../desktop/ui/components/Pressable";
import { ChatDraft } from "./ui/drafts.ts";
import { createVoiceInput, voiceConfig } from "./ui/voice.ts";
import { defaultVoiceConfig, type VoiceProvider } from "./ui/voice-config.ts";

const notices = signal<string[]>([]);
const report = (e: unknown) => notices.set([...notices(), e instanceof Error ? e.message : String(e)]);
const drafts = { a: new ChatDraft("bot-a", report), b: new ChatDraft("bot-b", report) };
void drafts.a.open(); void drafts.b.open();
const shown = signal<"a" | "b" | "">("a");
const sendable = signal(true);
const sent = signal<string[]>([]);
const mounted = signal(true);

function configure(provider: VoiceProvider | "") {
  const c = defaultVoiceConfig();
  c.provider = provider;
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
  const busy = () => v.phase() !== "idle";
  return <View class="gap-1">
    <Text testID="phase" class="text-body text-foreground">{"phase:" + v.phase()}</Text>
    <Text testID="holding" class="text-body text-foreground">{"holding:" + String(v.holding())}</Text>
    <Text testID="cancelling" class="text-body text-foreground">{"cancelling:" + String(v.cancelling())}</Text>
    <Text testID="levels" class="text-body text-foreground">{"levels:" + v.levels().slice(-2).join(",")}</Text>
    <View
      testID="mic-pad"
      accessibilityLabel="按住说话"
      class="h-16 w-40 items-center justify-center rounded-full border border-input bg-card"
      onStartShouldSetResponder={() => !busy()}
      onResponderTerminationRequest={() => false}
      onResponderGrant={e => { void v.holdStart(e.pageY); return true; }}
      onResponderMove={e => v.holdMove(e.pageY)}
      onResponderRelease={() => v.holdRelease()}
      onResponderTerminate={() => v.holdTerminate()}
    >
      <Text class="text-body text-foreground">mic-pad</Text>
    </View>
    <Pressable testID="release" accessibilityLabel="release" onPress={() => v.holdRelease()}><Text class="text-body text-foreground">release</Text></Pressable>
    <Pressable testID="tap-record" accessibilityLabel="tap-record" onPress={() => { void v.tapRecord(); }}><Text class="text-body text-foreground">tap-record</Text></Pressable>
    <Pressable testID="terminate" accessibilityLabel="terminate" onPress={() => v.holdTerminate()}><Text class="text-body text-foreground">terminate</Text></Pressable>
    <Pressable testID="tap-while-starting" accessibilityLabel="tap-while-starting" onPress={() => { void v.holdStart(200); v.holdRelease(); }}><Text class="text-body text-foreground">tap-while-starting</Text></Pressable>
    <Pressable testID="slide-while-starting" accessibilityLabel="slide-while-starting" onPress={() => { void v.holdStart(200); v.holdMove(100); v.holdRelease(); }}><Text class="text-body text-foreground">slide-while-starting</Text></Pressable>
    <Pressable testID="terminate-while-starting" accessibilityLabel="terminate-while-starting" onPress={() => { void v.holdStart(200); v.holdTerminate(); }}><Text class="text-body text-foreground">terminate-while-starting</Text></Pressable>
    <Pressable testID="cancel-while-starting" accessibilityLabel="cancel-while-starting" onPress={() => { void v.tapRecord(); v.cancel("已取消"); }}><Text class="text-body text-foreground">cancel-while-starting</Text></Pressable>
    <Pressable testID="cancel" accessibilityLabel="cancel" onPress={() => v.cancel("已取消")}><Text class="text-body text-foreground">cancel</Text></Pressable>
  </View>;
}

function Harness() {
  const button = (id: string, press: () => void) => <Pressable testID={id} accessibilityLabel={id} onPress={press}><Text class="text-body text-foreground">{id}</Text></Pressable>;
  return <View class="flex-1 gap-1 p-4">
    <View class="h-24" />
    <If when={mounted()}><Composer/></If>
    {button("xiaomi", () => configure("xiaomi"))}
    {button("aliyun", () => configure("aliyun"))}
    {button("deepseek", () => configure("deepseek"))}
    {button("unconfigured", () => configure(""))}
    {button("show-a", () => shown.set("a"))}
    {button("show-b", () => shown.set("b"))}
    {button("leave", () => { mounted.set(false); shown.set(""); })}
    {button("blocked-send", () => sendable.set(false))}
    {button("type-a", () => drafts.a.setText("草稿"))}
    {button("quote-b", () => drafts.b.setReply({ messageId: "message-b", text: "原消息" }))}
    <Text testID="a" class="text-body text-foreground">{"a:" + drafts.a.text()}</Text>
    <Text testID="b" class="text-body text-foreground">{"b:" + drafts.b.text()}</Text>
    <Text testID="sent" class="text-body text-foreground">{"sent:" + sent().join("|")}</Text>
    <Text testID="notices" class="text-body text-foreground">{"notices:" + notices().join("|")}</Text>
  </View>;
}
mount(Harness);
