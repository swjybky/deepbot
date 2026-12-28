import { cleanup, Clipboard, computed, effect, Image, Scroll, signal, Text, token, View, type ScrollRef } from "nsh";
import { Button, ChoiceCard, EmptyState, Icon, MarkdownText, Pressable, ThinkingIndicator, type MarkdownImageSource } from "../../components";
import { notify } from "../../state/feedback";
import {
  answerHerdrPrompt,
  herdrAnswering,
  herdrArchiveReopening,
  herdrBridge,
  herdrChat,
  herdrImageUrl,
  herdrModels,
  herdrPrompt,
  herdrReplyQuote,
  loadEarlierHerdrChat,
  openHerdrImageLightbox,
  openHerdrRewindDialog,
  openHerdrSubagentModal,
  reopenArchivedHerdrChat,
  resolvePaneAgent,
  selectedHerdrArchive,
  selectedHerdrPane,
  selectedHerdrPaneId,
  sendHerdrPrompt,
  switchHerdrViewMode,
  type HerdrChatImage,
  type HerdrChatItem,
  type HerdrPendingPrompt,
} from "../../state/herdr";
import { openExternal } from "../../state/runtime";
import {
  collectStepGroupResultImages,
  computeTurnEnds,
  formatClockTime,
  formatElapsedDuration,
  formatToolInputRows,
  groupHerdrChatItems,
  isSubagentTool,
  prettyToolName,
  resolveHerdrComposerControls,
  summarizeStepGroup,
  toolIconName,
  type HerdrChatGroup,
  type HerdrTurnEnd,
} from "./herdr-chat-model";
import { HerdrComposer } from "./HerdrComposer";
import { createHerdrMarkdownImageSource, resolveHerdrMarkdownImageRequest } from "./herdr-markdown-images";

function HerdrImageStrip(props: {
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

function HerdrToolDetailRow(props: { item: HerdrChatItem }) {
  const open = signal(false);
  const tool = () => props.item.tool!;
  const inputRows = computed(() => formatToolInputRows(tool()));
  const resultImages = computed(() => tool().result_images ?? []);
  const hasDetail = computed(
    () => inputRows().length > 0 || Boolean(tool().result) || resultImages().length > 0
  );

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
              <Text
                class={`text-[11.5px] leading-relaxed ${
                  tool().is_error ? "text-feedback-error" : "text-muted-foreground"
                }`}
              >
                {(tool().result ?? "").length > 2400
                  ? `${(tool().result ?? "").slice(0, 2400)}…`
                  : tool().result ?? ""}
              </Text>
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

function HerdrSubagentCard(props: {
  item: HerdrChatItem;
  paneId: string;
  archiveId: string;
}) {
  const tool = () => props.item.tool!;
  const subagentType = computed(() => {
    const raw = tool().input?.subagent_type ?? tool().input?.role ?? tool().input?.type;
    return typeof raw === "string" && raw.trim() ? raw.trim() : prettyToolName(tool().name);
  });
  const description = computed(() => {
    const rawDesc = tool().input?.description;
    if (typeof rawDesc === "string" && rawDesc.trim()) return rawDesc.trim();
    return tool().summary?.trim() || "查看子智能体执行详情";
  });
  const resultImages = computed(() => tool().result_images ?? []);

  const handleOpenDetail = () => {
    openHerdrSubagentModal({
      paneId: props.paneId,
      archiveId: props.archiveId,
      toolId: tool().id,
      toolName: subagentType(),
      summary: description(),
      ...(tool().input ? { input: tool().input } : {}),
      ...(tool().result ? { result: tool().result } : {}),
    });
  };

  return (
    <View
      testID={`herdr-subagent-card-${tool().id}`}
      class="w-full gap-2 rounded-row border border-edge bg-card px-3.5 py-2.5"
    >
      <View class="flex-row items-center gap-2.5">
        <View class="size-7 shrink-0 items-center justify-center rounded-full bg-secondary">
          <Icon name="users" size={14} color={token("muted-foreground")} strokeWidth={1.7} />
        </View>
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="flex-row items-center gap-1.5">
            <Text class="text-label font-medium text-foreground">{subagentType()}</Text>
            <If when={!tool().done}>
              <View class="rounded-full bg-online/15 px-1.5 py-[1px]">
                <Text class="text-[10.5px] font-medium text-feedback-success">
                  {tool().background ? "后台运行中" : "执行中"}
                </Text>
              </View>
            </If>
            <If when={tool().done && !tool().is_error}>
              <View class="rounded-full bg-secondary px-1.5 py-[1px]">
                <Text class="text-[10.5px] text-muted-foreground">已完成</Text>
              </View>
            </If>
            <If when={tool().done && !!tool().is_error}>
              <View class="rounded-full bg-feedback-error/15 px-1.5 py-[1px]">
                <Text class="text-[10.5px] font-medium text-feedback-error">出错</Text>
              </View>
            </If>
          </View>
          <Text class="line-clamp-2 text-caption text-muted-foreground">{description()}</Text>
        </View>
        <Button
          label="查看详情"
          variant="secondary"
          size="sm"
          onPress={handleOpenDetail}
          testID={`herdr-subagent-open-${tool().id}`}
        />
      </View>
      <If when={resultImages().length > 0}>
        <HerdrImageStrip
          images={resultImages()}
          label={subagentType()}
          sizeClass="h-28 w-28"
          testID={`herdr-tool-images-${tool().id}`}
        />
      </If>
    </View>
  );
}

function HerdrCommandRow(props: { item: HerdrChatItem }) {
  const isOutput = () => props.item.command === "output";
  const body = () => (props.item.text ?? "").trim();
  const lines = computed(() => (body() ? body().split(/\r?\n/) : []));
  const longOutput = computed(() => isOutput() && (lines().length > 6 || body().length > 360));
  const expanded = signal(false);
  const showFull = computed(() => !longOutput() || expanded());
  const firstLine = computed(() => lines()[0] || "命令输出");
  const timeStr = computed(() => formatClockTime(props.item.time));

  const copyCommand = () => {
    if (!body()) return;
    void Clipboard.writeText(body())
      .then(() => notify("success", isOutput() ? "已复制命令输出" : "已复制命令"))
      .catch(() => notify("error", "复制失败"));
  };

  if (!isOutput()) {
    return (
      <View testID={`herdr-command-input-${props.item.id}`} class="w-full items-end">
        <View selectable class="max-w-[85%] flex-row items-center gap-2 rounded-[14px] border border-edge bg-secondary/80 px-3.5 py-2">
          <Icon name="terminalPrompt" size={13} color={token("muted-foreground")} strokeWidth={1.8} />
          <Text class="min-w-0 shrink text-caption font-medium text-foreground">
            {body() || "/"}
          </Text>
          <If when={Boolean(timeStr())}>
            <Text class="shrink-0 text-[10.5px] text-faint-foreground">{timeStr()}</Text>
          </If>
        </View>
      </View>
    );
  }

  return (
    <View
      testID={`herdr-command-output-${props.item.id}`}
      class="w-full overflow-hidden rounded-row border border-edge bg-card"
    >
      <View class="flex-row items-center gap-2 border-b border-divider bg-secondary/50 px-3 py-1.5">
        <Icon name="terminal" size={12} color={token("muted-foreground")} strokeWidth={1.7} />
        <Text class="min-w-0 flex-1 line-clamp-1 text-caption font-medium text-foreground">
          {longOutput() && !expanded() ? firstLine() : "命令输出"}
        </Text>
        <If when={lines().length > 1}>
          <Text class="shrink-0 text-[11px] text-faint-foreground">{`${lines().length} 行`}</Text>
        </If>
        <Pressable
          onPress={copyCommand}
          accessibilityLabel="复制命令输出"
          tooltip="复制命令输出"
          class="size-6 items-center justify-center rounded-control hover:bg-chip"
        >
          <Icon name="copy" size={12} color={token("muted-foreground")} />
        </Pressable>
        <If when={longOutput()}>
          <Pressable
            onPress={() => expanded.set(!expanded())}
            accessibilityLabel={expanded() ? "收起命令输出" : "展开命令输出"}
            testID={`herdr-command-toggle-${props.item.id}`}
            class="flex-row items-center gap-1 rounded-control px-1.5 py-0.5 hover:bg-chip"
          >
            <Text class="text-[11px] text-muted-foreground">{expanded() ? "收起" : "展开"}</Text>
            <Icon name={expanded() ? "chevronDown" : "chevronRight"} size={11} color={token("faint-foreground")} />
          </Pressable>
        </If>
      </View>
      <If when={showFull() && Boolean(body())}>
        <View selectable class="px-3 py-2">
          <Text class="text-[11.5px] leading-relaxed text-muted-foreground">
            {body().length > 4000 ? `${body().slice(0, 4000)}…` : body()}
          </Text>
        </View>
      </If>
    </View>
  );
}

function HerdrQueuedStack(props: { queued: readonly { id: string; text: string }[] }) {
  const copyQueued = (text: string) => {
    void Clipboard.writeText(text)
      .then(() => notify("success", "已复制排队消息"))
      .catch(() => notify("error", "复制失败"));
  };

  return (
    <View
      testID="herdr-queued-stack"
      class="w-full gap-1.5 rounded-row border border-edge bg-secondary/50 px-3.5 py-2.5"
    >
      <View class="flex-row items-center gap-1.5">
        <Icon name="clock" size={12} color={token("muted-foreground")} strokeWidth={1.8} />
        <Text class="text-caption font-medium text-muted-foreground">
          {`待发送队列 (${props.queued.length}) · 将在当前轮次结束后自动送达`}
        </Text>
      </View>
      <View class="gap-1.5">
        <Each of={props.queued} key={(q) => q.id}>
          {(q) => {
            const idx = () => props.queued.findIndex((it) => it.id === q().id) + 1;
            return (
              <View
                selectable
                testID={`herdr-queued-item-${q().id}`}
                class="flex-row items-start gap-2 rounded-control border border-edge/80 bg-card px-2.5 py-1.5"
              >
                <Text class="shrink-0 text-[11px] font-medium text-faint-foreground">{`#${idx()}`}</Text>
                <Text class="min-w-0 flex-1 text-caption leading-relaxed text-foreground">
                  {q().text}
                </Text>
                <Pressable
                  onPress={() => copyQueued(q().text)}
                  accessibilityLabel="复制排队消息"
                  tooltip="复制"
                  class="size-6 shrink-0 items-center justify-center rounded-control hover:bg-secondary"
                >
                  <Icon name="copy" size={11} color={token("muted-foreground")} />
                </Pressable>
              </View>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

function HerdrThinkingLine(props: { item: HerdrChatItem }) {
  const open = signal(false);
  return (
    <View testID={`herdr-thinking-${props.item.id}`} class="w-full">
      <Pressable
        onPress={() => open.set(!open())}
        accessibilityLabel="展开思考过程"
        class="h-7 flex-row items-center gap-1.5 self-start rounded-control px-2 hover:bg-secondary/80"
      >
        <Text class="text-caption text-muted-foreground">思考过程</Text>
        <Icon
          name={open() ? "chevronDown" : "chevronRight"}
          size={11}
          color={token("faint-foreground")}
        />
      </Pressable>
      <If when={open() && !!props.item.text}>
        <View selectable class="ml-2 mt-1 border-l border-edge pl-3 py-1">
          <Text class="text-caption leading-relaxed text-muted-foreground">
            {props.item.text ?? ""}
          </Text>
        </View>
      </If>
    </View>
  );
}

function HerdrStepsGroupRow(props: { group: HerdrChatGroup }) {
  const open = signal(false);
  const info = computed(() => summarizeStepGroup(props.group.items));
  const resultImages = computed(() => collectStepGroupResultImages(props.group.items));
  const spanText = computed(() =>
    props.group.spanSeconds > 0 && !info().running
      ? formatElapsedDuration(props.group.spanSeconds)
      : ""
  );

  return (
    <View testID={`herdr-steps-${props.group.id}`} class="w-full gap-1.5">
      <Pressable
        onPress={() => open.set(!open())}
        accessibilityLabel={info().label}
        testID={`herdr-steps-toggle-${props.group.id}`}
        class="flex-row items-center gap-1.5 self-start rounded-control py-1 pr-2 hover:bg-secondary/70"
      >
        <Icon
          name={info().running ? "activity" : "wrench"}
          size={12}
          color={info().failed ? token("feedback-error") : token("muted-foreground")}
          strokeWidth={1.7}
        />
        <Text
          class={`min-w-0 shrink line-clamp-1 text-label ${
            info().failed ? "text-feedback-error" : "text-muted-foreground"
          }`}
        >
          {info().label}
        </Text>
        <If when={!!spanText()}>
          <Text class="shrink-0 pl-0.5 text-caption text-faint-foreground">{spanText()}</Text>
        </If>
        <Icon
          name={open() ? "chevronDown" : "chevronRight"}
          size={11}
          color={token("faint-foreground")}
        />
      </Pressable>

      <If when={open()}>
        <View class="ml-1.5 mt-0.5 gap-1 border-l border-edge pl-2.5 pb-1">
          <Each of={props.group.items} key={(it: HerdrChatItem) => it.id}>
            {(item) => (
              <If when={item().kind === "tool" && !!item().tool} else={<HerdrThinkingLine item={item()} />}>
                <HerdrToolDetailRow item={item()} />
              </If>
            )}
          </Each>
        </View>
      </If>

      <If when={!open() && resultImages().length > 0}>
        <View class="pl-5">
          <HerdrImageStrip
            images={resultImages().map((r) => r.image)}
            label={resultImages()[0]?.toolName ?? "工具截图"}
            sizeClass="h-28 w-28"
            testID={`herdr-steps-images-${props.group.id}`}
          />
        </View>
      </If>
    </View>
  );
}

function HerdrNoticeRow(props: { item: HerdrChatItem }) {
  const open = signal(false);
  const body = () => (props.item.text ?? "").trim();
  const hasTool = () => Boolean(props.item.tool);
  const isShort = () => !hasTool() && body().length <= 80 && !body().includes("\n");

  if (isShort()) {
    return (
      <View class="w-full flex-row items-center gap-3 py-1">
        <View class="h-[1px] flex-1 bg-divider" />
        <Text class="max-w-[72%] line-clamp-1 text-[11.5px] text-faint-foreground">{body()}</Text>
        <View class="h-[1px] flex-1 bg-divider" />
      </View>
    );
  }

  return (
    <View class="w-full rounded-row border border-edge/80 bg-card/80">
      <Pressable
        onPress={() => open.set(!open())}
        class="flex-row items-center gap-2.5 px-3 py-2 hover:bg-secondary/60"
      >
        <Icon
          name={hasTool() ? toolIconName(props.item.tool!.name) : "activity"}
          size={13}
          color={token("muted-foreground")}
        />
        <Text class="min-w-0 flex-1 line-clamp-1 text-caption font-medium text-foreground">
          {body() || props.item.summary || "后台任务通知"}
        </Text>
        <Icon name={open() ? "chevronDown" : "chevronRight"} size={11} color={token("faint-foreground")} />
      </Pressable>
      <If when={open() && (!!props.item.tool?.result || body().length > 80)}>
        <View selectable class="border-t border-divider px-3 py-2">
          <Text class="text-[11.5px] leading-relaxed text-muted-foreground">
            {(props.item.tool?.result || body()).slice(0, 2400)}
          </Text>
        </View>
      </If>
    </View>
  );
}

function HerdrTurnFooter(props: {
  turnId: string;
  paneId: string;
  end: HerdrTurnEnd;
  readOnly: boolean;
}) {
  const copied = signal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    if (timer) clearTimeout(timer);
  });

  const handleCopy = () => {
    void Clipboard.writeText(props.end.text)
      .then(() => {
        copied.set(true);
        notify("success", "已复制回复");
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => copied.set(false), 1500);
      })
      .catch(() => notify("error", "复制失败"));
  };

  const handleReply = () => {
    const snippet = props.end.text.replace(/\s+/g, " ").trim().slice(0, 160);
    if (snippet) herdrReplyQuote.set({ text: snippet });
  };

  const handleRetry = () => {
    if (props.end.userText) {
      void sendHerdrPrompt(props.end.userText);
    }
  };

  const handleRewind = () => {
    if (props.paneId) {
      openHerdrRewindDialog(props.paneId, props.end.userItemId ?? "");
    }
  };

  const timeStr = computed(() => formatClockTime(props.end.at));
  const showWorked = computed(() => props.end.workedSeconds >= 10);

  return (
    <View testID={`herdr-turn-footer-${props.turnId}`} class="w-full gap-2 pt-0.5">
      <View class="flex-row items-center gap-1">
        <If when={!props.readOnly}>
          <Pressable
            onPress={handleReply}
            accessibilityLabel="引用回复"
            tooltip="引用回复"
            class="size-7 items-center justify-center rounded-full hover:bg-secondary active:bg-chip"
          >
            <Icon name="reply" size={13} color={token("faint-foreground")} strokeWidth={1.7} />
          </Pressable>
        </If>
        <Pressable
          onPress={handleCopy}
          accessibilityLabel="复制回复"
          tooltip="复制回复"
          testID={`herdr-copy-${props.turnId}`}
          class="size-7 items-center justify-center rounded-full hover:bg-secondary active:bg-chip"
        >
          <Icon
            name={copied() ? "check" : "copy"}
            size={13}
            color={copied() ? token("feedback-success") : token("faint-foreground")}
            strokeWidth={1.7}
          />
        </Pressable>
        <If when={!props.readOnly && !!props.end.userText}>
          <Pressable
            onPress={handleRetry}
            accessibilityLabel="重试本轮"
            tooltip="重试本轮"
            class="size-7 items-center justify-center rounded-full hover:bg-secondary active:bg-chip"
          >
            <Icon name="rotateCcw" size={13} color={token("faint-foreground")} strokeWidth={1.7} />
          </Pressable>
        </If>
        <If when={!props.readOnly && !!props.paneId && !!props.end.userItemId}>
          <Pressable
            onPress={handleRewind}
            accessibilityLabel="回退到此轮检查点"
            tooltip="回退到此轮检查点"
            testID={`herdr-rewind-turn-${props.turnId}`}
            class="size-7 items-center justify-center rounded-full hover:bg-secondary active:bg-chip"
          >
            <Icon name="clock" size={13} color={token("faint-foreground")} strokeWidth={1.7} />
          </Pressable>
        </If>
        <If when={!!timeStr()}>
          <Text class="pl-1 text-[11.5px] text-faint-foreground">{timeStr()}</Text>
        </If>
      </View>

      <If when={showWorked()}>
        <View testID={`herdr-worked-${props.turnId}`} class="w-full flex-row items-center gap-3 py-1">
          <View class="h-[1px] flex-1 bg-divider" />
          <Text class="shrink-0 text-[11.5px] text-faint-foreground">
            {`耗时 ${formatElapsedDuration(props.end.workedSeconds)}`}
          </Text>
          <View class="h-[1px] flex-1 bg-divider" />
        </View>
      </If>
    </View>
  );
}

function HerdrSingleItemRow(props: {
  item: HerdrChatItem;
  paneId: string;
  archiveId: string;
  cwd: string;
  home: string;
  imageSource?: MarkdownImageSource | undefined;
  imageReady?: boolean | undefined;
}) {
  const kind = () => props.item.kind;
  const hasMarkdownImage = computed(() => (props.item.text ?? "").includes("!["));

  const handleMarkdownImagePress = (image: { src: string; alt?: string }) => {
    const raw = image.src.trim();
    if (!raw) return;
    if (/^https?:\/\//i.test(raw) || raw.startsWith("data:")) {
      openHerdrImageLightbox([{ url: raw, label: image.alt || "图片预览" }], 0);
      return;
    }
    const resolved = resolveHerdrMarkdownImageRequest(raw, {
      bridge: herdrBridge(),
      cwd: props.cwd,
      home: props.home,
    });
    if (resolved.ok) {
      openHerdrImageLightbox([{ url: resolved.imageUrl, label: image.alt || resolved.name }], 0);
    }
  };

  if (props.item.command === "input" || props.item.command === "output") {
    return <HerdrCommandRow item={props.item} />;
  }
  if (kind() === "tool" && props.item.tool) {
    if (isSubagentTool(props.item.tool)) {
      return (
        <HerdrSubagentCard
          item={props.item}
          paneId={props.paneId}
          archiveId={props.archiveId}
        />
      );
    }
    return <HerdrToolDetailRow item={props.item} />;
  }
  if (kind() === "thinking") {
    return <HerdrThinkingLine item={props.item} />;
  }
  if (kind() === "user") {
    return (
      <View class="w-full items-end">
        <View selectable class="max-w-[80%] gap-2 rounded-[16px] bg-sidebar-accent px-4 py-2.5">
          <If when={!!props.item.text}>
            <Text class="text-body leading-[1.6] text-foreground">
              {props.item.text ?? ""}
            </Text>
          </If>
          <If when={!!props.item.images?.length}>
            <HerdrImageStrip
              images={props.item.images ?? []}
              label="用户图片"
              sizeClass="h-32 w-32"
              testID={`herdr-user-images-${props.item.id}`}
            />
          </If>
          <If when={props.item.queued === true}>
            <Text class="text-caption text-muted-foreground">已排队，等待上一轮结束</Text>
          </If>
        </View>
      </View>
    );
  }
  if (kind() === "notice") {
    return <HerdrNoticeRow item={props.item} />;
  }
  if (kind() === "recap" || kind() === "teammate") {
    return (
      <View selectable class="w-full rounded-row border border-edge/80 bg-secondary/60 px-3.5 py-2.5">
        <If when={!!props.item.from || !!props.item.summary}>
          <Text class="pb-1 text-caption font-semibold text-muted-foreground">
            {[props.item.from, props.item.summary].filter(Boolean).join(" · ")}
          </Text>
        </If>
        <MarkdownText
          variant="document"
          text={props.item.text ?? ""}
          imageSource={hasMarkdownImage() ? props.imageSource : undefined}
          imageReady={props.imageReady}
          onImagePress={handleMarkdownImagePress}
          onLinkPress={(url) => void openExternal(url)}
        />
      </View>
    );
  }

  // assistant message — document prose style matching Alma
  return (
    <View class="w-full gap-2">
      <If when={!!props.item.text}>
        <MarkdownText
          variant="document"
          text={props.item.text ?? ""}
          imageSource={hasMarkdownImage() ? props.imageSource : undefined}
          imageReady={props.imageReady}
          onImagePress={handleMarkdownImagePress}
          onLinkPress={(url) => void openExternal(url)}
        />
      </If>
      <If when={!!props.item.images?.length}>
        <HerdrImageStrip
          images={props.item.images ?? []}
          label="回复图片"
          sizeClass="h-44 w-44"
          testID={`herdr-assistant-images-${props.item.id}`}
        />
      </If>
    </View>
  );
}

function HerdrPromptBanner(props: { prompt: HerdrPendingPrompt }) {
  const options = computed(() => props.prompt.options.map((o) => o.label));
  const question = computed(() => props.prompt.question || props.prompt.title || "Agent 等待你的确认");
  const detail = computed(() => {
    const parts: string[] = [];
    if (props.prompt.title && props.prompt.question && props.prompt.title !== props.prompt.question) {
      parts.push(props.prompt.title);
    }
    if (props.prompt.detail) parts.push(props.prompt.detail);
    return parts.join("\n") || undefined;
  });

  const handleChoose = (value: string) => {
    const idx = props.prompt.options.findIndex((o) => o.label === value);
    if (idx >= 0) {
      const opt = props.prompt.options[idx]!;
      void answerHerdrPrompt({ option: opt.number ?? idx + 1 });
    } else {
      void answerHerdrPrompt({ text: value });
    }
  };

  return (
    <View testID="herdr-prompt-banner" class="w-full max-w-[780px] self-center px-6 pb-2">
      <ChoiceCard
        question={question()}
        {...(detail() ? { detail: detail()! } : {})}
        options={options()}
        pending={herdrAnswering()}
        allowOther
        onChoose={handleChoose}
        label="Herdr 确认项"
        testID="herdr-prompt-card"
      />
    </View>
  );
}

/** Chat view for a Herdr agent pane: Alma-grade transcript rendering, step folding, turn footers, and Composer card. */
export function HerdrChatView() {
  let scroll: ScrollRef | undefined;
  let lastCount = 0;
  let lastKey = "";

  const pane = () => selectedHerdrPane();
  const archive = () => selectedHerdrArchive();
  const readOnly = computed(() => Boolean(archive()));
  const chat = () => herdrChat();
  const isWorking = computed(() => !readOnly() && pane()?.status === "working");
  const hasPrompt = computed(() => !readOnly() && herdrPrompt() !== null);

  const grouped = computed<HerdrChatGroup[]>(() => groupHerdrChatItems(chat().items));
  const turnEnds = computed(() => computeTurnEnds(chat().items, isWorking()));
  const chatCwd = computed(() => chat().settings?.cwd || archive()?.cwd || pane()?.cwd || "");
  const chatHome = computed(() => chat().home || "");
  const markdownImageSource = computed(() =>
    createHerdrMarkdownImageSource({
      bridge: herdrBridge(),
      cwd: chatCwd(),
      home: chatHome(),
    }),
  );
  const markdownImageReady = computed(() => Boolean(herdrBridge()));

  const activePaneId = computed(() => (archive() ? "" : pane()?.pane_id ?? selectedHerdrPaneId()));
  const chatMatchesActive = computed(() => {
    const a = archive();
    if (a) return chat().archiveId === a.id;
    const pid = activePaneId();
    return Boolean(pid && chat().paneId === pid && !chat().archiveId);
  });

  const agentKey = computed(() => {
    const a = archive();
    if (a) return a.agent;
    return resolvePaneAgent(pane(), activePaneId());
  });

  const controls = computed(() =>
    resolveHerdrComposerControls({
      paneId: activePaneId(),
      archiveId: archive()?.id ?? "",
      agent: agentKey(),
      readOnly: readOnly(),
      chat: chat(),
      catalog: herdrModels(),
    })
  );

  const agentName = computed(() => controls().agentName);
  const settingsPermMode = computed(() => (chatMatchesActive() ? chat().settings?.permissionMode ?? "" : ""));
  const panePermMode = computed(() => pane()?.permission_mode ?? "");
  const contextTokens = computed(() => (chatMatchesActive() ? chat().settings?.contextTokens ?? 0 : 0));

  effect(() => {
    const c = chat();
    const key = c.archiveId ? `arch:${c.archiveId}` : `pane:${c.paneId}`;
    const len = c.items.length;
    if (key !== lastKey || len > lastCount) {
      lastKey = key;
      lastCount = len;
      requestAnimationFrame(() => scroll?.scrollToEnd({ animated: false }));
    }
  });

  return (
    <View testID="herdr-chat-view" class="min-h-0 flex-1 bg-background">
      <Scroll
        ref={(node) => {
          scroll = node;
        }}
        testID="herdr-chat-scroll"
        class="flex-1"
        contentClass="px-6 pb-4 pt-4"
      >
        <View class="w-full max-w-[780px] gap-4 self-center">
          <If when={chat().start > 0}>
            <View class="items-center pb-1">
              <Button
                label={chat().loadingEarlier ? "正在加载更早记录…" : "加载更早记录"}
                variant="ghost"
                size="sm"
                disabled={chat().loadingEarlier}
                onPress={() => void loadEarlierHerdrChat()}
                testID="herdr-chat-load-earlier"
              />
            </View>
          </If>

          <If when={chat().loading && chat().items.length === 0}>
            <EmptyState text="正在同步对话记录…" />
          </If>

          <If when={!chat().loading && !chat().hasTranscript}>
            <View class="items-center gap-3 py-12">
              <EmptyState text={chat().error || "此终端暂无结构化对话记录，可切换到「终端」视图直接交互"} />
              <If when={!readOnly()}>
                <Button
                  label="切换到终端视图"
                  size="sm"
                  onPress={() => switchHerdrViewMode("terminal")}
                  testID="herdr-switch-to-terminal-fallback"
                />
              </If>
            </View>
          </If>

          <If when={!chat().loading && chat().hasTranscript && chat().items.length === 0}>
            <EmptyState text={`会话已就绪，在下方输入内容即可与 ${agentName()} 对话`} />
          </If>

          <Each of={grouped()} key={(g: HerdrChatGroup) => g.id}>
            {(group) => {
              const turnEnd = () => {
                const items = group().items;
                const last = items[items.length - 1];
                return last ? turnEnds().get(last.id) : undefined;
              };
              return (
                <View class="w-full gap-2">
                  <If
                    when={group().isSteps}
                    else={
                      <HerdrSingleItemRow
                        item={group().items[0]!}
                        paneId={activePaneId()}
                        archiveId={archive()?.id ?? ""}
                        cwd={chatCwd()}
                        home={chatHome()}
                        imageSource={markdownImageSource()}
                        imageReady={markdownImageReady()}
                      />
                    }
                  >
                    <HerdrStepsGroupRow group={group()} />
                  </If>
                  <If when={!!turnEnd()}>
                    {() => (
                      <HerdrTurnFooter
                        turnId={group().id}
                        paneId={activePaneId()}
                        end={turnEnd()!}
                        readOnly={readOnly()}
                      />
                    )}
                  </If>
                </View>
              );
            }}
          </Each>

          <If when={chat().queued.length > 0}>
            <HerdrQueuedStack queued={chat().queued} />
          </If>

          <If when={chat().todos.length > 0}>
            <View class="w-full gap-1.5 rounded-row border border-edge bg-card p-3">
              <Text class="text-caption font-semibold text-muted-foreground">当前待办</Text>
              <Each of={chat().todos} key={(t) => t.content}>
                {(todo) => (
                  <View class="flex-row items-center gap-2">
                    <Icon
                      name={todo().status === "completed" ? "check" : "clock"}
                      size={12}
                      color={todo().status === "completed" ? token("online") : token("muted-foreground")}
                    />
                    <Text class="min-w-0 flex-1 text-caption text-foreground">
                      {todo().activeForm && todo().status === "in_progress" ? todo().activeForm : todo().content}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </If>

          <If when={isWorking()}>
            <ThinkingIndicator color={token("feedback-info")} label={`${agentName()} 正在处理…`} />
          </If>
        </View>
      </Scroll>

      <If when={hasPrompt()}>
        {() => <HerdrPromptBanner prompt={herdrPrompt()!} />}
      </If>

      <If when={readOnly()}>
        <View class="px-6 pb-4 pt-2">
          <View
            testID="herdr-archive-preview-bar"
            class="w-full max-w-[780px] flex-row items-center justify-between gap-3 self-center rounded-[16px] border border-edge bg-card px-4 py-3 shadow-composer"
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
              <Icon name="archive" size={16} color={token("muted-foreground")} />
              <View class="min-w-0 flex-1">
                <Text class="text-label font-medium text-foreground">历史对话只读预览</Text>
                <Text class="line-clamp-1 text-caption text-muted-foreground">
                  点击右侧按钮可在当前工作区恢复此会话并继续对话
                </Text>
              </View>
            </View>
            <Button
              label={herdrArchiveReopening() ? "恢复中…" : "恢复并继续对话"}
              size="sm"
              disabled={herdrArchiveReopening()}
              onPress={() => {
                const a = archive();
                if (a) void reopenArchivedHerdrChat(a.id);
              }}
              testID="herdr-archive-reopen"
            />
          </View>
        </View>
      </If>

      <If when={!readOnly()}>
        <HerdrComposer
          paneId={activePaneId}
          agentKey={agentKey}
          controls={controls}
          isWorking={isWorking}
          readOnly={readOnly}
          settingsPermissionMode={settingsPermMode}
          panePermissionMode={panePermMode}
          contextTokens={contextTokens}
        />
      </If>
    </View>
  );
}
