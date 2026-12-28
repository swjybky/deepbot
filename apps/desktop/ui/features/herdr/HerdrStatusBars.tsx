import { cleanup, Clipboard, computed, effect, keymap, signal, Text, token, untracked, View } from "nsh";
import { Input } from "nsh/base";
import { Button, ChoiceCard, Icon, Pressable } from "../../components";
import { notify } from "../../state/feedback";
import {
  answerHerdrPrompt,
  cancelHerdrResume,
  herdrAnswering,
  herdrPrompt,
  herdrResumingPaneId,
  herdrStoppingPaneId,
  interruptHerdrPane,
  resumeHerdrNow,
  scheduleHerdrResume,
  switchHerdrViewMode,
  type HerdrPaneInfo,
  type HerdrPendingPrompt,
} from "../../state/herdr";
import { formatElapsedDuration } from "./herdr-chat-model";

const TYPING_GUARD_MS = 1500;

function formatResetTimeLabel(ms?: number, fallbackText?: string): string {
  if (fallbackText?.trim()) return fallbackText.trim();
  if (!ms || !Number.isFinite(ms)) return "额度重置时";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * Upgraded Prompt / Approval Banner (P0-7):
 * - Single-select AND multi-select checkbox mode
 * - Keyboard 1-9 / Escape shortcuts guarded by 1500ms typing guard to prevent accidental approvals
 * - Expandable & copyable command detail + quick jump to Terminal view
 */
export function HerdrPromptBanner(props: { prompt: HerdrPendingPrompt }) {
  const detailExpanded = signal(false);
  const otherText = signal("");
  const guardActive = signal(true);

  const promptKey = computed(
    () => `${props.prompt.title ?? ""}\0${props.prompt.question ?? ""}\0${props.prompt.options.map((o) => o.label).join("|")}`
  );

  // 1500ms typing guard resets every time a new prompt arrives so fast typing never accidentally answers it.
  effect(() => {
    void promptKey();
    guardActive.set(true);
    const timer = setTimeout(() => guardActive.set(false), TYPING_GUARD_MS);
    cleanup(() => clearTimeout(timer));
  });

  // Keyboard shortcuts 1-9 (when typing guard elapsed and not typing custom text).
  effect(() => {
    const p = props.prompt;
    if (!p.options.length) return;
    const bindings: Record<string, () => void> = {
      escape: () => {
        if (untracked(guardActive)) return;
        const cancelIdx = p.options.findIndex((o) => /cancel|deny|reject|no|取消|拒绝/i.test(o.label));
        if (cancelIdx >= 0) {
          const opt = p.options[cancelIdx]!;
          void answerHerdrPrompt({ option: opt.number ?? cancelIdx + 1 });
        }
      },
    };
    p.options.slice(0, 9).forEach((opt, idx) => {
      bindings[String(idx + 1)] = () => {
        if (untracked(guardActive) || untracked(otherText).trim()) return;
        void answerHerdrPrompt({ option: opt.number ?? idx + 1 });
      };
    });
    cleanup(keymap.bind(bindings, { when: "notEditing" }));
  });

  const options = computed(() => props.prompt.options.map((o) => o.label));
  const question = computed(() => props.prompt.question || props.prompt.title || "Agent 等待你的确认");
  const detailText = computed(() => {
    const parts: string[] = [];
    if (props.prompt.title && props.prompt.question && props.prompt.title !== props.prompt.question) {
      parts.push(props.prompt.title);
    }
    if (props.prompt.detail) parts.push(props.prompt.detail);
    return parts.join("\n").trim();
  });
  const longDetail = computed(() => detailText().length > 180 || detailText().includes("\n"));

  const handleChoose = (value: string) => {
    const idx = props.prompt.options.findIndex((o) => o.label === value);
    if (idx >= 0) {
      const opt = props.prompt.options[idx]!;
      void answerHerdrPrompt({ option: opt.number ?? idx + 1 });
    } else {
      void answerHerdrPrompt({ text: value });
    }
  };

  const copyDetail = () => {
    if (!detailText()) return;
    void Clipboard.writeText(detailText())
      .then(() => notify("success", "已复制确认详情"))
      .catch(() => notify("error", "复制失败"));
  };

  if (props.prompt.multiple) {
    return (
      <View testID="herdr-prompt-banner" class="w-full max-w-[780px] self-center px-6 pb-2">
        <View
          testID="herdr-prompt-multi-card"
          class="gap-2.5 rounded-card border border-edge bg-card p-3.5 shadow-float"
        >
          <View class="flex-row items-center justify-between gap-2">
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <View class="size-2 shrink-0 rounded-full bg-feedback-warning" />
              <Text class="min-w-0 flex-1 text-label font-semibold text-foreground">{question()}</Text>
            </View>
            <Button
              label="查看终端"
              variant="ghost"
              size="sm"
              onPress={() => switchHerdrViewMode("terminal")}
              testID="herdr-prompt-open-terminal"
            />
          </View>
          <If when={Boolean(detailText())}>
            <View selectable class="rounded-control bg-secondary/50 px-2.5 py-1.5">
              <Text class="text-caption leading-relaxed text-muted-foreground">{detailText()}</Text>
            </View>
          </If>
          <View class="gap-1">
            <Each of={props.prompt.options} key={(o, idx) => `${idx}-${o.label}`}>
              {(opt, idx) => (
                <Pressable
                  disabled={herdrAnswering()}
                  onPress={() => void answerHerdrPrompt({ option: opt().number ?? idx() + 1 })}
                  testID={`herdr-prompt-multi-opt-${idx() + 1}`}
                  class={`flex-row items-center gap-2 rounded-control border px-2.5 py-2 ${
                    opt().selected
                      ? "border-accent bg-secondary/80"
                      : "border-edge bg-background hover:bg-secondary/50"
                  }`}
                >
                  <View
                    class={`size-4 items-center justify-center rounded-[4px] border ${
                      opt().selected ? "border-accent bg-accent" : "border-edge bg-card"
                    }`}
                  >
                    <If when={Boolean(opt().selected)}>
                      <Icon name="check" size={11} color={token("background")} strokeWidth={2.4} />
                    </If>
                  </View>
                  <Text class="text-[11px] font-medium text-faint-foreground">{`${idx() + 1}.`}</Text>
                  <View class="min-w-0 flex-1">
                    <Text class="text-caption font-medium text-foreground">{opt().label}</Text>
                    <If when={Boolean(opt().detail)}>
                      <Text class="text-[11px] text-muted-foreground">{opt().detail!}</Text>
                    </If>
                  </View>
                </Pressable>
              )}
            </Each>
          </View>
          <View class="flex-row items-center justify-between gap-2 pt-0.5">
            <View class="h-8 min-w-0 flex-1 flex-row items-center rounded-field border border-edge bg-background px-2.5">
              <Input
                value={otherText()}
                onChange={({ value }) => otherText.set(value)}
                onSubmit={() => {
                  const t = otherText().trim();
                  if (t) {
                    otherText.set("");
                    void answerHerdrPrompt({ text: t, submit: true });
                  }
                }}
                placeholder="或输入自定义答复…"
                accessibilityLabel="自定义答复"
                class="h-7 min-w-0 flex-1 text-caption text-foreground placeholder:text-faint-foreground"
              />
            </View>
            <Button
              label={herdrAnswering() ? "提交中…" : "确认提交"}
              size="sm"
              disabled={herdrAnswering()}
              onPress={() => void answerHerdrPrompt({ submit: true })}
              testID="herdr-prompt-multi-submit"
            />
          </View>
        </View>
      </View>
    );
  }

  return (
    <View testID="herdr-prompt-banner" class="w-full max-w-[780px] self-center px-6 pb-2">
      <View class="gap-1.5">
        <View class="flex-row items-center justify-between px-1">
          <Text testID="herdr-prompt-shortcut-hint" class="text-[11px] text-faint-foreground">
            {guardActive() ? "防误触保护中…" : "可按数字键 1–9 快速作答"}
          </Text>
          <View class="flex-row items-center gap-2">
            <If when={longDetail()}>
              <Pressable
                onPress={() => detailExpanded.set(!detailExpanded())}
                class="rounded-control px-1.5 py-0.5 hover:bg-secondary"
              >
                <Text class="text-[11px] text-muted-foreground">
                  {detailExpanded() ? "收起详情" : "展开详情"}
                </Text>
              </Pressable>
            </If>
            <If when={Boolean(detailText())}>
              <Pressable
                onPress={copyDetail}
                accessibilityLabel="复制详情"
                class="rounded-control px-1.5 py-0.5 hover:bg-secondary"
              >
                <Text class="text-[11px] text-muted-foreground">复制详情</Text>
              </Pressable>
            </If>
            <Pressable
              onPress={() => switchHerdrViewMode("terminal")}
              testID="herdr-prompt-open-terminal"
              class="rounded-control px-1.5 py-0.5 hover:bg-secondary"
            >
              <Text class="text-[11px] text-muted-foreground">查看终端</Text>
            </Pressable>
          </View>
        </View>
        <ChoiceCard
          question={question()}
          {...(detailText()
            ? {
                detail:
                  longDetail() && !detailExpanded()
                    ? `${detailText().slice(0, 180)}…`
                    : detailText(),
              }
            : {})}
          options={options()}
          pending={herdrAnswering()}
          allowOther
          onChoose={handleChoose}
          label="Herdr 确认项"
          testID="herdr-prompt-card"
        />
      </View>
    </View>
  );
}

/**
 * Priority-ordered health & working status bar stack above HerdrComposer (P0-8):
 * Priority: disconnected > usage_limit > scheduled_resume > prompt > working.
 */
export function HerdrStatusBarStack(props: {
  pane: () => HerdrPaneInfo | undefined;
  readOnly: () => boolean;
  isWorking: () => boolean;
  agentName: () => string;
  activeStepLabel: () => string;
}) {
  const elapsedSec = signal(0);

  effect(() => {
    const working = props.isWorking();
    const pid = props.pane()?.pane_id ?? "";
    if (!working || !pid) {
      elapsedSec.set(0);
      return;
    }
    const start = Date.now();
    elapsedSec.set(0);
    const timer = setInterval(() => {
      elapsedSec.set(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    }, 1000);
    cleanup(() => clearInterval(timer));
  });

  const pane = () => props.pane();
  const paneId = () => pane()?.pane_id ?? "";
  const disconnected = () => (!props.readOnly() ? pane()?.disconnected : undefined);
  const usageLimit = () => (!props.readOnly() ? pane()?.usage_limit : undefined);
  const scheduledResume = () => (!props.readOnly() ? pane()?.scheduled_resume : undefined);
  const prompt = () => (!props.readOnly() ? herdrPrompt() : null);

  const activeKind = computed<"disconnected" | "usage_limit" | "scheduled_resume" | "prompt" | "working" | "none">(() => {
    if (props.readOnly()) return "none";
    if (disconnected()) return "disconnected";
    if (scheduledResume()) return "scheduled_resume";
    if (usageLimit()) return "usage_limit";
    if (prompt()) return "prompt";
    if (props.isWorking()) return "working";
    return "none";
  });

  const resuming = computed(() => Boolean(paneId() && herdrResumingPaneId() === paneId()));
  const stopping = computed(() => Boolean(paneId() && herdrStoppingPaneId() === paneId()));

  const handleScheduleAtReset = () => {
    const pid = paneId();
    const limit = usageLimit();
    if (!pid || !limit) return;
    const sendAt = limit.reset_at && limit.reset_at > Date.now() ? limit.reset_at : Date.now() + 15 * 60_000;
    void scheduleHerdrResume(pid, sendAt, "Continue", "usage_limit");
  };

  return (
    <>
      <If when={activeKind() === "disconnected"}>
        <View class="w-full max-w-[780px] self-center px-6 pb-2">
          <View
            testID="herdr-health-disconnected"
            class="gap-2 rounded-row border border-feedback-error/40 bg-feedback-error/10 px-3.5 py-2.5"
          >
            <View class="flex-row items-center justify-between gap-2">
              <View class="min-w-0 flex-1 flex-row items-center gap-2">
                <Icon name="activity" size={14} color={token("feedback-error")} strokeWidth={1.9} />
                <View class="min-w-0 flex-1">
                  <Text class="text-caption font-semibold text-foreground">
                    {`${props.agentName()} 会话已断开连接`}
                  </Text>
                  <Text class="line-clamp-2 text-[11.5px] text-muted-foreground">
                    {disconnected()?.reason || disconnected()?.command || "Agent 已退出到裸 Shell，可一键恢复并继续"}
                  </Text>
                </View>
              </View>
              <View class="shrink-0 flex-row items-center gap-1.5">
                <Button
                  label={resuming() ? "恢复中…" : "仅重连"}
                  size="sm"
                  variant="secondary"
                  disabled={resuming()}
                  onPress={() => void resumeHerdrNow(paneId(), undefined, false)}
                  testID="herdr-health-resume-only"
                />
                <Button
                  label={resuming() ? "恢复中…" : "恢复并继续"}
                  size="sm"
                  disabled={resuming()}
                  onPress={() => void resumeHerdrNow(paneId(), "继续", true)}
                  testID="herdr-health-resume-send"
                />
              </View>
            </View>
          </View>
        </View>
      </If>

      <If when={activeKind() === "usage_limit"}>
        <View class="w-full max-w-[780px] self-center px-6 pb-2">
          <View
            testID="herdr-health-usage-limit"
            class="flex-row items-center justify-between gap-3 rounded-row border border-feedback-warning/40 bg-feedback-warning/10 px-3.5 py-2.5"
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <Icon name="clock" size={14} color={token("feedback-warning")} strokeWidth={1.9} />
              <View class="min-w-0 flex-1">
                <Text class="text-caption font-semibold text-foreground">
                  {`已触发额度上限${usageLimit()?.window_kind ? ` (${usageLimit()!.window_kind})` : ""}`}
                </Text>
                <Text class="line-clamp-2 text-[11.5px] text-muted-foreground">
                  {`${usageLimit()?.message ?? ""}${usageLimit()?.reset_text || usageLimit()?.reset_at ? ` · 预计 ${formatResetTimeLabel(usageLimit()?.reset_at, usageLimit()?.reset_text)} 重置` : ""}`}
                </Text>
              </View>
            </View>
            <View class="shrink-0 flex-row items-center gap-1.5">
              <Button
                label="立即重试"
                size="sm"
                variant="secondary"
                disabled={resuming()}
                onPress={() => void resumeHerdrNow(paneId(), "Continue", true)}
                testID="herdr-limit-retry-now"
              />
              <Button
                label="到期自动续跑"
                size="sm"
                disabled={resuming()}
                onPress={handleScheduleAtReset}
                testID="herdr-limit-schedule-resume"
              />
            </View>
          </View>
        </View>
      </If>

      <If when={activeKind() === "scheduled_resume"}>
        <View class="w-full max-w-[780px] self-center px-6 pb-2">
          <View
            testID="herdr-health-scheduled-resume"
            class="flex-row items-center justify-between gap-3 rounded-row border border-edge bg-secondary/70 px-3.5 py-2"
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <Icon name="clock" size={13} color={token("feedback-info")} strokeWidth={1.8} />
              <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-foreground">
                {`已预约于 ${formatResetTimeLabel(scheduledResume()?.send_at)} 自动继续`}
              </Text>
            </View>
            <View class="shrink-0 flex-row items-center gap-1.5">
              <Button
                label="立即继续"
                size="sm"
                variant="secondary"
                disabled={resuming()}
                onPress={() => void resumeHerdrNow(paneId(), scheduledResume()?.text || "Continue", true)}
                testID="herdr-scheduled-resume-now"
              />
              <Button
                label="取消预约"
                size="sm"
                variant="ghost"
                onPress={() => void cancelHerdrResume(paneId())}
                testID="herdr-scheduled-resume-cancel"
              />
            </View>
          </View>
        </View>
      </If>

      <If when={activeKind() === "prompt"}>
        {() => <HerdrPromptBanner prompt={prompt()!} />}
      </If>

      <If when={activeKind() === "working"}>
        <View class="w-full max-w-[780px] self-center px-6 pb-1.5">
          <View
            testID="herdr-working-bar"
            class="flex-row items-center justify-between gap-2.5 rounded-full border border-edge bg-card px-3.5 py-1.5 shadow-float"
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <View class="size-2 shrink-0 rounded-full bg-online" />
              <Text class="min-w-0 flex-1 line-clamp-1 text-caption font-medium text-foreground">
                {stopping()
                  ? "正在发送停止信号…"
                  : props.activeStepLabel() || `${props.agentName()} 正在处理…`}
              </Text>
            </View>
            <View class="shrink-0 flex-row items-center gap-2">
              <Text testID="herdr-working-elapsed" class="text-[11px] text-faint-foreground">
                {formatElapsedDuration(Math.max(1, elapsedSec()))}
              </Text>
              <Pressable
                disabled={stopping()}
                onPress={() => void interruptHerdrPane()}
                accessibilityLabel="停止当前任务"
                testID="herdr-working-stop"
                class="flex-row items-center gap-1 rounded-full bg-secondary px-2 py-0.5 hover:bg-chip"
              >
                <Icon name="stop" size={10} color={token("foreground")} />
                <Text class="text-[11px] font-medium text-foreground">
                  {stopping() ? "停止中" : "停止"}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </If>
    </>
  );
}
