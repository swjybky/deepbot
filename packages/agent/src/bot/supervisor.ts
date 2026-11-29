import type { Bot } from "../protocol.ts";

type SupervisorFields = Pick<Bot, "supervisor" | "memberBotIds">;

/** Validate against the current ledger (plus known remote members) before writing the merged Bot. */
export function applyBotSupervisor(
  bot: Bot,
  patch: SupervisorFields,
  bots: readonly Bot[],
  knownRemoteBotIds?: ReadonlySet<string>,
) {
  if (patch.supervisor !== undefined && typeof patch.supervisor !== "boolean")
    throw new Error("主管 Bot 身份无效");
  if (patch.memberBotIds !== undefined && (!Array.isArray(patch.memberBotIds) || Array.from(patch.memberBotIds).some((id) => typeof id !== "string")))
    throw new Error("成员 Bot 名单无效");
  if (!bot.supervisor) {
    if (patch.memberBotIds?.length) throw new Error("非主管 Bot 不能配置成员");
    delete bot.supervisor;
    delete bot.memberBotIds;
    return;
  }

  const otherSupervisors = bots.filter((other) => other.id !== bot.id && other.supervisor === true);
  const parent = otherSupervisors.find((other) => other.memberBotIds?.includes(bot.id));
  if (parent) throw new Error(`「${bot.name}」目前是「${parent.name}」的成员，请先从其成员名单移除后再设为主管`);
  const members = [...new Set(bot.memberBotIds ?? [])];
  for (const id of members) {
    if (!id.trim()) throw new Error("成员 Bot 编号无效");
    if (id === bot.id) throw new Error("主管不能将自己设为成员");
    const target = bots.find((other) => other.id === id);
    if (!target) {
      if (knownRemoteBotIds?.has(id)) continue;
      throw new Error("所选成员 Bot 不存在");
    }
    if (target.supervisor === true) throw new Error(`「${target.name}」已是主管，不能设为成员`);
    const owner = otherSupervisors.find((other) => other.memberBotIds?.includes(id));
    if (owner) throw new Error(`「${target.name}」已归属主管「${owner.name}」`);
  }
  bot.supervisor = true;
  bot.memberBotIds = members;
}

export function removeBotFromSupervisorLists(bots: readonly Bot[], botId: string) {
  for (const bot of bots) {
    if (bot.memberBotIds?.includes(botId)) bot.memberBotIds = bot.memberBotIds.filter((id) => id !== botId);
  }
}

export function migrateBotSupervisors(bots: readonly Bot[], knownRemoteBotIds?: ReadonlySet<string>) {
  const eligible = new Set(bots.filter((bot) => bot.supervisor !== true).map((bot) => bot.id));
  if (knownRemoteBotIds) {
    for (const id of knownRemoteBotIds) eligible.add(id);
  }
  for (const bot of bots) {
    if (bot.supervisor === true) {
      const ids = Array.isArray(bot.memberBotIds) ? bot.memberBotIds : [];
      // The first supervisor in ledger order keeps each eligible member.
      bot.memberBotIds = ids.filter((id) => typeof id === "string" && !!id.trim() && eligible.delete(id));
    } else {
      delete bot.supervisor;
      delete bot.memberBotIds;
    }
  }
}
