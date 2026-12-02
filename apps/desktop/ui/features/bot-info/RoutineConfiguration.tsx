import { computed, effect, signal, Text, untracked, View } from "nsh";
import { AutoField, Button, FormField, Group, IconButton, ListRow, SectionLabel, SelectField, Switch, TextField } from "../../components";
import { command, phaseLabels, requestId, runtime, type Routine, type Work } from "../../state/runtime";
import { dismissFeedback, notify } from "../../state/feedback";
import { routineDisplay } from "../../state/routine-display";
import { formatRoutineTime, parseRoutineTime } from "../../state/routine-time";
import { openWorkDetail } from "../../state/ui";
import { focusAfterAdd } from "./focus-after-add";
import { RoutineContextMenu } from "./RoutineContextMenu";

const timeErrorId = (routine: Routine) => `routine-time:${routine.id}`;

export function RoutineConfiguration(props: { botId: string }) {
  const name = signal(""); const prompt = signal("");
  const triggerKind = signal<"schedule" | "work_done">("schedule");
  const minutes = signal("60"); const repeat = signal("once");
  const selectedWorkId = signal("");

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
  // Keep active and manually paused routines first, settled one-shots after.
  const routines = computed(() => {
    const own = runtime().routines.filter((routine) => routine.botId === props.botId);
    const active: Routine[] = [];
    const settled: Routine[] = [];
    for (const r of own) (r.settlement ? settled : active).push(r);
    return [...active, ...settled];
  });

  effect(() => {
    const works = openWorks();
    const current = untracked(selectedWorkId);
    if (!works.length) {
      if (current) selectedWorkId.set("");
    } else if (!works.some((w) => w.id === current)) {
      selectedWorkId.set(works[0]!.id);
    }
  });

  const { inputRef, afterAdd } = focusAfterAdd(routines);
  const valid = () => {
    if (!name().trim() || !prompt().trim()) return false;
    if (triggerKind() === "work_done") {
      return !!selectedWorkId() && openWorks().some((w) => w.id === selectedWorkId());
    }
    return Number(minutes()) > 0 && Number.isFinite(Number(minutes()));
  };
  const update = (routine: Routine) => command({ type: "routine.upsert", routine, updateOnly: true });
  const add = () => {
    if (!valid()) return;
    const id = `routine-${requestId()}`;
    afterAdd(id);
    if (triggerKind() === "work_done") {
      command({
        type: "routine.upsert",
        routine: {
          id,
          botId: props.botId,
          name: name().trim(),
          prompt: prompt().trim(),
          enabled: true,
          trigger: { kind: "work_done", workId: selectedWorkId() },
        },
      });
    } else {
      const intervalMs = Number(minutes()) * 60000;
      command({
        type: "routine.upsert",
        routine: {
          id,
          botId: props.botId,
          name: name().trim(),
          prompt: prompt().trim(),
          enabled: true,
          trigger: {
            kind: "schedule",
            nextRunAt: Date.now() + intervalMs,
            ...(repeat() === "repeat" ? { intervalMs } : {}),
          },
        },
      });
    }
    name.set(""); prompt.set("");
  };
  const reschedule = (routine: Routine, value: string) => {
    if (routine.trigger.kind !== "schedule") return;
    const nextRunAt = parseRoutineTime(value);
    if (!Number.isFinite(nextRunAt)) {
      notify("error", "请填写有效的本地时间，格式为 YYYY-MM-DD HH:mm:ss", timeErrorId(routine));
    } else if (nextRunAt <= Date.now()) {
      notify("error", "下次运行时间须晚于当前时间", timeErrorId(routine));
    } else {
      update({ ...routine, trigger: { ...routine.trigger, nextRunAt } });
    }
  };
  const openWorkOptions = computed(() =>
    openWorks().map((w) => ({ value: w.id, title: `${w.title} · ${phaseLabels[w.phase]}` })),
  );

  return <>
    <Each of={routines()} key={(r) => r.id}>{(routine) => {
      const schedule = () => routine().trigger.kind === "schedule"
        ? routine().trigger as Extract<Routine["trigger"], { kind: "schedule" }>
        : undefined;
      const workDone = () => routine().trigger.kind === "work_done"
        ? routine().trigger as Extract<Routine["trigger"], { kind: "work_done" }>
        : undefined;
      const display = () => routineDisplay(routine(), worksById(), "manage");
      const upstream = () => display().upstreamWork;
      const canRebindWork = () => {
        const u = upstream();
        return !routine().settlement && u?.state === "open" && openWorks().length > 1;
      };
      return <Group density="compact">
        <RoutineContextMenu botId={props.botId} routineId={routine().id} name={routine().name} testID={`manage-routine-${routine().id}`}>
          <ListRow
            title={routine().name}
            description={display().description}
            trailing={<Switch
              label={routine().name}
              checked={routine().enabled}
              disabled={!display().canToggle}
              onChange={(enabled) => {
                const current = routine();
                if (current.trigger.kind === "schedule") {
                  const nextRunAt = enabled && current.trigger.nextRunAt < Date.now()
                    ? Date.now() + (current.trigger.intervalMs ?? 60000)
                    : current.trigger.nextRunAt;
                  update({ ...current, enabled, trigger: { ...current.trigger, nextRunAt } });
                } else {
                  update({ ...current, enabled });
                }
              }}
            />}
          />
        </RoutineContextMenu>
        <View class="gap-2 px-3.5 pb-2">
          <AutoField identity={routine().id} label="名称" value={routine().name} onCommit={(name) => update({ ...routine(), name })} />
          <AutoField identity={routine().id} label="任务" value={routine().prompt} onCommit={(prompt) => update({ ...routine(), prompt })} />
          {schedule() ? <AutoField
            identity={routine().id}
            label="下次运行时间"
            value={formatRoutineTime(schedule()!.nextRunAt)}
            placeholder="YYYY-MM-DD HH:mm:ss"
            allowEmpty
            onCommit={(value) => reschedule(routine(), value)}
            onDraftChange={() => dismissFeedback(timeErrorId(routine()))}
          /> : null}
          {workDone() ? <FormField label="上游事项">
            <View class="flex-row items-center justify-between gap-2">
              {canRebindWork() ? (
                <View class="min-w-0 flex-1">
                  <SelectField
                    size="sm"
                    accessibilityLabel={`上游事项 ${routine().name}`}
                    value={workDone()!.workId}
                    options={openWorkOptions()}
                    onChange={(workId) => update({ ...routine(), trigger: { kind: "work_done", workId } })}
                    testID={`routine-work-select-${routine().id}`}
                  />
                </View>
              ) : (
                <Text class="min-w-0 flex-1 text-caption text-muted-foreground" testID={`routine-upstream-${routine().id}`}>
                  {upstream() ? `${upstream()!.title} · ${phaseLabels[upstream()!.phase]}` : "关联事项不存在"}
                </Text>
              )}
              {upstream() ? (
                <Button
                  size="sm"
                  label="查看事项"
                  onPress={() => openWorkDetail(upstream()!.id)}
                  testID={`routine-open-work-${routine().id}`}
                />
              ) : null}
            </View>
          </FormField> : null}
        </View>
      </Group>;
    }}</Each>
    {routines().length === 0 ? <Group density="compact"><ListRow title="暂无例行" /></Group> : null}
    <SectionLabel title="添加例行" />
    <Group density="compact">
      <ListRow
        title="触发方式"
        trailing={<SelectField
          size="sm"
          accessibilityLabel="触发方式"
          value={triggerKind()}
          onChange={(v) => triggerKind.set(v === "work_done" ? "work_done" : "schedule")}
          options={[
            { value: "schedule", title: "按时间" },
            { value: "work_done", title: "事项完成后" },
          ]}
          testID="routine-trigger-kind"
        />}
      />
      {triggerKind() === "schedule" ? (
        <ListRow
          title="重复"
          trailing={<SelectField
            size="sm"
            accessibilityLabel="例行重复"
            value={repeat()}
            onChange={(v) => repeat.set(v)}
            options={[
              { value: "once", title: "仅一次" },
              { value: "repeat", title: "按此间隔" },
            ]}
          />}
        />
      ) : null}
    </Group>
    {triggerKind() === "schedule" ? (
      <FormField label="等待时间（分钟）">
        <TextField value={minutes()} onChange={(v) => minutes.set(v)} onSubmit={add} inputRef={inputRef} accessibilityLabel="等待时间（分钟）" placeholder="多少分钟后执行" testID="routine-minutes" />
      </FormField>
    ) : (
      <FormField label="上游事项">
        {openWorks().length > 0 ? (
          <SelectField
            form
            accessibilityLabel="选择上游事项"
            value={selectedWorkId()}
            options={openWorkOptions()}
            onChange={(v) => selectedWorkId.set(v)}
            testID="routine-work-select"
          />
        ) : (
          <Text class="text-caption text-muted-foreground" testID="routine-no-open-works">
            当前暂无进行中的事项，发起事项后即可挂接接力例行
          </Text>
        )}
      </FormField>
    )}
    <TextField value={name()} onChange={(v) => name.set(v)} onSubmit={add} accessibilityLabel="例行名称" placeholder="例行名称" testID="routine-name" />
    <View class="flex-row items-center gap-2">
      <View class="min-w-0 flex-1"><TextField value={prompt()} onChange={(v) => prompt.set(v)} onSubmit={add} accessibilityLabel="例行任务" placeholder={triggerKind() === "work_done" ? "事项验收完成后要做什么" : "到点要做什么"} testID="routine-prompt" /></View>
      <IconButton icon="plus" label="添加例行" onPress={add} disabled={!valid()} testID="routine-add" />
    </View>
  </>;
}
