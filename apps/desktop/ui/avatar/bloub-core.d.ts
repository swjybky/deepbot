// Type declarations for vendored @meowsora/bloub-core@3.0.0 headless engine.
export type ShapeId =
  | "circle"
  | "triangle"
  | "diamond"
  | "squircle"
  | "capsule"
  | "hexagon"
  | "pebble"
  | "cloud"
  | "droplet"
  | "ghost"
  | "spark"
  | "pentagon"
  | "octopus"
  | "flower";

export type ExpressionId =
  | "natural"
  | "focus"
  | "curious"
  | "unsure"
  | "smile"
  | "surprise"
  | "concern"
  | "firm"
  | "drowsy";

export type StateId = "idle" | "listen" | "think" | "work" | "speak" | "sleep";

export type ActionId =
  | "nod"
  | "shake"
  | "tilt"
  | "glance"
  | "startle"
  | "hop"
  | "laugh"
  | "wink"
  | "peek"
  | "stretch";

export type View = "auto" | "center" | "up" | "side";
export type ActionDirection = "left" | "right";
export type Theme = "light" | "dark";
export type ColorId =
  | "ink"
  | "brown"
  | "red"
  | "orange"
  | "amber"
  | "green"
  | "turquoise"
  | "blue"
  | "purple"
  | "pink"
  | "gray";

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface HeadGaze {
  readonly yaw: number;
  readonly pitch: number;
  readonly roll: number;
}

export interface EyeShape {
  readonly width: number;
  readonly height: number;
  readonly tilt: number;
  readonly open: number;
  readonly bend?: number | undefined;
  readonly dy?: number | undefined;
  readonly oval?: number | undefined;
}

export interface Face {
  readonly gaze: HeadGaze;
  readonly gap: number;
  readonly eyes: readonly [EyeShape, EyeShape];
}

export interface Expression extends Face {
  readonly id: ExpressionId;
}

export interface ShapeGeometry {
  readonly radii: readonly number[];
  readonly safeRadii?: readonly number[] | undefined;
  readonly zoom: number;
  readonly shiftY: number;
  readonly faceY?: number | undefined;
  readonly travel?: readonly [number, number] | undefined;
}

export interface Silhouette {
  readonly radii: readonly number[];
}

export interface Transform {
  readonly x: number;
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly roll: number;
}

export interface RenderedEye {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly matrix: readonly [number, number, number, number];
  readonly points: readonly Point[];
}

export interface Frame {
  readonly transform: Transform;
  readonly body: Silhouette;
  readonly eyes: readonly RenderedEye[];
}

export interface Look {
  readonly yaw?: number | undefined;
  readonly pitch?: number | undefined;
  readonly spin?: number | undefined;
  readonly mix?: number | undefined;
  readonly wander?: number | undefined;
  readonly blink?: number | undefined;
}

export interface EngineOptions {
  readonly state?: StateId | undefined;
  readonly face?: Face | undefined;
  readonly shape?: ShapeGeometry | undefined;
  readonly now?: number | undefined;
}

export interface AvatarEngine {
  setState(value: StateId, time: number): void;
  play(id: ActionId, time: number, direction?: ActionDirection): void;
  setShape(value: ShapeGeometry, time: number): void;
  setFace(value: Face, time: number): void;
  setLook(fields?: Look): void;
  setLevel(value: number | undefined, time?: number): void;
  sample(time: number, size?: number): Frame;
}

export interface PaletteColor {
  readonly id: ColorId;
  readonly light: string;
  readonly dark: string;
}

export interface StateMeta {
  readonly id: StateId;
  readonly duration: number;
  readonly poster: number;
  readonly follow?: boolean | undefined;
}

export interface ActionMeta {
  readonly id: ActionId;
  readonly duration: number;
  posterFor(face?: Face): number;
  durationFor(face?: Face): number;
}

export declare const COLORS: readonly PaletteColor[];
export declare const DEFAULT_COLOR: ColorId;
export declare const EXPRESSIONS: readonly Expression[];
export declare const DEFAULT_EXPRESSION: ExpressionId;
export declare const DEFAULT_SHAPE: ShapeId;
export declare const DEFAULT_STATE: StateId;
export declare const STATES: readonly StateMeta[];
export declare const ACTIONS: readonly ActionMeta[];
export declare function createEngine(options?: EngineOptions): AvatarEngine;
export declare function expressionAt(expression: Face, view: View, size: number): Face;
