import { effect, List, signal, Text, View } from "nsh";
import { Pressable } from "../../../components";
import { herdrChat, openHerdrSubagentModal } from "../../../state/herdr";
import { prettyToolName } from "../herdr-chat-model";
import { agentDuration, type DockAgent } from "./herdr-subagents";

const badges = {
  completed: { label: "已完成", color: "text-feedback-success" },
  failed: { label: "失败", color: "text-feedback-error" },
  running: { label: "运行中", color: "text-feedback-info" },
};

function openDetail(agent: DockAgent) {
  const { paneId, archiveId } = herdrChat();
  const tool = agent.item.tool!;
  openHerdrSubagentModal({
    paneId, archiveId, toolId: tool.id, toolName: prettyToolName(tool.name),
    summary: agent.title,
    ...(tool.input ? { input: tool.input } : {}),
    ...(tool.result ? { result: tool.result } : {}),
  });
}

export function HerdrDockSubagents(props: {
  agents: DockAgent[];
  count: (id: string) => number;
  showOutputs: (id: string) => void;
}) {
  const now = signal(Date.now());
  effect(() => {
    if (!props.agents.some(agent => agent.status === "running")) return;
    now.set(Date.now());
    const timer = setInterval(() => now.set(Date.now()), 5000);
    return () => clearInterval(timer);
  });

  return <View class="min-h-0 flex-1" testID="herdr-dock-subagents">
    <Text class="px-4 py-3 text-label font-semibold text-foreground">{"子智能体 · " + props.agents.length}</Text>
    <List each={props.agents} class="min-h-0 flex-1" contentClass="px-2 pb-3" estimatedItemSize={66}>
      {(agent, i) => <View class="flex-row items-center rounded-row hover:bg-secondary">
        <Pressable class="min-w-0 flex-1 gap-1 px-2 py-2.5" testID={"herdr-agent-detail-" + i()}
          tooltip={agent().title} accessibilityLabel={"查看详情 " + agent().title} onPress={() => openDetail(agent())}>
          <View class="flex-row items-center gap-2">
            <Text class="min-w-0 flex-1 line-clamp-1 text-label font-medium text-foreground">{agent().title}</Text>
            <Text class={"text-caption " + badges[agent().status].color}>{badges[agent().status].label}</Text>
          </View>
          <View class="flex-row items-center gap-2">
            <Text class="text-caption text-muted-foreground">{agentDuration(agent(), now())}</Text>
            <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-muted-foreground">{agent().model || "模型未知"}</Text>
          </View>
        </Pressable>
        <If when={props.count(agent().id) > 0}>
          <Pressable class="h-7 justify-center rounded-control bg-secondary px-2 hover:bg-nav-active"
            testID={"herdr-agent-outputs-" + i()} accessibilityLabel={"查看交付物 " + agent().title}
            onPress={() => props.showOutputs(agent().id)}>
            <Text class="text-caption font-medium text-foreground">{"交付物 " + props.count(agent().id)}</Text>
          </Pressable>
        </If>
      </View>}
    </List>
  </View>;
}
