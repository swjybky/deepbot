import { effect, signal, untracked, type JSX } from "nsh";
import { AddTileCard, Button, DirectionalPane, MOTION_MS, TileCard, TileGrid } from "../../../components";
import { runtime, type ConnectorStatus } from "../../../state/runtime";
import { modal } from "../../../state/ui";
import type { ConnectorDeleteAction } from "./connector-delete";
import { McpEditor } from "./McpEditor";

function McpTile(props: { connector: ConnectorStatus; onManage: () => void; deleteAction: JSX.Element }) {
  const botCount = () => props.connector.mcp?.botIds.length ?? 0;
  return <TileCard icon="plug" title={props.connector.name} subtitle={props.connector.mcp?.kind === "stdio" ? "stdio MCP" : "HTTP MCP"}
    status={{ online: props.connector.available, label: props.connector.available ? "已连接" : "未连接" }}
    description={props.connector.available ? undefined : props.connector.reason}
    info={[
      { label: "工具", value: `${props.connector.tools ?? 0} 个` },
      { label: "可用 Bot", value: botCount() ? `${botCount()} 个` : "未授权", testID: "mcp-bot-access" },
    ]}
    testID={`connector-${props.connector.id}`}
    actions={<>{props.deleteAction}<Button size="sm" label="管理" accessibilityLabel={`管理 ${props.connector.name}`}
      onPress={props.onManage} testID={`mcp-manage-${props.connector.id}`} /></>}
  />;
}

export function ToolSettings(props: { deleteAction: ConnectorDeleteAction }) {
  const editor = signal<string | null>(null);
  const tools = () => runtime().connectors.filter(connector => connector.mcp);
  const empty = () => tools().length === 0;
  const renderTool = (id: string) => {
    if (!id) return <AddTileCard title={empty() ? "暂无工具" : "添加工具"}
      subtitle={empty() ? "添加 HTTP MCP 服务" : "Streamable HTTP MCP"}
      accessibilityLabel={empty() ? "暂无工具，添加工具" : "添加工具"}
      tooltip={empty() ? "添加工具" : undefined} testID="mcp-add" onPress={() => editor.set("")} />;
    return <If when={tools().find(tool => tool.id === id)}>{tool =>
      <McpTile connector={tool()} onManage={() => editor.set(id)} deleteAction={props.deleteAction(tool)} />
    }</If>;
  };
  effect(() => {
    if (modal() !== "settings") untracked(() => editor.set(null));
  });

  return <DirectionalPane keyValue={editor() === null ? "grid" : `edit:${editor()}`} direction={editor() === null ? -1 : 1} distance={20} duration={MOTION_MS.desktop.tab} class="gap-2.5">
    <If when={editor() !== null} else={
      <TileGrid items={[...tools(), { id: "" }]} renderItem={renderTool} testID="mcp-grid" />
    }>
      <McpEditor connector={tools().find(tool => tool.id === editor())} onClose={() => editor.set(null)} />
    </If>
  </DirectionalPane>;
}
