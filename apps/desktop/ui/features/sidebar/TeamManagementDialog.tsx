import { computed, effect, Scroll, signal, Text, token, untracked, View, windowSize } from "nsh";
import { AlertDialog } from "nsh/base";
import { TEAM_NAME_MAX_LENGTH } from "../../../../../packages/agent/src/bot/team";
import { BotAvatar, Button, EmptyState, Icon, Modal, ModalFooter, ModalHeader, Pressable, TextField } from "../../components";
import { botDutySummary, deleteTeam, shapeOf, teamCandidates, teams, upsertTeam } from "../../state/bots";
import { notify } from "../../state/feedback";
import { requestStatus, runtime } from "../../state/runtime";
import { closeModal, duringNativeModal, modal, teamManagementTarget } from "../../state/ui";

type PendingTeamAction = {
  requestId: string;
  kind: "create" | "update" | "delete";
  teamName: string;
};

/** Independent modal to create, edit, assign members to, and dissolve Bot teams. */
export function TeamManagementDialog() {
  const isOpen = () => modal() === "teamManagement";
  const allTeams = teams;
  const candidates = computed(() => teamCandidates(runtime().bots));
  const focusBotId = computed(() => teamManagementTarget()?.focusBotId ?? "");

  const selectedTeamId = signal<string | null>(null);
  const draftName = signal("");
  const draftMemberIds = signal<string[]>([]);
  const pendingAction = signal<PendingTeamAction | null>(null);

  effect(() => {
    if (!isOpen()) {
      untracked(() => pendingAction.set(null));
      return;
    }
    const target = teamManagementTarget();
    // Only seed drafts when opening or switching targets; background snapshots keep the user's edits intact.
    untracked(() => {
      const list = allTeams();
      const eligible = new Set(candidates().map((b) => b.id));
      const focus = target?.focusBotId && eligible.has(target.focusBotId) ? target.focusBotId : undefined;
      pendingAction.set(null);

      if (target?.mode === "create") {
        selectedTeamId.set(null);
        draftName.set("");
        draftMemberIds.set(focus ? [focus] : []);
        return;
      }

      if (target?.teamId) {
        const found = list.find((t) => t.id === target.teamId);
        if (found) {
          selectedTeamId.set(found.id);
          draftName.set(found.name);
          draftMemberIds.set(found.memberBotIds.filter((id) => eligible.has(id)));
          return;
        }
      }

      if (focus) {
        const joined = list.find((t) => t.memberBotIds.includes(focus));
        if (joined) {
          selectedTeamId.set(joined.id);
          draftName.set(joined.name);
          draftMemberIds.set(joined.memberBotIds.filter((id) => eligible.has(id)));
          return;
        }
        selectedTeamId.set(null);
        draftName.set("");
        draftMemberIds.set([focus]);
        return;
      }

      const first = list[0];
      if (first) {
        selectedTeamId.set(first.id);
        draftName.set(first.name);
        draftMemberIds.set(first.memberBotIds.filter((id) => eligible.has(id)));
      } else {
        selectedTeamId.set(null);
        draftName.set("");
        draftMemberIds.set([]);
      }
    });
  });

  const activeTeam = computed(() => {
    const id = selectedTeamId();
    return id ? allTeams().find((t) => t.id === id) : undefined;
  });
  const isEditing = () => !!activeTeam();

  const effectiveMemberIds = computed(() => {
    const eligible = new Set(candidates().map((b) => b.id));
    return draftMemberIds().filter((id) => eligible.has(id));
  });
  const isSelected = (id: string) => effectiveMemberIds().includes(id);

  const trimmedName = () => draftName().trim();
  const duplicateName = computed(() => {
    const key = trimmedName().toLowerCase();
    if (!key) return false;
    return allTeams().some((t) => t.id !== activeTeam()?.id && t.name.trim().toLowerCase() === key);
  });

  const hasChanges = computed(() => {
    const team = activeTeam();
    if (!team) return trimmedName().length > 0;
    if (trimmedName() !== team.name.trim()) return true;
    const eligible = new Set(candidates().map((b) => b.id));
    const saved = team.memberBotIds.filter((id) => eligible.has(id));
    const next = effectiveMemberIds();
    return saved.length !== next.length || saved.some((id) => !next.includes(id));
  });

  const saving = () => {
    const action = pendingAction();
    return !!action && requestStatus(action.requestId)?.status === "pending";
  };

  const canSubmit = () => trimmedName().length > 0 && !duplicateName() && hasChanges() && !saving();

  const close = () => closeModal();

  effect(() => {
    const action = pendingAction();
    if (!action) return;
    const status = requestStatus(action.requestId);
    if (status?.status === "succeeded") {
      untracked(() => {
        pendingAction.set(null);
        if (action.kind === "create") notify("success", `已创建团队「${action.teamName}」`);
        else if (action.kind === "update") notify("success", `已保存团队「${action.teamName}」`);
        else notify("success", `已解散团队「${action.teamName}」`);
        closeModal();
      });
    } else if (status?.status === "failed") {
      untracked(() => pendingAction.set(null));
    }
  });

  const selectCreate = () => {
    if (saving()) return;
    const eligible = new Set(candidates().map((b) => b.id));
    const focus = focusBotId();
    selectedTeamId.set(null);
    draftName.set("");
    draftMemberIds.set(focus && eligible.has(focus) ? [focus] : []);
    pendingAction.set(null);
  };

  const selectTeam = (teamId: string) => {
    if (saving()) return;
    const team = allTeams().find((t) => t.id === teamId);
    if (!team) return;
    const eligible = new Set(candidates().map((b) => b.id));
    selectedTeamId.set(team.id);
    draftName.set(team.name);
    draftMemberIds.set(team.memberBotIds.filter((id) => eligible.has(id)));
    pendingAction.set(null);
  };

  const toggleMember = (id: string) => {
    if (saving()) return;
    draftMemberIds.set(
      isSelected(id)
        ? effectiveMemberIds().filter((memberId) => memberId !== id)
        : [...effectiveMemberIds(), id],
    );
  };

  const submit = () => {
    if (!canSubmit()) return;
    const team = activeTeam();
    const name = trimmedName();
    const reqId = upsertTeam({
      ...(team ? { id: team.id } : {}),
      name,
      memberBotIds: effectiveMemberIds(),
    });
    if (reqId) {
      pendingAction.set({ requestId: reqId, kind: team ? "update" : "create", teamName: name });
    }
  };

  const confirmDeleteTeam = async () => {
    const team = activeTeam();
    if (!team || saving()) return;
    const result = await duringNativeModal(() => AlertDialog.show({
      title: "解散团队",
      description: `解散「${team.name}」后，成员 Bot 及其对话记录都会保留，但不再通过该团队互发协作消息`,
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "delete", label: "解散", role: "destructive" },
      ],
    }));
    if (result.action === "delete") {
      const reqId = deleteTeam(team.id);
      if (reqId) {
        pendingAction.set({ requestId: reqId, kind: "delete", teamName: team.name });
      }
    }
  };

  return (
    <Modal
      open={isOpen()}
      onClose={close}
      width={Math.min(680, windowSize().width - 32)}
      height={Math.min(540, windowSize().height - 32)}
      testID="team-dialog"
    >
      <If when={isOpen()}>
      <ModalHeader title="Bot 团队管理" onClose={close} />
      <View class="min-h-0 flex-1 flex-row">
        <View class="w-[210px] shrink-0 border-r border-edge bg-sidebar/40">
          <View class="p-3 pb-2">
            <Button
              label="+ 新建团队"
              size="sm"
              variant={!isEditing() ? "primary" : "secondary"}
              onPress={selectCreate}
              disabled={saving()}
              testID="team-new-btn"
            />
          </View>
          <Scroll class="min-h-0 flex-1" contentClass="gap-1 px-2 pb-3">
            <If when={allTeams().length === 0}>
              <View class="px-2.5 py-4">
                <Text class="text-caption text-muted-foreground">暂无已有团队</Text>
              </View>
            </If>
            <Each of={allTeams()} key={(team) => team.id}>{(team) => {
              const active = () => selectedTeamId() === team().id;
              const hasFocus = () => !!focusBotId() && team().memberBotIds.includes(focusBotId());
              return (
                <Pressable
                  selected={active()}
                  onPress={() => selectTeam(team().id)}
                  testID={`team-item-${team().id}`}
                  accessibilityLabel={`${team().name}，${team().memberBotIds.length} 位成员`}
                  class="w-full gap-0.5 rounded-row px-2.5 py-2 hover:bg-chip active:bg-muted selected:bg-muted"
                >
                  <View class="flex-row items-center justify-between gap-1.5">
                    <Text class="min-w-0 shrink line-clamp-1 text-body font-semibold text-foreground">{team().name}</Text>
                    <If when={hasFocus()}>
                      <Text class="shrink-0 text-caption font-medium text-primary">已加入</Text>
                    </If>
                  </View>
                  <Text class="text-caption text-muted-foreground">{`${team().memberBotIds.length} 位成员`}</Text>
                </Pressable>
              );
            }}</Each>
          </Scroll>
        </View>

        <View class="min-h-0 min-w-0 flex-1">
          <View class="gap-1.5 border-b border-edge px-5 py-4">
            <Text class="text-label font-semibold text-foreground">{isEditing() ? "团队名称" : "新团队名称"}</Text>
            <TextField
              value={draftName()}
              onChange={(v) => draftName.set(v)}
              onSubmit={submit}
              placeholder="例如：研发协作组"
              accessibilityLabel="团队名称"
              maxLength={TEAM_NAME_MAX_LENGTH}
              testID="team-name-input"
            />
            <If when={duplicateName()}>
              <Text class="text-caption text-destructive">已存在同名团队，请换一个名称</Text>
            </If>
          </View>

          <View class="min-h-0 flex-1">
            <View class="px-5 pb-1.5 pt-3">
              <Text class="text-label font-semibold text-foreground">团队成员（同团队 Bot 可双向协作）</Text>
            </View>
            <Scroll class="min-h-0 flex-1" contentClass="gap-1 px-4 pb-4">
              <If when={candidates().length === 0}>
                <EmptyState text="暂无可选 Bot" />
              </If>
              <Each of={candidates()} key={(bot) => bot.id}>{(candidate) => {
                const duty = () => botDutySummary(candidate());
                return (
                  <Pressable
                    role="checkbox"
                    selected={isSelected(candidate().id)}
                    onPress={() => toggleMember(candidate().id)}
                    testID={`team-member-${candidate().id}`}
                    accessibilityLabel={duty() ? `${candidate().name}，${duty()}` : candidate().name}
                    class="group w-full flex-row items-center gap-3 rounded-row px-3 py-2.5 hover:bg-chip active:bg-muted selected:bg-muted"
                  >
                    <BotAvatar shape={shapeOf(candidate().shape)} color={candidate().color} size={34} />
                    <View class="min-w-0 flex-1 gap-0.5">
                      <View class="flex-row items-center gap-1.5">
                        <Text class="line-clamp-1 shrink text-body font-semibold text-foreground">{candidate().name}</Text>
                        <If when={candidate().supervisor === true}>
                          <Text class="shrink-0 text-caption text-muted-foreground">主管</Text>
                        </If>
                      </View>
                      <If when={!!duty()}>
                        <Text class="line-clamp-1 text-caption text-muted-foreground">{duty()}</Text>
                      </If>
                    </View>
                    <View class="size-4 shrink-0 items-center justify-center rounded border border-ring bg-card group-selected:border-primary group-selected:bg-primary">
                      <If when={isSelected(candidate().id)}>
                        <Icon name="check" size={12} strokeWidth={2} color={token("primary-foreground")} />
                      </If>
                    </View>
                  </Pressable>
                );
              }}</Each>
            </Scroll>
          </View>
        </View>
      </View>

      <ModalFooter
        leading={
          <View class="flex-row items-center gap-3">
            <If when={isEditing()}>
              <Button
                label="解散团队"
                variant="ghost"
                size="sm"
                disabled={saving()}
                onPress={() => void confirmDeleteTeam()}
                testID="team-delete-btn"
              />
            </If>
            <Text testID="team-member-count" class="text-caption text-muted-foreground">{`已选 ${effectiveMemberIds().length} 个 Bot`}</Text>
          </View>
        }
      >
        <Button label="取消" onPress={close} testID="team-cancel" />
        <Button
          variant="primary"
          label={isEditing() ? "保存修改" : "创建团队"}
          disabled={!canSubmit()}
          onPress={submit}
          testID="team-save"
        />
      </ModalFooter>
      </If>
    </Modal>
  );
}
