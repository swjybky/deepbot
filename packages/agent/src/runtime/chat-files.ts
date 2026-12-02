import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { CHAT_FILE_BYTES, CHAT_FILE_LIMIT, type ChatFile, type ChatFileUpload } from "../protocol.ts";

export const CHAT_FILE_FOLDER = "chat-attachments";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function storageName(name: string) {
  if (!name.trim() || Buffer.byteLength(name) > 200 || name === "." || name === ".." || /[\/\\\x00-\x1f\x7f\u2028\u2029]/.test(name)) {
    throw new Error("附件文件名无效或过长");
  }
  // Keep the original label in chat and use a portable filename on disk.
  const portable = name.replace(/[<>:"|?*]/g, "_").replace(/[. ]+$/, "_");
  return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(portable) ? `_${portable}` : portable;
}

function readUpload(upload: ChatFileUpload) {
  if (upload.data.length > Math.ceil(CHAT_FILE_BYTES / 3) * 4) throw new Error("附件不能超过 20 MiB");
  const bytes = Buffer.from(upload.data, "base64");
  if (bytes.toString("base64") !== upload.data) throw new Error("附件传输数据无效");
  const file = { id: digest(bytes), name: upload.name, size: bytes.length };
  storageName(file.name);
  return { file, bytes };
}

function directory(path: string, create: boolean) {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error("附件保存目录无效");
  return path;
}

function filePath(workspace: string, file: ChatFile, create = false) {
  if (!/^[a-f0-9]{64}$/.test(file.id)) throw new Error("附件标识无效");
  const botFolder = dirname(workspace);
  directory(dirname(botFolder), create);
  directory(botFolder, create);
  directory(workspace, create);
  const folder = directory(join(workspace, CHAT_FILE_FOLDER), create);
  return join(directory(join(folder, file.id), create), storageName(file.name));
}

function persist(workspace: string, record: ReturnType<typeof readUpload>) {
  const path = filePath(workspace, record.file, true);
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, record.bytes, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return path;
}

/** Store opaque bytes before acknowledging or queuing a chat message. */
export function saveChatFiles(workspace: string, uploads: readonly ChatFileUpload[]): ChatFile[] {
  if (!uploads.length || uploads.length > CHAT_FILE_LIMIT) throw new Error(`每条消息可附 1 至 ${CHAT_FILE_LIMIT} 个文件`);
  if (uploads.reduce((sum, file) => sum + file.data.length, 0) > Math.ceil(CHAT_FILE_BYTES / 3) * 4 + 4 * CHAT_FILE_LIMIT) {
    throw new Error("每条消息的文件合计不能超过 20 MiB");
  }
  const records = uploads.map(readUpload);
  if (records.reduce((sum, record) => sum + record.bytes.length, 0) > CHAT_FILE_BYTES) throw new Error("每条消息的文件合计不能超过 20 MiB");
  for (const record of records) persist(workspace, record);
  return records.map(record => record.file);
}

export function savedChatFilePath(workspace: string, file: ChatFile) {
  const path = filePath(workspace, file);
  const info = lstatSync(path);
  if (!info.isFile() || info.size !== file.size) throw new Error(`附件已移动或大小已改变：${file.name}`);
  return path;
}

/** Byte transfer only. The digest detects changes between chat admission and remote dispatch. */
export function transferChatFile(workspace: string, file: ChatFile): ChatFileUpload {
  const path = savedChatFilePath(workspace, file);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size !== file.size || info.size > CHAT_FILE_BYTES) throw new Error(`附件已改变：${file.name}`);
    const bytes = readFileSync(fd);
    if (digest(bytes) !== file.id) throw new Error(`附件内容已改变：${file.name}`);
    return { name: file.name, data: bytes.toString("base64") };
  } finally {
    closeSync(fd);
  }
}

export function saveTransferredChatFile(workspace: string, expected: string, upload: ChatFileUpload) {
  const record = readUpload(upload);
  if (record.file.id !== expected) throw new Error("远端附件校验失败");
  return persist(workspace, record);
}

export function isChatFilePath(dataDir: string, path: string) {
  const [bot, workspace, folder] = relative(resolve(dataDir, "bots"), path).split(sep);
  return Boolean(bot && bot !== ".." && workspace === "workspace" && folder === CHAT_FILE_FOLDER);
}
