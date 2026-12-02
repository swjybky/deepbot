import { effect, signal } from "nsh";
import type { ShareGrant } from "../../../../packages/agent/src/protocol";
import { errorMessage } from "../../../../packages/agent/src/wire-values";
import { hasCurrentSnapshot, requestShare, runtime, ShareRequestError } from "./runtime";
import type { Bot } from "./types";

const invalidInvite = "这个链接已失效或已被使用，请让对方重新分享";

export function shareErrorMessage(error: unknown): string {
  if (error instanceof ShareRequestError) {
    switch (error.event.code) {
      case "SHARE_LINK_INVALID":
      case "SHARE_INVITE_INVALID":
      case "SHARE_INVITE_USED":
      case "SHARE_INVITE_EXPIRED":
        return invalidInvite;
      case "SHARE_OTHER_COORDINATOR": return "这个链接来自另一个协调服务";
      case "SHARE_SELF": return "不能导入自己分享的 Bot";
      case "SHARE_HOST_KEY_MISMATCH": return "无法验证归属电脑，请让对方重新分享";
      case "SHARE_GUEST_UPDATE_REQUIRED": return "请更新 DeepBot 后导入";
      case "SHARE_LOGIN_REQUIRED": return "登录账号后可以分享或导入 Bot";
      case "SHARE_RATE_LIMIT": return "操作太频繁，请稍后再试";
      case "SHARE_OWNER_UPDATE_REQUIRED":
        if (error.event.deviceNames?.length) return `请先把这些设备更新到最新版：${error.event.deviceNames.join("、")}`;
    }
    if (error.message === "未知的协议命令") return "请更新 DeepBot 后使用共享";
  }
  return errorMessage(error, "共享操作失败，请重试");
}

export function canShareBot(bot: Bot): boolean {
  const state = runtime();
  const hostId = state.localHost?.hostId;
  const entry = state.bots.find(item => item.id === bot.id);
  return !!hostId && entry?.homeHostId === hostId && entry.threadId === `dm:${bot.id}` &&
    entry.share?.role !== "guest" && state.hosts?.some(host => host.self && host.hostId === hostId && host.shareVersion === 1) === true;
}

const guestLists = signal<Record<string, ShareGrant[]>>({});
export const sharedGuests = (botId: string): readonly ShareGrant[] => guestLists()[botId] ?? [];

export function watchSharedGuests(activeDialogBot: () => string) {
  let previous = "";
  effect(() => {
    const state = runtime();
    const account = hasCurrentSnapshot() && state.account?.connected ? state.account.accountId : "";
    const active = activeDialogBot();
    const bots = account ? state.bots.filter(bot => bot.homeHostId === state.localHost?.hostId &&
      (bot.id === active || bot.share?.role === "owner" && bot.share.guests > 0)) : [];
    const key = JSON.stringify([account, active, bots.map(bot => [bot.id, bot.share?.role === "owner" ? bot.share.guests : 0])]);
    if (previous === key) return;
    previous = key;
    if (!bots.length) { guestLists.set({}); return; }
    void Promise.all(bots.map(async ({ id }) => {
      try {
        const { owned } = await requestShare({ type: "share.list", botId: id }, "share.listed");
        return [id, owned.filter(grant => grant.revokedAt === undefined)] as const;
      } catch { return [id, []] as const; }
    })).then(lists => { if (previous === key) guestLists.set(Object.fromEntries(lists)); });
  });
}

export function sharedBotLabel(bot: Bot): string {
  if (bot.share?.role === "guest") return `${bot.share.ownerName} 分享`;
  if (bot.share?.role !== "owner" || !bot.share.guests) return "";
  const names = sharedGuests(bot.id).map(grant => grant.guestName);
  return `已分享给 ${names.length ? names.join("、") : `${bot.share.guests} 个账号`}`;
}

export function inviteClock(expiresAt: () => number | undefined) {
  const seconds = signal(0);
  effect(() => {
    const end = expiresAt();
    if (!end) { seconds.set(0); return; }
    const tick = () => seconds.set(Math.max(0, Math.ceil((end - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  });
  return {
    seconds,
    label: () => `${Math.floor(seconds() / 60)}:${String(seconds() % 60).padStart(2, "0")}`,
  };
}
