import type { RemoteAnswers, RemoteQuestion, T3ModelSelection, T3RuntimeMode } from "../../src/protocol.ts";

type Access = T3RuntimeMode | "read-only";
type Status = "waiting" | "running" | "completed" | "interrupted" | "queued" | "cancelled" | "failed";
type FixtureThread = {
  thread: {
    threadId: string;
    title: string;
    runtimeMode: Access;
    modelSelection?: T3ModelSelection;
    status: Status;
    latestRunId: string;
    activeRunId: string | null;
    pendingRequestCount: number;
    blockedOnThreadWait?: boolean;
    pendingBackgroundTasks?: unknown[];
    itemCount: number;
    link: string;
  };
  questions: Map<string, RemoteQuestion[]>;
  items: { type: "user_message" | "assistant_message" | "user_input_request" | "dynamic_tool"; runId: string; text: string; position?: number; messageId?: string; itemId?: string; status?: string }[];
  runs: { runId: string; status: Status; startedAt?: string | null }[];
};

export function startT3Fixture(options: {
  root: string;
  projects?: { id: string; workspaceRoot: string; title?: string; defaultModelSelection?: T3ModelSelection | null }[];
  defaultModelSelection?: T3ModelSelection | null;
  serverDefaultModelSelection?: T3ModelSelection | null;
  fallbackModelSelection?: T3ModelSelection | null;
  exhaustedProviders?: string[];
  callerModelSelection?: T3ModelSelection | null;
  providers?: {
    providerInstanceId: string;
    driverKind?: string;
    displayName?: string;
    models?: { id: string; label?: string; options?: { id: string; values: (string | boolean)[]; default?: string | boolean }[] }[];
    omittedModels?: number;
    constraints?: string[];
  }[];
  extraSearchModels?: Record<string, { id: string; label?: string; options?: { id: string; values: (string | boolean)[]; default?: string | boolean }[] }[]>;
  inheritedSelection?: T3ModelSelection | null;
  sendBehavior?: {
    steerUnsupported?: boolean;
    queueUnsupported?: boolean;
    steerReturnsQueued?: boolean;
    rejectSteerWhenIdle?: boolean;
    forceQueueOnAuto?: boolean;
  };
  token?: string;
  label?: string;
  initialAccess?: Access;
  omitTools?: string[];
  host?: string;
  port?: number;
}): Promise<{
  url: string;
  state: {
    environmentId: string;
    initializes: number;
    launches: number;
    sends: number;
    waits: number;
    launchRequests: Record<string, unknown>[];
    sendRequests: Record<string, unknown>[];
    waitRequests: Record<string, unknown>[];
    readRequests: Record<string, unknown>[];
    exhaustedProviders: Set<string>;
    interrupts: { threadId: string; clientRequestId: string }[];
    threads: FixtureThread[];
    projects: { id: string; workspaceRoot: string; title?: string; defaultModelSelection?: T3ModelSelection | null }[];
    approvals: Access[];
    cliCodes: number;
    replies: { action: "respond"; threadId: string; requestId: string; answers: RemoteAnswers }[];
  };
  pairLink: (scopes?: string[]) => string;
  installLocal: (home: string) => Promise<void>;
  expireSessions: () => void;
  answerQuestionInUi: (threadId: string, requestId: string, answers: RemoteAnswers) => void;
  startDelegatedWait: (threadId: string, runId: string, options?: { assistantText?: string | null; threadStatus?: Status; blockedOnThreadWait?: boolean; pendingBackgroundTasks?: unknown[]; taskId?: string; childThreadId?: string }) => void;
  clearBackgroundTasksBeforeWakeup: (threadId: string) => void;
  wakeDelegatedRun: (threadId: string, fromRunId: string, nextRunId: string, options?: { status?: Status; assistantText?: string; questionId?: string; questions?: RemoteQuestion[] }) => void;
  finishDelegatedRun: (threadId: string, runId: string, options?: { status?: Status; assistantText?: string }) => void;
  addManualRun: (threadId: string, runId: string, userText: string, assistantText: string) => void;
  close: () => Promise<void>;
}>;
