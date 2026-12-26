import { computed, effect, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { ActionRow, ActivityCard, Button, ChoiceCard, DirectionalPane, EmptyState, FormField, Group, IconButton, ListRow, Modal, ModalHeader, MOTION_MS, SectionLabel, SelectField } from "../../components";
import { T3ThreadButtons } from "../../components/T3ThreadButtons";
import { currentWorks } from "../../state/bots";
import { herdrWorkspaces } from "../../state/herdr";
import { herdrWorkOpenState, openWorkHerdr } from "../../state/herdr-work";
import { routineDisplay } from "../../state/routine-display";
import { assigneeOptions, cancelWork, phaseLabels, queryT3Projects, reassignWork, requestPending, requestStatus, runtime, type Artifact, type Work } from "../../state/runtime";
import { isT3Assignee, openWorkT3Session, workAssignment, workT3SessionOpening } from "../../state/t3-thread";
import { closeModal, modal, modalSourceRect, openBotConfiguration, workDetailId } from "../../state/ui";
import { ArtifactCard } from "./ArtifactCard";
import { formatHerdrWorkAssigneeDetail, isHerdrRuleAssignee } from "./herdr-rule-model";
import { ArtifactPreview } from "./LibraryPreviewDialog";

export function WorkDetailDialog() {
  const selected = () => modal() === "workDetail" ? currentWorks().find((work) => work.id === workDetailId()) : undefined;
  return <Modal
    open={!!selected()}
    onClose={closeModal}
    width={Math.min(760, windowSize().width - 32)}
    height={Math.min(640, windowSize().height - 32)}
    animation="fade"
    sourceRect={modalSourceRect()}
    testID="work-detail-dialog"
  >
    <If when={selected()}>{(work) => <WorkDetail work={work()} />}</If>
  </Modal>;
}

/** One work opened from the activity list: what it is for, who runs it, what it produced. */
function WorkDetail(props: { work: Work }) {
  const assignment = () => workAssignment(props.work);
  const assigneeName = () => assigneeOptions().find((o) => o.value === assignment()?.assignee)?.title ?? assignment()?.assignee ?? "等待派工";
  const target = signal("");
  const query = signal("");
  const reassignment = signal("");
  const updateAssignee = (id: string) => {
    if (id === assignment()?.assignee) { target.set(""); return; }
    if (runtime().connectors.some(c => c.id === id && c.remoteT3)) {
      target.set(id);
      query.set(queryT3Projects(id));
      return;
    }
    target.set("");
    reassignment.set(reassignWork(props.work.id, id));
  };
  const projects = () => {
    const result = requestStatus(query());
    return result?.status === "succeeded" ? result.projects : undefined;
  };
  effect(() => {
    if (requestStatus(reassignment())?.status === "succeeded" || (target() && target() === assignment()?.assignee))
      untracked(() => target.set(""));
  });
  const artifacts = () => runtime().artifacts.filter((a) => a.workId === props.work.id);
  const relayRoutines = computed(() =>
    runtime().routines.filter(
      (r) =>
        r.botId === props.work.ownerBotId &&
        r.trigger.kind === "work_done" &&
        r.trigger.workId === props.work.id,
    ),
  );
  const singleWorkMap = computed(() => new Map<string, Work>([[props.work.id, props.work]]));
  const externalRequests = () => runtime().attentions.filter(request => request.workId === props.work.id &&
    request.assignmentId === props.work.assignmentId && request.state === "open" && request.remoteRequest?.kind === "external");
  const preview = signal<Artifact | null>(null);
  const canReassign = computed(() => props.work.state === "open");
  const isT3Work = computed(() => isT3Assignee(assignment()?.assignee));
  const hasT3Session = computed(() => Boolean(assignment()?.sessionRef));
  const showOpenT3 = computed(() => isT3Work() && (canReassign() || hasT3Session()));
  const herdrOpen = computed(() => herdrWorkOpenState(props.work));
  const showOpenHerdr = computed(() => herdrOpen().kind !== "hidden");
  const showAssigneeActions = computed(() => canReassign() || showOpenT3() || showOpenHerdr());
  const openT3Disabled = () => workT3SessionOpening(props.work.id) || !hasT3Session();
  const openHerdrDisabled = () => {
    const state = herdrOpen();
    return state.kind === "opening" || state.kind === "unbound" || state.kind === "unavailable";
  };
  const assigneeDescription = () => {
    const state = herdrOpen();
    if (isHerdrRuleAssignee(assignment()?.assignee ?? props.work.herdrLaunch?.assignee)) {
      const terminal = (state.kind === "ready" || state.kind === "opening" || state.kind === "failed") ? state.terminal : undefined;
      return formatHerdrWorkAssigneeDetail(
        props.work,
        assignment(),
        assigneeName(),
        runtime().connectors,
        herdrWorkspaces(),
        terminal,
      );
    }
    if (isT3Work()) {
      const sel = props.work.t3Model?.selection ?? assignment()?.brief.t3ModelSelection;
      if (sel) {
        const thinking = sel.options?.find((opt) =>
          ["effort", "reasoningeffort", "thinkinglevel", "thinking"].includes(opt.id.toLowerCase()),
        );
        return `${assigneeName()} · ${sel.instanceId} / ${sel.model}${thinking ? ` · ${String(thinking.value)}` : ""}`;
      }
    }
    if (assignment()?.assignee === "opencode") {
      const sel = props.work.opencodeModel?.selection ?? assignment()?.brief.opencodeModelSelection;
      if (sel) {
        return `${assigneeName()} · ${sel.providerID} / ${sel.modelID}${sel.variant ? ` · ${sel.variant}` : ""}`;
      }
    }
    return assigneeName();
  };
  const herdrStatusHint = computed(() => {
    const state = herdrOpen();
    if (state.kind === "failed") return { error: true, text: `打开失败：${state.reason}` };
    if (state.kind === "opening") return { error: false, text: "正在打开内置 Herdr 会话…" };
    if (state.kind === "unbound" || state.kind === "unavailable") return { error: false, text: state.reason };
    return null;
  });
  const workDirectory = () => {
    const remoteCwd = assignment()?.sessionRef?.remoteCwd?.trim();
    if (remoteCwd) return remoteCwd;
    if (props.work.cwd.trim()) return props.work.cwd;
    const connector = runtime().connectors.find(c => c.id === assignment()?.assignee);
    return connector?.herdr?.machine ? `远端机器 ${connector.herdr.machine} 默认目录` : props.work.cwd;
  };
  const showStop = computed(() => !preview() && props.work.state !== "ended");
  const summary = () => {
    const criteria = props.work.criteria.map((c) => c.trim()).filter(Boolean);
    return criteria.length
      ? [props.work.goal, "", "验收标准", ...criteria.map((c) => `· ${c}`)].join("\n")
      : props.work.goal;
  };
  return <>
    <ModalHeader title={preview()?.name ?? "事项详情"} onClose={closeModal} actions={
      showStop()
        ? <IconButton icon="stop" label="停止事项" onPress={() => cancelWork(props.work.id)} testID={`cancel-work-${props.work.id}`} />
        : null
    } />
    <DirectionalPane keyValue={preview() ? `preview:${preview()!.id}` : "detail"} direction={preview() ? 1 : -1} distance={26} duration={MOTION_MS.desktop.layout} class="min-h-0 flex-1">
    <If when={preview()}>{(artifact) => <>
      <View class="items-start px-6 pt-3">
        <IconButton icon="arrowLeft" label="返回事项" onPress={() => preview.set(null)} testID="work-preview-back" />
      </View>
      <ArtifactPreview artifact={artifact()} />
    </>}</If>
    {!preview() ? <Scroll class="min-h-0 flex-1" contentClass="gap-3 px-6 py-5" testID="work-detail-content">
    <ActivityCard title={props.work.title} status={phaseLabels[props.work.phase]} detail={summary()} testID={`work-detail-${props.work.id}`} />
    <SectionLabel title="执行" />
    <Group density="compact">
      <ListRow
        title="派活对象"
        description={assigneeDescription()}
        singleLineDescription
        trailing={
          <If when={showAssigneeActions()}>
            <View class="min-w-0 max-w-[68%] shrink flex-row flex-wrap items-center justify-end gap-2">
              <If when={canReassign()}>
                <SelectField
                  size="sm"
                  accessibilityLabel={`改派 ${props.work.title}`}
                  value={target() || assignment()?.assignee || "self"}
                  options={assigneeOptions()}
                  disabled={requestPending(reassignment())}
                  onChange={updateAssignee}
                  testID="work-assignee"
                />
              </If>
              <If when={showOpenT3()}>
                <Button
                  size="sm"
                  label="打开 T3 会话"
                  disabled={openT3Disabled()}
                  onPress={() => { void openWorkT3Session(props.work.id); }}
                  testID="work-open-t3-session"
                />
              </If>
              <If when={showOpenHerdr()}>
                <Button
                  size="sm"
                  label="在 Herdr 中打开"
                  disabled={openHerdrDisabled()}
                  onPress={() => { void openWorkHerdr(props.work.id); }}
                  testID="work-open-herdr"
                />
              </If>
            </View>
          </If>
        }
      />
      <If when={herdrStatusHint()}>{(hint) =>
        <View class="px-3.5 pb-2 pt-0">
          <Text
            class={hint().error ? "text-caption text-destructive" : "text-caption text-muted-foreground"}
            testID="work-herdr-status"
          >
            {hint().text}
          </Text>
        </View>
      }</If>
      {target() && canReassign() ? <View class="gap-2 px-[18px] py-2.5">
        {projects()?.length ? <FormField label="远端项目">
          <SelectField form accessibilityLabel="选择项目并改派" value="" options={[{ value: "", title: "选择项目并改派", disabled: true },
            ...projects()!.map(project => ({ value: project.id, title: project.title ? `${project.title} · ${project.workspaceRoot}` : project.workspaceRoot }))]}
            disabled={requestPending(reassignment())} onChange={id => reassignment.set(reassignWork(props.work.id, target(), id))} testID="work-remote-project" />
        </FormField> : <ListRow title={requestPending(query()) ? "正在查询项目" : projects() ? "此执行器暂无项目" : "项目查询失败"} />}
        <View class="flex-row justify-end gap-2">
          {requestStatus(query())?.status === "failed" ? <Button size="sm" label="重试" onPress={() => query.set(queryT3Projects(target()))} /> : null}
          <Button size="sm" label="取消改派" disabled={requestPending(reassignment())} onPress={() => target.set("")} />
        </View>
      </View> : null}
      <ListRow title="目录" description={workDirectory()} />
    </Group>
    <ActivityCard title="进度" status="" detail={props.work.progress || "等待派工"} testID={`work-progress-${props.work.id}`} />
    <Each of={externalRequests()} key={request => request.id}>{request => {
      const actions = <T3ThreadButtons attention={request()} />;
      return <ChoiceCard question={request().question} label="对方在等你" options={[]} allowOther={false} onChoose={() => {}} testID={`attention-${request().id}`}>{actions}</ChoiceCard>;
    }}</Each>
    <If when={props.work.botApprovals?.length ? props.work.botApprovals : null}>{(approvals) =>
      <ActivityCard title="Bot 已代批" status="" detail={approvals().join("\n")} testID={`work-approvals-${props.work.id}`} />
    }</If>
    <If when={relayRoutines().length > 0}>
      <SectionLabel title="完成后接力" />
      <View class="gap-2" testID="work-relay-routines">
        <Group density="compact">
          <Each of={relayRoutines()} key={(r) => r.id}>{(routine) => {
            const info = () => routineDisplay(routine(), singleWorkMap(), "manage");
            return <ListRow
              title={routine().name}
              description={info().description}
              trailing={info().badge ? <Text class="text-caption text-muted-foreground">{info().badge}</Text> : null}
              testID={`work-relay-row-${routine().id}`}
            />;
          }}</Each>
        </Group>
        <ActionRow title="管理例行" testID="work-relay-manage" onPress={() => openBotConfiguration("routines")} />
      </View>
    </If>
    <SectionLabel title="产物" />
    <Each of={artifacts()} key={(a) => a.id}>{(artifact) => <ArtifactCard artifact={artifact()} onPreview={(item) => preview.set(item)} />}</Each>
    {artifacts().length === 0 ? <EmptyState text="还没有产物，完成后会出现在这里" /> : null}
    </Scroll> : null}
    </DirectionalPane>
  </>;
}
