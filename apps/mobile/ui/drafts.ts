import { batch, signal } from "nsh";
import { CHAT_FILE_BYTES, CHAT_FILE_LIMIT, CHAT_IMAGE_LIMIT, CHAT_IMAGE_TOTAL_BYTES } from "../../../packages/agent/src/protocol.ts";
import { pickChatFiles, prepareImage, type DraftFile, type DraftImage } from "./attachments.ts";
import type { ReplyDraft } from "./messages.ts";
import { clearDraft, readDraft, writeDraft } from "./storage.ts";

export type DraftContent = { text: string; images?: DraftImage[]; files?: DraftFile[]; reply?: ReplyDraft | null };

const TEXT_DEBOUNCE_MS = 350;
const activeDrafts = new Set<ChatDraft>();

export function flushActiveDrafts(): Promise<void> {
  return Promise.all([...activeDrafts].map(d => d.flush())).then(() => {});
}

/** A picker or a delayed receipt keeps the draft it started with, even after navigation. */
export class ChatDraft {
  readonly text = signal("");
  readonly images = signal<DraftImage[]>([]);
  readonly files = signal<DraftFile[]>([]);
  readonly reply = signal<ReplyDraft | null>(null);
  readonly ready = signal(false);
  readonly importing = signal(false);
  private edits = Promise.resolve();
  private textTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingText: string | undefined;
  private opening?: Promise<void>;
  private discarded = false;
  readonly key: string;
  private readonly report: (error: unknown) => void;
  constructor(key: string, report: (error: unknown) => void) {
    this.key = key;
    this.report = report;
    activeDrafts.add(this);
  }

  open(pending?: DraftContent) {
    if (this.ready()) return Promise.resolve();
    return this.opening ??= this.load(pending).finally(() => { this.opening = undefined; });
  }
  private async load(pending?: DraftContent) {
    try {
      const value = pending ?? await readDraft(this.key);
      if (this.discarded) return;
      batch(() => {
        this.text.set(value.text);
        this.images.set(value.images ?? []);
        this.files.set(value.files ?? []);
        this.reply.set(value.reply ?? null);
        this.ready.set(true);
      });
    } catch (e) { this.report(e); }
  }
  setText(value: string) {
    if (!this.ready() || this.text() === value) return;
    this.text.set(value);
    this.pendingText = value;
    if (this.textTimer !== undefined) clearTimeout(this.textTimer);
    this.textTimer = setTimeout(() => {
      this.textTimer = undefined;
      if (this.discarded || this.pendingText === undefined) return;
      const next = this.pendingText;
      this.pendingText = undefined;
      this.edits = writeDraft(this.key, "text", next).catch(this.report);
    }, TEXT_DEBOUNCE_MS);
  }
  flush(): Promise<void> {
    if (this.textTimer !== undefined) {
      clearTimeout(this.textTimer);
      this.textTimer = undefined;
    }
    if (!this.discarded && this.pendingText !== undefined) {
      const next = this.pendingText;
      this.pendingText = undefined;
      this.edits = writeDraft(this.key, "text", next).catch(this.report);
    }
    return this.edits;
  }
  setReply(reply: ReplyDraft | null) {
    if (!this.ready()) return;
    this.reply.set(reply);
    this.edits = writeDraft(this.key, "reply", reply).catch(this.report);
  }
  private setImages(images: DraftImage[]) {
    if (this.discarded) return;
    this.images.set(images);
    this.edits = writeDraft(this.key, "images", images).catch(this.report);
  }
  remove(key: string) { this.setImages(this.images().filter(i => i.key !== key)); }
  private setFiles(files: DraftFile[]) {
    if (this.discarded) return;
    this.files.set(files);
    this.edits = writeDraft(this.key, "files", files).catch(this.report);
  }
  removeFile(key: string) { this.setFiles(this.files().filter(file => file.key !== key)); }
  private async readPicker(run: () => Promise<void>) {
    if (!this.ready() || this.importing()) return;
    this.importing.set(true);
    try { await run(); }
    catch (e) { this.report(e); }
    finally { this.importing.set(false); }
  }
  addFiles(current: () => boolean) {
    return this.readPicker(async () => {
      const existing = this.files();
      const added = await pickChatFiles(CHAT_FILE_LIMIT - existing.length,
        CHAT_FILE_BYTES - existing.reduce((sum, file) => sum + file.size, 0));
      if (added.length && current()) this.setFiles([...existing, ...added]);
    });
  }
  add(files: () => Promise<readonly File[]>, current: () => boolean) {
    return this.readPicker(async () => {
      const added: DraftImage[] = [], existing = this.images();
      const selected = await files();
      if (selected.length + existing.length > CHAT_IMAGE_LIMIT) throw new Error(`每条消息最多添加 ${CHAT_IMAGE_LIMIT} 张图片`);
      let size = existing.reduce((sum, i) => sum + i.size, 0);
      for (const file of selected) {
        const image = await prepareImage(file);
        size += image.size;
        if (size > CHAT_IMAGE_TOTAL_BYTES) throw new Error("一条消息的图片合计不能超过 12 MiB");
        added.push(image);
      }
      if (added.length && current()) this.setImages([...existing, ...added]);
    });
  }
  async save(value: DraftContent) {
    if (this.textTimer !== undefined) {
      clearTimeout(this.textTimer);
      this.textTimer = undefined;
    }
    this.pendingText = undefined;
    await this.edits;
    if (this.discarded) return;
    await Promise.all([
      writeDraft(this.key, "text", value.text),
      writeDraft(this.key, "images", value.images ?? []),
      writeDraft(this.key, "files", value.files ?? []),
      writeDraft(this.key, "reply", value.reply ?? null),
    ]);
  }
  discard() {
    this.discarded = true;
    activeDrafts.delete(this);
    if (this.textTimer !== undefined) {
      clearTimeout(this.textTimer);
      this.textTimer = undefined;
    }
    this.pendingText = undefined;
    batch(() => { this.ready.set(false); this.text.set(""); this.images.set([]); this.files.set([]); this.reply.set(null); });
    return clearDraft(this.key);
  }
}
