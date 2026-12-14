import { cleanup, computed, effect, Image, keymap, Picker, signal, Text, untracked, View, type InputRef } from "nsh";
import { Tooltip } from "nsh/base";
import { Menu } from "nsh/desktop";
import { CHAT_FILE_BYTES, CHAT_FILE_LIMIT, CHAT_IMAGE_BYTES, CHAT_IMAGE_LIMIT, CHAT_IMAGE_PIXELS, CHAT_IMAGE_TOTAL_BYTES, type ChatImageUpload } from "../../../../../packages/agent/src/protocol";
import { errorMessage } from "../../../../../packages/agent/src/wire-values";
import { Button, IconButton, MessageInput } from "../../components";
import { pickChatFiles, readPastedChatFiles } from "../../services/chat-file-picker";
import { accentColor, currentBot } from "../../state/bots";
import { readImageSize } from "../../state/chat-images";
import { isPetActive } from "../../state/desktop-pet";
import { notify } from "../../state/feedback";
import { stageAttachmentSend, type PendingSendFile } from "../../state/pending-sends";
import { canSend, command, replyTarget, runtime } from "../../state/runtime";
import { joinTranscript } from "../../../../shared/voice-config";
import { clearComposerReturnToHidden, composerDraftAppend, composerFocusRequest, modal } from "../../state/ui";
import { hideDesktopMainWindow } from "../../services/desktop-pet";
import { extractHtmlDataImageFiles, sniffSupportedImageMime, type InputImageFile } from "./pasted-images";
import { ChatFileRow } from "./ChatFileRow";

type DraftImage = ChatImageUpload & { key: number; id: string; mimeType: string; size: number; src: string };
const addAttachmentLabel = "添加附件";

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
  const setImages = (id: string, list: readonly DraftImage[]) => imageDrafts.set({ ...imageDrafts(), [id]: list });
  const setFiles = (id: string, list: readonly PendingSendFile[]) => fileDrafts.set({ ...fileDrafts(), [id]: list });
  const reply = () => replyTarget()?.threadId === currentBot().threadId ? replyTarget() : null;
  const hasReply = computed(() => !!reply());
  const readOnlyReason = () => currentBot().readOnlyReason;
  const isBusy = () => !!importing()[currentBot().id];
  const sendable = () => canSend() && !readOnlyReason() && !isBusy() && (!!draft().trim() || hasAttachments());

  effect(() => {
    const req = composerDraftAppend();
    if (req.seq <= lastDraftAppendSeq || !req.botId || !req.text) return;
    lastDraftAppendSeq = req.seq;
    untracked(() => {
      const current = drafts()[req.botId] ?? "";
      drafts.set({ ...drafts(), [req.botId]: joinTranscript(current, req.text) });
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
    const target = reply();
    const fields = {
      botId: bot.id, threadId: bot.threadId, text: draft().trim(),
      ...(target?.messageId === undefined ? {} : { replyTo: target.messageId }),
      ...(target?.workId === undefined ? {} : { workId: target.workId }),
    };
    if (hasAttachments()) {
      stageAttachmentSend({
        ...fields,
        ...(target ? { replyText: target.text } : {}),
        images: images(),
        files: files(),
      });
      setDraft("");
      setImages(bot.id, []);
      setFiles(bot.id, []);
      if (target) replyTarget.set(null);
      return;
    }
    command({ type: "message.send", ...fields });
    setDraft(""); replyTarget.set(null);
  };
  return <View class="shrink-0 gap-2 px-6 pb-5 pt-2">
    <If when={hasReply()}><View class="w-full max-w-[760px] flex-row items-center gap-2 self-center rounded-card border border-border bg-card px-3 py-2"><Text class="line-clamp-1 flex-1 text-caption text-muted-foreground">{`回复：${reply()?.text ?? ""}`}</Text><Button label="取消引用" variant="ghost" size="sm" onPress={() => replyTarget.set(null)} /></View></If>
    <View class={`min-h-12 w-full max-w-[760px] self-center rounded-[24px] border border-input bg-card px-2 shadow-composer ${hasAttachments() ? "pt-2 pb-1" : "py-[3px]"}`}>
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
            disabled={Boolean(readOnlyReason()) || isBusy() || !currentBot().threadId || (images().length >= CHAT_IMAGE_LIMIT && files().length >= CHAT_FILE_LIMIT)}
            onPress={selectAttachments} />
        </View>
        <View class="min-w-0" style={{ gridColumn: hasAttachments() ? "1 / 4" : 2, gridRow: 1 }}>
          <MessageInput inputRef={(node) => { inputNode = node; }} value={draft()} onChange={setDraft} onSubmit={send} onPaste={(event) => {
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
          }} placeholder={readOnlyReason() ? "当前仅可只读查看" : `给 ${currentBot().name} 发消息`} />
        </View>
        <View class="h-10 justify-center self-end" style={{ gridColumn: 3, gridRow: actionRow() }}>
          <Button label="发送" variant="primary" size="sm" color={accentColor()} disabled={!sendable()} onPress={send} testID="composer-send" />
        </View>
      </View>
    </View>
  </View>;
}
