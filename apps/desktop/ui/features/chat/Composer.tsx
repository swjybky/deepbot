import { batch, cleanup, computed, effect, Image, keymap, Overlay, Picker, reduceMotion, Scroll, signal, Text, token, untracked, View, type InputRef, type ViewRef } from "nsh";
import { Tooltip } from "nsh/base";
import { Menu } from "nsh/desktop";
import { CHAT_FILE_BYTES, CHAT_FILE_LIMIT, CHAT_IMAGE_BYTES, CHAT_IMAGE_LIMIT, CHAT_IMAGE_PIXELS, CHAT_IMAGE_TOTAL_BYTES, type ChatImageUpload } from "../../../../../packages/agent/src/protocol";
import { errorMessage } from "../../../../../packages/agent/src/wire-values";
import { Button, Icon, IconButton, MessageInput, Pressable, PulsingDots } from "../../components";
import { pickChatFiles, readPastedChatFiles } from "../../services/chat-file-picker";
import { accentColor, currentBot, currentMessages, currentRuntimeBot } from "../../state/bots";
import { readImageSize } from "../../state/chat-images";
import { isPetActive } from "../../state/desktop-pet";
import { notify } from "../../state/feedback";
import { stageMessageSend, type PendingSendFile } from "../../state/pending-sends";
import { canSend, replyTarget, runtime } from "../../state/runtime";
import { joinTranscript } from "../../../../shared/voice-config";
import { clearComposerReturnToHidden, composerDraftAppend, composerFocusRequest, modal, requestChatScrollToBottom } from "../../state/ui";
import { markCurrentBotRead, markRead } from "../../state/unread";
import { hideDesktopMainWindow } from "../../services/desktop-pet";
import { extractHtmlDataImageFiles, sniffSupportedImageMime, type InputImageFile } from "./pasted-images";
import { ChatFileRow } from "./ChatFileRow";
import {
  applySlashSkillSelection,
  computeCursorAfterEdit,
  parseSlashSkillTrigger,
  resolveBotEnabledSkills,
  resolveSlashSkillPopup,
  type SlashSkillItem,
} from "./composer-slash-skills";
import {
  cancelComposerVoiceSession,
  COMPOSER_VOICE_WAVE_BARS,
  composerVoiceElapsedMs,
  composerVoiceLevels,
  composerVoicePhase,
  composerVoiceTargetBotId,
  formatVoiceDuration,
  toggleComposerVoice,
} from "./composer-voice";

type DraftImage = ChatImageUpload & { key: number; id: string; mimeType: string; size: number; src: string };
const addAttachmentLabel = "添加附件";
const voiceInputLabel = "语音输入";
const voiceStopLabel = "停止录音并识别";
const waveBarIndexes = Array.from({ length: COMPOSER_VOICE_WAVE_BARS }, (_, i) => i);
const idleWaveHeights = [3, 5, 7, 5, 3] as const;

function waveBarHeight(index: number, level: number, elapsedMs: number, reduced: boolean): number {
  if (level > 0.02) {
    return Math.round(4 + Math.min(1, level) * 10);
  }
  if (reduced) return idleWaveHeights[index] ?? 4;
  const phase = Math.floor(elapsedMs / 180);
  return idleWaveHeights[(index + phase) % idleWaveHeights.length] ?? 4;
}

async function loadImage(file: InputImageFile, key: number): Promise<DraftImage> {
  if (file.size > CHAT_IMAGE_BYTES) throw new Error("单张图片不能超过 6 MiB，请缩小后重试");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength > CHAT_IMAGE_BYTES) throw new Error("单张图片不能超过 6 MiB，请缩小后重试");
  const mimeType = sniffSupportedImageMime(bytes);
  if (!mimeType) throw new Error("当前附件仅支持 PNG、JPEG、WebP 图片");
  let data: string;
  if (typeof Buffer !== "undefined") {
    data = Buffer.from(bytes).toString("base64");
  } else {
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
    }
    data = btoa(chunks.join(""));
  }
  const src = `data:${mimeType};base64,${data}`;
  const size = await readImageSize(src).catch(() => { throw new Error("无法显示此图片，请重新截图或选择其他图片"); });
  if (size.width * size.height > CHAT_IMAGE_PIXELS) throw new Error("图片像素过多，请裁剪或缩小后重试");
  return { key, id: `local-img-${key}`, name: file.name || "截图", mimeType, size: bytes.byteLength, data, src };
}

/** IM input stays usable while any foreground or background task is running. */
export function Composer() {
  const drafts = signal<Record<string, string>>({});
  const imageDrafts = signal<Record<string, readonly DraftImage[]>>({});
  const fileDrafts = signal<Record<string, readonly PendingSendFile[]>>({});
  const importing = signal<Record<string, symbol>>({});
  const composerCardRef = signal<ViewRef | null>(null);
  const draftSelection = signal<{ start: number; end: number } | null>(null);
  const dismissedSlashStart = signal<number | null>(null);
  const activeSkillIndex = signal(0);
  let inputNode: InputRef | null = null;
  let lastFocusSeq = 0;
  let lastDraftAppendSeq = untracked(composerDraftAppend).seq;
  let previousGuests = new Set<string>();
  effect(() => {
    const guests = new Set(runtime().bots.filter(bot => bot.share?.role === "guest").map(bot => bot.id));
    const removed = [...previousGuests].filter(id => !guests.has(id));
    previousGuests = guests;
    if (!removed.length) return;
    untracked(() => {
      const keep = <T,>(items: Record<string, T>) => Object.fromEntries(Object.entries(items).filter(([id]) => !removed.includes(id)));
      drafts.set(keep(drafts()));
      imageDrafts.set(keep(imageDrafts()));
      fileDrafts.set(keep(fileDrafts()));
      importing.set(keep(importing()));
    });
  });
  let attachmentKey = 0;
  const draft = () => drafts()[currentBot().id] ?? "";
  const images = () => imageDrafts()[currentBot().id] ?? [];
  const hasImages = computed(() => images().length > 0);
  const files = () => fileDrafts()[currentBot().id] ?? [];
  const hasFiles = computed(() => files().length > 0);
  const hasAttachments = computed(() => hasImages() || hasFiles());
  const actionRow = () => hasAttachments() ? 2 : 1;
  const setDraft = (text: string) => drafts.set({ ...drafts(), [currentBot().id]: text });
  const handleDraftChange = (text: string) => {
    markCurrentBotRead();
    const prev = untracked(draft);
    const nextCursor = computeCursorAfterEdit(prev, text);
    batch(() => {
      setDraft(text);
      draftSelection.set({ start: nextCursor, end: nextCursor });
    });
  };
  const setImages = (id: string, list: readonly DraftImage[]) => imageDrafts.set({ ...imageDrafts(), [id]: list });
  const setFiles = (id: string, list: readonly PendingSendFile[]) => fileDrafts.set({ ...fileDrafts(), [id]: list });
  const reply = () => replyTarget()?.threadId === currentBot().threadId ? replyTarget() : null;
  const hasReply = computed(() => !!reply());
  const readOnlyReason = () => currentBot().readOnlyReason;
  const isBusy = () => !!importing()[currentBot().id];
  const voicePhase = computed(() => composerVoicePhase());
  const voiceActive = computed(() => voicePhase() !== "idle");
  const voiceRecognizing = computed(() => voicePhase() === "recognizing");
  const voiceRecording = computed(() => voicePhase() === "starting" || voicePhase() === "recording");
  const voiceDisabled = () => Boolean(readOnlyReason()) || isBusy() || !currentBot().threadId;
  const sendable = () => canSend() && !readOnlyReason() && !isBusy() && !voiceActive() && (!!draft().trim() || hasAttachments());

  const enabledSkills = computed(() =>
    resolveBotEnabledSkills(currentRuntimeBot()?.skillIds, runtime().skills),
  );
  const slashDisabled = computed(() =>
    Boolean(readOnlyReason()) || voiceActive() || modal() !== null || !currentBot().threadId,
  );
  const slashCursor = computed(() => {
    const sel = draftSelection();
    if (sel === null) return draft().length;
    return sel.start === sel.end ? Math.min(sel.start, draft().length) : -1;
  });
  const slashPopup = computed(() =>
    resolveSlashSkillPopup({
      draft: draft(),
      cursor: slashCursor(),
      skills: enabledSkills(),
      dismissedStart: dismissedSlashStart(),
      disabled: slashDisabled() || slashCursor() < 0,
    }),
  );
  const slashPopupOpen = computed(() => Boolean(slashPopup()));

  const dismissSlashPopup = () => {
    const current = untracked(slashPopup);
    if (current) dismissedSlashStart.set(current.trigger.start);
  };

  const pickSlashSkill = (skill: SlashSkillItem) => {
    const current = untracked(slashPopup);
    if (!current) return;
    const next = applySlashSkillSelection(untracked(draft), current.trigger, skill);
    batch(() => {
      dismissedSlashStart.set(null);
      activeSkillIndex.set(0);
      setDraft(next.text);
      draftSelection.set({ start: next.cursor, end: next.cursor });
    });
    inputNode?.focus();
    inputNode?.setSelection(next.cursor);
    queueMicrotask(() => {
      inputNode?.focus();
      inputNode?.setSelection(next.cursor);
    });
  };

  let lastVoiceBotId = untracked(() => currentBot().id);
  effect(() => {
    const nextBotId = currentBot().id;
    if (lastVoiceBotId && nextBotId !== lastVoiceBotId) {
      const activePhase = untracked(composerVoicePhase);
      if ((activePhase === "starting" || activePhase === "recording") && untracked(composerVoiceTargetBotId) === lastVoiceBotId) {
        cancelComposerVoiceSession("已切换对话，已取消录音");
      }
      untracked(() => {
        draftSelection.set(null);
        dismissedSlashStart.set(null);
        activeSkillIndex.set(0);
      });
    }
    lastVoiceBotId = nextBotId;
  });

  effect(() => {
    const dismissed = dismissedSlashStart();
    if (dismissed === null) return;
    const cur = slashCursor();
    const trigger = cur < 0 ? null : parseSlashSkillTrigger(draft(), cur);
    if (!trigger || trigger.start !== dismissed) {
      dismissedSlashStart.set(null);
    }
  });

  let lastSlashQueryKey = "";
  effect(() => {
    const current = slashPopup();
    if (!current) {
      lastSlashQueryKey = "";
      activeSkillIndex.set(0);
      return;
    }
    const key = `${current.trigger.start}:${current.trigger.query}:${current.items.map((item) => item.id).join(",")}`;
    if (key !== lastSlashQueryKey) {
      lastSlashQueryKey = key;
      activeSkillIndex.set(0);
    } else if (activeSkillIndex() >= current.items.length) {
      activeSkillIndex.set(0);
    }
  });

  effect(() => {
    if (!slashPopupOpen()) return;
    const step = (delta: number) => {
      const len = untracked(slashPopup)?.items.length ?? 0;
      if (len <= 0) return;
      activeSkillIndex.set((untracked(activeSkillIndex) + delta + len) % len);
    };
    const confirm = () => {
      const current = untracked(slashPopup);
      const chosen = current?.items[untracked(activeSkillIndex)] ?? current?.items[0];
      if (chosen) pickSlashSkill(chosen);
    };
    const navOff = keymap.bind(
      {
        down: () => step(1),
        up: () => step(-1),
        "ctrl+n": () => step(1),
        "ctrl+p": () => step(-1),
      },
      { when: "always", repeat: true },
    );
    const actionOff = keymap.bind(
      {
        enter: confirm,
        tab: confirm,
        escape: dismissSlashPopup,
      },
      { when: "always" },
    );
    cleanup(() => {
      navOff();
      actionOff();
    });
  });

  effect(() => {
    if (!voiceRecording()) return;
    cleanup(keymap.bind("escape", () => {
      if (modal() !== null) return;
      cancelComposerVoiceSession("已取消录音");
    }, { when: "always" }));
  });

  cleanup(() => {
    const activePhase = untracked(composerVoicePhase);
    if (activePhase === "starting" || activePhase === "recording") {
      cancelComposerVoiceSession();
    }
  });

  const handleVoicePress = () => {
    markCurrentBotRead();
    const bot = currentBot();
    const disabledReason = readOnlyReason() ?? (!bot.threadId ? "当前对话暂不可输入" : undefined);
    void toggleComposerVoice(bot.id ? { id: bot.id, ...(disabledReason ? { disabledReason } : {}) } : undefined);
  };

  effect(() => {
    const req = composerDraftAppend();
    if (req.seq <= lastDraftAppendSeq || !req.botId || !req.text) return;
    lastDraftAppendSeq = req.seq;
    untracked(() => {
      const current = drafts()[req.botId] ?? "";
      drafts.set({ ...drafts(), [req.botId]: joinTranscript(current, req.text) });
      if (req.botId === currentBot().id) draftSelection.set(null);
    });
  });

  effect(() => {
    const req = composerFocusRequest();
    if (req.seq <= lastFocusSeq) return;
    lastFocusSeq = req.seq;
    inputNode?.focus();
    queueMicrotask(() => inputNode?.focus());
  });

  effect(() => {
    if (!composerFocusRequest().returnToHidden) return;
    cleanup(keymap.bind("escape", () => {
      if (modal() !== null || draft().trim() || hasAttachments() || !isPetActive()) return;
      clearComposerReturnToHidden();
      void hideDesktopMainWindow();
    }, { when: "always" }));
  });

  async function importAttachments(run: (id: string, active: () => boolean) => Promise<void>) {
    const id = currentBot().id;
    if (!id || importing()[id] || readOnlyReason()) return;
    const edit = Symbol();
    importing.set({ ...importing(), [id]: edit });
    const active = () => importing()[id] === edit;
    try {
      await run(id, active);
    } catch (error) {
      if (active()) notify("error", errorMessage(error, "无法添加附件"), "composer-attachment");
    } finally {
      if (active()) {
        const next = { ...importing() };
        delete next[id];
        importing.set(next);
      }
    }
  }

  async function appendImages(id: string, active: () => boolean, selected: readonly InputImageFile[]) {
    for (const file of selected) {
      if (!active()) return;
      const current = imageDrafts()[id] ?? [];
      if (current.length >= CHAT_IMAGE_LIMIT) throw new Error(`每条消息最多添加 ${CHAT_IMAGE_LIMIT} 张图片`);
      if (current.reduce((total, image) => total + image.size, file.size) > CHAT_IMAGE_TOTAL_BYTES)
        throw new Error("一条消息的图片合计不能超过 12 MiB");
      const image = await loadImage(file, ++attachmentKey);
      if (!active()) return;
      if (current.reduce((total, item) => total + item.size, image.size) > CHAT_IMAGE_TOTAL_BYTES)
        throw new Error("一条消息的图片合计不能超过 12 MiB");
      setImages(id, [...current, image]);
    }
  }

  async function appendFiles(id: string, active: () => boolean, getFiles: typeof pickChatFiles) {
    const previous = fileDrafts()[id] ?? [];
    const capacity = CHAT_FILE_BYTES - previous.reduce((total, file) => total + file.size, 0);
    const selected = await getFiles(CHAT_FILE_LIMIT - previous.length, capacity);
    if (selected.length && active()) setFiles(id, [...previous, ...selected.map(file => ({ ...file, id: `local-file-${++attachmentKey}` }))]);
  }

  function selectAttachments() {
    markCurrentBotRead();
    const id = currentBot().id;
    const items = [];
    if (files().length < CHAT_FILE_LIMIT) items.push({ label: "添加文件", onSelect: () => {
      if (currentBot().id === id) void importAttachments((id, active) => appendFiles(id, active, pickChatFiles));
    } });
    if (images().length < CHAT_IMAGE_LIMIT) items.push({ label: "添加图片", onSelect: () => {
      if (currentBot().id === id) void importAttachments(async (id, active) => {
        const selected = await Picker.pickImages({ multiple: true, limit: CHAT_IMAGE_LIMIT - images().length });
        await appendImages(id, active, selected.map(({ file }) => file));
      });
    } });
    void Menu.popup(items);
  }
  const send = () => {
    const bot = currentBot();
    if (!bot.threadId || !sendable()) return;
    markRead(bot.id);
    const threadId = bot.threadId;
    const target = reply();
    const text = draft().trim();
    const attachedImages = hasImages() ? images() : [];
    const attachedFiles = hasFiles() ? files() : [];
    const latestCreatedAt = untracked(currentMessages).reduce(
      (max, item) => Math.max(max, item.createdAt ?? 0),
      0,
    );
    batch(() => {
      setDraft("");
      draftSelection.set(null);
      dismissedSlashStart.set(null);
      activeSkillIndex.set(0);
      if (attachedImages.length) setImages(bot.id, []);
      if (attachedFiles.length) setFiles(bot.id, []);
      if (target) replyTarget.set(null);
      stageMessageSend({
        botId: bot.id,
        threadId,
        ...(bot.share?.role === "guest" ? { grantId: bot.share.grantId } : {}),
        text,
        ...(target?.messageId === undefined ? {} : { replyTo: target.messageId }),
        ...(target ? { replyText: target.text } : {}),
        ...(target?.workId === undefined ? {} : { workId: target.workId }),
        ...(attachedImages.length ? { images: attachedImages } : {}),
        ...(attachedFiles.length ? { files: attachedFiles } : {}),
        ...(latestCreatedAt > 0 ? { minCreatedAt: latestCreatedAt } : {}),
      });
      requestChatScrollToBottom();
    });
  };
  const handleSubmit = () => {
    const current = untracked(slashPopup);
    if (current && current.items.length > 0) {
      const chosen = current.items[untracked(activeSkillIndex)] ?? current.items[0];
      if (chosen) {
        pickSlashSkill(chosen);
        return;
      }
    }
    send();
  };
  return <View class="shrink-0 gap-2 px-6 pb-5 pt-2">
    <If when={slashPopupOpen()}>
      {() => (
        <Overlay
          anchor={composerCardRef()}
          placement="top"
          align="start"
          offset={8}
          margin={12}
          onPressOutside={dismissSlashPopup}
          onCancel={dismissSlashPopup}
          class="w-[400px] rounded-row border border-edge bg-popover shadow-popover"
        >
          <View testID="composer-slash-popover" class="w-full overflow-hidden rounded-row">
            <View class="flex-row items-center justify-between border-b border-divider px-3 py-1.5">
              <Text class="text-[11px] font-medium text-muted-foreground">
                {`可用技能 (${slashPopup()?.items.length ?? 0})`}
              </Text>
              <Text class="text-[10.5px] text-faint-foreground">
                ↑↓ 选择 · Enter 插入 · Esc 关闭
              </Text>
            </View>
            <Scroll testID="composer-slash-list" class="max-h-[248px]" contentClass="gap-0.5 p-1">
              <Each of={slashPopup()?.items ?? []} key={(item) => item.id}>
                {(item, idx) => {
                  const isActive = () => idx() === activeSkillIndex();
                  return (
                    <Pressable
                      onPress={() => pickSlashSkill(item())}
                      selected={isActive()}
                      accessibilityLabel={`/${item().name}`}
                      testID={`composer-slash-skill-${item().id}`}
                      class={`w-full flex-row items-center gap-2.5 rounded-control px-2.5 py-2 transition-colors duration-100 motion-reduce:transition-none ${
                        isActive() ? "bg-chip" : "hover:bg-secondary active:bg-chip"
                      }`}
                    >
                      <Icon
                        name="skill"
                        size={14}
                        color={isActive() ? accentColor() : token("muted-foreground")}
                        strokeWidth={1.8}
                      />
                      <View class="min-w-0 flex-1 gap-0.5">
                        <Text class="line-clamp-1 text-label font-medium text-popover-foreground">
                          {`/${item().name}`}
                        </Text>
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
    <If when={hasReply()}><View class="w-full max-w-[760px] flex-row items-center gap-2 self-center rounded-card border border-border bg-card px-3 py-2"><Text class="line-clamp-1 flex-1 text-caption text-muted-foreground">{`回复：${reply()?.text ?? ""}`}</Text><Button label="取消引用" variant="ghost" size="sm" onPress={() => replyTarget.set(null)} /></View></If>
    <View ref={(node) => composerCardRef.set(node)} class={`min-h-12 w-full max-w-[760px] self-center rounded-[24px] border border-input bg-card px-2 shadow-composer ${hasAttachments() ? "pt-2 pb-1" : "py-[3px]"}`}>
      <If when={hasImages()}><View class="w-full flex-row flex-wrap gap-2" testID="composer-images">
        <Each of={images()} key={(image) => image.key}>{(image) =>
          <View class="relative overflow-hidden rounded-control border border-edge bg-card">
            <Image src={image().src} class="size-14 object-contain" accessibilityLabel={image().name} />
            <View class="absolute right-0 top-0">
              <IconButton icon="close" label={`移除 ${image().name}`} variant="soft" testID="composer-remove-image" disabled={isBusy()} onPress={() => setImages(currentBot().id, images().filter(item => item.key !== image().key))} />
            </View>
          </View>
        }</Each>
      </View></If>
      <If when={hasFiles()}><View class="w-full min-w-0 flex-row flex-wrap gap-2" testID="composer-files">
        <Each of={files()} key={file => file.id}>{file => <ChatFileRow name={file().name} disabled={isBusy()}
          onRemove={() => setFiles(currentBot().id, files().filter(item => item.id !== file().id))} />}</Each>
      </View></If>
      <View class="grid w-full gap-x-2.5" style={{ gridTemplateColumns: "auto minmax(0, 1fr) auto" }}>
        <View class="h-10 justify-center self-end" style={{ gridColumn: 1, gridRow: actionRow() }} tooltip={
          <Tooltip class="rounded-control border border-edge bg-card px-2 py-1 shadow-popover">
            <Text class="text-caption text-foreground">{addAttachmentLabel}</Text>
          </Tooltip>
        }>
          <IconButton icon="plus" label={addAttachmentLabel} variant="soft" testID="composer-add-attachment"
            disabled={Boolean(readOnlyReason()) || isBusy() || voiceActive() || !currentBot().threadId || (images().length >= CHAT_IMAGE_LIMIT && files().length >= CHAT_FILE_LIMIT)}
            onPress={selectAttachments} />
        </View>
        <View class="min-w-0" style={{ gridColumn: hasAttachments() ? "1 / 4" : 2, gridRow: 1 }}>
          <MessageInput inputRef={(node) => { inputNode = node; }} value={draft()} onChange={handleDraftChange} onSubmit={handleSubmit} onFocus={markCurrentBotRead} onPressDown={markCurrentBotRead} onSelectionChange={(event) => {
            draftSelection.set({ start: event.start, end: event.end });
          }} onPaste={(event) => {
            if (readOnlyReason()) return;
            const pastedImages = event.files.length ? event.files : extractHtmlDataImageFiles(event.html);
            if (!pastedImages.length && !event.uris.length) return;
            void importAttachments(async (id, active) => {
              const imports = [];
              if (pastedImages.length) imports.push(appendImages(id, active, pastedImages));
              if (event.uris.length) imports.push(appendFiles(id, active, (count, bytes) =>
                readPastedChatFiles(event.uris, count, bytes)));
              const failed = (await Promise.allSettled(imports)).find(result => result.status === "rejected");
              if (failed) throw failed.reason;
            });
          }} placeholder={readOnlyReason() ? "当前仅可只读查看" : voiceActive() ? "正在识别..." : `给 ${currentBot().name} 发消息`} />
        </View>
        <View class="h-10 flex-row items-center gap-2 self-end" style={{ gridColumn: 3, gridRow: actionRow() }}>
          <If when={voiceActive()} else={
            <View tooltip={
              <Tooltip class="rounded-control border border-edge bg-card px-2 py-1 shadow-popover">
                <Text class="text-caption text-foreground">{voiceInputLabel}</Text>
              </Tooltip>
            }>
              <IconButton
                icon="mic"
                label={voiceInputLabel}
                variant="soft"
                testID="composer-voice"
                disabled={voiceDisabled()}
                onPress={handleVoicePress}
              />
            </View>
          }>
            <View tooltip={
              <Tooltip class="rounded-control border border-edge bg-card px-2 py-1 shadow-popover">
                <Text class="text-caption text-foreground">{voiceRecognizing() ? "正在识别语音" : voiceStopLabel}</Text>
              </Tooltip>
            }>
              <Pressable
                onPress={handleVoicePress}
                disabled={voiceRecognizing()}
                accessibilityLabel={voiceRecognizing() ? "正在识别语音" : voiceStopLabel}
                testID="composer-voice"
                class="h-8 flex-row items-center gap-2 rounded-full bg-chip px-3 hover:bg-nav-active active:bg-track disabled:opacity-70"
              >
                <If when={voiceRecognizing()} else={
                  <View testID="composer-voice-capsule" class="flex-row items-center gap-2">
                    <View class="size-2.5 shrink-0 rounded-[2px] bg-foreground" />
                    <Text testID="composer-voice-timer" class="min-w-[28px] text-center text-caption font-medium text-foreground">
                      {formatVoiceDuration(composerVoiceElapsedMs())}
                    </Text>
                    <View testID="composer-voice-wave" class="h-4 flex-row items-center gap-[3px]">
                      <Each of={waveBarIndexes} key={i => String(i)}>{i =>
                        <View
                          class="w-[3px] rounded-full bg-icon-foreground"
                          style={{
                            height: waveBarHeight(
                              i(),
                              composerVoiceLevels()[i()] ?? 0,
                              composerVoiceElapsedMs(),
                              reduceMotion(),
                            ),
                          }}
                        />
                      }</Each>
                    </View>
                  </View>
                }>
                  <View testID="composer-voice-capsule" class="flex-row items-center gap-2">
                    <PulsingDots color={token("icon-foreground")} testID="composer-voice-recognizing" />
                    <Text class="text-caption font-medium text-muted-foreground">识别中</Text>
                  </View>
                </If>
              </Pressable>
            </View>
          </If>
          <Button label="发送" variant="primary" size="sm" color={accentColor()} disabled={!sendable()} onPress={send} testID="composer-send" />
        </View>
      </View>
    </View>
  </View>;
}
