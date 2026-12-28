import { host } from "nsh";
import { normalizeUserBloubAvatar, type UserBloubAvatar } from "../../../packages/agent/src/bloub-avatar.ts";
import type { BloubExpressionId, BloubPhase1MaterialId, BloubShapeId } from "../../../packages/agent/src/protocol.ts";
import type { AccountCredentials, DirectoryEntry, HostIdentity } from "../../../packages/agent/src/multihost/types.ts";
import { validateCoordinatorUrl } from "../../../packages/agent/src/multihost/device-session.ts";
import { arrayOf, recordOf, shape, string } from "../../../packages/agent/src/wire-values.ts";
import { deviceIdentity } from "./crypto.ts";
import type { DraftFile, DraftImage } from "./attachments.ts";
import type { ReplyDraft } from "./messages.ts";
import type { WorkSeen } from "./work-overview.ts";

export type Mutation =
  | {
      method: "create";
      name: string;
      shape?: BloubShapeId;
      color?: string;
      avatarExpression?: BloubExpressionId;
      avatarMaterial?: BloubPhase1MaterialId;
    }
  | {
      method: "send";
      botId: string;
      epoch: number;
      threadId?: string;
      text: string;
      images?: DraftImage[];
      files?: DraftFile[];
      replyTo?: string;
      replyText?: string;
      workId?: string;
    };
export type Outbox = { scope: string; hostId: string; requestId: string; call: Mutation };
export type Hint = { url: string; email: string };
export type HomePreview = Pick<DirectoryEntry, "id" | "threadId" | "name" | "shape" | "color" | "avatarStyle" | "avatarExpression" | "avatarMaterial" | "avatarView" | "avatarImage" | "pinned" | "migratable"> & {
  hostId: string; epoch: number; summary: string; time: number; pinnedAt: number;
};
type OldAccount = Hint & { accountId: string; phoneId: string };
type OldOutbox = { phoneId: string; hostId: string; call: Mutation & { id: string } };

const read = async <T>(key: string): Promise<T | null> => JSON.parse(String(await host.call("vault.read", key) || "null"));
const save = (key: string, value: unknown) => host.call("vault.write", JSON.stringify({ key, value: JSON.stringify(value) }));
export const scope = (origin: string, accountId: string) => JSON.stringify([origin, accountId]);
const identityKey = (hint: Hint) => JSON.stringify([hint.url, hint.email.trim().toLowerCase()]);
let writes = Promise.resolve();
const pendingKeyedWrites = new Map<string, { value: unknown; promise?: Promise<void> }>();
const queueWrite = (write: () => Promise<void>) => (writes = writes.catch(() => {}).then(write));
function queueKeyedWrite(key: string, value: unknown): Promise<void> {
  const existing = pendingKeyedWrites.get(key);
  if (existing) {
    existing.value = value;
    return existing.promise!;
  }
  const entry: { value: unknown; promise?: Promise<void> } = { value };
  pendingKeyedWrites.set(key, entry);
  entry.promise = queueWrite(async () => {
    const latest = entry.value;
    pendingKeyedWrites.delete(key);
    await save(key, latest);
  });
  return entry.promise;
}

export async function readHomeDirectory(s: string) {
  await writes.catch(() => {});
  const home = await read<{ scope: string; bots: HomePreview[] }>("home");
  return home?.scope === s && Array.isArray(home.bots) ? home.bots : [];
}

export function saveHomeDirectory(s: string, bots: HomePreview[]) {
  return queueKeyedWrite("home", bots.length ? { scope: s, bots } : null);
}

const workSeenShape = recordOf(shape({ hostId: string, seen: arrayOf(string) }, { leasedBotId: string }));
export async function readWorkSeen(s: string): Promise<WorkSeen> {
  await writes.catch(() => {});
  const value = await read<unknown>("work.seen:" + s);
  return workSeenShape(value) ? value : {};
}

export function saveWorkSeen(s: string, value: WorkSeen) {
  return queueKeyedWrite("work.seen:" + s, value);
}

export async function readUserAvatar(s: string): Promise<UserBloubAvatar | null> {
  await writes.catch(() => {});
  const raw = await read<unknown>("user.avatar:" + s);
  return normalizeUserBloubAvatar(raw);
}

export function saveUserAvatar(s: string, value: UserBloubAvatar | null) {
  return queueKeyedWrite("user.avatar:" + s, value ? normalizeUserBloubAvatar(value) : null);
}

export async function readDraft(key: string) {
  await writes.catch(() => {});
  const [text, images, files, reply] = await Promise.all([
    read<string>("draft.text:" + key),
    read<DraftImage[]>("draft.images:" + key),
    read<DraftFile[]>("draft.files:" + key),
    read<ReplyDraft>("draft.reply:" + key),
  ]);
  return { text: text ?? "", images: images ?? [], files: files ?? [], reply: reply ?? null };
}

export function writeDraft(key: string, part: "text" | "images" | "files" | "reply", value: string | DraftImage[] | DraftFile[] | ReplyDraft | null) {
  const empty = value === null || (typeof value === "string" && !value.length) || (Array.isArray(value) && !value.length);
  return queueKeyedWrite("draft." + part + ":" + key, empty ? null : value);
}

export async function clearDraft(key: string) {
  await Promise.all([writeDraft(key, "text", null), writeDraft(key, "images", null), writeDraft(key, "files", null), writeDraft(key, "reply", null)]);
}

export async function identityFor(hint: Hint, create: boolean): Promise<HostIdentity> {
  const identities = await read<Record<string, HostIdentity>>("identities") ?? {};
  const key = identityKey(hint);
  if (identities[key]) return identities[key];
  if (!create) throw new Error("设备身份缺失，请重新登录");
  const identity = await deviceIdentity("Android 手机");
  await save("identities", { ...identities, [key]: identity });
  return identity;
}
export const saveHint = (hint: Hint) => save("hint", hint);
/** Voice input settings, API keys included: one Keystore-sealed entry, never part of the account or its drafts. */
export const readVoice = () => read<unknown>("voice");
export const saveVoice = (value: unknown) => queueWrite(async () => { await save("voice", value); });
export const saveCredentials = (c: AccountCredentials | null) => save("account", c);
export const pendingFor = async (s: string) => (await read<Outbox[]>("outbox") ?? []).find(x => x.scope === s) ?? null;

export function storePending(s: string, item: Outbox | null) {
  return queueWrite(async () => {
    const remaining = (await read<Outbox[]>("outbox") ?? []).filter(x => x.scope !== s);
    await save("outbox", item ? [...remaining, item] : remaining);
  });
}

export function clearPendingForHost(s: string, hostId: string) {
  return queueWrite(async () => {
    const items = await read<Outbox[]>("outbox") ?? [];
    const remaining = items.filter(x => x.scope !== s || x.hostId !== hostId);
    if (remaining.length !== items.length) await save("outbox", remaining);
  });
}

export async function restore() {
  const saved = await read<AccountCredentials | OldAccount>("account");
  if (saved && "phoneId" in saved) {
    let url = saved.url;
    try { url = validateCoordinatorUrl(url); } catch { /* Keep the original address editable on the login form. */ }
    const hint = { url, email: saved.email };
    const old = await read<OldOutbox | Outbox[]>("outbox");
    // An old pending write may have reached the PC. Retain its original ledger key for an explicit retry.
    if (!Array.isArray(old)) {
      const items: Outbox[] = old?.phoneId === saved.phoneId ? [{ scope: scope(url, saved.accountId), hostId: old.hostId,
        requestId: "mobile:" + saved.phoneId + ":" + old.call.id, call: old.call }] : [];
      await save("outbox", items);
    }
    await saveHint(hint);
    await saveCredentials(null);
    return { hint, credentials: null, upgraded: true };
  }
  return { hint: await read<Hint>("hint"), credentials: saved, upgraded: false };
}
