import type { ActionId, ExpressionId, StateId } from "./bloub-core";
import { STATES } from "./bloub-core";

/**
 * Rich live visual state of a Bot avatar.
 * Preserves the original 5 states (`offline`, `working`, `attention`, `awake`, `resting`) while
 * adding expressive sidebar business states for error, approval, question, speaking, thinking,
 * reviewing, celebrate (unseen completion), and muted (quiet DND sleep).
 */
export type AvatarMood =
  | "offline"
  | "error"
  | "approval"
  | "question"
  | "speaking"
  | "thinking"
  | "working"
  | "reviewing"
  | "celebrate"
  | "attention"
  | "awake"
  | "muted"
  | "resting";

export interface BloubMoodDirective {
  /** Bloub continuous behavior state. */
  readonly state: StateId;
  /** Effective Bloub facial expression for this state. */
  readonly expression: ExpressionId;
  /** Optional one-shot gesture triggered once upon entering this mood. */
  readonly enterAction?: ActionId | undefined;
  /** Optional one-shot gesture triggered when pointer hover wakes a sleeping/resting bot. */
  readonly hoverWakeAction?: ActionId | undefined;
  /** True only for actively running states (`working`, `reviewing`, `thinking`, `speaking`). */
  readonly continuous: boolean;
  /** Whether pointer hover can track gaze or wake the avatar. */
  readonly interactive: boolean;
  /** True when the bot is offline/unavailable (static low-saturation veil, 0 fps). */
  readonly offline: boolean;
  /** Static poster timestamp in seconds used when rendering at 0 fps. */
  readonly posterTime: number;
}

const STATE_POSTER_SECONDS: Readonly<Record<StateId, number>> = Object.fromEntries(
  STATES.map((s) => [s.id, s.poster * s.duration]),
) as Record<StateId, number>;

export function statePosterSeconds(state: StateId): number {
  return STATE_POSTER_SECONDS[state] ?? 0;
}

/**
 * Pure domain mapping from a Bot's live business mood + configured base expression + hover state
 * to the Bloub engine directive.
 *
 * Power discipline:
 * - `offline`, `muted`, `resting`, `awake`, `attention`, `celebrate`, `approval`, `question`, `error`
 *   all have `continuous: false` and settle to 0 fps when not hovered or mid-gesture.
 * - Only `working`, `reviewing`, `thinking`, `speaking` continuously animate (and still drop to 0 fps
 *   under `reduceMotion()`).
 */
export function resolveBloubMoodDirective(
  mood: AvatarMood,
  baseExpression: ExpressionId = "natural",
  hovered = false,
): BloubMoodDirective {
  switch (mood) {
    case "offline":
      return {
        state: "sleep",
        expression: "drowsy",
        continuous: false,
        interactive: false,
        offline: true,
        posterTime: statePosterSeconds("sleep"),
      };
    case "error":
      return {
        state: "idle",
        expression: "concern",
        enterAction: "shake",
        continuous: false,
        interactive: true,
        offline: false,
        posterTime: statePosterSeconds("idle"),
      };
    case "approval":
      return {
        state: "idle",
        expression: "concern",
        enterAction: "startle",
        continuous: false,
        interactive: true,
        offline: false,
        posterTime: statePosterSeconds("idle"),
      };
    case "question":
      return {
        state: "idle",
        expression: "unsure",
        enterAction: "tilt",
        continuous: false,
        interactive: true,
        offline: false,
        posterTime: statePosterSeconds("idle"),
      };
    case "speaking":
      return {
        state: "speak",
        expression: baseExpression === "smile" || baseExpression === "curious" ? baseExpression : "natural",
        continuous: true,
        interactive: true,
        offline: false,
        posterTime: statePosterSeconds("speak"),
      };
    case "thinking":
      return {
        state: "think",
        expression: "curious",
        continuous: true,
        interactive: true,
        offline: false,
        posterTime: statePosterSeconds("think"),
      };
    case "reviewing":
      return {
        state: "work",
        expression: "firm",
        continuous: true,
        interactive: true,
        offline: false,
        posterTime: statePosterSeconds("work"),
      };
    case "working":
      return {
        state: "work",
        expression: "focus",
        continuous: true,
        interactive: true,
        offline: false,
        posterTime: statePosterSeconds("work"),
      };
    case "celebrate":
      return {
        state: "idle",
        expression: "smile",
        enterAction: "hop",
        continuous: false,
        interactive: true,
        offline: false,
        posterTime: statePosterSeconds("idle"),
      };
    case "attention":
      return {
        state: "idle",
        expression: "smile",
        enterAction: "wink",
        continuous: false,
        interactive: true,
        offline: false,
        posterTime: statePosterSeconds("idle"),
      };
    case "awake":
      return {
        state: "idle",
        expression: baseExpression,
        continuous: false,
        interactive: true,
        offline: false,
        posterTime: statePosterSeconds("idle"),
      };
    case "muted":
      if (hovered) {
        return {
          state: "idle",
          expression: "curious",
          hoverWakeAction: "peek",
          continuous: false,
          interactive: true,
          offline: false,
          posterTime: statePosterSeconds("idle"),
        };
      }
      return {
        state: "sleep",
        expression: "drowsy",
        continuous: false,
        interactive: true,
        offline: false,
        posterTime: statePosterSeconds("sleep"),
      };
    case "resting":
      if (hovered) {
        return {
          state: "idle",
          expression: "curious",
          hoverWakeAction: "peek",
          continuous: false,
          interactive: true,
          offline: false,
          posterTime: statePosterSeconds("idle"),
        };
      }
      return {
        state: "idle",
        expression: "drowsy",
        continuous: false,
        interactive: true,
        offline: false,
        posterTime: statePosterSeconds("idle"),
      };
  }
}

export interface BotAvatarMoodSignals {
  readonly offline?: boolean | undefined;
  readonly error?: boolean | undefined;
  readonly approval?: boolean | undefined;
  readonly question?: boolean | undefined;
  readonly speaking?: boolean | undefined;
  readonly thinking?: boolean | undefined;
  readonly reviewing?: boolean | undefined;
  readonly working?: boolean | undefined;
  readonly celebrate?: boolean | undefined;
  readonly attention?: boolean | undefined;
  readonly selected?: boolean | undefined;
  readonly muted?: boolean | undefined;
}

/**
 * Pure precedence resolver from real-time Bot runtime signals to `AvatarMood`:
 * offline > error > approval > question > speaking > thinking > reviewing > working > celebrate > attention > awake > muted > resting.
 */
export function resolveBotAvatarMood(input: BotAvatarMoodSignals): AvatarMood {
  if (input.offline) return "offline";
  if (input.error) return "error";
  if (input.approval) return "approval";
  if (input.question) return "question";
  if (input.speaking) return "speaking";
  if (input.thinking) return "thinking";
  if (input.reviewing) return "reviewing";
  if (input.working) return "working";
  if (input.celebrate) return "celebrate";
  if (input.attention) return "attention";
  if (input.selected) return "awake";
  if (input.muted) return "muted";
  return "resting";
}
