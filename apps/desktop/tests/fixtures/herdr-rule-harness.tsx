/** Isolated test harness for RuleConfiguration Herdr fields without coupling to FixtureApp.tsx. */
import { host, mount, Storage, View } from "nsh";
import type { AgentMessage, HostMessage, Snapshot } from "../../../../packages/agent/src/protocol";
import { FeedbackHost } from "../../ui/components";
import { RuleConfiguration } from "../../ui/features/bot-info/RuleConfiguration";
import { setAgentTransport } from "../../ui/services/agent";
import { herdrConnected, herdrOnline, herdrWorkspaces } from "../../ui/state/herdr";
import { connectAgent } from "../../ui/state/runtime";

const sentCommands: HostMessage[] = [];
const queue: string[] = [];
let waiter: ((line: string | null) => void) | undefined;

let snapshot: Snapshot = {
  modelConfigs: [
    { id: "default", name: "测试模型", provider: "test", model: "test-model", api: "openai-completions", baseUrl: "http://127.0.0.1/v1", apiKeyEnv: "TEST_KEY", useCodexAuth: false, hasApiKey: true },
  ],
  defaultModelConfigId: "default",
  bots: [
    {
      id: "xiaocai",
      name: "小菜",
      threadId: "dm:xiaocai",
      shape: "star",
      color: "#D97757",
      instructions: "",
      modelConfigId: "default",
      folders: ["/tmp/deepbot-project"],
      workspace: "/tmp/deepbot-data/bots/xiaocai/workspace",
    },
  ],
  threads: [{ id: "dm:xiaocai", kind: "dm", members: [{ kind: "person", id: "me" }, { kind: "bot", id: "xiaocai" }], conversationId: "c1" }],
  messages: [],
  works: [],
  assignments: [],
  attentions: [],
  artifacts: [],
  rules: [],
  routines: [],
  memories: [],
  settings: {
    permissions: { files: true, browser: false, confirmPublish: true, deleteFiles: false },
    executor: { thinkingLevel: "medium", contextWindow: 0, images: false, projectInstructions: true },
    connectedFolders: ["/tmp/deepbot-project"],
    debounceMs: 1000,
    foregroundMaxTurns: 12,
    maxConcurrent: 2,
  },
  connectors: [
    {
      id: "herdr",
      name: "Herdr",
      transport: "mcp",
      builtin: true,
      description: "通过内置 Herdr（herdr-core）管理工作区并启动智能体",
      available: true,
      tools: 10,
      dispatch: { steer: true, cancel: true, reattach: true, permissionRelay: false, stream: false },
      herdr: {
        controlExisting: false,
        desktopAvailable: true,
        agents: [
          {
            id: "agy",
            name: "Antigravity",
            models: ["gemini-4-neon", "gemini-pro-orchestrator-neon"],
            defaultModel: "gemini-4-neon",
            efforts: ["none", "low", "medium", "high", "xhigh", "max"],
            defaultEffort: "high",
            modelCatalog: [
              { id: "gemini-4-neon", label: "Gemini Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
              { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [] },
            ],
            supportsModel: true,
            supportsThinkingLevel: true,
            installed: true,
          },
          {
            id: "claude",
            name: "Claude Code",
            models: ["opus", "sonnet"],
            efforts: ["low", "medium", "high", "xhigh", "max"],
            modelCatalog: [
              { id: "opus", label: "Opus" },
              { id: "sonnet", label: "Sonnet" },
            ],
            supportsModel: true,
            supportsThinkingLevel: true,
            installed: true,
          },
          {
            id: "opencode",
            name: "OpenCode",
            models: [],
            supportsModel: false,
            supportsThinkingLevel: false,
            installed: true,
          },
        ],
      },
    },
  ],
  sharedFolder: "/tmp/deepbot-data/shared",
  typing: {},
  errors: {},
};

let seq = 1;
const push = (event: AgentMessage) => {
  const line = JSON.stringify(event);
  if (waiter) {
    const resolve = waiter;
    waiter = undefined;
    resolve(line);
  } else {
    queue.push(line);
  }
};

setAgentTransport({
  start: () => {
    push({ type: "ready", version: 2, storage: "memory", seq: seq++ });
    push({ type: "snapshot", snapshot, seq: seq++ });
  },
  send: (line) => {
    const command = JSON.parse(line) as HostMessage;
    sentCommands.push(command);
    Storage.setItem("commands", JSON.stringify(sentCommands));
    if (command.type === "rule.upsert") {
      const failMessage = typeof host.params.failToggleKeyword === "string" &&
        command.rule.match.keywords?.includes(host.params.failToggleKeyword) &&
        command.rule.enabled === false
        ? "模拟保存失败"
        : "";
      if (failMessage) {
        setTimeout(() => {
          push({ type: "error", requestId: command.requestId, message: failMessage, seq: seq++ });
        }, 120);
        return;
      }
      const exists = snapshot.rules.some((r) => r.id === command.rule.id);
      snapshot = {
        ...snapshot,
        rules: exists
          ? snapshot.rules.map((r) => (r.id === command.rule.id ? command.rule : r))
          : [...snapshot.rules, command.rule],
      };
      push({ type: "snapshot", snapshot, seq: seq++ });
    }
    if (command.type === "rule.delete") {
      snapshot = {
        ...snapshot,
        rules: snapshot.rules.filter((r) => r.id !== command.ruleId || r.botId !== command.botId),
      };
      push({ type: "snapshot", snapshot, seq: seq++ });
    }
    push({ type: "ack", requestId: command.requestId, seq: seq++ });
  },
  next: () => {
    if (queue.length > 0) return Promise.resolve(queue.shift()!);
    return new Promise((resolve) => {
      waiter = resolve;
    });
  },
});

herdrConnected.set(true);
herdrOnline.set(true);
herdrWorkspaces.set([
  { workspace_id: "hc:sp-main", name: "核心仓库", cwd: "/tmp/deepbot-project", extraDirs: ["/tmp/extra-repo"], panes: [] },
]);

connectAgent();

function HerdrRuleHarness() {
  return (
    <View class="flex-1 bg-background p-4">
      <View class="min-h-0 flex-1 overflow-hidden rounded-dialog border border-border bg-card" testID="bot-config-rules-editor">
        <RuleConfiguration botId="xiaocai" />
      </View>
      <FeedbackHost />
    </View>
  );
}

mount(HerdrRuleHarness);
