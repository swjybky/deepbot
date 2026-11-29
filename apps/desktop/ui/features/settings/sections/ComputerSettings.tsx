import { computed, signal, Text, View } from "nsh";
import type { HostInfo } from "../../../../../../packages/agent/src/protocol";
import { Button, EmptyState, Group, ListRow, SectionLabel, StatusDot, Switch, TextField } from "../../../components";
import { accountLogin, accountLogout, hostRename } from "../../../state/bots";
import { showDeviceBots, showsDeviceBots } from "../../../state/preferences";
import { command, connected, runtime } from "../../../state/runtime";

function deviceDescription(host: HostInfo, reconnecting: boolean) {
  const status = host.online ? "在线" : reconnecting ? "等待中继重连" : "离线";
  const directory = host.online && host.snapshotPending ? "正在同步 Bot 目录" : `${host.botCount} 个 Bot`;
  const legacyHint = host.legacyPeer ? " · 更新对端 DeepBot 可查看完整目录和历史" : "";
  return `${host.platform} · ${status} · ${directory}${legacyHint}`;
}

export function ComputerSettings() {
  const folder = signal("");
  const coordUrl = signal("");
  const email = signal("");
  const password = signal("");
  const inviteCode = signal("");
  const deviceLabel = signal("");
  const renamingHostId = signal("");
  const renameDraft = signal("");

  const add = () => {
    const path = folder().trim();
    if (!path) return;
    command({ type: "settings.update", settings: { connectedFolders: [...new Set([...runtime().settings.connectedFolders, path])] } });
    folder.set("");
  };

  const loginSubmit = () => {
    if (!coordUrl().trim() || !email().trim() || !password()) return;
    accountLogin({
      coordinatorUrl: coordUrl().trim(),
      email: email().trim(),
      password: password(),
      ...(inviteCode().trim() ? { inviteCode: inviteCode().trim() } : {}),
      ...(deviceLabel().trim() ? { deviceLabel: deviceLabel().trim() } : {}),
    });
    password.set("");
  };

  const saveHostRename = () => {
    const id = renamingHostId();
    const label = renameDraft().trim();
    if (!id || !label) return;
    hostRename(id, label);
    renamingHostId.set("");
    renameDraft.set("");
  };

  const acc = () => runtime().account;
  // Snapshots and deltas refresh the account projection while the form is being edited.
  const loggedIn = computed(() => acc()?.loggedIn === true);
  const renaming = computed(() => !!renamingHostId());
  const hosts = () => runtime().hosts ?? [];
  const relayStatus = () => acc()?.reconnecting ? "正在自动重连协调服务" :
    acc()?.lastError || (acc()?.connected ? "中继已连接" : "离线或重连中");

  return <>
    <SectionLabel title="账号与多机同步" first />
    <If when={!loggedIn()} else={<>
      <Group>
        <ListRow
          icon="monitor"
          title={acc()?.email || "已登录账号"}
          description={`${acc()?.coordinatorUrl ?? ""} · ${relayStatus()}`}
          trailing={<View class="flex-row items-center gap-2"><StatusDot online={!!acc()?.connected} /><Button label="退出账号" size="sm" onPress={accountLogout} testID="account-logout" /></View>}
        />
      </Group>
      <SectionLabel title="已绑定设备" />
      <Each of={hosts()} key={(h) => h.hostId}>{(h) => <Group><ListRow
        icon={h().platform === "android" ? "smartphone" : "monitor"}
        title={h().self ? `${h().label}（这台电脑）` : h().label}
        description={deviceDescription(h(), acc()?.reconnecting === true)}
        trailing={<View class="flex-row items-center gap-1.5">
          <StatusDot online={h().online} />
          <Button label="改名" size="sm" onPress={() => { renamingHostId.set(h().hostId); renameDraft.set(h().label); }} testID={`host-rename-${h().hostId}`} />
          <If when={!h().self && h().platform !== "android"}><View class="flex-row items-center gap-2">
            <Text class="text-label text-muted-foreground">显示这台电脑的 Bot</Text>
            <Switch label={`显示${h().label}的 Bot`} checked={showsDeviceBots(h().hostId)} onChange={on => showDeviceBots(h().hostId, on)} testID={`host-show-${h().hostId}`} />
          </View></If>
        </View>}
      /></Group>}</Each>
      <If when={renaming()}><View class="flex-row items-center gap-2" testID="host-rename-bar">
        <View class="min-w-0 flex-1"><TextField value={renameDraft()} onChange={(v) => renameDraft.set(v)} onSubmit={saveHostRename} accessibilityLabel="设备名称" placeholder="输入新的设备名称" testID="host-rename-input" /></View>
        <Button label="保存" size="sm" variant="primary" disabled={!renameDraft().trim()} onPress={saveHostRename} testID="host-rename-save" />
        <Button label="取消" size="sm" onPress={() => renamingHostId.set("")} />
      </View></If>
    </>}><Group>
      <View class="gap-2 p-3" testID="account-login-form">
        <TextField value={coordUrl()} onChange={(v) => coordUrl.set(v)} accessibilityLabel="协调服务地址" placeholder="协调服务地址（如 https://sync.example.com 或 http://127.0.0.1:8787）" testID="coord-url-input" />
        <TextField value={email()} onChange={(v) => email.set(v)} accessibilityLabel="账号邮箱" placeholder="账号邮箱" testID="account-email-input" />
        <TextField value={password()} onChange={(v) => password.set(v)} onSubmit={loginSubmit} masked accessibilityLabel="口令" placeholder="账号口令（至少 8 位）" testID="account-password-input" />
        <TextField value={inviteCode()} onChange={(v) => inviteCode.set(v)} accessibilityLabel="邀请码" placeholder="首次注册邀请码（已预置或已有账号登录可留空）" testID="account-invite-input" />
        <TextField value={deviceLabel()} onChange={(v) => deviceLabel.set(v)} accessibilityLabel="本机名称" placeholder="这台电脑的显示名称（可选）" testID="device-label-input" />
        <View class="flex-row items-center justify-end gap-2">
          <Button variant="primary" label="登录并连接" disabled={!coordUrl().trim() || !email().trim() || !password()} onPress={loginSubmit} testID="account-login-submit" />
        </View>
      </View>
    </Group></If>

    <SectionLabel title="执行电脑" /><Group><ListRow icon="monitor" title={runtime().localHost?.label || "这台电脑"} description={connected() ? "本机服务已连接" : "本机服务未连接"} trailing={<StatusDot online={connected()} />} /></Group>
    <SectionLabel title="已连接的文件夹" />
    <Each of={runtime().settings.connectedFolders} key={(path: string) => path}>{(path) => <Group><ListRow title={path()} trailing={<Button label="断开" size="sm" onPress={() => command({ type: "settings.update", settings: { connectedFolders: runtime().settings.connectedFolders.filter((p) => p !== path()) } })} />} /></Group>}</Each>
    {runtime().settings.connectedFolders.length === 0 ? <EmptyState text="还没有连接文件夹，文件工具仅在授权目录内运行" /> : null}
    <TextField value={folder()} onChange={(v) => folder.set(v)} onSubmit={add} accessibilityLabel="文件夹路径" placeholder="连接一个绝对路径" testID="connected-folder-input" />
    <View class="flex-row"><Button label="连接文件夹" disabled={!folder().trim()} onPress={add} testID="connected-folder-add" /></View>
  </>;
}
