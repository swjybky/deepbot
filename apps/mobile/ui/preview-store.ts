import { host } from "nsh";
import { base64 } from "../../../packages/agent/src/multihost/control-wire.ts";
import type { PreviewSinkFactory } from "../../../packages/agent/src/multihost/preview-receiver.ts";
export const privateSink: PreviewSinkFactory = async m => {
  const id = String(await host.call("preview.begin", JSON.stringify({ kind: m.kind, mime: m.mime, bytes: m.bytes })));
  return {
    append: async part => { await host.call("preview.append", JSON.stringify({ id, data: base64(part) })); },
    finish: async sha => String(await host.call("preview.finish", JSON.stringify({ id, sha }))),
    release: async () => { await host.call("preview.release", id); },
  };
};
