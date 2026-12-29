import { computed, effect, signal, Text, untracked, View } from "nsh";
import { Button, IconButton, Modal, ModalBody, ModalFooter, ModalHeader, TextField } from "../../components";
import { pickFolder } from "../../services/folder-picker";
import { notify } from "../../state/feedback";
import { createHerdrWorkspace } from "../../state/herdr";
import { closeModal, modal } from "../../state/ui";
import { shortFolderName } from "./herdr-chat-model";

export function NewHerdrSpaceDialog() {
  const open = computed(() => modal() === "newHerdrSpace");
  const cwd = signal("");
  const name = signal("");
  const extraDirs = signal<string[]>([]);
  const draftDir = signal("");
  const submitting = signal(false);

  let initialized = false;
  effect(() => {
    if (!open()) {
      initialized = false;
      return;
    }
    if (initialized) return;
    initialized = true;
    cwd.set("");
    name.set("");
    extraDirs.set([]);
    draftDir.set("");
  });

  const browseMain = async () => {
    try {
      const picked = await pickFolder("选择工作区主目录");
      if (picked) {
        cwd.set(picked);
        if (!untracked(name).trim()) {
          name.set(shortFolderName(picked));
        }
      }
    } catch (err) {
      notify("error", err instanceof Error ? err.message : String(err));
    }
  };

  const addExtra = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    const main = untracked(cwd).trim().replace(/\/+$/, "");
    if (main && clean.replace(/\/+$/, "") === main) {
      notify("info", "该目录已是主目录");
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
      const picked = await pickFolder("添加工作区附加目录");
      if (picked) addExtra(picked);
    } catch (err) {
      notify("error", err instanceof Error ? err.message : String(err));
    }
  };

  const submit = async () => {
    if (submitting()) return;
    const mainDir = cwd().trim();
    if (!mainDir) {
      notify("error", "请选择或填写工作区主目录");
      return;
    }
    const pendingExtra = draftDir().trim();
    const mergedExtras = pendingExtra && !extraDirs().includes(pendingExtra)
      ? [...extraDirs(), pendingExtra]
      : [...extraDirs()];
    submitting.set(true);
    try {
      const createdId = await createHerdrWorkspace({
        cwd: mainDir,
        ...(name().trim() ? { name: name().trim() } : {}),
        ...(mergedExtras.length ? { extraDirs: mergedExtras } : {}),
      });
      if (createdId) {
        closeModal();
      }
    } finally {
      submitting.set(false);
    }
  };

  return (
    <Modal open={open()} onClose={closeModal} width={500} testID="new-herdr-space-dialog">
      <ModalHeader title="新增工作区" onClose={closeModal} />
      <ModalBody>
        <View class="gap-4">
          <View class="gap-1.5">
            <Text class="text-caption text-muted-foreground">主目录</Text>
            <View class="flex-row items-center gap-2">
              <View class="min-w-0 flex-1">
                <TextField
                  value={cwd()}
                  onChange={(v) => cwd.set(v)}
                  placeholder="/path/to/project"
                  accessibilityLabel="工作区主目录"
                  testID="new-herdr-space-cwd"
                />
              </View>
              <Button
                label="选择目录"
                variant="secondary"
                size="sm"
                onPress={() => void browseMain()}
                testID="new-herdr-space-browse"
              />
            </View>
          </View>

          <View class="gap-1.5">
            <Text class="text-caption text-muted-foreground">工作区名称（可选）</Text>
            <TextField
              value={name()}
              onChange={(v) => name.set(v)}
              placeholder="留空则默认使用主目录名称"
              accessibilityLabel="工作区名称"
              testID="new-herdr-space-name"
            />
          </View>

          <View class="gap-2">
            <Text class="text-caption text-muted-foreground">附加目录（可选，支持绑定多个文件夹）</Text>
            <Text class="text-caption text-muted-foreground">
              在该工作区下新建智能体对话时，会自动带入这些目录（--add-dir）。
            </Text>
            <If when={extraDirs().length > 0}>
              <View class="gap-1.5" testID="new-herdr-space-extra-list">
                <Each of={extraDirs()} key={(dir: string) => dir}>
                  {(dir) => (
                    <View
                      class="flex-row items-center gap-2 rounded-row border border-edge bg-card px-2.5 py-1.5"
                      testID={`new-herdr-space-extra-row-${dir()}`}
                    >
                      <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-foreground">
                        {dir()}
                      </Text>
                      <IconButton
                        icon="trash"
                        variant="ghost"
                        label={`移除 ${dir()}`}
                        onPress={() => extraDirs.set(extraDirs().filter((d) => d !== dir()))}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </If>
            <View class="flex-row items-center gap-2">
              <View class="min-w-0 flex-1">
                <TextField
                  value={draftDir()}
                  onChange={(v) => draftDir.set(v)}
                  onSubmit={() => addExtra(draftDir())}
                  placeholder="/path/to/another-repo"
                  accessibilityLabel="附加目录路径"
                  testID="new-herdr-space-extra-input"
                />
              </View>
              <Button
                label="浏览"
                variant="secondary"
                size="sm"
                onPress={() => void browseExtra()}
                testID="new-herdr-space-extra-browse"
              />
              <IconButton
                icon="plus"
                label="添加附加目录"
                disabled={!draftDir().trim()}
                onPress={() => addExtra(draftDir())}
                testID="new-herdr-space-extra-add"
              />
            </View>
          </View>
        </View>
      </ModalBody>
      <ModalFooter>
        <Button label="取消" variant="ghost" onPress={closeModal} />
        <Button
          label={submitting() ? "创建中…" : "创建工作区"}
          disabled={submitting()}
          onPress={() => void submit()}
          testID="new-herdr-space-submit"
        />
      </ModalFooter>
    </Modal>
  );
}
