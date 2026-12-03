import { computed, effect, signal, Text, untracked, windowSize } from "nsh";
import { BotMemberChecklist, Button, Modal, ModalFooter, ModalHeader } from "../../components";
import { setSupervisorMembers, supervisorCandidates } from "../../state/bots";
import { createCommandAction } from "../../state/command-action";
import { runtime } from "../../state/runtime";
import { closeModal, modal, supervisorMembersBotId } from "../../state/ui";

export function SupervisorMembersDialog() {
  const ownerId = () => modal() === "supervisorMembers" ? supervisorMembersBotId() : null;
  const owner = computed(() => runtime().bots.find((bot) => bot.id === ownerId() && bot.supervisor === true));
  const candidates = computed(() => {
    const id = ownerId();
    return id ? supervisorCandidates(runtime().bots, id) : [];
  });
  const draftIds = signal<string[]>([]);
  const close = () => closeModal();
  const action = createCommandAction<undefined>({ onSuccess: close });
  effect(() => {
    const id = ownerId();
    // Fresh snapshots update available choices without reloading the user's draft.
    untracked(() => {
      draftIds.set(id ? [...(owner()?.memberBotIds ?? [])] : []);
      action.reset();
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
  const saving = () => action.pending();
  const toggle = (id: string) => {
    if (saving()) return;
    draftIds.set(isSelected(id) ? effectiveDraft().filter((member) => member !== id) : [...effectiveDraft(), id]);
  };
  const submit = () => {
    const id = owner()?.id;
    if (!id || !hasChanges() || saving()) return;
    action.track(setSupervisorMembers(id, effectiveDraft()));
  };

  return <Modal open={modal() === "supervisorMembers" && !!owner()} onClose={close}
    width={Math.min(560, windowSize().width - 32)}
    height={Math.min(Math.max(260, 176 + Math.min(candidates().length, 8) * 58), 620, windowSize().height - 32)}
    testID="member-dialog">
    <If when={!!owner()}>
      <ModalHeader title={`${owner()?.name ?? ""} · 管理成员`} onClose={close} />
      <BotMemberChecklist
        candidates={candidates()}
        isSelected={isSelected}
        onToggle={toggle}
        testIdPrefix="member"
        emptyText="暂无可选成员"
        contentClass="gap-1 px-6 py-5"
      />
      <ModalFooter leading={<Text testID="member-count" class="text-caption text-muted-foreground">{`已选 ${effectiveDraft().length} 个 Bot`}</Text>}>
        <Button label="取消" onPress={close} testID="cancel-members" />
        <Button variant="primary" label="保存" disabled={!hasChanges() || saving()} onPress={submit} testID="save-members" />
      </ModalFooter>
    </If>
  </Modal>;
}
