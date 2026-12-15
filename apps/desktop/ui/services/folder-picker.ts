import { duringNativeModal } from "../state/ui";

export interface FolderPickerSource {
  pick(title?: string): Promise<string | null>;
  pickFile?(title?: string, extensions?: string[]): Promise<string | null>;
  saveFile?(title?: string, defaultName?: string): Promise<string | null>;
}

let nativeFolderPicker: FolderPickerSource | undefined;
let picking = false;

export function setFolderPickerSource(source: FolderPickerSource | undefined) {
  nativeFolderPicker = source;
}

export async function pickFolder(title?: string): Promise<string | null> {
  if (!nativeFolderPicker) throw new Error("请在 DeepBot 原生窗口中选择文件夹");
  if (picking) return null;
  picking = true;
  try {
    return await duringNativeModal(() => nativeFolderPicker!.pick(title));
  } finally {
    picking = false;
  }
}

export async function pickFile(title?: string, extensions?: string[]): Promise<string | null> {
  if (!nativeFolderPicker?.pickFile) throw new Error("请在 DeepBot 原生窗口中选择文件");
  if (picking) return null;
  picking = true;
  try {
    return await duringNativeModal(() => nativeFolderPicker!.pickFile!(title, extensions));
  } finally {
    picking = false;
  }
}

export async function pickSaveFile(title?: string, defaultName?: string): Promise<string | null> {
  if (!nativeFolderPicker?.saveFile) throw new Error("请在 DeepBot 原生窗口中选择保存位置");
  if (picking) return null;
  picking = true;
  try {
    return await duringNativeModal(() => nativeFolderPicker!.saveFile!(title, defaultName));
  } finally {
    picking = false;
  }
}
