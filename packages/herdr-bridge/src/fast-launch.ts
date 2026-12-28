import crypto from "node:crypto";
import { commandLine, launchRequest, type LaunchCallError, type LaunchRequest } from "./alma/electron/herdr/launch";
import { applyPermissionMode, supportsPermissionMode, writePiPermissionMode } from "./alma/electron/herdr/permission-mode";
import { firstPaneId } from "./alma/electron/herdr/task";

export type FastLaunchPhase = "starting" | "ready" | "failed";

export interface FastLaunchStatus {
  state: FastLaunchPhase | "idle";
  pane_id?: string;
  error?: string;
}

export interface FastLaunchResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface FastLaunchDeps {
  callRpc(method: string, params: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }>;
  kickHub?(): void;
  now?(): number;
  randHex?(): string;
  shellRetryMs?: number;
  shellMaxAttempts?: number;
  promptRetryMs?: number;
  promptSettleMs?: number;
  readyGraceMs?: number;
  retainMs?: number;
}

interface ActiveLaunch {
  id: string;
  paneId: string;
  agent: string;
  agentName: string;
  phase: FastLaunchPhase;
  error?: string;
  createdAt: number;
  finishedAt?: number;
  aborted: boolean;
  ready: Promise<void>;
  promptTail: Promise<unknown>;
  abortWaiters: Set<() => void>;
}

function asError(body: Record<string, unknown>): LaunchCallError | null {
  const err = body.error;
  if (!err || typeof err !== "object" || Array.isArray(err)) return null;
  const rec = err as Record<string, unknown>;
  return {
    code: typeof rec.code === "string" ? rec.code : "error",
    message: typeof rec.message === "string" ? rec.message : "unknown error",
  };
}

function lacksAgentStart(e: LaunchCallError): boolean {
  return e.message.includes("unknown variant") || e.message.includes("not available from the phone");
}

function isWarmingPromptError(e: LaunchCallError): boolean {
  return (
    e.code === "agent_not_ready" ||
    ((e.code === "unavailable" || !e.code) && e.message.includes("still starting")) ||
    e.message.includes("not an active named agent")
  );
}

/**
 * Coordinates non-blocking `fast_open: true` Pi launches:
 * 1. Runs `tab.create` synchronously and returns `{ state: "starting", pane_id }` immediately.
 * 2. Boots `pi` via `agent.start` in the background (with fast 100ms shell-ready polling).
 * 3. Intercepts early `agent.prompt` RPCs for that pane so they wait cleanly for boot readiness
 *    instead of failing against a bare shell or warming agent.
 * 4. Cancels all timers and waiters immediately on pane close or bridge shutdown so no handles leak.
 */
export class FastLaunchCoordinator {
  private readonly byId = new Map<string, ActiveLaunch>();
  private readonly byPane = new Map<string, ActiveLaunch>();
  private readonly activeTimers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;

  private readonly now: () => number;
  private readonly randHex: () => string;
  private readonly shellRetryMs: number;
  private readonly shellMaxAttempts: number;
  private readonly promptRetryMs: number;
  private readonly promptSettleMs: number;
  private readonly readyGraceMs: number;
  private readonly retainMs: number;

  constructor(private readonly deps: FastLaunchDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.randHex = deps.randHex ?? (() => crypto.randomBytes(4).toString("hex"));
    this.shellRetryMs = deps.shellRetryMs ?? 100;
    this.shellMaxAttempts = deps.shellMaxAttempts ?? 150;
    this.promptRetryMs = deps.promptRetryMs ?? 150;
    this.promptSettleMs = deps.promptSettleMs ?? 20_000;
    this.readyGraceMs = deps.readyGraceMs ?? 15_000;
    this.retainMs = deps.retainMs ?? 30 * 60_000;
  }

  private prune(): void {
    const cutoff = this.now() - this.retainMs;
    for (const [id, rec] of this.byId) {
      if (rec.finishedAt !== undefined && rec.finishedAt < cutoff) {
        this.byId.delete(id);
        if (this.byPane.get(rec.paneId) === rec) this.byPane.delete(rec.paneId);
      }
    }
  }

  private sleepCancellable(ms: number, rec: ActiveLaunch): Promise<boolean> {
    if (this.disposed || rec.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeTimers.delete(timer);
        rec.abortWaiters.delete(onAbort);
        resolve(ok);
      };
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(true), ms);
      timer.unref?.();
      this.activeTimers.add(timer);
      rec.abortWaiters.add(onAbort);
    });
  }

  private abortRecord(rec: ActiveLaunch): void {
    if (rec.aborted) return;
    rec.aborted = true;
    for (const wake of [...rec.abortWaiters]) {
      try {
        wake();
      } catch {}
    }
    rec.abortWaiters.clear();
  }

  cancelPane(paneId: string): void {
    const rec = this.byPane.get(paneId);
    if (!rec) return;
    this.abortRecord(rec);
    this.byPane.delete(paneId);
    if (this.byId.get(rec.id) === rec) this.byId.delete(rec.id);
  }

  dispose(): void {
    this.disposed = true;
    for (const rec of this.byPane.values()) {
      this.abortRecord(rec);
    }
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
    this.byPane.clear();
    this.byId.clear();
  }

  statusForPane(paneId: string): FastLaunchStatus {
    const rec = this.byPane.get(paneId);
    if (!rec) return { state: "idle", ...(paneId ? { pane_id: paneId } : {}) };
    return {
      state: rec.phase,
      pane_id: rec.paneId,
      ...(rec.error ? { error: rec.error } : {}),
    };
  }

  /** Returns true when this coordinator should handle an `agent.prompt` RPC for `target`. */
  shouldCoordinatePrompt(target: string): boolean {
    const rec = this.byPane.get(target);
    if (!rec || rec.aborted) return false;
    if (rec.phase === "starting" || rec.phase === "failed") return true;
    // Keep warming-retry protection briefly after agent.start succeeds.
    return rec.finishedAt !== undefined && this.now() - rec.finishedAt < this.readyGraceMs;
  }

  async launch(rawBody: unknown): Promise<FastLaunchResponse> {
    if (this.disposed) {
      return { status: 503, body: { state: "failed", error: { code: "bridge_closed", message: "bridge is shutting down" } } };
    }
    this.prune();
    const req = launchRequest(rawBody);
    if (typeof req === "string") {
      return { status: 400, body: { error: { code: "bad_request", message: req } } };
    }
    if (req.agent !== "pi") {
      return { status: 400, body: { error: { code: "bad_request", message: "fast_open is only supported for pi" } } };
    }

    const existing = this.byId.get(req.id);
    if (existing) {
      if (existing.phase === "failed") {
        return {
          status: 200,
          body: {
            state: "failed",
            pane_id: existing.paneId,
            error: { code: "launch_failed", message: existing.error ?? "pi failed to start" },
          },
        };
      }
      return { status: 200, body: { state: existing.phase, pane_id: existing.paneId } };
    }

    const tabParams: Record<string, unknown> = { workspace_id: req.workspace, focus: false };
    if (req.cwd) tabParams.cwd = req.cwd;
    if (req.worktree) tabParams.worktree = { progress: req.id };

    const made = await this.deps.callRpc("tab.create", tabParams);
    const madeErr = asError(made.body);
    if (madeErr) {
      return { status: made.status >= 400 ? made.status : 200, body: { state: "failed", error: madeErr } };
    }

    const paneId = firstPaneId(made.body.result);
    if (!paneId) {
      return { status: 200, body: { state: "done" } };
    }

    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const rec: ActiveLaunch = {
      id: req.id,
      paneId,
      agent: "pi",
      agentName: `pi-${this.randHex()}`,
      phase: "starting",
      createdAt: this.now(),
      aborted: false,
      ready,
      promptTail: ready,
      abortWaiters: new Set(),
    };
    this.byId.set(req.id, rec);
    this.byPane.set(paneId, rec);

    // Run agent.start (and optional initial prompt) asynchronously without blocking the HTTP reply.
    void this.bootInBackground(rec, req).finally(() => resolveReady());

    return {
      status: 200,
      body: { state: "starting", pane_id: paneId },
    };
  }

  private async bootInBackground(rec: ActiveLaunch, req: LaunchRequest): Promise<void> {
    try {
      let args = req.args;
      if (req.permissionMode) {
        args = applyPermissionMode("pi", args, req.permissionMode);
        writePiPermissionMode(rec.paneId, req.permissionMode);
      }

      const startParams: Record<string, unknown> = {
        name: rec.agentName,
        kind: "pi",
        pane_id: rec.paneId,
      };
      if (args.length) startParams.args = args;
      if (req.permissionMode && supportsPermissionMode("pi")) {
        startParams.permission_mode = req.permissionMode;
      }

      let lastErr: LaunchCallError | null = null;
      let started = false;
      for (let attempt = 0; attempt < this.shellMaxAttempts; attempt++) {
        if (this.disposed || rec.aborted) return;
        const out = await this.deps.callRpc("agent.start", startParams);
        if (this.disposed || rec.aborted) return;
        const err = asError(out.body);
        if (!err) {
          started = true;
          break;
        }
        lastErr = err;
        const shellNotReady = err.message.includes("not an available shell");
        if (shellNotReady && attempt < this.shellMaxAttempts - 1) {
          const ok = await this.sleepCancellable(this.shellRetryMs, rec);
          if (!ok) return;
          continue;
        }
        if (lacksAgentStart(err)) {
          await this.deps.callRpc("pane.send_text", { pane_id: rec.paneId, text: commandLine("pi", args) });
          await this.deps.callRpc("pane.send_keys", { pane_id: rec.paneId, keys: ["enter"] });
        }
        break;
      }

      if (this.disposed || rec.aborted) return;
      if (!started) {
        rec.phase = "failed";
        rec.error = lastErr?.message || "pi failed to start";
        rec.finishedAt = this.now();
        return;
      }

      this.deps.kickHub?.();

      if (req.prompt) {
        const sent = await this.sendPromptWithRetry(rec, rec.paneId, req.prompt);
        const sentErr = asError(sent.body);
        if (sentErr && !this.disposed && !rec.aborted) {
          rec.phase = "failed";
          rec.error = sentErr.message;
          rec.finishedAt = this.now();
          return;
        }
      }

      if (this.disposed || rec.aborted) return;
      rec.phase = "ready";
      rec.finishedAt = this.now();
      this.deps.kickHub?.();
    } catch (err) {
      if (this.disposed || rec.aborted) return;
      rec.phase = "failed";
      rec.error = err instanceof Error ? err.message : String(err);
      rec.finishedAt = this.now();
    }
  }

  async coordinatePrompt(params: Record<string, unknown>): Promise<FastLaunchResponse> {
    const target = typeof params.target === "string" ? params.target.trim() : "";
    const rec = this.byPane.get(target);
    if (!rec) {
      return this.deps.callRpc("agent.prompt", params);
    }

    const prev = rec.promptTail;
    const run = prev
      .catch(() => {})
      .then(async (): Promise<FastLaunchResponse> => {
        if (this.disposed || rec.aborted) {
          return { status: 200, body: { error: { code: "cancelled", message: "pane launch cancelled" } } };
        }
        if (rec.phase === "failed") {
          return {
            status: 200,
            body: { error: { code: "launch_failed", message: rec.error || "pi failed to start" } },
          };
        }
        const text = typeof params.text === "string" ? params.text : "";
        return this.sendPromptWithRetry(rec, target, text, params);
      });
    rec.promptTail = run;
    return run;
  }

  private async sendPromptWithRetry(
    rec: ActiveLaunch,
    target: string,
    text: string,
    extraParams?: Record<string, unknown>,
  ): Promise<FastLaunchResponse> {
    const deadline = this.now() + this.promptSettleMs;
    const baseParams = extraParams ? { ...extraParams, target, text } : { target, text };

    for (;;) {
      if (this.disposed || rec.aborted) {
        return { status: 200, body: { error: { code: "cancelled", message: "pane launch cancelled" } } };
      }
      const out = await this.deps.callRpc("agent.prompt", baseParams);
      if (this.disposed || rec.aborted) {
        return { status: 200, body: { error: { code: "cancelled", message: "pane launch cancelled" } } };
      }
      const err = asError(out.body);
      if (!err) return out;
      if (isWarmingPromptError(err) && this.now() < deadline) {
        const ok = await this.sleepCancellable(this.promptRetryMs, rec);
        if (!ok) {
          return { status: 200, body: { error: { code: "cancelled", message: "pane launch cancelled" } } };
        }
        continue;
      }
      return out;
    }
  }
}
