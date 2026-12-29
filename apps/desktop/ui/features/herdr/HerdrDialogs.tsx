import { Clipboard, computed, effect, Image, Scroll, signal, Text, token, untracked, View, windowSize } from "nsh";
import { Input } from "nsh/base";
import { Button, EmptyState, Icon, IconButton, MarkdownText, Modal, ModalBody, ModalFooter, ModalHeader, Pressable, Switch } from "../../components";
import { notify } from "../../state/feedback";
import {
  closeHerdrDeletePaneDialog,
  closeHerdrImageLightbox,
  closeHerdrPrMergeDialog,
  closeHerdrRenamePaneDialog,
  closeHerdrRewindDialog,
  closeHerdrSubagentModal,
  deleteHerdrPane,
  executeHerdrRewind,
  fetchHerdrRewindPoints,
  fetchHerdrRewindPreview,
  fetchHerdrSubagentTranscript,
  herdrAllPanes,
  herdrDeletingPane,
  herdrDeletingPaneBusy,
  herdrImageLightbox,
  herdrImageUrl,
  herdrPrMergeDialog,
  herdrPrMerging,
  herdrRenamingPane,
  herdrRenamingPaneBusy,
  herdrRewindDialog,
  herdrSubagentModal,
  mergeHerdrPr,
  openHerdrImageLightbox,
  paneDisplayTitle,
  renameHerdrPane,
  stepHerdrImageLightbox,
  type HerdrChatItem,
  type HerdrRewindChanges,
  type HerdrRewindInfo,
  type HerdrRewindMode,
  type HerdrRewindPoint,
  type HerdrSubagentTranscript,
} from "../../state/herdr";
import { rememberAgentFiles } from "./dock/herdr-output-state";
import { openExternal } from "../../state/runtime";
import {
  abbreviateHome,
  agentDisplayName,
  describeHerdrPr,
  describeRewindMode,
  effectivePaneAgent,
  formatClockTime,
  formatToolInputRows,
  prettyToolName,
  toolIconName,
} from "./herdr-chat-model";

function rewindReasonMessage(reason?: string): string {
  switch (reason) {
    case "remote":
      return "暂不支持回退远程机器上的会话。";
    case "pane_not_found":
      return "找不到对应的会话终端。";
    case "no_transcript":
    case "no_agent_session":
    case "transcript_not_found":
      return "当前会话尚未生成可回退的对话记录。";
    default:
      return "当前会话暂无可用的回退检查点。";
  }
}

export function HerdrImageLightboxModal() {
  const state = () => herdrImageLightbox();
  const current = computed(() => {
    const s = state();
    return s ? s.images[s.index] ?? null : null;
  });
  const total = computed(() => state()?.images.length ?? 0);
  const index = computed(() => state()?.index ?? 0);
  const canPrev = computed(() => index() > 0);
  const canNext = computed(() => index() + 1 < total());
  const dims = computed(() => {
    const win = windowSize();
    return {
      width: Math.min(920, Math.max(480, win.width - 80)),
      height: Math.min(680, Math.max(400, win.height - 80)),
    };
  });

  return (
    <Modal
      open={Boolean(state() && current())}
      onClose={closeHerdrImageLightbox}
      width={dims().width}
      height={dims().height}
      testID="herdr-image-lightbox"
    >
      <ModalHeader
        title={
          total() > 1
            ? `${current()?.label || "图片预览"} (${index() + 1}/${total()})`
            : current()?.label || "图片预览"
        }
        onClose={closeHerdrImageLightbox}
        actions={
          total() > 1 ? (
            <View class="flex-row items-center gap-1">
              <IconButton
                icon="chevronLeft"
                variant="ghost"
                label="上一张"
                disabled={!canPrev()}
                onPress={() => stepHerdrImageLightbox(-1)}
                testID="herdr-lightbox-prev"
              />
              <IconButton
                icon="chevronRight"
                variant="ghost"
                label="下一张"
                disabled={!canNext()}
                onPress={() => stepHerdrImageLightbox(1)}
                testID="herdr-lightbox-next"
              />
            </View>
          ) : undefined
        }
      />
      <View class="min-h-0 flex-1 items-center justify-center bg-secondary/40 p-4">
        <If when={Boolean(current()?.url)}>
          <Image
            src={current()!.url}
            accessibilityLabel={current()?.label || "预览图片"}
            testID="herdr-lightbox-img"
            class="h-full w-full object-contain"
          />
        </If>
      </View>
    </Modal>
  );
}

export function HerdrDeleteChatDialog() {
  const pane = () => herdrDeletingPane();
  const deleteSessionRecord = signal(false);

  let lastPaneId = "";
  effect(() => {
    const p = pane();
    const pid = p?.pane_id ?? "";
    if (pid !== lastPaneId) {
      lastPaneId = pid;
      deleteSessionRecord.set(false);
    }
  });

  const hasSessionRecord = computed(() => Boolean(pane()?.session_id));
  const title = computed(() => {
    const p = pane();
    return p ? paneDisplayTitle(p) : "";
  });
  const agentName = computed(() => {
    const p = pane();
    return p ? agentDisplayName(effectivePaneAgent(p)) : "";
  });

  const handleConfirm = async () => {
    const p = untracked(pane);
    if (!p || untracked(herdrDeletingPaneBusy)) return;
    await deleteHerdrPane(p.pane_id, { sessionRecord: hasSessionRecord() && untracked(deleteSessionRecord) });
  };

  return (
    <Modal
      open={Boolean(pane())}
      onClose={closeHerdrDeletePaneDialog}
      width={460}
      testID="herdr-delete-chat-dialog"
    >
      <ModalHeader title="删除 Herdr 会话" onClose={closeHerdrDeletePaneDialog} />
      <ModalBody>
        <View class="gap-3.5">
          <Text class="text-body text-foreground">
            确定要删除会话「{title()}」吗？
          </Text>
          <View class="gap-1 rounded-row border border-edge bg-secondary/40 px-3 py-2.5">
            <Text class="text-caption text-muted-foreground">
              {[pane()?.workspace_name, agentName(), pane()?.cwd ? abbreviateHome(pane()!.cwd) : ""].filter(Boolean).join(" · ")}
            </Text>
            <Text class="text-caption text-muted-foreground">
              删除会立即关闭该会话并将其从「以往的对话」历史列表中隐藏，不同于普通关闭或归档。
            </Text>
          </View>
          <If when={hasSessionRecord()}>
            <View class="flex-row items-center justify-between gap-3 rounded-row border border-edge bg-card px-3 py-2.5">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-label font-medium text-foreground">同时删除底层 Agent 会话记录文件</Text>
                <Text class="text-caption text-muted-foreground">
                  将从本机磁盘永久移除该会话对应的历史记录，删除后无法恢复。
                </Text>
              </View>
              <Switch
                checked={deleteSessionRecord()}
                onChange={(checked) => deleteSessionRecord.set(checked)}
                label="同时删除底层 Agent 会话记录文件"
                disabled={herdrDeletingPaneBusy()}
                testID="herdr-delete-session-record-switch"
              />
            </View>
          </If>
        </View>
      </ModalBody>
      <ModalFooter>
        <Button
          label="取消"
          variant="ghost"
          disabled={herdrDeletingPaneBusy()}
          onPress={closeHerdrDeletePaneDialog}
          testID="herdr-delete-chat-cancel"
        />
        <Button
          label={herdrDeletingPaneBusy() ? "删除中…" : "确认删除"}
          variant="primary"
          disabled={herdrDeletingPaneBusy()}
          onPress={() => void handleConfirm()}
          testID="herdr-delete-chat-confirm"
        />
      </ModalFooter>
    </Modal>
  );
}

export function HerdrRewindDialog() {
  const target = () => herdrRewindDialog();
  const loading = signal(false);
  const info = signal<HerdrRewindInfo | null>(null);
  const loadError = signal("");
  const selectedPointId = signal("");
  const selectedMode = signal<HerdrRewindMode>("both");
  const previewLoading = signal(false);
  const preview = signal<HerdrRewindChanges | null>(null);
  const executing = signal(false);

  const targetPane = computed(() => {
    const t = target();
    return t ? herdrAllPanes().find((p) => p.pane_id === t.paneId) : undefined;
  });
  const isBusyWorking = computed(() => targetPane()?.status === "working");

  const pointsDesc = computed<HerdrRewindPoint[]>(() => {
    const list = info()?.points ?? [];
    return [...list].reverse();
  });

  const activePoint = computed<HerdrRewindPoint | undefined>(() => {
    const id = selectedPointId();
    const list = pointsDesc();
    return list.find((p) => p.id === id) ?? list[0];
  });

  const availableModes = computed<HerdrRewindMode[]>(() => activePoint()?.modes ?? []);

  let loadGen = 0;
  let previewGen = 0;

  effect(() => {
    const t = target();
    if (!t) {
      loadGen++;
      previewGen++;
      info.set(null);
      loadError.set("");
      selectedPointId.set("");
      preview.set(null);
      loading.set(false);
      executing.set(false);
      return;
    }
    const gen = ++loadGen;
    loading.set(true);
    loadError.set("");
    info.set(null);
    preview.set(null);
    void fetchHerdrRewindPoints(t.paneId)
      .then((res) => {
        if (gen !== loadGen) return;
        info.set(res);
        loading.set(false);
        const preferred =
          (t.initialMessageId && res.points.find((p) => p.id === t.initialMessageId)) ||
          res.points[res.points.length - 1];
        if (preferred) {
          selectedPointId.set(preferred.id);
          selectedMode.set(preferred.modes[0] ?? "conversation");
        } else {
          selectedPointId.set("");
        }
      })
      .catch((err) => {
        if (gen !== loadGen) return;
        loading.set(false);
        loadError.set(err instanceof Error ? err.message : String(err));
      });
  });

  effect(() => {
    const t = target();
    const pt = activePoint();
    if (!t || !pt) {
      preview.set(null);
      previewLoading.set(false);
      return;
    }
    const curMode = untracked(selectedMode);
    if (pt.modes.length > 0 && !pt.modes.includes(curMode)) {
      selectedMode.set(pt.modes[0]!);
    }
    if (!pt.code) {
      preview.set(null);
      previewLoading.set(false);
      return;
    }
    const gen = ++previewGen;
    previewLoading.set(true);
    preview.set(null);
    void fetchHerdrRewindPreview(t.paneId, pt.id)
      .then((changes) => {
        if (gen !== previewGen) return;
        preview.set(changes);
        previewLoading.set(false);
      })
      .catch(() => {
        if (gen !== previewGen) return;
        preview.set(null);
        previewLoading.set(false);
      });
  });

  const handleRewind = async () => {
    const t = untracked(target);
    const pt = untracked(activePoint);
    if (!t || !pt || untracked(executing) || untracked(isBusyWorking)) return;
    const mode = untracked(selectedMode);
    executing.set(true);
    try {
      const res = await executeHerdrRewind(t.paneId, pt.id, mode);
      if (res.ok) closeHerdrRewindDialog();
    } finally {
      executing.set(false);
    }
  };

  return (
    <Modal
      open={Boolean(target())}
      onClose={() => {
        if (!executing()) closeHerdrRewindDialog();
      }}
      width={580}
      height={540}
      testID="herdr-rewind-dialog"
    >
      <ModalHeader
        title={`回退检查点${targetPane() ? ` · ${paneDisplayTitle(targetPane()!)}` : ""}`}
        onClose={() => {
          if (!executing()) closeHerdrRewindDialog();
        }}
      />
      <Scroll class="min-h-0 flex-1" contentClass="gap-4 px-5 py-4">
        <If when={isBusyWorking()}>
          <View class="rounded-row border border-feedback-warning/40 bg-feedback-warning/10 px-3 py-2">
            <Text class="text-caption text-feedback-warning">
              当前 Agent 正在运行中，请先停止输出后再执行回退。
            </Text>
          </View>
        </If>

        <If when={loading()}>
          <EmptyState text="正在读取可回退检查点…" />
        </If>

        <If when={!loading() && Boolean(loadError())}>
          <EmptyState text={`加载检查点失败：${loadError()}`} />
        </If>

        <If when={!loading() && !loadError() && info() !== null && (!info()!.supported || pointsDesc().length === 0)}>
          <EmptyState text={rewindReasonMessage(info()?.reason)} />
        </If>

        <If when={!loading() && !loadError() && pointsDesc().length > 0}>
          <View class="gap-2">
            <Text class="text-caption font-medium text-muted-foreground">
              选择要回退到的用户消息（将回到该消息发出之前）
            </Text>
            <View class="gap-1.5" testID="herdr-rewind-points-list">
              <Each of={pointsDesc()} key={(pt: HerdrRewindPoint) => pt.id}>
                {(pt) => {
                  const selected = () => activePoint()?.id === pt().id;
                  const label = () => pt().text.replace(/\s+/g, " ").trim() || "(空消息)";
                  const timeStr = () => formatClockTime(pt().time);
                  return (
                    <Pressable
                      selected={selected()}
                      onPress={() => selectedPointId.set(pt().id)}
                      testID={`herdr-rewind-point-${pt().id}`}
                      class={`gap-1 rounded-row border px-3 py-2 ${
                        selected()
                          ? "border-foreground/40 bg-secondary"
                          : "border-edge bg-card hover:bg-secondary/60"
                      }`}
                    >
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="min-w-0 flex-1 line-clamp-2 text-label text-foreground">
                          {label()}
                        </Text>
                        <If when={pt().code}>
                          <View class="shrink-0 rounded-full bg-chip px-2 py-0.5">
                            <Text class="text-[10.5px] text-muted-foreground">含代码快照</Text>
                          </View>
                        </If>
                      </View>
                      <If when={Boolean(timeStr()) || Boolean(pt().images)}>
                        <Text class="text-[11px] text-faint-foreground">
                          {[timeStr(), pt().images ? `${pt().images} 张图片` : ""].filter(Boolean).join(" · ")}
                        </Text>
                      </If>
                    </Pressable>
                  );
                }}
              </Each>
            </View>
          </View>

          <If when={availableModes().length > 0}>
            <View class="gap-2">
              <Text class="text-caption font-medium text-muted-foreground">回退范围</Text>
              <View class="gap-1.5" testID="herdr-rewind-modes">
                <Each of={availableModes()} key={(m: HerdrRewindMode) => m}>
                  {(m) => {
                    const meta = () => describeRewindMode(m());
                    const chosen = () => selectedMode() === m();
                    return (
                      <Pressable
                        selected={chosen()}
                        onPress={() => selectedMode.set(m())}
                        testID={`herdr-rewind-mode-${m()}`}
                        class={`flex-row items-center justify-between gap-3 rounded-row border px-3 py-2 ${
                          chosen()
                            ? "border-foreground/40 bg-secondary"
                            : "border-edge bg-card hover:bg-secondary/50"
                        }`}
                      >
                        <View class="min-w-0 flex-1 gap-0.5">
                          <Text class="text-label font-medium text-foreground">{meta().label}</Text>
                          <Text class="text-caption text-muted-foreground">{meta().description}</Text>
                        </View>
                        <If when={chosen()}>
                          <Icon name="check" size={14} color={token("foreground")} strokeWidth={2.2} />
                        </If>
                      </Pressable>
                    );
                  }}
                </Each>
              </View>
            </View>
          </If>

          <If when={Boolean(activePoint()?.code) && selectedMode() !== "conversation"}>
            <View class="gap-1.5 rounded-row border border-edge bg-card px-3 py-2.5" testID="herdr-rewind-preview">
              <Text class="text-caption font-medium text-muted-foreground">代码改动预览</Text>
              <If when={previewLoading()}>
                <Text class="text-caption text-faint-foreground">正在计算受影响文件…</Text>
              </If>
              <If when={!previewLoading() && preview() !== null}>
                <View class="gap-1">
                  <Text class="text-label text-foreground">
                    {`${preview()!.files} 个文件 · +${preview()!.insertions} / -${preview()!.deletions}`}
                  </Text>
                  <If when={preview()!.paths.length > 0}>
                    <View class="gap-0.5 pt-0.5">
                      <Each of={preview()!.paths.slice(0, 8)} key={(p: string) => p}>
                        {(p) => (
                          <Text class="line-clamp-1 text-[11.5px] text-muted-foreground">{p()}</Text>
                        )}
                      </Each>
                      <If when={preview()!.paths.length > 8}>
                        <Text class="text-[11px] text-faint-foreground">
                          {`其余 ${preview()!.paths.length - 8} 个文件…`}
                        </Text>
                      </If>
                    </View>
                  </If>
                </View>
              </If>
              <If when={!previewLoading() && preview() === null}>
                <Text class="text-caption text-faint-foreground">与当前工作区无差异或暂无预览</Text>
              </If>
            </View>
          </If>
        </If>
      </Scroll>
      <ModalFooter>
        <Button
          label="取消"
          variant="ghost"
          disabled={executing()}
          onPress={closeHerdrRewindDialog}
          testID="herdr-rewind-cancel"
        />
        <Button
          label={executing() ? "正在回退…" : "确认回退"}
          disabled={executing() || loading() || isBusyWorking() || !activePoint() || availableModes().length === 0}
          onPress={() => void handleRewind()}
          testID="herdr-rewind-confirm"
        />
      </ModalFooter>
    </Modal>
  );
}

function HerdrSubagentItemRow(props: { item: HerdrChatItem }) {
  const open = signal(false);
  const item = () => props.item;

  if (item().kind === "tool" && item().tool) {
    const tool = () => item().tool!;
    const inputRows = computed(() => formatToolInputRows(tool()));
    const resultImages = computed(() => tool().result_images ?? []);
    const hasDetail = computed(
      () => inputRows().length > 0 || Boolean(tool().result) || resultImages().length > 0
    );

    return (
      <View class="w-full rounded-control border border-edge/70 bg-card px-2.5 py-1.5">
        <Pressable
          onPress={() => {
            if (hasDetail()) open.set(!open());
          }}
          class="flex-row items-center gap-2"
        >
          <Icon name={toolIconName(tool().name)} size={12} color={token("muted-foreground")} />
          <Text class={`shrink-0 text-caption font-medium ${tool().is_error ? "text-feedback-error" : "text-foreground"}`}>
            {prettyToolName(tool().name)}
          </Text>
          <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-muted-foreground">
            {tool().summary ?? ""}
          </Text>
          <If when={!tool().done}>
            <Text class="shrink-0 text-[11px] text-muted-foreground">执行中…</Text>
          </If>
        </Pressable>
        <If when={open() && hasDetail()}>
          <View selectable class="mt-2 gap-1.5 border-t border-divider pt-2">
            <Each of={inputRows()} key={(r) => r.key}>
              {(row) => (
                <Text class="text-[11.5px] text-muted-foreground">
                  {`${row().key}: ${row().value}`}
                </Text>
              )}
            </Each>
            <If when={Boolean(tool().result)}>
              <Text class={`text-[11.5px] leading-relaxed ${tool().is_error ? "text-feedback-error" : "text-foreground"}`}>
                {(tool().result ?? "").slice(0, 2000)}
              </Text>
            </If>
            <If when={resultImages().length > 0}>
              <View class="flex-row flex-wrap gap-2 pt-1">
                <Each of={resultImages()} key={(img) => img.url}>
                  {(img) => {
                    const resolved = () => herdrImageUrl(img().url);
                    return (
                      <Pressable
                        onPress={() =>
                          openHerdrImageLightbox(
                            resultImages().map((it) => ({
                              url: herdrImageUrl(it.url),
                              label: prettyToolName(tool().name),
                            })),
                            resultImages().findIndex((it) => it.url === img().url)
                          )
                        }
                        class="overflow-hidden rounded-control border border-edge bg-secondary"
                      >
                        <Image src={resolved()} class="h-24 w-24 object-contain" />
                      </Pressable>
                    );
                  }}
                </Each>
              </View>
            </If>
          </View>
        </If>
      </View>
    );
  }

  if (item().kind === "thinking") {
    return (
      <View class="w-full rounded-control border-l-2 border-edge pl-2.5 py-0.5">
        <Pressable onPress={() => open.set(!open())} class="flex-row items-center gap-1 self-start">
          <Text class="text-caption text-muted-foreground">思考过程</Text>
          <Icon name={open() ? "chevronDown" : "chevronRight"} size={11} color={token("faint-foreground")} />
        </Pressable>
        <If when={open() && Boolean(item().text)}>
          <View selectable class="pt-1">
            <Text class="text-caption leading-relaxed text-muted-foreground">
              {item().text ?? ""}
            </Text>
          </View>
        </If>
      </View>
    );
  }

  if (item().kind === "user") {
    return (
      <View class="w-full items-end">
        <View selectable class="max-w-[85%] rounded-[14px] bg-sidebar-accent px-3.5 py-2">
          <Text class="text-caption leading-relaxed text-foreground">{item().text ?? ""}</Text>
        </View>
      </View>
    );
  }

  return (
    <View selectable class="w-full">
      <If when={Boolean(item().text)}>
        <MarkdownText
          variant="document"
          text={item().text ?? ""}
          onLinkPress={(url) => void openExternal(url)}
        />
      </If>
    </View>
  );
}

export function HerdrSubagentDialog() {
  const target = () => herdrSubagentModal();
  const loading = signal(false);
  const loadingEarlier = signal(false);
  const errorText = signal("");
  const data = signal<HerdrSubagentTranscript | null>(null);

  let loadGen = 0;

  const load = async (mode: "initial" | "earlier" = "initial") => {
    const t = untracked(target);
    if (!t) return;
    const gen = ++loadGen;
    if (mode === "earlier") {
      const cur = untracked(data);
      if (!cur || cur.start <= 0) return;
      loadingEarlier.set(true);
      const res = await fetchHerdrSubagentTranscript({
        paneId: t.paneId,
        archiveId: t.archiveId,
        toolId: t.toolId,
        before: cur.start,
        limit: 200,
      });
      if (gen !== loadGen) return;
      loadingEarlier.set(false);
      if (res.ok) {
        const seen = new Set(res.data.items.map((it) => it.id));
        const items = [...res.data.items, ...cur.items.filter((it) => !seen.has(it.id))];
        data.set({ ...res.data, items });
        rememberAgentFiles(t, items);
      }
      return;
    }

    loading.set(true);
    errorText.set("");
    const res = await fetchHerdrSubagentTranscript({
      paneId: t.paneId,
      archiveId: t.archiveId,
      toolId: t.toolId,
      limit: 200,
    });
    if (gen !== loadGen) return;
    loading.set(false);
    if (res.ok) {
      data.set(res.data);
      rememberAgentFiles(t, res.data.items);
    } else {
      data.set(null);
      errorText.set(res.error);
    }
  };

  effect(() => {
    const t = target();
    if (!t) {
      loadGen++;
      data.set(null);
      errorText.set("");
      loading.set(false);
      loadingEarlier.set(false);
      return;
    }
    void load("initial");
  });

  const modalTitle = computed(() => {
    const t = target();
    const d = data();
    const title = d?.agent.description || t?.summary || t?.toolName || "子智能体详情";
    const type = d?.agent.type;
    return type ? `${type} · ${title}` : title;
  });

  const statusBadge = computed(() => {
    const d = data();
    if (!d || d.agent.finished === undefined) return "";
    return d.agent.finished ? "已完成" : "运行中";
  });

  const fallbackInputRows = computed(() => {
    const t = target();
    if (!t?.input) return [];
    return formatToolInputRows({
      id: t.toolId,
      name: t.toolName,
      summary: t.summary,
      input: t.input,
      done: true,
    });
  });

  return (
    <Modal
      open={Boolean(target())}
      onClose={closeHerdrSubagentModal}
      width={720}
      height={600}
      testID="herdr-subagent-dialog"
    >
      <ModalHeader
        title={modalTitle()}
        onClose={closeHerdrSubagentModal}
        actions={
          <View class="flex-row items-center gap-2">
            <If when={Boolean(statusBadge())}>
              <View class="rounded-full bg-secondary px-2 py-0.5">
                <Text class="text-[11px] font-medium text-muted-foreground">{statusBadge()}</Text>
              </View>
            </If>
            <IconButton
              icon="rotateCcw"
              variant="ghost"
              label="刷新子智能体记录"
              disabled={loading()}
              onPress={() => void load("initial")}
              testID="herdr-subagent-refresh"
            />
          </View>
        }
      />
      <Scroll class="min-h-0 flex-1" contentClass="gap-3 px-5 py-4" testID="herdr-subagent-scroll">
        <If when={loading()}>
          <EmptyState text="正在加载子智能体完整记录…" />
        </If>

        <If when={!loading() && Boolean(errorText())}>
          <View class="gap-3">
            <View class="rounded-row border border-edge bg-secondary/50 px-3.5 py-2.5">
              <Text class="text-caption text-muted-foreground">{errorText()}</Text>
            </View>
            <If when={fallbackInputRows().length > 0}>
              <View selectable class="gap-1.5 rounded-row border border-edge bg-card px-3.5 py-2.5">
                <Text class="text-caption font-medium text-muted-foreground">调用参数</Text>
                <Each of={fallbackInputRows()} key={(r) => r.key}>
                  {(row) => (
                    <Text class="text-caption text-foreground">
                      {`${row().key}: ${row().value}`}
                    </Text>
                  )}
                </Each>
              </View>
            </If>
            <If when={Boolean(target()?.result)}>
              <View selectable class="gap-1.5 rounded-row border border-edge bg-card px-3.5 py-2.5">
                <Text class="text-caption font-medium text-muted-foreground">返回结果</Text>
                <Text class="text-caption leading-relaxed text-foreground">
                  {target()!.result!}
                </Text>
              </View>
            </If>
          </View>
        </If>

        <If when={!loading() && !errorText() && data() !== null}>
          <If when={(data()?.start ?? 0) > 0}>
            <View class="items-center">
              <Button
                label={loadingEarlier() ? "正在加载…" : "加载更早记录"}
                variant="ghost"
                size="sm"
                disabled={loadingEarlier()}
                onPress={() => void load("earlier")}
                testID="herdr-subagent-load-earlier"
              />
            </View>
          </If>

          <If when={(data()?.items.length ?? 0) === 0}>
            <EmptyState text="子智能体尚无对话输出" />
          </If>

          <Each of={data()?.items ?? []} key={(it: HerdrChatItem) => it.id}>
            {(item) => <HerdrSubagentItemRow item={item()} />}
          </Each>
        </If>
      </Scroll>
      <ModalFooter>
        <If when={Boolean(target()?.result)}>
          <Button
            label="复制最终结果"
            variant="ghost"
            onPress={() => {
              const r = target()?.result;
              if (r) {
                void Clipboard.writeText(r)
                  .then(() => notify("success", "已复制子智能体结果"))
                  .catch(() => notify("error", "复制失败"));
              }
            }}
          />
        </If>
        <Button label="关闭" onPress={closeHerdrSubagentModal} testID="herdr-subagent-close" />
      </ModalFooter>
    </Modal>
  );
}

export function HerdrPrMergeDialog() {
  const target = () => herdrPrMergeDialog();
  const pr = computed(() => target()?.pr ?? null);
  const meta = computed(() => (pr() ? describeHerdrPr(pr()!) : null));

  const handleMerge = async () => {
    const t = untracked(target);
    if (!t || untracked(herdrPrMerging)) return;
    await mergeHerdrPr(t.pane.pane_id, t.pr.number);
  };

  return (
    <Modal
      open={Boolean(target() && pr())}
      onClose={closeHerdrPrMergeDialog}
      width={480}
      testID="herdr-pr-merge-dialog"
    >
      <ModalHeader
        title={pr() ? `合并 PR #${pr()!.number}` : "合并 PR"}
        onClose={closeHerdrPrMergeDialog}
      />
      <ModalBody>
        <If when={Boolean(pr() && meta())}>
          <View class="gap-3">
            <Text class="text-body font-medium text-foreground">
              {pr()!.title || `Pull Request #${pr()!.number}`}
            </Text>
            <View class="gap-1.5 rounded-row border border-edge bg-secondary/40 px-3 py-2.5">
              <View class="flex-row items-center gap-2">
                <Icon name="gitBranch" size={13} color={token("muted-foreground")} />
                <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-foreground">
                  {pr()!.base ? `${pr()!.branch} → ${pr()!.base}` : pr()!.branch}
                </Text>
              </View>
              <Text class="text-caption text-muted-foreground">
                {`状态：${meta()!.stateLabel} · ${meta()!.checksLabel}${pr()!.review ? ` · Review: ${pr()!.review}` : ""}`}
              </Text>
              <If when={pr()!.mergeable === "CONFLICTING"}>
                <Text class="text-caption font-medium text-feedback-error">
                  存在合并冲突（CONFLICTING），请先在分支上解决冲突后再合并。
                </Text>
              </If>
              <If when={pr()!.checks === "failure"}>
                <Text class="text-caption text-feedback-warning">
                  CI 检查存在失败项，请确认是否仍需合并。
                </Text>
              </If>
            </View>
            <Text class="text-caption text-muted-foreground">
              将通过仓库允许的默认策略（优先 Squash）调用 GitHub CLI 合并此 PR。
            </Text>
          </View>
        </If>
      </ModalBody>
      <ModalFooter
        leading={
          pr()?.url ? (
            <Button
              label="浏览器打开 PR"
              variant="ghost"
              size="sm"
              onPress={() => void openExternal(pr()!.url)}
              testID="herdr-pr-merge-open-external"
            />
          ) : undefined
        }
      >
        <Button
          label="取消"
          variant="ghost"
          disabled={herdrPrMerging()}
          onPress={closeHerdrPrMergeDialog}
          testID="herdr-pr-merge-cancel"
        />
        <Button
          label={herdrPrMerging() ? "合并中…" : "确认合并 PR"}
          disabled={herdrPrMerging() || !meta()?.canMerge}
          onPress={() => void handleMerge()}
          testID="herdr-pr-merge-confirm"
        />
      </ModalFooter>
    </Modal>
  );
}

export function HerdrRenamePaneDialog() {
  const pane = () => herdrRenamingPane();
  const value = signal("");

  effect(() => {
    const p = pane();
    value.set(p ? p.tab_title || paneDisplayTitle(p) : "");
  });

  const submit = async () => {
    const p = untracked(pane);
    if (!p || untracked(herdrRenamingPaneBusy)) return;
    await renameHerdrPane(p, untracked(value));
  };

  const resetAuto = async () => {
    const p = untracked(pane);
    if (!p || untracked(herdrRenamingPaneBusy)) return;
    await renameHerdrPane(p, "");
  };

  return (
    <Modal
      open={Boolean(pane())}
      onClose={closeHerdrRenamePaneDialog}
      width={440}
      testID="herdr-rename-pane-dialog"
    >
      <ModalHeader title="重命名对话" onClose={closeHerdrRenamePaneDialog} />
      <ModalBody>
        <View class="gap-2.5">
          <Text class="text-caption text-muted-foreground">
            设置自定义对话标题，或留空以恢复自动命名。
          </Text>
          <View class="h-9 flex-row items-center rounded-field border border-edge bg-background px-3">
            <Input
              value={value()}
              onChange={({ value: next }) => value.set(next)}
              onSubmit={() => void submit()}
              placeholder="输入新的对话标题…"
              accessibilityLabel="对话标题"
              testID="herdr-rename-pane-input"
              class="h-8 min-w-0 flex-1 text-body text-foreground placeholder:text-faint-foreground"
            />
          </View>
        </View>
      </ModalBody>
      <ModalFooter
        leading={
          <Button
            label="恢复自动命名"
            variant="ghost"
            size="sm"
            disabled={herdrRenamingPaneBusy()}
            onPress={() => void resetAuto()}
            testID="herdr-rename-pane-reset"
          />
        }
      >
        <Button
          label="取消"
          variant="ghost"
          disabled={herdrRenamingPaneBusy()}
          onPress={closeHerdrRenamePaneDialog}
          testID="herdr-rename-pane-cancel"
        />
        <Button
          label={herdrRenamingPaneBusy() ? "保存中…" : "保存"}
          disabled={herdrRenamingPaneBusy()}
          onPress={() => void submit()}
          testID="herdr-rename-pane-confirm"
        />
      </ModalFooter>
    </Modal>
  );
}

/** Mounts all Herdr dialogs inside HerdrPane so shared AppShell/ui files stay untouched. */
export function HerdrDialogs() {
  return (
    <>
      <HerdrImageLightboxModal />
      <HerdrDeleteChatDialog />
      <HerdrRenamePaneDialog />
      <HerdrRewindDialog />
      <HerdrSubagentDialog />
      <HerdrPrMergeDialog />
    </>
  );
}
