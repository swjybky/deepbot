export interface HerdrBridgeOptions {
  dataDir: string;
  port?: number;
}

export interface HerdrBridgeHandle {
  url: string;
  token: string;
  port: number;
  close(): Promise<void>;
}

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

export declare class FastLaunchCoordinator {
  constructor(deps: FastLaunchDeps);
  cancelPane(paneId: string): void;
  dispose(): void;
  statusForPane(paneId: string): FastLaunchStatus;
  shouldCoordinatePrompt(target: string): boolean;
  launch(rawBody: unknown): Promise<FastLaunchResponse>;
  coordinatePrompt(params: Record<string, unknown>): Promise<FastLaunchResponse>;
}

export function startHerdrBridge(options: HerdrBridgeOptions): Promise<HerdrBridgeHandle>;
