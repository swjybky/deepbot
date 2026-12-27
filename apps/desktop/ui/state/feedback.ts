import { signal } from "nsh";
import { ToastManager, type ToastEntry } from "nsh/base";

export type FeedbackLevel = "success" | "info" | "warning" | "error";
export type FeedbackAction = { label: string; onPress: () => void; testID?: string };
export type Feedback = { level: FeedbackLevel; message: string };
export const feedbackDurationMs: Record<FeedbackLevel, number> = {
  success: 1800,
  info: 2000,
  warning: 3000,
  error: 4000,
};
const manager = new ToastManager();
const actions = new Map<string, FeedbackAction>();
export const feedbackEntries = signal<ToastEntry[]>([]);
let clock: ReturnType<typeof setInterval> | undefined;
let sequence = 0;
let paused = false;
const refresh = () => {
  const visible = manager.visible(3);
  feedbackEntries.set(visible);
  if (manager.isEmpty()) actions.clear();
};

export function feedbackActionFor(id: string): FeedbackAction | undefined {
  return actions.get(id);
}

/** Shared result channel. Pushing a replacement starts a new lifetime for its ID. */
export function notify(
  level: FeedbackLevel,
  message: string,
  id = `feedback-${++sequence}`,
  options?: { action?: FeedbackAction },
) {
  if (options?.action) actions.set(id, options.action);
  else actions.delete(id);
  manager.push(id, { level, message }, { timeout: feedbackDurationMs[level] });
  refresh();
  if (clock === undefined) clock = setInterval(() => {
    if (manager.advance(paused).changed) refresh();
    if (manager.isEmpty()) { clearInterval(clock); clock = undefined; }
  }, 50);
}
export function dismissFeedback(id: string) { actions.delete(id); manager.dismiss(id); refresh(); }
export function pauseFeedback(value: boolean) { paused = value; }
