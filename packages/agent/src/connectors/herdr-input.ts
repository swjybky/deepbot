import { setTimeout as delay } from "node:timers/promises";
import type { WorkInputDelivery } from "../protocol.ts";
import { errorMessage, isRecord } from "../wire-values.ts";
import { hasPinnedAgyQueue, isAgyProgram, type HerdrConfig } from "./herdr-agents.ts";
import { type HerdrConnector, hcError, hcFailure, isHcUnsettledStartupError, parseJson } from "./herdr.ts";

// A remote core may report its local tN. All commands still use the original machine/tN route.
export function sameHerdrAddress(target: string, reported: unknown) {
  return reported === target || (target.includes("/") && reported === target.split("/").at(-1));
}

export class HerdrInputNotWritten extends Error {}

export type AgyInput = {
  send(text: string): ReturnType<HerdrConnector["runHc"]>;
  confirm(text: string, receipt: unknown): Promise<WorkInputDelivery | undefined>;
};

const CONFIRM_MS = 3_000;
const POLL_MS = 100;
const SHORTCUT = " (alt+m to send immediately)";
const SENDING = "  ⎿  Sending to agent...";
type QueueRow = { preview: string; sending: boolean };
type Editor = { draft: string; rows: QueueRow[]; shortcut: boolean };

/** Only the tray attached to the bottom editor is live. A clipped tray cannot establish which messages Alt+M affects. */
function readEditor(text: string, working: boolean): Editor | undefined {
  const lines = text.trimEnd().split("\n").map(line => line.trimEnd());
  const footer = lines.pop() ?? "";
  const border = lines.pop();
  if (!border || !/^─{8,}$/.test(border)) return;
  const editor = lines.lastIndexOf(border);
  if (editor < 0) return;
  const prompt = lines[editor + 1];
  if (!prompt || !/^>(?: |$)/.test(prompt)) return;
  const draft = [prompt.slice(1).replace(/^ /, ""), ...lines.slice(editor + 2)].join("\n");
  let row = editor - 1;
  const rows: QueueRow[] = [];
  let shortcut = false;
  if (/^\s*Press up to edit queued messages(?:\s{2,}.*)?$/.test(footer)) {
    if (!working) return;
    while (row >= 0) {
      const sending = lines[row] === SENDING;
      if (sending) row--;
      const entry = lines[row];
      if (!entry?.startsWith("▸ ")) {
        if (sending) return;
        break;
      }
      const hint = !rows.length && !sending && entry.endsWith(SHORTCUT);
      if (hint) shortcut = true;
      rows.push({ preview: hint ? entry.slice(2, -SHORTCUT.length) : entry.slice(2), sending });
      row--;
    }
    if (!rows.length || !lines.slice(0, row + 1).some(line => line.trim()) || /^\s*(?:⎿|…|\.\.\.)/.test(lines[row] ?? "")) return;
    rows.reverse();
  } else {
    const emptyFooter = working ? /^esc to cancel(?:\s{2,}.*)?$/ : /^\? for shortcuts(?:\s{2,}.*)?$/;
    if (!emptyFooter.test(footer) || lines[row]?.startsWith("▸ ") || lines[row] === SENDING) return;
  }
  return { draft, rows, shortcut };
}

// The tray shows only the first line of a multiline message and clips long lines to terminal width.
function matchesNewPreview(preview: string, text: string) {
  if (preview === text) return true;
  if (!preview.endsWith("...")) return false;
  const prefix = preview.slice(0, -3);
  const [firstLine] = text.split(/\r?\n/, 1);
  if (!prefix.trim() || !firstLine?.startsWith(prefix)) return false;
  if (firstLine === prefix) return firstLine !== text;
  return Array.from(prefix.trim()).length >= 32;
}

function sameQueuePrefix(before: QueueRow[], after: QueueRow[]) {
  return before.every((old, index) => {
    const next = after[index];
    if (!next || next.sending !== old.sending) return false;
    // When the old last row loses its shortcut hint it can display more of the same clipped text.
    return old.preview === next.preview || (index === before.length - 1 && old.preview.endsWith("...")
      && Array.from(old.preview.slice(0, -3).trim()).length >= 32 && next.preview.startsWith(old.preview.slice(0, -3)));
  });
}

export async function prepareAgyInput(
  connector: HerdrConnector, config: HerdrConfig, terminal: string, info: unknown, delivery: WorkInputDelivery,
): Promise<AgyInput | undefined> {
  if (!isRecord(info)) throw new Error("Herdr 无法确认目标终端");
  const foreground = isRecord(info.foreground) ? info.foreground : undefined;
  const status = isRecord(info.status) ? info.status : undefined;
  if (status?.app !== "antigravity" && !isAgyProgram(foreground?.name)) return undefined;
  if (!sameHerdrAddress(terminal, info.address) || info.state !== "live" || !isAgyProgram(foreground?.name)
    || status?.app !== "antigravity" || typeof foreground?.pid !== "number" || typeof info.turn !== "number") {
    throw new Error("Herdr 无法确认当前前台是目标 Antigravity 进程");
  }
  const { state, kind } = status;
  if ((state !== "working" && state !== "idle" && state !== "done") || kind === "permission" || kind === "question") {
    throw new Error("Antigravity 当前状态不允许发送补充");
  }
  const working = state === "working";
  if (working && delivery === "queue" && !hasPinnedAgyQueue(foreground.argv)) {
    throw new Error("旧 Antigravity 会话未确认使用排队设置，本轮工作结束前暂不发送补充");
  }
  const pid = foreground.pid;
  const turn = info.turn;
  async function checkTurn() {
    const live = await connector.hcJson(config, ["get", "--json", "--", terminal]);
    if (!isRecord(live) || !sameHerdrAddress(terminal, live.address) || live.state !== "live" || live.turn !== turn
      || !isRecord(live.status) || live.status.app !== "antigravity" || live.status.state !== state
      || live.status.kind === "permission" || live.status.kind === "question"
      || !isRecord(live.foreground) || !isAgyProgram(live.foreground.name) || live.foreground.pid !== pid) {
      throw new Error("Herdr 的前台、工作状态或轮次已变化");
    }
  }
  async function screen() {
    const value = await connector.hcJson(config, ["read", "--lines", "0", "--json", "--", terminal]);
    if (!isRecord(value) || value.how !== "screen" || value.complete !== true || typeof value.text !== "string") {
      throw new Error("Herdr 没有返回当前终端的完整可见屏幕");
    }
    return readEditor(value.text, working);
  }
  async function beforeSend() {
    const before = await screen();
    if (!before || before.draft) throw new Error("Herdr 无法确认当前输入框为空");
    if (delivery === "immediate" && before.rows.length) throw new Error("已有其他待发送补充，无法确认仅提升本条");
    await checkTurn();
    return before.rows;
  }
  let original = await beforeSend();

  return {
    async send(text) {
      // hc accepts only idle and working for --if. A done turn uses ordinary send after the editor and turn check.
      const args = ["send", ...(state === "done" ? [] : ["--if", state]), "--json", "--", terminal, text];
      // Core can refuse without typing during startup. Retry only that explicit refusal against the same turn.
      const deadline = Date.now() + 12_000;
      for (;;) {
        const result = await connector.runHc(config, args, 90_000).catch(error => {
          throw new Error(`补充的正文发送结果未确认：${errorMessage(error)}`);
        });
        if (result.code === 0) return result;
        const unsettled = isHcUnsettledStartupError(result);
        if (!unsettled || Date.now() >= deadline) {
          if (unsettled || result.code === 9 || hcFailure(result)?.kind === "status_mismatch") {
            throw new HerdrInputNotWritten(`当前轮次未写入补充：${hcError(result)}`);
          }
          throw new Error(`补充的正文发送结果未确认：${hcError(result)}`);
        }
        await delay(200);
        try { original = await beforeSend(); }
        catch (error) { throw new HerdrInputNotWritten(`补充没有写入：${errorMessage(error)}`); }
      }
    },
    async confirm(text, receipt) {
      if (!working) return;
      if (!isRecord(receipt) || receipt.turn !== turn) throw new Error("Herdr 未返回同一工作轮次的正文发送回执");
      let phase: "submitted" | "pending" | "promoted" = "submitted";
      let deadline = Date.now() + CONFIRM_MS;
      for (;;) {
        await checkTurn();
        const editor = await screen();
        const newest = editor?.rows.at(-1);
        const appended = editor && newest && editor.rows.length === original.length + 1
          && sameQueuePrefix(original, editor.rows) && matchesNewPreview(newest.preview, text);
        if (editor && !editor.draft && appended) {
          if (newest.sending) {
            if (delivery === "queue") throw new Error("本条已经开始发送，无法确认排队");
            await checkTurn();
            return delivery;
          }
          if (editor.shortcut) {
            if (delivery === "queue") {
              await checkTurn();
              return delivery;
            }
            if (phase === "submitted") { phase = "pending"; continue; }
            if (phase === "pending") {
              // A second read protects against a human edit or an automatic promotion before the key.
              if (Date.now() >= deadline) throw new Error("发送快捷键前，当前队列核验超时");
              const result = await connector.runHc(config, ["keys", "--json", "--", terminal, "alt+m"], 15_000);
              if (result.code !== 0) throw new Error(`Alt+M 按键结果未确认：${hcError(result)}`);
              const applied = parseJson(result.stdout);
              if (!isRecord(applied) || applied.status !== "working" || applied.turn !== turn) {
                throw new Error("Alt+M 回执未确认在同一工作轮次执行");
              }
              phase = "promoted";
              deadline = Date.now() + CONFIRM_MS;
              continue;
            }
          }
        }
        if (phase === "pending") {
          throw new Error("发送快捷键前，输入框或待发送队列已变化");
        }
        if (editor?.draft && editor.draft !== text) throw new Error("输入框已有其他草稿");
        if (editor && !appended && (editor.rows.length !== original.length || !sameQueuePrefix(original, editor.rows))) {
          throw new Error("待发送队列与本次补充不匹配");
        }
        if (Date.now() >= deadline) {
          throw new Error(phase === "promoted" ? "Alt+M 后未确认本条显示 Sending to agent" : "未在当前输入框上方确认这条待发送补充");
        }
        await delay(POLL_MS);
      }
    },
  };
}
