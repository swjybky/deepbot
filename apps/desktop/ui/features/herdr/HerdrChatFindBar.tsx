import { cleanup, effect, keymap, Text, token, View, type InputRef } from "nsh";
import { Input } from "nsh/base";
import { Icon, Pressable } from "../../components";
import { closeHerdrChatFind, herdrChatFindOpen, herdrChatFindQuery } from "../../state/herdr";

/** In-chat Find bar (Cmd/Ctrl+F) with match count and prev/next navigation (P1-12). */
export function HerdrChatFindBar(props: {
  matchCount: () => number;
  activeIndex: () => number;
  onStep: (delta: -1 | 1) => void;
}) {
  let inputRef: InputRef | null = null;

  effect(() => {
    if (!herdrChatFindOpen()) return;
    queueMicrotask(() => inputRef?.focus());
    cleanup(
      keymap.bind(
        {
          escape: () => closeHerdrChatFind(),
        },
        { when: "always" }
      )
    );
  });

  const counterLabel = () => {
    const q = herdrChatFindQuery().trim();
    if (!q) return "";
    const total = props.matchCount();
    if (total === 0) return "0 / 0";
    return `${props.activeIndex() + 1} / ${total}`;
  };

  return (
    <If when={herdrChatFindOpen()}>
      <View
        testID="herdr-chat-find-bar"
        class="border-b border-edge bg-card/95 px-6 py-2"
      >
        <View class="w-full max-w-[780px] flex-row items-center gap-2 self-center">
          <View class="h-8 min-w-0 flex-1 flex-row items-center gap-1.5 rounded-full border border-edge bg-background px-3">
            <Icon name="search" size={13} color={token("faint-foreground")} />
            <Input
              ref={(n) => {
                inputRef = n;
              }}
              value={herdrChatFindQuery()}
              onChange={({ value }) => herdrChatFindQuery.set(value)}
              onSubmit={() => props.onStep(1)}
              placeholder="在当前对话中查找…"
              accessibilityLabel="在当前对话中查找"
              testID="herdr-chat-find-input"
              class="h-7 min-w-0 flex-1 text-caption text-foreground placeholder:text-faint-foreground"
            />
            <If when={Boolean(counterLabel())}>
              <Text testID="herdr-chat-find-count" class="shrink-0 text-[11px] text-muted-foreground">
                {counterLabel()}
              </Text>
            </If>
          </View>
          <Pressable
            disabled={props.matchCount() === 0}
            onPress={() => props.onStep(-1)}
            accessibilityLabel="上一个匹配"
            tooltip="上一个匹配"
            testID="herdr-chat-find-prev"
            class="size-7 items-center justify-center rounded-control hover:bg-secondary disabled:opacity-40"
          >
            <Icon name="chevronUp" size={14} color={token("muted-foreground")} />
          </Pressable>
          <Pressable
            disabled={props.matchCount() === 0}
            onPress={() => props.onStep(1)}
            accessibilityLabel="下一个匹配"
            tooltip="下一个匹配"
            testID="herdr-chat-find-next"
            class="size-7 items-center justify-center rounded-control hover:bg-secondary disabled:opacity-40"
          >
            <Icon name="chevronDown" size={14} color={token("muted-foreground")} />
          </Pressable>
          <Pressable
            onPress={() => closeHerdrChatFind()}
            accessibilityLabel="关闭查找"
            tooltip="关闭查找 (Esc)"
            testID="herdr-chat-find-close"
            class="size-7 items-center justify-center rounded-control hover:bg-secondary"
          >
            <Icon name="close" size={13} color={token("muted-foreground")} />
          </Pressable>
        </View>
      </View>
    </If>
  );
}
