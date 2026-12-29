import { computed, signal, Text, token, View } from "nsh";
import { Button, ChoiceCard, Icon } from "../../components";
import { accentColor, currentBot } from "../../state/bots";
import { markCurrentBotRead } from "../../state/unread";
import { canSend, respond, openExternal, requestPending, runtime, type Attention, type AttentionPlaceholder, type RemoteAnswers, type RemoteQuestion } from "../../state/runtime";
import { guestViewerMayAnswer } from "../../../../../packages/agent/src/wire-values";
import { attentionSourceNote, disambiguatedOptions, isQuestionFormValid, questionSelectedValues } from "../../../../../packages/agent/src/shared/attention-form";
import { isT3Request } from "../../state/t3-thread";
import { T3ThreadButtons } from "../../components/T3ThreadButtons";
export function AttentionCard(props: { attention: Attention }) {
  const lastRequest = signal("");
  const guest = () => {
    const share = currentBot().share;
    return share?.role === "guest" ? share : undefined;
  };
  const pending = () => !!props.attention.replyPending || requestPending(lastRequest()) ||
    (!!guest() && (!canSend() || !!currentBot().readOnlyReason || !guestViewerMayAnswer(runtime().account?.accountId, props.attention)));
  const send = (text: string, answers?: RemoteAnswers) => { if (text.trim() && !pending()) { markCurrentBotRead(); lastRequest.set(respond(props.attention.id, text, answers) ?? ""); } };
  const detail = () => {
    if (props.attention.routineDeletion) {
      return `删除后不再触发，已生成的事项和历史会保留\n任务：${props.attention.routineDeletion.prompt}`;
    }
    if (props.attention.herdrSpaceClose) {
      const info = props.attention.herdrSpaceClose;
      const lines = [
        info.activeCount > 0
          ? `关闭后将结束该空间内的全部终端与会话（当前共 ${info.paneCount} 个会话，其中 ${info.activeCount} 个正在运行或待处理）`
          : `关闭后将结束该空间内的全部终端与会话（当前共 ${info.paneCount} 个会话）`,
      ];
      if (info.folder) lines.push(`主目录：${info.folder}`);
      if (info.extraDirs?.length) lines.push(`附加文件夹：${info.extraDirs.join("、")}`);
      return lines.join("\n");
    }
    const parts: string[] = [];
    if (props.attention.remoteRequest?.kind === "approval" && props.attention.remoteRequest.risk) {
      const { risk } = props.attention.remoteRequest;
      if (risk.hardBlocked || risk.level === "high" || risk.level === "critical") {
        const why = risk.reasons.length ? `（${risk.reasons.join("；")}）` : "";
        parts.push(`高风险操作${why} · 需你本人确认`);
      }
    }
    if (props.attention.action) {
      parts.push(
        ...[
          props.attention.remoteRequest?.kind === "approval" ? null : props.attention.action.description,
          props.attention.action.destination,
          props.attention.action.path,
          props.attention.action.content,
        ].filter((item): item is string => Boolean(item)),
      );
    }
    return parts.join("\n");
  };
  const label = () => props.attention.kind === "approval" ? "需要你批准" : props.attention.kind === "external" ? "对方在等你" : props.attention.kind === "rule" ? "确认规矩" : "需要你决定";
  const questions = () => props.attention.remoteRequest?.kind === "question" ? props.attention.remoteRequest.questions : undefined;
  const questionLabel = () => {
    const exec = props.attention.remoteRequest?.executor?.label;
    return exec ? `${exec} 提问` : "T3 Code 提问";
  };
  const showRemoteQuestions = computed(() => props.attention.state === "open" && !!questions());
  const t3 = computed(() => isT3Request(props.attention));
  const showActions = computed(() => !guest() && props.attention.state === "open" && (t3() || !!props.attention.externalUrl));
  const link = () => showActions() ? <If when={t3()} else={
    <Button label="打开对方页面" size="sm" onPress={() => { void openExternal(props.attention.externalUrl!); }} />
  }><T3ThreadButtons attention={props.attention} /></If> : null;
  const testID = () => `attention-${props.attention.id}`;
  const note = () => {
    const share = guest();
    if (!share) return undefined;
    return props.attention.requestedBy === `acct:${runtime().account?.accountId}`
      ? `你发起的事项 · 你和${share.ownerName}都可以确认`
      : `你和${share.ownerName}都可以确认`;
  };
  const answerNote = () => {
    const botNote = attentionSourceNote(props.attention);
    if (botNote) return botNote;
    const { state, answeredVia, requestedBy, requestedByName, kind, value } = props.attention;
    if (state !== "resolved") return;
    if (answeredVia?.kind === "person" && answeredVia.id === requestedBy && requestedByName) {
      const action = kind === "approval" ? value === "拒绝" ? "拒绝" : "批准" : "答复";
      return `由 ${requestedByName} ${action} · ${requestedByName}发起的事项`;
    }
    return requestedByName && !guest() ? `${requestedByName}发起的事项` : undefined;
  };
  return <If when={showRemoteQuestions()} else={
    <ChoiceCard question={props.attention.question} detail={detail()} options={props.attention.options}
      allowOther={!props.attention.remoteRequest && !props.attention.routineDeletion && !props.attention.herdrSpaceClose && !(guest() && props.attention.kind === "approval")} answer={props.attention.state === "resolved" ? props.attention.value ?? "已处理" : undefined}
      answerNote={answerNote()} note={note()} pending={pending()} onChoose={send} accent={accentColor()} label={label()} testID={testID()}>{link()}</ChoiceCard>
  }>
    <RemoteQuestionForm questions={questions() ?? []} pending={pending()} onSubmit={answers => send("答复", answers)} testID={testID()} note={note()} label={questionLabel()} />
  </If>;
}

export function HeldAttentionCard(props: { placeholder: AttentionPlaceholder }) {
  const ownerName = () => {
    const share = currentBot().share;
    return share?.role === "guest" ? share.ownerName : props.placeholder.requestedByName;
  };
  const title = () => props.placeholder.state === "open" ? `等待${ownerName()}确认` :
    props.placeholder.resolution === "rejected" ? "已拒绝" : `${ownerName()}已确认`;
  return <View class="max-w-[420px] flex-row items-center gap-2.5 self-start rounded-card border border-border bg-card px-3.5 py-2.5"
    testID={`held-attention-${props.placeholder.id}`}>
    <View class="shrink-0"><Icon name="shield" size={18} color={token("muted-foreground")} /></View>
    <View class="min-w-0">
      <Text class="text-label text-foreground">{title()}</Text>
      <Text class="text-caption text-muted-foreground">{`确认内容只对${ownerName()}显示`}</Text>
    </View>
  </View>;
}

function RemoteQuestionForm(props: { questions: readonly RemoteQuestion[]; pending: boolean; onSubmit: (answers: RemoteAnswers) => void; testID: string; note?: string | undefined; label?: string }) {
  const draft = signal<RemoteAnswers>({});
  const optionValue = (question: RemoteQuestion, label: string) => disambiguatedOptions(question).find(option => option.label === label)?.value ?? label.trim();
  const detail = (question: RemoteQuestion) => disambiguatedOptions(question).filter(option => option.description && option.description !== option.label).map(option => `${option.label} · ${option.description}`).join("\n");
  const current = (question: RemoteQuestion) => questionSelectedValues(question, draft());
  const valid = () => isQuestionFormValid(props.questions, draft());
  const submit = () => { if (valid() && !props.pending) props.onSubmit(Object.fromEntries(props.questions.map(question => [question.id, current(question)]))); };
  const choose = (question: RemoteQuestion, label: string) => {
    const value = optionValue(question, label);
    const previous = current(question);
    draft.set({ ...draft(), [question.id]: question.multiSelect ? previous.includes(value) ? previous.filter(item => item !== value) : [...previous, value] : [value] });
  };
  const simple = computed(() => {
    const [question] = props.questions;
    return props.questions.length === 1 && !!question && !question.multiSelect && question.required !== false && !question.initialAnswer;
  });
  return <If when={simple()} else={
      <View class="w-full max-w-[560px] gap-2 self-start rounded-card border border-border bg-card p-2" testID={props.testID}>
        <Each of={props.questions} key={item => item.id}>{item => <ChoiceCard inline question={item().question} detail={detail(item())}
          options={[...disambiguatedOptions(item()).map(option => option.label), ...current(item()).filter(value => !item().options.some(option => option.value === value))]}
          selectedOptions={current(item()).map(value => disambiguatedOptions(item()).find(option => option.value === value)?.label ?? value)} multiple={item().multiSelect}
          allowOther={item().allowCustomAnswer} pending={props.pending} onChoose={value => choose(item(), value)}
          accent={accentColor()} label={props.label ?? "T3 Code 提问"} testID={`${props.testID}-${item().id}`} />}</Each>
        <View class="flex-row justify-end px-2 pb-1.5"><Button label={props.pending ? "提交中" : "提交答复"} size="sm" variant="primary" disabled={!valid() || props.pending} onPress={submit} testID={`${props.testID}-send`} /></View>
        <If when={!!props.note}><Text class="px-2 pb-1 text-caption text-muted-foreground" testID={`${props.testID}-note`}>{props.note}</Text></If>
      </View>
  }>
    <Each of={props.questions} key={item => item.id}>{item => <ChoiceCard
      question={item().question} detail={detail(item())} options={disambiguatedOptions(item()).map(option => option.label)}
      allowOther={item().allowCustomAnswer} pending={props.pending} note={props.note} onChoose={value => props.onSubmit({ [item().id]: [optionValue(item(), value)] })}
      accent={accentColor()} label={props.label ?? "T3 Code 提问"} testID={props.testID} />}</Each>
  </If>;
}
