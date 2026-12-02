import { existsSync, mkdirSync, readFileSync, renameSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { join } from "node:path";

const CLAUDE_SHIM = "@AGENTS.md\n";

function writeTextAtomically(targetPath: string, content: string) {
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tempPath, content, { encoding: "utf8" });
  renameSync(tempPath, targetPath);
}

function ensureClaudeShim(workspace: string) {
  const claudePath = join(workspace, "CLAUDE.md");
  if (!existsSync(claudePath)) {
    writeTextAtomically(claudePath, CLAUDE_SHIM);
  }
}

/**
 * Bidirectional loop-free synchronization between a Bot's `instructions` field
 * and `<bot.workspace>/AGENTS.md` (with `CLAUDE.md` @-import shim when absent).
 */
export class BotAgentsFileSync {
  private readonly lastKnown = new Map<string, string>();
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  /** Push UI/ledger `instructions` to `<workspace>/AGENTS.md`. */
  writeFromBot(workspace: string, instructions: string, ensureFiles: boolean): void {
    mkdirSync(workspace, { recursive: true });
    const agentsPath = join(workspace, "AGENTS.md");
    const hasFile = existsSync(agentsPath);
    if (!ensureFiles && !instructions.length && !hasFile) return;
    const currentDisk = hasFile ? readFileSync(agentsPath, "utf8") : undefined;
    if (currentDisk !== instructions) {
      writeTextAtomically(agentsPath, instructions);
    }
    this.lastKnown.set(workspace, instructions);
    if (ensureFiles || instructions.length > 0) {
      ensureClaudeShim(workspace);
    }
  }

  /** Reconcile `<workspace>/AGENTS.md` on boot or before a turn, returning authoritative instructions. */
  reconcile(workspace: string, instructions: string, ensureFiles: boolean): string {
    mkdirSync(workspace, { recursive: true });
    const agentsPath = join(workspace, "AGENTS.md");
    if (existsSync(agentsPath)) {
      const disk = readFileSync(agentsPath, "utf8");
      if (this.lastKnown.get(workspace) === undefined && disk === "" && instructions.length > 0) {
        writeTextAtomically(agentsPath, instructions);
        this.lastKnown.set(workspace, instructions);
        ensureClaudeShim(workspace);
        return instructions;
      }
      this.lastKnown.set(workspace, disk);
      if (ensureFiles || disk.length > 0) ensureClaudeShim(workspace);
      return disk;
    }
    if (ensureFiles || instructions.length > 0) {
      writeTextAtomically(agentsPath, instructions);
      this.lastKnown.set(workspace, instructions);
      ensureClaudeShim(workspace);
    }
    return instructions;
  }

  /** Maintain live directory watchers for active Bot workspaces that manage `AGENTS.md`. */
  syncWatchers(
    targets: readonly { workspace: string; watch: boolean }[],
    onDiskChange: (workspace: string, content: string) => void,
  ): void {
    if (this.closed) return;
    const wanted = new Set(targets.filter(t => t.watch).map(t => t.workspace));
    for (const [workspace, watcher] of this.watchers) {
      if (!wanted.has(workspace)) {
        watcher.close();
        this.watchers.delete(workspace);
        const timer = this.timers.get(workspace);
        if (timer) {
          clearTimeout(timer);
          this.timers.delete(workspace);
        }
      }
    }
    for (const workspace of wanted) {
      if (this.watchers.has(workspace)) continue;
      mkdirSync(workspace, { recursive: true });
      try {
        const watcher = watch(workspace, (_event, filename) => {
          if (this.closed) return;
          if (filename && filename !== "AGENTS.md") return;
          const prevTimer = this.timers.get(workspace);
          if (prevTimer) clearTimeout(prevTimer);
          this.timers.set(
            workspace,
            setTimeout(() => {
              this.timers.delete(workspace);
              if (this.closed) return;
              const agentsPath = join(workspace, "AGENTS.md");
              if (!existsSync(agentsPath)) return;
              let disk: string;
              try { disk = readFileSync(agentsPath, "utf8"); } catch { return; }
              if (this.lastKnown.get(workspace) === disk) return;
              this.lastKnown.set(workspace, disk);
              onDiskChange(workspace, disk);
            }, 100),
          );
        });
        watcher.on("error", () => { /* ignore transient fs watcher errors */ });
        this.watchers.set(workspace, watcher);
      } catch {
        // Platforms without fs.watch still reconcile synchronously before turns.
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
  }
}
