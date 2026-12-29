import { computed, Text, token, View, type ViewRef } from "nsh";
import { Icon, measureRect, Pressable } from "../../components";
import type { Artifact } from "../../state/runtime";
import { openLibraryPreview } from "../../state/ui";
import { presentArtifactCard, type ArtifactTone } from "./library-model";

const tabular = { fontVariant: "tabular-nums" } as const;

const toneTileStyle: Record<
  ArtifactTone,
  { box: string; iconToken: "feedback-info" | "feedback-success" | "feedback-warning" | "muted-foreground" }
> = {
  running: { box: "bg-feedback-info-bg", iconToken: "feedback-info" },
  success: { box: "bg-feedback-success-bg", iconToken: "feedback-success" },
  warn: { box: "bg-feedback-warning-bg", iconToken: "feedback-warning" },
  neutral: { box: "bg-surface-subtle", iconToken: "muted-foreground" },
};

/** A work product shared by the library tab and the work detail. */
export function ArtifactCard(props: {
  artifact: Artifact;
  workTitle?: string | undefined;
  grouped?: boolean;
  separated?: boolean;
  onPreview?: (artifact: Artifact) => void;
}) {
  let rowRef: ViewRef | undefined;
  const view = computed(() => presentArtifactCard(props.artifact, { workTitle: props.workTitle }));
  const tone = () => toneTileStyle[view().tone];
  const containerClass = () =>
    props.grouped
      ? `${props.separated ? "border-t border-divider" : ""} flex-row items-center gap-2.5 px-3 py-2.5 hover:bg-secondary active:bg-chip`
      : "flex-row items-center gap-2.5 rounded-row border border-border-subtle bg-card px-3 py-2.5 hover:bg-secondary active:bg-chip";

  return (
    <View ref={(node) => { rowRef = node; }}>
      <Pressable
        onPress={() => {
          if (props.onPreview) props.onPreview(props.artifact);
          else void measureRect(rowRef).then((rect) => openLibraryPreview({ kind: "artifact", item: props.artifact }, rect));
        }}
        accessibilityLabel={`预览资料 ${props.artifact.name}`}
        testID={`artifact-${props.artifact.id}`}
        class={containerClass()}
      >
        <View
          class={`size-8 shrink-0 items-center justify-center rounded-control ${tone().box}`}
          testID={`artifact-kind-${view().kind}`}
        >
          <Icon name={view().icon} size={15} color={token(tone().iconToken)} />
        </View>
        <View class="min-w-0 flex-1 gap-1">
          <Text class="line-clamp-1 text-label font-medium text-foreground">{view().name}</Text>
          <View class="min-w-0 flex-row items-center gap-1.5">
            <If when={!!view().workTitle} else={
              <View class="shrink-0 rounded-md bg-surface-subtle px-1.5 py-0.5">
                <Text class="text-[11px] font-medium text-muted-foreground">{view().kindLabel}</Text>
              </View>
            }>
              <View class="min-w-0 shrink rounded-md bg-surface-subtle px-1.5 py-0.5">
                <Text class="line-clamp-1 text-[11px] font-medium text-muted-foreground">{view().workTitle}</Text>
              </View>
            </If>
            <If when={!!view().timeLabel}>
              <Text style={tabular} class="shrink-0 text-[11px] text-faint-foreground">{view().timeLabel}</Text>
            </If>
          </View>
        </View>
        <Icon name="chevronRight" size={13} color={token("faint-foreground")} />
      </Pressable>
    </View>
  );
}
