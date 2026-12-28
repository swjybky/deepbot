import type {
  DesktopPetModule as NativeDesktopPetModule,
  PetCapability as NativePetCapability,
  PetNativeEvent as NativePetEvent,
  PetPosition as NativePetPosition,
} from "deepbot/native";
import type {
  BloubExpressionId,
  BloubMaterialId,
  BloubShapeId,
  BloubViewId,
} from "../../../../packages/agent/src/protocol";
import type { DesktopNotificationPayload } from "./desktop-notifications";

export type PetBackend =
  | "linux-xwayland"
  | "linux-x11"
  | "macos-nspanel"
  | "windows-layered";

export type PetUnavailableReason =
  | "wayland_without_xwayland"
  | "x11_no_compositor"
  | "unsupported_platform"
  | "window_init_failed"
  | "already_running"
  | "native_unavailable";

export type PetEdge = "left" | "right" | "free";

export interface PetSavedPosition {
  monitorKey: string;
  edge: PetEdge;
  relX: number;
  relY: number;
  absX: number;
  absY: number;
}

export type PetMood =
  | "recording"
  | "recognizing"
  | "approval"
  | "error"
  | "celebrate"
  | "working"
  | "dnd"
  | "idle";

export type PetIdleAction =
  | "listening"
  | "sleeping";

export type PetBubbleKind =
  | PetNotificationKind
  | "voice_toast"
  | "task_reminder_running";

export interface PetBubbleRenderState {
  id: string;
  kind: PetBubbleKind;
  botId: string;
  botName: string;
  botColor: string;
  badgeLabel?: string;
  body: string;
  fullBody?: string;
  count: number;
  moreSummary?: string;
  workId?: string;
  attentionId?: string;
  persistent: boolean;
}

export interface PetBloubAvatar {
  readonly shape: BloubShapeId;
  readonly expression: BloubExpressionId;
  readonly material: BloubMaterialId;
  readonly view: BloubViewId;
}

export interface PetBotOption {
  id: string;
  name: string;
  color: string;
  avatar: PetBloubAvatar | null;
  unread: boolean;
  disabledReason?: string;
}

export type PetVoicePhase = "idle" | "starting" | "recording" | "recognizing";

export interface PetVoiceRenderState {
  phase: PetVoicePhase;
  elapsedMs: number;
  level: number;
  cancelling: boolean;
}

export type PetWorkOverviewKind = "running" | "unseen";

export interface PetWorkItem {
  id: string;
  workId?: string;
  botId: string;
  botName: string;
  botColor: string;
  title: string;
  subtitle?: string;
}

export interface PetWorkStatusState {
  available: boolean;
  runningCount: number;
  unseenCount: number;
  runningItems?: PetWorkItem[];
  unseenItems?: PetWorkItem[];
}

export interface PetRenderState {
  mood: PetMood;
  idleAction?: PetIdleAction;
  dnd: boolean;
  targetBotId?: string;
  targetBotName?: string;
  targetBotColor?: string;
  botOptions?: PetBotOption[];
  badgeCount: number;
  approvalBadgeCount: number;
  workStatus?: PetWorkStatusState;
  bubbles?: PetBubbleRenderState[];
  bubbleOverflowCount?: number;
  bubbleOverflowSummary?: string;
  voice?: PetVoiceRenderState;
}

export interface PetWindowOpResult {
  ok: boolean;
  reason?: string;
  detail?: string;
}

export type PetCapability =
  | { supported: true; backend: PetBackend }
  | { supported: false; reason: PetUnavailableReason; detail?: string };

export type PetNotificationKind =
  | "approval"
  | "work_failed"
  | "work_done"
  | "ask"
  | "message";

export interface PetNotificationEvent {
  id: string;
  kind: PetNotificationKind;
  botId: string;
  botName: string;
  botColor: string;
  threadId: string;
  workId?: string;
  attentionId?: string;
  createdAt: number;
  fullBody?: string;
  payload: DesktopNotificationPayload;
}

export interface PetDeliveryResult {
  delivered: boolean;
  reason?: string;
}

export type PetContextAction =
  | "show_main"
  | "pause_30m"
  | "pause_1h"
  | "pause_manual"
  | "open_settings"
  | "quit";

export type PetNativeWindowEvent =
  | { type: "window_lost"; reason?: string }
  | { type: "position_changed"; position: PetSavedPosition }
  | { type: "fullscreen_changed"; active: boolean }
  | { type: "pet_double_clicked" }
  | { type: "context_action"; action: PetContextAction }
  | {
      type: "bubble_clicked";
      bubbleId: string;
      botId: string;
      workId?: string;
      attentionId?: string;
    }
  | { type: "bubble_dismissed"; bubbleId: string }
  | { type: "bubble_hover_changed"; hovered: boolean; bubbleId?: string }
  | { type: "pet_hover_changed"; hovered: boolean }
  | { type: "quick_input_requested"; botId?: string; wasMainHidden: boolean }
  | { type: "target_bot_selected"; botId: string }
  | { type: "voice_hold_start"; botId?: string }
  | { type: "voice_hold_cancel_zone"; cancelling: boolean }
  | { type: "voice_hold_end"; cancelled: boolean }
  | { type: "work_panel_changed"; open: boolean; kind?: PetWorkOverviewKind }
  | { type: "work_item_clicked"; kind: PetWorkOverviewKind; botId: string; workId?: string }
  | { type: "work_unseen_dismissed"; botId: string; workId: string }
  | { type: "work_unseen_clear_all" }
  | { type: "pet_interacted"; reason?: string }
  | { type: "pet_visibility_changed"; visible: boolean };

export interface DesktopPetTransport {
  probe(): Promise<PetCapability>;
  notify(event: PetNotificationEvent): Promise<PetDeliveryResult>;
  show?: (state: PetRenderState, position: PetSavedPosition | null) => Promise<PetWindowOpResult>;
  hide?: () => Promise<PetWindowOpResult>;
  update?: (state: PetRenderState) => Promise<PetWindowOpResult>;
  resetPosition?: () => Promise<PetSavedPosition | null>;
  setHideOnClose?: (enabled: boolean) => Promise<void>;
  setFullscreenWatch?: (enabled: boolean) => Promise<void>;
  focusMainWindow?: () => Promise<void>;
  hideMainWindow?: () => Promise<void>;
  quitApp?: () => Promise<void>;
  nextEvent?: () => Promise<PetNativeWindowEvent | null>;
}

const VALID_BACKENDS = new Set<PetBackend>([
  "linux-xwayland",
  "linux-x11",
  "macos-nspanel",
  "windows-layered",
]);

const VALID_UNAVAILABLE_REASONS = new Set<PetUnavailableReason>([
  "wayland_without_xwayland",
  "x11_no_compositor",
  "unsupported_platform",
  "window_init_failed",
  "already_running",
  "native_unavailable",
]);

function normalizeEdge(raw: string): PetEdge {
  if (raw === "left" || raw === "right") return raw;
  return "free";
}

function normalizePosition(raw: NativePetPosition): PetSavedPosition {
  return {
    monitorKey: raw.monitorKey || "",
    edge: normalizeEdge(raw.edge),
    relX: Number.isFinite(raw.relX) ? Math.min(1, Math.max(0, raw.relX)) : 1,
    relY: Number.isFinite(raw.relY) ? Math.min(1, Math.max(0, raw.relY)) : 0.8,
    absX: Number.isFinite(raw.absX) ? raw.absX : 0,
    absY: Number.isFinite(raw.absY) ? raw.absY : 0,
  };
}

function normalizeCapability(raw: NativePetCapability): PetCapability {
  if (raw.supported && raw.backend && VALID_BACKENDS.has(raw.backend as PetBackend)) {
    return { supported: true, backend: raw.backend as PetBackend };
  }
  const reason: PetUnavailableReason =
    raw.reason && VALID_UNAVAILABLE_REASONS.has(raw.reason as PetUnavailableReason)
      ? (raw.reason as PetUnavailableReason)
      : "window_init_failed";
  return {
    supported: false,
    reason,
    ...(raw.detail ? { detail: raw.detail } : {}),
  };
}

function normalizeNativeEvent(raw: NativePetEvent): PetNativeWindowEvent | null {
  if (raw.kind === "window_lost") {
    return { type: "window_lost", ...(raw.reason ? { reason: raw.reason } : {}) };
  }
  if (raw.kind === "position_changed" && raw.position) {
    return { type: "position_changed", position: normalizePosition(raw.position) };
  }
  if (raw.kind === "fullscreen_changed" && typeof raw.active === "boolean") {
    return { type: "fullscreen_changed", active: raw.active };
  }
  if (raw.kind === "pet_double_clicked") {
    return { type: "pet_double_clicked" };
  }
  if (
    raw.kind === "context_action" &&
    (raw.action === "show_main" ||
      raw.action === "pause_30m" ||
      raw.action === "pause_1h" ||
      raw.action === "pause_manual" ||
      raw.action === "open_settings" ||
      raw.action === "quit")
  ) {
    return { type: "context_action", action: raw.action };
  }
  if (raw.kind === "bubble_clicked" && raw.bubbleId && raw.botId) {
    return {
      type: "bubble_clicked",
      bubbleId: raw.bubbleId,
      botId: raw.botId,
      ...(raw.workId ? { workId: raw.workId } : {}),
      ...(raw.attentionId ? { attentionId: raw.attentionId } : {}),
    };
  }
  if (raw.kind === "bubble_dismissed" && raw.bubbleId) {
    return { type: "bubble_dismissed", bubbleId: raw.bubbleId };
  }
  if (raw.kind === "bubble_hover_changed" && typeof raw.hovered === "boolean") {
    return {
      type: "bubble_hover_changed",
      hovered: raw.hovered,
      ...(raw.bubbleId ? { bubbleId: raw.bubbleId } : {}),
    };
  }
  if (raw.kind === "pet_hover_changed" && typeof raw.hovered === "boolean") {
    return { type: "pet_hover_changed", hovered: raw.hovered };
  }
  if (raw.kind === "quick_input_requested") {
    return {
      type: "quick_input_requested",
      ...(raw.botId ? { botId: raw.botId } : {}),
      wasMainHidden: raw.wasMainHidden === true,
    };
  }
  if (raw.kind === "target_bot_selected" && raw.botId) {
    return { type: "target_bot_selected", botId: raw.botId };
  }
  if (raw.kind === "voice_hold_start") {
    return {
      type: "voice_hold_start",
      ...(raw.botId ? { botId: raw.botId } : {}),
    };
  }
  if (raw.kind === "voice_hold_cancel_zone" && typeof raw.cancelling === "boolean") {
    return { type: "voice_hold_cancel_zone", cancelling: raw.cancelling };
  }
  if (raw.kind === "voice_hold_end") {
    return { type: "voice_hold_end", cancelled: raw.cancelled === true };
  }
  if (raw.kind === "work_panel_changed" && typeof raw.active === "boolean") {
    const kind =
      raw.action === "running" || raw.action === "unseen" ? raw.action : undefined;
    return {
      type: "work_panel_changed",
      open: raw.active,
      ...(kind ? { kind } : {}),
    };
  }
  if (
    raw.kind === "work_item_clicked" &&
    (raw.action === "running" || raw.action === "unseen") &&
    raw.botId
  ) {
    return {
      type: "work_item_clicked",
      kind: raw.action,
      botId: raw.botId,
      ...(raw.workId ? { workId: raw.workId } : {}),
    };
  }
  if (raw.kind === "work_unseen_dismissed" && raw.botId && raw.workId) {
    return {
      type: "work_unseen_dismissed",
      botId: raw.botId,
      workId: raw.workId,
    };
  }
  if (raw.kind === "work_unseen_clear_all") {
    return { type: "work_unseen_clear_all" };
  }
  if (raw.kind === "pet_interacted") {
    return {
      type: "pet_interacted",
      ...(raw.reason ? { reason: raw.reason } : {}),
    };
  }
  if (raw.kind === "pet_visibility_changed" && typeof raw.active === "boolean") {
    return { type: "pet_visibility_changed", visible: raw.active };
  }
  return null;
}

function toNativeRenderState(state: PetRenderState) {
  return {
    mood: state.mood,
    idleAction: state.idleAction ?? null,
    dnd: state.dnd,
    targetBotId: state.targetBotId ?? null,
    targetBotName: state.targetBotName ?? null,
    targetBotColor: state.targetBotColor ?? null,
    botOptions: (state.botOptions ?? []).map((opt) => ({
      id: opt.id,
      name: opt.name,
      color: opt.color,
      avatar: opt.avatar
        ? {
            shape: opt.avatar.shape,
            expression: opt.avatar.expression,
            material: opt.avatar.material,
            view: opt.avatar.view,
          }
        : null,
      unread: opt.unread,
      disabledReason: opt.disabledReason ?? null,
    })),
    badgeCount: state.badgeCount,
    approvalBadgeCount: state.approvalBadgeCount,
    workStatus: state.workStatus
      ? {
          available: state.workStatus.available,
          runningCount: state.workStatus.runningCount,
          unseenCount: state.workStatus.unseenCount,
          runningItems: (state.workStatus.runningItems ?? []).map((item) => ({
            id: item.id,
            workId: item.workId ?? null,
            botId: item.botId,
            botName: item.botName,
            botColor: item.botColor,
            title: item.title,
            subtitle: item.subtitle ?? null,
          })),
          unseenItems: (state.workStatus.unseenItems ?? []).map((item) => ({
            id: item.id,
            workId: item.workId ?? null,
            botId: item.botId,
            botName: item.botName,
            botColor: item.botColor,
            title: item.title,
            subtitle: item.subtitle ?? null,
          })),
        }
      : null,
    bubbles: (state.bubbles ?? []).map((b) => ({
      id: b.id,
      kind: b.kind,
      botId: b.botId,
      botName: b.botName,
      botColor: b.botColor,
      badgeLabel: b.badgeLabel ?? null,
      body: b.body,
      fullBody: b.fullBody ?? null,
      count: b.count,
      moreSummary: b.moreSummary ?? null,
      workId: b.workId ?? null,
      attentionId: b.attentionId ?? null,
      persistent: b.persistent,
    })),
    bubbleOverflowCount: state.bubbleOverflowCount ?? 0,
    bubbleOverflowSummary: state.bubbleOverflowSummary ?? null,
    voice: state.voice
      ? {
          phase: state.voice.phase,
          elapsedMs: state.voice.elapsedMs,
          level: state.voice.level,
          cancelling: state.voice.cancelling,
        }
      : null,
  };
}

function moodForNotification(event: PetNotificationEvent): PetMood {
  switch (event.kind) {
    case "approval":
      return "approval";
    case "work_failed":
      return "error";
    case "work_done":
      return "celebrate";
    case "ask":
    case "message":
      return "idle";
  }
}

/** Adapts the Rust `deepbot/native::DesktopPet` module to the safe TSX `DesktopPetTransport`. */
export function createNativeDesktopPetTransport(native: NativeDesktopPetModule): DesktopPetTransport {
  let lastRenderState: PetRenderState = {
    mood: "idle",
    dnd: false,
    badgeCount: 0,
    approvalBadgeCount: 0,
  };

  return {
    probe: async () => normalizeCapability(await native.probe()),
    notify: async (event) => {
      const mood = moodForNotification(event);
      const nextState: PetRenderState = {
        ...lastRenderState,
        mood: mood === "idle" ? lastRenderState.mood : mood,
        bubbles: [
          {
            id: event.id,
            kind: event.kind,
            botId: event.botId,
            botName: event.botName,
            botColor: event.botColor,
            ...(event.payload.subtitle ? { badgeLabel: event.payload.subtitle } : {}),
            body: event.payload.body,
            ...(event.fullBody ? { fullBody: event.fullBody } : {}),
            count: 1,
            ...(event.workId ? { workId: event.workId } : {}),
            ...(event.attentionId ? { attentionId: event.attentionId } : {}),
            persistent: event.kind === "approval",
          },
        ],
      };
      lastRenderState = nextState;
      const result = await native.update(toNativeRenderState(nextState));
      return {
        delivered: result.ok,
        ...(result.reason ? { reason: result.reason } : {}),
      };
    },
    show: async (state, position) => {
      lastRenderState = state;
      const res = await native.show(
        toNativeRenderState(state),
        position
          ? {
              monitorKey: position.monitorKey,
              edge: position.edge,
              relX: position.relX,
              relY: position.relY,
              absX: position.absX,
              absY: position.absY,
            }
          : null,
      );
      return {
        ok: res.ok,
        ...(res.reason ? { reason: res.reason } : {}),
        ...(res.detail ? { detail: res.detail } : {}),
      };
    },
    hide: async () => {
      const res = await native.hide();
      return {
        ok: res.ok,
        ...(res.reason ? { reason: res.reason } : {}),
        ...(res.detail ? { detail: res.detail } : {}),
      };
    },
    update: async (state) => {
      lastRenderState = state;
      const res = await native.update(toNativeRenderState(state));
      return {
        ok: res.ok,
        ...(res.reason ? { reason: res.reason } : {}),
        ...(res.detail ? { detail: res.detail } : {}),
      };
    },
    resetPosition: async () => normalizePosition(await native.resetPosition()),
    setHideOnClose: async (enabled) => {
      await native.setHideOnClose(enabled);
    },
    setFullscreenWatch: async (enabled) => {
      await native.setFullscreenWatch(enabled);
    },
    focusMainWindow: async () => {
      await native.focusMainWindow();
    },
    hideMainWindow: async () => {
      await native.hideMainWindow();
    },
    quitApp: async () => {
      await native.quitApp();
    },
    nextEvent: async () => {
      while (true) {
        const raw = await native.nextEvent();
        if (!raw) return null;
        const normalized = normalizeNativeEvent(raw);
        if (normalized) return normalized;
      }
    },
  };
}

export const noopDesktopPetTransport: DesktopPetTransport = {
  probe: async () => ({ supported: false, reason: "native_unavailable" }),
  notify: async () => ({ delivered: false, reason: "native_unavailable" }),
};

let transport: DesktopPetTransport = noopDesktopPetTransport;
let eventLoopGeneration = 0;

export function getDesktopPetTransport(): DesktopPetTransport {
  return transport;
}

export function setDesktopPetTransport(next: DesktopPetTransport) {
  transport = next;
  eventLoopGeneration += 1;
}

export function resetDesktopPetTransport() {
  setDesktopPetTransport(noopDesktopPetTransport);
}

/**
 * Safe wrapper around native pet capability probing. Never throws so startup
 * and settings checks always degrade cleanly to OS notifications.
 */
export async function probeDesktopPet(): Promise<PetCapability> {
  try {
    return await transport.probe();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { supported: false, reason: "window_init_failed", detail };
  }
}

/**
 * Safe wrapper around pet notification delivery. Always resolves so runtime
 * failures trigger circuit-breaking fallback instead of unhandled rejections.
 */
export async function sendDesktopPetNotification(
  event: PetNotificationEvent,
): Promise<PetDeliveryResult> {
  try {
    return await transport.notify(event);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "exception";
    return { delivered: false, reason };
  }
}

export async function showDesktopPetWindow(
  state: PetRenderState,
  position: PetSavedPosition | null,
): Promise<PetWindowOpResult> {
  if (!transport.show) return { ok: false, reason: "native_unavailable" };
  try {
    return await transport.show(state, position);
  } catch (error) {
    return { ok: false, reason: "window_init_failed", detail: error instanceof Error ? error.message : String(error) };
  }
}

export async function hideDesktopPetWindow(): Promise<PetWindowOpResult> {
  if (!transport.hide) return { ok: true };
  try {
    return await transport.hide();
  } catch (error) {
    return { ok: false, reason: "window_init_failed", detail: error instanceof Error ? error.message : String(error) };
  }
}

export async function updateDesktopPetWindow(state: PetRenderState): Promise<PetWindowOpResult> {
  if (!transport.update) return { ok: true };
  try {
    return await transport.update(state);
  } catch (error) {
    return { ok: false, reason: "window_init_failed", detail: error instanceof Error ? error.message : String(error) };
  }
}

export async function resetDesktopPetPosition(): Promise<PetSavedPosition | null> {
  if (!transport.resetPosition) return null;
  try {
    return await transport.resetPosition();
  } catch {
    return null;
  }
}

export async function setMainWindowHideOnClose(enabled: boolean): Promise<void> {
  if (!transport.setHideOnClose) return;
  try {
    await transport.setHideOnClose(enabled);
  } catch {}
}

export async function setDesktopPetFullscreenWatch(enabled: boolean): Promise<void> {
  if (!transport.setFullscreenWatch) return;
  try {
    await transport.setFullscreenWatch(enabled);
  } catch {}
}

export async function focusDesktopMainWindow(): Promise<void> {
  if (!transport.focusMainWindow) return;
  try {
    await transport.focusMainWindow();
  } catch {}
}

export async function hideDesktopMainWindow(): Promise<void> {
  if (!transport.hideMainWindow) return;
  try {
    await transport.hideMainWindow();
  } catch {}
}

export async function quitDesktopApp(): Promise<void> {
  if (!transport.quitApp) return;
  try {
    await transport.quitApp();
  } catch {}
}

export function startDesktopPetEventLoop(
  onEvent: (event: PetNativeWindowEvent) => void,
): () => void {
  const current = transport;
  const nextEvent = current.nextEvent;
  if (!nextEvent) return () => {};
  const generation = ++eventLoopGeneration;
  let active = true;

  void (async () => {
    while (active && generation === eventLoopGeneration) {
      let event: PetNativeWindowEvent | null;
      try {
        event = await nextEvent();
      } catch {
        break;
      }
      if (!active || generation !== eventLoopGeneration || !event) break;
      try {
        onEvent(event);
      } catch {
        // Keep the native event pump alive if a single event handler throws.
      }
    }
  })();

  return () => {
    active = false;
  };
}

export interface DesktopPetStubOptions {
  capability?: PetCapability;
  mode?: "ok" | "fail" | "throw";
  failReason?: string;
  resetPositionResult?: PetSavedPosition;
}

export interface DesktopPetStubHandle {
  transport: DesktopPetTransport;
  events: PetNotificationEvent[];
  showCalls: { state: PetRenderState; position: PetSavedPosition | null }[];
  hideCalls: number;
  updateCalls: PetRenderState[];
  hideOnCloseValues: boolean[];
  fullscreenWatchValues: boolean[];
  focusCalls: number;
  hideMainCalls: number;
  quitCalls: number;
  resetCalls: number;
  setMode(mode: "ok" | "fail" | "throw", failReason?: string): void;
  setCapability(capability: PetCapability): void;
  emitEvent(event: PetNativeWindowEvent | null): void;
}

/** Deterministic in-memory pet transport stub for routing, window lifecycle, and fallback tests. */
export function createDesktopPetStubTransport(
  options: DesktopPetStubOptions = {},
): DesktopPetStubHandle {
  let capability: PetCapability = options.capability ?? { supported: true, backend: "linux-xwayland" };
  let mode: "ok" | "fail" | "throw" = options.mode ?? "ok";
  let failReason = options.failReason ?? "window_closed";
  const defaultResetPos: PetSavedPosition = options.resetPositionResult ?? {
    monitorKey: "eDP-1",
    edge: "right",
    relX: 1,
    relY: 0.8,
    absX: 1232,
    absY: 640,
  };
  const events: PetNotificationEvent[] = [];
  const showCalls: { state: PetRenderState; position: PetSavedPosition | null }[] = [];
  const updateCalls: PetRenderState[] = [];
  const hideOnCloseValues: boolean[] = [];
  const fullscreenWatchValues: boolean[] = [];
  const queue: (PetNativeWindowEvent | null)[] = [];
  let wake: ((event: PetNativeWindowEvent | null) => void) | null = null;

  const handle: DesktopPetStubHandle = {
    transport: null as unknown as DesktopPetTransport,
    events,
    showCalls,
    hideCalls: 0,
    updateCalls,
    hideOnCloseValues,
    fullscreenWatchValues,
    focusCalls: 0,
    hideMainCalls: 0,
    quitCalls: 0,
    resetCalls: 0,
    setMode(nextMode, nextReason) {
      mode = nextMode;
      if (nextReason !== undefined) failReason = nextReason;
    },
    setCapability(nextCapability) {
      capability = nextCapability;
    },
    emitEvent(event) {
      if (wake) {
        const resolve = wake;
        wake = null;
        resolve(event);
      } else {
        queue.push(event);
      }
    },
  };

  handle.transport = {
    probe: async () => capability,
    notify: async (event) => {
      if (mode === "throw") throw new Error(failReason);
      if (mode === "fail") return { delivered: false, reason: failReason };
      events.push(event);
      return { delivered: true };
    },
    show: async (state, position) => {
      showCalls.push({ state, position });
      if (mode === "throw") throw new Error(failReason);
      if (mode === "fail") return { ok: false, reason: failReason };
      return { ok: true };
    },
    hide: async () => {
      handle.hideCalls += 1;
      return { ok: true };
    },
    update: async (state) => {
      updateCalls.push(state);
      if (mode === "throw") throw new Error(failReason);
      if (mode === "fail") return { ok: false, reason: failReason };
      return { ok: true };
    },
    resetPosition: async () => {
      handle.resetCalls += 1;
      return defaultResetPos;
    },
    setHideOnClose: async (enabled) => {
      hideOnCloseValues.push(enabled);
    },
    setFullscreenWatch: async (enabled) => {
      fullscreenWatchValues.push(enabled);
    },
    focusMainWindow: async () => {
      handle.focusCalls += 1;
    },
    hideMainWindow: async () => {
      handle.hideMainCalls += 1;
    },
    quitApp: async () => {
      handle.quitCalls += 1;
    },
    nextEvent: () => {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      return new Promise((resolve) => {
        wake = resolve;
      });
    },
  };

  return handle;
}
