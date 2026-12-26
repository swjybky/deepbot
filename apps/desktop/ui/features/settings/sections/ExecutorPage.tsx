import { effect, signal, Text, untracked, View, type JSX } from "nsh";
import { Button, DirectionalPane, Group, IconTile, ListRow, MOTION_MS, SectionLabel, StatusDot, TextField } from "../../../components";
import { createCommandAction } from "../../../state/command-action";
import { notify } from "../../../state/feedback";
import { canSend, command, runtime, type ConnectorStatus } from "../../../state/runtime";
import { modal } from "../../../state/ui";
import type { IconName } from "../../../theme/icons";
import type { ConnectorDeleteAction } from "./connector-delete";
import { ExecutorSettings } from "./ExecutorSettings";
import { T3Manage, t3ModeLabel } from "./T3Manage";

const connectors = () => runtime().connectors;
const isT3 = (connector: ConnectorStatus) => connector.id === "t3code" || !!connector.remoteT3;
/** Codex runs through Herdr or T3 Code, so its retired ACP entry stays hidden. */
const isExecutor = (connector: ConnectorStatus) =>
  isT3(connector) || !!connector.herdr || !!connector.opencode || (connector.transport === "acp" && connector.id !== "acp:codex");
const isRemote = (connector: ConnectorStatus) => !!connector.remoteT3 || !!connector.herdr?.machine;
/** Executors with an app on this computer that can be attached without typing anything. */
const attachable = (connector: ConnectorStatus) => connector.id === "t3code" || connector.id === "opencode";

function statusLabel(connector: ConnectorStatus): string {
  if (connector.available) return isT3(connector) && !connector.dispatch ? "只读查询" : "可派活";
  if (connector.remoteT3?.enabled === false) return "已断开";
  switch (connector.herdr?.machineState) {
    case "needs_login": return "需登录";
    case "connecting": return "连接中";
    case "unreachable": return "不可达";
    default: return "未接入";
  }
}

function herdrDetails(herdr: NonNullable<ConnectorStatus["herdr"]>): string {
  const agents = herdr.agents.filter(agent => agent.installed).map(agent => agent.name).join("、");
  return [
    herdr.machine ? herdr.machineHost ?? herdr.machine : undefined,
    agents || (herdr.machine ? "未探测到智能体，可按名尝试" : "未检测到智能体"),
    herdr.defaultFolder,
    !herdr.machine && herdr.controlExisting ? "可操作已有终端" : undefined,
  ].filter(Boolean).join(" · ");
}

function details(connector: ConnectorStatus): string {
  const { t3, opencode, herdr } = connector;
  // A remote machine that needs signing in says how; its last known agents are still useful.
  if (herdr) return [connector.available ? undefined : connector.reason, herdrDetails(herdr)].filter(Boolean).join("\n");
  if (!connector.available) {
    // An empty port means it was never connected; any other reason is a failure worth reading.
    if (t3?.localPort === "") return "打开 T3 Code 后点「接入」，会自动完成授权";
    return connector.reason ?? "";
  }
  if (t3) return [connector.remoteT3 ? "T3 Code" : undefined, t3ModeLabel(t3.runtimeMode), t3.approvalAvailable ? "在 DeepBot 审批" : "在 T3 Code 审批"]
    .filter(Boolean).join(" · ");
  if (opencode) {
    const model = opencode.defaultModel;
    return [model ? `默认 ${model.modelID}` : undefined, opencode.models?.length ? `${opencode.models.length} 个模型` : undefined]
      .filter(Boolean).join(" · ") || "桌面执行器";
  }
  return connector.description || "ACP 执行器";
}

function ExecutorRow(props: { icon: IconName; connector: ConnectorStatus; actions?: JSX.Element }) {
  return <ListRow
    testID={`connector-${props.connector.id}`}
    leading={<IconTile icon={props.icon} iconSize={20} />}
    title={props.connector.name}
    description={details(props.connector)}
    trailing={<View class="shrink-0 flex-row items-center gap-3">
      <View class="flex-row items-center gap-1.5">
        <StatusDot online={props.connector.available} />
        <Text class="text-caption text-muted-foreground">{statusLabel(props.connector)}</Text>
      </View>
      {props.actions}
    </View>}
  />;
}

// A string, not JSX text: the nsh bundler panics on "&" followed by Chinese characters.
const linkHint = "在 T3 Code 打开 Settings → Sharing & access，点 Create pairing link，把链接粘贴到这里";

/** The one thing a person may have to paste: T3 Code's own pairing link, for this computer or another. */
function T3LinkForm() {
  const link = signal("");
  const action = createCommandAction({
    successMessage: () => "T3 Code 已接入",
    onSuccess: () => link.set(""),
  });
  const ready = () => canSend() && !action.pending() && !!link().trim();
  const submit = () => {
    if (ready()) action.track(command({ type: "connector.t3.link", link: link().trim() }));
  };
  return <Group>
    <View class="gap-2 px-[18px] py-2.5" testID="t3-link-form">
      <View class="flex-row items-center gap-2">
        <View class="min-w-0 flex-1">
          <TextField value={link()} onChange={value => link.set(value)} onSubmit={submit} readonly={action.pending()}
            accessibilityLabel="T3 Code 配对链接" placeholder="粘贴配对链接，例如 http://192.168.1.8:3773/pair#token=…" testID="t3-link" />
        </View>
        <Button label={action.pending() ? "接入中" : "接入"} disabled={!ready()} onPress={submit} testID="t3-link-submit" />
      </View>
      <Text class="text-caption text-muted-foreground">{linkHint}</Text>
    </View>
  </Group>;
}

function ExecutorList(props: { onManage: (id: string) => void; deleteAction: ConnectorDeleteAction }) {
  const local = () => connectors().filter(connector => isExecutor(connector) && !isRemote(connector));
  const remote = () => connectors().filter(connector => isExecutor(connector) && isRemote(connector));
  /** The executor being attached; empty while all of them are. */
  const target = signal("");
  const attach = createCommandAction<string>({
    onSuccess: (id, connectorId) => {
      const ready = local().filter(connector => connector.available && (!connectorId || connector.id === connectorId)).map(connector => connector.name);
      if (ready.length) notify("success", `已接入 ${ready.join("、")}`, id);
      else notify("info", "没有检测到运行中的执行器，请先打开 T3 Code 或 OpenCode Dev", id);
    },
  });
  const refresh = createCommandAction({ successMessage: () => "已刷新 Herdr 智能体目录与远端机器状态" });
  const connect = (connectorId = "") => {
    if (!canSend() || attach.pending()) return;
    target.set(connectorId);
    attach.track(command({ type: "connector.local.connect", ...(connectorId ? { connectorId } : {}) }), connectorId);
  };
  const refreshHerdr = () => {
    if (canSend() && !refresh.pending()) refresh.track(command({ type: "connector.herdr.refresh" }));
  };
  const attaching = (id: string) => attach.pending() && target() === id;

  const row = (connector: () => ConnectorStatus) => <ExecutorRow connector={connector()}
    icon={connector().opencode || isT3(connector()) ? "monitor" : "terminal"}
    actions={<>
      <If when={!!connector().herdr && (!connector().herdr!.machine || !connector().available)}>
        <Button size="sm" label={refresh.pending() ? "刷新中" : "刷新"} accessibilityLabel={`刷新 ${connector().name}`} disabled={!canSend() || refresh.pending()}
          onPress={refreshHerdr} testID={connector().herdr?.machine ? `herdr-refresh-${connector().herdr!.machine}` : "herdr-refresh"} />
      </If>
      {props.deleteAction(connector)}
      <If when={attachable(connector()) && !connector().available}>
        <Button size="sm" label={attaching(connector().id) ? "接入中" : "接入"} accessibilityLabel={`接入 ${connector().name}`} disabled={!canSend() || attach.pending()}
          onPress={() => connect(connector().id)} testID={`connect-${connector().id}`} />
      </If>
      <If when={!!connector().remoteT3 || (isT3(connector()) && connector().available)}>
        <Button size="sm" label="管理" accessibilityLabel={`管理 ${connector().name}`} onPress={() => props.onManage(connector().id)} testID={`manage-${connector().id}`} />
      </If>
    </>}
  />;

  return <>
    <Group>
      <ListRow
        leading={<IconTile icon="plug" iconSize={20} />}
        title="接入这台电脑上的执行器"
        description="自动找到 T3 Code、OpenCode Dev 和 Herdr，地址和授权都不用填"
        trailing={<Button variant="primary" label={attaching("") ? "接入中" : "一键接入"} disabled={!canSend() || attach.pending()}
          onPress={() => connect()} testID="connect-all" />}
      />
    </Group>
    <SectionLabel title="这台电脑" />
    <Group testID="executor-local"><Each of={local()} key={connector => connector.id}>{row}</Each></Group>
    <If when={remote().length > 0}>
      <SectionLabel title="其他电脑" />
      <Group testID="executor-remote"><Each of={remote()} key={connector => connector.id}>{row}</Each></Group>
    </If>
    <SectionLabel title="用链接接入 T3 Code" />
    <T3LinkForm />
    <SectionLabel title="Bot 自己执行时" />
    <Group testID="connector-self"><ExecutorSettings /></Group>
  </>;
}

export function ExecutorPage(props: { deleteAction: ConnectorDeleteAction }) {
  const managing = signal("");
  const managed = () => connectors().find(connector => connector.id === managing());
  effect(() => {
    if (modal() !== "settings") untracked(() => managing.set(""));
  });

  return <DirectionalPane keyValue={managed() ? `manage:${managing()}` : "list"} direction={managed() ? 1 : -1} distance={20} duration={MOTION_MS.desktop.tab} class="gap-2.5">
    <If when={managed()} else={<ExecutorList onManage={id => managing.set(id)} deleteAction={props.deleteAction} />}>
      {connector => <T3Manage connector={connector()} onClose={() => managing.set("")} />}
    </If>
  </DirectionalPane>;
}
