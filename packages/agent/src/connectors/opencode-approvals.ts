import {
  DEFAULT_BOT_APPROVAL_POLICY,
  evaluateApprovalPolicy,
  type ActiveApprovalContext,
  type ProposalFileChange,
  type UnifiedPermissionProposal,
} from "../policy/approval-policy.ts";
import type {
  Action,
  ApprovalExecutorMeta,
  ApprovalRiskAssessment,
  Brief,
  Permissions,
  RemoteAnswers,
  RemoteQuestion,
} from "../protocol.ts";
import type { OpenCodeFormInfo, OpenCodePermissionRequest } from "./opencode-client.ts";

export function openCodeApprovalAction(request: OpenCodePermissionRequest): Action {
  const action = request.action.toLowerCase();
  const isCommand = action === "shell" || action === "bash" || action === "command" || action === "exec";
  const isEdit = action === "edit" || action === "write" || action === "patch" || action === "apply_patch";
  const isRead = action === "read" || action === "glob" || action === "grep" || action === "list";
  const label = isCommand
    ? "执行命令"
    : isEdit
      ? "修改文件"
      : isRead
        ? "读取文件"
        : action === "external_directory"
          ? "访问外部目录"
          : `操作授权（${request.action}）`;
  const lines = [
    ...(request.resources.length ? [request.resources.join("\n")] : []),
    ...(request.message?.trim() ? [request.message.trim()] : []),
  ];
  const content = lines.join("\n").slice(0, 8000);
  return {
    kind: isCommand ? "command" : "files",
    description: label,
    ...(content ? { content } : {}),
  };
}

export function openCodeApprovalProposal(
  request: OpenCodePermissionRequest,
  executor: ApprovalExecutorMeta,
): UnifiedPermissionProposal {
  const action = request.action.toLowerCase();
  const resources = request.resources.map((r) => r.trim()).filter(Boolean);
  const rawSummary = [request.action, ...resources, request.message ?? ""].filter(Boolean).join(" ").trim() || undefined;

  if (action === "shell" || action === "bash" || action === "command" || action === "exec") {
    const command = resources.join(" && ") || request.message?.trim() || undefined;
    return {
      executor,
      requestKind: "command",
      parseConfidence: command ? "structured" : "low",
      ...(command !== undefined ? { command } : {}),
      ...(rawSummary ? { rawSummary } : {}),
    };
  }

  if (action === "edit" || action === "write" || action === "patch" || action === "apply_patch") {
    const operation: ProposalFileChange["operation"] = action === "write" ? "create" : "update";
    const fileChanges: ProposalFileChange[] = resources.map((path) => ({ path, operation }));
    return {
      executor,
      requestKind: "file-change",
      parseConfidence: fileChanges.length ? "structured" : "low",
      ...(fileChanges.length ? { fileChanges } : {}),
      ...(rawSummary ? { rawSummary } : {}),
    };
  }

  if (action === "read" || action === "glob" || action === "grep" || action === "list") {
    return {
      executor,
      requestKind: "file-read",
      parseConfidence: resources.length ? "structured" : "low",
      ...(resources.length ? { paths: resources } : {}),
      ...(rawSummary ? { rawSummary } : {}),
    };
  }

  return {
    executor,
    requestKind: "tool",
    parseConfidence: "low",
    toolName: request.action,
    ...(resources.length ? { paths: resources } : {}),
    ...(rawSummary ? { rawSummary } : {}),
  };
}

export async function assessOpenCodeApprovalRisk(
  request: OpenCodePermissionRequest,
  executor: ApprovalExecutorMeta,
  input: {
    brief: Brief;
    workspace: string;
    approvalContext?: ActiveApprovalContext | undefined;
    permissions?: Permissions | undefined;
  },
): Promise<ApprovalRiskAssessment> {
  const proposal = openCodeApprovalProposal(request, executor);
  const ctx: ActiveApprovalContext = input.approvalContext ?? {
    botId: input.brief.botId,
    workId: input.brief.workId,
    cwd: input.workspace,
    workspace: input.workspace,
    allowedRoots: [...new Set([input.workspace, input.brief.cwd, ...input.brief.connectedFolders].filter(Boolean))],
    permissions: input.permissions ?? input.brief.permissions,
    policy: DEFAULT_BOT_APPROVAL_POLICY,
    requestedBy: "me",
    t3RequireApproval: Boolean(input.brief.opencodeRequireApproval),
    autoApprovedCountInWork: 0,
    autoApprovedCountRecent10m: 0,
  };
  const decision = await evaluateApprovalPolicy(proposal, ctx);
  return decision.risk;
}

export function openCodeFormQuestions(form: OpenCodeFormInfo): RemoteQuestion[] {
  const questions: RemoteQuestion[] = [];
  for (const field of form.fields) {
    if (field.hidden) continue;
    const label = field.title?.trim() || field.key;
    const questionText = field.description?.trim() ? `${label}（${field.description.trim()}）` : label;
    if (field.type === "boolean") {
      questions.push({
        id: field.key,
        question: questionText,
        options: [
          { label: "是", value: "true" },
          { label: "否", value: "false" },
        ],
        required: field.required !== false,
        allowCustomAnswer: false,
        ...(typeof field.default === "boolean" ? { initialAnswer: String(field.default) } : {}),
      });
      continue;
    }
    const rawOptions = field.options?.length
      ? field.options.map((opt) => ({
          label: opt.label?.trim() || opt.value,
          value: opt.value,
          ...(opt.description?.trim() ? { description: opt.description.trim() } : {}),
        }))
      : field.enum?.length
        ? field.enum.map((val) => ({ label: val, value: val }))
        : [];
    questions.push({
      id: field.key,
      question: questionText,
      options: rawOptions,
      multiSelect: field.type === "multiselect",
      required: field.required !== false,
      allowCustomAnswer: rawOptions.length === 0 || field.type === "string" || field.type === "number" || field.type === "integer",
      ...(typeof field.default === "string" || typeof field.default === "number"
        ? { initialAnswer: String(field.default) }
        : {}),
    });
  }
  return questions;
}

export function toOpenCodeFormAnswer(
  form: OpenCodeFormInfo,
  answers: RemoteAnswers,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const field of form.fields) {
    if (field.hidden) continue;
    const values = answers[field.key] ?? [];
    if (field.type === "multiselect") {
      result[field.key] = values;
    } else if (field.type === "boolean") {
      result[field.key] = values[0] === "true" || values[0] === "是";
    } else if (field.type === "number" || field.type === "integer") {
      const parsed = Number(values[0]);
      result[field.key] = Number.isFinite(parsed) ? (field.type === "integer" ? Math.trunc(parsed) : parsed) : (values[0] ?? "");
    } else {
      result[field.key] = values.join(", ");
    }
  }
  return result;
}
