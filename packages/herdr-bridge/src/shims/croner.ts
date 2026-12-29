// Minimal croner shim (only referenced by keep-going.ts for cron next-run estimation).
export class Cron {
  constructor(_expr: string, _opts?: Record<string, unknown>) {}
  nextRun(): Date | null {
    return null;
  }
  stop(): void {}
}
