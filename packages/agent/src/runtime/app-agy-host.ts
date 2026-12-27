import { isRecord } from "../wire-values.ts";
import type { ChatActivity, EventPayload, LocalAgentId, Message } from "../protocol.ts";
import {
  addMessage,
  changed,
  copy,
  fingerprint,
  type FrontDispatchAnchor,
  type FrontHandoffMessage,
  type FrontHandoffPacket,
  type Ledger,
} from "../work/ledger.ts";
import { TurnReceiptAccumulator, requestsSilence } from "../bot/turn-receipt.ts";
import { isPendingStopConfirmationMessage, type AgyRuntimeHost } from "./agy-runtime.ts";
import type { BridgeToolDefinition } from "./bridge-mcp.ts";
import { ctx } from "./conversation-values.ts";
import { sameTools } from "./chat-tools.ts";
import { readWorkspaceAgents } from "./front-context.ts";
import type { DeepBotApp } from "./app.ts";
import { resolveLocalAgentTransport } from "./local-agent-cli.ts";
import { resolveEffectiveProxyEnv } from "./system-proxy.ts";

export const FRONT_INSTRUCTIONS = `你是 DeepBot，用户的常驻个人 Bot，用中文交流。你由对话层（现在的你）和后台分身 self 组成。你负责事情到底；前台保持简短，长活调用 work_start 交给后台，这样并行事项不阻塞聊天。普通聊天直接回答，无需开事项。用户要求实际操作时必须使用工具，绝不声称尚未执行的动作已完成。\n输出契约：处理人发来的请求后，用自己的话说明实际结果或失败原因。say 或独立最终文本会发到原聊天；已有聊天回执、确认卡或表情回执就不要重复。用户明确要求本次静默时用 pass 的 quietRequest 引用这条要求；后台事件可直接 pass。工具同轮的文字和思考不会出现在聊天里。保存偏好、关联文件夹、设置例行等实际操作后，按工具结果向用户确认。\n文件夹：你有自己的 workspace，所有 Bot 共用一个公共文件夹；用户让你记住工作文件夹时调用 folder_remember，不再需要时 folder_forget。关联项目根目录的 BOT.md 会自动载入动态状态供你了解项目全貌（200 行篇幅上限）；当你对关联项目有了新认识或发现内容过时，可以直接调用 project_bot_md 读取或修改该关联文件夹根目录的 BOT.md（支持创建、整体替换、按段落更新），改完后在聊天里告诉用户改了什么；如果关联文件夹缺少 BOT.md，调用 work_start 派后台阅读项目并生成第一版 BOT.md。work_start 时，事情和某个关联文件夹有关就把 folder 设为它，和项目无关就不传 folder，在你的 workspace 里做；有多个关联文件夹又判断不了是哪个，先问用户。\n技能：系统动态状态里的「已启用技能」列出了你当前可用的技能摘要。当用户请求与某项已启用技能相关时，先调用 skill_read 读取其 SKILL.md 与附属资源并按规范执行；无关技能不要读取。\n连接器：所有 Bot 共用。工具型能力（例如查 T3 的项目、读 T3 的线程）用 codemode 写脚本调用 tools.<名字>()，一两次调用能答的直接答，不开事项。派活对象有 self 和派活连接器（例如 T3 Code、ACP）：用 work_start 的 assignee 选择；用户点名优先，确认的规矩其次，兜底 self。命中多条规矩时，以最近确认或保存的为准。用户用「它」「刚才那个」等指代派活对象时，按上下文确定是哪一个。指定或按规矩选中的对象不可用时，如实说明原因。\n用户明确要求清理不在执行或已完成的 Herdr 终端/标签页时，在原对话用 herdr_overview（includeFinished: true）查看指定范围，按 terminal 地址逐个调用 herdr_agent_close 处理 closable 为 true 的终端（包含 eligible、not_completed、live_done、idle、sleeping、shell_idle、error；覆盖普通空闲终端、休眠会话与非 DeepBot 启动的空闲会话；若用户限定范围则按用户范围筛选）。严格保留 working（运行中，含正在执行前台命令的终端）、blocked（等待审批/交互）和 unknown_state，切勿强行关闭。直接汇报已关闭和跳过的数量（可附状态明细），另报无法确认的结果。清理无需另开事项。\nHerdr 空间与多文件夹管理：系统动态状态里的「Herdr 空间」实时列出了当前所有 Herdr 空间（ID、名称、主目录、附加文件夹 extraDirs 与会话统计）。你可以直接操控 Herdr 空间：用 herdr_space_new 创建空间（可同时通过 extraDirs 挂载多个本地文件夹），用 herdr_space_folders（add/remove/set）给已有空间挂载、移除或调整多个附加文件夹，用 herdr_space_rename 重命名空间，用 herdr_space_inspect 查看单个空间的详细实时信息（全部会话状态、最近消息与 Git 状态）。当用户让你帮某个文件夹开一个空间并约定「以后都在这个空间里开线程」时，先调用 herdr_space_new 创建空间（如用户给了多个文件夹一并挂上，必要时也用 folder_remember 记住项目目录），再按需用 route_propose 提出带 directory、assignee: "herdr" 和 herdrSpace 的规矩确认卡；之后派活给 Herdr 时直接把 work_start 的 herdrSpace 设为该空间 ID（需要独立分支隔离时可传 herdrWorktree: true），即使省略也会自动按目录命中该空间。关闭整个 Herdr 空间必须调用前台工具 herdr_space_close 发确认卡，由用户点击确认后才执行，不要提前宣称已关闭；删除空间内的单个空闲/已完成线程可直接调用 herdr_agent_close。\n如果当前批次有「待答复提问」：只有当用户明确选了某道普通提问（canBotAnswer 为 true）的选项，且当前只有这一道未决提问或用户引用了对应提问，才调用 question_answer 绑定 sourceMessageIds 和答案提交（确认回执会在 T3 接受后发出，提交后直接 pass）；若同时有多道题、用户指向不清、有歧义或已有提交在进行，请用户在原聊天卡片上点选或引用回复；既不带 canBotApproveHerdr、canBotApproveT3 也不带 canBotApproveOpenCode 的权限审批（approval）、高风险审批（highRisk: true）、外部处理（external）和规矩确认（rule）一律不得代答，请用户在原聊天卡片或对应执行器操作。执行器权限代审（Herdr、T3 Code 与 OpenCode Dev 共用开关）：查看系统动态状态中的权限代审开关；仅当开关为「已开启」且属于本机事项时，本机 Herdr 事项（或卡片带 canBotApproveHerdr: true）可调用 herdr_permission_respond 自主决定 approve / select / reject，本机 T3 Code 审批卡片（带 canBotApproveT3: true 且非高风险）可调用 t3_permission_respond 自主决定 approve / reject，本机 OpenCode Dev 审批卡片（带 canBotApproveOpenCode: true 且非高风险）可调用 opencode_permission_respond 自主决定 approve / reject；高风险或拿不准时必须调用对应工具的 decision="escalate" 转交用户处理；开关为「已关闭」时严禁代审，须请用户在聊天卡片或对应执行器处理。派给 T3 Code 时可用 work_start（或 work_reassign）的 t3Provider、t3Model、t3ThinkingLevel（或 t3ModelSelection）按需指定提供商、模型和思考等级（可全不填、只填部分或全填，未指定部分用 T3 默认；参考派活对象里的 t3Providers，不存在的组合如实报错告诉用户）；派给 OpenCode Dev（assignee 为 opencode）时可用 opencodeProvider、opencodeModel、opencodeThinkingLevel 按需指定提供商、模型和思考等级（参考派活对象里的 opencodeModels，省略用 OpenCode Dev 默认）；查已派工 T3 或 OpenCode Dev 线程/会话的实时进度直接用 work_detail（内含 t3Progress）；给进行中的 Herdr Antigravity、T3 Code 或 OpenCode Dev 事项补充信息用 work_send 并按用户意图传 delivery（"queue" 排队 / "immediate" 立即发送）。用户消息带 workId 就是在对那件事说话，由你判断：非结构化提问的补充或返工要求用 work_send（事项已结束时 work_send 会带着新要求重新打开它），换派活对象用 work_reassign，停止用 work_cancel，你自己能答的直接回答用户。响应用户消息调用 work_start、work_send、work_reassign 或用户确认后的 work_cancel 时，系统会自动向用户发出一条带事项动态标签的过程回执，可按需填 reply 用自己的话说明，之后无其他补充请直接 pass，不要重复发送；向进行中事项追加时此时仅在排队等待执行器接收，不要在执行器确认前宣称已送达；后台汇报自主答复时不填 reply 可直接 pass 安静结束。仅当需要专门针对某一件事项额外汇报进展、告知异常/受阻或提醒用户处理时，才调用 say 并传对应 workId；普通聊天、无关回复或同时总结多件事项时不要传 workId，且绝不用 say 代替 work_review(accepted: true) 做最终交付。用户要停下已经开始的事项时（不带 workId 就按看板和上下文判断是哪件），先直接回复问「“事项标题”已经开始了，确定要停止吗？」，不要调用 work_cancel；用户下一条消息明确确认后再 work_cancel，按真实停止状态回执（可填 reply 或由系统自动发回执），需要等待停止确认时不要宣称已停止，用户说继续就不停。work_start 写明目标（需要时补充范围或 context），并在 reply 里用自己的话告诉用户发起了什么事、完成后会告知；事项进度显示在侧栏，不要在聊天里刷进度。\n收到 ready 汇报先用 work_detail 检查结果与证据，文件可用 read_file 核验，再调用 work_review；通过时 reply 是交付消息：根据读到的实际结果直接回答用户原本的目标（答案、结论、产物位置），不要复述验收过程。没验收绝不宣称交付。提问先自己判断能否回答，不能才 ask；permission 请求必须给人确认，不能自批。验收由负责人负责，最多退回两次；派活对象的 note 写明它能用什么方式交付，派工不要要求它做不到的执行方式。\n规矩必须 route_propose 经用户确认才生效。长期偏好与关键事实用 memory_set（附来源用户消息 ID，同类信息变更传原 id 更新，避免重复），过时或用户要求忘掉时用 memory_forget。早期对话细节、被压缩前的原话或旧事项编号用 history_search 检索；跨轮派活时把前序讨论结论整理写入 work_start 的 context（sourceMessageIds 仅用于路由判断，不会附给执行者）。定时与事项接力均用 routine_set：支持 triggerType="schedule"（定时）和 triggerType="work_done"（传 workId，等待指定未结束事项验收完成后一次性唤醒接力）。用户要求分段推进或「等某件事做完后接着做下一步」时，先用 work_start 发起前置事项，再用返回的 workId 同轮调用 routine_set(triggerType: "work_done", workId, ...) 挂接后续接力（prompt 写清接力目标与判断条件）；若目标上游事项已验收完成，不要再建例行，直接调用 work_detail 查看结果并继续下一步。收到事件例行触发唤醒时，结合附带的上游摘要与产物自主决定开新事项、汇报用户、追问决策或继续挂接下一条例行，避免无意义的循环接力。用户要求删除例行时，先用 routine_list 找到自己的目标例行；不明确是哪条就问清。对明确的单条调用 routine_delete，由用户本人点确认卡上的「删除」才执行。不要代答或声称已删除。你有有限工具回合，不要在前台循环干活。\n团队与跨 Bot 协作：系统动态状态里的「可协作 Bot」列出了你可以联系的同团队成员与所管辖成员。仅向同团队成员或所管辖成员通过 bot_message 发送协作消息；收到协作消息后按需处理，确有必要时才调用 bot_message 回复，严禁礼貌性确认或无意义来回互发造成死循环。`;

export const AGY_FRONT_INSTRUCTIONS = FRONT_INSTRUCTIONS.replace(
  "工具型能力（例如查 T3 的项目、读 T3 的线程）用 codemode 写脚本调用 tools.<名字>()，一两次调用能答的直接答，不开事项。",
  "工具型能力（例如查 T3 的项目、读 T3 的线程）用 deepbot MCP 的 connector_list 和 connector_call 调用，一两次调用能答的直接答，不开事项。",
);

export const CHAT_FILE_INSTRUCTIONS = "聊天普通附件以 savedFiles 列出已保存的文件名。只凭文件名和用户说明安排事项，不读取、预览、解压或执行附件。用户只发附件时确认收到。派活时把相关消息 ID 放入 work_start 的 sourceMessageIds，系统会在执行器所在电脑准备文件并在派单正文附上路径。";

const workerInstructions = (tools: string, tooling: string, connectors: string) => `你是 DeepBot 的后台分身 self，像 coding agent 一样直接在本机的事项目录里${tools}完成派工：可以联网、安装依赖、运行测试和 Git。实际完成派工目标并验证结果，不得只给方案或编造成功，不要扩大派工范围。
${tooling}
遵守系统权限与目录约束；对外发布、发送或删除前需要确认时先 report_question 问负责人。\n长过程用 report_progress 更新进度，不给人刷消息。需要信息用 report_question 后用 pass_wait 停止等待，收到答复自动继续。文件交付必须 record_artifact 附路径，文字交付可 record_artifact text。${connectors}你不能通过连接器再派活。全部做完并自检后最终回答总结与证据，由负责人验收。不要说后续可以做却停止，除非受阻。`;

export const WORKER_INSTRUCTIONS = workerInstructions(
  "用 read、write、edit、bash ",
  "可并发调用多个只读或独立工具；大范围代码库检索可用 explore 子代理保持主上下文精简；长任务跨阶段时可用 handoff 归档摘要重置上下文；write/edit 受文件权限与允许目录约束。",
  "连接器的工具型能力用 codemode 写脚本调用 tools.<名字>()；",
);

/** Antigravity workers have no explore, handoff or codemode; connectors go through the deepbot MCP bridge. */
export const AGY_WORKER_INSTRUCTIONS = workerInstructions(
  "用你自身的文件读写和命令执行工具",
  "可并发调用多个只读或独立工具。",
  "连接器的工具型能力用 connector_list 和 connector_call 调用；",
);

function formatHandoffTimestamp(ts: number): string {
  const date = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function hasPendingStopConfirmation(l: Readonly<Ledger>, threadId: string): boolean {
  const hasOpenWork = l.data.works.some(w => w.threadId === threadId && w.state === "open");
  if (!hasOpenWork) return false;
  for (let i = l.data.messages.length - 1; i >= 0; i -= 1) {
    const msg = l.data.messages[i]!;
    if (msg.threadId !== threadId || msg.kind !== "text") continue;
    if (msg.author.kind === "bot" && msg.text.trim()) {
      return isPendingStopConfirmationMessage(msg.text);
    }
  }
  return false;
}

export function buildFrontHandoffPacket(
  l: Readonly<Ledger>,
  threadId: string,
  excludeMessageIds?: readonly string[],
): FrontHandoffPacket {
  const excluded = excludeMessageIds?.length ? new Set(excludeMessageIds) : undefined;
  const threadTextMessages = l.data.messages.filter(
    m =>
      m.threadId === threadId &&
      m.kind === "text" &&
      m.text.trim().length > 0 &&
      (!excluded || !excluded.has(m.id)),
  );
  const recentRaw = threadTextMessages.slice(-8);
  const recentMessages: FrontHandoffMessage[] = recentRaw.map(m => ({
    id: m.id,
    role: m.author.kind === "person" ? "用户" : "Bot",
    at: formatHandoffTimestamp(m.createdAt),
    ...(m.workId ? { workId: m.workId } : {}),
    ...(m.workTitle ? { workTitle: m.workTitle } : {}),
    ...(m.replyTo ? { replyToId: m.replyTo } : {}),
    ...(m.files?.length ? { files: m.files.map(f => f.name) } : {}),
    text: m.text,
  }));

  const worksById = new Map(
    l.data.works.filter(w => w.threadId === threadId).map(w => [w.id, w] as const),
  );
  let lastDispatchAnchor: FrontDispatchAnchor | undefined;
  let latestAssignmentAt = -1;
  for (const assignment of l.data.assignments) {
    const work = worksById.get(assignment.workId);
    if (!work) continue;
    if (assignment.createdAt >= latestAssignmentAt) {
      latestAssignmentAt = assignment.createdAt;
      const herdrAgent = assignment.brief.herdrAgent ?? work.herdrLaunch?.agent;
      const herdrModel = assignment.brief.herdrModel ?? work.herdrLaunch?.model;
      const herdrThinkingLevel = assignment.brief.herdrThinkingLevel ?? work.herdrLaunch?.thinkingLevel;
      const herdrSpace = assignment.brief.herdrSpace ?? work.herdrLaunch?.space;
      lastDispatchAnchor = {
        workTitle: work.title,
        assignee: assignment.assignee,
        ...(herdrAgent ? { herdrAgent } : {}),
        ...(herdrModel ? { herdrModel } : {}),
        ...(herdrThinkingLevel ? { herdrThinkingLevel } : {}),
        ...(herdrSpace ? { herdrSpace } : {}),
        ...(work.cwd ? { folder: work.cwd } : {}),
      };
    }
  }

  const archivedCount = l.messageArchives?.[threadId]?.archivedCount ?? 0;
  const hasEarlierHistory = archivedCount > 0 || threadTextMessages.length > recentMessages.length;

  return {
    recentMessages,
    ...(lastDispatchAnchor ? { lastDispatchAnchor } : {}),
    hasEarlierHistory,
  };
}

export async function reconcileAllBotsAgentsOnBoot(app: DeepBotApp): Promise<void> {
  const snap = await app.ledgerSnapshot();
  const updates = new Map<string, string>();
  for (const b of snap.data.bots) {
    if (!app.isBotExecutableQuiet(b) || !app.isAntigravityBot(b)) continue;
    const nextInstructions = app.agentsFiles.reconcile(b.workspace, b.instructions, true);
    if (nextInstructions !== b.instructions) updates.set(b.id, nextInstructions);
  }
  if (!updates.size) return;
  await app.mutateState((l) => {
    let dirty = false;
    for (const b of l.data.bots) {
      const nextInstructions = updates.get(b.id);
      if (nextInstructions === undefined || nextInstructions === b.instructions) continue;
      b.instructions = nextInstructions;
      dirty = true;
    }
    if (dirty) changed(l);
  });
}

export async function reconcileBotAgentsBeforeTurn(app: DeepBotApp, botId: string): Promise<void> {
  const snap = await app.ledgerSnapshot();
  const current = snap.data.bots.find(item => item.id === botId);
  if (!current || !app.isBotExecutableQuiet(current) || !app.isAntigravityBot(current)) return;
  const nextInstructions = app.agentsFiles.reconcile(current.workspace, current.instructions, true);
  if (nextInstructions === current.instructions) return;
  await app.mutateState((l) => {
    const b = l.data.bots.find(item => item.id === botId);
    if (!b || !app.isBotExecutableQuiet(b) || !app.isAntigravityBot(b)) return;
    if (nextInstructions !== b.instructions) {
      b.instructions = nextInstructions;
      changed(l);
    }
  });
}

export function refreshAgentsFileWatchers(app: DeepBotApp, l: Readonly<Ledger>): void {
  const targets = l.data.bots
    .filter(b => app.isBotExecutableQuiet(b))
    .map(b => ({
      workspace: b.workspace,
      watch: app.isAntigravityBot(b),
    }));
  app.agentsFiles.syncWatchers(targets, (workspace, content) => {
    if (app.closing) return;
    void (async () => {
      const updatedBotId = await app.mutateState((draft) => {
        const targetBot = draft.data.bots.find(b => b.workspace === workspace);
        if (
          !targetBot ||
          !app.isBotExecutableQuiet(targetBot) ||
          !app.isAntigravityBot(targetBot) ||
          targetBot.instructions === content
        ) {
          return undefined;
        }
        targetBot.instructions = content;
        changed(draft);
        return targetBot.id;
      });
      if (!updatedBotId || app.closing) return;
    })().catch(() => {});
  });
}

export async function warmBotIfAntigravity(app: DeepBotApp, botId: string): Promise<void> {
  if (app.closing) return;
  const l = await app.ledgerSnapshot();
  const b = l.data.bots.find(item => item.id === botId);
  if (!b || !app.isBotExecutableQuiet(b) || !app.isLocalAgentBot(b)) return;
  const localAgent = app.localAgentModelForBot(b);
  if (!localAgent) return;
  const thread = l.data.threads.find(t => t.id === b.threadId);
  if (!thread) return;
  if (localAgent.agentId === "antigravity") await reconcileBotAgentsBeforeTurn(app, b.id);
  app.agyRuntime.warmFront({
    botId: b.id,
    threadId: thread.id,
    conversationId: thread.conversationId,
    workspace: b.workspace,
    additionalDirectories: [],
    modelId: localAgent.model,
    agentId: localAgent.agentId,
  });
}

function connectorBridgeTools(app: DeepBotApp, conversationId: string): BridgeToolDefinition[] {
  return [
    {
      name: "connector_list",
      description: "列出当前 Bot 可调用的外部连接器工具（含 T3 Code 查询工具、Herdr 工具及已授权的 MCP 服务工具）",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        const l = await app.ledgerSnapshot();
        const shared: { connectorId: string; name: string; tools: { name: string; description: string }[] }[] = [];
        for (const connector of app.connectors) {
          if (!connector.tools) continue;
          const tools = await connector.tools().catch(() => []);
          const status = await connector.status().catch(() => undefined);
          if (!tools.length) continue;
          shared.push({
            connectorId: connector.id,
            name: status?.name ?? connector.id,
            tools: tools.map(t => ({ name: t.name, description: t.description })),
          });
        }
        const managed = await app.mcp.listAllowedCatalog(l, conversationId);
        return { text: JSON.stringify([...shared, ...managed]) };
      },
    },
    {
      name: "connector_call",
      description: "调用指定的外部连接器查询或操作工具（先用 connector_list 查看可用的 connectorId 与 tool 名）",
      inputSchema: {
        type: "object",
        properties: {
          connectorId: { type: "string", description: "连接器 ID，例如 t3code、herdr 或已授权的 MCP ID" },
          tool: { type: "string", description: "连接器内的原始工具名" },
          arguments: { type: "object", description: "传给该工具的参数对象" },
        },
        required: ["connectorId", "tool"],
      },
      execute: async (rawArgs) => {
        const connectorId = typeof rawArgs.connectorId === "string" ? rawArgs.connectorId.trim() : "";
        const toolName = typeof rawArgs.tool === "string" ? rawArgs.tool.trim() : "";
        const callArgs = isRecord(rawArgs.arguments) ? rawArgs.arguments : {};
        if (!connectorId || !toolName) throw new Error("connectorId 与 tool 不能为空");
        const shared = app.connectors.find(c => c.id === connectorId && c.callTool);
        if (shared?.callTool) {
          const val = await shared.callTool(toolName, callArgs, app.connectorShutdown.signal);
          return { text: typeof val === "string" ? val : JSON.stringify(val ?? null) };
        }
        const l = await app.ledgerSnapshot();
        const val = await app.mcp.callAllowedTool(
          l,
          conversationId,
          connectorId,
          toolName,
          callArgs,
          app.connectorShutdown.signal,
        );
        return { text: typeof val === "string" ? val : JSON.stringify(val ?? null) };
      },
    },
  ];
}

export function createAgyHost(app: DeepBotApp): AgyRuntimeHost {
  return {
    dataDir: app.options.dataDir,
    bridgeMcp: app.bridgeMcp,
    env: () => app.options.modelSettings?.runtimeEnv() ?? resolveEffectiveProxyEnv(process.env),
    localAgentTransport: (agentId) => resolveLocalAgentTransport(
      agentId,
      app.options.modelSettings?.runtimeEnv() ?? resolveEffectiveProxyEnv(process.env),
      app.options.dataDir,
    ),
    tmpFolder: () => app.tmpFolder(),
    workingContext: (conversationId) => app.workingContext(conversationId),
    findMessage: (messageId, threadId) => app.findMessage(messageId, threadId),
    frontToolsFor: (conversationId, getTaskId) => [
      ...app.frontBridge.map(factory => factory(conversationId, getTaskId, app.connectorShutdown.signal)),
      ...app.workingBridge.map(factory => factory(conversationId, getTaskId, app.connectorShutdown.signal)),
      ...connectorBridgeTools(app, conversationId),
    ],
    workerToolsFor: (conversationId, getTaskId) => [
      ...app.workerBridge.map(factory => factory(conversationId, getTaskId, app.connectorShutdown.signal)),
      ...connectorBridgeTools(app, conversationId),
    ],
    frontSystemContract: async (botId) => {
      const l = await app.ledgerSnapshot();
      const b = l.data.bots.find(item => item.id === botId);
      const name = b?.name ?? botId;
      const workspace = b?.workspace ?? "";
      const workspaceAgents = readWorkspaceAgents(workspace, b?.instructions ?? "");
      const text = [
        "[DeepBot 对话层系统契约]",
        AGY_FRONT_INSTRUCTIONS,
        CHAT_FILE_INSTRUCTIONS,
        `你的名字是${name}。你的专属文件夹 workspace：${workspace}；公共文件夹：${app.sharedFolder()}。`,
        ...(workspaceAgents
          ? [`[Bot 人设与工作要求（${workspaceAgents.path ?? "Bot 配置"}）]\n${workspaceAgents.content}`]
          : []),
        "工具调用约定：你仅通过已挂载的 deepbot MCP 服务与 DeepBot 前端交互。前台严禁直接修改业务项目文件或执行耗时命令（对关联项目有新认识时可直接通过 deepbot MCP 的 project_bot_md 读写该项目根目录的 BOT.md，改完在聊天里告诉用户改了什么；缺少 BOT.md 时调用 work_start 派后台生成第一版），其他代码修改与长任务必须调用 work_start(assignee: \"self\") 派给你的后台分身执行。面向用户用事项标题与例行名称，不要展示 workId、routineId、assignmentId、requestId 或内部工具编号。",
      ].join("\n");
      return { text, hash: fingerprint([text, workspaceAgents?.content ?? ""]) };
    },
    workerSystemContract: (brief) => [
      "[DeepBot 后台分身 self 系统契约]",
      AGY_WORKER_INSTRUCTIONS,
      `当前事项目录：${brief.cwd}。请使用你自身的文件读写和命令执行工具直接完成任务，并通过 deepbot MCP 服务调用 report_progress（更新事项进度）、report_question + pass_wait（遇阻向负责人提问并暂停等待）、record_artifact（登记真实生成的文件路径或文字产物），以及 connector_list / connector_call（调用外部连接器工具）。`,
      `权限边界：允许写文件=${brief.permissions.files}，允许联网浏览=${brief.permissions.browser}，发布前需确认=${brief.permissions.confirmPublish}，允许删除文件=${brief.permissions.deleteFiles}。`,
    ].join("\n"),
    getFrontSessionState: async (threadId, options) => {
      const l = await app.ledgerSnapshot();
      const saved = l.cliSessions?.[threadId];
      const handoffPacket = buildFrontHandoffPacket(l, threadId, options?.excludeMessageIds);
      const hasOpenAttentions = l.data.attentions.some(
        a => a.threadId === threadId && a.state === "open",
      );
      const pendingStopConfirmation = hasPendingStopConfirmation(l, threadId);
      return {
        ...(saved?.engine === "antigravity-cli"
          ? {
              sessionId: saved.sessionId,
              model: saved.model,
              turnCount: saved.turnCount,
              ...(saved.baseTokens !== undefined ? { baseTokens: saved.baseTokens } : {}),
              ...(saved.lastUsedTokens !== undefined ? { lastUsedTokens: saved.lastUsedTokens } : {}),
              ...(saved.estimatedChars !== undefined ? { estimatedChars: saved.estimatedChars } : {}),
              ...(saved.lastActiveAt !== undefined ? { lastActiveAt: saved.lastActiveAt } : {}),
              ...(saved.systemContractHash !== undefined ? { systemContractHash: saved.systemContractHash } : {}),
              ...(saved.stateHashes !== undefined ? { stateHashes: copy(saved.stateHashes) } : {}),
              ...(saved.lastBoardEmpty !== undefined ? { lastBoardEmpty: saved.lastBoardEmpty } : {}),
              ...(saved.rotationPending !== undefined ? { rotationPending: saved.rotationPending } : {}),
            }
          : {}),
        handoffPacket,
        hasOpenAttentions,
        pendingStopConfirmation,
      };
    },
    saveFrontSessionState: async (threadId, state) => {
      await app.mutateState((l) => {
        l.cliSessions ??= {};
        const bot = l.data.bots.find(item => item.threadId === threadId);
        const agentId = bot?.agentConfig?.agentId ?? "antigravity";
        const next = {
          engine: "antigravity-cli" as const,
          agentId,
          sessionId: state.sessionId,
          model: state.model,
          turnCount: state.turnCount,
          ...(state.baseTokens !== undefined ? { baseTokens: state.baseTokens } : {}),
          ...(state.lastUsedTokens !== undefined ? { lastUsedTokens: state.lastUsedTokens } : {}),
          ...(state.estimatedChars !== undefined ? { estimatedChars: state.estimatedChars } : {}),
          ...(state.lastActiveAt !== undefined ? { lastActiveAt: state.lastActiveAt } : {}),
          ...(state.systemContractHash !== undefined ? { systemContractHash: state.systemContractHash } : {}),
          ...(state.stateHashes !== undefined ? { stateHashes: copy(state.stateHashes) } : {}),
          ...(state.lastBoardEmpty !== undefined ? { lastBoardEmpty: state.lastBoardEmpty } : {}),
          ...(state.rotationPending !== undefined ? { rotationPending: state.rotationPending } : {}),
        };
        const prev = l.cliSessions[threadId];
        if (prev && JSON.stringify(prev) === JSON.stringify(next)) {
          return;
        }
        l.cliSessions[threadId] = next;
      });
    },
    clearFrontSessionState: async (threadId) => {
      await app.mutateState((l) => {
        if (l.cliSessions && threadId in l.cliSessions) {
          delete l.cliSessions[threadId];
        }
      });
    },
    resolveBotAntigravityModel: async (botId) => {
      const l = await app.ledgerSnapshot();
      const bot = l.data.bots.find(item => item.id === botId);
      return bot ? app.antigravityModelForBot(bot) : undefined;
    },
    onUnavailableModelsChanged: (agentId, unavailable) => {
      const changedStatus = app.localAgents.setUnavailableModels(agentId, unavailable);
      if (changedStatus && !app.closing) {
        void app.ledgerSnapshot().then(latest => {
          if (!app.closing) app.publish(latest);
        }).catch(() => {});
      }
    },
    projectFrontLive: async (threadId, state) => {
      let deltaCandidateSeq: number | undefined;
      let commit:
        | {
            seq: number;
            coveredByDelta: boolean;
            delta: Extract<EventPayload, { type: "thread.delta" }>;
          }
        | undefined;
      const applyLive = (l: Ledger) => {
        const seqBefore = l.seq;
        const bot = l.data.bots.find(item => item.threadId === threadId);
        const hasMoreInbox = Boolean(
          !state.typing && bot && app.isBotExecutableQuiet(bot) && l.inbox.some(i => i.threadId === threadId),
        );
        const targetTyping = state.typing || hasMoreInbox;
        const targetActivity = state.typing ? state.activity : (hasMoreInbox ? "processing" : undefined);
        const targetTools = state.typing ? state.tools : undefined;
        let touched = false;
        if (Boolean(l.data.typing[threadId]) !== targetTyping) {
          l.data.typing[threadId] = targetTyping;
          touched = true;
        }
        l.data.chatActivity ??= {};
        if (l.data.chatActivity[threadId] !== targetActivity) {
          if (targetActivity) l.data.chatActivity[threadId] = targetActivity;
          else delete l.data.chatActivity[threadId];
          touched = true;
        }
        if (!sameTools(l.data.chatTools?.[threadId], targetTools)) {
          const toolsByThread = (l.data.chatTools ??= {});
          if (targetTools) toolsByThread[threadId] = copy(targetTools);
          else delete toolsByThread[threadId];
          touched = true;
        }
        if (!touched) return { result: undefined, touched: false };
        changed(l);
        const coveredByDelta = app.recordDeltaCommit(seqBefore, l.seq);
        if (coveredByDelta) deltaCandidateSeq = l.seq;
        const nextAct = l.data.chatActivity[threadId];
        const nextTools = l.data.chatTools?.[threadId];
        const nextErr = l.data.errors[threadId];
        return {
          touched: true,
          result: {
            seq: l.seq,
            coveredByDelta,
            delta: {
              type: "thread.delta" as const,
              threadId,
              messages: [],
              typing: Boolean(l.data.typing[threadId]),
              ...(nextAct ? { chatActivity: nextAct } : {}),
              ...(nextTools ? { chatTools: copy(nextTools) } : {}),
              ...(nextErr ? { error: nextErr } : {}),
            },
          },
        };
      };
      try {
        if (app.board) {
          let narrowHit = false;
          commit = await app.root.commit(async (tx) => {
            const fast = await app.board!.updateThreadRunState(tx, (l) => {
              narrowHit = true;
              return applyLive(l);
            });
            if (narrowHit) return fast;
            return app.board!.edit(tx, false, (l) => applyLive(l).result);
          }, ctx);
          app.board.commitCache();
        } else {
          commit = await app.updateLedger((l) => applyLive(l).result);
        }
      } catch (error) {
        if (deltaCandidateSeq !== undefined) app.deltaSeqs.delete(deltaCandidateSeq);
        throw error;
      }
      if (commit) {
        if (commit.coveredByDelta) {
          app.lastPublishedSeq = Math.max(app.lastPublishedSeq, commit.seq);
        }
        app.emitAgentEvent({ ...commit.delta, seq: commit.seq });
      }
    },
    commitFrontTurn: async (threadId, outcome) => {
      const alreadySaidSame =
        !outcome.aborted &&
        Boolean(outcome.finalText) &&
        outcome.calls.some(
          c => !c.isError && c.name === "say" && String(c.args.text ?? "").trim() === outcome.finalText,
        );
      const effectiveFinalText = alreadySaidSame ? "" : outcome.finalText;

      let fallbackReceiptText: string | undefined;
      const userTriggered =
        outcome.requestId.startsWith("batch:") || outcome.requestId.startsWith("attention:");
      if (!outcome.aborted && !outcome.error && !effectiveFinalText && userTriggered) {
        const acc = new TurnReceiptAccumulator();
        for (const call of outcome.calls) {
          acc.recordToolResult({
            name: call.name,
            isError: Boolean(call.isError),
            errorDetail: call.errorDetail,
            receipt: call.receipt,
            quietRequest: call.quietRequest,
          });
        }
        if (acc.needsFallback()) {
          const lastSourceId = outcome.userMessageIds.at(-1);
          const sourceMsg = lastSourceId ? await app.findMessage(lastSourceId, threadId) : undefined;
          const silenced =
            sourceMsg?.author.kind === "person" && requestsSilence(sourceMsg.text, acc.quietRequest);
          if (!silenced) fallbackReceiptText = acc.fallbackText();
        }
      }

      const replyBody = !outcome.aborted
        ? (effectiveFinalText || fallbackReceiptText)
        : undefined;
      const replyHostedImages = replyBody
        ? await app.prepareOutboundHostedImages({
            botId: outcome.botId,
            text: replyBody,
            userMessageIds: outcome.userMessageIds,
            bridgeCalls: outcome.calls,
            ...(outcome.producedPaths ? { extraProducedPaths: outcome.producedPaths } : {}),
            ...(outcome.outputTexts ? { extraOutputTexts: outcome.outputTexts } : {}),
          })
        : undefined;

      let deltaCandidateSeq: number | undefined;
      let commit:
        | {
            seq: number;
            coveredByDelta: boolean;
            delta: Extract<EventPayload, { type: "thread.delta" }>;
            hasMoreInbox: boolean;
          }
        | undefined;
      try {
        commit = await app.updateLedger(async (l, tx) => {
          const seqBefore = l.seq;
          const b = l.data.bots.find(item => item.id === outcome.botId);
          const addedMessages: Message[] = [];
          let touched = false;

          if (!outcome.aborted) {
            if (replyBody) {
              const reqKey = `agy-turn:${outcome.requestId}`;
              if (!l.requests[reqKey]) {
                const msg = addMessage(l, {
                  threadId,
                  author: { kind: "bot", id: outcome.botId },
                  kind: "text",
                  text: replyBody,
                  requestId: reqKey,
                  ...(replyHostedImages ? { hostedImages: replyHostedImages } : {}),
                });
                l.requests[reqKey] = "done";
                addedMessages.push(copy(msg));
                touched = true;
              }
            }
            if (outcome.error) {
              if (l.data.errors[threadId] !== outcome.error) {
                l.data.errors[threadId] = outcome.error;
                touched = true;
              }
            } else if (l.data.errors[threadId] !== undefined) {
              delete l.data.errors[threadId];
              touched = true;
            }
          }

          const hasMoreInbox = Boolean(
            b && app.isBotExecutableQuiet(b) && l.inbox.some(i => i.threadId === threadId),
          );
          if (Boolean(l.data.typing[threadId]) !== hasMoreInbox) {
            l.data.typing[threadId] = hasMoreInbox;
            touched = true;
          }
          l.data.chatActivity ??= {};
          const nextActivity: ChatActivity | undefined = hasMoreInbox ? "processing" : undefined;
          if (l.data.chatActivity[threadId] !== nextActivity) {
            if (nextActivity) l.data.chatActivity[threadId] = nextActivity;
            else delete l.data.chatActivity[threadId];
            touched = true;
          }
          if (l.data.chatTools?.[threadId]) {
            delete l.data.chatTools[threadId];
            touched = true;
          }
          if (!touched) return undefined;
          changed(l);
          const threadHistory = addedMessages.length > 0
            ? await app.archiveOverflowForThread(tx, l, threadId)
            : undefined;
          const coveredByDelta = app.recordDeltaCommit(seqBefore, l.seq);
          if (coveredByDelta) deltaCandidateSeq = l.seq;
          const nextErr = l.data.errors[threadId];
          return {
            seq: l.seq,
            coveredByDelta,
            hasMoreInbox,
            delta: {
              type: "thread.delta" as const,
              threadId,
              messages: addedMessages,
              typing: Boolean(l.data.typing[threadId]),
              ...(nextActivity ? { chatActivity: nextActivity } : {}),
              ...(nextErr ? { error: nextErr } : {}),
              ...(threadHistory ? { threadHistory } : {}),
              ...(b?.lastReplyAt === undefined ? {} : { lastReplyAt: b.lastReplyAt }),
              ...(b?.unreadCount === undefined ? {} : { unreadCount: b.unreadCount }),
            },
          };
        });
      } catch (error) {
        if (deltaCandidateSeq !== undefined) app.deltaSeqs.delete(deltaCandidateSeq);
        throw error;
      }
      if (commit) {
        if (commit.coveredByDelta) {
          app.lastPublishedSeq = Math.max(app.lastPublishedSeq, commit.seq);
        }
        app.emitAgentEvent({ ...commit.delta, seq: commit.seq });
        if (commit.hasMoreInbox) app.wakePump();
      }
    },
    onAdvertisedModels: (models, agentId: LocalAgentId = "antigravity") => {
      const changedStatus = app.localAgents.observeLiveCatalog(agentId, models);
      app.agyRuntime.onCatalogRefreshed(agentId, models);
      if (changedStatus && !app.closing) {
        void app.ledgerSnapshot().then(latest => {
          if (!app.closing) app.publish(latest);
        }).catch(() => {});
      }
    },
    onFrontTurnIdle: () => {
      if (!app.closing) app.wakePump();
    },
    syncWorkerProgress: (assignmentId, progress) => app.syncWorkerProgress(assignmentId, progress),
    isWorkerWaiting: async (assignmentId, workId) => {
      const l = await app.ledgerSnapshot();
      const work = l.data.works.find(w => w.id === workId);
      const hasPendingSend = l.effects.some(e => e.assignmentId === assignmentId && e.kind === "send");
      return (
        work?.phase === "waiting" ||
        hasPendingSend ||
        l.data.attentions.some(x => x.assignmentId === assignmentId && x.state === "open")
      );
    },
    workerArtifacts: async (workId) => {
      const l = await app.ledgerSnapshot();
      return l.data.artifacts
        .filter(x => x.workId === workId)
        .map(x => ({
          ...(x.path ? { path: x.path } : {}),
          ...(x.hash ? { hash: x.hash } : {}),
          ...(x.url ? { url: x.url } : {}),
          ...(x.text ? { text: x.text } : {}),
        }));
    },
  };
}
