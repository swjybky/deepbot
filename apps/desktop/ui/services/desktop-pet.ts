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
  | "native_unavailable";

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
  payload: DesktopNotificationPayload;
}

export interface PetDeliveryResult {
  delivered: boolean;
  reason?: string;
}

export type PetNativeWindowEvent =
  | { type: "window_lost"; reason?: string };

export interface DesktopPetTransport {
  probe(): Promise<PetCapability>;
  notify(event: PetNotificationEvent): Promise<PetDeliveryResult>;
  nextEvent?: () => Promise<PetNativeWindowEvent | null>;
}

export const noopDesktopPetTransport: DesktopPetTransport = {
  probe: async () => ({ supported: false, reason: "native_unavailable" }),
  notify: async () => ({ delivered: false, reason: "native_unavailable" }),
};

let transport: DesktopPetTransport = noopDesktopPetTransport;
let eventLoopGeneration = 0;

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
      try {
        const event = await nextEvent();
        if (!active || generation !== eventLoopGeneration || !event) break;
        onEvent(event);
      } catch {
        break;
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
}

export interface DesktopPetStubHandle {
  transport: DesktopPetTransport;
  events: PetNotificationEvent[];
  setMode(mode: "ok" | "fail" | "throw", failReason?: string): void;
  setCapability(capability: PetCapability): void;
  emitEvent(event: PetNativeWindowEvent | null): void;
}

/** Deterministic in-memory pet transport stub for routing and fallback tests. */
export function createDesktopPetStubTransport(
  options: DesktopPetStubOptions = {},
): DesktopPetStubHandle {
  let capability: PetCapability = options.capability ?? { supported: true, backend: "linux-xwayland" };
  let mode: "ok" | "fail" | "throw" = options.mode ?? "ok";
  let failReason = options.failReason ?? "window_closed";
  const events: PetNotificationEvent[] = [];
  const queue: (PetNativeWindowEvent | null)[] = [];
  let wake: ((event: PetNativeWindowEvent | null) => void) | null = null;

  const transportStub: DesktopPetTransport = {
    probe: async () => capability,
    notify: async (event) => {
      if (mode === "throw") {
        throw new Error(failReason);
      }
      if (mode === "fail") {
        return { delivered: false, reason: failReason };
      }
      events.push(event);
      return { delivered: true };
    },
    nextEvent: () => {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      return new Promise((resolve) => {
        wake = resolve;
      });
    },
  };

  return {
    transport: transportStub,
    events,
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
}
