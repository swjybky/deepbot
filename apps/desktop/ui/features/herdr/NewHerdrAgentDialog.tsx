import { computed, effect, signal, Text, untracked, View } from "nsh";
import { Button, IconButton, Modal, ModalBody, ModalFooter, ModalHeader, SelectField, Switch, TextField } from "../../components";
import { pickFolder } from "../../services/folder-picker";
import { notify } from "../../state/feedback";
import { createHerdrAgentSession, herdrInstalledAgents, herdrWorkspaces } from "../../state/herdr";
import { closeModal, modal, newHerdrAgentWorkspaceId } from "../../state/ui";
import { HERDR_AGENT_CATALOG, HERDR_TERMINAL_ENTRY } from "./herdr-chat-model";

const DIALOG_AGENTS = [
  ...HERDR_AGENT_CATALOG.map((entry) => ({
    value: entry.id,
    title: entry.id === "agy" ? `${entry.menuLabel} (agy)` : entry.menuLabel,
  })),
  { value: HERDR_TERMINAL_ENTRY.id, title: "纯终端 Shell" },
];

export function NewHerdrAgentDialog() {
  const open = computed(() => modal() === "newHerdrAgent");
  const workspaceId = signal("");
  const cwd = signal("");
  const extraDirs = signal<string[]>([]);
  const extraDraft = signal("");
  const showExtraDirs = signal(false);
  const agent = signal("claude");
  const prompt = signal("");
  const worktree = signal(false);
  const submitting = signal(false);

  const selectedWorkspace = computed(() =>
    workspaceId() ? herdrWorkspaces().find((w) => w.workspace_id === workspaceId()) : undefined
  );

  const workspaceOptions = computed(() => [
    { value: "", title: "按目录新建或自动匹配工作区" },
    ...herdrWorkspaces().map((w) => ({
      value: w.workspace_id,
      title: `${w.name}${w.extraDirs?.length ? ` (+${w.extraDirs.length})` : ""}${w.cwd ? ` (${w.cwd})` : ""}`,
    })),
  ]);

  const agentOptions = computed(() => {
    const installed = new Set(herdrInstalledAgents() ?? []);
    return DIALOG_AGENTS.map((item) => ({
      value: item.value,
      title: item.value && installed.has(item.value) ? `${item.title} · 已安装` : item.title,
    }));
  });

  let initialized = false;
  effect(() => {
    if (!open()) {
      initialized = false;
      return;
    }
    if (initialized) return;
    initialized = true;
    const preselectedId = untracked(newHerdrAgentWorkspaceId);
    const list = untracked(herdrWorkspaces);
    const chosenWs = (preselectedId ? list.find((w) => w.workspace_id === preselectedId) : undefined) ?? list[0];
    if (preselectedId && chosenWs) {
      workspaceId.set(chosenWs.workspace_id);
      if (chosenWs.cwd) cwd.set(chosenWs.cwd);
    } else if (!untracked(workspaceId) && chosenWs) {
      workspaceId.set(chosenWs.workspace_id);
      if (!untracked(cwd) && chosenWs.cwd) cwd.set(chosenWs.cwd);
    }
    extraDirs.set([]);
    extraDraft.set("");
    showExtraDirs.set(false);
    const installed = untracked(herdrInstalledAgents) ?? [];
    const curAgent = untracked(agent);
    if (installed.length > 0 && curAgent && !installed.includes(curAgent)) {
      agent.set(installed[0]!);
    }
  });

  const addExtraDir = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    const cur = untracked(extraDirs);
    if (!cur.includes(clean)) extraDirs.set([...cur, clean]);
    extraDraft.set("");
  };

  const browseExtraFolder = async () => {
    try {
      const picked = await pickFolder("添加空间附加文件夹");
      if (picked) addExtraDir(picked);
    } catch (err) {
      notify("error", err instanceof Error ? err.message : String(err));
    }
  };

  const browseFolder = async () => {
    try {
      const picked = await pickFolder("选择工作目录");
      if (picked) {
        cwd.set(picked);
        workspaceId.set("");
      }
    } catch (err) {
      notify("error", err instanceof Error ? err.message : String(err));
    }
  };

  const submit = async () => {
    if (submitting()) return;
    if (!workspaceId().trim() && !cwd().trim()) {
      notify("error", "请选择已有工作区或填写本地工作目录");
      return;
    }
    submitting.set(true);
    try {
      const pendingExtra = extraDraft().trim();
      const mergedExtras = pendingExtra && !extraDirs().includes(pendingExtra)
        ? [...extraDirs(), pendingExtra]
        : [...extraDirs()];
      const ok = await createHerdrAgentSession({
        ...(workspaceId().trim() ? { workspaceId: workspaceId().trim() } : {}),
        cwd: cwd().trim(),
        ...(!workspaceId().trim() && mergedExtras.length ? { extraDirs: mergedExtras } : {}),
        agent: agent(),
        prompt: prompt(),
        worktree: worktree(),
      });
      if (ok) {
        prompt.set("");
        extraDirs.set([]);
        extraDraft.set("");
        closeModal();
      }
    } finally {
      submitting.set(false);
    }
  };

  return (
    <Modal open={open()} onClose={closeModal} width={480} testID="new-herdr-agent-dialog">
      <ModalHeader title="新建 Herdr 会话" onClose={closeModal} />
      <ModalBody>
        <View class="gap-3.5">
          <View class="gap-1.5">
            <Text class="text-caption text-muted-foreground">工作区</Text>
            <SelectField
              value={workspaceId()}
              options={workspaceOptions()}
              onChange={(val) => {
                workspaceId.set(val);
                const found = herdrWorkspaces().find((w) => w.workspace_id === val);
                if (found?.cwd) cwd.set(found.cwd);
              }}
              accessibilityLabel="选择 Herdr 工作区"
              testID="new-herdr-workspace"
            />
          </View>

          <View class="gap-1.5">
            <Text class="text-caption text-muted-foreground">工作目录</Text>
            <View class="flex-row items-center gap-2">
              <View class="min-w-0 flex-1">
                <TextField
                  value={cwd()}
                  onChange={(v) => {
                    cwd.set(v);
                    if (v.trim()) workspaceId.set("");
                  }}
                  placeholder="/path/to/project"
                  accessibilityLabel="工作目录"
                  testID="new-herdr-cwd"
                />
              </View>
              <Button label="选择目录" variant="secondary" size="sm" onPress={() => void browseFolder()} testID="new-herdr-browse" />
            </View>
          </View>

          <If when={!!selectedWorkspace()?.extraDirs?.length}>
            <View class="rounded-row border border-edge/70 bg-secondary/40 px-3 py-2" testID="new-herdr-ws-extra-preview">
              <Text class="text-caption text-muted-foreground">
                {`该空间已挂载附加目录：${selectedWorkspace()!.extraDirs!.join("、")}`}
              </Text>
            </View>
          </If>

          <If when={!workspaceId().trim()}>
            <If
              when={showExtraDirs() || extraDirs().length > 0}
              else={
                <View class="self-start">
                  <Button
                    label="+ 添加更多文件夹"
                    variant="ghost"
                    size="sm"
                    onPress={() => showExtraDirs.set(true)}
                    testID="new-herdr-extra-dirs-toggle"
                  />
                </View>
              }
            >
              <View class="gap-1.5">
                <Text class="text-caption text-muted-foreground">更多文件夹（可选，附加到新建空间）</Text>
                <Each of={extraDirs()} key={(dir: string) => dir}>
                  {(dir) => (
                    <View class="flex-row items-center gap-2 rounded-row border border-edge bg-card px-2.5 py-1">
                      <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-foreground">{dir()}</Text>
                      <IconButton
                        icon="trash"
                        variant="ghost"
                        label={`移除 ${dir()}`}
                        onPress={() => extraDirs.set(extraDirs().filter((d) => d !== dir()))}
                      />
                    </View>
                  )}
                </Each>
                <View class="flex-row items-center gap-2">
                  <View class="min-w-0 flex-1">
                    <TextField
                      value={extraDraft()}
                      onChange={(v) => extraDraft.set(v)}
                      onSubmit={() => addExtraDir(extraDraft())}
                      placeholder="/path/to/another-repo"
                      accessibilityLabel="附加文件夹路径"
                      testID="new-herdr-extra-input"
                    />
                  </View>
                  <Button label="浏览" variant="secondary" size="sm" onPress={() => void browseExtraFolder()} />
                  <IconButton icon="plus" label="添加附加文件夹" disabled={!extraDraft().trim()} onPress={() => addExtraDir(extraDraft())} testID="new-herdr-extra-add" />
                </View>
              </View>
            </If>
          </If>

          <View class="gap-1.5">
            <Text class="text-caption text-muted-foreground">Agent 类型</Text>
            <SelectField
              value={agent()}
              options={agentOptions()}
              onChange={(v) => agent.set(v)}
              accessibilityLabel="选择 Agent 类型"
              testID="new-herdr-agent-kind"
            />
          </View>

          <View class="gap-1.5">
            <Text class="text-caption text-muted-foreground">初始任务（可选）</Text>
            <TextField
              value={prompt()}
              onChange={(v) => prompt.set(v)}
              placeholder="启动后自动发送的第一条指令…"
              accessibilityLabel="初始任务"
              testID="new-herdr-prompt"
            />
          </View>

          <View class="flex-row items-center justify-between rounded-row border border-edge bg-secondary/50 px-3 py-2">
            <View class="min-w-0 flex-1 pr-2">
              <Text class="text-label font-medium text-foreground">在独立 Git Worktree 中运行</Text>
              <Text class="text-caption text-muted-foreground">若目录为 Git 仓库，自动隔离工作树</Text>
            </View>
            <Switch checked={worktree()} onChange={(v) => worktree.set(v)} label="使用独立 Git Worktree" testID="new-herdr-worktree" />
          </View>
        </View>
      </ModalBody>
      <ModalFooter>
        <Button label="取消" variant="ghost" onPress={closeModal} />
        <Button
          label={submitting() ? "启动中…" : "启动会话"}
          disabled={submitting()}
          onPress={() => void submit()}
          testID="new-herdr-submit"
        />
      </ModalFooter>
    </Modal>
  );
}
