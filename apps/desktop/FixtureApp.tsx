/** Deterministic protocol peer for UI tests only. Production mounts App.tsx and the Rust transport. */
import { host, mount, openUrl, setColorScheme, Storage } from "nsh";
import { isAvailable, Window } from "nsh/desktop";
import { AppShell } from "./ui/AppShell";
import { infoTab, openModal, openWorkDetail, setInfoPanel, settingsSection } from "./ui/state/ui";
import { herdrArchivedChats, herdrChat, herdrConnected, herdrOnline, herdrPrompt, herdrViewMode, herdrWorkspaces, selectedHerdrPaneId, setEmbeddedHerdrOpener } from "./ui/state/herdr";
import { notify, type Feedback } from "./ui/state/feedback";
import { setAgentTransport } from "./ui/services/agent";
import { setDesktopNotificationTransport, type DesktopNotificationActivation } from "./ui/services/desktop-notifications";
import { createDesktopPetStubTransport, setDesktopPetTransport, type PetNativeWindowEvent } from "./ui/services/desktop-pet";
import { createDesktopVoiceStubTransport, setDesktopVoiceTransport } from "./ui/services/desktop-voice";
import { setChatFileSource } from "./ui/services/chat-file-picker";
import { setFolderPickerSource } from "./ui/services/folder-picker";
import { setLocalFileSource, type LocalFileOpenResult, type LocalFileProbeResult } from "./ui/services/local-file";
import { setImageSizeReader } from "./ui/state/chat-images";
import { setT3DesktopOpener } from "./ui/state/t3-thread";
import { setOpenCodeOpener } from "./ui/state/work-context-menu";
import { classifyTextFormat, sanitizeDownloadName, type EventPayload, type FileInspectResult, type HostMessage, type ModelConfig, type SkillEntry, type Snapshot } from "../../packages/agent/src/protocol";
import {
  defaultVoiceConfig,
  desktopProviderLabel,
  silentWav,
  summarizeVoiceConfig,
  VOICE_PROVIDERS,
} from "../shared/voice-config";
import { defaultSettings, emptySnapshot } from "../../packages/agent/src/defaults";
import { decodeHostMessage } from "../../packages/agent/src/wire";
import { isRecord } from "../../packages/agent/src/wire-values";
import { applyBotSupervisor, removeBotFromSupervisorLists } from "../../packages/agent/src/bot/supervisor";
import { deleteBotTeam, removeBotFromTeams, upsertBotTeam } from "../../packages/agent/src/bot/team";

function availableConnector(connector: Snapshot["connectors"][number], details: Pick<Snapshot["connectors"][number], "t3" | "tools" | "opencode">) {
 const { reason: _reason, ...status } = connector;
 return { ...status, ...details, available: true };
}

const bot = { id: "xiaocai", threadId: "dm:xiaocai", name: "小菜", shape: "flower", color: "#9EC5A7", pinned: true, instructions: "协助完成任务", modelConfigId: "default", folders: ["/tmp/deepbot-project"], workspace: "/tmp/deepbot-data/bots/xiaocai/workspace" };
const settings = { ...defaultSettings(), connectedFolders: ["/tmp/deepbot-ui"] };
const { permissions } = settings;
const initial: Snapshot = {
 ...emptySnapshot(), localHost: { hostId: "host-local", label: "本机", platform: "linux" },
 modelConfigs: [{ id: "default", name: "默认模型", provider: "openai", model: "fixture", api: "openai-responses", baseUrl: "", apiKeyEnv: "", useCodexAuth: false, hasApiKey: false }, { id: "second", name: "备用模型", provider: "openai", model: "second", api: "openai-responses", baseUrl: "", apiKeyEnv: "", useCodexAuth: false, hasApiKey: false }], defaultModelConfigId: "default",
 bots: [bot, { ...bot, id: "other", threadId: "dm:other", name: "另一个 Bot", pinned: false }], threads: [],
 messages: [{ id: "m1", threadId: bot.threadId, author: { kind: "person", id: "me" }, kind: "text", text: "整理资料", createdAt: 1, requestId: "seed", workId: "w1" }],
 works: [{ id: "w1", ownerBotId: bot.id, threadId: bot.threadId, title: "整理资料", goal: "整理资料", criteria: ["有结果"], scope: "当前目录", state: "open", phase: "running", revision: 1, artifactIds: [], progress: "正在读取", createdAt: 1, updatedAt: 1, reviewAttempts: 0, sourceMessageIds: ["m1"], assignmentId: "a1", cwd: "/tmp/deepbot-project" }],
 assignments: [{ id: "a1", workId: "w1", assignee: "self", state: "running", attempt: 1, inputIds: [], createdAt: 1,
  brief: { workId: "w1", botId: bot.id, botName: bot.name, threadId: bot.threadId, goal: "整理资料", criteria: ["有结果"],
   scope: "当前目录", cwd: "/tmp/deepbot-project", instructions: "", model: "fixture", provider: "openai",
   permissions, connectedFolders: [], context: "", modelConfigId: "default" },
 }],
 attentions: [{ id: "q1", botId: bot.id, threadId: bot.threadId, workId: "w1", kind: "approval", question: "批准发送这份结果", options: ["批准", "拒绝"], state: "open", action: { kind: "publish", description: "发送结果", content: "测试内容", destination: "测试地址" }, createdAt: 1 }],
 artifacts: [], rules: [], routines: [], memories: [], typing: { [bot.threadId]: true }, errors: {},
 settings,
 connectors: [{ id: "t3code", name: "T3 Code", transport: "mcp", builtin: true, description: "本机 T3 Code", available: false, reason: "T3 Code MCP HTTP 401，密钥无效或缺失", dispatch: { steer: false, cancel: true, reattach: true, permissionRelay: false, stream: false } }, { id: "github", name: "GitHub", transport: "mcp", builtin: false, removable: true, description: "", available: true, tools: 42, mcp: { kind: "http", enabled: true, hasCredential: false, botIds: ["xiaocai"], allowNewBots: false } }],
 localAgents: [
  { id: "antigravity", name: "反重力", command: "agy", description: "本机反重力 CLI 订阅智能体，原生支持文件、图片与工具执行", supported: true, installed: true, commandPath: "/usr/local/bin/agy", models: ["default", "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh", "claude-opus-5-5-medium", "claude-opus-5-5-high"] },
  { id: "claude", name: "Claude Code", command: "claude", description: "本机 Claude Code CLI 订阅智能体，复用本机登录", supported: true, installed: true, commandPath: "/home/swj/.deepbot/tools/claude-code-acp/node_modules/.bin/claude-agent-acp", models: ["default", "claude-sonnet-5-5", "claude-opus-5-5"] },
  { id: "codex", name: "Codex", command: "codex", description: "本机 Codex CLI 订阅智能体，复用本机登录", supported: true, installed: true, commandPath: "/home/swj/.deepbot/tools/codex-acp/node_modules/.bin/codex-acp", models: ["default", "gpt-5.4-codex", "gpt-5.3-codex"] },
 ],
 sharedFolder: "/tmp/deepbot-data/shared",
 skills: [],
 skillsFolder: "/tmp/deepbot-data/skills",
 voiceConfig: summarizeVoiceConfig(defaultVoiceConfig()),
};
let snapshot = initial;
if (host.params.colorScheme === "dark" || host.params.colorScheme === "light") setColorScheme(host.params.colorScheme);
if (host.params.longCards) snapshot = { ...snapshot,
 works: snapshot.works.map(w => ({ ...w, title: "整理资料：用于检查长文卡片标题截断与展开的完整标题", goal: "目标第一段：整理公开资料\n目标第二段：核对关键结论\n目标第三段：保留完整原文\n目标第四段：不要遗漏结尾", criteria: ["完整验收标准"], progress: "进度第一行：已开始\n进度第二行：正在整理\n进度第三行：已核对来源\n进度第四行：完整进度结尾" })),
 artifacts: [{ id: "long-artifact", workId: "w1", name: "资料产物", text: "产物第一行\n产物第二行\n产物第三行\n产物第四行：完整产物结尾", createdAt: 1 }],
 attentions: snapshot.attentions.map(a => ({ ...a, question: "提问第一行：请确认整理方案\n提问第二行：需要核对来源\n提问第三行：请查看动作全文", action: { kind: "publish", description: "发布资料", destination: "测试位置", content: "动作第一行\n动作第二行\n动作第三行：完整动作结尾" } }))
};
if (typeof host.params.botColor === "string") snapshot = { ...snapshot, bots: snapshot.bots.map((b) => ({ ...b, color: host.params.botColor as string })) };
if (host.params.choiceCards) snapshot = { ...snapshot, typing: {}, attentions: [...snapshot.attentions, { id: "q2", botId: bot.id, threadId: bot.threadId, kind: "decision", question: "你现在还在推进水产设计和智能体迁移吗？", options: ["是，正在推进", "已完成", "遇到卡点", "已转做其他任务"], state: "open", createdAt: 2 }] };
if (host.params.t3Cards) {
 const base = { botId: bot.id, threadId: bot.threadId, workId: "w1", assignmentId: "a1", state: "open" as const, createdAt: 2 };
 snapshot = { ...snapshot, typing: {}, attentions: host.params.t3Cards === "before"
   ? [1, 2, 3, 4].map(index => ({ ...base, id: `t3-legacy-${index}`, kind: "external", question: "等你 · 去 T3 Code 回答或批准", options: ["已在对方那边确认"] }))
   : [
     { ...base, id: "t3-approval", kind: "approval", question: "T3 Code 请求执行命令", options: ["批准", "拒绝"],
       action: { kind: "command", description: "执行命令", content: "git push origin release" }, remoteRequest: { kind: "approval", options: ["批准", "拒绝"] } },
     { ...base, id: "t3-question", kind: "decision", question: "T3 Code 有几个问题要确认", options: [], remoteRequest: { kind: "question", questions: [
       { id: "branch", question: "本次验收用哪个分支？", options: [{label: "开发分支", value: "dev"}, {label: "发布分支", value: "release"}], allowCustomAnswer: false },
       { id: "tests", question: "要运行哪些本地检查？", options: [{label: "类型检查", value: "check"}, {label: "界面测试", value: "ui"}], multiSelect: true, allowCustomAnswer: false },
     ] } },
   ] };
}
if (host.params.botAnsweredCard) {
  snapshot = { ...snapshot, typing: {}, attentions: [
    { id: "t3-bot-answered", botId: bot.id, threadId: bot.threadId, workId: "w1", assignmentId: "a1", kind: "decision",
      question: "我的复述对吗？可以开始吗？", options: [], state: "resolved", value: "对，按这个做",
      answeredVia: { kind: "bot", messageIds: ["m1"] }, createdAt: 3,
      remoteRequest: { kind: "question", questions: [
        { id: "confirm", question: "我的复述对吗？可以开始吗？", options: [{ label: "对，按这个做", value: "ok" }, { label: "直接改主工作区", value: "direct" }] },
      ] } },
  ] };
}
if (host.params.herdrSpaceCloseCard) {
  snapshot = {
    ...snapshot,
    typing: {},
    attentions: [
      {
        id: "herdr-close-1",
        botId: bot.id,
        threadId: bot.threadId,
        kind: "approval",
        question: "确认关闭 Herdr 空间「支付联调」？",
        options: ["关闭空间", "取消"],
        state: "open",
        createdAt: 4,
        herdrSpaceClose: {
          spaceId: "hc:ws1",
          name: "支付联调",
          folder: "/home/swj/project/backend",
          extraDirs: ["/home/swj/project/frontend"],
          paneCount: 2,
          activeCount: 1,
        },
      },
    ],
  };
}
if (host.params.t3ThreadLink === true || typeof host.params.t3ThreadLink === "string") {
 const url = typeof host.params.t3ThreadLink === "string" ? host.params.t3ThreadLink : "https://app.t3.codes/threads/test-environment/mcp%3Atest-thread";
 const assignee = host.params.t3RemoteLink ? "t3-remote-test" : "t3code";
 const sessionRef = { id: "a1", assignee, url, conversationId: typeof host.params.t3ThreadId === "string" ? host.params.t3ThreadId : "mcp:test-thread" };
 snapshot = { ...snapshot, typing: {}, connectors: snapshot.connectors.map(connector => connector.id === "t3code"
   ? { ...connector, t3: { runtimeMode: "full-access", approvalAvailable: false, desktopLocal: !host.params.t3NonlocalEndpoint } } : connector),
   assignments: snapshot.assignments.map(assignment => ({
   ...assignment, assignee, ...(!host.params.t3UnmappedLink ? { sessionRef } : {}),
 })), attentions: [{ id: "t3-link", botId: bot.id, threadId: bot.threadId, workId: "w1", assignmentId: "a1",
   question: "请在 T3 Code 处理待回复请求", kind: "external", state: "open", options: [], createdAt: 2,
   remoteRequest: { kind: "external" }, externalUrl: url,
 }, { id: "ordinary-link", botId: bot.id, threadId: bot.threadId, question: "查看外部页面", kind: "external",
   state: "open", options: [], createdAt: 3, externalUrl: "https://example.com/article",
 }] };
}
if (host.params.t3RemoteConnector) {
 snapshot = {
  ...snapshot,
  connectors: [
   ...snapshot.connectors,
   {
    id: "t3-remote-test",
    name: "测试办公机",
    transport: "mcp",
    builtin: false,
    removable: true,
    description: "远端 T3 Code",
    available: true,
    dispatch: { steer: true, cancel: true, reattach: true, permissionRelay: false, stream: false },
    t3: { runtimeMode: "full-access", approvalAvailable: false, desktopLocal: false },
    remoteT3: { url: "https://remote.t3.example/mcp", enabled: true, hasApprovalCredential: false },
   },
  ],
 };
}
if (host.params.t3WorkSession === true || typeof host.params.t3WorkSession === "string") {
 const url = typeof host.params.t3WorkSession === "string" ? host.params.t3WorkSession : "https://app.t3.codes/threads/test-environment/mcp%3Atest-thread";
 const assignee = typeof host.params.t3Assignee === "string" ? host.params.t3Assignee : host.params.t3RemoteLink ? "t3-remote-test" : "t3code";
 const sessionAssignee = typeof host.params.t3SessionAssignee === "string" ? host.params.t3SessionAssignee : assignee;
 const phase = host.params.t3WorkPhase === "queued" || host.params.t3WorkPhase === "done" ? host.params.t3WorkPhase : "running";
 const workState = phase === "done" ? "ended" : "open";
 const assignmentState = phase === "queued" ? "pending" : phase === "done" ? "ended" : "running";
 const sessionRef = {
  id: "a1",
  assignee: sessionAssignee,
  url,
  conversationId: typeof host.params.t3ThreadId === "string" ? host.params.t3ThreadId : "mcp:test-thread",
 };
 const t3Details = host.params.t3MissingDesktopLocal
  ? { runtimeMode: "full-access" as const, approvalAvailable: false }
  : { runtimeMode: "full-access" as const, approvalAvailable: false, desktopLocal: !host.params.t3NonlocalEndpoint };
 snapshot = {
  ...snapshot,
  typing: {},
  attentions: [],
  connectors: snapshot.connectors.map(connector => connector.id === "t3code"
   ? availableConnector(connector, { t3: t3Details })
   : connector),
  works: snapshot.works.map(w => w.id === "w1" ? { ...w, phase, state: workState, ...(phase === "done" ? { outcome: "done" as const } : {}) } : w),
  assignments: snapshot.assignments.map(assignment => ({
   ...assignment,
   assignee,
   state: assignmentState,
   ...(!host.params.t3UnmappedLink ? { sessionRef } : {}),
  })),
 };
}
if (host.params.herdrWorkSession === true || typeof host.params.herdrWorkSession === "string") {
 const remoteMachine = typeof host.params.herdrRemoteMachine === "string" ? host.params.herdrRemoteMachine : undefined;
 const assignee = remoteMachine ? `herdr:${remoteMachine}` : "herdr";
 const terminal = typeof host.params.herdrTerminal === "string"
  ? host.params.herdrTerminal
  : typeof host.params.herdrWorkSession === "string"
   ? host.params.herdrWorkSession
   : remoteMachine ? `${remoteMachine}/t3` : "t9";
 const phase = host.params.herdrWorkPhase === "queued" || host.params.herdrWorkPhase === "done" ? host.params.herdrWorkPhase : "running";
 const workState = phase === "done" ? "ended" : "open";
 const assignmentState = phase === "queued" ? "pending" : phase === "done" ? "ended" : "running";
 const unavailable = host.params.herdrUnavailable === true || typeof host.params.herdrUnavailable === "string";
 const desktopAvailable = !host.params.herdrDesktopUnavailable;
 const sessionAssignee = typeof host.params.herdrSessionAssignee === "string" ? host.params.herdrSessionAssignee : assignee;
 const remoteCwd = typeof host.params.herdrRemoteCwd === "string" ? host.params.herdrRemoteCwd : undefined;
 const sessionRef = { id: "a1", assignee: sessionAssignee, conversationId: terminal, ...(remoteCwd ? { remoteCwd } : {}) };
 const herdrConnector: Snapshot["connectors"][number] = {
  id: assignee,
  name: remoteMachine ? `Herdr · ${remoteMachine}` : "Herdr",
  transport: "mcp",
  builtin: true,
  description: remoteMachine ? `经本机 herdr-core 联邦连接到远端机器 ${remoteMachine}` : "通过内置 Herdr（herdr-core）管理工作区并启动智能体",
  available: !unavailable,
  ...(unavailable
   ? { reason: typeof host.params.herdrUnavailable === "string" ? host.params.herdrUnavailable : "未找到 hc，请先安装 Herdr" }
   : remoteMachine ? {} : { tools: 10 }),
  dispatch: { steer: true, cancel: true, reattach: true, permissionRelay: false, stream: true },
  herdr: {
   controlExisting: false,
   desktopAvailable,
   agents: [{ id: "claude", name: "Claude Code", models: ["opus"], installed: true }],
   ...(remoteMachine ? { machine: remoteMachine, machineState: unavailable ? "unreachable" as const : "connected" as const, machineHost: `${remoteMachine}.example.internal` } : {}),
  },
 };
 snapshot = {
  ...snapshot,
  typing: {},
  attentions: [],
  connectors: [...snapshot.connectors.filter(connector => connector.id !== assignee), herdrConnector],
  works: snapshot.works.map(w => w.id === "w1" ? { ...w, ...(remoteMachine ? { cwd: remoteCwd ?? "" } : {}), phase, state: workState, ...(phase === "done" ? { outcome: "done" as const } : {}) } : w),
  assignments: snapshot.assignments.map(assignment => ({
   ...assignment,
   assignee,
   state: assignmentState,
   ...(!host.params.herdrUnbound ? { sessionRef } : {}),
  })),
 };
}
if (host.params.t3Connections) snapshot = { ...snapshot, typing: {}, connectors: snapshot.connectors.map(connector => connector.id === "t3code"
 ? availableConnector(connector, { t3: { runtimeMode: "full-access", grantedMode: "full-access", approvalAvailable: true } }) : connector) };
if (host.params.floatingHeader) snapshot = { ...snapshot, attentions: [], typing: {}, messages: Array.from({ length: 14 }, (_, index) => ({ id: `floating-${index}`, threadId: bot.threadId, author: { kind: "bot" as const, id: bot.id }, kind: "text" as const, text: `第 ${index + 1} 条对话\n这是用于核对悬浮效果的对话文本。滚动时，消息从 Bot 胶囊下方经过，图标和名称保持在顶部。\n\n页面优化完成后，检查胶囊周围仍能看到消息内容。`, createdAt: index + 1, requestId: `floating-${index}` })) };
if (host.params.quotedReplies) snapshot = { ...snapshot, attentions: [], typing: {}, messages: [
 ...snapshot.messages,
 { id: "quote-long", threadId: bot.threadId, author: { kind: "bot" as const, id: bot.id }, kind: "text" as const, text: "下面这段可以直接用来申诉：\nI am very upset about the recent billing error and would like a full review.", createdAt: 2, requestId: "fixture-quote-long" },
 { id: "quote-short", threadId: bot.threadId, author: { kind: "bot" as const, id: bot.id }, kind: "text" as const, text: "好的", createdAt: 3, requestId: "fixture-quote-short" },
 { id: "quote-image", threadId: bot.threadId, author: { kind: "bot" as const, id: bot.id }, kind: "text" as const, text: "", createdAt: 4, requestId: "fixture-quote-image", images: [{ id: "img-1", name: "shot.png", mimeType: "image/png" }] },
 { id: "orphan-reply", threadId: bot.threadId, author: { kind: "person" as const, id: "me" }, kind: "text" as const, text: "孤立引用", createdAt: 5, requestId: "fixture-orphan-reply", replyTo: "missing-message" },
] };
if (host.params.botConfiguration) snapshot = { ...snapshot, modelConfigs: snapshot.modelConfigs.map(c => c.id === "default" ? { ...c, name: "deepseek/deepseek-flash · 专用模型配置" } : c) };
if (host.params.panelActions) snapshot = { ...snapshot,
 artifacts: [{ id: "file-artifact", workId: "w1", name: "资料汇总.md", path: "/tmp/deepbot-project/资料汇总.md", createdAt: 1 }, { id: "link-artifact", workId: "w1", name: "参考链接", url: "https://nsh.dev", createdAt: 2 }],
 routines: [{ id: "r1", botId: bot.id, name: "每日整理", prompt: "整理资料", enabled: true, trigger: { kind: "schedule", nextRunAt: 0 } }],
 memories: [{ id: "mem1", botId: bot.id, text: "用中文回复", sourceMessageIds: [], revision: 1 }, { id: "mem-other", botId: "other", text: "另一个 Bot 的记忆", sourceMessageIds: [], revision: 1 }]
};
if (typeof host.params.previewImage === "string") snapshot = { ...snapshot, artifacts: [
 ...snapshot.artifacts,
 { id: "image-artifact", workId: "w1", name: "封面.png", path: "/tmp/deepbot-project/封面.png", createdAt: 3 },
] };
if (typeof host.params.previewVideo === "string") snapshot = { ...snapshot, artifacts: [
 ...snapshot.artifacts,
 { id: "video-artifact", workId: "w1", name: "演示.mp4", path: "/tmp/deepbot-project/演示.mp4", createdAt: 4 },
] };
if (Array.isArray(host.params.artifacts)) {
 snapshot = {
  ...snapshot,
  artifacts: host.params.artifacts as Snapshot["artifacts"],
 };
}
if (Array.isArray(host.params.messages)) {
 snapshot = {
  ...snapshot,
  attentions: [],
  typing: {},
  messages: host.params.messages as Snapshot["messages"],
 };
}
if (Array.isArray(host.params.works)) {
 snapshot = {
  ...snapshot,
  works: host.params.works as Snapshot["works"],
 };
}
if (host.params.singleModel) snapshot = { ...snapshot, modelConfigs: snapshot.modelConfigs.slice(0, 1) };
if (typeof host.params.modelInUse === "boolean" && host.params.modelInUse) snapshot = { ...snapshot, assignments: snapshot.assignments.map(a => ({ ...a, brief: { ...a.brief, modelConfigId: "second" } })) };
if (Array.isArray(host.params.skills)) snapshot = { ...snapshot, skills: host.params.skills as SkillEntry[] };
if (typeof host.params.skillsFolder === "string") snapshot = { ...snapshot, skillsFolder: host.params.skillsFolder };
if (typeof host.params.unavailableAgentModel === "string") {
 const badModel = host.params.unavailableAgentModel;
 snapshot = {
  ...snapshot,
  bots: snapshot.bots.map((b) =>
   b.id === "xiaocai" ? { ...b, agentConfig: { agentId: "antigravity", model: badModel } } : b,
  ),
  localAgents: (snapshot.localAgents ?? []).map((a) =>
   a.id === "antigravity"
    ? {
       ...a,
       modelsUpdatedAt: Date.now(),
       unavailableModels: host.params.markUnavailableInBreaker ? [badModel] : [],
       ...(host.params.degradedAgentCatalog
        ? { catalogDegraded: true, reason: "本次刷新未获取到具体模型，暂时沿用上次可用列表" }
        : {}),
      }
    : a,
  ),
 };
} else if (host.params.degradedAgentCatalog) {
 snapshot = {
  ...snapshot,
  bots: snapshot.bots.map((b) =>
   b.id === "xiaocai" ? { ...b, agentConfig: { agentId: "antigravity", model: "gemini-4-neon-high" } } : b,
  ),
  localAgents: (snapshot.localAgents ?? []).map((a) =>
   a.id === "antigravity"
    ? {
       ...a,
       modelsUpdatedAt: Date.now(),
       catalogDegraded: true,
       reason: "本次刷新未获取到具体模型，暂时沿用上次可用列表",
      }
    : a,
  ),
 };
}
if (isRecord(host.params.botSkillIds)) {
 const map = host.params.botSkillIds;
 snapshot = {
  ...snapshot,
  bots: snapshot.bots.map(b => Array.isArray(map[b.id]) ? { ...b, skillIds: map[b.id] as string[] } : b),
 };
}
if (Array.isArray(host.params.defaultSkillIds)) {
 snapshot = {
  ...snapshot,
  settings: { ...snapshot.settings, defaultSkillIds: host.params.defaultSkillIds as string[] },
 };
}
if (host.params.guestBot) {
 snapshot = {
  ...snapshot,
  bots: [
   ...snapshot.bots,
   {
    ...bot,
    id: "guest-bot",
    threadId: "dm:guest-bot",
    name: "分享来的 Bot",
    pinned: false,
    share: { role: "guest" as const, grantId: "g-1", ownerAccountId: "acct:owner", ownerName: "好友", hostLabel: "好友电脑" },
   },
  ],
 };
}
let pickedFolderResult: unknown = host.params.pickedFolder;
host.on("set-picked-folder", (value) => { pickedFolderResult = value; });
let pickedFileResult: unknown = host.params.pickedFile;
host.on("set-picked-file", (value) => { pickedFileResult = value; });
let pickedSaveFileResult: unknown = host.params.pickedSaveFile;
host.on("set-picked-save-file", (value) => { pickedSaveFileResult = value; });
const saveFileCalls: { title?: string; defaultName?: string }[] = [];
setFolderPickerSource({
 pick: async () => {
  if (isRecord(pickedFolderResult) && typeof pickedFolderResult.error === "string") {
   throw new Error(pickedFolderResult.error);
  }
  return typeof pickedFolderResult === "string" ? pickedFolderResult : null;
 },
 pickFile: async () => {
  if (isRecord(pickedFileResult) && typeof pickedFileResult.error === "string") {
   throw new Error(pickedFileResult.error);
  }
  return typeof pickedFileResult === "string" ? pickedFileResult : null;
 },
 saveFile: async (title, defaultName) => {
  saveFileCalls.push({ ...(title !== undefined ? { title } : {}), ...(defaultName !== undefined ? { defaultName } : {}) });
  void Storage.setItem("saveFileCalls", JSON.stringify(saveFileCalls));
  if (isRecord(pickedSaveFileResult) && typeof pickedSaveFileResult.error === "string") {
   throw new Error(pickedSaveFileResult.error);
  }
  if (typeof pickedSaveFileResult === "string") return pickedSaveFileResult;
  if (isRecord(pickedSaveFileResult) && pickedSaveFileResult.auto === true) {
   return `/tmp/saved/${defaultName || "download"}`;
  }
  return null;
 },
});
const fixturePngDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC";
const pastedChatFiles = host.params.pastedChatFiles;
if (isRecord(pastedChatFiles)) setChatFileSource({
 pick: async () => [],
 readPasted: async uris => uris.map(uri => {
  const file = pastedChatFiles[uri];
  if (!isRecord(file) || typeof file.name !== "string" || typeof file.data !== "string" || typeof file.size !== "number")
   throw new Error("无法读取测试附件");
  return { name: file.name, data: file.data, size: file.size };
 }),
});
setImageSizeReader(async (src) => {
 const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(src);
 if (!match) throw new Error("invalid image data url");
 if (match[1] === "image/png") {
  const raw = atob(match[2]!);
  if (raw.length < 24) throw new Error("invalid png");
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < sig.length; i++) if (raw.charCodeAt(i) !== sig[i]) throw new Error("invalid png signature");
  const u32 = (off: number) => ((raw.charCodeAt(off) << 24) | (raw.charCodeAt(off + 1) << 16) | (raw.charCodeAt(off + 2) << 8) | raw.charCodeAt(off + 3)) >>> 0;
  const width = u32(16), height = u32(20);
  if (!width || !height) throw new Error("empty png");
  return { width, height };
 }
 return { width: 1, height: 1 };
});
const archivedByThread = new Map<string, Snapshot["messages"][number][]>();
if (isRecord(host.params.archivedMessages)) {
  const threadHistory: NonNullable<Snapshot["threadHistory"]> = { ...(snapshot.threadHistory ?? {}) };
  for (const [tid, list] of Object.entries(host.params.archivedMessages)) {
    if (!Array.isArray(list)) continue;
    const msgs = list as Snapshot["messages"][number][];
    archivedByThread.set(tid, msgs);
    const liveFirst = snapshot.messages.find((m) => m.threadId === tid)?.id;
    threadHistory[tid] = {
      hasMore: msgs.length > 0,
      archivedCount: msgs.length,
      ...(liveFirst ? { oldestMessageId: liveFirst } : {}),
    };
  }
  snapshot = { ...snapshot, threadHistory };
}
if (host.params.longHistory) {
  const makeMsg = (tid: string, bid: string, i: number, extra: Partial<Snapshot["messages"][number]> = {}): Snapshot["messages"][number] => ({
    id: `long-${bid}-${String(i).padStart(3, "0")}`,
    threadId: tid,
    author: i % 2 === 0 ? { kind: "person", id: "me" } : { kind: "bot", id: bid },
    kind: "text",
    text: `${bid} 第 ${i + 1} 条消息`,
    createdAt: 1000 + i * 10,
    requestId: `req-${bid}-${i}`,
    ...extra,
  });
  const xiaocaiAll = Array.from({ length: 120 }, (_, i) => {
    if (i === 5) return makeMsg("dm:xiaocai", "xiaocai", i, { text: "第 6 条历史原话\n带换行摘要" });
    if (i === 60) return makeMsg("dm:xiaocai", "xiaocai", i, { text: "旧图", images: [{ id: "img-old", name: "old.png", mimeType: "image/png" }] });
    if (i === 115) return makeMsg("dm:xiaocai", "xiaocai", i, { text: "近期图片", images: [{ id: "img-recent", name: "recent.png", mimeType: "image/png" }] });
    if (i === 118) return makeMsg("dm:xiaocai", "xiaocai", i, { author: { kind: "person", id: "me" }, text: "跨页引用测试", replyTo: "long-xiaocai-005", replyText: "第 6 条历史原话 带换行摘要" });
    return makeMsg("dm:xiaocai", "xiaocai", i);
  });
  const otherAll = Array.from({ length: 90 }, (_, i) => {
    if (i === 85) return makeMsg("dm:other", "other", i, { text: "另一个图", images: [{ id: "img-other", name: "other.png", mimeType: "image/png" }] });
    return makeMsg("dm:other", "other", i);
  });
  archivedByThread.set("dm:xiaocai", xiaocaiAll.slice(0, 80));
  archivedByThread.set("dm:other", otherAll.slice(0, 50));
  const live = [...xiaocaiAll.slice(80), ...otherAll.slice(50)];
  snapshot = {
    ...snapshot,
    attentions: [],
    typing: {},
    messages: live,
    threadHistory: {
      "dm:xiaocai": { hasMore: true, archivedCount: 80, oldestMessageId: xiaocaiAll[80]!.id },
      "dm:other": { hasMore: true, archivedCount: 50, oldestMessageId: otherAll[50]!.id },
    },
  };
}
let seq = 0;
const queue: (string | null)[] = [];
let receive: ((line: string | null) => void) | undefined;
function pushLine(line: string | null) {
 if (receive) { const next = receive; receive = undefined; next(line); } else queue.push(line);
}
function push(event: EventPayload | null) {
 pushLine(event === null ? null : JSON.stringify({ ...event, seq: ++seq }));
}
const commands: HostMessage[] = [];
let failNext = false;
let failModel = false;
let failHistory = false;
let failImage = false;
let delayImageSendsMs = 0;
let failImageSendCount = 0;
let herdrOpenFail: boolean | string = host.params.herdrOpenFail === true || typeof host.params.herdrOpenFail === "string" ? host.params.herdrOpenFail : false;
const failedInlineOnce = new Set<string>();
const pendingFixturePreviews = new Set<string>();
const pendingInlinePreviewMeta = new Map<string, { imageKey: string; content: string; name: string }>();
const pendingFixtureDownloads = new Map<string, ReturnType<typeof setTimeout>>();
host.on("release-pending-inline-images", (value) => {
 const opts = isRecord(value) ? value : {};
 const targetKey = typeof opts.imageKey === "string" ? opts.imageKey : undefined;
 const err = typeof opts.error === "string" ? opts.error : undefined;
 for (const [reqId, meta] of [...pendingInlinePreviewMeta.entries()]) {
  if (targetKey && meta.imageKey !== targetKey) continue;
  pendingInlinePreviewMeta.delete(reqId);
  pendingFixturePreviews.delete(reqId);
  if (err) {
   push({ type: "error", requestId: reqId, message: err });
  } else {
   const content = typeof opts.content === "string" ? opts.content : meta.content;
   push({ type: "preview.ready", requestId: reqId, file: { content, meta: { kind: "image", mime: "image/png", name: meta.name, originalBytes: content.length, bytes: content.length, truncated: false, version: "fixture" } } });
  }
 }
});
host.on("info-panel", (open) => setInfoPanel(Boolean(open)));
host.on("fail-model", () => { failModel = true; });
host.on("fail-history-next", () => { failHistory = true; });
host.on("fail-image-next", () => { failImage = true; });
host.on("delay-image-sends", (ms) => { delayImageSendsMs = Number(ms) || 0; });
host.on("fail-image-send", (count) => { failImageSendCount = Number(count ?? 1); });
host.on("feedback", (value) => { const entry = value as Feedback; notify(entry.level, entry.message); });
host.on("fail-next", () => { failNext = true; });
host.on("agent", (event) => { if (isRecord(event)) pushLine(JSON.stringify({ ...event, seq: ++seq })); });
host.on("refresh-snapshot", () => push({ type: "snapshot", snapshot }));
host.on("attach-t3-session", (value) => {
 const details = isRecord(value) ? value : {};
 const assignee = typeof details.assignee === "string" ? details.assignee : "t3code";
 const url = typeof details.url === "string" ? details.url : "https://app.t3.codes/threads/test-environment/mcp%3Atest-thread";
 const conversationId = typeof details.conversationId === "string" ? details.conversationId : "mcp:test-thread";
 snapshot = {
  ...snapshot,
  works: snapshot.works.map(w => w.id === "w1" ? { ...w, phase: "running", revision: w.revision + 1 } : w),
  assignments: snapshot.assignments.map(a => a.id === snapshot.works[0]?.assignmentId
   ? { ...a, state: "running", sessionRef: { id: a.id, assignee, url, conversationId } }
   : a),
 };
 push({ type: "snapshot", snapshot });
});
host.on("attach-herdr-session", (value) => {
 const details = isRecord(value) ? value : {};
 const assignee = typeof details.assignee === "string" ? details.assignee : "herdr";
 const conversationId = typeof details.terminal === "string"
  ? details.terminal
  : typeof details.conversationId === "string"
   ? details.conversationId
   : "t9";
 snapshot = {
  ...snapshot,
  works: snapshot.works.map(w => w.id === "w1" ? { ...w, phase: "running", revision: w.revision + 1 } : w),
  assignments: snapshot.assignments.map(a => a.id === snapshot.works[0]?.assignmentId
   ? { ...a, state: "running", sessionRef: { id: a.id, assignee, conversationId } }
   : a),
 };
 const paneId = conversationId.startsWith("hc:") ? conversationId : `hc:${conversationId}`;
 herdrConnected.set(true);
 herdrOnline.set(true);
 herdrWorkspaces.set([{
  workspace_id: "hc:ws-work",
  name: "deepbot-project",
  cwd: "/tmp/deepbot-project",
  panes: [{
   pane_id: paneId,
   tab_id: `tab:${paneId}`,
   workspace_id: "hc:ws-work",
   workspace_name: "deepbot-project",
   tab_title: conversationId,
   title: `Herdr ${conversationId}`,
   cwd: "/tmp/deepbot-project",
   agent: "claude",
   status: "working",
  }],
 }]);
 push({ type: "snapshot", snapshot });
});
host.on("herdr-open-fail", (value) => {
 herdrOpenFail = value === true || typeof value === "string" ? value : false;
});
host.on("disconnect", () => push(null));
host.on("fatal", () => push({ type: "fatal", message: "后台进程已退出，请重新连接" }));
setAgentTransport({
 start() { if (!host.params.noReady) { push({ type: "ready", version: 2, storage: "fixture" }); push({ type: "snapshot", snapshot }); } },
 next() { return queue.length ? Promise.resolve(queue.shift()!) : new Promise((resolve) => { receive = resolve; }); },
 send(line) {
  const command = decodeHostMessage(JSON.parse(line)); commands.push(command); void Storage.setItem("commands", JSON.stringify(commands));
  if (command.type === "sync" && host.params.manualSync) return;
  if (command.type === "message.open-file" || command.type === "message.reveal-file" || command.type === "message.history.close" || command.type === "connector.herdr.refresh") {
   push({ type: "ack", requestId: command.requestId });
   return;
  }
  if (command.type === "work.open-herdr") {
   if (herdrOpenFail) {
    const message = typeof herdrOpenFail === "string" ? herdrOpenFail : "Herdr 里的终端 t9 已不存在或已关闭";
    push({ type: "error", requestId: command.requestId, message });
    return;
   }
   push({ type: "ack", requestId: command.requestId });
   return;
  }
  if (command.type === "panel.query") {
   if (command.query.close) {
    push({ type: "panel.result", requestId: command.requestId, panel: { version: "" } });
    return;
   }
   if (command.query.after && !command.query.next) return;
   const populated = command.botId === "remote-b";
   if (command.query.topic === "activity") {
    push({
     type: "panel.result",
     requestId: command.requestId,
     panel: {
      version: `v-${command.botId}`,
      reset: true,
      rows: populated ? [
       { id: "rw1", kind: "work", title: "整理跨电脑项目资料", state: "进行中", revision: 1 },
       { id: "rw2", kind: "work", title: "等待确认发布方案", state: "等待", revision: 1 },
      ] : [],
      more: false,
      sections: [
       { title: "即将进行", rows: populated ? ["每日早报", "每周巡检 · 已暂停"] : [] },
       { title: "电脑", rows: ["便携电脑 B"] },
      ],
      moreRoutines: false,
     },
    });
    return;
   }
   push({ type: "panel.result", requestId: command.requestId, panel: { version: "item", reset: true, rows: [], sections: [] } });
   return;
  }
  if (command.type === "message.history") {
   if (failHistory) {
    failHistory = false;
    push({ type: "error", requestId: command.requestId, message: "历史分页加载失败" });
    return;
   }
   const limit = Math.min(100, Math.max(1, Math.trunc(command.limit ?? 40)));
   const archived = archivedByThread.get(command.threadId) ?? [];
   const live = snapshot.messages.filter((m) => m.threadId === command.threadId);
   const combined = [...archived, ...live];
   const cursorIdx = command.beforeMessageId ? combined.findIndex((m) => m.id === command.beforeMessageId) : combined.length;
   const end = cursorIdx >= 0 ? cursorIdx : 0;
   const start = Math.max(0, end - limit);
   const slice = combined.slice(start, end);
   push({
    type: "message.history.loaded",
    requestId: command.requestId,
    threadId: command.threadId,
    messages: slice,
    hasMore: start > 0,
    ...(slice[0] ? { nextCursor: slice[0].id } : {}),
   });
   return;
  }
  if (command.type === "message.image") {
   if (failImage) {
    failImage = false;
    push({ type: "error", requestId: command.requestId, message: "读取图片失败" });
    return;
   }
   const chatImages = isRecord(host.params.chatImages) ? host.params.chatImages : undefined;
   const chatOverride = chatImages?.[command.imageId];
   if (chatOverride !== undefined) {
    if (chatOverride === null || (isRecord(chatOverride) && typeof chatOverride.error === "string")) {
     push({ type: "error", requestId: command.requestId, message: isRecord(chatOverride) && typeof chatOverride.error === "string" ? chatOverride.error : "找不到图片" });
     return;
    }
    const image = typeof chatOverride === "string"
     ? chatOverride
     : isRecord(chatOverride) && typeof chatOverride.content === "string"
      ? chatOverride.content
      : typeof host.params.previewImage === "string"
       ? host.params.previewImage
       : fixturePngDataUrl;
    push({ type: "message.image.loaded", requestId: command.requestId, file: { kind: "image", image } });
    return;
   }
   if (host.params.longHistory || host.params.imageFixture || command.imageId.startsWith("img-uploaded-")) {
    push({ type: "message.image.loaded", requestId: command.requestId, file: { kind: "image", image: fixturePngDataUrl } });
    return;
   }
   push({ type: "error", requestId: command.requestId, message: "找不到图片" });
   return;
  }
  if (command.type === "preview.release") {
   pendingInlinePreviewMeta.delete(command.readId);
   if (pendingFixturePreviews.delete(command.readId)) {
    push({ type: "error", requestId: command.readId, message: "预览已关闭" });
   }
   push({ type: "ack", requestId: command.requestId });
   return;
  }
  if (command.type === "preview.resolve") {
   const source = command.ref.source;
   const image = source.kind === "chatImage" || source.kind === "messageImage" || source.kind === "markdownImage" || (source.kind === "artifact" && source.artifactId === "image-artifact");
   const video = source.kind === "artifact" && source.artifactId === "video-artifact";
   const inlineImages = isRecord(host.params.inlineImages) ? host.params.inlineImages : undefined;
   if (source.kind === "chatImage") {
    const chatImages = isRecord(host.params.chatImages) ? host.params.chatImages : undefined;
    const override = chatImages?.[source.imageId];
    if (override === null || (isRecord(override) && typeof override.error === "string")) {
     push({ type: "error", requestId: command.requestId, message: isRecord(override) && typeof override.error === "string" ? override.error : "找不到图片" });
     return;
    }
    const archived = Array.from(archivedByThread.values()).flat();
    const msgImage = [...archived, ...snapshot.messages]
     .find(m => m.id === source.messageId)
     ?.images?.find(item => item.id === source.imageId);
    const content = typeof override === "string"
     ? override
     : isRecord(override) && typeof override.content === "string"
      ? override.content
      : typeof host.params.previewImage === "string"
       ? host.params.previewImage
       : host.params.imageFixture || host.params.longHistory || source.imageId.startsWith("img-uploaded-") || msgImage
        ? fixturePngDataUrl
        : undefined;
    if (typeof content !== "string") {
     push({ type: "error", requestId: command.requestId, message: "找不到文件" });
     return;
    }
    const name = isRecord(override) && typeof override.name === "string" ? override.name : msgImage?.name || "图片.png";
    push({ type: "preview.ready", requestId: command.requestId, file: { content, meta: { kind: "image", mime: "image/png", name, originalBytes: content.length, bytes: content.length, truncated: false, version: "fixture" } } });
    return;
   }
   if (source.kind === "messageImage" || source.kind === "markdownImage") {
    const override = inlineImages?.[source.imageKey];
    if (isRecord(override) && override.pending === true) {
     const content = typeof override.content === "string"
      ? override.content
      : typeof host.params.previewImage === "string"
       ? host.params.previewImage
       : fixturePngDataUrl;
     const name = typeof override.name === "string" ? override.name : "inline.png";
     pendingFixturePreviews.add(command.requestId);
     pendingInlinePreviewMeta.set(command.requestId, { imageKey: source.imageKey, content, name });
     return;
    }
    if (isRecord(override) && override.failOnce && !failedInlineOnce.has(source.imageKey)) {
     failedInlineOnce.add(source.imageKey);
     push({ type: "error", requestId: command.requestId, message: typeof override.error === "string" ? override.error : "读取图片失败" });
     return;
    }
    if (override === null || (isRecord(override) && !override.failOnce && typeof override.error === "string")) {
     push({ type: "error", requestId: command.requestId, message: isRecord(override) && typeof override.error === "string" ? override.error : "找不到图片" });
     return;
    }
    const content = typeof override === "string"
     ? override
     : isRecord(override) && typeof override.content === "string"
      ? override.content
      : typeof host.params.previewImage === "string"
       ? host.params.previewImage
       : fixturePngDataUrl;
    const name = isRecord(override) && typeof override.name === "string" ? override.name : "inline.png";
    push({ type: "preview.ready", requestId: command.requestId, file: { content, meta: { kind: "image", mime: "image/png", name, originalBytes: content.length, bytes: content.length, truncated: false, version: "fixture" } } });
    return;
   }
   const previewFiles = isRecord(host.params.previewFiles) ? host.params.previewFiles : undefined;
   const previewKey = source.kind === "artifact" ? source.artifactId : source.kind === "messageLink" ? source.linkKey : "";
   const customPreview = previewKey ? previewFiles?.[previewKey] : undefined;
   if (isRecord(customPreview)) {
    if (customPreview.pending === true) {
     pendingFixturePreviews.add(command.requestId);
     return;
    }
    if (typeof customPreview.error === "string") {
     push({
      type: "error",
      requestId: command.requestId,
      message: customPreview.error,
      ...(typeof customPreview.code === "string" ? { code: customPreview.code } : {}),
     });
     return;
    }
    const content = typeof customPreview.content === "string" ? customPreview.content : "";
    const kind = customPreview.kind === "image" || customPreview.kind === "video" || customPreview.kind === "text" ? customPreview.kind : "text";
    const name = typeof customPreview.name === "string" ? customPreview.name : "资料汇总.md";
    const mime = typeof customPreview.mime === "string" ? customPreview.mime : kind === "image" ? "image/png" : kind === "video" ? "video/mp4" : "text/plain";
    const truncated = customPreview.truncated === true;
    push({
     type: "preview.ready",
     requestId: command.requestId,
     file: {
      content,
      meta: {
       kind,
       mime,
       name,
       originalBytes: typeof customPreview.originalBytes === "number" ? customPreview.originalBytes : content.length,
       bytes: content.length,
       truncated,
       version: "fixture",
      },
     },
    });
    return;
   }
   const artifact = source.kind === "artifact" ? snapshot.artifacts.find(a => a.id === source.artifactId) : undefined;
   const value = image ? host.params.previewImage : video ? host.params.previewVideo : artifact && !artifact.path ? artifact.text : host.params.previewText;
   if (typeof value !== "string") push({ type: "error", requestId: command.requestId, message: "找不到文件" });
   else push({ type: "preview.ready", requestId: command.requestId, file: { content: value, meta: {
    kind: image ? "image" : video ? "video" : "text",
    mime: image ? "image/png" : video ? "video/mp4" : "text/markdown",
    name: image ? "封面.png" : video ? "演示.mp4" : "资料汇总.md",
    originalBytes: value.length, bytes: value.length, truncated: false, version: "fixture" } } });
   return;
  }
  if (command.type === "file.inspect") {
   const source = command.ref.source;
   if (source.kind !== "messageLink" && source.kind !== "artifact") {
    push({ type: "error", requestId: command.requestId, message: "不支持识别此文件来源" });
    return;
   }
   const fileInspects = isRecord(host.params.fileInspects) ? host.params.fileInspects : undefined;
   const key = source.kind === "artifact" ? source.artifactId : source.linkKey;
   const override = fileInspects?.[key] ?? fileInspects?.default;
   if (isRecord(override) && typeof override.error === "string") {
    push({ type: "error", requestId: command.requestId, message: override.error });
    return;
   }
   if (isRecord(override)) {
    push({ type: "file.inspected", requestId: command.requestId, info: override as unknown as FileInspectResult });
    return;
   }
   const artifact = source.kind === "artifact" ? snapshot.artifacts.find(a => a.id === source.artifactId) : undefined;
   const name = artifact?.name || "download.txt";
   push({
    type: "file.inspected",
    requestId: command.requestId,
    info: {
     name,
     downloadName: sanitizeDownloadName(name, "download"),
     entryType: "file",
     previewKind: "text",
     textFormat: classifyTextFormat(name),
     mime: "text/plain",
     bytes: 42,
     downloadable: true,
    },
   });
   return;
  }
  if (command.type === "file.download") {
   const source = command.ref.source;
   if (source.kind !== "messageLink" && source.kind !== "artifact") {
    push({ type: "error", requestId: command.requestId, message: "不支持下载此文件来源" });
    return;
   }
   const fileDownloads = isRecord(host.params.fileDownloads) ? host.params.fileDownloads : undefined;
   const fileInspects = isRecord(host.params.fileInspects) ? host.params.fileInspects : undefined;
   const key = source.kind === "artifact" ? source.artifactId : source.linkKey;
   const dlOverride = fileDownloads?.[key] ?? fileDownloads?.default;
   const inspectOverride = fileInspects?.[key] ?? fileInspects?.default;
   const finishDownload = () => {
    pendingFixtureDownloads.delete(command.requestId);
    if (isRecord(dlOverride) && typeof dlOverride.error === "string") {
     push({ type: "error", requestId: command.requestId, message: dlOverride.error });
     return;
    }
    const entryType = isRecord(dlOverride) && (dlOverride.entryType === "directory" || dlOverride.entryType === "file")
     ? dlOverride.entryType
     : isRecord(inspectOverride) && (inspectOverride.entryType === "directory" || inspectOverride.entryType === "file")
      ? inspectOverride.entryType
      : "file";
    const name = isRecord(dlOverride) && typeof dlOverride.name === "string"
     ? dlOverride.name
     : isRecord(inspectOverride) && typeof inspectOverride.downloadName === "string"
      ? inspectOverride.downloadName
      : "download.txt";
    const bytes = isRecord(dlOverride) && typeof dlOverride.bytes === "number"
     ? dlOverride.bytes
     : isRecord(inspectOverride) && typeof inspectOverride.bytes === "number"
      ? inspectOverride.bytes
      : 42;
    if (isRecord(dlOverride) && dlOverride.progress) {
     push({ type: "file.download.progress", requestId: command.requestId, received: Math.max(1, Math.floor(bytes / 2)), total: bytes });
    }
    push({
     type: "file.downloaded",
     requestId: command.requestId,
     path: command.destinationPath,
     name,
     bytes,
     entryType,
    });
   };
   const delayMs = isRecord(dlOverride) && typeof dlOverride.delayMs === "number" ? dlOverride.delayMs : 0;
   if (delayMs > 0) {
    const timer = setTimeout(finishDownload, delayMs);
    pendingFixtureDownloads.set(command.requestId, timer);
   } else {
    finishDownload();
   }
   return;
  }
  if (command.type === "file.download.cancel") {
   const timer = pendingFixtureDownloads.get(command.downloadId);
   if (timer !== undefined) {
    clearTimeout(timer);
    pendingFixtureDownloads.delete(command.downloadId);
   }
   push({ type: "ack", requestId: command.requestId });
   if (timer !== undefined) {
    push({ type: "error", requestId: command.downloadId, message: "下载已取消" });
   }
   return;
  }
  if (command.type === "artifact.preview") {
   const { requestId } = command;
   if (command.artifactId === "image-artifact" && typeof host.params.previewImage === "string") {
    push({ type: "artifact.previewed", requestId, file: { kind: "image", image: host.params.previewImage } });
   } else if (command.artifactId === "file-artifact" && typeof host.params.previewText === "string") {
    push({ type: "artifact.previewed", requestId, file: { kind: "text", text: host.params.previewText, truncated: false } });
   } else {
    push({ type: "error", requestId, message: "找不到文件" });
   }
   return;
  }
  if (command.type === "model.list" || command.type === "model.test") {
   if (failModel) { failModel = false; push({ type: "model.result", requestId: command.requestId, ok: false, message: "拉取失败，可手动填写模型 ID" }); push({ type: "ack", requestId: command.requestId }); return; }
   push({ type: "model.result", requestId: command.requestId, ok: true, message: command.type === "model.list" ? "已拉取 2 个模型" : "连接成功，模型已返回响应", ...(command.type === "model.list" ? { models: ["remote-first", "remote-second"] } : {}) });
   push({ type: "ack", requestId: command.requestId }); return;
  }
  if (command.type === "agent.refresh" || command.type === "agent.test") {
   const agentId = command.agentId ?? "antigravity";
   if (command.type === "agent.refresh" && host.params.restoreAgentOnRefresh) {
    const restoredModel = typeof host.params.unavailableAgentModel === "string" ? host.params.unavailableAgentModel : undefined;
    snapshot = {
     ...snapshot,
     localAgents: (snapshot.localAgents ?? []).map((a) => {
      if (a.id !== agentId) return a;
      const models = restoredModel && !a.models.includes(restoredModel) ? [...a.models, restoredModel] : [...a.models];
      const next = { ...a, models, modelsUpdatedAt: Date.now(), catalogDegraded: false };
      delete next.reason;
      delete next.unavailableModels;
      return next;
     }),
    };
   }
   const target = (snapshot.localAgents ?? []).find((a) => a.id === agentId);
   const agentName = target?.name ?? agentId;
   push({ type: "snapshot", snapshot });
   push({
    type: "local-agent.result",
    requestId: command.requestId,
    agentId,
    ok: true,
    message: command.type === "agent.test" ? `已连接到本机${agentName}（default）` : `已加载${agentName} ${(target?.models.filter((m) => m !== "default").length ?? 0)} 个模型`,
    ...(target?.models ? { models: target.models } : {}),
   });
   push({ type: "ack", requestId: command.requestId });
   return;
  }
  if (command.type === "message.send-images") {
   const finish = () => {
    if (failImageSendCount > 0) {
     failImageSendCount -= 1;
     push({
      type: "error",
      requestId: command.requestId,
      message: "当前 Bot 的模型不支持图片输入，请切换支持图片的模型后重试",
     });
     return;
    }
    const newMsg = {
     id: `img-msg-${command.requestId}`,
     threadId: command.threadId,
     author: { kind: "person" as const, id: "me" as const },
     kind: "text" as const,
     text: command.text,
     createdAt: Date.now(),
     requestId: command.requestId,
     images: command.images.map((item, idx) => ({ id: `img-uploaded-${idx}`, name: item.name, mimeType: "image/png" })),
     ...(command.replyTo === undefined ? {} : { replyTo: command.replyTo }),
     ...(command.workId === undefined ? {} : { workId: command.workId }),
    };
    snapshot = { ...snapshot, messages: [...snapshot.messages, newMsg] };
    push({ type: "thread.delta", threadId: command.threadId, messages: [newMsg], typing: true, chatActivity: "processing" });
    push({ type: "ack", requestId: command.requestId });
   };
   if (delayImageSendsMs > 0) setTimeout(finish, delayImageSendsMs);
   else finish();
   return;
  }
  if (command.type === "message.send" && failNext) { failNext = false; throw new Error("test transport disconnected"); }
  if (command.type === "message.send") {
   const newMsg = {
    id: command.requestId, threadId: command.threadId, author: { kind: "person" as const, id: "me" as const },
    kind: "text" as const, text: command.text, createdAt: Date.now(), requestId: command.requestId,
    ...(command.replyTo === undefined ? {} : { replyTo: command.replyTo }),
    ...(command.workId === undefined ? {} : { workId: command.workId }),
   };
   const nextMessages = [...snapshot.messages, newMsg];
   if (host.params.longHistory) {
    const threadMsgs = nextMessages.filter((m) => m.threadId === command.threadId);
    if (threadMsgs.length > 40) {
     const rolled = threadMsgs[0]!;
     const prevArch = archivedByThread.get(command.threadId) ?? [];
     archivedByThread.set(command.threadId, [...prevArch, rolled]);
     const kept = nextMessages.filter((m) => m.id !== rolled.id);
     const nextOldest = kept.find((m) => m.threadId === command.threadId);
     snapshot = {
      ...snapshot,
      messages: kept,
      threadHistory: {
       ...snapshot.threadHistory,
       [command.threadId]: {
        hasMore: true,
        archivedCount: prevArch.length + 1,
        ...(nextOldest ? { oldestMessageId: nextOldest.id } : {}),
       },
      },
     };
    } else {
     snapshot = { ...snapshot, messages: nextMessages };
    }
   } else {
    snapshot = { ...snapshot, messages: nextMessages };
   }
  }
  if (command.type === "bot.upsert") {
   const old = snapshot.bots.find((b) => b.id === command.bot.id);
   const {
    avatarStyle: rawAvatarStyle,
    avatarExpression: rawAvatarExpression,
    avatarMaterial: rawAvatarMaterial,
    avatarView: rawAvatarView,
    avatarImage: rawAvatarImage,
    agentConfig: rawAgentConfig,
    thinkingLevel: rawThinkingLevel,
    approvalPolicy: rawApprovalPolicy,
    ...restBot
   } = command.bot;
   const next: Snapshot["bots"][number] = { ...bot, pinned: false, createdAt: Date.now(), ...old, ...restBot, threadId: `dm:${command.bot.id}` };
   if (rawAvatarStyle === null) delete next.avatarStyle;
   else if (rawAvatarStyle !== undefined) next.avatarStyle = rawAvatarStyle;
   if (rawAvatarExpression === null) delete next.avatarExpression;
   else if (rawAvatarExpression !== undefined) next.avatarExpression = rawAvatarExpression as NonNullable<Snapshot["bots"][number]["avatarExpression"]>;
   if (rawAvatarMaterial === null) delete next.avatarMaterial;
   else if (rawAvatarMaterial !== undefined) next.avatarMaterial = rawAvatarMaterial as NonNullable<Snapshot["bots"][number]["avatarMaterial"]>;
   if (rawAvatarView === null) delete next.avatarView;
   else if (rawAvatarView !== undefined) next.avatarView = rawAvatarView as NonNullable<Snapshot["bots"][number]["avatarView"]>;
   if (rawAvatarImage === null) delete next.avatarImage;
   else if (rawAvatarImage !== undefined) next.avatarImage = rawAvatarImage;
   if (rawAgentConfig === null) delete next.agentConfig;
   else if (rawAgentConfig !== undefined) next.agentConfig = rawAgentConfig;
   if (rawThinkingLevel === null) delete next.thinkingLevel;
   else if (rawThinkingLevel !== undefined) next.thinkingLevel = rawThinkingLevel;
   if (rawApprovalPolicy === null) delete next.approvalPolicy;
   else if (rawApprovalPolicy !== undefined) next.approvalPolicy = rawApprovalPolicy;
   try {
    applyBotSupervisor(next, command.bot, snapshot.bots);
   } catch (error) {
    push({ type: "error", requestId: command.requestId, message: error instanceof Error ? error.message : String(error) });
    return;
   }
   snapshot = { ...snapshot, bots: [...snapshot.bots.filter((b) => b.id !== command.bot.id), next] };
  }
  if (command.type === "bot.delete") {
   const bots = snapshot.bots.filter((b) => b.id !== command.botId).map((b) => ({ ...b }));
   removeBotFromSupervisorLists(bots, command.botId);
   const teams = (snapshot.teams ?? []).map((t) => ({ ...t, memberBotIds: [...t.memberBotIds] }));
   removeBotFromTeams(teams, command.botId);
   snapshot = { ...snapshot, bots, teams, messages: snapshot.messages.filter((m) => m.threadId !== `dm:${command.botId}`) };
  }
  if (command.type === "team.upsert") {
   const teams = (snapshot.teams ?? []).map((t) => ({ ...t, memberBotIds: [...t.memberBotIds] }));
   try {
    upsertBotTeam(teams, command.team, snapshot.bots, undefined, Date.now(), () => `team-${commands.length}`);
   } catch (error) {
    push({ type: "error", requestId: command.requestId, message: error instanceof Error ? error.message : String(error) });
    return;
   }
   snapshot = { ...snapshot, teams };
  }
  if (command.type === "team.delete") {
   const teams = (snapshot.teams ?? []).map((t) => ({ ...t, memberBotIds: [...t.memberBotIds] }));
   if (!deleteBotTeam(teams, command.teamId)) {
    push({ type: "error", requestId: command.requestId, message: "找不到要解散的团队" });
    return;
   }
   snapshot = { ...snapshot, teams };
  }
  if (command.type === "skill.refresh") {
   push({ type: "snapshot", snapshot });
   push({ type: "ack", requestId: command.requestId });
   return;
  }
  if (command.type === "skill.import") {
   const trimmed = command.sourcePath.trim().replace(/[/\\]+$/, "");
   const base = trimmed.split(/[/\\]/).filter(Boolean).at(-1) ?? "";
   if (!base || base.includes("invalid")) {
    push({ type: "error", requestId: command.requestId, message: "所选目录缺少 SKILL.md" });
    return;
   }
   const existing = snapshot.skills ?? [];
   const conflict = existing.some((s) => s.id === base);
   if (conflict && (!command.conflict || command.conflict === "reject")) {
    push({ type: "error", requestId: command.requestId, code: "SKILL_CONFLICT", message: `技能「${base}」已存在，请选择覆盖或重命名保留` });
    return;
   }
   let finalId = base;
   if (conflict && command.conflict === "rename") {
    let suffix = 2;
    while (existing.some((s) => s.id === `${base}-${suffix}`)) suffix++;
    finalId = `${base}-${suffix}`;
   }
   const entry: SkillEntry = {
    id: finalId,
    name: finalId,
    description: `从 ${trimmed} 导入的技能`,
    health: "ready",
    fileCount: 2,
    totalBytes: 1536,
    updatedAt: Date.now(),
   };
   const nextSkills = [...existing.filter((s) => s.id !== finalId), entry];
   const grantBots = new Set(command.botIds ?? []);
   const nextBots = snapshot.bots.map((b) => {
    if (b.share?.role === "guest" || !grantBots.has(b.id)) return b;
    return { ...b, skillIds: [...new Set([...(b.skillIds ?? []), finalId])] };
   });
   const nextDefaultSkillIds = command.allowNewBots
    ? [...new Set([...(snapshot.settings.defaultSkillIds ?? []), finalId])]
    : snapshot.settings.defaultSkillIds;
   snapshot = {
    ...snapshot,
    skills: nextSkills,
    bots: nextBots,
    settings: { ...snapshot.settings, ...(nextDefaultSkillIds ? { defaultSkillIds: nextDefaultSkillIds } : {}) },
   };
  }
  if (command.type === "skill.delete") {
   const nextDefaultSkillIds = (snapshot.settings.defaultSkillIds ?? []).filter((id) => id !== command.skillId);
   snapshot = {
    ...snapshot,
    skills: (snapshot.skills ?? []).filter((s) => s.id !== command.skillId),
    bots: snapshot.bots.map((b) => {
     const next = (b.skillIds ?? []).filter((id) => id !== command.skillId);
     const { skillIds: _prev, ...rest } = b;
     return next.length ? { ...rest, skillIds: next } : rest;
    }),
    settings: (() => {
     const { defaultSkillIds: _prev, ...rest } = snapshot.settings;
     return nextDefaultSkillIds.length ? { ...rest, defaultSkillIds: nextDefaultSkillIds } : rest;
    })(),
   };
  }
  if (command.type === "skill.access.update") {
   const allowed = new Set(command.botIds);
   const prevDefaults = snapshot.settings.defaultSkillIds ?? [];
   const nextDefaults = command.allowNewBots
    ? [...new Set([...prevDefaults, command.skillId])]
    : prevDefaults.filter((id) => id !== command.skillId);
   snapshot = {
    ...snapshot,
    bots: snapshot.bots.map((b) => {
     if (b.share?.role === "guest") return b;
     const next = allowed.has(b.id)
      ? [...new Set([...(b.skillIds ?? []), command.skillId])]
      : (b.skillIds ?? []).filter((id) => id !== command.skillId);
     const { skillIds: _prev, ...rest } = b;
     return next.length ? { ...rest, skillIds: next } : rest;
    }),
    settings: (() => {
     const { defaultSkillIds: _prev, ...rest } = snapshot.settings;
     return nextDefaults.length ? { ...rest, defaultSkillIds: nextDefaults } : rest;
    })(),
   };
  }
  if (command.type === "bot.skill.set") {
   snapshot = {
    ...snapshot,
    bots: snapshot.bots.map((b) => {
     if (b.id !== command.botId) return b;
     const next = command.enabled
      ? [...new Set([...(b.skillIds ?? []), command.skillId])]
      : (b.skillIds ?? []).filter((id) => id !== command.skillId);
     const { skillIds: _prev, ...rest } = b;
     return next.length ? { ...rest, skillIds: next } : rest;
    }),
   };
  }
  if (command.type === "model.default") snapshot = { ...snapshot, defaultModelConfigId: command.modelConfigId };
  if (command.type === "model.upsert") snapshot = { ...snapshot, modelConfigs: [...snapshot.modelConfigs.filter(c => c.id !== command.config.id), { ...snapshot.modelConfigs.find(c => c.id === command.config.id), ...command.config, hasApiKey: !!command.apiKey || !!snapshot.modelConfigs.find(c => c.id === command.config.id)?.hasApiKey } as ModelConfig] };
  if (command.type === "model.add-many") snapshot = { ...snapshot, modelConfigs: [...snapshot.modelConfigs, ...command.models.map((model, i) => ({ ...command.config, id: `${command.config.id}-${i + 1}`, name: model, model, hasApiKey: !!command.apiKey }))] };
  if (command.type === "model.delete") snapshot = { ...snapshot, modelConfigs: snapshot.modelConfigs.filter(c => c.id !== command.modelConfigId) };
  if (command.type === "connector.delete") snapshot = { ...snapshot, connectors: snapshot.connectors.filter(c => c.id !== command.connectorId) };
  const attached = command.type === "connector.local.connect" && !host.params.noLocalExecutors;
  if (command.type === "connector.t3.link" || (attached && command.connectorId !== "opencode")) {
   if (command.type === "connector.t3.link" && command.link !== "http://localhost:3773/pair#token=ABCD2345WXYZ") {
    push({ type: "error", requestId: command.requestId, message: command.link === "old-sidecar" ? "未知的协议命令" : "T3 Code 配对链接已失效或已用过，请重新创建一条" });
    return;
   }
   snapshot = { ...snapshot, connectors: snapshot.connectors.map(c => c.id === "t3code" ? availableConnector(c, { tools: 3, t3: { runtimeMode: "full-access", approvalAvailable: true, desktopLocal: true, localPort: "3773" } }) : c) };
  }
  if (command.type === "connector.t3.save") {
   snapshot = { ...snapshot, connectors: snapshot.connectors.map(c => c.id === command.connectorId && c.t3
    ? { ...c, name: command.name ?? c.name, t3: { ...c.t3, runtimeMode: command.runtimeMode ?? c.t3.runtimeMode } } : c) };
  }
  if (attached && command.connectorId !== "t3code") {
   snapshot = {
    ...snapshot,
    connectors: snapshot.connectors.map(c => c.id === "opencode" ? availableConnector(c, {
     opencode: {
      activeUrl: "http://127.0.0.1:49374",
      hasPassword: false,
      version: "0.0.0-dev-1427",
      defaultModel: { providerID: "google-ai-plan", modelID: "gemini-4-neon" },
      models: [{ providerID: "google-ai-plan", id: "gemini-4-neon", name: "Gemini 4 Neon", variants: ["low", "high"] }],
     },
    }) : c),
   };
  }
  if (command.type === "attention.reply") {
   snapshot = { ...snapshot, attentions: snapshot.attentions.map((a) => a.id === command.attentionId ? a.remoteRequest ? { ...a, replyPending: true } : { ...a, state: "resolved", value: command.value } : a) };
   if (host.params.t3Cards === "after") setTimeout(() => {
    const value = command.answers ? "开发分支 / 类型检查 / 界面测试" : command.value;
    snapshot = { ...snapshot, attentions: snapshot.attentions.map(a => a.id === command.attentionId ? { ...a, state: "resolved", replyPending: false, value } : a) };
    push({ type: "snapshot", snapshot });
   }, 800);
  }
  if (command.type === "settings.update") snapshot = { ...snapshot, settings: { ...snapshot.settings, ...command.settings } };
  if (command.type === "voice.config.save") {
   const current = snapshot.voiceConfig ?? summarizeVoiceConfig(defaultVoiceConfig());
   const providers = { ...current.providers };
   for (const id of VOICE_PROVIDERS) {
    const patch = command.config.providers?.[id];
    if (!patch) continue;
    const prev = providers[id];
    providers[id] = {
     model: patch.model?.trim() || prev.model,
     endpoint: patch.endpoint?.trim() || prev.endpoint,
     hasApiKey: prev.hasApiKey || Boolean(patch.apiKey?.trim()),
    };
   }
   const nextLocalPath =
    typeof command.config.local?.modelPath === "string"
     ? command.config.local.modelPath.trim()
     : (current.local?.modelPath ?? "");
   snapshot = {
    ...snapshot,
    voiceConfig: {
     provider: command.config.provider,
     language: command.config.language ?? current.language,
     providers,
     ...(nextLocalPath || command.config.provider === "local" ? { local: { modelPath: nextLocalPath } } : {}),
    },
   };
   push({ type: "snapshot", snapshot });
   push({ type: "voice.result", requestId: command.requestId, ok: true, message: "语音识别配置已保存" });
   return;
  }
  if (command.type === "voice.config.test") {
   push({ type: "voice.result", requestId: command.requestId, ok: true, message: `${desktopProviderLabel(command.config.provider)} 连接成功` });
   return;
  }
  if (command.type === "voice.transcribe") {
   const failMsg = typeof host.params.voiceTranscribeError === "string" ? host.params.voiceTranscribeError : "";
   const text = typeof host.params.voiceTranscript === "string" ? host.params.voiceTranscript : "语音转文字测试内容";
   if (failMsg) {
    push({ type: "voice.transcribed", requestId: command.requestId, ok: false, message: failMsg });
   } else {
    push({ type: "voice.transcribed", requestId: command.requestId, ok: true, text });
   }
   return;
  }
  if (command.type === "rule.upsert") {
   const exists = snapshot.rules.some(r => r.id === command.rule.id);
   snapshot = { ...snapshot, rules: exists ? snapshot.rules.map(r => r.id === command.rule.id ? command.rule : r) : [...snapshot.rules, command.rule] };
  }
  if (command.type === "rule.delete") snapshot = { ...snapshot, rules: snapshot.rules.filter(r => r.id !== command.ruleId || r.botId !== command.botId) };
  if (command.type === "routine.upsert") snapshot = { ...snapshot, routines: [...snapshot.routines.filter(r => r.id !== command.routine.id), command.routine] };
  if (command.type === "routine.delete") snapshot = { ...snapshot, routines: snapshot.routines.filter(r => r.id !== command.routineId || r.botId !== command.botId) };
  if (command.type === "memory.upsert") snapshot = { ...snapshot, memories: [...snapshot.memories.filter((m) => m.id !== command.memory.id), command.memory] };
  if (command.type === "memory.delete") snapshot = { ...snapshot, memories: snapshot.memories.filter((m) => m.id !== command.memoryId) };
  if (command.type === "connector.t3.projects") {
   push({ type: "connector.t3.project-list", requestId: command.requestId, projects: [{ id: "p-remote", workspaceRoot: "/remote/project", title: "远端项目" }] });
   push({ type: "ack", requestId: command.requestId });
   return;
  }
  if (command.type === "work.reassign") {
   const work = snapshot.works.find(w => w.id === command.workId);
   const previous = snapshot.assignments.find(a => a.id === work?.assignmentId);
   if (work && previous) {
    const nextId = `a-${commands.length}`;
    const nextAssignment: Snapshot["assignments"][number] = {
     id: nextId,
     workId: previous.workId,
     assignee: command.assignee,
     brief: previous.brief,
     state: "pending",
     attempt: previous.attempt + 1,
     inputIds: [],
     createdAt: Date.now(),
    };
    snapshot = {
     ...snapshot,
     assignments: [...snapshot.assignments.map(a => a.id === previous.id ? { ...a, state: "ended" as const, outcome: "cancelled" as const } : a), nextAssignment],
     works: snapshot.works.map(w => w.id === work.id ? { ...w, assignmentId: nextId, phase: "queued", revision: w.revision + 1 } : w),
    };
   }
  }
  if (command.type === "work.cancel") snapshot = { ...snapshot, works: snapshot.works.map((w) => w.id === command.workId ? { ...w, state: "ended", phase: "cancelled", outcome: "cancelled" } : w) };
  if (command.type === "account.login") {
   const selfId = snapshot.localHost?.hostId ?? "host-local";
   const label = command.deviceLabel?.trim() || snapshot.localHost?.label || "办公电脑 A";
   snapshot = {
    ...snapshot,
    localHost: { hostId: selfId, label, platform: "linux" },
    account: { loggedIn: true, coordinatorUrl: command.coordinatorUrl, email: command.email, accountId: "acc-fixture", connected: true },
    hosts: [
     { hostId: selfId, label, platform: "linux", online: true, transport: "local", lastSeenAt: Date.now(), self: true, botCount: snapshot.bots.filter((b) => (b.homeHostId ?? selfId) === selfId).length },
     { hostId: "host-b", label: "便携电脑 B", platform: "linux", online: true, transport: "relay", lastSeenAt: Date.now(), self: false, botCount: 1 },
    ],
    bots: snapshot.bots.map((b) => (b.homeHostId ?? selfId) === selfId ? { ...b, homeHostId: selfId, ownerEpoch: b.ownerEpoch ?? 0, placement: "active", ownershipStatus: "active" } : b),
   };
  }
  if (command.type === "account.logout") {
   const selfId = snapshot.localHost?.hostId ?? "host-local";
   snapshot = {
    ...snapshot,
    account: { loggedIn: false, connected: false },
    hosts: [],
    bots: snapshot.bots
     .filter((b) => (b.homeHostId ?? selfId) === selfId)
     .map((b) => ({ ...b, ownershipStatus: b.migratable ? "offline_unverified" : "active" })),
   };
  }
  if (command.type === "host.rename") {
   const targetId = command.hostId?.trim() || snapshot.localHost?.hostId || "host-local";
   const nextLocalHost = snapshot.localHost?.hostId === targetId ? { ...snapshot.localHost, label: command.label } : snapshot.localHost;
   const { localHost: _oldLocalHost, ...restSnapshot } = snapshot;
   snapshot = {
    ...restSnapshot,
    ...(nextLocalHost ? { localHost: nextLocalHost } : {}),
    hosts: (snapshot.hosts ?? []).map((h) => h.hostId === targetId ? { ...h, label: command.label } : h),
   };
  }
  if (command.type === "host.revoke") {
   snapshot = {
    ...snapshot,
    hosts: (snapshot.hosts ?? []).filter((h) => h.hostId !== command.hostId),
    bots: snapshot.bots.filter((b) => b.homeHostId !== command.hostId),
   };
  }
  if (command.type === "bot.promote") {
   const old = snapshot.bots.find((b) => b.id === command.botId);
   if (old) {
    const newId = `migrated-${old.id}`;
    const newThreadId = `dm:${newId}`;
    const promoted: Snapshot["bots"][number] = {
     ...old,
     id: newId,
     threadId: newThreadId,
     migratable: true,
     homeHostId: snapshot.localHost?.hostId ?? "host-local",
     ownerEpoch: 1,
     placement: "active",
     ownershipStatus: "active",
    };
    snapshot = {
     ...snapshot,
     bots: [...snapshot.bots.filter((b) => b.id !== old.id), promoted],
     messages: snapshot.messages.map((m) => m.threadId === old.threadId ? { ...m, threadId: newThreadId } : m),
    };
   }
  }
  if (command.type === "bot.migrate") {
   const old = snapshot.bots.find((b) => b.id === command.botId);
   const target = (snapshot.hosts ?? []).find((h) => h.hostId === command.targetHostId);
   if (old && target) {
    const migrationId = `mig-${commands.length}`;
    const nextEpoch = (old.ownerEpoch ?? 1) + 1;
    const fromHostId = old.homeHostId ?? snapshot.localHost?.hostId ?? "host-local";
    const migrated: Snapshot["bots"][number] = {
     ...old,
     homeHostId: command.targetHostId,
     ownerEpoch: nextEpoch,
     ownershipStatus: target.online ? "remote_online" : "remote_offline",
     detachedFolders: [...(old.detachedFolders ?? []), ...old.folders],
     folders: [],
    };
    snapshot = {
     ...snapshot,
     bots: snapshot.bots.map((b) => b.id === old.id ? migrated : b),
     hosts: (snapshot.hosts ?? []).map((h) =>
      h.hostId === fromHostId ? { ...h, botCount: Math.max(0, h.botCount - 1) } :
      h.hostId === command.targetHostId ? { ...h, botCount: h.botCount + 1 } : h,
     ),
     migrations: [
      ...(snapshot.migrations ?? []),
      { migrationId, botId: old.id, botName: old.name, fromHostId, toHostId: command.targetHostId, state: "COMPLETED", updatedAt: Date.now() },
     ],
    };
   }
  }
  if (command.type === "bot.migrate.cancel") {
   const job = (snapshot.migrations ?? []).find((j) => j.migrationId === command.migrationId);
   snapshot = {
    ...snapshot,
    migrations: (snapshot.migrations ?? []).map((j) => j.migrationId === command.migrationId ? { ...j, state: "ABORTED_SAFE", error: "已中止并安全恢复" } : j),
    bots: job ? snapshot.bots.map((b) => b.id === job.botId ? { ...b, ownershipStatus: "active", placement: "active" } : b) : snapshot.bots,
   };
  }
  if (command.type === "bot.reverify") {
   snapshot = {
    ...snapshot,
    bots: snapshot.bots.map((b) =>
     (!command.botId || b.id === command.botId) && b.ownershipStatus === "offline_unverified"
      ? { ...b, ownershipStatus: "active" }
      : b,
    ),
   };
  }
  if (command.type === "bot.read") {
   if (host.params.manualSync) {
    push({ type: "ack", requestId: command.requestId });
    return;
   }
   snapshot = {
    ...snapshot,
    bots: snapshot.bots.map((b) => {
     if (b.id !== command.botId) return b;
     const next = { ...b };
     if (command.readAt !== undefined) next.readAt = Math.max(b.readAt ?? 0, command.readAt);
     if ((next.readAt ?? 0) >= (next.lastReplyAt ?? 0)) delete next.unreadCount;
     if (command.markedUnread === true) next.markedUnread = true;
     else if (command.markedUnread === false) delete next.markedUnread;
     if (command.seenDoneWorkIds !== undefined) {
      next.seenDoneWorkIds = [...new Set([...(b.seenDoneWorkIds ?? []), ...command.seenDoneWorkIds])];
     }
     return next;
    }),
   };
  }
  push({ type: "snapshot", snapshot }); push({ type: "ack", requestId: command.requestId });
 }
});
if (isAvailable) {
 Window.setTitle("DeepBot UI tests");
 Window.setTitleBar({ style: "hidden", height: 64 });
 Window.setFrame({ size: { width: 1280, height: 800 } });
 Window.orderFront();
}
if (host.params.permissionPage) { settingsSection.set("permissions"); openModal("settings"); }
if (host.params.modelPage) { settingsSection.set("models"); openModal("settings"); }
if (host.params.skillsPage) { settingsSection.set("skills"); openModal("settings"); }
if (host.params.emptyMcp) snapshot = { ...snapshot, connectors: snapshot.connectors.filter(connector => !connector.mcp) };
if (host.params.executorPage) {
 snapshot = { ...snapshot, connectors: [
  ...snapshot.connectors,
  { id: "herdr", name: "Herdr", transport: "mcp", builtin: true, available: false, description: "", herdr: { controlExisting: false, agents: [] } },
  ...(host.params.opencodeConnector ? [{
   id: "opencode",
   name: "OpenCode Dev",
   transport: "http" as const,
   builtin: true,
   available: false,
   reason: "未检测到运行中的本机 OpenCode Dev 桌面端",
   description: "在已安装的本机 OpenCode Dev 桌面端里派活执行",
   dispatch: { steer: true, cancel: true, reattach: true, permissionRelay: true, stream: true },
   opencode: { hasPassword: false },
  }] : []),
  ...(host.params.herdrRemoteConnectors ? [
   {
    id: "herdr:vps",
    name: "Herdr · vps",
    transport: "mcp" as const,
    builtin: true,
    available: true,
    description: "经本机 herdr-core 联邦连接到远端机器 vps",
    dispatch: { steer: true, cancel: true, reattach: true, permissionRelay: false, stream: false },
    herdr: {
     controlExisting: false,
     desktopAvailable: true,
     machine: "vps",
     machineId: "m-vps",
     machineState: "connected" as const,
     machineHost: "ubuntu@10.0.0.12",
     defaultFolder: "/srv/app",
     agents: [
      { id: "claude", name: "Claude Code", models: ["opus", "sonnet"], installed: true },
      { id: "codex", name: "Codex", models: [], installed: true },
     ],
    },
   },
   {
    id: "herdr:gpu",
    name: "Herdr · gpu",
    transport: "mcp" as const,
    builtin: true,
    available: false,
    reason: "远端机器 gpu 需要重新登录认证，请在 Herdr 桌面端或终端执行 hc machine login gpu",
    description: "经本机 herdr-core 联邦连接到远端机器 gpu",
    dispatch: { steer: true, cancel: true, reattach: true, permissionRelay: false, stream: false },
    herdr: {
     controlExisting: false,
     desktopAvailable: true,
     machine: "gpu",
     machineId: "m-gpu",
     machineState: "needs_login" as const,
     machineHost: "ml@10.0.0.99",
     agents: [
      { id: "claude", name: "Claude Code", models: ["opus"], installed: false },
     ],
    },
   },
  ] : []),
  { id: "acp:codex", name: "Codex ACP", transport: "acp", builtin: true, available: true, description: "" },
  ...(host.params.customAcpConnector ? [{ id: "acp:hermes", name: "Hermes", transport: "acp" as const, builtin: false, removable: true, available: true, description: "" }] : []),
 ] };
 settingsSection.set("executors");
 openModal("settings");
}
if (host.params.t3Connections) { settingsSection.set("executors"); openModal("settings"); }
if (host.params.botConfiguration) { infoTab.set("configuration"); setInfoPanel(true); }
if (host.params.routinePanel || host.params.panelActions) setInfoPanel(true);
if (host.params.infoTab === "library" || host.params.infoTab === "configuration") infoTab.set(host.params.infoTab);
if (host.params.workDetail) { openWorkDetail("w1"); setInfoPanel(true); }
if (host.params.multiMachine) {
 snapshot = {
  ...snapshot,
  localHost: { hostId: "host-local", label: "办公电脑 A", platform: "linux" },
  account: { loggedIn: true, coordinatorUrl: "https://sync.example.com", email: "owner@example.com", accountId: "acc-fixture", connected: true },
  hosts: [
   { hostId: "host-local", label: "办公电脑 A", platform: "linux", online: true, transport: "local", lastSeenAt: 1, self: true, botCount: 2 },
   { hostId: "host-b", label: "便携电脑 B", platform: "linux", online: true, transport: "relay", lastSeenAt: 1, self: false, botCount: 1 },
   { hostId: "host-b2", label: "客厅工作站 B2", platform: "linux", online: true, transport: "relay", lastSeenAt: 1, self: false, botCount: 0 },
   { hostId: "host-c", label: "家里台式机 C", platform: "darwin", online: false, transport: "relay", lastSeenAt: 1, self: false, botCount: 1 },
  ],
  bots: [
   ...snapshot.bots.map((b) =>
    b.id === "xiaocai"
     ? {
        ...b,
        migratable: host.params.unverifiedBot ? true : false,
        homeHostId: "host-local",
        ownerEpoch: host.params.unverifiedBot ? 1 : 0,
        placement: "active" as const,
        ownershipStatus: host.params.unverifiedBot ? ("offline_unverified" as const) : ("active" as const),
        ...(host.params.detachedFolders ? { detachedFolders: ["/Users/alice/old-work"] } : {}),
       }
     : {
        ...b,
        migratable: true,
        homeHostId: "host-local",
        ownerEpoch: 1,
        placement: "active" as const,
        ownershipStatus: "active" as const,
       },
   ),
   {
    ...bot,
    id: "remote-b",
    threadId: "dm:remote-b",
    name: "远端助手 B",
    pinned: false,
    migratable: true,
    homeHostId: "host-b",
    ownerEpoch: 2,
    placement: "active" as const,
    ownershipStatus: "remote_online" as const,
   },
   {
    ...bot,
    id: "remote-offline",
    threadId: "dm:remote-offline",
    name: "离线助手 C",
    pinned: false,
    migratable: true,
    homeHostId: "host-c",
    ownerEpoch: 1,
    placement: "active" as const,
    ownershipStatus: "remote_offline" as const,
   },
  ],
  threadHistory: { ...snapshot.threadHistory, "dm:remote-b": { hasMore: true, archivedCount: 2, oldestMessageId: "rb-m1" } },
  messages: [
   ...snapshot.messages,
   { id: "rb-m1", threadId: "dm:remote-b", author: { kind: "bot" as const, id: "remote-b" }, kind: "text" as const, text: "来自便携电脑 B 的回复", createdAt: 10, requestId: "rb-1" },
   { id: "ro-m1", threadId: "dm:remote-offline", author: { kind: "bot" as const, id: "remote-offline" }, kind: "text" as const, text: "离线电脑上的历史记录", createdAt: 11, requestId: "ro-1" },
  ],
 };
}
if (host.params.remoteHistory) {
 archivedByThread.set("dm:remote-b", [{
  id: "rb-old", threadId: "dm:remote-b", author: { kind: "bot", id: "remote-b" },
  kind: "text", text: "远端已翻页旧消息", createdAt: 1, requestId: "rb-old",
 }]);
}
if (host.params.peerActivityCompare) {
 snapshot = {
  ...snapshot,
  localHost: { hostId: "host-local", label: "办公电脑 A", platform: "linux" },
  account: { loggedIn: true, coordinatorUrl: "https://sync.example.com", email: "owner@example.com", accountId: "acc-fixture", connected: true },
  hosts: [
   { hostId: "host-local", label: "办公电脑 A", platform: "linux", online: true, transport: "local", lastSeenAt: 1, self: true, botCount: 2 },
   { hostId: "host-b", label: "便携电脑 B", platform: "linux", online: true, transport: "relay", lastSeenAt: 1, self: false, botCount: 2 },
  ],
  bots: [
   { ...bot, pinned: false, migratable: true, homeHostId: "host-local", ownerEpoch: 1, placement: "active" as const, ownershipStatus: "active" as const, lastReplyAt: 40 },
   { ...bot, id: "other", threadId: "dm:other", name: "另一个 Bot", pinned: false, migratable: true, homeHostId: "host-local", ownerEpoch: 1, placement: "active" as const, ownershipStatus: "active" as const, lastReplyAt: 30 },
   { ...bot, id: "remote-b", threadId: "dm:remote-b", name: "远端助手 B", pinned: false, migratable: true, homeHostId: "host-b", ownerEpoch: 2, placement: "active" as const, ownershipStatus: "remote_online" as const, lastReplyAt: 20 },
   { ...bot, id: "remote-empty", threadId: "dm:remote-empty", name: "远端助手 D", pinned: false, migratable: true, homeHostId: "host-b", ownerEpoch: 2, placement: "active" as const, ownershipStatus: "remote_online" as const, lastReplyAt: 10 },
  ],
  works: [
   {
    id: "w1", ownerBotId: "xiaocai", threadId: "dm:xiaocai", title: "整理跨电脑项目资料",
    goal: "整理项目资料", criteria: ["完成整理"], scope: "当前目录", state: "open" as const, phase: "running" as const,
    revision: 1, artifactIds: [], progress: "正在整理", createdAt: 10, updatedAt: 10, reviewAttempts: 0,
    sourceMessageIds: ["m1"], assignmentId: "a1", cwd: "/tmp/deepbot-project",
   },
   {
    id: "w2", ownerBotId: "xiaocai", threadId: "dm:xiaocai", title: "等待确认发布方案",
    goal: "确认发布方案", criteria: ["已确认"], scope: "当前目录", state: "open" as const, phase: "waiting" as const,
    revision: 1, artifactIds: [], progress: "等你确认", createdAt: 9, updatedAt: 9, reviewAttempts: 0,
    sourceMessageIds: ["m1"], cwd: "/tmp/deepbot-project",
   },
  ],
  routines: [
   { id: "r1", botId: "xiaocai", name: "每日早报", prompt: "汇总日报", enabled: true, trigger: { kind: "schedule", nextRunAt: new Date(2026, 10, 29, 9, 0, 0).getTime() } },
   { id: "r2", botId: "xiaocai", name: "每周巡检", prompt: "巡检状态", enabled: false, trigger: { kind: "schedule", nextRunAt: new Date(2026, 10, 30, 10, 0, 0).getTime() } },
  ],
  attentions: [],
  typing: {},
  messages: [
   { id: "m1", threadId: "dm:xiaocai", author: { kind: "person" as const, id: "me" }, kind: "text" as const, text: "请整理跨电脑项目资料", createdAt: 1, requestId: "seed" },
   { id: "m2", threadId: "dm:other", author: { kind: "bot" as const, id: "other" }, kind: "text" as const, text: "目前没有进行中的事项和例行", createdAt: 1, requestId: "seed-other" },
   { id: "rb-m1", threadId: "dm:remote-b", author: { kind: "bot" as const, id: "remote-b" }, kind: "text" as const, text: "正在便携电脑 B 上处理项目资料", createdAt: 1, requestId: "rb-1" },
   { id: "re-m1", threadId: "dm:remote-empty", author: { kind: "bot" as const, id: "remote-empty" }, kind: "text" as const, text: "目前没有进行中的事项和例行", createdAt: 1, requestId: "re-1" },
  ],
 };
 setInfoPanel(true);
}
if (host.params.routineRelayFixture) {
 snapshot = {
  ...snapshot,
  works: [
   {
    id: "w-open-1", ownerBotId: "xiaocai", threadId: "dm:xiaocai", title: "阶段一：数据整理",
    goal: "整理原始数据", criteria: ["数据完整"], scope: "/tmp/deepbot-project",
    state: "open" as const, phase: "running" as const, revision: 1, artifactIds: [],
    progress: "整理中", createdAt: 100, updatedAt: 100, reviewAttempts: 0,
    sourceMessageIds: ["m1"], cwd: "/tmp/deepbot-project",
   },
   {
    id: "w-done-1", ownerBotId: "xiaocai", threadId: "dm:xiaocai", title: "历史验收事项",
    goal: "已完成任务", criteria: ["达标"], scope: "/tmp/deepbot-project",
    state: "ended" as const, phase: "done" as const, outcome: "done" as const, revision: 2, artifactIds: [],
    progress: "验收通过", createdAt: 50, updatedAt: 90, reviewAttempts: 0,
    sourceMessageIds: ["m1"], cwd: "/tmp/deepbot-project",
   },
   {
    id: "w-fail-1", ownerBotId: "xiaocai", threadId: "dm:xiaocai", title: "历史失败事项",
    goal: "失败任务", criteria: ["达标"], scope: "/tmp/deepbot-project",
    state: "ended" as const, phase: "failed" as const, outcome: "failed" as const, revision: 2, artifactIds: [],
    progress: "执行失败", createdAt: 40, updatedAt: 80, reviewAttempts: 2,
    sourceMessageIds: ["m1"], cwd: "/tmp/deepbot-project",
   },
  ],
  routines: [
   {
    id: "r-settled-done", botId: "xiaocai", name: "已触发的历史接力", prompt: "执行阶段二",
    enabled: false, trigger: { kind: "work_done" as const, workId: "w-done-1" },
    lastRunAt: 91, settlement: { reason: "triggered" as const, at: 91 },
   },
   {
    id: "r-settled-fail", botId: "xiaocai", name: "失败停用的接力", prompt: "后续汇报",
    enabled: false, trigger: { kind: "work_done" as const, workId: "w-fail-1" },
    settlement: { reason: "work_failed" as const, at: 81 },
   },
  ],
 };
 setInfoPanel(true);
}
if (host.params.computerPage) { settingsSection.set("computer"); openModal("settings"); }
setT3DesktopOpener(async url => {
 if (host.params.t3DesktopOpenFail === "throw") throw new Error("launcher failed");
 if (host.params.t3DesktopOpenFail === "false") return false;
 return (await openUrl(url)).opened;
});
setOpenCodeOpener(async url => {
 if (host.params.opencodeOpenFail === "throw") throw new Error("opencode launcher failed");
 if (host.params.opencodeOpenFail === "false") return false;
 return (await openUrl(url)).opened;
});
const localFileChecks = new Map<string, LocalFileProbeResult>();
if (isRecord(host.params.localFileChecks)) {
 for (const [path, raw] of Object.entries(host.params.localFileChecks)) {
  if (raw === true) {
   localFileChecks.set(path, { accessible: true, resolvedPath: path, entryType: "file" });
  } else if (raw === false) {
   localFileChecks.set(path, { accessible: false, errorCode: "not_found", message: "本机找不到该文件" });
  } else if (isRecord(raw)) {
   localFileChecks.set(path, {
    accessible: raw.accessible === true,
    ...(typeof raw.resolvedPath === "string" ? { resolvedPath: raw.resolvedPath } : {}),
    ...(typeof raw.entryType === "string" ? { entryType: raw.entryType } : {}),
    ...(typeof raw.errorCode === "string" ? { errorCode: raw.errorCode } : {}),
    ...(typeof raw.message === "string" ? { message: raw.message } : {}),
   });
  }
 }
}
const localFileOpenResults = new Map<string, LocalFileOpenResult>();
if (isRecord(host.params.localFileOpenResults)) {
 for (const [path, raw] of Object.entries(host.params.localFileOpenResults)) {
  if (isRecord(raw)) {
   localFileOpenResults.set(path, {
    ok: raw.ok === true,
    ...(typeof raw.resolvedPath === "string" ? { resolvedPath: raw.resolvedPath } : {}),
    ...(typeof raw.errorCode === "string" ? { errorCode: raw.errorCode } : {}),
    ...(typeof raw.message === "string" ? { message: raw.message } : {}),
   });
  }
 }
}
host.on("set-local-file-check", (data) => {
 if (!isRecord(data) || typeof data.path !== "string") return;
 localFileChecks.set(data.path, {
  accessible: data.accessible === true,
  ...(typeof data.resolvedPath === "string" ? { resolvedPath: data.resolvedPath } : {}),
  ...(typeof data.entryType === "string" ? { entryType: data.entryType } : {}),
  ...(typeof data.errorCode === "string" ? { errorCode: data.errorCode } : {}),
  ...(typeof data.message === "string" ? { message: data.message } : {}),
 });
});
const localFileOpens: string[] = [];
const probeFixtureLocalFile = (path: string): LocalFileProbeResult => {
 const configured = localFileChecks.get(path);
 if (configured) return configured;
 if (host.params.localFileDefaultMissing === true) {
  return { accessible: false, errorCode: "not_found", message: "本机找不到该文件" };
 }
 return { accessible: true, resolvedPath: path, entryType: "file" };
};
setLocalFileSource({
 probe: probeFixtureLocalFile,
 openWithDefaultApp: async (path) => {
  localFileOpens.push(path);
  void Storage.setItem("localFileOpens", JSON.stringify(localFileOpens));
  const explicit = localFileOpenResults.get(path);
  if (explicit) return explicit;
  const probed = probeFixtureLocalFile(path);
  if (!probed.accessible) {
   return {
    ok: false,
    errorCode: probed.errorCode ?? "not_found",
    message: probed.message ?? "本机找不到该文件",
   };
  }
  return { ok: true, resolvedPath: probed.resolvedPath ?? path };
 },
});
const activationQueue: DesktopNotificationActivation[] = [];
let activationWake: ((value: DesktopNotificationActivation | null) => void) | null = null;
host.on("desktop-notification-activate", (data) => {
 if (!isRecord(data)) return;
 const activation: DesktopNotificationActivation = {
  botId: typeof data.botId === "string" ? data.botId : null,
  workId: typeof data.workId === "string" ? data.workId : null,
 };
 if (activationWake) {
  const resolve = activationWake;
  activationWake = null;
  resolve(activation);
 } else {
  activationQueue.push(activation);
 }
});
const recordedNotifications: unknown[] = [];
setDesktopNotificationTransport({
 send: async (payload) => {
  const mode = typeof host.params.notificationMode === "string" ? host.params.notificationMode : "ok";
  if (host.params.recordNotifications) {
   recordedNotifications.push({ ...payload, ...(mode !== "ok" ? { mode } : {}) });
   void Storage.setItem("fixture:notifications", JSON.stringify(recordedNotifications));
  }
  if (mode === "throw") {
   throw new Error("notification backend unavailable");
  }
  if (mode === "degraded") {
   return { delivered: false, backend: "fixture", reason: "unavailable" };
  }
  return { delivered: true, backend: "fixture" };
 },
 nextActivation: () => {
  const queued = activationQueue.shift();
  if (queued) return Promise.resolve(queued);
  return new Promise(resolve => { activationWake = resolve; });
 },
});
if (host.params.petStub) {
 const petStub = createDesktopPetStubTransport({ capability: { supported: true, backend: "linux-xwayland" } });
 const syncStats = () => {
  const latestState = petStub.updateCalls.at(-1) ?? petStub.showCalls.at(-1)?.state;
  void Storage.setItem("fixture:pet-stats", JSON.stringify({
   shows: petStub.showCalls.length,
   hides: petStub.hideCalls,
   focusCalls: petStub.focusCalls,
   lastWorkStatus: latestState?.workStatus ?? null,
   bubbleIds: latestState?.bubbles?.map(bubble => bubble.id) ?? [],
   fullscreenWatch: petStub.fullscreenWatchValues,
   hideOnClose: petStub.hideOnCloseValues,
  }));
 };
 const origShow = petStub.transport.show;
 petStub.transport.show = async (state, pos) => {
  const res = await origShow!(state, pos);
  syncStats();
  return res;
 };
 const origUpdate = petStub.transport.update;
 petStub.transport.update = async (state) => {
  const res = await origUpdate!(state);
  syncStats();
  return res;
 };
 const origHide = petStub.transport.hide;
 petStub.transport.hide = async () => {
  const res = await origHide!();
  syncStats();
  return res;
 };
 const origFocus = petStub.transport.focusMainWindow;
 petStub.transport.focusMainWindow = async () => {
  await origFocus?.();
  syncStats();
 };
 const origFs = petStub.transport.setFullscreenWatch;
 petStub.transport.setFullscreenWatch = async (enabled) => {
  await origFs?.(enabled);
  syncStats();
 };
 const origHideClose = petStub.transport.setHideOnClose;
 petStub.transport.setHideOnClose = async (enabled) => {
  await origHideClose?.(enabled);
  syncStats();
 };
 const origHideMain = petStub.transport.hideMainWindow;
 petStub.transport.hideMainWindow = async () => {
  await origHideMain?.();
  void Storage.setItem("fixture:pet-hide-main-calls", String(petStub.hideMainCalls));
 };
 setDesktopPetTransport(petStub.transport);
 host.on("pet-event", (data) => {
  if (isRecord(data) && typeof data.type === "string") {
   petStub.emitEvent(data as unknown as PetNativeWindowEvent);
  }
 });
}
if (host.params.composerVoiceStub) {
 const startError = typeof host.params.voiceStartError === "string" ? host.params.voiceStartError : null;
 const durationMs = typeof host.params.voiceDurationMs === "number" ? host.params.voiceDurationMs : 1500;
 const voiceStub = createDesktopVoiceStubTransport({
  startError,
  recording: { wavBase64: silentWav(Math.max(200, durationMs)), durationMs },
  localTranscribe: async () => ({
   ok: true,
   text: typeof host.params.voiceTranscript === "string" ? host.params.voiceTranscript : "本地离线识别结果",
  }),
 });
 setDesktopVoiceTransport(voiceStub.transport);
 if (host.params.voiceConfigured === "xiaomi" || host.params.voiceConfigured === "local") {
  const provider = host.params.voiceConfigured;
  snapshot = {
   ...snapshot,
   voiceConfig: {
    provider,
    language: "zh",
    providers: {
     xiaomi: { model: "mimo-v2.5-asr", endpoint: "https://api.xiaomimimo.com/v1", hasApiKey: provider === "xiaomi" },
     aliyun: { model: "qwen3-asr-flash", endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1", hasApiKey: false },
     deepseek: { model: "", endpoint: "https://api.deepseek.com/v1", hasApiKey: false },
    },
    ...(provider === "local" ? { local: { modelPath: "/models/SenseVoiceSmall-Q8_0.gguf" } } : {}),
   },
  };
 }
 host.on("voice-level", (value) => {
  voiceStub.emitEvent({ type: "level", level: typeof value === "number" ? value : 0.6 });
 });
 host.on("voice-limit", () => {
  voiceStub.emitEvent({ type: "limit_reached" });
 });
 host.on("voice-interrupted", (reason) => {
  voiceStub.emitEvent({ type: "interrupted", ...(typeof reason === "string" ? { reason } : {}) });
 });
}
if (host.params.localVoiceMode) {
 const mode = String(host.params.localVoiceMode);
 const discoveredPath = "/home/user/.local/share/com.voicespace.desktop/models/SenseVoiceSmall-Q8_0.gguf";
 const voiceStub = createDesktopVoiceStubTransport({
  localScan: mode === "discovered"
   ? {
    models: [
     {
      path: discoveredPath,
      fileName: "SenseVoiceSmall-Q8_0.gguf",
      displayName: "SenseVoice Small",
      architecture: "sensevoice",
      sizeBytes: 252_684_608,
      source: "voice-space",
     },
    ],
    runtimeAvailable: true,
    runtimePath: "/usr/lib/voice-space/local-asr",
    searchedDirs: ["/home/user/.local/share/com.voicespace.desktop/models"],
   }
   : {
    models: [],
    runtimeAvailable: mode !== "runtime_missing",
    ...(mode === "runtime_missing"
     ? { runtimeDetail: "未检测到本地识别引擎（libtranscribe.so），请确认已安装 Voice Space 或 T3 Code，或通过 VOICE_SPACE_LOCAL_ASR_RUNTIME 指定引擎目录" }
     : { runtimePath: "/usr/lib/voice-space/local-asr" }),
    searchedDirs: ["/home/user/.local/share/com.voicespace.desktop/models"],
   },
  localInspect: (rawPath) => {
   const trimmed = rawPath.trim();
   if (!trimmed) {
    return { valid: false, runtimeAvailable: true, errorCode: "empty_path", message: "请先选择或填写本地语音模型路径" };
   }
   if (trimmed.includes("missing")) {
    return { valid: false, runtimeAvailable: true, errorCode: "not_found", message: "本地模型路径不存在，请检查文件或目录是否已被移动或删除" };
   }
   if (trimmed.endsWith(".bin") || trimmed.includes("badformat")) {
    return { valid: false, runtimeAvailable: true, errorCode: "unsupported_format", message: "不支持的模型格式：仅支持 GGUF 语音识别模型" };
   }
   if (mode === "runtime_missing") {
    return { valid: false, resolvedPath: trimmed, runtimeAvailable: false, errorCode: "runtime_missing", message: "未检测到本地识别引擎（libtranscribe.so），请确认已安装 Voice Space 或 T3 Code，或通过 VOICE_SPACE_LOCAL_ASR_RUNTIME 指定引擎目录" };
   }
   const resolved = trimmed.endsWith(".gguf") ? trimmed : `${trimmed.replace(/\/+$/, "")}/SenseVoiceSmall-Q8_0.gguf`;
   return {
    valid: true,
    resolvedPath: resolved,
    fileName: resolved.split("/").pop() ?? "SenseVoiceSmall-Q8_0.gguf",
    displayName: "SenseVoice Small",
    architecture: "sensevoice",
    sizeBytes: 252_684_608,
    runtimeAvailable: true,
    runtimePath: "/usr/lib/voice-space/local-asr",
    message: "已就绪：SenseVoice Small（sensevoice）",
   };
  },
  localTest: (rawPath) => {
   const trimmed = rawPath.trim();
   if (!trimmed || trimmed.includes("missing") || trimmed.endsWith(".bin")) {
    return { ok: false, message: "本地模型校验失败，请检查模型路径" };
   }
   if (mode === "runtime_missing") {
    return { ok: false, message: "未检测到本地识别引擎（libtranscribe.so），请确认已安装 Voice Space 或 T3 Code，或通过 VOICE_SPACE_LOCAL_ASR_RUNTIME 指定引擎目录" };
   }
   return {
    ok: true,
    resolvedPath: trimmed,
    displayName: "SenseVoice Small",
    architecture: "sensevoice",
    message: "本地模型就绪（SenseVoice Small），离线识别测试通过",
   };
  },
 });
 setDesktopVoiceTransport(voiceStub.transport);
}
mount(AppShell);
if (host.params.herdrWorkSession === true || typeof host.params.herdrWorkSession === "string") {
 const remoteMachine = typeof host.params.herdrRemoteMachine === "string" ? host.params.herdrRemoteMachine : undefined;
 const terminal = typeof host.params.herdrTerminal === "string"
  ? host.params.herdrTerminal
  : typeof host.params.herdrWorkSession === "string"
   ? host.params.herdrWorkSession
   : remoteMachine ? `${remoteMachine}/t3` : "t9";
 const cwd = typeof host.params.herdrRemoteCwd === "string" ? host.params.herdrRemoteCwd : "/tmp/deepbot-project";
 if (!host.params.herdrUnbound) {
  const paneId = terminal.startsWith("hc:") ? terminal : `hc:${terminal}`;
  herdrConnected.set(true);
  herdrOnline.set(true);
  herdrWorkspaces.set([{
   workspace_id: "hc:ws-work",
   name: remoteMachine ? `vps` : "deepbot-project",
   cwd,
   panes: [{
    pane_id: paneId,
    tab_id: `tab:${paneId}`,
    workspace_id: "hc:ws-work",
    workspace_name: remoteMachine ? `vps` : "deepbot-project",
    tab_title: terminal,
    title: `Herdr ${terminal}`,
    cwd,
    agent: "claude",
    status: "working",
   }],
  }]);
 }
 setEmbeddedHerdrOpener(async (term) => {
  if (herdrOpenFail) {
   throw new Error(typeof herdrOpenFail === "string" ? herdrOpenFail : "Herdr 里的终端已不存在或已关闭");
  }
  return term.startsWith("hc:") ? term : `hc:${term}`;
 });
}
host.on("herdr-workspaces", (data) => {
 if (!isRecord(data) || !Array.isArray(data.workspaces)) return;
 herdrConnected.set(true);
 herdrOnline.set(true);
 herdrWorkspaces.set(data.workspaces as unknown as Parameters<typeof herdrWorkspaces.set>[0]);
});
if (host.params.herdrDemo) {
 const nowMs = Date.now();
 herdrConnected.set(true);
 herdrOnline.set(true);
 herdrWorkspaces.set([
  {
   workspace_id: "hc:ws1",
   name: "deepbot",
   cwd: "/home/swj/project/deepbot",
   extraDirs: ["/home/swj/project/alama"],
   panes: [
    {
     pane_id: "hc:p1",
     tab_id: "hc:t1",
     workspace_id: "hc:ws1",
     workspace_name: "deepbot",
     tab_title: "Claude",
     title: "重构侧栏切换并映射对话内容",
     cwd: "/home/swj/project/deepbot",
     agent: "claude",
     session_agent: "claude",
     session_kind: "id",
     session_id: "sess-1",
     permission_mode: "auto",
     last_active_at: nowMs - 60_000,
     status: "blocked",
    },
    {
     pane_id: "hc:p2",
     tab_id: "hc:t2",
     workspace_id: "hc:ws1",
     workspace_name: "deepbot",
     tab_title: "Codex",
     title: "补齐单元测试",
     cwd: "/home/swj/project/deepbot",
     agent: "codex",
     session_agent: "codex",
     session_kind: "id",
     session_id: "sess-2",
     last_active_at: nowMs - 120_000,
     status: "working",
    },
    {
     pane_id: "hc:p3",
     tab_id: "hc:t3",
     workspace_id: "hc:ws1",
     workspace_name: "deepbot",
     tab_title: "",
     title: "~/project/deepbot",
     cwd: "/home/swj/project/deepbot",
     agent: "",
     status: "unknown",
    },
   ],
  },
 ]);
 herdrArchivedChats.set([
  {
   id: "past:claude:old-1",
   archived_at: nowMs - 3 * 86_400_000,
   last_active_at: nowMs - 3 * 86_400_000,
   workspace_id: "hc:ws1",
   workspace: "deepbot",
   folder: "/home/swj/project/deepbot",
   title: "对于这个方案能不能给我整体的性能都优化一遍",
   agent: "claude",
   session: "old-1",
   cwd: "/home/swj/project/deepbot",
  },
 ]);
 selectedHerdrPaneId.set("hc:p1");
 herdrViewMode.set("chat");
 herdrChat.set({
  paneId: "hc:p1",
  archiveId: "",
  sessionId: "sess-1",
  items: [
   { id: "u1", kind: "user", time: "2026-12-22T08:40:00.000Z", text: "帮我检查 Herdr 侧栏布局" },
   { id: "th1", kind: "thinking", time: "2026-12-22T08:40:05.000Z", text: "先检查 SidebarHeader 组件" },
   {
    id: "tl1",
    kind: "tool",
    time: "2026-12-22T08:40:10.000Z",
    tool: {
     id: "tool-1",
     name: "read_file",
     summary: "SidebarHeader.tsx",
     input: { path: "SidebarHeader.tsx" },
     result: "ok",
     done: true,
    },
   },
   { id: "a1", kind: "assistant", time: "2026-12-22T08:41:05.000Z", text: "已完成侧栏布局检查，`SidebarHeader` 一切正常。" },
  ],
  start: 0,
  end: 4,
  loading: false,
  loadingEarlier: false,
  hasTranscript: true,
  error: "",
  queued: [],
  todos: [{ content: "验证终端视图", status: "in_progress", activeForm: "正在验证终端视图" }],
  settings: {
   model: "claude-opus-5-6",
   effort: "xhigh",
   cwd: "/home/swj/project/deepbot",
   gitBranch: "main",
   permissionMode: "auto",
   contextTokens: 246710,
  },
  home: "/home/swj",
 });
 herdrPrompt.set({
  title: "权限确认",
  question: "允许运行 pnpm test 吗？",
  options: [
   { number: 1, label: "允许一次" },
   { number: 2, label: "拒绝" },
  ],
 });
}

// Timed toggles keep the test driver from fast-forwarding between animation frames.
if (host.params.panelMotion) {
 Window.setTitle("DeepBot Panel Motion Capture");
 setTimeout(() => setInfoPanel(true), 4000);
 setTimeout(() => setInfoPanel(false), 7000);
 setTimeout(() => setInfoPanel(true), 10000);
}
