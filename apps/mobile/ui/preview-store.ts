import { host } from "nsh";
import { base64 } from "../../../packages/agent/src/multihost/control-wire.ts";
import { validMeta, type PreviewMeta } from "../../../packages/agent/src/preview.ts";
import type { PreviewSinkFactory } from "../../../packages/agent/src/multihost/preview-receiver.ts";

export const privateSink: PreviewSinkFactory = async m => {
  const id = String(await host.call("preview.begin", JSON.stringify({ kind: m.kind, mime: m.mime, bytes: m.bytes })));
  return {
    append: async part => { await host.call("preview.append", JSON.stringify({ id, data: base64(part) })); },
    finish: async sha => String(await host.call("preview.finish", JSON.stringify({ id, sha }))),
    release: async () => { await host.call("preview.release", id); },
  };
};

let customDownloadSink: PreviewSinkFactory | undefined;

export function setDownloadSinkForTest(factory?: PreviewSinkFactory) {
  customDownloadSink = factory;
}

export const downloadSink: PreviewSinkFactory = async (m: PreviewMeta) => {
  if (customDownloadSink) return customDownloadSink(m);
  if ((m.kind !== "file" && m.kind !== "archive") || !validMeta(m)) {
    throw new Error("不支持的下载文件类型");
  }
  const id = String(await host.call("download.begin", JSON.stringify({ name: m.name, mime: m.mime, bytes: m.bytes })));
  let closed = false;
  return {
    append: async part => {
      if (closed) throw new Error("下载已中止");
      await host.call("download.append", JSON.stringify({ id, data: base64(part) }));
    },
    finish: async sha => {
      if (closed) throw new Error("下载已中止");
      const raw = String(await host.call("download.finish", JSON.stringify({ id, sha })));
      closed = true;
      try {
        const parsed = JSON.parse(raw) as { savedPath?: unknown };
        if (typeof parsed?.savedPath === "string" && parsed.savedPath) return parsed.savedPath;
      } catch {
        // Plain path strings are valid for test stubs.
      }
      return raw;
    },
    release: async () => {
      if (closed) return;
      closed = true;
      await host.call("download.release", id);
    },
  };
};
