import {
  cleanup,
  computed,
  effect,
  keymap,
  Overlay,
  Picker,
  Scroll,
  signal,
  Text,
  token,
  untracked,
  View,
  type InputRef,
  type ViewRef,
} from "nsh";
import { Input, Popover, type Placement } from "nsh/base";
import { Icon, Pressable } from "../../components";
import { MOTION_MS, popoverAnchorStyle, popoverEdgeStyle } from "../../components/motion";
import { pickChatFiles, readPastedChatFiles } from "../../services/chat-file-picker";
import { notify } from "../../state/feedback";
import {
  cancelEditHerdrMessage,
  compactHerdrContext,
  herdrAttachments,
  herdrCommands,
  herdrComposerDrafts,
  herdrComposerFocusTick,
  herdrFileRefs,
  herdrInputHistory,
  herdrMentions,
  herdrModels,
  herdrPendingEditResend,
  herdrReplyQuote,
  herdrSending,
  interruptHerdrPane,
  refreshHerdrCommandsIfStale,
  removeHerdrAttachment,
  sendHerdrPrompt,
  setHerdrComposerDraft,
  setHerdrPermissionMode,
  switchHerdrEffort,
  switchHerdrModel,
  uploadHerdrAttachment,
  type HerdrUploadAttachment,
} from "../../state/herdr";
import type { HerdrFileReference } from "../../state/herdr-dock";
import { extractHtmlDataImageFiles } from "../chat/pasted-images";
import { lineBadge, quotePreview } from "./dock/herdr-file-ref";
import { basename } from "./dock/herdr-files";
import {
  formatCompactTokens,
  formatEffortLabel,
  formatModelDisplayName,
  formatPermissionLabel,
  type HerdrComposerControlsState,
} from "./herdr-chat-model";
import {
  applyComposerPopupPick,
  commandSourceLabel,
  effortBarCount,
  groupAndFilterModelOptions,
  resolveComposerPopup,
  resolvePermissionChipState,
  type HerdrModelPickerRow,
  type HerdrSlashCommandItem,
} from "./herdr-composer-model";

function EffortBars(props: { levels: readonly string[]; level: string; color: string; mutedColor: string }) {
  const filled = () => effortBarCount(props.levels, props.level);
  const heights = [4, 6, 8, 10] as const;
  return (
    <View class="h-[11px] shrink-0 flex-row items-end gap-[1.5px]">
      <Each of={heights} key={(h) => String(h)}>
        {(h, idx) => (
          <View
            class="w-[2.5px] rounded-[1px]"
            style={{
              height: h(),
              backgroundColor: idx() < filled() ? props.color : props.mutedColor,
            }}
          />
        )}
      </Each>
    </View>
  );
}

function decodeBase64(data: string): Uint8Array {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(data, "base64"));
  return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
}

function HerdrComposerChip(props: {
  label: string;
  path?: string;
  refIndex?: number;
  uploading?: boolean;
  remove: () => void;
}) {
  return (
    <View
      testID={props.refIndex === undefined ? undefined : `herdr-file-ref-${props.refIndex}`}
      tooltip={props.path}
      class="flex-row items-center gap-1.5 rounded-full border border-edge bg-secondary px-2.5 py-1"
    >
      <Icon name="file" size={11} color={token("muted-foreground")} />
      <Text class={`${props.refIndex === undefined ? "max-w-[160px]" : "max-w-[220px]"} line-clamp-1 text-caption text-foreground`}>
        {props.uploading ? `${props.label} (上传中…)` : props.label}
      </Text>
      <Pressable
        onPress={props.remove}
        accessibilityLabel={`移除 ${props.label}`}
        testID={props.refIndex === undefined ? undefined : `herdr-file-ref-remove-${props.refIndex}`}
        class="size-4 items-center justify-center rounded-full hover:bg-chip"
      >
        <Icon name="close" size={9} color={token("muted-foreground")} />
      </Pressable>
    </View>
  );
}

function HerdrQuoteCard() {
  const file = computed(() => {
    const quote = herdrReplyQuote();
    if (quote?.source !== "file" || !quote.filePath || !quote.startLine) return null;
    return {
      path: quote.filePath,
      badge: lineBadge(quote.startLine, quote.endLine),
      ...quotePreview(quote.text),
    };
  });
  return (
    <View class="flex-row items-start gap-2 border-b border-divider px-3.5 py-2">
      <If
        when={!!file()}
        else={
          <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-muted-foreground">
            {`引用：${herdrReplyQuote()?.text ?? ""}`}
          </Text>
        }
      >
        {() => (
          <View testID="herdr-file-quote" class="min-w-0 flex-1 gap-1 border-l-2 border-edge pl-2.5">
            <View class="flex-row items-center gap-1.5" tooltip={file()!.path}>
              <Icon name="file" size={12} color={token("muted-foreground")} />
              <Text class="min-w-0 shrink line-clamp-1 text-caption font-medium text-foreground">
                {basename(file()!.path)}
              </Text>
              <View class="shrink-0 rounded-control bg-secondary px-1.5 py-[1px]">
                <Text testID="herdr-file-quote-badge" class="font-mono text-[11px] text-muted-foreground">
                  {file()!.badge}
                </Text>
              </View>
            </View>
            <View>
              <Each of={file()!.lines} key={(_, idx) => String(idx)}>
                {(line) => (
                  <Text class="line-clamp-1 font-mono text-[12px] text-muted-foreground">{line() || " "}</Text>
                )}
              </Each>
            </View>
            <If when={file()!.remaining > 0}>
              <Text class="text-[11px] text-faint-foreground">{`… 另有 ${file()!.remaining} 行`}</Text>
            </If>
          </View>
        )}
      </If>
      <Pressable
        onPress={() => herdrReplyQuote.set(null)}
        accessibilityLabel="取消引用"
        testID="herdr-quote-clear"
        class="size-5 items-center justify-center rounded-full hover:bg-secondary"
      >
        <Icon name="close" size={11} color={token("muted-foreground")} />
      </Pressable>
    </View>
  );
}

export interface HerdrComposerProps {
  paneId: () => string;
  agentKey: () => string;
  controls: () => HerdrComposerControlsState;
  isWorking: () => boolean;
  readOnly: () => boolean;
  settingsPermissionMode: () => string;
  panePermissionMode: () => string;
  contextTokens: () => number;
}

/**
 * Alma-aligned Herdr chat composer: floating slash/mention command picker,
 * searchable grouped model picker, 4-bar thinking effort picker, interactive
 * permission mode popover, context/compact shortcut, attachment paste/upload,
 * and per-pane draft preservation.
 */
export function HerdrComposer(props: HerdrComposerProps) {
  const cardRef = signal<ViewRef | null>(null);
  let inputNode: InputRef | null = null;

  const manualSlashOpen = signal(false);
  const dismissedAt = signal<string | null>(null);
  const activePopupIdx = signal(0);

  const attachOpen = signal(false);
  const attachPlacement = signal<Placement>("top");
  const modelOpen = signal(false);
  const modelPlacement = signal<Placement>("top");
  const modelSearch = signal("");
  const effortOpen = signal(false);
  const effortPlacement = signal<Placement>("top");
  const permOpen = signal(false);
  const permPlacement = signal<Placement>("top");

  const draftKey = computed(() => props.paneId() || "__default__");
  const draft = computed(() => herdrComposerDrafts()[draftKey()] ?? "");
  const historyIdx = signal(-1);

  const setDraft = (value: string) => {
    setHerdrComposerDraft(untracked(draftKey), value);
    if (untracked(dismissedAt) !== null && untracked(dismissedAt) !== value) {
      dismissedAt.set(null);
    }
  };

  // Focus composer input when requested by shortcut (Cmd/Ctrl+L), view switch, or edit-resend.
  let lastFocusTick = untracked(herdrComposerFocusTick);
  effect(() => {
    const tick = herdrComposerFocusTick();
    if (tick !== lastFocusTick) {
      lastFocusTick = tick;
      queueMicrotask(() => inputNode?.focus());
    }
  });

  // Close transient popovers whenever the active pane changes.
  effect(() => {
    void props.paneId();
    manualSlashOpen.set(false);
    dismissedAt.set(null);
    activePopupIdx.set(0);
    historyIdx.set(-1);
    attachOpen.set(false);
    modelOpen.set(false);
    modelSearch.set("");
    effortOpen.set(false);
    permOpen.set(false);
  });

  const popup = computed(() =>
    resolveComposerPopup({
      agent: props.agentKey(),
      draft: draft(),
      hasAttachments: herdrAttachments().length > 0,
      ownCommands: herdrCommands(),
      mentions: herdrMentions(),
      dismissedAt: dismissedAt(),
      manualSlashOpen: manualSlashOpen(),
    })
  );

  effect(() => {
    const p = popup();
    if (!p || activePopupIdx() >= p.items.length) {
      activePopupIdx.set(0);
    }
    if (p) {
      refreshHerdrCommandsIfStale(untracked(props.paneId), untracked(props.agentKey));
    }
  });

  const closeAllToolPopovers = () => {
    attachOpen.set(false);
    modelOpen.set(false);
    effortOpen.set(false);
    permOpen.set(false);
  };

  const pickPopupItem = (item: HerdrSlashCommandItem) => {
    const currentPopup = untracked(popup);
    if (!currentPopup) return;
    const nextDraft = applyComposerPopupPick(untracked(draft), currentPopup, item);
    manualSlashOpen.set(false);
    dismissedAt.set(null);
    setDraft(nextDraft);
    inputNode?.focus();
    queueMicrotask(() => inputNode?.focus());
  };

  const dismissPopup = () => {
    manualSlashOpen.set(false);
    dismissedAt.set(untracked(draft));
  };

  // Keyboard navigation while the slash/mention popup is visible.
  effect(() => {
    const current = popup();
    if (!current || current.items.length === 0) return;
    const step = (delta: number) => {
      const len = untracked(popup)?.items.length ?? 0;
      if (len <= 0) return;
      activePopupIdx.set((untracked(activePopupIdx) + delta + len) % len);
    };
    cleanup(
      keymap.bind(
        {
          down: () => step(1),
          up: () => step(-1),
          "ctrl+n": () => step(1),
          "ctrl+p": () => step(-1),
          tab: () => {
            const p = untracked(popup);
            const item = p?.items[untracked(activePopupIdx)] ?? p?.items[0];
            if (item) pickPopupItem(item);
          },
          escape: () => dismissPopup(),
        },
        { when: "always" }
      )
    );
  });

  const canSend = computed(() => {
    if (props.readOnly() || herdrSending()) return false;
    const hasText = draft().trim().length > 0;
    const hasReadyAtt = herdrAttachments().some((a) => !a.uploading && !!a.path);
    const anyUploading = herdrAttachments().some((a) => a.uploading);
    return !anyUploading && (hasText || hasReadyAtt || herdrFileRefs().length > 0 || herdrReplyQuote()?.source === "file" || herdrReplyQuote()?.source === "terminal");
  });

  const steerSubmit = async () => {
    if (!canSend()) return;
    const text = draft().trim();
    manualSlashOpen.set(false);
    setDraft("");
    historyIdx.set(-1);
    if (untracked(props.isWorking)) {
      await interruptHerdrPane();
      await new Promise((r) => setTimeout(r, 120));
    }
    const ok = await sendHerdrPrompt(text, true);
    if (!ok && text) setDraft(text);
  };

  // Busy-state Cmd/Ctrl+Enter steer + input history navigation when slash popup is closed.
  effect(() => {
    if (props.readOnly() || popup()) return;
    const cycleHistory = (delta: -1 | 1) => {
      const pid = untracked(props.paneId);
      const list = untracked(herdrInputHistory)[pid] ?? [];
      if (list.length === 0) return;
      const curText = untracked(draft);
      const curIdx = untracked(historyIdx);
      if (curIdx < 0 && curText.trim() && curText.includes("\n")) return;
      if (delta < 0) {
        const nextIdx = curIdx < 0 ? list.length - 1 : Math.max(0, curIdx - 1);
        historyIdx.set(nextIdx);
        setDraft(list[nextIdx]!);
      } else if (curIdx >= 0) {
        if (curIdx + 1 >= list.length) {
          historyIdx.set(-1);
          setDraft("");
        } else {
          const nextIdx = curIdx + 1;
          historyIdx.set(nextIdx);
          setDraft(list[nextIdx]!);
        }
      }
    };
    cleanup(
      keymap.bind(
        {
          "mod+enter": () => void steerSubmit(),
          "alt+p": () => cycleHistory(-1),
          "alt+n": () => cycleHistory(1),
        },
        { when: "always" }
      )
    );
  });

  const submit = async () => {
    const currentPopup = untracked(popup);
    if (currentPopup && currentPopup.items.length > 0) {
      const chosen = currentPopup.items[untracked(activePopupIdx)] ?? currentPopup.items[0];
      if (chosen) {
        pickPopupItem(chosen);
        return;
      }
    }
    if (!canSend()) return;
    const text = draft().trim();
    manualSlashOpen.set(false);
    historyIdx.set(-1);
    setDraft("");
    const ok = await sendHerdrPrompt(text, true);
    if (!ok && text) setDraft(text);
  };

  const uploadImages = async (files: readonly { name: string; type?: string; arrayBuffer(): Promise<ArrayBuffer> }[]) => {
    for (const file of files) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await uploadHerdrAttachment({
        name: file.name || "image.png",
        bytes,
        mimeType: file.type || "image/png",
      });
    }
  };

  const pickImages = () => {
    attachOpen.set(false);
    void Picker.pickImages({ multiple: true, limit: 4 })
      .then((picked) => uploadImages(picked.map((item) => item.file)))
      .catch(() => notify("error", "选择图片失败"));
  };

  const pickFiles = () => {
    attachOpen.set(false);
    void pickChatFiles(4, 24 * 1024 * 1024)
      .then(async (picked) => {
        for (const f of picked) {
          await uploadHerdrAttachment({
            name: f.name,
            bytes: decodeBase64(f.data),
            mimeType: "application/octet-stream",
          });
        }
      })
      .catch(() => notify("error", "选择文件失败"));
  };

  const handlePaste = (event: { files: readonly { name: string; type: string; arrayBuffer(): Promise<ArrayBuffer> }[]; html: string; uris: readonly string[] }) => {
    const pastedImages = event.files.length > 0 ? event.files : extractHtmlDataImageFiles(event.html);
    if (pastedImages.length > 0) {
      void uploadImages(pastedImages);
    }
    if (event.uris.length > 0) {
      void readPastedChatFiles([...event.uris], 4, 24 * 1024 * 1024)
        .then(async (picked) => {
          for (const f of picked) {
            await uploadHerdrAttachment({
              name: f.name,
              bytes: decodeBase64(f.data),
              mimeType: "application/octet-stream",
            });
          }
        })
        .catch(() => notify("error", "读取粘贴文件失败"));
    }
  };

  const activeCatalogDefaultPerm = computed(() => {
    const cat = herdrModels();
    if (!cat || cat.paneId !== props.paneId()) return "";
    return cat.defaultPermissionMode ?? "";
  });

  const permState = computed(() =>
    resolvePermissionChipState({
      agent: props.agentKey(),
      readOnly: props.readOnly(),
      settingsMode: props.settingsPermissionMode(),
      paneMode: props.panePermissionMode(),
      defaultMode: activeCatalogDefaultPerm(),
    })
  );

  const permTintClass = computed(() => {
    const m = permState().mode;
    if (m === "auto") return "text-feedback-info";
    if (m === "bypass" || m === "bypassPermissions" || m === "yolo") return "text-feedback-warning";
    return "text-muted-foreground";
  });

  const permIconColor = computed(() => {
    const m = permState().mode;
    if (m === "auto") return token("feedback-info");
    if (m === "bypass" || m === "bypassPermissions" || m === "yolo") return token("feedback-warning");
    return token("muted-foreground");
  });

  const modelRows = computed(() =>
    groupAndFilterModelOptions(
      props.controls().modelOptions,
      modelSearch(),
      props.controls().checkedModelId,
      formatModelDisplayName
    )
  );

  const showContextChip = computed(() => props.contextTokens() > 0 || props.controls().canCompact);

  const agentName = computed(() => props.controls().agentName);
  const busy = computed(() => props.isWorking());

  return (
    <View class="px-6 pb-4 pt-1.5">
      <If when={!!popup()}>
        {() => (
          <Overlay
            anchor={cardRef()}
            placement="top"
            align="start"
            offset={8}
            margin={12}
            onPressOutside={dismissPopup}
            onCancel={dismissPopup}
            class="w-[380px] rounded-row border border-edge bg-popover shadow-popover"
          >
            <View testID="herdr-slash-popover" class="w-full overflow-hidden rounded-row">
              <View class="flex-row items-center justify-between border-b border-divider px-3 py-1.5">
                <Text class="text-[11px] font-medium text-muted-foreground">
                  {popup()!.title}
                </Text>
                <Text class="text-[10.5px] text-faint-foreground">
                  ↑↓ 选择 · Tab/Enter 插入 · Esc 关闭
                </Text>
              </View>
              <Scroll class="max-h-[248px]" contentClass="gap-0.5 p-1">
                <Each of={popup()!.items} key={(item: HerdrSlashCommandItem) => `${popup()!.sigil}${item.name}`}>
                  {(item, idx) => {
                    const isActive = () => idx() === activePopupIdx();
                    const badge = () => commandSourceLabel(item().source);
                    return (
                      <Pressable
                        onPress={() => pickPopupItem(item())}
                        accessibilityLabel={`${popup()!.sigil}${item().name}`}
                        testID={`herdr-slash-item-${item().name}`}
                        class={`w-full flex-row items-center gap-2.5 rounded-control px-2.5 py-1.5 ${
                          isActive() ? "bg-chip" : "hover:bg-secondary/80 active:bg-chip"
                        }`}
                      >
                        <Icon
                          name={popup()!.sigil === "@" ? "atSign" : popup()!.sigil === "$" ? "skill" : "terminalPrompt"}
                          size={13}
                          color={token("muted-foreground")}
                          strokeWidth={1.8}
                        />
                        <View class="min-w-0 flex-1 gap-0.5">
                          <View class="flex-row items-center gap-1.5">
                            <Text class="shrink-0 text-label font-medium text-popover-foreground">
                              {`${popup()!.sigil}${item().name}`}
                            </Text>
                            <If when={!!item().hint}>
                              <Text class="min-w-0 shrink line-clamp-1 text-[11px] text-faint-foreground">
                                {item().hint ?? ""}
                              </Text>
                            </If>
                            <If when={!!badge()}>
                              <View class="shrink-0 rounded-full bg-secondary px-1.5 py-[1px]">
                                <Text class="text-[10px] text-muted-foreground">{badge()}</Text>
                              </View>
                            </If>
                          </View>
                          <If when={!!item().description}>
                            <Text class="line-clamp-1 text-caption text-muted-foreground">
                              {item().description}
                            </Text>
                          </If>
                        </View>
                      </Pressable>
                    );
                  }}
                </Each>
              </Scroll>
            </View>
          </Overlay>
        )}
      </If>

      <View
        ref={(node) => cardRef.set(node)}
        testID="herdr-composer-card"
        class="w-full max-w-[780px] self-center rounded-[16px] border border-input bg-card shadow-composer"
      >
        <If when={!!herdrReplyQuote()}>
          <HerdrQuoteCard />
        </If>

        <If when={herdrAttachments().length > 0 || herdrFileRefs().length > 0}>
          <View class="flex-row flex-wrap gap-1.5 px-3.5 pt-2.5">
            <Each of={herdrFileRefs()} key={(ref: HerdrFileReference) => ref.id}>
              {(ref, idx) => (
                <HerdrComposerChip
                  refIndex={idx()}
                  label={ref().label}
                  path={ref().path}
                  remove={() => herdrFileRefs.update((refs) => refs.filter((item) => item.id !== ref().id))}
                />
              )}
            </Each>
            <Each of={herdrAttachments()} key={(a: HerdrUploadAttachment) => a.id}>
              {(att) => (
                <HerdrComposerChip
                  label={att().name}
                  uploading={att().uploading}
                  remove={() => removeHerdrAttachment(att().id)}
                />
              )}
            </Each>
          </View>
        </If>

        <If when={Boolean(herdrPendingEditResend() && herdrPendingEditResend()!.paneId === props.paneId())}>
          <View
            testID="herdr-edit-resend-banner"
            class="flex-row items-center justify-between gap-2 border-b border-divider bg-secondary/50 px-3.5 py-1.5"
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <Icon name="rotateCcw" size={12} color={token("feedback-info")} />
              <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-foreground">
                正在编辑历史消息 · 发送后将回退到此节点重新执行
              </Text>
            </View>
            <Pressable
              onPress={() => cancelEditHerdrMessage()}
              accessibilityLabel="取消编辑重发"
              testID="herdr-edit-resend-cancel"
              class="rounded-control px-1.5 py-0.5 hover:bg-chip"
            >
              <Text class="text-[11px] text-muted-foreground">取消</Text>
            </Pressable>
          </View>
        </If>

        <Input
          ref={(node) => {
            inputNode = node;
          }}
          multiline
          submitBehavior="submit"
          value={draft()}
          onChange={({ value }) => setDraft(value)}
          onSubmit={() => void submit()}
          onPaste={handlePaste}
          placeholder={
            props.paneId()
              ? `给 ${agentName()} 发消息（输入 / 唤起命令）`
              : "输入消息（输入 / 唤起命令）"
          }
          accessibilityLabel={`给 ${agentName()} 发消息`}
          testID="herdr-composer-input"
          class="min-h-[46px] max-h-40 w-full px-4 pb-1 pt-3 text-body leading-[1.55] text-foreground placeholder:text-faint-foreground"
        />

        <View class="flex-row items-center justify-between gap-2 px-2.5 pb-2 pt-1">
          <View class="min-w-0 flex-1 flex-row items-center gap-0.5">
            <Popover
              open={attachOpen()}
              onOpenChange={({ open }) => {
                if (open) {
                  manualSlashOpen.set(false);
                  modelOpen.set(false);
                  effortOpen.set(false);
                  permOpen.set(false);
                }
                attachOpen.set(open);
              }}
              onPosition={({ placement }) => attachPlacement.set(placement)}
              placement="top"
              align="start"
              offset={6}
              margin={10}
              popupClass="w-[152px] gap-0.5 rounded-row border border-edge bg-popover p-1 shadow-popover"
              popupStyle={popoverAnchorStyle(attachPlacement(), "start", MOTION_MS.desktop.popover)}
              popupStartingStyle={popoverEdgeStyle(attachPlacement())}
              popupEndingStyle={popoverEdgeStyle(attachPlacement())}
              trigger={
                <View
                  role="button"
                  accessibilityLabel="添加附件"
                  tooltip="添加图片或文件（支持直接粘贴）"
                  testID="herdr-composer-attach"
                  class={`size-7 shrink-0 cursor-pointer select-none items-center justify-center rounded-full hover:bg-secondary active:bg-chip ${
                    attachOpen() ? "bg-secondary" : ""
                  }`}
                >
                  <Icon name="paperclip" size={14} color={token("muted-foreground")} strokeWidth={1.7} />
                </View>
              }
            >
              <If when={attachOpen()}>
                <View testID="herdr-attach-popover" class="gap-0.5">
                  <Pressable
                    onPress={pickImages}
                    accessibilityLabel="添加图片"
                    testID="herdr-attach-image"
                    class="h-8 flex-row items-center gap-2 rounded-control px-2.5 hover:bg-chip active:bg-muted"
                  >
                    <Icon name="image" size={13} color={token("muted-foreground")} strokeWidth={1.7} />
                    <Text class="text-label text-popover-foreground">添加图片</Text>
                  </Pressable>
                  <Pressable
                    onPress={pickFiles}
                    accessibilityLabel="添加文件"
                    testID="herdr-attach-file"
                    class="h-8 flex-row items-center gap-2 rounded-control px-2.5 hover:bg-chip active:bg-muted"
                  >
                    <Icon name="file" size={13} color={token("muted-foreground")} strokeWidth={1.7} />
                    <Text class="text-label text-popover-foreground">添加文件</Text>
                  </Pressable>
                </View>
              </If>
            </Popover>

            <Pressable
              onPress={() => {
                const next = !manualSlashOpen();
                if (next) closeAllToolPopovers();
                manualSlashOpen.set(next);
                dismissedAt.set(null);
                activePopupIdx.set(0);
              }}
              accessibilityLabel="斜杠命令"
              tooltip="斜杠命令（输入 / 也可唤起）"
              testID="herdr-composer-commands"
              class={`size-7 shrink-0 items-center justify-center rounded-full hover:bg-secondary active:bg-chip ${
                popup() ? "bg-secondary" : ""
              }`}
            >
              <Text class="text-[13px] font-semibold text-muted-foreground">/</Text>
            </Pressable>

            <If when={props.controls().showModel}>
              <If
                when={props.controls().canSwitchModel}
                else={
                  <View
                    accessibilityLabel={`当前模型 ${props.controls().modelLabel}`}
                    tooltip={`${agentName()} 当前模型：${props.controls().currentModelId || props.controls().modelLabel}（该智能体不支持在对话中切换模型）`}
                    testID="herdr-composer-model"
                    class="h-7 shrink flex-row items-center gap-1 rounded-full px-2"
                  >
                    <Text class="line-clamp-1 text-caption text-muted-foreground">
                      {props.controls().modelLabel}
                    </Text>
                  </View>
                }
              >
                <Popover
                  open={!busy() && modelOpen()}
                  onOpenChange={({ open }) => {
                    if (busy()) return;
                    if (open) {
                      manualSlashOpen.set(false);
                      attachOpen.set(false);
                      effortOpen.set(false);
                      permOpen.set(false);
                    } else {
                      modelSearch.set("");
                    }
                    modelOpen.set(open);
                  }}
                  onPosition={({ placement }) => modelPlacement.set(placement)}
                  placement="top"
                  align="start"
                  offset={6}
                  margin={10}
                  popupClass="w-[320px] gap-1 rounded-row border border-edge bg-popover p-1.5 shadow-popover"
                  popupStyle={popoverAnchorStyle(modelPlacement(), "start", MOTION_MS.desktop.popover)}
                  popupStartingStyle={popoverEdgeStyle(modelPlacement())}
                  popupEndingStyle={popoverEdgeStyle(modelPlacement())}
                  trigger={
                    <View
                      role="button"
                      accessibilityLabel="切换模型"
                      tooltip={
                        busy()
                          ? `${agentName()} 正在处理，完成后可切换模型`
                          : props.controls().currentModelId
                            ? `当前模型：${props.controls().currentModelId}（点击切换）`
                            : "点击选择模型"
                      }
                      testID="herdr-composer-model"
                      class={`h-7 shrink flex-row items-center gap-1 rounded-full px-2 select-none ${
                        busy()
                          ? "opacity-60"
                          : `cursor-pointer hover:bg-secondary active:bg-chip ${modelOpen() ? "bg-secondary" : ""}`
                      }`}
                    >
                      <Text class="max-w-[180px] line-clamp-1 text-caption text-muted-foreground">
                        {props.controls().modelLabel || (props.controls().loadingModels ? "加载模型…" : "模型")}
                      </Text>
                      <Icon name="chevronDown" size={10} color={token("faint-foreground")} />
                    </View>
                  }
                >
                  <If when={modelOpen()}>
                    <View testID="herdr-model-popover" class="gap-1">
                      <View class="flex-row items-center gap-1.5 rounded-control border border-edge bg-card px-2.5">
                        <Icon name="search" size={12} color={token("faint-foreground")} />
                        <If when={Boolean(herdrPendingEditResend() && herdrPendingEditResend()!.paneId === props.paneId())}>
          <View
            testID="herdr-edit-resend-banner"
            class="flex-row items-center justify-between gap-2 border-b border-divider bg-secondary/50 px-3.5 py-1.5"
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <Icon name="rotateCcw" size={12} color={token("feedback-info")} />
              <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-foreground">
                正在编辑历史消息 · 发送后将回退到此节点重新执行
              </Text>
            </View>
            <Pressable
              onPress={() => cancelEditHerdrMessage()}
              accessibilityLabel="取消编辑重发"
              testID="herdr-edit-resend-cancel"
              class="rounded-control px-1.5 py-0.5 hover:bg-chip"
            >
              <Text class="text-[11px] text-muted-foreground">取消</Text>
            </Pressable>
          </View>
        </If>

        <Input
                          value={modelSearch()}
                          onChange={({ value }) => modelSearch.set(value)}
                          placeholder="搜索或输入模型 ID…"
                          accessibilityLabel="搜索模型"
                          testID="herdr-model-search"
                          class="h-7 min-w-0 flex-1 text-caption text-foreground placeholder:text-faint-foreground"
                        />
                        <If when={!!modelSearch()}>
                          <Pressable
                            onPress={() => modelSearch.set("")}
                            accessibilityLabel="清空模型搜索"
                            class="size-4 items-center justify-center rounded-full hover:bg-secondary"
                          >
                            <Icon name="close" size={10} color={token("muted-foreground")} />
                          </Pressable>
                        </If>
                      </View>

                      <If when={props.controls().loadingModels && modelRows().rows.length === 0}>
                        <Text class="px-2.5 py-3 text-center text-caption text-muted-foreground">
                          正在加载可用模型列表…
                        </Text>
                      </If>

                      <If when={!props.controls().loadingModels && modelRows().rows.length === 0}>
                        <Text class="px-2.5 py-3 text-center text-caption text-muted-foreground">
                          暂无预设模型，可在上方输入模型 ID 直接切换
                        </Text>
                      </If>

                      <If when={modelRows().rows.length > 0}>
                        <Scroll class="max-h-[240px]" contentClass="gap-0.5">
                          <Each of={modelRows().rows} key={(row: HerdrModelPickerRow) => row.key}>
                            {(row) => (
                              <If
                                when={row().kind === "header"}
                                else={
                                  <Pressable
                                    onPress={() => {
                                      const id = row().id;
                                      modelOpen.set(false);
                                      modelSearch.set("");
                                      if (id) void switchHerdrModel(id);
                                    }}
                                    accessibilityLabel={row().label}
                                    testID={`herdr-model-option-${row().id ?? row().key}`}
                                    class={`w-full flex-row items-center gap-2 rounded-control px-2 py-1.5 hover:bg-chip active:bg-muted ${
                                      row().checked ? "bg-secondary/80" : ""
                                    }`}
                                  >
                                    <View class="min-w-0 flex-1 gap-0.5">
                                      <Text class="line-clamp-1 text-label text-popover-foreground">
                                        {row().label}
                                      </Text>
                                      <If when={!!row().description}>
                                        <Text class="line-clamp-1 text-[11px] text-muted-foreground">
                                          {row().description ?? ""}
                                        </Text>
                                      </If>
                                    </View>
                                    <If when={row().checked === true}>
                                      <Icon name="check" size={12} color={token("foreground")} strokeWidth={2.2} />
                                    </If>
                                  </Pressable>
                                }
                              >
                                <Text class="px-2 pb-0.5 pt-1.5 text-[10.5px] font-medium text-faint-foreground">
                                  {row().label}
                                </Text>
                              </If>
                            )}
                          </Each>
                          <If when={modelRows().hiddenCount > 0}>
                            <Text class="px-2 py-1.5 text-center text-[11px] text-faint-foreground">
                              {`还有 ${modelRows().hiddenCount} 个模型，输入关键字筛选`}
                            </Text>
                          </If>
                        </Scroll>
                      </If>

                      <If when={props.controls().canCompact}>
                        <View class="border-t border-divider pt-1">
                          <Pressable
                            onPress={() => {
                              modelOpen.set(false);
                              modelSearch.set("");
                              void compactHerdrContext();
                            }}
                            accessibilityLabel="压缩上下文"
                            testID="herdr-model-action-compact"
                            class="h-7 flex-row items-center gap-2 rounded-control px-2 hover:bg-chip active:bg-muted"
                          >
                            <Icon name="layers" size={12} color={token("muted-foreground")} strokeWidth={1.7} />
                            <Text class="text-caption text-muted-foreground">压缩上下文 (/compact)</Text>
                          </Pressable>
                        </View>
                      </If>
                    </View>
                  </If>
                </Popover>
              </If>
            </If>

            <If when={props.controls().showEffort}>
              <If
                when={props.controls().canSwitchEffort}
                else={
                  <View
                    accessibilityLabel={`当前思考强度 ${props.controls().effortLabel}`}
                    tooltip={`${agentName()} 当前思考强度：${props.controls().effortLabel}`}
                    testID="herdr-composer-effort"
                    class="h-7 shrink-0 flex-row items-center gap-1.5 rounded-full px-2"
                  >
                    <EffortBars
                      levels={props.controls().effortOptions}
                      level={props.controls().currentEffort}
                      color={token("muted-foreground")}
                      mutedColor={token("edge")}
                    />
                    <Text class="text-caption text-muted-foreground">
                      {props.controls().effortLabel}
                    </Text>
                  </View>
                }
              >
                <Popover
                  open={!busy() && effortOpen()}
                  onOpenChange={({ open }) => {
                    if (busy()) return;
                    if (open) {
                      manualSlashOpen.set(false);
                      attachOpen.set(false);
                      modelOpen.set(false);
                      permOpen.set(false);
                    }
                    effortOpen.set(open);
                  }}
                  onPosition={({ placement }) => effortPlacement.set(placement)}
                  placement="top"
                  align="start"
                  offset={6}
                  margin={10}
                  popupClass="w-[196px] gap-0.5 rounded-row border border-edge bg-popover p-1 shadow-popover"
                  popupStyle={popoverAnchorStyle(effortPlacement(), "start", MOTION_MS.desktop.popover)}
                  popupStartingStyle={popoverEdgeStyle(effortPlacement())}
                  popupEndingStyle={popoverEdgeStyle(effortPlacement())}
                  trigger={
                    <View
                      role="button"
                      accessibilityLabel="切换思考强度"
                      tooltip={busy() ? `${agentName()} 正在处理，完成后可切换思考强度` : "点击切换思考强度"}
                      testID="herdr-composer-effort"
                      class={`h-7 shrink-0 flex-row items-center gap-1.5 rounded-full px-2 select-none ${
                        busy()
                          ? "opacity-60"
                          : `cursor-pointer hover:bg-secondary active:bg-chip ${effortOpen() ? "bg-secondary" : ""}`
                      }`}
                    >
                      <EffortBars
                        levels={props.controls().effortOptions}
                        level={props.controls().currentEffort}
                        color={token("muted-foreground")}
                        mutedColor={token("edge")}
                      />
                      <Text class="text-caption text-muted-foreground">
                        {props.controls().effortLabel || "默认"}
                      </Text>
                      <Icon name="chevronDown" size={10} color={token("faint-foreground")} />
                    </View>
                  }
                >
                  <If when={effortOpen()}>
                    <View testID="herdr-effort-popover" class="gap-0.5">
                      <Text class="px-2 pb-1 pt-0.5 text-[11px] font-medium text-muted-foreground">
                        思考强度
                      </Text>
                      <Each of={props.controls().effortOptions} key={(lv: string) => lv}>
                        {(lv) => {
                          const selected = () => props.controls().currentEffort === lv().toLowerCase();
                          return (
                            <Pressable
                              onPress={() => {
                                effortOpen.set(false);
                                void switchHerdrEffort(lv());
                              }}
                              accessibilityLabel={`思考强度 ${formatEffortLabel(lv())}`}
                              testID={`herdr-effort-option-${lv()}`}
                              class={`h-8 flex-row items-center gap-2 rounded-control px-2 hover:bg-chip active:bg-muted ${
                                selected() ? "bg-secondary/80" : ""
                              }`}
                            >
                              <EffortBars
                                levels={props.controls().effortOptions}
                                level={lv()}
                                color={token("foreground")}
                                mutedColor={token("edge")}
                              />
                              <Text class="min-w-0 flex-1 text-label text-popover-foreground">
                                {formatEffortLabel(lv())}
                              </Text>
                              <Text class="text-[11px] text-faint-foreground">{lv()}</Text>
                              <If when={selected()}>
                                <Icon name="check" size={12} color={token("foreground")} strokeWidth={2.2} />
                              </If>
                            </Pressable>
                          );
                        }}
                      </Each>
                    </View>
                  </If>
                </Popover>
              </If>
            </If>

            <If when={permState().visible}>
              <If
                when={permState().canSwitch}
                else={
                  <View
                    accessibilityLabel={`权限模式 ${formatPermissionLabel(permState().mode)}`}
                    testID="herdr-composer-permission"
                    class="h-7 shrink-0 flex-row items-center gap-1 rounded-full px-2"
                  >
                    <Icon name="shield" size={12} color={permIconColor()} strokeWidth={1.8} />
                    <Text class={`text-caption font-medium ${permTintClass()}`}>
                      {formatPermissionLabel(permState().mode)}
                    </Text>
                  </View>
                }
              >
                <Popover
                  open={permOpen()}
                  onOpenChange={({ open }) => {
                    if (open) {
                      manualSlashOpen.set(false);
                      attachOpen.set(false);
                      modelOpen.set(false);
                      effortOpen.set(false);
                    }
                    permOpen.set(open);
                  }}
                  onPosition={({ placement }) => permPlacement.set(placement)}
                  placement="top"
                  align="start"
                  offset={6}
                  margin={10}
                  popupClass="w-[244px] gap-0.5 rounded-row border border-edge bg-popover p-1.5 shadow-popover"
                  popupStyle={popoverAnchorStyle(permPlacement(), "start", MOTION_MS.desktop.popover)}
                  popupStartingStyle={popoverEdgeStyle(permPlacement())}
                  popupEndingStyle={popoverEdgeStyle(permPlacement())}
                  trigger={
                    <View
                      role="button"
                      accessibilityLabel="切换权限模式"
                      tooltip="点击切换权限模式（切换时会重启当前会话进程以生效）"
                      testID="herdr-composer-permission"
                      class={`h-7 shrink-0 cursor-pointer select-none flex-row items-center gap-1 rounded-full px-2 hover:bg-secondary active:bg-chip ${
                        permOpen() ? "bg-secondary" : ""
                      }`}
                    >
                      <Icon name="shield" size={12} color={permIconColor()} strokeWidth={1.8} />
                      <Text class={`text-caption font-medium ${permTintClass()}`}>
                        {formatPermissionLabel(permState().mode)}
                      </Text>
                      <Icon name="chevronDown" size={10} color={token("faint-foreground")} />
                    </View>
                  }
                >
                  <If when={permOpen()}>
                    <View testID="herdr-permission-popover" class="gap-1">
                      <Text class="px-2 pt-0.5 text-[11px] font-medium text-muted-foreground">
                        权限模式
                      </Text>
                      <Pressable
                        onPress={() => {
                          permOpen.set(false);
                          void setHerdrPermissionMode("ask");
                        }}
                        accessibilityLabel="询问模式"
                        testID="herdr-permission-option-ask"
                        class={`flex-row items-start gap-2 rounded-control px-2 py-1.5 hover:bg-chip active:bg-muted ${
                          permState().mode === "ask" || permState().mode === "default" ? "bg-secondary/80" : ""
                        }`}
                      >
                        <View class="pt-0.5">
                          <Icon name="shield" size={13} color={token("muted-foreground")} strokeWidth={1.8} />
                        </View>
                        <View class="min-w-0 flex-1 gap-0.5">
                          <Text class="text-label font-medium text-popover-foreground">询问模式</Text>
                          <Text class="text-[11px] leading-snug text-muted-foreground">
                            执行敏感命令或写入前等待你确认
                          </Text>
                        </View>
                        <If when={permState().mode === "ask" || permState().mode === "default"}>
                          <View class="pt-0.5">
                            <Icon name="check" size={12} color={token("foreground")} strokeWidth={2.2} />
                          </View>
                        </If>
                      </Pressable>

                      <Pressable
                        onPress={() => {
                          permOpen.set(false);
                          void setHerdrPermissionMode("bypass");
                        }}
                        accessibilityLabel="跳过确认"
                        testID="herdr-permission-option-bypass"
                        class={`flex-row items-start gap-2 rounded-control px-2 py-1.5 hover:bg-chip active:bg-muted ${
                          permState().mode === "bypass" || permState().mode === "bypassPermissions" || permState().mode === "yolo"
                            ? "bg-secondary/80"
                            : ""
                        }`}
                      >
                        <View class="pt-0.5">
                          <Icon name="shield" size={13} color={token("feedback-warning")} strokeWidth={1.8} />
                        </View>
                        <View class="min-w-0 flex-1 gap-0.5">
                          <Text class="text-label font-medium text-popover-foreground">跳过确认</Text>
                          <Text class="text-[11px] leading-snug text-muted-foreground">
                            自动放行工具执行，无需逐步确认
                          </Text>
                        </View>
                        <If
                          when={
                            permState().mode === "bypass" ||
                            permState().mode === "bypassPermissions" ||
                            permState().mode === "yolo"
                          }
                        >
                          <View class="pt-0.5">
                            <Icon name="check" size={12} color={token("foreground")} strokeWidth={2.2} />
                          </View>
                        </If>
                      </Pressable>
                    </View>
                  </If>
                </Popover>
              </If>
            </If>
          </View>

          <View class="shrink-0 flex-row items-center gap-1.5">
            <If when={showContextChip()}>
              <Pressable
                disabled={busy() || !props.controls().canCompact}
                onPress={() => void compactHerdrContext()}
                accessibilityLabel="压缩上下文"
                tooltip={
                  props.contextTokens() > 0
                    ? `当前上下文：${props.contextTokens().toLocaleString()} tokens（点击发送 /compact 压缩）`
                    : "压缩当前会话上下文 (/compact)"
                }
                testID="herdr-composer-context"
                class="h-7 flex-row items-center gap-1 rounded-full px-2 hover:bg-secondary active:bg-chip disabled:opacity-60"
              >
                <Icon name="layers" size={11} color={token("faint-foreground")} strokeWidth={1.7} />
                <If when={props.contextTokens() > 0}>
                  <Text class="text-caption text-faint-foreground">
                    {formatCompactTokens(props.contextTokens())}
                  </Text>
                </If>
              </Pressable>
            </If>

            <If when={busy()}>
              <Pressable
                onPress={() => void interruptHerdrPane()}
                accessibilityLabel="停止当前任务"
                tooltip="发送中断 (Ctrl+C)"
                testID="herdr-composer-stop"
                class="size-7 items-center justify-center rounded-full bg-feedback-error-bg hover:opacity-85"
              >
                <Icon name="stop" size={11} color={token("feedback-error")} filled />
              </Pressable>
            </If>

            <Pressable
              disabled={!canSend()}
              onPress={() => void submit()}
              accessibilityLabel="发送消息"
              tooltip={herdrSending() ? "发送中…" : "发送 (Enter)"}
              testID="herdr-composer-send"
              class={`size-7 items-center justify-center rounded-full ${
                canSend()
                  ? "bg-primary hover:opacity-90 active:opacity-80"
                  : "bg-secondary"
              }`}
            >
              <Icon
                name="arrowUp"
                size={13}
                color={canSend() ? token("primary-foreground") : token("faint-foreground")}
                strokeWidth={2.3}
              />
            </Pressable>
          </View>
        </View>
      </View>
    </View>
  );
}
