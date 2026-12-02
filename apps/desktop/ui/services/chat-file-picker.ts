import type { ChatFileUpload } from "../../../../packages/agent/src/protocol";

type PickedFile = ChatFileUpload & { size: number };
type Picker = (count: number, bytes: number) => Promise<PickedFile[]>;
let nativePicker: Picker | undefined;

export function setChatFilePicker(picker: Picker) {
  nativePicker = picker;
}

export async function pickChatFiles(count: number, bytes: number) {
  if (!nativePicker) throw new Error("请在 DeepBot 原生窗口中选择文件");
  return nativePicker(count, bytes);
}
