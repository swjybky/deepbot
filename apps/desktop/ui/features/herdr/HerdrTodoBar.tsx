import { computed, effect, Scroll, signal, Text, token, View } from "nsh";
import { Icon, Pressable } from "../../components";
import type { HerdrTodoItem } from "../../state/herdr";

/** Sticky collapsible Todo progress bar docked directly above HerdrComposer (P1-3). */
export function HerdrTodoBar(props: { todos: () => readonly HerdrTodoItem[]; paneKey: () => string }) {
  const expanded = signal(false);
  const dismissedKey = signal("");

  const total = computed(() => props.todos().length);
  const completedCount = computed(() => props.todos().filter((t) => t.status === "completed").length);
  const allDone = computed(() => total() > 0 && completedCount() === total());
  const activeTask = computed(() => props.todos().find((t) => t.status === "in_progress"));
  const nextPending = computed(() => props.todos().find((t) => t.status === "pending"));
  const visible = computed(() => total() > 0 && dismissedKey() !== props.paneKey());

  // Reset dismissal when switching panes; auto-collapse when every todo completes.
  effect(() => {
    void props.paneKey();
    expanded.set(false);
  });

  effect(() => {
    if (allDone()) expanded.set(false);
  });

  const headline = computed(() => {
    const active = activeTask();
    if (active) return active.activeForm?.trim() || active.content;
    if (allDone()) return "本轮待办已全部完成";
    return nextPending()?.content || "当前任务清单";
  });

  return (
    <If when={visible()}>
      <View class="w-full max-w-[780px] self-center px-6 pb-1.5">
        <View
          testID="herdr-todo-bar"
          class="overflow-hidden rounded-row border border-edge bg-card"
        >
          <View class="flex-row items-center gap-2 px-3 py-2">
            <Pressable
              onPress={() => expanded.set(!expanded())}
              accessibilityLabel={expanded() ? "收起待办清单" : "展开待办清单"}
              testID="herdr-todo-toggle"
              class="min-w-0 flex-1 flex-row items-center gap-2"
            >
              <Icon
                name={allDone() ? "check" : activeTask() ? "activity" : "clock"}
                size={13}
                color={allDone() ? token("online") : activeTask() ? token("feedback-info") : token("muted-foreground")}
                strokeWidth={1.9}
              />
              <Text class="min-w-0 flex-1 line-clamp-1 text-caption font-medium text-foreground">
                {headline()}
              </Text>
              <View
                testID="herdr-todo-progress"
                class="shrink-0 rounded-full bg-secondary px-2 py-[1px]"
              >
                <Text class="text-[11px] font-medium text-muted-foreground">
                  {`${completedCount()}/${total()}`}
                </Text>
              </View>
              <Icon
                name={expanded() ? "chevronDown" : "chevronUp"}
                size={12}
                color={token("faint-foreground")}
              />
            </Pressable>
            <Pressable
              onPress={() => dismissedKey.set(props.paneKey())}
              accessibilityLabel="隐藏待办栏"
              tooltip="隐藏待办栏"
              testID="herdr-todo-dismiss"
              class="size-5 shrink-0 items-center justify-center rounded-control hover:bg-secondary"
            >
              <Icon name="close" size={11} color={token("faint-foreground")} />
            </Pressable>
          </View>

          <If when={expanded()}>
            <Scroll
              testID="herdr-todo-list"
              class="max-h-[220px] border-t border-divider"
              contentClass="gap-1 px-3 py-2"
            >
              <Each of={props.todos()} key={(t, idx) => `${idx}-${t.content}`}>
                {(todo) => {
                  const isDone = () => todo().status === "completed";
                  const isActive = () => todo().status === "in_progress";
                  return (
                    <View
                      class={`flex-row items-start gap-2 rounded-control px-2 py-1 ${
                        isActive() ? "bg-secondary/70" : ""
                      }`}
                    >
                      <View class="pt-0.5">
                        <Icon
                          name={isDone() ? "check" : isActive() ? "activity" : "clock"}
                          size={12}
                          color={
                            isDone()
                              ? token("online")
                              : isActive()
                                ? token("feedback-info")
                                : token("faint-foreground")
                          }
                          strokeWidth={1.9}
                        />
                      </View>
                      <Text
                        class={`min-w-0 flex-1 text-caption leading-snug ${
                          isDone()
                            ? "text-faint-foreground"
                            : isActive()
                              ? "font-medium text-foreground"
                              : "text-muted-foreground"
                        }`}
                      >
                        {isActive() && todo().activeForm ? todo().activeForm! : todo().content}
                      </Text>
                    </View>
                  );
                }}
              </Each>
            </Scroll>
          </If>
        </View>
      </View>
    </If>
  );
}
