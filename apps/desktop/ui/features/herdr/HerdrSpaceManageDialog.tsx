import { computed, effect, signal, Text, untracked, View } from "nsh";
import { Button, IconButton, Modal, ModalBody, ModalFooter, ModalHeader, TextField } from "../../components";
import { pickFolder } from "../../services/folder-picker";
import { notify } from "../../state/feedback";
import {
  closeHerdrWorkspace,
  herdrWorkspaces,
  renameHerdrWorkspace,
  setHerdrWorkspaceFolders,
} from "../../state/herdr";
import { closeModal, managingHerdrWorkspaceId, modal } from "../../state/ui";

export function HerdrSpaceManageDialog() {
  const open = computed(() => modal() === "herdrSpaceManage");
  const workspace = computed(() => {
    const id = managingHerdrWorkspaceId();
    return id ? herdrWorkspaces().find((w) => w.workspace_id === id) : undefined;
  });

  const name = signal("");
  const extraDirs = signal<string[]>([]);
  const draftDir = signal("");
  const saving = signal(false);
  const confirmClose = signal(false);

  let initializedFor = "";
  effect(() => {
    if (!open()) {
      initializedFor = "";
      confirmClose.set(false);
      return;
    }
    const ws = workspace();
    if (!ws || initializedFor === ws.workspace_id) return;
    initializedFor = ws.workspace_id;
    name.set(ws.name);
    extraDirs.set([...(ws.extraDirs ?? [])]);
    draftDir.set("");
    confirmClose.set(false);
  });

  const addDir = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    const ws = untracked(workspace);
    if (ws?.cwd && clean.replace(/\/+$/, "") === ws.cwd.replace(/\/+$/, "")) {
      notify("info", "该目录已是此空间的主目录");
      return;
    }
    const cur = untracked(extraDirs);
    if (!cur.includes(clean)) {
      extraDirs.set([...cur, clean]);
    }
    draftDir.set("");
  };

  const browseExtra = async () => {
    try {
      const picked = await pickFolder("添加空间附加文件夹");
      if (picked) addDir(picked);
    } catch (err) {
      notify("error", err instanceof Error ? err.message : String(err));
    }
  };

  const save = async () => {
    const ws = untracked(workspace);
    if (!ws || saving()) return;
    const nextName = name().trim();
    if (!nextName) {
      notify("error", "空间名称不能为空");
      return;
    }
    const pendingDraft = draftDir().trim();
    const nextDirs = pendingDraft && !extraDirs().includes(pendingDraft)
      ? [...extraDirs(), pendingDraft]
      : [...extraDirs()];
    saving.set(true);
    try {
      let ok = true;
      if (nextName !== ws.name) {
        ok = await renameHerdrWorkspace(ws.workspace_id, nextName);
      }
      const prevDirs = ws.extraDirs ?? [];
      const dirsChanged =
        nextDirs.length !== prevDirs.length || nextDirs.some((d, i) => d !== prevDirs[i]);
      if (ok && dirsChanged) {
        ok = await setHerdrWorkspaceFolders(ws.workspace_id, nextDirs);
      }
      if (ok) {
        draftDir.set("");
        closeModal();
      }
    } finally {
      saving.set(false);
    }
  };

  const handleCloseSpace = async () => {
    const ws = untracked(workspace);
    if (!ws || saving()) return;
    if (!confirmClose()) {
      confirmClose.set(true);
      return;
    }
    saving.set(true);
    try {
      const ok = await closeHerdrWorkspace(ws.workspace_id);
      if (ok) closeModal();
    } finally {
      saving.set(false);
    }
  };

  return (
    <Modal open={open() && !!workspace()} onClose={closeModal} width={500} testID="herdr-space-manage-dialog">
      <ModalHeader title={`管理工作区 · ${workspace()?.name ?? ""}`} onClose={closeModal} />
      <ModalBody>
        <View class="gap-4">
          <View class="gap-1.5">
            <Text class="text-caption text-muted-foreground">工作区名称</Text>
            <TextField
              value={name()}
              onChange={(v) => name.set(v)}
              placeholder="输入工作区名称"
              accessibilityLabel="工作区名称"
              testID="herdr-space-manage-name"
            />
          </View>

          <View class="gap-1.5">
            <Text class="text-caption text-muted-foreground">主目录</Text>
            <View class="rounded-field border border-edge bg-secondary/50 px-3 py-2">
              <Text class="text-caption text-foreground" testID="herdr-space-manage-main-cwd">
                {workspace()?.cwd || "未设置"}
              </Text>
            </View>
          </View>

          <View class="gap-2">
            <Text class="text-caption text-muted-foreground">附加文件夹（--add-dir）</Text>
            <Text class="text-caption text-muted-foreground">
              附加文件夹会随该空间的新开智能体线程一起传入，适合前后端或多仓库协作。
            </Text>
            <If when={extraDirs().length > 0}>
              <View class="gap-1.5" testID="herdr-space-manage-extra-list">
                <Each of={extraDirs()} key={(dir: string) => dir}>
                  {(dir) => (
                    <View
                      class="flex-row items-center gap-2 rounded-row border border-edge bg-card px-2.5 py-1.5"
                      testID={`herdr-space-extra-row-${dir()}`}
                    >
                      <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-foreground">
                        {dir()}
                      </Text>
                      <IconButton
                        icon="trash"
                        variant="ghost"
                        label={`移除 ${dir()}`}
                        onPress={() => extraDirs.set(extraDirs().filter((d) => d !== dir()))}
                        testID={`herdr-space-extra-remove-${dir()}`}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </If>
            <If when={extraDirs().length === 0}>
              <Text class="text-caption text-faint-foreground" testID="herdr-space-manage-extra-empty">
                暂无附加文件夹
              </Text>
            </If>
            <View class="flex-row items-center gap-2">
              <View class="min-w-0 flex-1">
                <TextField
                  value={draftDir()}
                  onChange={(v) => draftDir.set(v)}
                  onSubmit={() => addDir(draftDir())}
                  placeholder="/path/to/another-repo"
                  accessibilityLabel="添加附加文件夹路径"
                  testID="herdr-space-manage-extra-input"
                />
              </View>
              <Button
                label="浏览"
                variant="secondary"
                size="sm"
                onPress={() => void browseExtra()}
                testID="herdr-space-manage-extra-browse"
              />
              <IconButton
                icon="plus"
                label="添加附加文件夹"
                disabled={!draftDir().trim()}
                onPress={() => addDir(draftDir())}
                testID="herdr-space-manage-extra-add"
              />
            </View>
          </View>
        </View>
      </ModalBody>
      <ModalFooter
        leading={
          <Button
            label={confirmClose() ? "确认关闭空间" : "关闭空间"}
            variant="secondary"
            size="sm"
            disabled={saving()}
            onPress={() => void handleCloseSpace()}
            testID="herdr-space-manage-close"
          />
        }
      >
        <Button label="取消" variant="ghost" onPress={closeModal} />
        <Button
          label={saving() ? "保存中…" : "保存"}
          disabled={saving()}
          onPress={() => void save()}
          testID="herdr-space-manage-save"
        />
      </ModalFooter>
    </Modal>
  );
}
