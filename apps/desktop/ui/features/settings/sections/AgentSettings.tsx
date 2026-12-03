import { signal, Text, View } from "nsh";
import { Button, EmptyState, TileCard, TileGrid } from "../../../components";
import { canSend, command, requestPending, runtime, type LocalAgentStatus } from "../../../state/runtime";
import type { LocalAgentId } from "../../../../../../packages/agent/src/protocol";

function agentStatusBadge(agent?: LocalAgentStatus): { online: boolean; label: string } {
  if (!agent) return { online: false, label: "未安装" };
  if (agent.supported && agent.installed) return { online: true, label: "已就绪" };
  if (!agent.supported && agent.installed) return { online: false, label: "已检测 · 即将支持" };
  return { online: false, label: "未安装" };
}

function modelCatalogSummary(agent: LocalAgentStatus): string {
  if (!agent.installed) return "安装后自动加载";
  const concrete = agent.models.filter((id) => id !== "default").length;
  if (agent.catalogDegraded) {
    return concrete > 0 ? `已加载 ${concrete} 个模型（沿用缓存）` : "模型列表刷新异常";
  }
  return concrete > 0 ? `已加载 ${concrete} 个模型` : "跟随本机默认";
}

/** Auto-detected local CLI agents (separate from API model configurations). */
export function AgentSettings() {
  const refreshAllReq = signal("");
  const refreshReqs = signal<Record<string, string>>({});
  const testReqs = signal<Record<string, string>>({});

  const agents = () => runtime().localAgents ?? [];
  const installedCount = () => agents().filter((a) => a.installed).length;
  const readyCount = () => agents().filter((a) => a.installed && a.supported).length;
  const busyAll = () => requestPending(refreshAllReq());
  const busyRefresh = (id: string) => requestPending(refreshReqs()[id] ?? "") || busyAll();
  const busyTest = (id: string) => requestPending(testReqs()[id] ?? "");

  const refreshAll = () => {
    refreshAllReq.set(command({ type: "agent.refresh" }));
  };
  const refreshOne = (agentId: LocalAgentId) => {
    refreshReqs.set({ ...refreshReqs(), [agentId]: command({ type: "agent.refresh", agentId }) });
  };
  const testOne = (agentId: LocalAgentId) => {
    testReqs.set({ ...testReqs(), [agentId]: command({ type: "agent.test", agentId }) });
  };

  const renderAgent = (id: string) => {
    const agent = () => agents().find((item) => item.id === id);
    const info = () => {
      const item = agent();
      if (!item) return [];
      return [
        { label: "命令路径", value: item.commandPath ?? "未检测到", testID: `local-agent-path-${item.id}` },
        ...(item.supported
          ? [
              { label: "模型列表", value: modelCatalogSummary(item), testID: `local-agent-models-${item.id}` },
              ...(item.unavailableModels?.length
                ? [{ label: "当前不可用", value: item.unavailableModels.join("、"), testID: `local-agent-unavailable-${item.id}` }]
                : []),
              { label: "支持能力", value: "原生支持文件、图片与工具" },
            ]
          : [{ label: "接入进度", value: "下一阶段支持" }]),
      ];
    };
    return (
      <TileCard
        icon="terminal"
        title={agent()?.name ?? id}
        subtitle={`本机 CLI · ${agent()?.command ?? id}`}
        status={agentStatusBadge(agent())}
        description={agent()?.reason ?? agent()?.description}
        info={info()}
        testID={`local-agent-${id}`}
        actions={
          agent()?.supported ? (
            <>
              <Button
                size="sm"
                label={busyRefresh(id) ? "刷新中" : "刷新模型"}
                disabled={!canSend() || busyRefresh(id) || busyTest(id)}
                onPress={() => {
                  const item = agent();
                  if (item) refreshOne(item.id);
                }}
                testID={`local-agent-refresh-${id}`}
              />
              <Button
                size="sm"
                variant="primary"
                label={busyTest(id) ? "测试中" : "测试连接"}
                disabled={!canSend() || !agent()?.installed || busyTest(id) || busyRefresh(id)}
                onPress={() => {
                  const item = agent();
                  if (item) testOne(item.id);
                }}
                testID={`local-agent-test-${id}`}
              />
            </>
          ) : undefined
        }
      />
    );
  };

  return (
    <View class="gap-4" testID="agent-settings">
      <Text class="text-label text-muted-foreground">
        自动识别本机已安装的智能体 CLI，仅作检测加载，无需配置密钥或图片能力；在 Bot 配置中选中对应智能体即可自动加载其模型列表
      </Text>
      <View class="flex-row items-center justify-between gap-3">
        <Text class="min-w-0 flex-1 text-caption text-muted-foreground" testID="agent-summary">
          {`已检测 ${agents().length} 个智能体 · 本机已安装 ${installedCount()} 个 · 可用 ${readyCount()} 个`}
        </Text>
        <Button
          size="sm"
          label={busyAll() ? "检测中" : "刷新检测"}
          disabled={!canSend() || busyAll()}
          onPress={refreshAll}
          testID="agent-refresh-all"
        />
      </View>
      {agents().length === 0 ? (
        <EmptyState text="尚未检测到本机智能体，可点击右上角刷新检测" />
      ) : (
        <TileGrid
          items={agents().map((a) => ({ id: a.id }))}
          renderItem={renderAgent}
          testID="local-agent-grid"
        />
      )}
    </View>
  );
}
