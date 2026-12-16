import { PREVIEW_CHUNK, PREVIEW_OPEN_IN_SYSTEM, PREVIEW_WINDOW, previewChunks, SystemPreviewRequired, validMeta, type PreviewMeta, type PreviewPacket, type PreviewRef, type ViewedFile } from "../preview.ts";

export const PREVIEW_RECEIVER_IDLE_MS = 30_000;
export const PREVIEW_RECEIVER_DOWNLOAD_PREPARE_MS = 60_000;
export const PREVIEW_RECEIVER_TOTAL_MS = 180_000;
export const PREVIEW_RECEIVER_DOWNLOAD_TOTAL_MS = 300_000;

export interface PreviewSink {
  append(bytes: Uint8Array): Promise<void>;
  /** Verifies length and incremental SHA before publishing any source. */
  finish(sha: string): Promise<string>;
  release(): Promise<void>;
}
export type PreviewSinkFactory = (meta: PreviewMeta) => Promise<PreviewSink>;
type Hooks = {
  send(peer: string, p: PreviewPacket): void | Promise<void>; sink: PreviewSinkFactory;
  progress(bytes: number, total: number): void; invalidated(message: string): void; oneShot?: boolean; localFileLink?: boolean;
};

/** One read lease/stream per opening. The random request ID is also the authenticated bulk stream ID. */
export class PreviewReceiver {
  readonly id: string;
  readonly peer: string;
  private hooks: Hooks;
  private videoProfile: PreviewRef["videoProfile"];
  private downloadMode = false;
  private meta?: PreviewMeta;
  private sink?: PreviewSink;
  private queued = 0;
  private written = 0;
  private queue = Promise.resolve();
  private resolve!: (value: ViewedFile) => void;
  private reject!: (e: Error) => void;
  private last = Date.now();
  private started = Date.now();
  private timer?: ReturnType<typeof setInterval>;
  private ready = false;
  private finishing = false;
  closed = false;
  constructor(peer: string, id: string, hooks: Hooks) { this.peer = peer; this.id = id; this.hooks = hooks; }
  get isReady() { return this.ready; }
  private isOneShot() { return Boolean(this.hooks.oneShot || this.downloadMode); }

  private startTimer() {
    if (this.closed || this.timer || (this.ready && this.isOneShot())) return;
    const now = Date.now();
    this.last = now;
    if (!this.meta) this.started = now;
    this.timer = setInterval(() => {
      const idleLimit = this.downloadMode && !this.meta ? PREVIEW_RECEIVER_DOWNLOAD_PREPARE_MS : PREVIEW_RECEIVER_IDLE_MS;
      const totalLimit = this.downloadMode ? PREVIEW_RECEIVER_DOWNLOAD_TOTAL_MS : PREVIEW_RECEIVER_TOTAL_MS;
      if (Date.now() - this.last > idleLimit || (!this.ready && Date.now() - this.started > totalLimit)) this.close("文件读取超时，请重试");
      else if (this.ready && !this.isOneShot()) this.send({ kind: "preview.ping", requestId: this.id });
    }, 3000);
  }

  start(ref: PreviewRef): Promise<ViewedFile> {
    this.videoProfile = ref.videoProfile;
    this.downloadMode = ref.mode === "download";
    this.started = Date.now();
    this.last = this.started;
    return new Promise((resolve, reject) => {
      this.resolve = resolve; this.reject = reject;
      try {
        const sending = this.hooks.send(this.peer, { kind: "preview.req", requestId: this.id, ref });
        if (sending && typeof (sending as PromiseLike<void>).then === "function") {
          Promise.resolve(sending).then(
            () => this.startTimer(),
            () => this.close("归属电脑离线"),
          );
        } else {
          this.startTimer();
        }
      } catch {
        this.close("归属电脑离线");
      }
    });
  }
  private send(p: PreviewPacket) {
    try { Promise.resolve(this.hooks.send(this.peer, p)).catch(() => this.close("归属电脑离线")); }
    catch { this.close("归属电脑离线"); }
  }
  private rejectRead(e: unknown) { this.close(e instanceof Error ? e.message : "文件接收失败"); }
  async control(peer: string, p: PreviewPacket) {
    if (this.closed || peer !== this.peer || p.requestId !== this.id) return;
    try {
      if (p.kind === "preview.error") {
        this.close(this.hooks.localFileLink && p.code === PREVIEW_OPEN_IN_SYSTEM ? new SystemPreviewRequired(p.message) : p.message);
        return;
      }
      if (p.kind === "preview.lease" && this.ready) { this.last = Date.now(); return; }
      if (p.kind === "preview.meta") {
        const isDownloadKind = p.meta.kind === "file" || p.meta.kind === "archive";
        if (this.meta || !validMeta(p.meta) || (this.downloadMode ? !isDownloadKind : isDownloadKind) ||
          (p.meta.mime === "video/webm" && this.videoProfile !== "linux"))
          throw new Error("文件元数据无效");
        this.meta = p.meta; this.last = Date.now();
        const sink = await this.hooks.sink(p.meta);
        if (this.closed) { await sink.release(); return; }
        this.sink = sink; this.hooks.progress(0, p.meta.bytes);
        this.send({ kind: "preview.credit", requestId: this.id, next: 0 }); return;
      }
      if (p.kind === "preview.done") {
        const { sink, meta } = this;
        if (!sink || !meta || this.finishing || this.written !== previewChunks(meta) || !/^[a-f0-9]{64}$/.test(p.sha256))
          throw new Error("文件未完整接收或完成回执无效");
        this.finishing = true;
        const committing = sink.finish(p.sha256);
        this.queue = committing.then(() => {}, () => {});
        const content = await committing;
        if (this.closed) return;
        this.ready = true;
        if (this.isOneShot()) clearInterval(this.timer);
        this.last = Date.now(); this.resolve({ meta, content });
      }
    } catch (e) { this.rejectRead(e); }
  }
  chunk(peer: string, stream: string, index: number, total: number, bytes: Uint8Array) {
    if (this.closed || stream !== this.id || peer !== this.peer) return;
    const { meta, sink } = this;
    if (!meta || !sink || this.finishing || total !== previewChunks(meta) || index !== this.queued || index >= total ||
      this.queued - this.written >= PREVIEW_WINDOW || bytes.length !== Math.min(PREVIEW_CHUNK, meta.bytes - index * PREVIEW_CHUNK)) {
      this.close("文件分块顺序或长度无效"); return;
    }
    ++this.queued;
    this.queue = this.queue.then(async () => {
      if (this.closed) return;
      await sink.append(bytes);
      if (this.closed) return;
      this.last = Date.now(); ++this.written;
      this.hooks.progress(Math.min(this.written * PREVIEW_CHUNK, meta.bytes), meta.bytes);
      this.send({ kind: "preview.credit", requestId: this.id, next: this.written });
    }).catch(e => this.rejectRead(e));
  }
  close(reason: string | Error = "预览已关闭") {
    if (this.closed) return;
    this.closed = true; clearInterval(this.timer);
    if (!this.ready || !this.isOneShot()) this.send({ kind: "preview.cancel", requestId: this.id });
    if (this.ready) {
      if (!this.isOneShot()) this.hooks.invalidated(typeof reason === "string" ? reason : reason.message);
    } else {
      this.reject?.(typeof reason === "string" ? new Error(reason) : reason);
    }
    void this.queue.then(() => this.sink?.release()).catch(() => {});
  }
}
