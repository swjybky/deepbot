import { computed, effect, signal, untracked, View, type JSX } from "nsh";
import { AddTileCard, Button, configureSectionLayout, DirectionalPane, FormField, MOTION_MS, SectionLabel, SelectField, TextField, TileCard, TileGrid } from "../../../components";
import { dismissFeedback, notify } from "../../../state/feedback";
import { canSend, command, requestPending, requestStatus, runtime, type ConnectorStatus, type T3RuntimeMode } from "../../../state/runtime";
import { modal } from "../../../state/ui";
import type { ConnectorDeleteAction } from "./connector-delete";
import { contextWindows, ExecutorSettings, thinkingLevels } from "./ExecutorSettings";
import { RemoteT3Editor, t3ModeLabel, t3Modes } from "./RemoteT3Editor";

function SelfTile(props: { expanded: boolean; onToggle: () => void }) {
  const executor = () => runtime().settings.executor;
  const info = () => [
    { label: "思考等级", value: thinkingLevels.find(option => option.value === executor().thinkingLevel)?.title ?? executor().thinkingLevel },
    { label: "上下文窗口", value: contextWindows.find(option => option.value === String(executor().contextWindow))?.title ?? String(executor().contextWindow) },
    { label: "图片输入 · 项目说明", value: `${executor().images ? "开" : "关"} · ${executor().projectInstructions ? "开" : "关"}` },
  ];
  return (
    <TileCard
      icon="model" title="Bot 自己" subtitle="内置执行器" status={{ online: true, label: "可用" }} testID="connector-self"
      info={props.expanded ? undefined : info()}
      footerNote={props.expanded ? "进行中的事项从下一次模型请求起生效" : undefined}
      actions={<Button size="sm" label={props.expanded ? "收起" : "配置"} onPress={props.onToggle} testID="self-configure" />}
    >
      {props.expanded ? <View class="w-full min-w-0"><ExecutorSettings /></View> : null}
    </TileCard>
  );
}

function ExecutorTiles(props: { onEditRemote: (id: string) => void; deleteAction: ConnectorDeleteAction }) {
  const connectors = () => runtime().connectors;
  const t3 = () => connectors().find(connector => connector.id === "t3code");
  const opencode = () => connectors().find(connector => connector.id === "opencode");
  const localHerdr = () => connectors().find(connector => connector.herdr && !connector.herdr.machine);
  const remoteHerdrs = () => connectors().filter(connector => Boolean(connector.herdr?.machine));
  const remotes = () => connectors().filter(connector => connector.remoteT3);
  const acps = () => connectors().filter(connector => connector.transport === "acp" && connector.id !== "acp:codex");
  const editing = signal(false);
  const port = signal("");
  const credential = signal("");
  const approvalCredential = signal("");
  const mode = signal<T3RuntimeMode>("full-access");
  const request = signal("");
  const settings = () => t3()?.t3;
  const savedMode = () => settings()?.runtimeMode ?? "full-access";
  const savedPort = () => settings()?.localPort ?? "";
  const local = computed(() => settings()?.localPort !== undefined || settings()?.desktopLocal !== false);
  const pending = () => requestPending(request());
  const canSave = () => canSend() && !pending() && (!!credential().trim() || !!approvalCredential().trim() || mode() !== savedMode() || (local() && !!(port() || savedPort())));
  const closeEditor = () => {
    configureSectionLayout();
    editing.set(false);
    port.set("");
    credential.set("");
    approvalCredential.set("");
    if (!pending()) {
      if (requestStatus(request())?.status === "failed") dismissFeedback(request());
      request.set("");
    }
  };
  const save = () => {
    if (!canSave()) return;
    if (requestStatus(request())?.status === "failed") dismissFeedback(request());
    const retest = mode() === savedMode() && !credential().trim() && !approvalCredential().trim();
    request.set(command({ type: "connector.t3.configure", runtimeMode: mode(),
      ...(local() && (port() !== savedPort() || retest) ? { localPort: port().trim() } : {}),
      ...(credential().trim() ? { token: credential().trim() } : {}),
      ...(approvalCredential().trim() ? { approvalCredential: approvalCredential().trim() } : {}),
    }));
  };
  effect(() => {
    const id = request();
    if (requestStatus(id)?.status === "succeeded") untracked(() => {
      closeEditor();
      notify("success", "T3 Code 配置已保存", id);
    });
  });
  effect(() => {
    if (modal() !== "settings") untracked(() => {
      closeEditor();
      closeOcEditor();
    });
  });

  const ocEditing = signal(false);
  const ocUrl = signal("");
  const ocPassword = signal("");
  const ocRequest = signal("");
  const ocTestRequest = signal("");
  const ocSettings = () => opencode()?.opencode;
  const ocSavedUrl = () => ocSettings()?.configuredUrl ?? "";
  const ocSaving = () => requestPending(ocRequest());
  const ocTesting = () => requestPending(ocTestRequest());
  const ocBusy = () => ocSaving() || ocTesting();
  const closeOcEditor = () => {
    configureSectionLayout();
    ocEditing.set(false);
    ocUrl.set("");
    ocPassword.set("");
    if (!ocSaving()) {
      if (requestStatus(ocRequest())?.status === "failed") dismissFeedback(ocRequest());
      ocRequest.set("");
    }
  };
  const saveOc = () => {
    if (!canSend() || ocBusy()) return;
    if (requestStatus(ocRequest())?.status === "failed") dismissFeedback(ocRequest());
    ocRequest.set(command({
      type: "connector.opencode.configure",
      url: ocUrl().trim(),
      ...(ocPassword().trim() ? { password: ocPassword().trim() } : {}),
    }));
  };
  const testOc = () => {
    if (!canSend() || ocBusy()) return;
    if (requestStatus(ocTestRequest())?.status === "failed") dismissFeedback(ocTestRequest());
    ocTestRequest.set(command({ type: "connector.opencode.configure", testOnly: true }));
  };
  effect(() => {
    const id = ocRequest();
    if (requestStatus(id)?.status === "succeeded") untracked(() => {
      closeOcEditor();
      notify("success", "OpenCode Rune 配置已保存并连接", id);
    });
  });
  effect(() => {
    const id = ocTestRequest();
    if (requestStatus(id)?.status === "succeeded") untracked(() => {
      ocTestRequest.set("");
      notify("success", "OpenCode Rune 桌面端连接正常", id);
    });
  });
  const ocInfo = () => {
    const cfg = ocSettings();
    const active = cfg?.activeUrl;
    const configured = cfg?.configuredUrl;
    const endpointText = active
      ? `${active}（${configured ? "手动配置" : "自动发现"}）`
      : configured
        ? `${configured}（手动配置）`
        : "自动发现（未检测到）";
    const def = cfg?.defaultModel;
    const modelCount = cfg?.models?.length ?? 0;
    const modelText = def
      ? `${def.providerID}/${def.modelID}${modelCount ? ` · ${modelCount} 个可用` : ""}`
      : modelCount
        ? `${modelCount} 个可用模型`
        : cfg?.version
          ? `版本 ${cfg.version}`
          : "连接后自动读取";
    return [
      { label: "连接地址", value: endpointText, testID: "opencode-url-status" },
      { label: "默认模型", value: modelText, testID: "opencode-model-status" },
    ];
  };
  const renderOpenCode = () => (
    <TileCard
      icon="terminal" title={opencode()?.name ?? "OpenCode Rune"} subtitle="桌面执行器" testID="connector-opencode"
      status={{ online: !!opencode()?.available, label: opencode()?.available ? "可用" : "未连接" }}
      description={opencode()?.available ? undefined : opencode()?.reason}
      info={ocEditing() ? undefined : ocInfo()}
      actions={ocEditing() ? <>
        <Button size="sm" label="取消" disabled={ocSaving()} onPress={closeOcEditor} testID="opencode-cancel" />
        <Button size="sm" variant="primary" label={ocSaving() ? "检测中" : "保存并检测"}
          disabled={!canSend() || ocBusy()} onPress={saveOc} testID="opencode-save" />
      </> : <>
        <Button size="sm" label={ocTesting() ? "检测中" : "检测连接"} disabled={!canSend() || ocBusy()} onPress={testOc} testID="opencode-test" />
        <Button size="sm" label="配置连接" disabled={ocBusy()}
          onPress={() => { configureSectionLayout(); ocUrl.set(ocSavedUrl()); ocPassword.set(""); ocEditing.set(true); }} testID="opencode-configure" />
      </>}
    >
      {ocEditing() ? <View class="w-full min-w-0 gap-3" testID="opencode-editor">
        <FormField label="本机连接地址（留空自动发现）">
          <TextField value={ocUrl()} onChange={value => ocUrl.set(value)} onSubmit={saveOc}
            accessibilityLabel="OpenCode Rune 连接地址" placeholder="留空自动发现，或填 http://127.0.0.1:端口"
            readonly={ocSaving()} autoFocus testID="opencode-url" />
        </FormField>
        <FormField label="访问密码（可选）">
          <TextField value={ocPassword()} onChange={value => ocPassword.set(value)} onSubmit={saveOc}
            accessibilityLabel="OpenCode Rune 访问密码"
            placeholder={ocSettings()?.hasPassword ? "已保存密码，留空保留原密码" : "留空自动读取本机 service.json"}
            masked readonly={ocSaving()} testID="opencode-password" />
        </FormField>
      </View> : null}
    </TileCard>
  );

  const info = () => {
    const granted = settings()?.grantedMode;
    return [
      { label: "新派工权限", value: `${t3ModeLabel(savedMode())}${granted && granted !== savedMode() ? ` · T3 已授权${t3ModeLabel(granted)}` : ""}`, testID: "t3-mode-status" },
      { label: "在 DeepBot 审批", value: settings()?.approvalAvailable ? "已连接" : settings()?.approvalReason ?? "未连接", testID: "t3-approval-status" },
    ];
  };
  const items = () => [
    ...(t3() ? [{ id: "t3code", wide: editing() }] : []),
    ...(opencode() ? [{ id: "opencode", wide: ocEditing() }] : []),
    ...(localHerdr() ? [{ id: localHerdr()!.id }] : []),
    ...remoteHerdrs().map(connector => ({ id: connector.id })),
    ...remotes().map(connector => ({ id: connector.id })),
    ...acps().map(connector => ({ id: connector.id })),
    { id: "" },
  ];
  // The editor state belongs to the grid's owner because widening can move the tile to another row.
  const renderT3 = () => (
    <TileCard
      icon="terminal" title={t3()?.name ?? "T3 Code"} subtitle="代码执行器" testID="connector-t3code"
      status={{ online: !!t3()?.available, label: t3()?.available ? (t3()?.dispatch ? "可用" : "只读查询") : "未连接" }}
      description={t3()?.available ? undefined : t3()?.reason}
      info={editing() ? undefined : info()}
      actions={editing() ? <>
        <Button size="sm" label="取消" disabled={pending()} onPress={closeEditor} testID="t3-token-cancel" />
        <Button size="sm" variant="primary" label={pending() ? "连接中" : "保存并连接"}
          disabled={!canSave()} onPress={save} testID="t3-token-save" />
      </> : <Button size="sm" label={pending() ? "连接中" : "配置连接"}
        disabled={pending()} onPress={() => { configureSectionLayout(); mode.set(savedMode()); port.set(savedPort()); editing.set(true); }} testID="t3-configure" />}
    >
      {editing() ? <View class="w-full min-w-0 gap-3" testID="t3-token-editor">
        <If when={local()}><FormField label="本机端口">
          <TextField value={port()} onChange={value => port.set(value)} onSubmit={save} accessibilityLabel="本机端口"
            placeholder="填写 T3 Code 监听的端口（1–65535）" readonly={pending()} autoFocus={!savedPort()} testID="t3-local-port" />
        </FormField></If>
        <FormField label="新派工权限">
          <SelectField form accessibilityLabel="新派工权限" options={t3Modes} value={mode()} onChange={value => mode.set(value as T3RuntimeMode)} disabled={pending()} testID="t3-runtime-mode" />
        </FormField>
        <FormField label="派活连接">
          <TextField value={credential()} onChange={value => credential.set(value)} onSubmit={save}
            accessibilityLabel="T3 Code 配对链接、配对码或 MCP 密钥" placeholder="粘贴配对链接、配对码或 MCP 密钥"
            masked readonly={pending()} autoFocus={!local() || !!savedPort()} testID="t3-token" />
        </FormField>
        <FormField label="审批连接">
          <TextField value={approvalCredential()} onChange={value => approvalCredential.set(value)} onSubmit={save}
            accessibilityLabel="T3 Code 审批设备配对链接或密钥" placeholder="粘贴设备配对链接或审批密钥"
            masked readonly={pending()} testID="t3-approval-token" />
        </FormField>
      </View> : null}
    </TileCard>
  );
  const renderItem = (id: string) => {
    if (!id) return <AddTileCard title="添加执行器" subtitle="远端 T3 Code" accessibilityLabel="添加执行器" testID="executor-add" onPress={() => props.onEditRemote("")} />;
    if (id === "t3code") return renderT3();
    if (id === "opencode") return renderOpenCode();
    return <If when={connectors().find(entry => entry.id === id)}>{connector =>
      <If when={connector().herdr} else={
        <If when={connector().remoteT3} else={<AcpTile connector={connector()} deleteAction={props.deleteAction(connector)} />}>
          <RemoteT3Tile connector={connector()} onManage={() => props.onEditRemote(id)} deleteAction={props.deleteAction(connector)} />
        </If>
      }>
        <HerdrTile connector={connector()} />
      </If>
    }</If>;
  };
  return <TileGrid items={items()} renderItem={renderItem} testID="executor-grid" />;
}

function RemoteT3Tile(props: { connector: ConnectorStatus; onManage: () => void; deleteAction: JSX.Element }) {
  const settings = () => props.connector.t3;
  const enabled = () => props.connector.remoteT3?.enabled;
  const mode = () => settings()?.runtimeMode ?? "approval-required";
  const grant = () => settings()?.grantedMode;
  return <TileCard icon="terminal" title={props.connector.name} subtitle="远端 T3 Code"
    status={{ online: props.connector.available, label: props.connector.available ? "可用" : enabled() ? "未连接" : "已断开" }}
    description={enabled() && !props.connector.available ? props.connector.reason : undefined}
    info={[
      { label: "新派工权限", value: `${t3ModeLabel(mode())}${grant() && grant() !== mode() ? ` · T3 已授权${t3ModeLabel(grant()!)}` : ""}` },
      { label: "在 DeepBot 审批", value: settings()?.approvalAvailable ? "已连接" : "未连接" },
    ]}
    testID={`connector-${props.connector.id}`}
    actions={<>{props.deleteAction}<Button size="sm" label="管理" accessibilityLabel={`管理 ${props.connector.name}`} onPress={props.onManage} /></>}
  />;
}

function herdrMachineStatus(connector: ConnectorStatus): { online: boolean; label: string } {
  const state = connector.herdr?.machineState;
  if (state === "connected" && connector.available) return { online: true, label: "可派活" };
  if (state === "needs_login") return { online: false, label: "需登录" };
  if (state === "connecting") return { online: false, label: "连接中" };
  if (state === "unreachable") return { online: false, label: "不可达" };
  return { online: connector.available, label: connector.available ? "可派活" : "未连接" };
}

function HerdrTile(props: { connector: ConnectorStatus }) {
  const herdr = () => props.connector.herdr;
  const machine = () => herdr()?.machine;
  const agents = () => herdr()?.agents ?? [];
  const installed = () => agents().filter(agent => agent.installed);
  const refreshRequest = signal("");
  const refreshing = () => requestPending(refreshRequest());
  const refresh = () => {
    if (!canSend() || refreshing()) return;
    if (requestStatus(refreshRequest())?.status === "failed") dismissFeedback(refreshRequest());
    refreshRequest.set(command({ type: "connector.herdr.refresh" }));
  };
  effect(() => {
    const id = refreshRequest();
    if (requestStatus(id)?.status === "succeeded") untracked(() => {
      refreshRequest.set("");
      notify("success", "已刷新 Herdr 远端机器状态", id);
    });
  });

  const subtitle = () => {
    const target = machine();
    if (!target) return "终端智能体执行器";
    const host = herdr()?.machineHost;
    return host ? `远端 Herdr · ${host}` : `远端 Herdr · ${target}`;
  };
  const info = () => {
    const target = machine();
    if (!target) {
      return [
        { label: "可启动", value: installed().length ? installed().map(agent => agent.name).join("、") : "未检测到智能体", testID: "herdr-agents" },
        { label: "操作已有终端", value: herdr()?.controlExisting ? "允许" : "仅 DeepBot 启动的", testID: "herdr-control" },
      ];
    }
    const defaultFolder = herdr()?.defaultFolder;
    return [
      {
        label: "可用智能体",
        value: installed().length ? installed().map(agent => agent.name).join("、") : "未探测到（可按名尝试）",
        testID: `herdr-agents-${target}`,
      },
      { label: "权限审批", value: "人工审批（标注机器名）", testID: `herdr-approval-${target}` },
      ...(defaultFolder ? [{ label: "默认目录", value: defaultFolder, testID: `herdr-folder-${target}` }] : []),
    ];
  };
  const actions = () => {
    const target = machine();
    if (!target) {
      return <Button size="sm" label={refreshing() ? "刷新中" : "刷新机器"} disabled={!canSend() || refreshing()} onPress={refresh} testID="herdr-refresh" />;
    }
    if (!props.connector.available) {
      return <Button size="sm" label={refreshing() ? "刷新中" : "重新检测"} disabled={!canSend() || refreshing()} onPress={refresh} testID={`herdr-refresh-${target}`} />;
    }
    return undefined;
  };
  return <TileCard icon="terminal" title={props.connector.name} subtitle={subtitle()}
    status={machine() ? herdrMachineStatus(props.connector) : { online: props.connector.available, label: props.connector.available ? "可派活" : "未连接" }}
    description={props.connector.reason}
    info={info()}
    actions={actions()}
    testID={`connector-${props.connector.id}`}
  />;
}

function AcpTile(props: { connector: ConnectorStatus; deleteAction: JSX.Element }) {
  const removable = computed(() => !!props.connector.removable && !props.connector.builtin);
  return <TileCard icon="terminal" title={props.connector.name} subtitle="ACP 执行器"
    status={{ online: props.connector.available, label: props.connector.available ? "可派活" : "未连接" }}
    description={props.connector.available ? undefined : props.connector.reason}
    testID={`connector-${props.connector.id}`}
    actions={removable() ? props.deleteAction : undefined}
  />;
}

export function ExecutorPage(props: { deleteAction: ConnectorDeleteAction }) {
  const self = signal(false);
  const remoteEditor = signal<string | null>(null);
  effect(() => {
    if (modal() !== "settings") untracked(() => { self.set(false); remoteEditor.set(null); });
  });

  return <DirectionalPane keyValue={remoteEditor() === null ? "grid" : `remote:${remoteEditor()}`} direction={remoteEditor() === null ? -1 : 1} distance={20} duration={MOTION_MS.desktop.tab} class="gap-2.5">
    <If when={remoteEditor() !== null} else={<>
      <ExecutorTiles onEditRemote={id => remoteEditor.set(id)} deleteAction={props.deleteAction} />
      <SectionLabel title="执行偏好" />
      <View class="flex-row"><SelfTile expanded={self()} onToggle={() => { configureSectionLayout(); self.set(!self()); }} /></View>
    </>}>
      <RemoteT3Editor connector={runtime().connectors.find(connector => connector.id === remoteEditor())}
        onClose={() => remoteEditor.set(null)} />
    </If>
  </DirectionalPane>;
}
