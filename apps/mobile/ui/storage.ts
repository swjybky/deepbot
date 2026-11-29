import { host } from "nsh";
import type { AccountCredentials, HostIdentity } from "../../../packages/agent/src/multihost/types.ts";
import { validateCoordinatorUrl } from "../../../packages/agent/src/multihost/device-session.ts";
import { deviceIdentity } from "./crypto.ts";
import type { DraftImage } from "./attachments.ts";
import type { ReplyDraft } from "./messages.ts";

export type Mutation =
  | { method: "create"; name: string }
  | {
      method: "send";
      botId: string;
      epoch: number;
      threadId?: string;
      text: string;
      images?: DraftImage[];
      replyTo?: string;
      replyText?: string;
      workId?: string;
    };
export type Outbox = { scope: string; hostId: string; requestId: string; call: Mutation };
export type Hint = { url: string; email: string };
type OldAccount = Hint & { accountId: string; phoneId: string };
type OldOutbox = { phoneId: string; hostId: string; call: Mutation & { id: string } };

const read = async <T>(key: string): Promise<T | null> => JSON.parse(String(await host.call("vault.read", key) || "null"));
const save = (key: string, value: unknown) => host.call("vault.write", JSON.stringify({ key, value: JSON.stringify(value) }));
export const scope = (origin: string, accountId: string) => JSON.stringify([origin, accountId]);
const identityKey = (hint: Hint) => JSON.stringify([hint.url, hint.email.trim().toLowerCase()]);
let writes = Promise.resolve();
const queueWrite = (write: () => Promise<void>) => (writes = writes.catch(() => {}).then(write));

export async function readDraft(key: string) {
  await writes.catch(() => {});
  const [text, images, reply] = await Promise.all([
    read<string>("draft.text:" + key),
    read<DraftImage[]>("draft.images:" + key),
    read<ReplyDraft>("draft.reply:" + key),
  ]);
  return { text: text ?? "", images: images ?? [], reply: reply ?? null };
}

export function writeDraft(key: string, part: "text" | "images" | "reply", value: string | DraftImage[] | ReplyDraft | null) {
  const empty = value === null || (typeof value === "string" && !value.length) || (Array.isArray(value) && !value.length);
  return queueWrite(async () => { await save("draft." + part + ":" + key, empty ? null : value); });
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
