import { Scroll, Text, token, View } from "nsh";
import { botDutySummary, shapeOf } from "../state/bots";
import type { RuntimeBot } from "../state/runtime";
import { BotAvatar } from "./BotAvatar";
import { Icon } from "./Icon";
import { EmptyState } from "./List";
import { Pressable } from "./Pressable";

/** Scrollable Bot member selection checklist shared by TeamManagementDialog and SupervisorMembersDialog. */
export function BotMemberChecklist(props: {
  candidates: readonly RuntimeBot[];
  isSelected: (id: string) => boolean;
  onToggle: (id: string) => void;
  testIdPrefix: string;
  emptyText: string;
  contentClass?: string;
  showSupervisorBadge?: boolean;
}) {
  return (
    <Scroll class="min-h-0 flex-1" contentClass={props.contentClass ?? "gap-1 px-4 pb-4"}>
      <If when={props.candidates.length === 0}>
        <EmptyState text={props.emptyText} />
      </If>
      <Each of={props.candidates} key={(bot) => bot.id}>{(candidate) => {
        const duty = () => botDutySummary(candidate());
        return (
          <Pressable
            role="checkbox"
            selected={props.isSelected(candidate().id)}
            onPress={() => props.onToggle(candidate().id)}
            testID={`${props.testIdPrefix}-${candidate().id}`}
            accessibilityLabel={duty() ? `${candidate().name}，${duty()}` : candidate().name}
            class="group w-full flex-row items-center gap-3 rounded-row px-3 py-2.5 hover:bg-chip active:bg-muted selected:bg-muted"
          >
            <BotAvatar
              shape={shapeOf(candidate().shape, candidate().id)}
              color={candidate().color}
              style={candidate().avatarStyle}
              expression={candidate().avatarExpression}
              material={candidate().avatarMaterial}
              view={candidate().avatarView}
              image={candidate().avatarImage}
              size={34}
              mood={props.isSelected(candidate().id) ? "awake" : "resting"}
              seed={candidate().id}
            />
            <View class="min-w-0 flex-1 gap-0.5">
              <If
                when={props.showSupervisorBadge}
                else={<Text class="line-clamp-1 text-body font-semibold text-foreground">{candidate().name}</Text>}
              >
                <View class="flex-row items-center gap-1.5">
                  <Text class="line-clamp-1 shrink text-body font-semibold text-foreground">{candidate().name}</Text>
                  <If when={candidate().supervisor === true}>
                    <Text class="shrink-0 text-caption text-muted-foreground">主管</Text>
                  </If>
                </View>
              </If>
              <If when={!!duty()}>
                <Text class="line-clamp-1 text-caption text-muted-foreground">{duty()}</Text>
              </If>
            </View>
            <View class="size-4 shrink-0 items-center justify-center rounded border border-ring bg-card group-selected:border-primary group-selected:bg-primary">
              <If when={props.isSelected(candidate().id)}>
                <Icon name="check" size={12} strokeWidth={2} color={token("primary-foreground")} />
              </If>
            </View>
          </Pressable>
        );
      }}</Each>
    </Scroll>
  );
}
