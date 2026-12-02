import { Buffer } from "buffer";
import { host, Image } from "nsh";
import { CHAT_IMAGE_BYTES, CHAT_IMAGE_PIXELS, type ChatFileUpload, type ChatImageUpload } from "../../../packages/agent/src/protocol.ts";

export type DraftImage = ChatImageUpload & { key: string; mimeType: string; size: number };
export type DraftFile = ChatFileUpload & { key: string; size: number };
export const preview = (image: Pick<DraftImage, "mimeType" | "data">) => `data:${image.mimeType};base64,${image.data}`;

export async function pickChatFiles(limit: number, bytes: number): Promise<DraftFile[]> {
  const picked: Omit<DraftFile, "key">[] = JSON.parse(String(await host.call("composer.pickFiles", JSON.stringify({ limit, bytes }))));
  return picked.map(file => ({ ...file, key: crypto.randomUUID() }));
}

export async function prepareImage(file: File): Promise<DraftImage> {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error("请选择 PNG、JPEG 或 WebP 图片");
  // The photo picker scales its sources natively. Bound the raw clipboard copy before bringing it into the VM.
  if (file.size > 24 * 1024 * 1024) throw new Error("这张原图较大，请通过「添加图片」缩放后发送");
  let data = Buffer.from(await file.arrayBuffer()).toString("base64");
  let mimeType = file.type, name = file.name || "截图", size = file.size;
  let fit = size > CHAT_IMAGE_BYTES;
  if (!fit) {
    const bounds = await Image.getSize(preview({ mimeType, data }));
    fit = bounds.width * bounds.height > CHAT_IMAGE_PIXELS;
  }
  if (fit) {
    data = String(await host.call("image.fit", data));
    mimeType = "image/webp";
    name = name.replace(/\.[^.]+$/, "") + ".webp";
    size = Buffer.byteLength(data, "base64");
  }
  if (!size || size > CHAT_IMAGE_BYTES) throw new Error("图片处理失败，请重新选择");
  return { key: crypto.randomUUID(), name, mimeType, data, size };
}
