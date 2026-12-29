import type { Assignment, Attention, ConnectorStatus, Work } from "../../state/runtime";
import { findHerdrAgentInfo, isHerdrRuleAssignee } from "./herdr-rule-model";

export type WorkStatusTone = "running" | "warn" | "success" | "danger" | "neutral";

export type WorkStatusBadge = {
  label: string;
  tone: WorkStatusTone;
  pulsing: boolean;
};

export type EndedWorkFilter = "all" | "done" | "stopped";

export type ActivityWorksPartition = {
  attention: Work[];
  inProgress: Work[];
  ended: Work[];
};

export type WorkCardPresentation = {
  title: string;
  summary: string;
  assigneeLabel: string;
  folderLabel: string;
  timeLabel: string;
  badge: WorkStatusBadge;
};

const VALID_EPOCH_MS = 1_000_000_000_000;

function singleLine(text?: string): string {
  return text ? text.replace(/\s+/g, " ").trim() : "";
}

function shortFolderName(path?: string): string {
  const cleaned = (path ?? "").trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

export function openAttentionByWork(attentions: readonly Attention[]): ReadonlyMap<string, Attention> {
  const map = new Map<string, Attention>();
  for (const item of attentions) {
    if (item.state !== "open" || !item.workId) continue;
    const prev = map.get(item.workId);
    if (!prev || item.kind === "approval" || item.kind === "rule") {
      map.set(item.workId, item);
    }
  }
  return map;
}

export function workNeedsAttention(work: Work, attention?: Attention): boolean {
  if (work.state === "ended") return false;
  if (attention) return true;
  return work.phase === "waiting" || work.phase === "review" || work.phase === "failed";
}

export function partitionActivityWorks(
  works: readonly Work[],
  attentionsByWork: ReadonlyMap<string, Attention>,
): ActivityWorksPartition {
  const attention: Work[] = [];
  const inProgress: Work[] = [];
  const ended: Work[] = [];
  for (const work of works) {
    if (work.state === "ended") {
      ended.push(work);
    } else if (workNeedsAttention(work, attentionsByWork.get(work.id))) {
      attention.push(work);
    } else {
      inProgress.push(work);
    }
  }
  ended.sort((a, b) => b.updatedAt - a.updatedAt);
  return { attention, inProgress, ended };
}

export function filterEndedWorks(works: readonly Work[], filter: EndedWorkFilter): Work[] {
  if (filter === "done") return works.filter((w) => w.phase === "done");
  if (filter === "stopped") return works.filter((w) => w.phase !== "done");
  return [...works];
}

export function resolveWorkStatusBadge(work: Work, attention?: Attention): WorkStatusBadge {
  if (work.state === "ended") {
    if (work.phase === "done") return { label: "已完成", tone: "success", pulsing: false };
    if (work.phase === "failed") return { label: "已失败", tone: "danger", pulsing: false };
    return { label: "已停止", tone: "neutral", pulsing: false };
  }
  if (work.phase === "failed") return { label: "已失败", tone: "danger", pulsing: false };
  if (attention && work.phase !== "review") {
    const label = attention.kind === "approval" || attention.kind === "rule" ? "待审批" : "等待确认";
    return { label, tone: "warn", pulsing: work.phase === "running" };
  }
  if (work.phase === "waiting") return { label: "等待确认", tone: "warn", pulsing: false };
  if (work.phase === "review") return { label: "待检查", tone: "warn", pulsing: false };
  if (work.phase === "running") return { label: "进行中", tone: "running", pulsing: true };
  return { label: "排队中", tone: "neutral", pulsing: false };
}

export function formatWorkAssigneeChip(
  work: Work,
  assignment: Assignment | undefined,
  connectors: readonly ConnectorStatus[],
): string {
  const assignee = assignment?.assignee ?? work.herdrLaunch?.assignee;
  if (!assignee) return "等待派工";
  if (assignee === "self") return "Bot 自己";
  const connector = connectors.find((c) => c.id === assignee);
  const baseName = connector?.name ?? assignee;
  if (isHerdrRuleAssignee(assignee)) {
    const agentId = work.herdrLaunch?.agent ?? assignment?.brief.herdrAgent;
    const agentInfo = findHerdrAgentInfo(connector, agentId);
    const agentLabel = agentInfo?.name ?? agentId?.trim();
    return agentLabel ? `${baseName} · ${agentLabel}` : baseName;
  }
  return baseName;
}

export function formatWorkRelativeTime(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp < VALID_EPOCH_MS) return "";
  const diffMs = Math.max(0, now - timestamp);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;

  const date = new Date(timestamp);
  const current = new Date(now);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;

  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate();
  if (sameDay) return `今天 ${hm}`;

  const yesterday = new Date(current.getFullYear(), current.getMonth(), current.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) return `昨天 ${hm}`;

  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hm}`;
}

export function presentWorkCard(
  work: Work,
  options: {
    assignment?: Assignment | undefined;
    attention?: Attention | undefined;
    connectors: readonly ConnectorStatus[];
    now?: number;
  },
): WorkCardPresentation {
  const title = work.title.trim() || singleLine(work.goal) || "未命名事项";
  const progress = singleLine(work.progress);
  const goal = singleLine(work.goal);
  const summary = progress || (goal && goal !== title ? goal : "");
  const rawFolder = options.assignment?.sessionRef?.remoteCwd?.trim() || work.cwd.trim();
  return {
    title,
    summary,
    assigneeLabel: formatWorkAssigneeChip(work, options.assignment, options.connectors),
    folderLabel: shortFolderName(rawFolder),
    timeLabel: formatWorkRelativeTime(work.updatedAt, options.now),
    badge: resolveWorkStatusBadge(work, options.attention),
  };
}
