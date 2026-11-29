import { createHash } from "node:crypto";
import { DEFAULT_BOT_MAX_CONCURRENT } from "../defaults.ts";
import type { Bot, PanelQuery, PanelResult, PanelRow, PanelSection, Snapshot } from "../protocol.ts";
import { panelQuery } from "../wire.ts";
import type { AppMultihostBridge } from "./manager.ts";

type PanelSource = Pick<AppMultihostBridge, "readPanelState" | "readPanelReports" | "readLocalState" | "readLocalArtifactPreview">;
const PAGE = 16;
const HOLD_MS = 6000;
const TTL_MS = 30000;
export const panelKey = (row: PanelRow) => row.kind + ":" + row.id;
const preview = (text: string) => text.slice(0, 192).replace(/\s+/g, " ").trim().slice(0, 72);
const group = (title: string, rows: string[]): PanelSection => ({ title, rows });
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 24);
type Window = { rows: PanelRow[]; more: boolean; sections: PanelSection[]; moreRoutines: boolean };
type Watch = { scope: string; count: number; version: string; window?: Window; wake?: () => void; expiry?: NodeJS.Timeout; serial: number };
const status = { queued: "排队", running: "进行中", waiting: "等待", review: "待检查", done: "完成", failed: "失败", cancelled: "已取消" };
const publicText = (s: string) => s
  .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?-----END [\w ]*PRIVATE KEY-----/gi, "〔已隐藏〕")
  .replace(/\b(Bearer\s+|(?:api[_-]?key|password|secret|token|密码|密钥)\s*[:=：]\s*)[^\s,;，；]+/gi, "$1〔已隐藏〕")
  .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{16,})/g, "〔已隐藏〕")
  .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1");

function summary(s: Snapshot, b: Bot, label: string, topic: PanelQuery["topic"], count: number): Window {
  const works = s.works.filter(w => w.ownerBotId === b.id);
  const rows: PanelRow[] = [];
  const sections: PanelSection[] = [];
  let moreRoutines = false;
  if (topic === "activity" || topic === "ended") {
    for (const w of works.filter(w => (w.state === "ended") === (topic === "ended")).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)).slice(0, count + 1)) {
      rows.push({ id: w.id, kind: "work", title: preview(w.title), state: status[w.phase], revision: w.revision });
    }
    if (topic === "activity") {
      const routines = s.routines.filter(r => r.botId === b.id);
      sections.push(group("即将进行", routines.slice(0, 8).map(r => preview(r.name) + (r.enabled ? "" : " · 已暂停"))), group("电脑", [label]));
      moreRoutines = routines.length > 8;
    }
  } else if (topic === "routines") {
    for (const r of s.routines.filter(r => r.botId === b.id).slice(0, count + 1))
      rows.push({ id: r.id, kind: "routine", title: preview(r.name), state: r.enabled ? "已启用" : "已暂停" });
  } else {
    const workIds = new Set(works.map(w => w.id));
    const memories = s.memories.filter(m => m.botId === b.id), artifacts = s.artifacts.filter(a => workIds.has(a.workId));
    for (let i = 0; rows.length <= count && i < Math.max(memories.length, artifacts.length); i++) {
      const m = memories[i], a = artifacts[i];
      if (m) rows.push({ id: m.id, kind: "memory", title: preview(m.text), revision: m.revision });
      if (a) rows.push({ id: a.id, kind: "artifact", title: preview(a.name) });
    }
  }
  return { rows: rows.slice(0, count), more: rows.length > count, sections, moreRoutines };
}
function delta(old: Window | undefined, current: Window, version: string): PanelResult {
  if (!old) return { version, reset: true, ...current };
  const result: PanelResult = { version };
  const previous = new Map(old.rows.map(row => [panelKey(row), row]));
  const order = current.rows.map(panelKey);
  const changed = current.rows.filter(row => JSON.stringify(previous.get(panelKey(row))) !== JSON.stringify(row));
  if (changed.length) result.rows = changed;
  if (JSON.stringify([...previous.keys()]) !== JSON.stringify(order)) {
    result.order = order;
    const visible = new Set(order);
    result.remove = [...previous.keys()].filter(key => !visible.has(key));
  }
  if (current.more !== old.more) result.more = current.more;
  if (current.moreRoutines !== old.moreRoutines) result.moreRoutines = current.moreRoutines;
  if (JSON.stringify(current.sections) !== JSON.stringify(old.sections)) result.sections = current.sections;
  return result;
}

async function item(bridge: PanelSource, s: Snapshot, b: Bot, q: PanelQuery, fileRefs: boolean): Promise<PanelResult> {
  let files: PanelResult["files"];
  let sections: PanelSection[] = [], image: string | undefined;
  if (q.topic === "configuration") {
    const members = b.memberBotIds ?? [];
    sections = [
      ...(b.supervisor ? [group("主管", s.bots.filter(m => members.includes(m.id)).map(m => m.name))] : []),
      group("名字", [b.name]), group("人设与工作要求", b.instructions ? [publicText(b.instructions)] : []),
      group("模型配置", [s.modelConfigs.find(m => m.id === b.modelConfigId)?.name ?? "未设置"]),
      group("事项并发上限", [String(b.maxConcurrent ?? DEFAULT_BOT_MAX_CONCURRENT)]),
      group("规矩", s.rules.filter(r => r.botId === b.id).map(r => r.name)),
      ...(s.settings.permissions.files ? [group("文件夹", [b.workspace, s.sharedFolder, ...b.folders].filter(Boolean))] : []),
    ];
  } else if (q.topic === "work") {
    const w = s.works.find(w => w.id === q.item && w.ownerBotId === b.id);
    if (!w) throw new Error("此 Bot 没有该事项");
    const reports = await bridge.readPanelReports?.(s.assignments.filter(a => a.workId === w.id).map(a => a.id)) ?? [];
    sections = [group(w.title, [status[w.phase]]), group("目标", [w.goal]), group("验收标准", w.criteria),
      group("进展", w.progress ? [w.progress] : []), group("报告", reports)];
    const artifacts = s.artifacts.filter(a => a.workId === w.id);
    if (fileRefs) files = artifacts.map(a => ({ artifactId: a.id, name: a.name, hasFile: !!a.path }));
    else sections.push(group("产物", artifacts.map(a => a.name)));
  } else if (q.topic === "memory") {
    const m = s.memories.find(m => m.id === q.item && m.botId === b.id);
    if (!m) throw new Error("此 Bot 没有该记忆");
    sections = [group("记住的事", [m.text])];
  } else {
    const a = s.artifacts.find(a => a.id === q.item);
    if (!a || !s.works.some(w => w.id === a.workId && w.ownerBotId === b.id)) throw new Error("此 Bot 没有该资料");
    let text = a.text || a.url || "";
    if (fileRefs && (a.path || a.text !== undefined && !a.url)) {
      files = [{ artifactId: a.id, name: a.name, hasFile: !!a.path }];
      // Never put a file body in a panel response. A bounded description may coexist with the ID.
      text = a.path ? (a.text || a.url || "").slice(0, 4096) : "";
    }
    else if (!text && a.path) {
      if (!s.settings.permissions.files) throw new Error("归属电脑未授权读取文件");
      const { file } = await bridge.readLocalArtifactPreview(a.id);
      if (file.kind === "image") image = file.image;
      else text = file.text + (file.truncated ? "\n…（预览已截断）" : "");
    }
    sections = files && !text ? [] : [group(a.name, text ? [text] : [])];
  }
  return { version: "item", reset: true, sections, ...(files ? { files } : {}), ...(image ? { image } : {}) };
}

/** An authenticated viewer has at most one visible list. Snapshot events wake conditional reads;
 * only the displayed window is compared and no document bodies are retained by the subscription. */
export class PanelHub {
  private watches = new Map<string, Watch>();
  private generation = 0;
  private closed = new Map<string, ReturnType<typeof setTimeout>>();
  private drop(key: string) {
    const watch = this.watches.get(key);
    this.watches.delete(key);
    if (watch) { clearTimeout(watch.expiry); watch.wake?.(); }
  }
  notify() { ++this.generation; for (const watch of this.watches.values()) watch.wake?.(); }
  forget(viewer?: string) {
    const matches = (key: string) => viewer === undefined || key.startsWith(viewer + "/");
    for (const key of this.watches.keys()) if (matches(key)) this.drop(key);
    for (const [key, timer] of this.closed) if (matches(key)) { clearTimeout(timer); this.closed.delete(key); }
  }
  async read(bridge: PanelSource, viewer: string, hostId: string, label: string, botId: string, epoch: number,
    q: PanelQuery, authorized: () => boolean, fileRefs = false): Promise<PanelResult> {
    if (!panelQuery(q) || !/^[\w-]{8,80}$/.test(q.watch) || (q.item?.length ?? 0) > 512 || !authorized()) throw new Error("查看授权无效");
    const scope = JSON.stringify([botId, epoch, q.topic, q.watch]);
    const key = viewer + "/" + q.watch;
    let prev = this.watches.get(key);
    if (this.closed.has(key)) return { version: "" };
    if (q.close) {
      this.drop(key);
      const older = [...this.closed.keys()].filter(k => k.startsWith(viewer + "/"));
      if (older.length >= 32) { clearTimeout(this.closed.get(older[0]!)); this.closed.delete(older[0]!); }
      this.closed.set(key, setTimeout(() => this.closed.delete(key), TTL_MS).unref());
      return { version: "" };
    }
    const local = async () => {
      const s = bridge.readPanelState ? await bridge.readPanelState() : (await bridge.readLocalState()).snapshot;
      const b = s.bots.find(b => b.id === botId && !b.hidden && (!b.homeHostId || b.homeHostId === hostId) &&
        (!b.placement || b.placement === "active") && b.ownershipStatus !== "fenced_out" && b.ownershipStatus !== "promoted_superseded" && (b.ownerEpoch ?? 0) === epoch);
      if (!authorized() || !b) throw new Error("Bot 归属或查看授权已变化");
      return { s, b };
    };
    if (!["activity", "ended", "routines", "library"].includes(q.topic)) {
      const { s, b } = await local();
      const result = await item(bridge, s, b, q, fileRefs);
      await local();
      return result;
    }
    if (prev?.scope !== scope) {
      this.drop(key);
      const sameViewer = [...this.watches.keys()].filter(k => k.startsWith(viewer + "/"));
      if (sameViewer.length >= 4) this.drop(sameViewer[0]!);
      prev = { scope, count: PAGE, version: "", serial: 0 };
      this.watches.set(key, prev);
    }
    const w = prev, serial = ++w.serial;
    clearTimeout(w.expiry); w.wake?.();
    const match = Boolean(q.after && q.after === w.version);
    const old = match ? w.window : undefined;
    if (!match) w.count = PAGE;
    else if (q.next && old?.more) w.count += PAGE;
    const deadline = Date.now() + HOLD_MS;
    try {
      for (;;) {
        const generation = this.generation;
        const { s, b } = await local();
        if (this.watches.get(key) !== w || w.serial !== serial) return { version: "" };
        const current = summary(s, b, label, q.topic, w.count), version = digest(current);
        if (!old || q.next || version !== q.after || Date.now() >= deadline) {
          w.version = version; w.window = current;
          return delta(old, current, version);
        }
        if (generation !== this.generation) continue;
        await new Promise<void>(resolve => {
          const timer = setTimeout(finish, Math.max(1, deadline - Date.now()));
          function finish() { clearTimeout(timer); delete w.wake; resolve(); }
          w.wake = finish;
        });
      }
    } finally {
      if (this.watches.get(key) === w && w.serial === serial)
        w.expiry = setTimeout(() => this.drop(key), TTL_MS).unref();
    }
  }
}
