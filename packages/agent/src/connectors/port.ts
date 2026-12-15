import type { Brief, BriefArtifact, ConnectorStatus, DispatchCapabilities, RemoteAnswers, Report, SessionRef, T3ThreadProgress, WorkInputDelivery } from "../protocol.ts";
import { isArray, isRecord } from "../wire-values.ts";

export type HerdrPermissionDecision = "approve" | "reject" | "select";
export type HerdrPermissionInput = {
  decision: HerdrPermissionDecision;
  option?: string;
  options?: string[];
  keys?: string[];
  text?: string;
  reason: string;
};
export type HerdrPermissionResponse =
  | { ok: true; status: "submitted"; terminal: string; actionSummary: string; screenAfter?: string }
  | { ok: false; status: "not_blocked" | "unsupported" | "ended" | "failed"; error: string };

export type DispatchInput = { inputId: string; text: string; delivery?: WorkInputDelivery };
export type DispatchSendResult = { degradedNotice?: string };

/** Retrying this input could deliver it twice. The connector supplies the user-visible reason. */
export class DispatchInputUnconfirmed extends Error {}

/**
 * Who can take dispatched work: the Bot's own background worker ("self"), or a dispatch connector
 * (the built-in T3 over MCP, user ACP agents). `events` is a finite batch; persist its last report id as the next cursor.
 */
export interface DispatchPort {
  readonly id: string;
  readonly name: string;
  capabilities(): DispatchCapabilities;
  available(): Promise<{ available: boolean; reason?: string }>;
  start(input: { assignmentId: string; brief: Brief }): Promise<SessionRef>;
  send(session: SessionRef, input: DispatchInput): Promise<void | DispatchSendResult>;
  cancel(session: SessionRef, reason: string): Promise<void>;
  reattach(session: SessionRef): Promise<"alive" | "lost">;
  events(session: SessionRef, cursor?: string): AsyncIterable<Report>;
  /** Current remote state, never inferred from historical completion reports. */
  isSettled?(session: SessionRef): Promise<boolean>;
  /** Best-effort live progress snapshot for remote executors (e.g. T3 Code threads). */
  inspectProgress?(session: SessionRef): Promise<T3ThreadProgress | undefined>;
  respondPermission?(session: SessionRef, reportId: string, approved: boolean): Promise<void>;
  respondRequest?(session: SessionRef, reportId: string, input: { inputId: string; value: string; answers?: RemoteAnswers }): Promise<{ value: string; resolvedBy?: "self" | "t3" | "opencode" } | { error: string }>;
  respondHerdrPermission?(session: SessionRef, input: HerdrPermissionInput): Promise<HerdrPermissionResponse>;
}

/** A tool a connector offers to code mode scripts. */
export type ConnectorTool = { name: string; description: string; inputSchema: object };

/** A connector every Bot shares. */
export interface Connector {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  status(): Promise<ConnectorStatus>;
  /** Tools for code mode. */
  tools?(): Promise<ConnectorTool[]>;
  callTool?(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  /** Present when work can be dispatched to it. */
  readonly dispatch?: DispatchPort;
  close?(): Promise<void>;
}

const T3_READY_PLACEHOLDER = /^T3 Code 运行 .+ 的完成汇报；尚需 Bot 验收$/;

/** Whether text is the synthetic placeholder attached to T3 completion reports rather than a real artifact. */
export function isT3ReadyPlaceholderText(text: string): boolean {
  return T3_READY_PLACEHOLDER.test(text.trim());
}

function formatArtifactLine(artifact: { path?: unknown; url?: unknown; text?: unknown }): string | undefined {
  const path = typeof artifact.path === "string" ? artifact.path.trim() : "";
  if (path) return `- ${path}`;
  const url = typeof artifact.url === "string" ? artifact.url.trim() : "";
  if (url) return `- ${url}`;
  const text = typeof artifact.text === "string" ? artifact.text.trim() : "";
  if (text && !isT3ReadyPlaceholderText(text)) return `- ${text}`;
  return undefined;
}

function legacyContextParts(rawContext: string): { background?: string; artifacts: BriefArtifact[] } {
  const trimmed = rawContext.trim();
  if (!trimmed) return { artifacts: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { background: trimmed, artifacts: [] };
  }
  if (!isRecord(parsed)) return { background: trimmed, artifacts: [] };
  const background = typeof parsed.background === "string" && parsed.background.trim()
    ? parsed.background.trim()
    : undefined;
  const artifacts: BriefArtifact[] = [];
  if (isRecord(parsed.handoff) && isArray(parsed.handoff.artifacts)) {
    for (const item of parsed.handoff.artifacts) {
      if (!isRecord(item) || item.fromReport === true) continue;
      const name = typeof item.name === "string" ? item.name : "";
      const path = typeof item.path === "string" ? item.path : undefined;
      const url = typeof item.url === "string" ? item.url : undefined;
      const text = typeof item.text === "string" ? item.text : undefined;
      if (!path && text && isT3ReadyPlaceholderText(text)) continue;
      if (path || url || text?.trim()) {
        artifacts.push({
          name,
          ...(path ? { path } : {}),
          ...(url ? { url } : {}),
          ...(text ? { text } : {}),
        });
      }
    }
  }
  return { ...(background ? { background } : {}), artifacts };
}

export function formatDispatchFiles(text: string, paths: readonly string[] = []) {
  return paths.length ? `${text}\n\n附件路径：\n${paths.map(path => `- ${path}`).join("\n")}` : text;
}

/** Format the concise dispatch body shared by all executors (new, reopen, and handoff). */
export function formatDispatchBrief(brief: Brief): string {
  const sections: string[] = [];
  const botName = brief.botName.trim();
  if (botName) sections.push(`Bot：${botName}`);

  if (brief.dispatch?.kind === "reopen") {
    const goal = brief.dispatch.goal.trim() || brief.goal.trim();
    if (goal) sections.push(`目标：${goal}`);
    const latestArtifact = (brief.dispatch.artifacts ?? [])
      .map(formatArtifactLine)
      .filter((line): line is string => Boolean(line))
      .at(-1);
    if (latestArtifact) {
      sections.push(`上一次产物：\n${latestArtifact}`);
    }
    return formatDispatchFiles(sections.join("\n\n"), brief.filePaths);
  }

  const goal = brief.goal.trim();
  if (goal) sections.push(`目标：${goal}`);

  const criteria = brief.criteria.map((value) => value.trim()).filter(Boolean);
  if (criteria.length) {
    sections.push(`验收标准：\n${criteria.map((value) => `- ${value}`).join("\n")}`);
  }

  const rawScope = brief.dispatch
    ? (brief.dispatch.scope?.trim() ?? "")
    : (brief.scope.trim() && brief.scope.trim() !== brief.cwd.trim() ? brief.scope.trim() : "");
  if (rawScope) sections.push(`范围：${rawScope}`);

  const legacy = brief.dispatch ? undefined : legacyContextParts(brief.context);
  const context = brief.dispatch ? (brief.dispatch.context?.trim() ?? "") : (legacy?.background ?? "");
  if (context) sections.push(`背景：${context}`);

  const rawArtifacts = brief.dispatch?.kind === "handoff"
    ? (brief.dispatch.artifacts ?? [])
    : (legacy?.artifacts ?? []);
  const artifactLines = rawArtifacts
    .map(formatArtifactLine)
    .filter((line): line is string => Boolean(line));
  if (artifactLines.length) {
    sections.push(`上一次产物：\n${artifactLines.join("\n")}`);
  }

  return formatDispatchFiles(sections.join("\n\n"), brief.filePaths);
}

export function briefText(_assignmentId: string, brief: Brief): string {
  return formatDispatchBrief(brief);
}
