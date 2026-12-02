import type { Attention, Message, RemoteAnswers, RemoteQuestion } from "../../../packages/agent/src/protocol.ts";

export type Line = {
  id: string;
  mine: boolean;
  authorName?: string;
  kind: Message["kind"];
  text: string;
  time: number;
  images?: Message["images"];
  files?: Message["files"];
  replyTo?: string;
  replyText?: string;
  attentionId?: string;
  workId?: string;
  workTitle?: string;
};

export type MobileTimelineItem = {
  id: string;
  time: number;
  line?: Line;
  attention?: Attention;
};

export type DisambiguatedOption = {
  label: string;
  rawLabel: string;
  value: string;
  description?: string;
};

export function mergeAttentions(current: readonly Attention[], next: readonly Attention[]): Attention[] {
  const byId = new Map<string, Attention>();
  for (const item of current) byId.set(item.id, item);
  for (const item of next) byId.set(item.id, item);
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
}

export function buildMobileTimeline(
  lines: readonly Line[],
  attentions: readonly Attention[],
): MobileTimelineItem[] {
  const byId = new Map(attentions.map((a) => [a.id, a]));
  const placed = new Set<string>();
  const items: MobileTimelineItem[] = [];
  for (const entry of lines) {
    if (entry.kind === "ask" && entry.attentionId) {
      const attention = byId.get(entry.attentionId);
      if (attention) {
        if (!placed.has(attention.id)) {
          placed.add(attention.id);
          items.push({ id: `attention:${attention.id}`, time: entry.time, attention });
        }
        continue;
      }
    }
    items.push({ id: `message:${entry.id}`, time: entry.time, line: entry });
  }
  for (const attention of attentions) {
    if (placed.has(attention.id) || attention.state !== "open") continue;
    placed.add(attention.id);
    items.push({ id: `attention:${attention.id}`, time: attention.createdAt, attention });
  }
  return items.sort((a, b) => a.time - b.time);
}

export function disambiguatedOptions(question: RemoteQuestion): DisambiguatedOption[] {
  return question.options.map((option, index, all) => ({
    label: all.some((other, otherIndex) => otherIndex !== index && other.label === option.label)
      ? `${option.label}（${index + 1}）`
      : option.label,
    rawLabel: option.label,
    value: option.value,
    ...(option.description ? { description: option.description } : {}),
  }));
}

export function isQuestionFormValid(questions: readonly RemoteQuestion[], draft: RemoteAnswers): boolean {
  return questions.every((question) => {
    const selected = Object.hasOwn(draft, question.id)
      ? draft[question.id]!
      : question.initialAnswer
        ? [question.initialAnswer]
        : [];
    return question.required === false || selected.length > 0;
  });
}

export function formatQuestionSelectionSummary(
  questions: readonly RemoteQuestion[],
  answers: RemoteAnswers,
): string {
  return (
    questions
      .flatMap((question) =>
        (answers[question.id] ?? []).map(
          (answer) => question.options.find((option) => option.value === answer)?.label ?? answer,
        ),
      )
      .join(" / ") || "已提交答复"
  );
}

export function attentionSourceNote(attention: Attention): string | undefined {
  if (attention.state === "resolved" && attention.answeredVia?.kind === "bot") {
    return "由 Bot 按你的消息代选";
  }
  return undefined;
}
