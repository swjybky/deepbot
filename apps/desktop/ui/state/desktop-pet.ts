import { signal } from "nsh";
import {
  startDesktopPetEventLoop,
  type PetBackend,
  type PetCapability,
  type PetNativeWindowEvent,
  type PetUnavailableReason,
} from "../services/desktop-pet";

export type { PetBackend, PetCapability, PetUnavailableReason } from "../services/desktop-pet";

export type PetPauseReason =
  | "manual_hide"
  | "focus_dnd"
  | "fullscreen";

export type PetAvailability =
  | { status: "unavailable"; reason: PetUnavailableReason; detail?: string }
  | { status: "disabled" }
  | { status: "paused"; reason: PetPauseReason; until?: number }
  | { status: "active"; backend: PetBackend };

const availability = signal<PetAvailability>({ status: "disabled" });
let stopEventLoop: (() => void) | null = null;

export function petAvailability(): PetAvailability {
  return availability();
}

export function isPetActive(
  state: PetAvailability = availability(),
): state is Extract<PetAvailability, { status: "active" }> {
  return state.status === "active";
}

export function setPetAvailability(next: PetAvailability) {
  availability.set(next);
}

export function activateDesktopPet(backend: PetBackend) {
  availability.set({ status: "active", backend });
}

export function pauseDesktopPet(reason: PetPauseReason, until?: number) {
  availability.set({
    status: "paused",
    reason,
    ...(until !== undefined ? { until } : {}),
  });
}

export function disableDesktopPet() {
  availability.set({ status: "disabled" });
}

export function markDesktopPetUnavailable(reason: PetUnavailableReason, detail?: string) {
  availability.set({
    status: "unavailable",
    reason,
    ...(detail ? { detail } : {}),
  });
}

/**
 * Circuit-breaker transition when an active/paused pet window fails at runtime.
 * Keeps an explicitly disabled pet disabled so off-by-default users never flip state.
 */
export function reportDesktopPetRuntimeFailure(detail?: string) {
  const current = availability();
  if (current.status === "disabled") return;
  markDesktopPetUnavailable("window_init_failed", detail);
}

export function handleDesktopPetWindowEvent(event: PetNativeWindowEvent) {
  if (event.type === "window_lost") {
    reportDesktopPetRuntimeFailure(event.reason ?? "window_lost");
  }
}

export function connectDesktopPetEvents(): () => void {
  stopEventLoop?.();
  stopEventLoop = startDesktopPetEventLoop(handleDesktopPetWindowEvent);
  return () => {
    stopEventLoop?.();
    stopEventLoop = null;
  };
}

export function resetDesktopPetState() {
  stopEventLoop?.();
  stopEventLoop = null;
  availability.set({ status: "disabled" });
}
