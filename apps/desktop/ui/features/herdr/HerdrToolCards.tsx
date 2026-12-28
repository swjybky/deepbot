import { Clipboard, computed, Image, Scroll, signal, Text, token, View } from "nsh";
import { Icon, Pressable } from "../../components";
import { notify } from "../../state/feedback";
import {
  herdrImageUrl,
  openHerdrImageLightbox,
  type HerdrChatImage,
  type HerdrChatItem,
} from "../../state/herdr";
import {
  extractAskUserQuestions,
  extractToolCodeBlock,
  extractToolDiffBlocks,
  formatToolInputRows,
  prettyToolName,
  toolIconName,
  type HerdrDiffLine,
  type HerdrToolDiffBlock,
  type HerdrTurnChangedSummary,
} from "./herdr-chat-model";

export function HerdrImageStrip(props: {
  images: readonly HerdrChatImage[];
  label?: string;
  sizeClass?: string;
  testID?: string;
}) {
  const openAt = (idx: number) => {
    openHerdrImageLightbox(
      props.images.map((img, i) => ({
        url: herdrImageUrl(img.url),
        label: props.label ? `${props.label} #${i + 1}` : `图片 #${i + 1}`,
      })),
      idx
    );
  };

  return (
    <View testID={props.testID} class="flex-row flex-wrap gap-2">
      <Each of={props.images} key={(img) => img.url}>
        {(img) => {
          const index = () => Math.max(0, props.images.findIndex((it) => it.url === img().url));
          const itemLabel = () => {
            const base = props.label ? `查看大图 ${props.label}` : "查看大图";
            return props.images.length > 1 ? `${base} #${index() + 1}` : base;
          };
          return (
            <Pressable
              onPress={() => openAt(index())}
              accessibilityLabel={itemLabel()}
              tooltip="点击查看大图"
              testID={props.testID ? `${props.testID}-item-${index()}` : undefined}
              class={`overflow-hidden rounded-control border border-edge bg-card hover:opacity-90 ${props.sizeClass ?? "h-32 w-32"}`}
            >
              <Image src={herdrImageUrl(img().url)} class="h-full w-full object-contain" />
            </Pressable>
          );
        }}
      </Each>
    </View>
  );
}

/** Colored line-numbered diff viewer for Edit / MultiEdit / Write / apply_patch and turn Changed Files. */
export function HerdrDiffBlockView(props: { block: HerdrToolDiffBlock; testID?: string; showHeader?: boolean }) {
  const showHeader = () => props.showHeader !== false;

  const copyDiff = () => {
    const raw = props.block.lines
      .map((l) => (l.kind === "add" ? `+${l.text}` : l.kind === "del" ? `-${l.text}` : l.kind === "hunk" ? l.text : ` ${l.text}`))
      .join("\n");
    void Clipboard.writeText(raw)
      .then(() => notify("success", "已复制代码差异"))
      .catch(() => notify("error", "复制失败"));
  };

  return (
    <View
      testID={props.testID}
      class="w-full overflow-hidden rounded-control border border-edge bg-background"
    >
      <If when={showHeader()}>
        <View class="flex-row items-center justify-between gap-2 border-b border-divider bg-secondary/50 px-2.5 py-1">
          <Text class="min-w-0 flex-1 line-clamp-1 text-[11px] font-medium text-foreground">
            {props.block.filePath}
          </Text>
          <View class="shrink-0 flex-row items-center gap-1.5">
            <If when={props.block.added > 0}>
              <Text class="text-[11px] font-medium text-feedback-success">{`+${props.block.added}`}</Text>
            </If>
            <If when={props.block.removed > 0}>
              <Text class="text-[11px] font-medium text-feedback-error">{`−${props.block.removed}`}</Text>
            </If>
            <Pressable
              onPress={copyDiff}
              accessibilityLabel="复制差异"
              tooltip="复制差异"
              class="size-5 items-center justify-center rounded-control hover:bg-chip"
            >
              <Icon name="copy" size={11} color={token("muted-foreground")} />
            </Pressable>
          </View>
        </View>
      </If>
      <Scroll class="max-h-[260px]" contentClass="py-1">
        <View selectable class="w-full">
          <Each of={props.block.lines} key={(l: HerdrDiffLine) => l.key}>
            {(line) => {
              const kind = () => line().kind;
              const rowBg = () =>
                kind() === "add"
                  ? "bg-feedback-success-bg"
                  : kind() === "del"
                    ? "bg-feedback-error-bg"
                    : kind() === "hunk"
                      ? "bg-secondary/70"
                      : "";
              const textColor = () =>
                kind() === "add"
                  ? "text-feedback-success"
                  : kind() === "del"
                    ? "text-feedback-error"
                    : kind() === "hunk"
                      ? "text-feedback-info"
                      : "text-foreground";
              const sign = () =>
                kind() === "add" ? "+" : kind() === "del" ? "-" : kind() === "hunk" ? "" : " ";
              const lineNum = () => {
                if (kind() === "hunk") return "";
                const n = kind() === "del" ? line().oldLine : line().newLine ?? line().oldLine;
                return n !== undefined ? String(n) : "";
              };
              return (
                <View class={`flex-row items-start gap-1.5 px-2 py-[1px] ${rowBg()}`}>
                  <Text class="w-7 shrink-0 text-right text-[10.5px] text-faint-foreground">
                    {lineNum()}
                  </Text>
                  <Text class={`w-2.5 shrink-0 text-[11.5px] font-medium ${textColor()}`}>
                    {sign()}
                  </Text>
                  <Text class={`min-w-0 flex-1 text-[11.5px] leading-snug ${textColor()}`}>
                    {line().text || " "}
                  </Text>
                </View>
              );
            }}
          </Each>
        </View>
      </Scroll>
    </View>
  );
}

/** Specialized tool detail row: Edit/MultiEdit colored diff, Bash code block, AskUserQuestion card, bounded result scroll. */
export function HerdrToolDetailRow(props: { item: HerdrChatItem; defaultOpen?: boolean }) {
  const open = signal(props.defaultOpen ?? false);
  const tool = () => props.item.tool!;
  const diffBlocks = computed(() => extractToolDiffBlocks(tool()));
  const codeBlock = computed(() => extractToolCodeBlock(tool()));
  const askQuestions = computed(() => extractAskUserQuestions(tool()));
  const inputRows = computed(() =>
    diffBlocks().length > 0 || codeBlock() || askQuestions().length > 0 ? [] : formatToolInputRows(tool())
  );
  const resultImages = computed(() => tool().result_images ?? []);
  const diffTotals = computed(() => {
    let added = 0;
    let removed = 0;
    for (const b of diffBlocks()) {
      added += b.added;
      removed += b.removed;
    }
    return { added, removed };
  });
  const hasDetail = computed(
    () =>
      diffBlocks().length > 0 ||
      Boolean(codeBlock()) ||
      askQuestions().length > 0 ||
      inputRows().length > 0 ||
      Boolean(tool().result) ||
      resultImages().length > 0
  );

  // Structured AskUserQuestion card renders cleanly inline without requiring extra toggle when present.
  if (askQuestions().length > 0) {
    return (
      <View
        testID={`herdr-tool-ask-${tool().id}`}
        class="w-full gap-2 rounded-row border border-edge bg-card px-3 py-2.5"
      >
        <View class="flex-row items-center gap-1.5">
          <Icon name="chat" size={12} color={token("feedback-info")} strokeWidth={1.8} />
          <Text class="text-caption font-medium text-foreground">向你确认</Text>
        </View>
        <Each of={askQuestions()} key={(q) => q.question}>
          {(q) => (
            <View class="gap-1">
              <If when={Boolean(q().header)}>
                <Text class="text-[11px] font-medium text-muted-foreground">{q().header!}</Text>
              </If>
              <Text class="text-caption font-medium text-foreground">{q().question}</Text>
              <If when={q().options.length > 0}>
                <View class="flex-row flex-wrap gap-1 pt-0.5">
                  <Each of={q().options} key={(o) => o.label}>
                    {(opt) => (
                      <View class="rounded-full border border-edge bg-secondary/60 px-2 py-0.5">
                        <Text class="text-[11px] text-muted-foreground">{opt().label}</Text>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
              <If when={Boolean(q().answer)}>
                <View class="mt-1 rounded-control bg-secondary/50 px-2.5 py-1">
                  <Text class="text-[11.5px] text-foreground">{`已答复：${q().answer!}`}</Text>
                </View>
              </If>
            </View>
          )}
        </Each>
      </View>
    );
  }

  return (
    <View testID={`herdr-tool-${tool().id}`} class="w-full">
      <Pressable
        onPress={() => {
          if (hasDetail()) open.set(!open());
        }}
        accessibilityLabel={`${tool().name} ${tool().summary ?? ""}`}
        class="h-7 w-full flex-row items-center gap-2 rounded-control px-2 hover:bg-secondary/80"
      >
        <Icon name={toolIconName(tool().name)} size={12} color={token("muted-foreground")} strokeWidth={1.7} />
        <Text
          class={`shrink-0 text-caption font-medium ${
            tool().is_error ? "text-feedback-error" : "text-foreground"
          }`}
        >
          {prettyToolName(tool().name)}
        </Text>
        <If when={!!tool().summary}>
          <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-muted-foreground">
            {tool().summary ?? ""}
          </Text>
        </If>
        <If when={!tool().summary}>
          <View class="flex-1" />
        </If>
        <If when={diffTotals().added > 0 || diffTotals().removed > 0}>
          <View class="shrink-0 flex-row items-center gap-1 rounded-full bg-secondary px-1.5 py-[1px]">
            <If when={diffTotals().added > 0}>
              <Text class="text-[10.5px] font-medium text-feedback-success">{`+${diffTotals().added}`}</Text>
            </If>
            <If when={diffTotals().removed > 0}>
              <Text class="text-[10.5px] font-medium text-feedback-error">{`−${diffTotals().removed}`}</Text>
            </If>
          </View>
        </If>
        <If when={resultImages().length > 0}>
          <View class="shrink-0 flex-row items-center gap-1 rounded-full bg-secondary px-1.5 py-[1px]">
            <Icon name="image" size={10} color={token("muted-foreground")} />
            <Text class="text-[10.5px] text-muted-foreground">{`${resultImages().length} 张图`}</Text>
          </View>
        </If>
        <If when={!tool().done}>
          <Text class="shrink-0 text-[11px] text-muted-foreground">执行中…</Text>
        </If>
        <If when={tool().done && !tool().is_error}>
          <Icon name="check" size={11} color={token("faint-foreground")} strokeWidth={2.2} />
        </If>
        <If when={tool().done && !!tool().is_error}>
          <Icon name="close" size={11} color={token("feedback-error")} strokeWidth={2.2} />
        </If>
      </Pressable>

      <If when={open() && hasDetail()}>
        <View selectable class="ml-5 mt-1 gap-2 rounded-control border border-edge bg-card px-3 py-2">
          <If when={diffBlocks().length > 0}>
            <View testID={`herdr-tool-diff-${tool().id}`} class="gap-2">
              <Each of={diffBlocks()} key={(b, idx) => `${b.filePath}-${idx}`}>
                {(block) => <HerdrDiffBlockView block={block()} />}
              </Each>
            </View>
          </If>

          <If when={Boolean(codeBlock())}>
            <View
              testID={`herdr-tool-code-${tool().id}`}
              class="overflow-hidden rounded-control border border-edge bg-secondary/50"
            >
              <View class="flex-row items-center justify-between border-b border-divider px-2.5 py-1">
                <Text class="text-[11px] font-medium text-muted-foreground">{codeBlock()!.title}</Text>
                <Pressable
                  onPress={() => {
                    void Clipboard.writeText(codeBlock()!.code)
                      .then(() => notify("success", "已复制命令"))
                      .catch(() => notify("error", "复制失败"));
                  }}
                  accessibilityLabel="复制命令"
                  tooltip="复制命令"
                  class="size-5 items-center justify-center rounded-control hover:bg-chip"
                >
                  <Icon name="copy" size={11} color={token("muted-foreground")} />
                </Pressable>
              </View>
              <View class="px-2.5 py-1.5">
                <Text class="text-[11.5px] leading-relaxed text-foreground">{`$ ${codeBlock()!.code}`}</Text>
              </View>
            </View>
          </If>

          <If when={inputRows().length > 0}>
            <View class="gap-1">
              <Each of={inputRows()} key={(r) => r.key}>
                {(row) => (
                  <View class="flex-row items-start gap-2.5">
                    <Text class="w-20 shrink-0 text-[11.5px] font-medium text-muted-foreground">
                      {row().key}
                    </Text>
                    <Text class="min-w-0 flex-1 text-[11.5px] leading-relaxed text-foreground">
                      {row().value}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </If>

          <If when={!!tool().result}>
            <View class="border-t border-divider pt-1.5">
              <Scroll class="max-h-[260px]" contentClass="pr-1">
                <Text
                  class={`text-[11.5px] leading-relaxed ${
                    tool().is_error ? "text-feedback-error" : "text-muted-foreground"
                  }`}
                >
                  {(tool().result ?? "").length > 6000
                    ? `${(tool().result ?? "").slice(0, 6000)}…`
                    : tool().result ?? ""}
                </Text>
              </Scroll>
            </View>
          </If>

          <If when={resultImages().length > 0}>
            <View class="border-t border-divider pt-2">
              <HerdrImageStrip
                images={resultImages()}
                label={prettyToolName(tool().name)}
                sizeClass="h-28 w-28"
                testID={`herdr-tool-images-${tool().id}`}
              />
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

/** Turn-level Changed Files summary pill (`+N −M ›`) expanding into per-file inline diffs. */
export function HerdrChangedFilesBar(props: {
  turnId: string;
  summary: HerdrTurnChangedSummary;
}) {
  const expanded = signal(false);
  const openFile = signal("");

  const toggleFile = (path: string) => {
    openFile.set(openFile() === path ? "" : path);
  };

  const copyPath = (path: string) => {
    void Clipboard.writeText(path)
      .then(() => notify("success", "已复制文件路径"))
      .catch(() => notify("error", "复制失败"));
  };

  return (
    <View testID={`herdr-changed-files-${props.turnId}`} class="w-full gap-1.5">
      <Pressable
        onPress={() => expanded.set(!expanded())}
        accessibilityLabel={`本轮改动 ${props.summary.files.length} 个文件`}
        testID={`herdr-changed-files-toggle-${props.turnId}`}
        class="flex-row items-center gap-1.5 self-start rounded-full border border-edge bg-secondary/60 px-2.5 py-1 hover:bg-secondary"
      >
        <Icon name="diffSquare" size={12} color={token("muted-foreground")} strokeWidth={1.7} />
        <Text class="text-[11.5px] font-medium text-foreground">
          {`改动 ${props.summary.files.length} 个文件`}
        </Text>
        <If when={props.summary.totalAdded > 0}>
          <Text class="text-[11.5px] font-medium text-feedback-success">{`+${props.summary.totalAdded}`}</Text>
        </If>
        <If when={props.summary.totalRemoved > 0}>
          <Text class="text-[11.5px] font-medium text-feedback-error">{`−${props.summary.totalRemoved}`}</Text>
        </If>
        <Icon
          name={expanded() ? "chevronDown" : "chevronRight"}
          size={11}
          color={token("faint-foreground")}
        />
      </Pressable>

      <If when={expanded()}>
        <View
          testID={`herdr-changed-files-list-${props.turnId}`}
          class="gap-1.5 rounded-row border border-edge bg-card p-2.5"
        >
          <Each of={props.summary.files} key={(f) => f.path}>
            {(file) => {
              const isOpen = () => openFile() === file().path;
              return (
                <View class="gap-1.5">
                  <View class="flex-row items-center gap-2 rounded-control px-2 py-1 hover:bg-secondary/70">
                    <Pressable
                      onPress={() => toggleFile(file().path)}
                      accessibilityLabel={`查看 ${file().path} 差异`}
                      testID={`herdr-changed-file-${props.turnId}-${file().path}`}
                      class="min-w-0 flex-1 flex-row items-center gap-1.5"
                    >
                      <Icon
                        name={isOpen() ? "chevronDown" : "chevronRight"}
                        size={11}
                        color={token("faint-foreground")}
                      />
                      <Icon name="file" size={12} color={token("muted-foreground")} />
                      <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-foreground">
                        {file().path}
                      </Text>
                      <If when={file().added > 0}>
                        <Text class="shrink-0 text-[11px] font-medium text-feedback-success">{`+${file().added}`}</Text>
                      </If>
                      <If when={file().removed > 0}>
                        <Text class="shrink-0 text-[11px] font-medium text-feedback-error">{`−${file().removed}`}</Text>
                      </If>
                    </Pressable>
                    <Pressable
                      onPress={() => copyPath(file().path)}
                      accessibilityLabel="复制文件路径"
                      tooltip="复制文件路径"
                      class="size-6 shrink-0 items-center justify-center rounded-control hover:bg-chip"
                    >
                      <Icon name="copy" size={11} color={token("muted-foreground")} />
                    </Pressable>
                  </View>
                  <If when={isOpen()}>
                    <View class="gap-1.5 pl-4">
                      <Each of={file().diffs} key={(d, i) => `${d.filePath}-${i}`}>
                        {(diff) => <HerdrDiffBlockView block={diff()} showHeader={false} />}
                      </Each>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}
