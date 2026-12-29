import { computed, effect, signal, Text, untracked, View } from "nsh";
import { DiffView, type DiffLayout, type DiffLineRange, type DiffStats, type DiffViewRef } from "nsh/base";
import { Button, EmptyState, IconButton, Pressable } from "../../../components";
import { notify } from "../../../state/feedback";
import {
  herdrFileRefs, herdrReplyQuote, herdrViewMode, requestHerdrComposerFocus, selectedHerdrArchiveId,
  selectedHerdrPaneId, switchHerdrViewMode,
} from "../../../state/herdr";
import { dispatchHerdrDockIntent, herdrDockFocused, toggleHerdrDockFocus } from "../../../state/herdr-dock";
import { diffNotice, diffQuote, foldLimit, previewDelta } from "./herdr-diff";
import { codeReference, lineBadge } from "./herdr-file-ref";
import { readVersions, type GitDiffTarget, type GitVersions } from "./herdr-git-client";

const layouts: DiffLayout[] = ["unified", "split"];
const layout = signal<DiffLayout>("unified");

export function HerdrDiffViewer(props: { cwd: string; target: GitDiffTarget; back: () => void; revision: number }) {
  const file = signal<GitVersions | null>(null);
  const error = signal("");
  const notice = computed(() => error() || (file() ? diffNotice(file()!) : "正在读取差异…"));
  const stats = signal<DiffStats>({ added: 0, deleted: 0, hunks: 0 });
  const expanded = signal(false);
  const preview = computed(() => !expanded() && file() ? previewDelta(file()!) : null);
  const displayed = computed(() => preview() ?? file()!);
  const counts = computed(() => preview() ?? stats());
  const folded = computed(() => !expanded() && counts().added + counts().deleted > foldLimit);
  const selection = signal<DiffLineRange | null>(null);
  let view: DiffViewRef;
  const clear = () => {
    selection.set(null);
    view.setSelectedLines(null);
  };

  effect(() => {
    const item = props.target;
    if (!item) return;
    if (!item.hash) props.revision;
    let current = true;
    void readVersions(props.cwd, item).then(result => {
      if (!current) return;
      const previous = untracked(file);
      error.set("");
      if (previous && previous.oldValue === result.oldValue && previous.newValue === result.newValue
        && previous.binary === result.binary && previous.tooLarge === result.tooLarge) return;
      selection.set(null);
      expanded.set(false);
      file.set(result);
    }, err => { if (current) error.set(String(err)); });
    return () => { current = false; };
  });

  const attach = async (quote: boolean) => {
    const range = selection();
    const content = displayed();
    if (!range || !content) return;
    const pane = selectedHerdrPaneId();
    if (!pane || selectedHerdrArchiveId()) return notify("info", "请先选择可发送的对话");
    const hunks = await view.hunks().catch(() => null);
    if (selection() !== range || content !== displayed() || selectedHerdrPaneId() !== pane) return;
    if (!hunks) return notify("error", "无法读取所选差异，请重新选行");
    const path = props.target.path;
    const excerpt = diffQuote(path, content, hunks, range, layout());
    if (quote) herdrReplyQuote.set(excerpt);
    else {
      const ref = codeReference(path, { startLine: excerpt.startLine!, endLine: excerpt.endLine! });
      if (!herdrFileRefs().some(r => r.id === ref.id)) herdrFileRefs.update(refs => [...refs, { ...ref, kind: "diffRange" }]);
    }
    clear();
    if (herdrDockFocused()) toggleHerdrDockFocus();
    if (herdrViewMode() !== "chat") switchHerdrViewMode("chat");
    else requestHerdrComposerFocus();
  };

  return (
    <View class="min-h-0 flex-1 bg-background" testID="herdr-diff">
      <View class="flex-row items-center gap-1 border-b border-edge px-2 py-1">
        <IconButton icon="arrowLeft" variant="ghost" label="返回变更列表" testID="herdr-changes-back" onPress={props.back} />
        <Text class="min-w-0 flex-1 line-clamp-1 text-caption font-semibold text-foreground">{props.target.path}</Text>
        <If when={!notice()}>
          <Text class="font-mono text-caption text-feedback-success">{"+" + counts().added}</Text>
          <Text class="font-mono text-caption text-feedback-error">{"−" + counts().deleted}</Text>
        </If>
        <IconButton icon="file" variant="ghost" label="打开原文件" testID="herdr-diff-file"
          onPress={() => dispatchHerdrDockIntent({ kind: "openFile", path: props.target.path, collapseTree: true })} />
      </View>
      <If when={!!notice()}><View class="flex-1 items-center justify-center px-5"><EmptyState text={notice()} /></View></If>
      <If when={!notice()}>
        <View class="flex-row items-center gap-1 border-b border-edge px-2 py-1">
          <Each of={layouts} key={id => id}>
            {id => (
              <Pressable testID={"herdr-diff-" + id()} selected={layout() === id()}
                class={`h-6 justify-center rounded-control px-2 ${layout() === id() ? "bg-secondary" : "hover:bg-secondary"}`}
                onPress={() => { clear(); layout.set(id()); }}>
                <Text class={`text-caption ${layout() === id() ? "font-semibold text-foreground" : "text-muted-foreground"}`}>
                  {id() === "split" ? "Split" : "Unified"}
                </Text>
              </Pressable>
            )}
          </Each>
          <View class="flex-1" />
          <Text class="text-caption text-muted-foreground">{stats().hunks + " 处"}</Text>
          <IconButton icon="chevronUp" variant="ghost" label="上一处变更" testID="herdr-diff-prev" onPress={() => void view.previousHunk()} />
          <IconButton icon="chevronDown" variant="ghost" label="下一处变更" testID="herdr-diff-next" onPress={() => void view.nextHunk()} />
        </View>
        <View class={folded() ? "h-48 overflow-hidden" : "min-h-0 flex-1"}>
          <DiffView ref={ref => { view = ref; }} testID="herdr-diff-view" class="min-h-0 flex-1"
            oldValue={displayed().oldValue} newValue={displayed().newValue} language={props.target.path}
            layout={layout()} inline="word" indicators="classic" contextLines={3} fontSize={12} lineHeight={21}
            onStatsChange={e => stats.set(e.stats)}
            onLineSelectionChange={e => selection.set(e.range)}
            renderSeparator={gap => (
              <Pressable testID={"herdr-diff-gap-" + gap.gap} class="flex-1 items-center justify-center bg-secondary hover:bg-chip"
                onPress={() => view.expand(gap.gap, gap.first ? "up" : "down", 20)}>
                <Text class="text-[11px] text-muted-foreground">{"展开 " + Math.min(20, gap.lines) + " 行 · 共 " + gap.lines + " 行未变更"}</Text>
              </Pressable>
            )}
            renderAddAnnotation={range => (
              <Pressable class="size-4 items-center justify-center rounded-control bg-primary" accessibilityLabel="选择这行"
                onPress={() => { view.setSelectedLines(range); selection.set(range); }}>
                <Text class="text-[11px] text-primary-foreground">+</Text>
              </Pressable>
            )}
          />
        </View>
        <If when={folded()}>
          <View class="items-center gap-2 border-t border-edge px-3 py-4">
            <Text class="text-caption text-muted-foreground">超过 2,000 行变更，已折叠预览</Text>
            <Button testID="herdr-diff-expand" label="展开完整差异" size="sm" variant="secondary" onPress={() => expanded.set(true)} />
          </View>
        </If>
        <If when={!!selection()}>
          {() => (
            <View class="absolute inset-x-0 bottom-3 items-center">
              <View class="flex-row items-center gap-1 rounded-xl border border-edge bg-card p-1 shadow-float" testID="herdr-diff-selection">
                <Button size="sm" variant="ghost" label="引用选中内容" testID="herdr-diff-quote" onPress={() => void attach(true)} />
                <Button size="sm" variant="ghost" label="加入参考" testID="herdr-diff-reference" onPress={() => void attach(false)} />
                <Text class="font-mono text-[11px] text-muted-foreground">{lineBadge(selection()!.start + 1, selection()!.end + 1)}</Text>
                <IconButton icon="close" variant="ghost" label="取消选行" onPress={clear} />
              </View>
            </View>
          )}
        </If>
      </If>
    </View>
  );
}
