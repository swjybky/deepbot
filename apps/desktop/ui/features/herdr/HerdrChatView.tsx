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
  reopenArchivedHerdrChat,
  resolvePaneAgent,
  selectedHerdrArchive,
  selectedHerdrPane,
  selectedHerdrPaneId,
  sendHerdrPrompt,
  switchHerdrViewMode,
  type HerdrChatItem,
  type HerdrPendingPrompt,
} from "../../state/herdr";
import { openExternal } from "../../state/runtime";
import {
  computeTurnEnds,
  formatClockTime,
  formatElapsedDuration,
  formatToolInputRows,
  groupHerdrChatItems,
  prettyToolName,
  resolveHerdrComposerControls,
  summarizeStepGroup,
  toolIconName,
  type HerdrChatGroup,
  type HerdrTurnEnd,
} from "./herdr-chat-model";
import { HerdrComposer } from "./HerdrComposer";
import { createHerdrMarkdownImageSource } from "./herdr-markdown-images";

function HerdrToolDetailRow(props: { item: HerdrChatItem }) {
  const open = signal(false);
  const tool = () => props.item.tool!;
  const inputRows = computed(() => formatToolInputRows(tool()));
  const hasDetail = computed(() => inputRows().length > 0 || Boolean(tool().result));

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
        </View>
      </If>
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
  const spanText = computed(() =>
    props.group.spanSeconds > 0 && !info().running
      ? formatElapsedDuration(props.group.spanSeconds)
      : ""
  );

  return (
    <View testID={`herdr-steps-${props.group.id}`} class="w-full">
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
        <View class="ml-1.5 mt-1 gap-1 border-l border-edge pl-2.5 pb-1">
          <Each of={props.group.items} key={(it: HerdrChatItem) => it.id}>
            {(item) => (
              <If when={item().kind === "tool" && !!item().tool} else={<HerdrThinkingLine item={item()} />}>
                <HerdrToolDetailRow item={item()} />
              </If>
            )}
          </Each>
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
  imageSource?: MarkdownImageSource | undefined;
  imageReady?: boolean | undefined;
}) {
  const kind = () => props.item.kind;
  const hasMarkdownImage = computed(() => (props.item.text ?? "").includes("!["));

  if (kind() === "tool" && props.item.tool) {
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
            <View class="flex-row flex-wrap gap-2">
              <Each of={props.item.images ?? []} key={(img) => img.url}>
                {(img) => (
                  <Image
                    src={herdrImageUrl(img().url)}
                    class="h-32 w-32 rounded-control border border-edge bg-card"
                  />
                )}
              </Each>
            </View>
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
          onLinkPress={(url) => void openExternal(url)}
        />
      </If>
      <If when={!!props.item.images?.length}>
        <View class="flex-row flex-wrap gap-2">
          <Each of={props.item.images ?? []} key={(img) => img.url}>
            {(img) => (
              <Image
                src={herdrImageUrl(img().url)}
                class="h-44 w-44 rounded-control border border-edge bg-card"
              />
            )}
          </Each>
        </View>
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
                        end={turnEnd()!}
                        readOnly={readOnly()}
                      />
                    )}
                  </If>
                </View>
              );
            }}
          </Each>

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
