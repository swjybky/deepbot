import { signal } from "nsh";
import { errorMessage } from "../../../../packages/agent/src/wire-values";
import { dismissFeedback, notify } from "./feedback";
import { openEmbeddedHerdrTerminal } from "./herdr";
import { runtime, type Assignment, type Work } from "./runtime";
import { closeModal, setAppSurface } from "./ui";

export type HerdrWorkOpenState =
  | { kind: "hidden" }
  | { kind: "ready"; terminal: string }
  | { kind: "opening"; terminal: string }
  | { kind: "unbound"; reason: string }
  | { kind: "unavailable"; reason: string }
  | { kind: "failed"; terminal: string; reason: string };

type FailedAttempt = { assignmentId: string; terminal: string; reason: string };

const openingWorks = signal(new Set<string>());
const failedAttempts = signal(new Map<string, FailedAttempt>());

function workAssignment(work: Work): Assignment | undefined {
  if (!work.assignmentId) return undefined;
  return runtime().assignments.find(assignment => assignment.id === work.assignmentId && assignment.workId === work.id);
}

export function isHerdrAssignee(assignee: string | undefined): boolean {
  if (!assignee) return false;
  if (assignee === "herdr" || assignee.startsWith("herdr:")) return true;
  const connector = runtime().connectors.find(connector => connector.id === assignee);
  return connector?.herdr !== undefined;
}

export function herdrWorkOpenState(work: Work): HerdrWorkOpenState {
  const assignment = workAssignment(work);
  if (!assignment || !isHerdrAssignee(assignment.assignee)) return { kind: "hidden" };
  const ref = assignment.sessionRef;
  const terminal = ref?.conversationId;
  if (work.state !== "open" && !terminal) return { kind: "hidden" };
  if (openingWorks().has(work.id)) return { kind: "opening", terminal: terminal ?? "" };

  const connector = runtime().connectors.find(item => item.id === assignment.assignee);
  if (connector && !connector.available) {
    return { kind: "unavailable", reason: connector.reason || "Herdr 当前不可用" };
  }

  if (!terminal) {
    return {
      kind: "unbound",
      reason: assignment.state === "pending" ? "正在启动，尚未绑定 Herdr 终端" : "尚未绑定 Herdr 终端",
    };
  }
  if (ref.assignee !== assignment.assignee) {
    return { kind: "unavailable", reason: "Herdr 终端信息与当前派工不一致" };
  }

  const failed = failedAttempts().get(work.id);
  if (failed && failed.assignmentId === assignment.id && failed.terminal === terminal) {
    return { kind: "failed", terminal, reason: failed.reason };
  }
  return { kind: "ready", terminal };
}

function setFailedAttempt(workId: string, attempt?: FailedAttempt) {
  const workIds = new Set(runtime().works.map(work => work.id));
  const next = new Map([...failedAttempts()].filter(([key]) => workIds.has(key)));
  if (attempt && workIds.has(workId)) next.set(workId, attempt);
  else next.delete(workId);
  failedAttempts.set(next);
}

export async function openWorkHerdr(workId: string): Promise<void> {
  if (openingWorks().has(workId)) return;
  const work = runtime().works.find(item => item.id === workId);
  if (!work) return;
  const state = herdrWorkOpenState(work);
  if (state.kind === "hidden" || state.kind === "opening") return;
  const feedbackId = `work-herdr-open:${workId}`;
  if (state.kind === "unbound" || state.kind === "unavailable") {
    notify("error", state.reason, feedbackId);
    return;
  }

  const assignment = workAssignment(work);
  const assignmentId = assignment?.id ?? "";
  const spaceId = work.herdrLaunch?.space?.trim() || assignment?.brief.herdrSpace?.trim() || undefined;
  const spaceName = work.herdrLaunch?.spaceName?.trim() || undefined;
  const terminal = state.terminal;
  setFailedAttempt(workId);
  const next = new Set(openingWorks());
  next.add(workId);
  openingWorks.set(next);
  try {
    await openEmbeddedHerdrTerminal(terminal, {
      cwd: work.cwd,
      label: work.title,
      ...(spaceId ? { spaceId } : {}),
      ...(spaceName ? { spaceName } : {}),
    });
    dismissFeedback(feedbackId);
    closeModal();
    setAppSurface("herdr");
  } catch (error) {
    const reason = errorMessage(error);
    setFailedAttempt(workId, { assignmentId, terminal, reason });
    notify("error", reason, feedbackId);
  } finally {
    const after = new Set(openingWorks());
    after.delete(workId);
    openingWorks.set(after);
  }
}
