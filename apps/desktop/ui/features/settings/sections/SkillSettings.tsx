import { effect, signal, Text, untracked, View } from "nsh";
import { AlertDialog } from "nsh/base";
import { errorMessage } from "../../../../../../packages/agent/src/wire-values";
import {
  AddTileCard,
  Button,
  FormField,
  Group,
  MultiSelectField,
  SectionLabel,
  StatusDot,
  Switch,
  TextField,
  TileCard,
  TileGrid,
} from "../../../components";
import { pickFolder } from "../../../services/folder-picker";
import { dismissFeedback, notify } from "../../../state/feedback";
import {
  canSend,
  command,
  requestPending,
  requestStatus,
  runtime,
  type RuntimeBot,
  type SkillEntry,
} from "../../../state/runtime";
import { duringNativeModal, modal } from "../../../state/ui";

type SkillView =
  | { kind: "list" }
  | { kind: "import" }
  | { kind: "manage"; skillId: string };

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

function skillHealthBadge(skill: SkillEntry): { online: boolean; label: string } {
  switch (skill.health) {
    case "ready":
      return { online: true, label: "可用" };
    case "missing_skill_md":
      return { online: false, label: "缺 SKILL.md" };
    case "invalid":
      return { online: false, label: "格式无效" };
    case "unreadable":
      return { online: false, label: "无法读取" };
  }
}

function localOwnedBots(): RuntimeBot[] {
  const state = runtime();
  const localHostId = state.localHost?.hostId;
  return state.bots.filter(
    (bot) =>
      bot.share?.role !== "guest" &&
      (!bot.homeHostId || !localHostId || bot.homeHostId === localHostId),
  );
}

function formatBotLabel(list: readonly RuntimeBot[], id: string): string {
  const bot = list.find((item) => item.id === id);
  if (!bot) return "已移除的 Bot";
  const duplicate = list.some((item) => item.id !== id && item.name === bot.name);
  return `${bot.name}${bot.hidden ? "（已隐藏）" : ""}${duplicate ? ` · ${id.slice(-8)}` : ""}`;
}

function SkillTile(props: {
  skill: SkillEntry;
  deleting: boolean;
  onDelete: () => void;
  onManage: () => void;
}) {
  const badge = () => skillHealthBadge(props.skill);
  const enabledCount = () =>
    localOwnedBots().filter((bot) => bot.skillIds?.includes(props.skill.id)).length;
  const description = () =>
    props.skill.health === "ready"
      ? props.skill.description || undefined
      : props.skill.reason || badge().label;
  return (
    <TileCard
      icon="skill"
      title={props.skill.name}
      subtitle={props.skill.id}
      status={badge()}
      description={description()}
      info={[
        { label: "文件", value: `${props.skill.fileCount} 个 · ${formatSize(props.skill.totalBytes)}` },
        {
          label: "已启用 Bot",
          value: enabledCount() ? `${enabledCount()} 个` : "未启用",
          testID: "skill-bot-access",
        },
      ]}
      testID={`skill-${props.skill.id}`}
      actions={
        <>
          <Button
            size="sm"
            variant="ghost"
            label="删除"
            accessibilityLabel={`删除 ${props.skill.name}`}
            disabled={!canSend() || props.deleting}
            onPress={props.onDelete}
            testID={`skill-delete-${props.skill.id}`}
          />
          <Button
            size="sm"
            label="管理"
            accessibilityLabel={`管理 ${props.skill.name}`}
            onPress={props.onManage}
            testID={`skill-manage-${props.skill.id}`}
          />
        </>
      }
    />
  );
}

function SkillImportView(props: { onClose: () => void }) {
  const sourcePath = signal("");
  const botIds = signal<string[]>([]);
  const allowNewBots = signal(false);
  const picking = signal(false);
  const resolvingConflict = signal(false);
  const request = signal("");
  let handledRequest = "";
  let closed = false;

  const bots = () => localOwnedBots();
  const botLabel = (id: string) => formatBotLabel(bots(), id);
  const pending = () => requestPending(request()) || resolvingConflict();
  const canSubmit = () => canSend() && !pending() && !picking() && !!sourcePath().trim();

  const close = () => {
    closed = true;
    const id = request();
    if (id && requestStatus(id)?.status === "failed") dismissFeedback(id);
    props.onClose();
  };

  const browse = async () => {
    if (pending() || picking()) return;
    picking.set(true);
    try {
      const picked = await pickFolder("选择技能文件夹");
      if (!closed && picked) sourcePath.set(picked);
    } catch (error) {
      if (!closed) notify("error", errorMessage(error));
    } finally {
      picking.set(false);
    }
  };

  const submit = (conflict?: "overwrite" | "rename") => {
    const trimmed = sourcePath().trim();
    if (!trimmed || !canSend() || requestPending(request())) return;
    dismissFeedback(request());
    const validBotIds = botIds().filter((id) => bots().some((bot) => bot.id === id));
    request.set(
      command({
        type: "skill.import",
        sourcePath: trimmed,
        ...(conflict ? { conflict } : {}),
        ...(validBotIds.length ? { botIds: validBotIds } : {}),
        ...(allowNewBots() ? { allowNewBots: true } : {}),
      }),
    );
  };

  const resolveConflict = async (message: string) => {
    resolvingConflict.set(true);
    try {
      const result = await duringNativeModal(() =>
        AlertDialog.show({
          title: "技能已存在",
          description: message || "共享技能库中已存在同名技能，请选择处理方式",
          actions: [
            { id: "cancel", label: "取消", role: "cancel" },
            { id: "rename", label: "重命名保留" },
            { id: "overwrite", label: "覆盖已有", role: "destructive" },
          ],
        }),
      );
      if (closed || modal() !== "settings") return;
      if (result.action === "rename") submit("rename");
      else if (result.action === "overwrite") submit("overwrite");
    } finally {
      resolvingConflict.set(false);
    }
  };

  effect(() => {
    const id = request();
    if (!id || id === handledRequest) return;
    const status = requestStatus(id);
    if (!status || status.status === "pending") return;
    handledRequest = id;
    if (status.status === "succeeded") {
      untracked(() => {
        notify("success", "技能已导入", id);
        closed = true;
        props.onClose();
      });
      return;
    }
    if (status.status === "failed" && status.code === "SKILL_CONFLICT") {
      untracked(() => {
        dismissFeedback(id);
        void resolveConflict(status.message);
      });
    }
  });

  return (
    <>
      <SectionLabel title="导入技能" first />
      <Group>
        <View class="w-full gap-3 px-[18px] py-2.5" testID="skill-import-view">
          <FormField label="技能文件夹路径">
            <View class="flex-row items-center gap-2">
              <View class="min-w-0 flex-1">
                <TextField
                  value={sourcePath()}
                  onChange={(value) => sourcePath.set(value)}
                  onSubmit={() => submit()}
                  accessibilityLabel="技能文件夹路径"
                  placeholder="选择或输入包含 SKILL.md 的技能文件夹路径"
                  readonly={pending() || picking()}
                  testID="skill-import-path"
                />
              </View>
              <Button
                size="sm"
                label={picking() ? "选择中" : "选择文件夹"}
                disabled={pending() || picking()}
                onPress={() => void browse()}
                testID="skill-import-browse"
              />
            </View>
          </FormField>
          <FormField label="初始启用 Bot（选填）">
            <MultiSelectField
              options={bots().map((bot) => bot.id)}
              value={botIds()}
              onChange={(value) => botIds.set(value)}
              optionLabel={botLabel}
              accessibilityLabel="初始启用 Bot"
              placeholder="暂不启用任何 Bot"
              searchLabel="搜索 Bot"
              emptyLabel="暂无匹配的 Bot"
              selectedLabel={(count) => `已选 ${count} 个 Bot`}
              disabled={pending()}
              testID="skill-import-bots"
            />
          </FormField>
          <View class="flex-row items-center justify-between gap-3">
            <View class="flex-1 gap-0.5">
              <Text class="text-body text-foreground">新建 Bot 默认可用</Text>
              <Text class="text-caption text-muted-foreground">仅影响之后创建的 Bot</Text>
            </View>
            <Switch
              label="新建 Bot 默认可用"
              checked={allowNewBots()}
              onChange={(value) => allowNewBots.set(value)}
              disabled={pending()}
              testID="skill-import-allow-new"
            />
          </View>
          <Text class="text-caption text-muted-foreground">
            会将所选文件夹复制到共享技能目录，原目录不会被修改
          </Text>
          <View class="flex-row justify-end gap-2">
            <Button
              size="sm"
              label="取消"
              disabled={pending()}
              onPress={close}
              testID="skill-import-cancel"
            />
            <Button
              size="sm"
              variant="primary"
              label={pending() ? "导入中" : "导入技能"}
              disabled={!canSubmit()}
              onPress={() => submit()}
              testID="skill-import-submit"
            />
          </View>
        </View>
      </Group>
    </>
  );
}

function SkillManageView(props: { skill: SkillEntry; onClose: () => void }) {
  const initialBotIds = localOwnedBots()
    .filter((bot) => bot.skillIds?.includes(props.skill.id))
    .map((bot) => bot.id);
  const initialBotSet = new Set(initialBotIds);
  const initialAllowNew = runtime().settings.defaultSkillIds?.includes(props.skill.id) ?? false;

  const botIds = signal<string[]>([...initialBotIds]);
  const allowNewBots = signal<boolean>(initialAllowNew);
  const request = signal("");
  let handledRequest = "";

  const latestSkill = () =>
    (runtime().skills ?? []).find((item) => item.id === props.skill.id) ?? props.skill;
  const isReady = () => latestSkill().health === "ready";
  const badge = () => skillHealthBadge(latestSkill());
  const bots = () => localOwnedBots();
  const selectableBotIds = () =>
    isReady() ? bots().map((bot) => bot.id) : bots().filter((bot) => initialBotSet.has(bot.id)).map((bot) => bot.id);
  const botLabel = (id: string) => formatBotLabel(bots(), id);
  const pending = () => requestPending(request());
  const canSave = () => canSend() && !pending();

  const close = () => {
    const id = request();
    if (id && requestStatus(id)?.status === "failed") dismissFeedback(id);
    props.onClose();
  };

  const save = () => {
    if (!canSave()) return;
    dismissFeedback(request());
    const validIds = botIds().filter((id) => bots().some((bot) => bot.id === id));
    request.set(
      command({
        type: "skill.access.update",
        skillId: props.skill.id,
        botIds: isReady() ? validIds : validIds.filter((id) => initialBotSet.has(id)),
        allowNewBots: isReady() ? allowNewBots() : allowNewBots() && initialAllowNew,
      }),
    );
  };

  effect(() => {
    const id = request();
    if (!id || id === handledRequest) return;
    const status = requestStatus(id);
    if (!status || status.status === "pending") return;
    handledRequest = id;
    if (status.status === "succeeded") {
      untracked(() => {
        notify("success", "技能设置已保存", id);
        props.onClose();
      });
    }
  });

  return (
    <>
      <SectionLabel title="管理技能" first />
      <Group>
        <View class="w-full gap-3 px-[18px] py-2.5" testID="skill-editor">
          <View class="gap-1.5 rounded-field border border-border bg-secondary px-3.5 py-3">
            <View class="flex-row items-center justify-between gap-2">
              <View class="min-w-0 flex-1">
                <Text class="line-clamp-1 text-body font-semibold text-foreground">{latestSkill().name}</Text>
                <Text class="line-clamp-1 text-caption text-muted-foreground">{latestSkill().id}</Text>
              </View>
              <View class="shrink-0 flex-row items-center gap-1.5">
                <StatusDot online={badge().online} />
                <Text class="text-caption text-muted-foreground">{badge().label}</Text>
              </View>
            </View>
            <If when={!!(isReady() ? latestSkill().description : latestSkill().reason)}>
              <Text class="text-label text-muted-foreground">
                {isReady() ? latestSkill().description : latestSkill().reason}
              </Text>
            </If>
            <Text class="text-caption text-muted-foreground">
              {`共 ${latestSkill().fileCount} 个文件 · ${formatSize(latestSkill().totalBytes)}`}
            </Text>
          </View>
          <If when={!isReady()}>
            <Text class="text-caption text-muted-foreground" testID="skill-editor-unhealthy-note">
              该技能当前异常，修复后方可为新 Bot 启用或设为新建默认；仍可取消已有 Bot 的勾选
            </Text>
          </If>
          <FormField label="已启用 Bot">
            <MultiSelectField
              options={selectableBotIds()}
              value={botIds()}
              onChange={(value) =>
                botIds.set(isReady() ? value : value.filter((id) => initialBotSet.has(id)))
              }
              optionLabel={botLabel}
              accessibilityLabel="已启用 Bot"
              placeholder="未启用任何 Bot"
              searchLabel="搜索 Bot"
              emptyLabel={isReady() ? "暂无匹配的 Bot" : "修复技能后方可新启用"}
              selectedLabel={(count) => `已选 ${count} 个 Bot`}
              disabled={pending()}
              testID="skill-editor-bots"
            />
          </FormField>
          <View class="flex-row items-center justify-between gap-3">
            <View class="flex-1 gap-0.5">
              <Text class="text-body text-foreground">新建 Bot 默认可用</Text>
              <Text class="text-caption text-muted-foreground">仅影响之后创建的 Bot</Text>
            </View>
            <Switch
              label="新建 Bot 默认可用"
              checked={allowNewBots()}
              onChange={(value) => {
                if (!isReady() && value && !initialAllowNew) return;
                allowNewBots.set(value);
              }}
              disabled={pending() || (!isReady() && !allowNewBots())}
              testID="skill-editor-allow-new"
            />
          </View>
          <View class="flex-row justify-end gap-2">
            <Button
              size="sm"
              label="取消"
              disabled={pending()}
              onPress={close}
              testID="skill-editor-cancel"
            />
            <Button
              size="sm"
              variant="primary"
              label={pending() ? "保存中" : "保存"}
              disabled={!canSave()}
              onPress={save}
              testID="skill-editor-save"
            />
          </View>
        </View>
      </Group>
    </>
  );
}

export function SkillSettings() {
  const view = signal<SkillView>({ kind: "list" });
  const refreshReq = signal("");
  const deletingReq = signal<{ id: string } | null>(null);

  const skills = () => runtime().skills ?? [];
  const skillsFolder = () => runtime().skillsFolder ?? "";
  const readyCount = () => skills().filter((skill) => skill.health === "ready").length;
  const empty = () => skills().length === 0;
  const refreshing = () => requestPending(refreshReq());
  const deleting = () => deletingReq() !== null;

  const refresh = () => {
    if (!canSend() || refreshing()) return;
    refreshReq.set(command({ type: "skill.refresh" }));
  };

  const removeSkill = async (skill: SkillEntry) => {
    if (!canSend() || deleting()) return;
    deletingReq.set({ id: "" });
    try {
      const result = await duringNativeModal(() =>
        AlertDialog.show({
          title: "删除技能",
          description: `删除「${skill.name}」会从共享目录移除技能文件，并取消所有 Bot 的启用授权`,
          actions: [
            { id: "cancel", label: "取消", role: "cancel" },
            { id: "delete", label: "删除", role: "destructive" },
          ],
        }),
      );
      if (result.action === "delete" && canSend()) {
        deletingReq.set({ id: command({ type: "skill.delete", skillId: skill.id }) });
      }
    } finally {
      if (deletingReq()?.id === "") deletingReq.set(null);
    }
  };

  effect(() => {
    const pending = deletingReq();
    if (!pending?.id) return;
    const status = requestStatus(pending.id)?.status;
    if (status === "succeeded" || status === "failed") {
      untracked(() => {
        if (status === "succeeded") notify("success", "技能已删除", pending.id);
        deletingReq.set(null);
      });
    }
  });

  effect(() => {
    if (modal() !== "settings") untracked(() => view.set({ kind: "list" }));
  });

  const renderItem = (id: string) => {
    if (!id) {
      return (
        <AddTileCard
          title={empty() ? "暂无技能" : "导入技能"}
          subtitle={empty() ? "导入本地技能文件夹" : "复制技能目录到共享库"}
          accessibilityLabel={empty() ? "暂无技能，导入本地技能文件夹" : "导入技能"}
          tooltip={empty() ? "导入技能" : undefined}
          testID="skill-add"
          onPress={() => view.set({ kind: "import" })}
        />
      );
    }
    return (
      <If when={skills().find((skill) => skill.id === id)}>
        {(skill) => (
          <SkillTile
            skill={skill()}
            deleting={deleting()}
            onDelete={() => void removeSkill(skill())}
            onManage={() => view.set({ kind: "manage", skillId: id })}
          />
        )}
      </If>
    );
  };

  const managedSkill = () => {
    const current = view();
    return current.kind === "manage"
      ? skills().find((skill) => skill.id === current.skillId)
      : undefined;
  };

  return (
    <If
      when={view().kind === "import"}
      else={
        <If
          when={managedSkill()}
          else={
            <View class="gap-4" testID="skill-settings">
              <View class="flex-row items-center justify-between gap-3">
                <View class="min-w-0 flex-1 gap-0.5">
                  <If when={!!skillsFolder()}>
                    <Text class="line-clamp-1 text-caption text-muted-foreground" testID="skills-folder">
                      {`共享目录：${skillsFolder()}`}
                    </Text>
                  </If>
                  <Text class="text-caption text-muted-foreground" testID="skills-summary">
                    {`共 ${skills().length} 个技能 · ${readyCount()} 个可用`}
                  </Text>
                </View>
                <Button
                  size="sm"
                  label={refreshing() ? "刷新中" : "刷新"}
                  disabled={!canSend() || refreshing()}
                  onPress={refresh}
                  testID="skills-refresh"
                />
              </View>
              <TileGrid items={[...skills(), { id: "" }]} renderItem={renderItem} testID="skills-grid" />
            </View>
          }
        >
          {(skill) => <SkillManageView skill={skill()} onClose={() => view.set({ kind: "list" })} />}
        </If>
      }
    >
      <SkillImportView onClose={() => view.set({ kind: "list" })} />
    </If>
  );
}
