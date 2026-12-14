export type QuestionOptionLike = {
  readonly label: string;
  readonly value: string;
  readonly description?: string | undefined;
};

export type QuestionLike = {
  readonly id: string;
  readonly options: readonly QuestionOptionLike[];
  readonly initialAnswer?: string | undefined;
  readonly required?: boolean | undefined;
};

export type AnswersLike = Readonly<Record<string, readonly string[]>>;

export type AttentionSourceLike = {
  readonly state: string;
  readonly kind?: string | undefined;
  readonly answeredVia?: { readonly kind: string } | undefined;
};

export type DisambiguatedOption = {
  label: string;
  rawLabel: string;
  value: string;
  description?: string;
};

export function disambiguatedOptions(question: QuestionLike): DisambiguatedOption[] {
  return question.options.map((option, index, all) => ({
    label: all.some((other, otherIndex) => otherIndex !== index && other.label === option.label)
      ? `${option.label}（${index + 1}）`
      : option.label,
    rawLabel: option.label,
    value: option.value,
    ...(option.description ? { description: option.description } : {}),
  }));
}

export function questionSelectedValues(question: QuestionLike, draft: AnswersLike): string[] {
  return Object.hasOwn(draft, question.id)
    ? [...draft[question.id]!]
    : question.initialAnswer
      ? [question.initialAnswer]
      : [];
}

export function isQuestionFormValid(questions: readonly QuestionLike[], draft: AnswersLike): boolean {
  return questions.every((question) => question.required === false || questionSelectedValues(question, draft).length > 0);
}

export function formatQuestionSelectionSummary(
  questions: readonly QuestionLike[],
  answers: AnswersLike,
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

export function attentionSourceNote(attention: AttentionSourceLike): string | undefined {
  if (attention.state !== "resolved") return undefined;
  if (attention.answeredVia?.kind === "bot") {
    return attention.kind === "approval" ? "由 Bot 自主代审" : "由 Bot 按你的消息代选";
  }
  if (attention.answeredVia?.kind === "bot_policy") {
    return "由 Bot 按安全策略代审";
  }
  return undefined;
}
