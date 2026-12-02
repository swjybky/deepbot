import type { ChatFileUpload } from "../../../../packages/agent/src/protocol";

type DraftFile = ChatFileUpload & { size: number };
type ChatFileSource = {
  pick(count: number, bytes: number): Promise<DraftFile[]>;
  readPasted(uris: string[], count: number, bytes: number): Promise<DraftFile[]>;
};
let nativeFiles: ChatFileSource | undefined;

export function setChatFileSource(source: ChatFileSource) {
  nativeFiles = source;
}

export async function pickChatFiles(count: number, bytes: number) {
  if (!nativeFiles) throw new Error("请在 DeepBot 原生窗口中选择文件");
  return nativeFiles.pick(count, bytes);
}

export async function readPastedChatFiles(uris: string[], count: number, bytes: number) {
  if (!nativeFiles) throw new Error("请在 DeepBot 原生窗口中粘贴文件");
  return nativeFiles.readPasted(uris, count, bytes);
}
