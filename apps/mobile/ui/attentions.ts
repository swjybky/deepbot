import type { Attention, Message, MessageWorkRole } from "../../../packages/agent/src/protocol.ts";
export {
  attentionSourceNote,
  disambiguatedOptions,
  formatQuestionSelectionSummary,
  isQuestionFormValid,
  type DisambiguatedOption,
} from "../../../packages/agent/src/shared/attention-form.ts";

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
  workRole?: MessageWorkRole;
};

export type MobileTimelineItem = {
  id: string;
  time: number;
  line?: Line;
  attention?: Attention;
};

export function mergeAttentions(current: readonly Attention[], next: readonly Attention[]): Attention[] {
  const byId = new Map<string, Attention>();
  for (const item of current) byId.set(item.id, item);
  for (const item of next) byId.set(item.id, item);
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
}

let prevTimelineById = new Map<string, MobileTimelineItem>();

export function buildMobileTimeline(
  lines: readonly Line[],
  attentions: readonly Attention[],
  previous?: readonly MobileTimelineItem[],
): MobileTimelineItem[] {
  const reuse = previous ? new Map(previous.map(item => [item.id, item])) : prevTimelineById;
  const byId = new Map(attentions.map((a) => [a.id, a]));
  const placed = new Set<string>();
  const items: MobileTimelineItem[] = [];
  const nextById = new Map<string, MobileTimelineItem>();
  for (const entry of lines) {
    if (entry.kind === "ask" && entry.attentionId) {
      const attention = byId.get(entry.attentionId);
      if (attention) {
        if (!placed.has(attention.id)) {
          placed.add(attention.id);
          const id = `attention:${attention.id}`;
          const old = reuse.get(id);
          const item = old && old.time === entry.time && old.attention === attention && old.line === undefined
            ? old : { id, time: entry.time, attention };
          items.push(item);
          nextById.set(id, item);
        }
        continue;
      }
    }
    const id = `message:${entry.id}`;
    const old = reuse.get(id);
    const item = old && old.time === entry.time && old.line === entry && old.attention === undefined
      ? old : { id, time: entry.time, line: entry };
    items.push(item);
    nextById.set(id, item);
  }
  for (const attention of attentions) {
    if (placed.has(attention.id) || attention.state !== "open") continue;
    placed.add(attention.id);
    const id = `attention:${attention.id}`;
    const old = reuse.get(id);
    const item = old && old.time === attention.createdAt && old.attention === attention && old.line === undefined
      ? old : { id, time: attention.createdAt, attention };
    items.push(item);
    nextById.set(id, item);
  }
  items.sort((a, b) => a.time - b.time);
  if (!previous) prevTimelineById = nextById;
  return items;
}
