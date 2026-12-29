import { cleanup, Clipboard, computed, effect, keymap, Scroll, signal, Text, token, untracked, View, type ScrollEvent, type ScrollRef } from "nsh";
import { Button, EmptyState, Icon, MarkdownText, Pressable, type MarkdownImageSource } from "../../components";
import { markdownLinks } from "../../components/MarkdownLinks";
import { activeHerdrFilesCwd, activeHerdrMachineId, dispatchHerdrDockIntent } from "../../state/herdr-dock";
import { isHtml, linkFileMentions, resolveFileLink } from "./dock/herdr-links";
import { openHtml } from "./dock/herdr-preview";
import { notify } from "../../state/feedback";
import {
  branchHerdrConversation,
  herdrArchiveReopening,
  herdrBranchingPaneId,
  herdrBridge,
  herdrChat,
  herdrChatFindOpen,
  herdrChatFindQuery,
  herdrModels,
  herdrReplyQuote,
  loadEarlierHerdrChat,
  openHerdrChatFind,
  openHerdrImageLightbox,
  openHerdrRewindDialog,
  openHerdrSubagentModal,
  reopenArchivedHerdrChat,
  requestHerdrComposerFocus,
  resolvePaneAgent,
  retryHerdrTurn,
  selectedHerdrArchive,
  selectedHerdrPane,
  selectedHerdrPaneId,
  startEditHerdrMessage,
  switchHerdrViewMode,
  type HerdrChatItem,
} from "../../state/herdr";
import { openExternal } from "../../state/runtime";
import {
  collectStepGroupResultImages,
  computeTurnChangedFiles,
  computeTurnEnds,
  createHerdrScrollMachine,
  extractHerdrTurnGroupIds,
  findHerdrChatMatches,
  formatClockTime,
  formatElapsedDuration,
  groupHerdrChatItems,
  isSubagentTool,
  prettyToolName,
  resolveHerdrComposerControls,
  stripMarkdownToPlainText,
  summarizeStepGroup,
  toolIconName,
  type HerdrChatGroup,
  type HerdrTurnChangedSummary,
  type HerdrTurnEnd,
} from "./herdr-chat-model";
import { HerdrChatFindBar } from "./HerdrChatFindBar";
import { HerdrComposer } from "./HerdrComposer";
import { createHerdrMarkdownImageSource, resolveHerdrMarkdownImageRequest } from "./herdr-markdown-images";
import { HerdrStatusBarStack } from "./HerdrStatusBars";
import { HerdrTodoBar } from "./HerdrTodoBar";
import { HerdrChangedFilesBar, HerdrImageStrip, HerdrToolDetailRow } from "./HerdrToolCards";

const LIVE_STEPS_TAIL = 4;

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

/** Upgraded Thinking row (P0-9): auto-expands while streaming, renders Markdown cleanly, collapses when finished. */
function HerdrThinkingLine(props: { item: HerdrChatItem }) {
  const manualOpen = signal<boolean | null>(null);
  const streaming = () => props.item.streaming === true;
  const open = computed(() => {
    const manual = manualOpen();
    if (manual !== null) return manual;
    return streaming();
  });

  return (
    <View testID={`herdr-thinking-${props.item.id}`} class="w-full">
      <Pressable
        onPress={() => manualOpen.set(!open())}
        accessibilityLabel={open() ? "收起思考过程" : "展开思考过程"}
        testID={`herdr-thinking-toggle-${props.item.id}`}
        class="h-7 flex-row items-center gap-1.5 self-start rounded-control px-2 hover:bg-secondary/80"
      >
        <Icon
          name={streaming() ? "activity" : "layers"}
          size={11}
          color={streaming() ? token("feedback-info") : token("faint-foreground")}
        />
        <Text class="text-caption text-muted-foreground">
          {streaming() ? "正在思考…" : "思考过程"}
        </Text>
        <Icon
          name={open() ? "chevronDown" : "chevronRight"}
          size={11}
          color={token("faint-foreground")}
        />
      </Pressable>
      <If when={open() && !!props.item.text}>
        <View
          selectable
          testID={`herdr-thinking-body-${props.item.id}`}
          class="ml-2 mt-1 border-l border-edge pl-3 py-1"
        >
          <MarkdownText
            variant="document"
            text={props.item.text ?? ""}
            onLinkPress={(url) => void openExternal(url)}
          />
        </View>
      </If>
    </View>
  );
}

/** Upgraded Steps group (P0-9): shows live tail of up to 4 active steps while running, folds cleanly when done. */
function HerdrStepsGroupRow(props: { group: HerdrChatGroup }) {
  const manualOpen = signal(false);
  const info = computed(() => summarizeStepGroup(props.group.items));
  const resultImages = computed(() => collectStepGroupResultImages(props.group.items));
  const isRunning = computed(() => Boolean(info().running));
  const spanText = computed(() =>
    props.group.spanSeconds > 0 && !isRunning()
      ? formatElapsedDuration(props.group.spanSeconds)
      : ""
  );
  const liveTailItems = computed(() =>
    isRunning() && !manualOpen()
      ? props.group.items.slice(-LIVE_STEPS_TAIL)
      : []
  );

  return (
    <View testID={`herdr-steps-${props.group.id}`} class="w-full gap-1.5">
      <Pressable
        onPress={() => manualOpen.set(!manualOpen())}
        accessibilityLabel={info().label}
        testID={`herdr-steps-toggle-${props.group.id}`}
        class="flex-row items-center gap-1.5 self-start rounded-control py-1 pr-2 hover:bg-secondary/70"
      >
        <Icon
          name={isRunning() ? "activity" : "wrench"}
          size={12}
          color={info().failed ? token("feedback-error") : isRunning() ? token("feedback-info") : token("muted-foreground")}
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
          name={manualOpen() ? "chevronDown" : "chevronRight"}
          size={11}
          color={token("faint-foreground")}
        />
      </Pressable>

      <If when={manualOpen()}>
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

      <If when={!manualOpen() && liveTailItems().length > 0}>
        <View
          testID={`herdr-steps-live-tail-${props.group.id}`}
          class="ml-1.5 gap-1 border-l border-feedback-info/40 pl-2.5 pb-0.5"
        >
          <If when={props.group.items.length > LIVE_STEPS_TAIL}>
            <Text class="px-2 text-[11px] text-faint-foreground">
              {`… 前序 ${props.group.items.length - LIVE_STEPS_TAIL} 步已折叠`}
            </Text>
          </If>
          <Each of={liveTailItems()} key={(it: HerdrChatItem) => it.id}>
            {(item) => (
              <If when={item().kind === "tool" && !!item().tool} else={<HerdrThinkingLine item={item()} />}>
                <HerdrToolDetailRow item={item()} />
              </If>
            )}
          </Each>
        </View>
      </If>

      <If when={!manualOpen() && resultImages().length > 0}>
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
  lastItemId: string;
  paneId: string;
  end: HerdrTurnEnd;
  changedSummary?: HerdrTurnChangedSummary;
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
        notify("success", "已复制 Markdown 回复");
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => copied.set(false), 1500);
      })
      .catch(() => notify("error", "复制失败"));
  };

  const handleCopyPlain = () => {
    const plain = stripMarkdownToPlainText(props.end.text);
    void Clipboard.writeText(plain)
      .then(() => notify("success", "已复制纯文本回复"))
      .catch(() => notify("error", "复制失败"));
  };

  const handleReply = () => {
    const snippet = props.end.text.replace(/\s+/g, " ").trim().slice(0, 160);
    if (snippet) {
      herdrReplyQuote.set({ text: snippet });
      requestHerdrComposerFocus();
    }
  };

  const handleRetry = () => {
    if (props.paneId && props.end.userText) {
      void retryHerdrTurn(props.paneId, props.end.userText, props.end.userItemId);
    }
  };

  const handleRewind = () => {
    if (props.paneId) {
      openHerdrRewindDialog(props.paneId, props.end.userItemId ?? "");
    }
  };

  const handleBranch = () => {
    if (props.paneId) {
      void branchHerdrConversation(props.paneId, props.lastItemId, "after");
    }
  };

  const branching = computed(() => Boolean(props.paneId && herdrBranchingPaneId() === props.paneId));
  const timeStr = computed(() => formatClockTime(props.end.at));
  const showWorked = computed(() => props.end.workedSeconds >= 10);

  return (
    <View testID={`herdr-turn-footer-${props.turnId}`} class="w-full gap-2 pt-0.5">
      <If when={Boolean(props.changedSummary)}>
        {() => <HerdrChangedFilesBar turnId={props.turnId} summary={props.changedSummary!} />}
      </If>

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
          tooltip="复制 Markdown 回复"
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
        <Pressable
          onPress={handleCopyPlain}
          accessibilityLabel="复制纯文本"
          tooltip="复制纯文本"
          testID={`herdr-copy-plain-${props.turnId}`}
          class="h-7 items-center justify-center rounded-full px-2 hover:bg-secondary active:bg-chip"
        >
          <Text class="text-[11px] text-faint-foreground">纯文本</Text>
        </Pressable>
        <If when={!props.readOnly && !!props.end.userText}>
          <Pressable
            onPress={handleRetry}
            accessibilityLabel="回退并重试本轮"
            tooltip="回退上下文并重试本轮"
            testID={`herdr-retry-turn-${props.turnId}`}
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
        <If when={!props.readOnly && !!props.paneId}>
          <Pressable
            disabled={branching()}
            onPress={handleBranch}
            accessibilityLabel="从此处分叉新会话"
            tooltip="从此处分叉新会话"
            testID={`herdr-branch-turn-${props.turnId}`}
            class="size-7 items-center justify-center rounded-full hover:bg-secondary active:bg-chip disabled:opacity-40"
          >
            <Icon name="gitBranch" size={13} color={token("faint-foreground")} strokeWidth={1.7} />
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
  readOnly: boolean;
  imageSource?: MarkdownImageSource | undefined;
  imageReady?: boolean | undefined;
}) {
  const kind = () => props.item.kind;
  const hasMarkdownImage = computed(() => (props.item.text ?? "").includes("!["));

  const linked = computed(() => linkFileMentions(props.item.text ?? ""));
  const handleLinkPress = (url: string) => {
    if (/^(?:https?:|mailto:)/i.test(url)) return void openExternal(url);
    const link = resolveFileLink(url, activeHerdrFilesCwd(), props.home);
    if (!link) return notify("info", "无法定位文件路径");
    if (link.external && activeHerdrMachineId()) return notify("info", "只可预览远端工作区内的文件");
    if (isHtml(link.path) && !activeHerdrMachineId()) return void openHtml(link.path);
    dispatchHerdrDockIntent({ kind: "openFile", ...link, collapseTree: true });
  };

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
    const text = () => props.item.text ?? "";
    const links = markdownLinks(handleLinkPress);
    return (
      <View testID={`herdr-user-msg-${props.item.id}`} class="w-full items-end gap-1">
        <View selectable class="max-w-[80%] gap-2 rounded-[16px] bg-sidebar-accent px-4 py-2.5">
          <If when={!!text()}>
            <If when={linked() !== text() || /\]\([^)]+\)/.test(text())}
              else={<Text class="text-body leading-[1.6] text-foreground">{text()}</Text>}>
              <If when={linked() === "[" + text() + "](" + text() + ")"}
                else={<MarkdownText variant="document" text={linked()} onLinkPress={handleLinkPress} />}>
                {() => <Text testID="herdr-user-links" role="link" class="cursor-pointer text-body text-feedback-info underline"
                  {...links.span(text())}>{text()}</Text>}
              </If>
            </If>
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
        <If when={Boolean(text().trim())}>
          <View class="flex-row items-center gap-1 pr-1">
            <Pressable
              onPress={() => {
                void Clipboard.writeText(text())
                  .then(() => notify("success", "已复制提问"))
                  .catch(() => notify("error", "复制失败"));
              }}
              accessibilityLabel="复制提问"
              tooltip="复制提问"
              testID={`herdr-user-copy-${props.item.id}`}
              class="size-6 items-center justify-center rounded-full hover:bg-secondary"
            >
              <Icon name="copy" size={11} color={token("faint-foreground")} />
            </Pressable>
            <If when={!props.readOnly && Boolean(props.paneId) && !props.item.queued}>
              <Pressable
                onPress={() => startEditHerdrMessage(props.paneId, props.item.id, text())}
                accessibilityLabel="编辑并重发"
                tooltip="编辑此消息并重发"
                testID={`herdr-user-edit-${props.item.id}`}
                class="h-6 flex-row items-center gap-1 rounded-full px-2 hover:bg-secondary"
              >
                <Icon name="rotateCcw" size={11} color={token("faint-foreground")} />
                <Text class="text-[11px] text-faint-foreground">编辑重发</Text>
              </Pressable>
            </If>
          </View>
        </If>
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
          text={linked()}
          imageSource={hasMarkdownImage() ? props.imageSource : undefined}
          imageReady={props.imageReady}
          onImagePress={handleMarkdownImagePress}
          onLinkPress={handleLinkPress}
        />
      </View>
    );
  }

  return (
    <View class="w-full gap-2">
      <If when={!!props.item.text}>
        <MarkdownText
          variant="document"
          text={linked()}
          imageSource={hasMarkdownImage() ? props.imageSource : undefined}
          imageReady={props.imageReady}
          onImagePress={handleMarkdownImagePress}
          onLinkPress={handleLinkPress}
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

/** Chat view for a Herdr agent pane: smart scroll, rich tool diffs, changed files bar, sticky todos, health recovery bars, and in-chat find. */
export function HerdrChatView() {
  let scroll: ScrollRef | undefined;
  const scrollMachine = createHerdrScrollMachine(60);
  const showJumpToBottom = signal(false);
  const unreadWhileScrolled = signal(0);
  const activeMatchIndex = signal(0);
  const activeTurnIndex = signal(-1);
  const groupOffsets = new Map<string, number>();

  const pane = () => selectedHerdrPane();
  const archive = () => selectedHerdrArchive();
  const readOnly = computed(() => Boolean(archive()));
  const chat = () => herdrChat();
  const isWorking = computed(() => !readOnly() && pane()?.status === "working");

  const grouped = computed<HerdrChatGroup[]>(() => groupHerdrChatItems(chat().items));
  const turnEnds = computed(() => computeTurnEnds(chat().items, isWorking()));
  const turnChangedFiles = computed(() => computeTurnChangedFiles(chat().items, isWorking()));
  const chatMatches = computed(() =>
    herdrChatFindOpen() ? findHerdrChatMatches(grouped(), herdrChatFindQuery()) : []
  );
  const matchedGroupIds = computed(() => new Set(chatMatches().map((m) => m.groupId)));
  const activeMatchedGroupId = computed(() => {
    const list = chatMatches();
    if (list.length === 0) return "";
    const idx = Math.max(0, Math.min(activeMatchIndex(), list.length - 1));
    return list[idx]?.groupId ?? "";
  });
  const turnGroupIds = computed(() => extractHerdrTurnGroupIds(grouped()));

  const activeStepLabel = computed(() => {
    const groups = grouped();
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i]!;
      if (g.isSteps) {
        const info = summarizeStepGroup(g.items);
        if (info.running) return info.label;
      }
    }
    return "";
  });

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
  const paneKey = computed(() => (archive() ? `arch:${archive()!.id}` : `pane:${activePaneId()}`));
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

  const scrollToGroupId = (groupId: string) => {
    const y = groupOffsets.get(groupId);
    if (y !== undefined) {
      scroll?.scrollTo({ y: Math.max(0, y - 32), animated: true });
    }
  };

  const stepFindMatch = (delta: -1 | 1) => {
    const list = untracked(chatMatches);
    if (list.length === 0) return;
    const next = (untracked(activeMatchIndex) + delta + list.length) % list.length;
    activeMatchIndex.set(next);
    const gid = list[next]?.groupId;
    if (gid) scrollToGroupId(gid);
  };

  const stepTurnJump = (delta: -1 | 1) => {
    const ids = untracked(turnGroupIds);
    if (ids.length === 0) return;
    const cur = untracked(activeTurnIndex);
    const next = cur < 0
      ? delta < 0 ? ids.length - 1 : 0
      : Math.max(0, Math.min(ids.length - 1, cur + delta));
    activeTurnIndex.set(next);
    const gid = ids[next];
    if (gid) scrollToGroupId(gid);
  };

  // Reset find match index when query changes.
  effect(() => {
    const list = chatMatches();
    if (list.length === 0) {
      activeMatchIndex.set(0);
    } else if (untracked(activeMatchIndex) >= list.length) {
      activeMatchIndex.set(0);
    }
    const first = list[0];
    if (first && herdrChatFindOpen()) {
      scrollToGroupId(first.groupId);
    }
  });

  // Core Herdr chat shortcuts: Cmd/Ctrl+F find, Cmd/Ctrl+L focus composer, Alt+Up/Down turn jump (P1-12).
  effect(() => {
    cleanup(
      keymap.bind(
        {
          "mod+f": () => openHerdrChatFind(),
          "mod+l": () => requestHerdrComposerFocus(),
          "alt+up": () => stepTurnJump(-1),
          "alt+down": () => stepTurnJump(1),
        },
        { when: "always" }
      )
    );
  });

  // Smart sticky-bottom scroll tracking (P0-2): follows streaming growth when sticky, never hijacks user scroll.
  effect(() => {
    const c = chat();
    const key = c.archiveId ? `arch:${c.archiveId}` : `pane:${c.paneId}`;
    const lastItem = c.items[c.items.length - 1];
    const contentSig = lastItem
      ? `${lastItem.id}:${lastItem.text?.length ?? 0}:${lastItem.tool?.result?.length ?? 0}:${c.queued.length}`
      : `0:${c.queued.length}`;
    const decision = scrollMachine.onTranscriptUpdate({
      paneKey: key,
      itemCount: c.items.length,
      contentSig,
    });
    showJumpToBottom.set(decision.showJumpToBottom);
    unreadWhileScrolled.set(decision.unreadCount);
    if (decision.shouldScrollToEnd) {
      requestAnimationFrame(() => scroll?.scrollToEnd({ animated: false }));
    }
  });

  const handleScroll = (e: ScrollEvent) => {
    const decision = scrollMachine.onScroll({
      offsetY: e.offset.y,
      contentHeight: e.contentSize.height,
      viewportHeight: e.size.height,
    });
    showJumpToBottom.set(decision.showJumpToBottom);
    unreadWhileScrolled.set(decision.unreadCount);
  };

  const jumpToBottom = () => {
    const decision = scrollMachine.onJumpToBottom();
    showJumpToBottom.set(decision.showJumpToBottom);
    unreadWhileScrolled.set(decision.unreadCount);
    scroll?.scrollToEnd({ animated: true });
  };

  return (
    <View testID="herdr-chat-view" class="min-h-0 flex-1 bg-background">
      <HerdrChatFindBar
        matchCount={() => chatMatches().length}
        activeIndex={activeMatchIndex}
        onStep={stepFindMatch}
      />

      <View class="relative min-h-0 flex-1">
        <Scroll
          ref={(node) => {
            scroll = node;
          }}
          onScroll={handleScroll}
          scrollEventThrottle={48}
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
                const lastItemId = () => {
                  const items = group().items;
                  return items[items.length - 1]?.id ?? "";
                };
                const turnEnd = () => {
                  const id = lastItemId();
                  return id ? turnEnds().get(id) : undefined;
                };
                const changedSummary = () => {
                  const id = lastItemId();
                  return id ? turnChangedFiles().get(id) : undefined;
                };
                const isActiveMatch = () => activeMatchedGroupId() === group().id;
                const isAnyMatch = () => matchedGroupIds().has(group().id);
                return (
                  <View
                    onLayout={(e) => groupOffsets.set(group().id, e.bounds.origin.y)}
                    testID={isActiveMatch() ? `herdr-find-active-${group().id}` : undefined}
                    class={`w-full gap-2 rounded-row ${
                      isActiveMatch()
                        ? "border border-feedback-info/60 bg-secondary/40 p-2"
                        : isAnyMatch()
                          ? "border border-edge bg-secondary/20 p-1.5"
                          : ""
                    }`}
                  >
                    <If
                      when={group().isSteps}
                      else={
                        <HerdrSingleItemRow
                          item={group().items[0]!}
                          paneId={activePaneId()}
                          archiveId={archive()?.id ?? ""}
                          cwd={chatCwd()}
                          home={chatHome()}
                          readOnly={readOnly()}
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
                          lastItemId={lastItemId()}
                          paneId={activePaneId()}
                          end={turnEnd()!}
                          {...(changedSummary() ? { changedSummary: changedSummary()! } : {})}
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
          </View>
        </Scroll>

        <If when={showJumpToBottom()}>
          <View class="pointer-events-none absolute bottom-3 left-0 right-0 items-center">
            <Pressable
              onPress={jumpToBottom}
              accessibilityLabel="回到底部"
              testID="herdr-scroll-to-bottom"
              class="pointer-events-auto flex-row items-center gap-1.5 rounded-full border border-edge bg-card px-3 py-1.5 shadow-popover hover:bg-secondary"
            >
              <If when={isWorking()}>
                <View class="size-2 rounded-full bg-online" />
              </If>
              <Icon name="chevronDown" size={13} color={token("foreground")} strokeWidth={2} />
              <Text class="text-caption font-medium text-foreground">
                {unreadWhileScrolled() > 0
                  ? `${unreadWhileScrolled() > 99 ? "99+" : unreadWhileScrolled()} 条新动态`
                  : "回到底部"}
              </Text>
            </Pressable>
          </View>
        </If>
      </View>

      <HerdrTodoBar todos={() => chat().todos} paneKey={paneKey} />

      <HerdrStatusBarStack
        pane={pane}
        readOnly={readOnly}
        isWorking={isWorking}
        agentName={agentName}
        activeStepLabel={activeStepLabel}
      />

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
