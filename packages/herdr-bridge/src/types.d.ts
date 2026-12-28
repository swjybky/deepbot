export type ProxyEnvProvider = () => NodeJS.ProcessEnv;

export interface HerdrBridgeOptions {
  dataDir: string;
  port?: number;
  resolveProxyEnv?: ProxyEnvProvider;
  piLiveExtensions?: boolean;
  piLiveHome?: string;
}

export interface HerdrBridgeHandle {
  url: string;
  token: string;
  port: number;
  close(): Promise<void>;
}

export declare const LOOPBACK_NO_PROXY: readonly ["localhost", "127.0.0.1", "::1"];
export declare const LOCAL_PROXY_VALUE_KEYS: readonly [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
];
export declare function mergeLoopbackNoProxy(
  ...sources: readonly (string | readonly string[] | undefined)[]
): string;
export declare function buildLocalTerminalProxyEnv(resolvedEnv: NodeJS.ProcessEnv): Record<string, string>;

export declare function coreEnv(
  env: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
  execPath?: string,
): NodeJS.ProcessEnv;

export interface CoreSetupOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  resolveEnv?: () => NodeJS.ProcessEnv;
  exists?: (file: string) => boolean;
  run?: (
    file: string,
    args: string[],
    opts: { timeout: number; env?: NodeJS.ProcessEnv; noTerminal?: boolean },
  ) => Promise<{ stdout: string; stderr: string }>;
  installer?: unknown;
  onChange?: () => void;
}

export declare class HerdrCoreSetup {
  constructor(opts?: CoreSetupOptions);
  binary(): string | null;
  start(): Promise<boolean>;
  install(): Promise<boolean>;
}

export interface CoreSourceOptions {
  home?: string;
  appSocket?: string;
  platform?: NodeJS.Platform;
  mirrorDir?: string;
  beforeLocalShell?: () => Promise<void>;
  localShellEnv?: () => Record<string, string> | undefined;
}

export declare class HerdrCoreSource {
  constructor(
    client: { call(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> },
    options?: CoreSourceOptions,
  );
  call(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  runLocalShell(opts?: {
    cwd?: string;
    labels?: Record<string, string>;
    keep?: boolean;
    noParent?: boolean;
    outliveParent?: boolean;
    env?: Record<string, string>;
  }): Promise<{ address: string }>;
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

export declare const PI_LIVE_EXTENSION_NAME: string;
export declare const PI_LIVE_MARKER: string;

export interface PiLiveMessage {
  at: number;
  message: { role?: string; timestamp?: number; content?: unknown };
}

export declare function piLiveDir(home?: string): string;
export declare function readPiLive(sessionId: string, home?: string): (PiLiveMessage & { mtimeMs: number }) | null;
export declare function syncPiLiveExtensions(on: boolean, home?: string): string[];

export declare class PiLiveFollow {
  constructor(file: string, sessionId: string, home?: string);
  finished(items: readonly { id: string }[]): void;
  next<T>(parse: (message: PiLiveMessage["message"]) => T[]): T[] | null;
}
