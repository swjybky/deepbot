import { signal } from "nsh";
import type { ActionId, StateId } from "./bloub-core";

export interface BloubActionTrigger {
  readonly id: ActionId;
  readonly seq: number;
}

const TAP_ACTIONS: readonly ActionId[] = ["hop", "wink", "laugh", "nod", "peek", "tilt"];

export interface BloubPreviewController {
  readonly previewState: () => StateId | undefined;
  readonly playAction: () => BloubActionTrigger | undefined;
  readonly play: (action: ActionId) => void;
  readonly triggerTap: () => void;
  readonly toggleState: (state: StateId) => void;
  readonly reset: () => void;
}

/**
 * Pure, cross-platform interactive preview controller shared by desktop `BotAvatarEditor`
 * and mobile `MobileBloubPicker` without coupling mobile to desktop-only services.
 */
export function createBloubPreviewController(): BloubPreviewController {
  const previewState = signal<StateId | undefined>(undefined);
  const playAction = signal<BloubActionTrigger | undefined>(undefined);
  let actionSeq = 0;
  let tapCursor = 0;

  const play = (action: ActionId) => {
    previewState.set(undefined);
    playAction.set({ id: action, seq: ++actionSeq });
  };

  const triggerTap = () => {
    const next = TAP_ACTIONS[tapCursor % TAP_ACTIONS.length] ?? "hop";
    tapCursor += 1;
    play(next);
  };

  const toggleState = (state: StateId) => {
    previewState.set(previewState() === state ? undefined : state);
  };

  const reset = () => {
    previewState.set(undefined);
    playAction.set(undefined);
  };

  return {
    previewState: () => previewState(),
    playAction: () => playAction(),
    play,
    triggerTap,
    toggleState,
    reset,
  };
}
