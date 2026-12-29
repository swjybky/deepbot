import { computed, effect, Scroll, signal, Text, token, untracked, View, windowSize } from "nsh";
import {
  Button,
  FormField,
  Icon,
  ModalFooter,
  Pressable,
  SelectField,
  Switch,
  TextField,
} from "../../components";
import { notify } from "../../state/feedback";
import { routineDisplay } from "../../state/routine-display";
import {
  command,
  phaseLabels,
  requestId,
  requestStatus,
  runtime,
  type Routine,
  type Work,
} from "../../state/runtime";
import { openWorkDetail } from "../../state/ui";
import { MultilineField } from "./MultilineField";
import {
  applyRoutineSchedulePreset,
  createEmptyRoutineDraft,
  draftToRoutine,
  formatRoutineCompactCard,
  ROUTINE_REPEAT_OPTIONS,
  ROUTINE_SCHEDULE_PRESETS,
  routineToDraft,
  validateRoutineDraft,
  type RoutineDraft,
  type RoutineRepeatPreset,
} from "./routine-draft";
import { RoutineContextMenu } from "./RoutineContextMenu";

const tabular = { fontVariant: "tabular-nums" } as const;

export interface RoutineConfigurationProps {
  botId: string;
  initialRoutineId?: string | undefined;
  initialCreateNew?: boolean | undefined;
  onClose?: (() => void) | undefined;
}

export function RoutineConfiguration(props: RoutineConfigurationProps) {
  const confirmDelete = signal(false);
  const compactView = signal<"list" | "editor">("editor");
  const pendingSave = signal<{ requestId: string; routine: Routine; wasNew: boolean } | null>(null);
  const pendingDelete = signal<{ requestId: string; routineId: string; name: string } | null>(null);

  const worksById = computed(() => {
    const map = new Map<string, Work>();
    for (const w of runtime().works) {
      if (w.ownerBotId === props.botId) map.set(w.id, w);
    }
    return map;
  });

  const openWorks = computed(() =>
    runtime().works.filter((w) => w.ownerBotId === props.botId && w.state === "open"),
  );

  const openWorkIds = computed(() => new Set(openWorks().map((w) => w.id)));

  const openWorkOptions = computed(() =>
    openWorks().map((w) => ({ value: w.id, title: `${w.title} · ${phaseLabels[w.phase]}` })),
  );

  const activeRoutines = computed(() =>
    runtime().routines.filter((r) => r.botId === props.botId && !r.settlement),
  );

  const settledRoutines = computed(() =>
    runtime().routines.filter((r) => r.botId === props.botId && Boolean(r.settlement)),
  );

  const allRoutines = computed(() => [...activeRoutines(), ...settledRoutines()]);

  const makeInitialDraft = (): RoutineDraft => {
    const own = untracked(allRoutines);
    const defaultWorkId = untracked(openWorks)[0]?.id ?? "";
    if (props.initialCreateNew || own.length === 0) {
      return createEmptyRoutineDraft(props.botId, `routine-${requestId()}`, defaultWorkId);
    }
    const target = (props.initialRoutineId
      ? own.find((r) => r.id === props.initialRoutineId)
      : undefined) ?? own[0]!;
    return routineToDraft(target, defaultWorkId);
  };

  const initialDraft = makeInitialDraft();
  const draft = signal<RoutineDraft>(initialDraft);
  const nameText = signal(initialDraft.name);
  const promptText = signal(initialDraft.prompt);

  const loadDraft = (next: RoutineDraft) => {
    draft.set(next);
    nameText.set(next.name);
    promptText.set(next.prompt);
  };

  const isCompact = computed(() => windowSize().width < 720);
  const selectedExisting = computed(() => {
    const cur = draft();
    if (cur.isNew) return undefined;
    return allRoutines().find((r) => r.id === cur.id);
  });

  const selectedDisplay = computed(() => {
    const existing = selectedExisting();
    return existing ? routineDisplay(existing, worksById(), "manage") : undefined;
  });

  const scheduleValidation = computed(() =>
    validateRoutineDraft(
      { ...draft(), name: "x", prompt: "x" },
      openWorkIds(),
      Date.now(),
      selectedExisting(),
    ),
  );

  const canSave = computed(() =>
    Boolean(
      nameText().trim() &&
        promptText().trim() &&
        scheduleValidation().valid &&
        !draft().settled &&
        !pendingSave(),
    ),
  );

  // Reset when switching bot or opening with new initial target.
  let lastScope = `${props.botId}:${props.initialRoutineId ?? ""}:${props.initialCreateNew ? "1" : "0"}`;
  effect(() => {
    const nextScope = `${props.botId}:${props.initialRoutineId ?? ""}:${props.initialCreateNew ? "1" : "0"}`;
    if (nextScope !== lastScope) {
      lastScope = nextScope;
      untracked(() => {
        confirmDelete.set(false);
        pendingSave.set(null);
        pendingDelete.set(null);
        loadDraft(makeInitialDraft());
        compactView.set(props.initialCreateNew || props.initialRoutineId ? "editor" : "list");
      });
    }
  });

  // Keep workId aligned to available open works when creating or editing an unsettled work_done routine.
  effect(() => {
    const works = openWorks();
    const cur = untracked(draft);
    if (cur.settled) return;
    if (works.length === 0) {
      if (cur.workId) draft.set({ ...cur, workId: "" });
    } else if (!works.some((w) => w.id === cur.workId)) {
      draft.set({ ...cur, workId: works[0]!.id });
    }
  });

  // If the currently selected routine was deleted externally (e.g. context menu), fall back cleanly.
  effect(() => {
    const own = allRoutines();
    const cur = untracked(draft);
    if (cur.isNew || untracked(pendingSave)) return;
    if (!own.some((r) => r.id === cur.id)) {
      untracked(() => {
        confirmDelete.set(false);
        const defaultWorkId = openWorks()[0]?.id ?? "";
        loadDraft(
          own.length > 0
            ? routineToDraft(own[0]!, defaultWorkId)
            : createEmptyRoutineDraft(props.botId, `routine-${requestId()}`, defaultWorkId),
        );
      });
    }
  });

  // Reconcile save request.
  effect(() => {
    const op = pendingSave();
    if (!op) return;
    const status = requestStatus(op.requestId);
    if (!status || status.status === "pending") return;
    untracked(() => {
      pendingSave.set(null);
      if (status.status === "succeeded") {
        confirmDelete.set(false);
        const latest = allRoutines().find((r) => r.id === op.routine.id) ?? op.routine;
        loadDraft(routineToDraft(latest, openWorks()[0]?.id ?? ""));
        notify(
          "success",
          op.wasNew ? `已创建例行「${latest.name}」` : `已保存例行「${latest.name}」`,
          op.requestId,
        );
      }
    });
  });

  // Reconcile delete request.
  effect(() => {
    const op = pendingDelete();
    if (!op) return;
    const status = requestStatus(op.requestId);
    if (!status || status.status === "pending") return;
    untracked(() => {
      pendingDelete.set(null);
      if (status.status === "succeeded") {
        confirmDelete.set(false);
        const remaining = allRoutines().filter((r) => r.id !== op.routineId);
        const defaultWorkId = openWorks()[0]?.id ?? "";
        loadDraft(
          remaining.length > 0
            ? routineToDraft(remaining[0]!, defaultWorkId)
            : createEmptyRoutineDraft(props.botId, `routine-${requestId()}`, defaultWorkId),
        );
        notify("success", `已删除例行「${op.name}」`, op.requestId);
      }
    });
  });

  const patchDraft = (patch: Partial<RoutineDraft>) => {
    draft.set({ ...untracked(draft), ...patch });
  };

  const startCreate = () => {
    confirmDelete.set(false);
    loadDraft(
      createEmptyRoutineDraft(
        props.botId,
        `routine-${requestId()}`,
        untracked(openWorks)[0]?.id ?? "",
      ),
    );
    compactView.set("editor");
  };

  const selectRoutine = (routine: Routine) => {
    confirmDelete.set(false);
    loadDraft(routineToDraft(routine, untracked(openWorks)[0]?.id ?? ""));
    compactView.set("editor");
  };

  const toggleRoutine = (routine: Routine, enabled: boolean) => {
    const next: Routine = routine.trigger.kind === "schedule"
      ? {
          ...routine,
          enabled,
          trigger: {
            ...routine.trigger,
            nextRunAt:
              enabled && routine.trigger.nextRunAt < Date.now()
                ? Date.now() + (routine.trigger.intervalMs ?? 60_000)
                : routine.trigger.nextRunAt,
          },
        }
      : { ...routine, enabled };
    command({ type: "routine.upsert", routine: next, updateOnly: true });
    const cur = untracked(draft);
    if (!cur.isNew && cur.id === routine.id) {
      draft.set({ ...cur, enabled });
    }
  };

  const save = () => {
    const cur: RoutineDraft = {
      ...untracked(draft),
      name: untracked(nameText),
      prompt: untracked(promptText),
    };
    const existing = untracked(selectedExisting);
    const check = validateRoutineDraft(cur, untracked(openWorkIds), Date.now(), existing);
    if (!check.valid || cur.settled || untracked(pendingSave)) return;
    const nextRoutine = draftToRoutine(cur, existing);
    const reqId = requestId();
    pendingSave.set({ requestId: reqId, routine: nextRoutine, wasNew: cur.isNew });
    command(
      cur.isNew
        ? { type: "routine.upsert", routine: nextRoutine }
        : { type: "routine.upsert", routine: nextRoutine, updateOnly: true },
      reqId,
    );
  };

  const executeDelete = () => {
    const cur = untracked(draft);
    if (cur.isNew || untracked(pendingDelete)) return;
    const reqId = requestId();
    pendingDelete.set({ requestId: reqId, routineId: cur.id, name: untracked(nameText) || cur.name || cur.id });
    command({ type: "routine.delete", botId: props.botId, routineId: cur.id }, reqId);
  };

  const showListPane = () => !isCompact() || compactView() === "list";
  const showEditorPane = () => !isCompact() || compactView() === "editor";

  const renderRoutineItem = (routine: () => Routine) => {
    const card = () => formatRoutineCompactCard(routine(), worksById());
    const selected = () => !draft().isNew && draft().id === routine().id;
    const isSchedule = () => card().mode === "schedule";

    return (
      <RoutineContextMenu
        botId={props.botId}
        routineId={routine().id}
        name={routine().name}
        testID={`manage-routine-${routine().id}`}
      >
        <View
          class={`flex-row items-center gap-2 rounded-row border px-2.5 py-2 ${
            selected()
              ? "border-ring bg-card"
              : card().settled || !routine().enabled
                ? "border-border-subtle bg-surface-subtle/60"
                : "border-border-subtle bg-card/85"
          }`}
        >
          <Pressable
            onPress={() => selectRoutine(routine())}
            accessibilityLabel={`编辑例行 ${routine().name}`}
            testID={`routine-select-${routine().id}`}
            class="min-w-0 flex-1 flex-row items-center gap-2 rounded-control py-0.5 hover:bg-secondary/60 active:bg-chip"
          >
            <View class="size-7 shrink-0 items-center justify-center rounded-control bg-surface-subtle">
              <Icon
                name={isSchedule() ? "clock" : "gitBranch"}
                size={14}
                color={token(routine().enabled && !card().settled ? "icon-foreground" : "faint-foreground")}
              />
            </View>
            <View class="min-w-0 flex-1 gap-0.5">
              <View class="flex-row flex-wrap items-center gap-1">
                <Text
                  class={`line-clamp-1 text-label font-semibold ${
                    routine().enabled && !card().settled ? "text-foreground" : "text-muted-foreground"
                  }`}
                >
                  {routine().name}
                </Text>
                <View
                  class={`rounded-full px-1.5 py-0.5 ${
                    isSchedule() ? "bg-surface-subtle" : "bg-feedback-info-bg"
                  }`}
                >
                  <Text
                    class={`text-[10px] font-medium ${
                      isSchedule() ? "text-muted-foreground" : "text-feedback-info"
                    }`}
                  >
                    {card().modeLabel}
                  </Text>
                </View>
                <If when={Boolean(card().badge)}>
                  <View class="rounded-full bg-chip px-1.5 py-0.5">
                    <Text class="text-[10px] font-medium text-muted-foreground">{card().badge!}</Text>
                  </View>
                </If>
              </View>
              <Text class="line-clamp-1 text-[11px] text-muted-foreground">{card().summary}</Text>
            </View>
          </Pressable>
          <View class="shrink-0">
            <Switch
              label={routine().name}
              checked={routine().enabled}
              disabled={!card().canToggle}
              onChange={(on) => toggleRoutine(routine(), on)}
              testID={`routine-toggle-${routine().id}`}
            />
          </View>
        </View>
      </RoutineContextMenu>
    );
  };

  return (
    <View
      class={`min-h-0 flex-1 ${isCompact() ? "" : "flex-row"}`}
      testID="bot-config-routines-editor"
    >
      {/* Left Master List Pane */}
      <If when={showListPane()}>
        <View
          class={`${isCompact() ? "min-h-0 flex-1" : "w-[256px] shrink-0 border-r border-divider"} bg-panel`}
          testID="routine-list-pane"
        >
          <View class="gap-2 border-b border-divider p-3.5">
            <Button
              label="新建例行"
              icon="plus"
              variant="primary"
              size="md"
              onPress={startCreate}
              testID="routine-create"
            />
            <Text style={tabular} class="px-0.5 text-[11px] text-muted-foreground" testID="routine-list-summary">
              {allRoutines().length === 0
                ? "暂无例行 · 支持定时与事项接力"
                : `${activeRoutines().length} 条活跃${settledRoutines().length > 0 ? ` · ${settledRoutines().length} 条已结束` : ""}`}
            </Text>
          </View>

          <Scroll class="min-h-0 flex-1" contentClass="gap-1.5 p-2.5" testID="routine-list">
            <If when={draft().isNew}>
              <Pressable
                onPress={() => compactView.set("editor")}
                testID="routine-draft-item"
                class="gap-1 rounded-row border border-ring bg-card px-3 py-2.5"
              >
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="min-w-0 flex-1 line-clamp-1 text-label font-semibold text-foreground">
                    {nameText().trim() || "新建例行草稿"}
                  </Text>
                  <View class="shrink-0 rounded-full bg-feedback-info-bg px-1.5 py-0.5">
                    <Text class="text-[10px] font-semibold text-feedback-info">草稿</Text>
                  </View>
                </View>
                <Text class="line-clamp-1 text-[11px] text-muted-foreground">
                  {draft().triggerKind === "schedule" ? "按时间触发" : "事项完成后接力"}
                </Text>
              </Pressable>
            </If>

            <Each of={activeRoutines()} key={(r) => r.id}>
              {(routine) => renderRoutineItem(routine)}
            </Each>

            <If when={settledRoutines().length > 0}>
              <View class="gap-1.5 pt-2" testID="routine-settled-group">
                <Text style={tabular} class="px-1 text-[11px] font-semibold text-faint-foreground">
                  {`已结束一次性例行 (${settledRoutines().length})`}
                </Text>
                <Each of={settledRoutines()} key={(r) => r.id}>
                  {(routine) => renderRoutineItem(routine)}
                </Each>
              </View>
            </If>

            <If when={allRoutines().length === 0 && !draft().isNew}>
              <View class="rounded-row border border-dashed border-input bg-card px-3 py-4">
                <Text class="text-center text-caption text-muted-foreground">
                  暂无例行，在右侧新建第一条定时或接力任务
                </Text>
              </View>
            </If>
          </Scroll>
        </View>
      </If>

      {/* Right Detail Editor Pane */}
      <If when={showEditorPane()}>
        <View class="min-h-0 min-w-0 flex-1 bg-card" testID="routine-editor-pane">
          <If when={isCompact()}>
            <View class="flex-row items-center justify-between border-b border-divider px-4 py-2">
              <Pressable
                onPress={() => compactView.set("list")}
                testID="routine-workbench-back-list"
                class="flex-row items-center gap-1 rounded-control px-2 py-1 hover:bg-chip"
              >
                <Icon name="arrowLeft" size={14} color={token("foreground")} />
                <Text class="text-label font-medium text-foreground">返回例行列表</Text>
              </Pressable>
            </View>
          </If>

          <Scroll class="min-h-0 flex-1" contentClass="gap-3 px-5 py-3.5" testID="routine-editor-form">
            {/* Existing routine status strip */}
            <If when={Boolean(selectedDisplay())}>
              <View
                class={`flex-row items-center justify-between gap-2.5 rounded-row border px-3 py-2 ${
                  draft().settled
                    ? "border-border-subtle bg-surface-subtle/75"
                    : "border-border-subtle bg-surface-subtle/50"
                }`}
                testID="routine-status-banner"
              >
                <View class="min-w-0 flex-1 flex-row items-center gap-2">
                  <Text class="shrink-0 text-[11px] font-semibold text-faint-foreground">当前状态</Text>
                  <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-foreground">{selectedDisplay()!.description}</Text>
                </View>
                <If when={Boolean(selectedDisplay()?.upstreamWork && selectedExisting())}>
                  <Button
                    size="sm"
                    variant="secondary"
                    label="查看事项"
                    onPress={() => openWorkDetail(selectedDisplay()!.upstreamWork!.id)}
                    testID={`routine-open-work-${selectedExisting()!.id}`}
                  />
                </If>
              </View>
            </If>

            {/* Section 1: 触发方式 */}
            <View class="gap-2.5" testID="routine-section-trigger">
              <Text role="header" class="text-caption font-semibold text-faint-foreground">
                1. 触发方式
              </Text>

              <View class={isCompact() ? "gap-2" : "flex-row gap-2.5"} testID="routine-mode-cards">
                <Pressable
                  disabled={draft().settled}
                  onPress={() => patchDraft({ triggerKind: "schedule" })}
                  accessibilityLabel="按时间触发"
                  testID="routine-mode-schedule"
                  class={`${isCompact() ? "" : "min-w-0 flex-1"} gap-0.5 rounded-row border px-3 py-2 ${
                    draft().triggerKind === "schedule"
                      ? "border-ring bg-surface-subtle/80"
                      : "border-border-subtle bg-card hover:bg-secondary"
                  } disabled:opacity-55`}
                >
                  <View class="flex-row items-center gap-1.5">
                    <Icon name="clock" size={14} color={token("foreground")} />
                    <Text class="text-label font-semibold text-foreground">按时间触发</Text>
                  </View>
                  <Text class="text-[11px] text-muted-foreground">到点执行一次，或按固定周期循环巡检</Text>
                </Pressable>

                <Pressable
                  disabled={draft().settled}
                  onPress={() => patchDraft({ triggerKind: "work_done" })}
                  accessibilityLabel="事项完成后接力"
                  testID="routine-mode-work-done"
                  class={`${isCompact() ? "" : "min-w-0 flex-1"} gap-0.5 rounded-row border px-3 py-2 ${
                    draft().triggerKind === "work_done"
                      ? "border-ring bg-surface-subtle/80"
                      : "border-border-subtle bg-card hover:bg-secondary"
                  } disabled:opacity-55`}
                >
                  <View class="flex-row items-center gap-1.5">
                    <Icon name="gitBranch" size={14} color={token("foreground")} />
                    <Text class="text-label font-semibold text-foreground">事项完成后接力</Text>
                  </View>
                  <Text class="text-[11px] text-muted-foreground">等待指定进行中事项验收后自动触发</Text>
                </Pressable>
              </View>

              <If when={draft().triggerKind === "schedule"}>
                <View class="gap-2.5">
                  <FormField label="快捷时间预设">
                    <View class="flex-row flex-wrap items-center gap-1.5" testID="routine-presets">
                      {ROUTINE_SCHEDULE_PRESETS.map((preset) => {
                        const active = () => draft().activePreset === preset.id;
                        return (
                          <Pressable
                            disabled={draft().settled}
                            onPress={() => draft.set(applyRoutineSchedulePreset(untracked(draft), preset.id))}
                            accessibilityLabel={`预设时间：${preset.label}`}
                            testID={`routine-preset-${preset.id}`}
                            class={`rounded-full px-2.5 py-1 ${
                              active()
                                ? "bg-primary"
                                : "border border-border-subtle bg-surface-subtle hover:bg-chip"
                            } disabled:opacity-50`}
                          >
                            <Text
                              class={`text-[11px] font-medium ${
                                active() ? "text-primary-foreground" : "text-foreground"
                              }`}
                            >
                              {preset.label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </FormField>

                  <View class={isCompact() ? "gap-3" : "flex-row items-start gap-3"}>
                    <View class={isCompact() ? "min-w-0" : "min-w-0 flex-1"}>
                      <FormField label="下次运行时间" hint="本地时间 YYYY-MM-DD HH:mm:ss">
                        <TextField
                          value={draft().nextRunText}
                          onChange={(nextRunText) => patchDraft({ nextRunText, activePreset: undefined })}
                          onSubmit={save}
                          accessibilityLabel="下次运行时间"
                          placeholder="YYYY-MM-DD HH:mm:ss"
                          testID="routine-next-run"
                        />
                      </FormField>
                    </View>

                    <View class={isCompact() ? "min-w-0" : "min-w-0 flex-1"}>
                      <FormField label="重复策略">
                        <SelectField
                          form
                          accessibilityLabel="例行重复策略"
                          value={draft().repeat}
                          options={ROUTINE_REPEAT_OPTIONS.map((o) => ({ value: o.value, title: o.title }))}
                          onChange={(v) =>
                            patchDraft({ repeat: v as RoutineRepeatPreset, activePreset: undefined })
                          }
                          testID="routine-repeat"
                        />
                      </FormField>
                    </View>
                  </View>

                  <If when={draft().repeat === "custom"}>
                    <FormField label="自定义重复间隔（分钟）">
                      <TextField
                        value={draft().customMinutes}
                        onChange={(customMinutes) => patchDraft({ customMinutes })}
                        onSubmit={save}
                        accessibilityLabel="自定义重复间隔（分钟）"
                        placeholder="输入正整数分钟数，例如 90"
                        testID="routine-custom-minutes"
                      />
                    </FormField>
                  </If>

                  <If when={Boolean(scheduleValidation().timeError)}>
                    <Text class="text-caption text-feedback-error" testID="routine-time-error">
                      {scheduleValidation().timeError!}
                    </Text>
                  </If>
                  <If when={Boolean(scheduleValidation().intervalError)}>
                    <Text class="text-caption text-feedback-error" testID="routine-interval-error">
                      {scheduleValidation().intervalError!}
                    </Text>
                  </If>
                </View>
              </If>

              <If when={draft().triggerKind === "work_done"}>
                <FormField label="上游进行中事项">
                  <If
                    when={openWorks().length > 0 && !draft().settled}
                    else={
                      <View
                        class="rounded-field border border-border-subtle bg-surface-subtle/60 px-3 py-2.5"
                        testID="routine-no-open-works"
                      >
                        <Text class="text-caption text-muted-foreground">
                          {draft().settled
                            ? selectedDisplay()?.upstreamWork
                              ? `关联事项：${selectedDisplay()!.upstreamWork!.title} · ${phaseLabels[selectedDisplay()!.upstreamWork!.phase]}`
                              : "该一次性接力已结束"
                            : "当前暂无进行中的事项，发起事项后即可挂接接力例行"}
                        </Text>
                      </View>
                    }
                  >
                    <SelectField
                      form
                      accessibilityLabel="选择上游事项"
                      value={draft().workId}
                      options={openWorkOptions()}
                      onChange={(workId) => patchDraft({ workId })}
                      testID="routine-work-select"
                    />
                  </If>
                </FormField>
              </If>
            </View>

            {/* Section 2: 任务内容 */}
            <View class="gap-2.5" testID="routine-section-content">
              <Text role="header" class="text-caption font-semibold text-faint-foreground">
                2. 任务内容
              </Text>

              <FormField label="例行名称">
                <TextField
                  value={nameText()}
                  onChange={(name) => nameText.set(name)}
                  onSubmit={save}
                  accessibilityLabel="例行名称"
                  placeholder="例如：每日晚间回归巡检"
                  testID="routine-name"
                />
              </FormField>

              <FormField label="触发后要做什么">
                <MultilineField
                  value={promptText()}
                  onChange={(prompt) => promptText.set(prompt)}
                  accessibilityLabel="例行任务"
                  placeholder={
                    draft().triggerKind === "work_done"
                      ? "上游事项验收完成后，交代给 Bot 的具体指令…"
                      : "到点后，交代给 Bot 的具体巡检或汇总指令…"
                  }
                  minHeight={84}
                  maxHeight={180}
                  readonly={draft().settled}
                  testID="routine-prompt"
                />
              </FormField>

              <View class="flex-row items-center justify-between gap-3 rounded-row border border-border-subtle bg-card px-3.5 py-2.5">
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="text-label font-medium text-foreground">启用此例行</Text>
                  <Text class="text-caption text-muted-foreground">
                    {draft().settled ? "已结束的一次性例行不可重新启用" : "暂停后保留配置，不会自动触发"}
                  </Text>
                </View>
                <Switch
                  label="启用此例行"
                  checked={draft().enabled}
                  disabled={draft().settled}
                  onChange={(enabled) => patchDraft({ enabled })}
                  testID="routine-editor-enabled"
                />
              </View>
            </View>
          </Scroll>

          <ModalFooter
            leading={
              <If
                when={!draft().isNew}
                else={<Text class="text-caption text-muted-foreground">正在新建例行任务</Text>}
              >
                <If
                  when={confirmDelete()}
                  else={
                    <Pressable
                      onPress={() => confirmDelete.set(true)}
                      disabled={Boolean(pendingDelete())}
                      accessibilityLabel={`删除例行 ${draft().name}`}
                      testID="routine-editor-delete"
                      class="h-8 flex-row items-center gap-1.5 rounded-full px-2.5 hover:bg-feedback-error-bg active:bg-feedback-error-bg disabled:opacity-50"
                    >
                      <Icon name="trash" size={14} color={token("feedback-error")} />
                      <Text class="text-label font-medium text-feedback-error">删除例行</Text>
                    </Pressable>
                  }
                >
                  <View class="flex-row items-center gap-2" testID="routine-editor-delete-confirm-bar">
                    <Text class="text-caption font-medium text-feedback-error">确认删除此例行？</Text>
                    <Button
                      label="取消"
                      size="sm"
                      variant="secondary"
                      disabled={Boolean(pendingDelete())}
                      onPress={() => confirmDelete.set(false)}
                      testID="routine-editor-delete-cancel"
                    />
                    <Pressable
                      onPress={executeDelete}
                      disabled={Boolean(pendingDelete())}
                      accessibilityLabel={`确认删除例行 ${draft().name}`}
                      testID="routine-editor-delete-confirm"
                      class="h-8 flex-row items-center justify-center rounded-full border border-feedback-error bg-feedback-error-bg px-3 hover:opacity-90 active:opacity-80 disabled:opacity-50"
                    >
                      <Text class="text-caption font-semibold text-feedback-error">
                        {pendingDelete() ? "删除中…" : "确认删除"}
                      </Text>
                    </Pressable>
                  </View>
                </If>
              </If>
            }
          >
            <If when={Boolean(props.onClose)}>
              <Button
                label="关闭"
                variant="secondary"
                size="md"
                onPress={() => props.onClose?.()}
                disabled={Boolean(pendingSave())}
                testID="routine-editor-cancel"
              />
            </If>
            <Button
              label={pendingSave() ? "保存中…" : draft().isNew ? "创建例行" : "保存修改"}
              variant="primary"
              size="md"
              onPress={save}
              disabled={!canSave()}
              testID="routine-save"
            />
          </ModalFooter>
        </View>
      </If>
    </View>
  );
}
