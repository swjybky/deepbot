import { computed, effect, Scroll, signal, Text, token, untracked, View, windowSize } from "nsh";
import { BotAvatar, Button, EmptyState, Icon, Modal, ModalFooter, ModalHeader, Pressable } from "../../components";
import { botDutySummary, setSupervisorMembers, shapeOf, supervisorCandidates } from "../../state/bots";
import { requestStatus, runtime } from "../../state/runtime";
import { closeModal, modal, supervisorMembersBotId } from "../../state/ui";

export function SupervisorMembersDialog() {
  const ownerId = () => modal() === "supervisorMembers" ? supervisorMembersBotId() : null;
  const owner = computed(() => runtime().bots.find((bot) => bot.id === ownerId() && bot.supervisor === true));
  const candidates = computed(() => {
    const id = ownerId();
    return id ? supervisorCandidates(runtime().bots, id) : [];
  });
  const draftIds = signal<string[]>([]);
  const pendingRequestId = signal("");
  effect(() => {
    const id = ownerId();
    // Fresh snapshots update available choices without reloading the user's draft.
    untracked(() => {
      draftIds.set(id ? [...(owner()?.memberBotIds ?? [])] : []);
      pendingRequestId.set("");
    });
  });
  const effectiveDraft = computed(() => {
    const eligible = new Set(candidates().map((bot) => bot.id));
    return draftIds().filter((id) => eligible.has(id));
  });
  const isSelected = (id: string) => effectiveDraft().includes(id);
  const hasChanges = computed(() => {
    const saved = owner()?.memberBotIds ?? [];
    return saved.length !== effectiveDraft().length || saved.some((id) => !isSelected(id));
  });
  const saving = () => !!pendingRequestId() && requestStatus(pendingRequestId())?.status === "pending";
  const close = () => closeModal();
  effect(() => {
    const id = pendingRequestId();
    if (id && requestStatus(id)?.status === "succeeded") untracked(close);
  });
  const toggle = (id: string) => {
    if (saving()) return;
    draftIds.set(isSelected(id) ? effectiveDraft().filter((member) => member !== id) : [...effectiveDraft(), id]);
  };
  const submit = () => {
    const id = owner()?.id;
    if (!id || !hasChanges() || saving()) return;
    pendingRequestId.set(setSupervisorMembers(id, effectiveDraft()) ?? "");
  };

  return <Modal open={modal() === "supervisorMembers" && !!owner()} onClose={close}
    width={Math.min(560, windowSize().width - 32)}
    height={Math.min(Math.max(260, 176 + Math.min(candidates().length, 8) * 58), 620, windowSize().height - 32)}
    testID="member-dialog">
    <If when={!!owner()}>
      <ModalHeader title={`${owner()?.name ?? ""} · 管理成员`} onClose={close} />
      <Scroll class="min-h-0 flex-1" contentClass="gap-1 px-6 py-5">
        <If when={candidates().length === 0}><EmptyState text="暂无可选成员" /></If>
        <Each of={candidates()} key={(bot) => bot.id}>{(candidate) => {
          const duty = () => botDutySummary(candidate());
          return <Pressable role="checkbox" selected={isSelected(candidate().id)} onPress={() => toggle(candidate().id)}
            testID={`member-${candidate().id}`}
            accessibilityLabel={duty() ? `${candidate().name}，${duty()}` : candidate().name}
            class="group w-full flex-row items-center gap-3 rounded-row px-3 py-2.5 hover:bg-chip active:bg-muted selected:bg-muted">
            <BotAvatar shape={shapeOf(candidate().shape)} color={candidate().color} size={34} />
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="line-clamp-1 text-body font-semibold text-foreground">{candidate().name}</Text>
              <If when={!!duty()}><Text class="line-clamp-1 text-caption text-muted-foreground">{duty()}</Text></If>
            </View>
            <View class="size-4 shrink-0 items-center justify-center rounded border border-ring bg-card group-selected:border-primary group-selected:bg-primary">
              <If when={isSelected(candidate().id)}><Icon name="check" size={12} strokeWidth={2} color={token("primary-foreground")} /></If>
            </View>
          </Pressable>;
        }}</Each>
      </Scroll>
      <ModalFooter leading={<Text testID="member-count" class="text-caption text-muted-foreground">{`已选 ${effectiveDraft().length} 个 Bot`}</Text>}>
        <Button label="取消" onPress={close} testID="cancel-members" />
        <Button variant="primary" label="保存" disabled={!hasChanges() || saving()} onPress={submit} testID="save-members" />
      </ModalFooter>
    </If>
  </Modal>;
}
