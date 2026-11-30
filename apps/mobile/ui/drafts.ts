import { batch, signal } from "nsh";
import { CHAT_IMAGE_LIMIT, CHAT_IMAGE_TOTAL_BYTES } from "../../../packages/agent/src/protocol.ts";
import { prepareImage, type DraftImage } from "./attachments.ts";
import type { ReplyDraft } from "./messages.ts";
import { readDraft, writeDraft } from "./storage.ts";

export type DraftContent = { text: string; images?: DraftImage[]; reply?: ReplyDraft | null };

/** A picker or a delayed receipt keeps the draft it started with, even after navigation. */
export class ChatDraft {
  readonly text = signal("");
  readonly images = signal<DraftImage[]>([]);
  readonly reply = signal<ReplyDraft | null>(null);
  readonly ready = signal(false);
  readonly importing = signal(false);
  private edits = Promise.resolve();
  private opening?: Promise<void>;
  readonly key: string;
  private readonly report: (error: unknown) => void;
  constructor(key: string, report: (error: unknown) => void) { this.key = key; this.report = report; }

  open(pending?: DraftContent) {
    if (this.ready()) return Promise.resolve();
    return this.opening ??= this.load(pending).finally(() => { this.opening = undefined; });
  }
  private async load(pending?: DraftContent) {
    try {
      const value = pending ?? await readDraft(this.key);
      batch(() => {
        this.text.set(value.text);
        this.images.set(value.images ?? []);
        this.reply.set(value.reply ?? null);
        this.ready.set(true);
      });
    } catch (e) { this.report(e); }
  }
  setText(value: string) {
    if (!this.ready() || this.text() === value) return;
    this.text.set(value);
    this.edits = writeDraft(this.key, "text", value).catch(this.report);
  }
  setReply(reply: ReplyDraft | null) {
    if (!this.ready()) return;
    this.reply.set(reply);
    this.edits = writeDraft(this.key, "reply", reply).catch(this.report);
  }
  private setImages(images: DraftImage[]) {
    this.images.set(images);
    this.edits = writeDraft(this.key, "images", images).catch(this.report);
  }
  remove(key: string) { this.setImages(this.images().filter(i => i.key !== key)); }
  async add(files: () => Promise<readonly File[]>, current: () => boolean) {
    if (!this.ready() || this.importing()) return;
    this.importing.set(true);
    try {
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
    } catch (e) { this.report(e); }
    finally { this.importing.set(false); }
  }
  async save(value: DraftContent) {
    await this.edits;
    await Promise.all([
      writeDraft(this.key, "text", value.text),
      writeDraft(this.key, "images", value.images ?? []),
      writeDraft(this.key, "reply", value.reply ?? null),
    ]);
  }
}
