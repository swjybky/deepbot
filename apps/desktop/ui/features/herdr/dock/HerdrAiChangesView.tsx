import { computed, List, Text, View } from "nsh";
import { EmptyState, IconButton, Pressable } from "../../../components";
import { herdrChat } from "../../../state/herdr";
import { dispatchHerdrDockIntent } from "../../../state/herdr-dock";
import { aiChanges } from "./herdr-ai-changes";
import { basename, parentDir } from "./herdr-files";
import type { GitDiffTarget } from "./herdr-git-client";

function LineCounts(props: { counts: { added: number; removed: number } }) {
  return <View class="flex-row gap-1.5">
    <Text class="font-mono text-caption text-feedback-success">{"+" + props.counts.added}</Text>
    <Text class="font-mono text-caption text-feedback-error">{"−" + props.counts.removed}</Text>
  </View>;
}

export function HerdrAiChangesView(props: { cwd: string; openDiff: (target: GitDiffTarget) => void }) {
  const summary = computed(() => aiChanges(herdrChat().items, props.cwd));
  const rows = computed(() => summary().groups.flatMap(group => [
    { label: group.label + " · " + group.files.length, path: "", added: group.added, removed: group.removed, operations: 0 },
    ...group.files.map(file => ({ ...file, label: basename(file.path) })),
  ]));

  return <View testID="herdr-ai-changes" class="min-h-0 flex-1">
    <If when={summary().count === 0}>
      <View class="flex-1 items-center justify-center px-4">
        <EmptyState text="本轮对话还没有 AI 文件改动" />
      </View>
    </If>
    <If when={summary().count > 0}>
      <View class="flex-row items-center justify-between px-4 py-3">
        <Text class="text-label font-semibold text-foreground">{summary().count + " 个文件"}</Text>
        <LineCounts counts={summary()} />
      </View>
      <List each={rows()} class="min-h-0 flex-1" contentClass="px-2">
        {row => <If when={!row().path} else={
          <View class="flex-row items-center rounded-row hover:bg-secondary">
            <Pressable testID={"herdr-ai-diff-" + row().path} class="min-w-0 flex-1 flex-row items-center gap-2 px-2 py-2"
              accessibilityLabel={"查看差异 " + row().path} tooltip={row().path}
              onPress={() => props.openDiff({ path: row().path, combined: true })}>
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="line-clamp-1 text-caption font-medium text-foreground">{row().label}</Text>
                <Text class="line-clamp-1 text-[11px] text-muted-foreground">
                  {row().operations + " 次修改" + (parentDir(row().path) ? " · " + parentDir(row().path) : "")}
                </Text>
              </View>
              <LineCounts counts={row()} />
            </Pressable>
            <IconButton icon="file" variant="ghost" label={"打开原文件 " + row().path}
              testID={"herdr-ai-open-" + row().path}
              onPress={() => dispatchHerdrDockIntent({ kind: "openFile", path: row().path, collapseTree: true })} />
          </View>
        }>
          <View class="h-7 flex-row items-center justify-between rounded-control bg-secondary px-2">
            <Text class="text-caption font-semibold text-muted-foreground">{row().label}</Text>
            <LineCounts counts={row()} />
          </View>
        </If>}
      </List>
      <Text class="px-4 py-2 text-[11px] text-muted-foreground">
        {(summary().partial ? "仅统计工具记录中已知的行数。" : "") + "按本轮工具操作累计，差异显示当前工作区。"}
      </Text>
    </If>
  </View>;
}
