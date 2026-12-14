import { computed, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import type { Attention, RemoteAnswers, RemoteQuestion } from "../../../packages/agent/src/protocol";
import { Pressable } from "../../desktop/ui/components/Pressable";
import { botFill } from "../../desktop/ui/theme/avatar";
import {
  attentionSourceNote,
  disambiguatedOptions,
  formatQuestionSelectionSummary,
  isQuestionFormValid,
} from "./attentions";

const letter = (index: number) => String.fromCharCode(65 + index);

function cardTag(attention: Attention): string {
  if (attention.remoteRequest?.kind === "question") {
    return `${attention.remoteRequest.executor?.label ?? "T3 Code"} 提问`;
  }
  if (attention.kind === "approval" || attention.remoteRequest?.kind === "approval") return "需要你批准";
  if (attention.kind === "external" || attention.remoteRequest?.kind === "external") return "对方在等你";
  if (attention.kind === "rule") return "确认规矩";
  return "需要你决定";
}

function actionDetail(attention: Attention): string {
  const parts: string[] = [];
  if (attention.remoteRequest?.kind === "approval" && attention.remoteRequest.risk) {
    const { risk } = attention.remoteRequest;
    if (risk.hardBlocked || risk.level === "high" || risk.level === "critical") {
      const why = risk.reasons.length ? `（${risk.reasons.join("；")}）` : "";
      parts.push(`高风险操作${why} · 需你本人确认`);
    }
  }
  if (attention.action) {
    parts.push(
      ...[
        attention.remoteRequest?.kind === "approval" ? null : attention.action.description,
        attention.action.destination,
        attention.action.path,
        attention.action.content,
      ].filter((item): item is string => Boolean(item)),
    );
  }
  return parts.join("\n");
}

function OptionBadge(props: { index: number; selected?: boolean; accent: string }) {
  return (
    <View
      class={`h-6 w-6 shrink-0 items-center justify-center rounded-[7px] border ${
        props.selected ? "border-primary bg-primary" : "border-edge bg-card"
      }`}
      style={props.selected ? { backgroundColor: botFill(props.accent), borderColor: botFill(props.accent) } : undefined}
    >
      <Text class={`text-[12px] font-medium ${props.selected ? "text-primary-foreground" : "text-muted-foreground"}`}>
        {letter(props.index)}
      </Text>
    </View>
  );
}

function QuestionOptionsBlock(props: {
  question: RemoteQuestion;
  selectedValues: readonly string[];
  accent: string;
  disabled: boolean;
  onPick: (value: string) => void;
  testPrefix: string;
  showHeading: boolean;
}) {
  const custom = signal("");
  const options = computed(() => disambiguatedOptions(props.question));
  const detail = computed(() =>
    options()
      .filter((o) => o.description && o.description !== o.rawLabel)
      .map((o) => `${o.label} · ${o.description}`)
      .join("\n"),
  );
  const submitCustom = () => {
    const trimmed = custom().trim();
    if (!trimmed || props.disabled) return;
    props.onPick(trimmed);
    custom.set("");
  };
  return (
    <View class="gap-1.5">
      <If when={props.showHeading}>
        <Text class="text-[15px] font-semibold text-foreground">{props.question.question}</Text>
      </If>
      <If when={!!detail()}>
        <Text class="text-[13px] leading-relaxed text-muted-foreground">{detail()}</Text>
      </If>
      <Each of={options()} key={(o) => `${o.value}:${o.label}`}>
        {(option, index) => {
          const isSelected = () => props.selectedValues.includes(option().value);
          return (
            <Pressable
              disabled={props.disabled}
              selected={isSelected()}
              accessibilityLabel={option().label}
              testID={`${props.testPrefix}-option-${option().label}`}
              onPress={() => props.onPick(option().value)}
              class={`min-h-[44px] flex-row items-center gap-3 rounded-[10px] border px-3 py-2 ${
                isSelected() ? "border-primary bg-chip" : "border-edge bg-background"
              }`}
            >
              <OptionBadge index={index()} selected={isSelected()} accent={props.accent} />
              <Text class="min-w-0 flex-1 text-[15px] font-medium text-foreground">{option().label}</Text>
            </Pressable>
          );
        }}
      </Each>
      <If when={props.question.allowCustomAnswer !== false}>
        <View class="min-h-[44px] flex-row items-center gap-2 rounded-[10px] border border-edge bg-background px-3 py-1">
          <OptionBadge index={options().length} accent={props.accent} />
          <Input
            value={custom()}
            onChange={(e) => custom.set(e.value)}
            onSubmit={submitCustom}
            readonly={props.disabled}
            placeholder="其他"
            accessibilityLabel="其他答复"
            testID={`${props.testPrefix}-input`}
            class="h-10 min-w-0 flex-1 text-[15px] text-foreground"
          />
          <If when={!!custom().trim()}>
            <Pressable
              disabled={props.disabled}
              accessibilityLabel="选用"
              testID={`${props.testPrefix}-submit`}
              onPress={submitCustom}
              class="min-h-[34px] items-center justify-center rounded-full bg-primary px-3"
              style={{ backgroundColor: botFill(props.accent) }}
            >
              <Text class="text-[13px] font-semibold text-primary-foreground">选用</Text>
            </Pressable>
          </If>
        </View>
      </If>
    </View>
  );
}

export function MobileAttentionCard(props: {
  attention: Attention;
  accent: string;
  writable: boolean;
  submitting: boolean;
  onReply: (value: string, answers?: RemoteAnswers) => void;
}) {
  const other = signal("");
  const draft = signal<RemoteAnswers>({});
  const pending = computed(() => Boolean(props.attention.replyPending) || props.submitting);
  const disabled = computed(() => pending() || !props.writable);
  const resolved = computed(() => props.attention.state === "resolved");
  const isExternal = computed(
    () => props.attention.kind === "external" || props.attention.remoteRequest?.kind === "external",
  );
  const remoteQuestions = computed(() =>
    props.attention.remoteRequest?.kind === "question" ? props.attention.remoteRequest.questions : undefined,
  );
  const simpleRemote = computed(() => {
    const qs = remoteQuestions();
    if (!qs || qs.length !== 1) return undefined;
    const [q] = qs;
    return q && !q.multiSelect && q.required !== false && !q.initialAnswer ? q : undefined;
  });
  const detail = computed(() => actionDetail(props.attention));
  const sourceNote = computed(() => attentionSourceNote(props.attention));
  const allowPlainOther = computed(
    () => !props.attention.remoteRequest && props.attention.kind === "decision",
  );
  const testPrefix = () => `mobile-attention-${props.attention.id}`;
  const currentFor = (q: RemoteQuestion): readonly string[] =>
    Object.hasOwn(draft(), q.id) ? draft()[q.id]! : q.initialAnswer ? [q.initialAnswer] : [];
  const toggleMultiValue = (q: RemoteQuestion, val: string) => {
    if (disabled()) return;
    const prev = currentFor(q);
    const next = q.multiSelect
      ? prev.includes(val)
        ? prev.filter((item) => item !== val)
        : [...prev, val]
      : [val];
    draft.set({ ...draft(), [q.id]: next });
  };
  const submitMultiForm = () => {
    const qs = remoteQuestions();
    if (!qs || disabled() || !isQuestionFormValid(qs, draft())) return;
    const answers: RemoteAnswers = Object.fromEntries(qs.map((q) => [q.id, [...currentFor(q)]]));
    props.onReply(formatQuestionSelectionSummary(qs, answers), answers);
  };
  const submitPlainOther = () => {
    const trimmed = other().trim();
    if (!trimmed || disabled()) return;
    props.onReply(trimmed);
    other.set("");
  };

  return (
    <View
      testID={testPrefix()}
      class="w-full self-start gap-2.5 rounded-[16px] border border-border bg-card p-3.5"
    >
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-[12px] font-semibold text-muted-foreground">{cardTag(props.attention)}</Text>
        <If when={pending()}>
          <Text class="text-[12px] font-medium text-muted-foreground">
            {props.attention.remoteRequest ? `正在提交给 ${props.attention.remoteRequest.executor?.label ?? "T3 Code"}…` : "正在提交…"}
          </Text>
        </If>
      </View>

      <Text class={`text-[15px] font-semibold ${resolved() ? "text-muted-foreground" : "text-foreground"}`}>
        {props.attention.question}
      </Text>

      <If when={!!detail()}>
        <Text class="text-[13px] leading-relaxed text-muted-foreground">{detail()}</Text>
      </If>

      <If when={resolved()}>
        {() => (
          <View class="gap-1.5">
            <View testID={`${testPrefix()}-answer`} class="flex-row items-center gap-2.5 rounded-[10px] bg-chip px-3 py-2">
              <OptionBadge index={Math.max(0, props.attention.options.indexOf(props.attention.value ?? ""))} selected accent={props.accent} />
              <Text class="min-w-0 flex-1 text-[15px] font-medium text-foreground">
                {props.attention.value ?? "已处理"}
              </Text>
            </View>
            <If when={sourceNote()}>
              {(note) => (
                <Text testID={`${testPrefix()}-source`} class="text-[12px] text-muted-foreground">
                  {note()}
                </Text>
              )}
            </If>
          </View>
        )}
      </If>

      <If when={!resolved() && isExternal()}>
        {() => (
          <View testID={`${testPrefix()}-external-hint`} class="rounded-[10px] border border-edge bg-secondary px-3 py-2.5">
            <Text class="text-[14px] font-medium text-muted-foreground">{`请在电脑上的 ${props.attention.remoteRequest?.executor?.label ?? "T3 Code"} 处理`}</Text>
          </View>
        )}
      </If>

      <If when={!resolved() && !!simpleRemote()}>
        {() => (
          <QuestionOptionsBlock
            question={simpleRemote()!}
            selectedValues={[]}
            accent={props.accent}
            disabled={disabled()}
            showHeading={false}
            testPrefix={testPrefix()}
            onPick={(value) => {
              const q = simpleRemote()!;
              const label = q.options.find((o) => o.value === value)?.label ?? value;
              props.onReply(label, { [q.id]: [value] });
            }}
          />
        )}
      </If>

      <If when={!resolved() && !!remoteQuestions() && !simpleRemote()}>
        {() => (
          <View class="gap-3">
            <Each of={remoteQuestions()!} key={(q) => q.id}>
              {(q) => (
                <QuestionOptionsBlock
                  question={q()}
                  selectedValues={currentFor(q())}
                  accent={props.accent}
                  disabled={disabled()}
                  showHeading={true}
                  testPrefix={`${testPrefix()}-${q().id}`}
                  onPick={(value) => toggleMultiValue(q(), value)}
                />
              )}
            </Each>
            <Pressable
              disabled={disabled() || !isQuestionFormValid(remoteQuestions()!, draft())}
              accessibilityLabel="提交答复"
              testID={`${testPrefix()}-send`}
              onPress={submitMultiForm}
              class={`min-h-[44px] items-center justify-center rounded-full px-4 ${
                disabled() || !isQuestionFormValid(remoteQuestions()!, draft()) ? "bg-secondary" : "bg-primary"
              }`}
              style={
                !disabled() && isQuestionFormValid(remoteQuestions()!, draft())
                  ? { backgroundColor: botFill(props.accent) }
                  : undefined
              }
            >
              <Text
                class={`text-[15px] font-semibold ${
                  disabled() || !isQuestionFormValid(remoteQuestions()!, draft())
                    ? "text-muted-foreground"
                    : "text-primary-foreground"
                }`}
              >
                {pending() ? "提交中…" : "提交答复"}
              </Text>
            </Pressable>
          </View>
        )}
      </If>

      <If when={!resolved() && !isExternal() && !remoteQuestions()}>
        {() => (
          <View class="gap-1.5">
            <Each of={props.attention.options} key={(opt) => opt}>
              {(option, index) => (
                <Pressable
                  disabled={disabled()}
                  accessibilityLabel={option()}
                  testID={`${testPrefix()}-option-${option()}`}
                  onPress={() => props.onReply(option())}
                  class="min-h-[44px] flex-row items-center gap-3 rounded-[10px] border border-edge bg-background px-3 py-2"
                >
                  <OptionBadge index={index()} accent={props.accent} />
                  <Text class="min-w-0 flex-1 text-[15px] font-medium text-foreground">{option()}</Text>
                </Pressable>
              )}
            </Each>
            <If when={allowPlainOther()}>
              <View class="min-h-[44px] flex-row items-center gap-2 rounded-[10px] border border-edge bg-background px-3 py-1">
                <OptionBadge index={props.attention.options.length} accent={props.accent} />
                <Input
                  value={other()}
                  onChange={(e) => other.set(e.value)}
                  onSubmit={submitPlainOther}
                  readonly={disabled()}
                  placeholder="其他"
                  accessibilityLabel="其他答复"
                  testID={`${testPrefix()}-input`}
                  class="h-10 min-w-0 flex-1 text-[15px] text-foreground"
                />
                <If when={!!other().trim()}>
                  <Pressable
                    disabled={disabled()}
                    accessibilityLabel="答复"
                    testID={`${testPrefix()}-submit`}
                    onPress={submitPlainOther}
                    class="min-h-[34px] items-center justify-center rounded-full bg-primary px-3"
                    style={{ backgroundColor: botFill(props.accent) }}
                  >
                    <Text class="text-[13px] font-semibold text-primary-foreground">答复</Text>
                  </Pressable>
                </If>
              </View>
            </If>
          </View>
        )}
      </If>
    </View>
  );
}
