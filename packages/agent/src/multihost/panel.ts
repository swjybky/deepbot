import { createHash } from "node:crypto";
import { DEFAULT_BOT_MAX_CONCURRENT } from "../defaults.ts";
import { PANEL_LIST_TOPICS, type Artifact, type Bot, type PanelQuery, type PanelResult, type PanelRow, type PanelSection, type Report, type Routine, type Snapshot, type Work } from "../protocol.ts";
import { panelQuery } from "../wire.ts";
import type { AppMultihostBridge } from "./manager.ts";
import { isDoneWork, isRunningWork } from "./peer-directory.ts";
import { ownerOnly, shareWorkBelongsToBot } from "./share-access.ts";

type PanelSource = Pick<AppMultihostBridge, "readPanelState" | "readPanelReports" | "readLocalState" | "readLocalArtifactPreview">;
type PanelAccess =
  | { kind: "account"; active: () => boolean; fileRefs: boolean }
  | { kind: "guest"; active: () => boolean; assertOwner: (bot: Bot) => void };
const PAGE = 16;
const HOLD_MS = 6000;
const TTL_MS = 30000;
export const panelKey = (row: PanelRow) => row.kind + ":" + row.id;
const preview = (text: string) => text.slice(0, 192).replace(/\s+/g, " ").trim().slice(0, 72);
const group = (title: string, rows: string[]): PanelSection => ({ title, rows });
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 24);
type Window = { rows: PanelRow[]; more: boolean; sections: PanelSection[]; moreRoutines: boolean };
type Watch = { botId: string; scope: string; count: number; version: string; window?: Window; wake?: () => void; expiry?: NodeJS.Timeout; serial: number };
const status = { queued: "排队", running: "进行中", waiting: "等待", review: "待检查", done: "完成", failed: "失败", cancelled: "已取消" };
const publicText = (s: string) => s
  .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?-----END [\w ]*PRIVATE KEY-----/gi, "〔已隐藏〕")
  .replace(/\b(Bearer\s+|(?:api[_-]?key|password|secret|token|密码|密钥)\s*[:=：]\s*)[^\s,;，；]+/gi, "$1〔已隐藏〕")
  .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{16,})/g, "〔已隐藏〕")
  .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1");

const sharedText = (s: string) => publicText(s)
  .replace(/((?:\b(?:[\w-]+[_-])?(?:api[_-]?key|access[_-]?key|authorization|cookie|password|passwd|secret|token)\b|密码|密钥|令牌)["']?\s*[:=：]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n,;，；]+)/gi, "$1〔已隐藏〕")
  .replace(/(https?:\/\/[^\s<>()?#]+)[?#][^\s<>()]*/gi, "$1")
  .replace(/\b(?:t3code|deepbot|file):\/\/[^\s<>()]+/gi, "〔链接已隐藏〕")
  .replace(/(^|[\s([="'：:])(?:~?\/(?!\/)|[a-z]:[\\/]|\\\\)[^\s<>()[\]{}"'，；]+/gim, "$1〔文件路径〕");
const sharedArtifactName = (a: Artifact) => a.url && a.name === a.url ? "外部链接" : sharedText(a.name);
const botWorks = (s: Snapshot, b: Bot, guest: boolean) =>
  s.works.filter(w => guest ? shareWorkBelongsToBot(w, b) : w.ownerBotId === b.id);
const formatPanelTime = (ms: number): string => {
  if (!Number.isFinite(ms)) return "未知时间";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
function routineRowState(r: Routine, workTitle: string | undefined): string {
  if (r.trigger.kind === "schedule") {
    return r.enabled ? "定时 · 已启用" : "已暂停";
  }
  if (r.settlement) {
    switch (r.settlement.reason) {
      case "triggered": return "已触发";
      case "work_failed": return "上游失败已停用";
      case "work_cancelled": return "上游取消已停用";
      case "work_missing": return "关联事项缺失已停用";
    }
  }
  if (r.enabled) return `等待「${workTitle ?? "关联事项"}」完成`;
  return "已暂停";
}
function relayShortState(r: Routine): string {
  if (r.settlement?.reason === "triggered") return "已触发";
  if (r.settlement) return "已停用";
  return r.enabled ? "等待中" : "已暂停";
}
function upcomingRoutineRowText(
  r: Routine,
  title: (text: string) => string,
  worksById: ReadonlyMap<string, Work>,
): string {
  const name = title(r.name);
  if (r.trigger.kind === "schedule") {
    return name + (r.enabled ? "" : " · 已暂停");
  }
  const upstream = worksById.get(r.trigger.workId);
  const workLabel = title(upstream?.title ?? "关联事项");
  return r.enabled
    ? `${name} · 等待「${workLabel}」完成`
    : `${name} · 等待「${workLabel}」 · 已暂停`;
}
function workRelaySection(s: Snapshot, b: Bot, w: Work, guest: boolean): PanelSection | undefined {
  const textFor = (raw: string) => preview(guest ? sharedText(raw) : raw);
  const linked = s.routines.filter(
    r => r.botId === b.id && r.trigger.kind === "work_done" && r.trigger.workId === w.id,
  );
  if (!linked.length) return undefined;
  // Never include routine.prompt here; guests only see sanitized routine name and short status.
  return group("完成后接力", linked.map(r => `${textFor(r.name)} · ${relayShortState(r)}`));
}
const listMatch: Partial<Record<PanelQuery["topic"], (work: Work) => boolean>> = {
  activity: w => w.state === "open",
  ended: w => w.state === "ended",
  running: isRunningWork,
  done: isDoneWork,
};

function summary(s: Snapshot, b: Bot, label: string, topic: PanelQuery["topic"], count: number, guest: boolean): Window {
  const title = (s: string) => preview(guest ? sharedText(s) : s);
  const rows: PanelRow[] = [];
  const sections: PanelSection[] = [];
  let moreRoutines = false;
  const matches = listMatch[topic];
  if (matches) {
    const time = (w: Work) => topic === "done" ? w.updatedAt : w.createdAt;
    for (const w of botWorks(s, b, guest).filter(matches).sort((a, b) => time(b) - time(a) || a.id.localeCompare(b.id)).slice(0, count + 1)) {
      rows.push({ id: w.id, kind: "work", title: title(w.title), state: status[w.phase], revision: w.revision });
    }
    if (topic === "activity") {
      const allBotRoutines = s.routines.filter(r => r.botId === b.id);
      const activeRoutines = allBotRoutines.filter(r => !r.settlement);
      const worksById = new Map(botWorks(s, b, guest).map(w => [w.id, w]));
      sections.push(
        group("即将进行", activeRoutines.slice(0, 8).map(r => upcomingRoutineRowText(r, title, worksById))),
        group("电脑", [label]),
      );
      moreRoutines = activeRoutines.length > 8 || allBotRoutines.some(r => Boolean(r.settlement));
    }
  } else if (topic === "routines") {
    const worksById = new Map(botWorks(s, b, guest).map(w => [w.id, w]));
    const botRoutines = s.routines.filter(r => r.botId === b.id);
    const ordered = [
      ...botRoutines.filter(r => !r.settlement),
      ...botRoutines.filter(r => Boolean(r.settlement)),
    ];
    for (const r of ordered.slice(0, count + 1)) {
      const workTitle = r.trigger.kind === "work_done"
        ? (() => {
            const w = worksById.get(r.trigger.workId);
            return w ? title(w.title) : undefined;
          })()
        : undefined;
      rows.push({ id: r.id, kind: "routine", title: title(r.name), state: routineRowState(r, workTitle) });
    }
  } else {
    const workIds = new Set(botWorks(s, b, guest).map(w => w.id));
    const memories = s.memories.filter(m => m.botId === b.id), artifacts = s.artifacts.filter(a => workIds.has(a.workId));
    for (let i = 0; rows.length <= count && i < Math.max(memories.length, artifacts.length); i++) {
      const m = memories[i], a = artifacts[i];
      if (m) rows.push({ id: m.id, kind: "memory", title: title(m.text), revision: m.revision });
      if (a) rows.push({ id: a.id, kind: "artifact", title: preview(guest ? sharedArtifactName(a) : a.name) });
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

const shareableReport = (r: Report) => !r.remoteRequest && !r.action && !r.botApproved && !r.approvalAudit && !r.herdrPermission &&
  (r.kind === "ready" || r.kind === "artifact" || r.kind === "failed");

function sharedWorkDetail(s: Snapshot, b: Bot, w: Work, reports: Report[], artifacts: Artifact[]): PanelResult {
  const privateProgress = w.phase === "waiting" ||
    reports.some(r => !shareableReport(r) && r.text === w.progress) ||
    w.botApprovals?.some(text => w.progress === text || w.progress.startsWith(text + "\n"));
  const workDone = isDoneWork(w), shareableReports = reports.filter(shareableReport);
  const result = workDone ? s.messages.findLast(m => m.threadId === b.threadId && m.workId === w.id && m.kind === "result" &&
    m.author.kind === "bot" && m.author.id === b.id)?.text ?? shareableReports.findLast(r => r.kind === "ready")?.text : undefined;
  const criteria = w.criteria.map((c) => c.trim()).filter(Boolean);
  const sections = [
    group("事项", [sharedText(w.title), status[w.phase]]),
    ...(result ? [group("结果", [sharedText(result)])] : []),
    group("目标", [sharedText(w.goal)]),
    ...(criteria.length ? [group("验收标准", criteria.map(sharedText))] : []),
    group("进展", w.progress ? [privateProgress ? "等待确认" : sharedText(w.progress)] : []),
  ];
  const reportsText = shareableReports.filter(r => r.text !== result).map(r => sharedText(r.text));
  if (reportsText.length) sections.push(group("报告", reportsText));
  const relaySection = workRelaySection(s, b, w, true);
  if (relaySection) sections.push(relaySection);
  return { version: "item", reset: true, sections, workDone,
    files: artifacts.map(a => ({ artifactId: a.id, name: sharedArtifactName(a), hasFile: false })) };
}

async function item(bridge: PanelSource, s: Snapshot, b: Bot, q: PanelQuery, access: PanelAccess): Promise<PanelResult> {
  const guest = access.kind === "guest", fileRefs = access.kind === "account" && access.fileRefs;
  const textFor = guest ? sharedText : (s: string) => s;
  let files: PanelResult["files"];
  let sections: PanelSection[] = [], image: string | undefined;
  if (q.topic === "configuration") {
    const members = b.memberBotIds ?? [];
    const modelName = s.modelConfigs.find(m => m.id === b.modelConfigId)?.name;
    const enabledSkillRows = !guest && b.skillIds?.length
      ? b.skillIds.map(id => {
          const found = s.skills?.find(skill => skill.id === id);
          if (!found) return `${id}（已缺失）`;
          return found.health === "ready" ? found.name : `${found.name}（${found.reason ?? "不可用"}）`;
        })
      : [];
    sections = [
      ...(!guest && b.supervisor ? [group("主管", s.bots.filter(m => members.includes(m.id)).map(m => m.name))] : []),
      group("名字", [textFor(b.name)]), group("人设与工作要求", b.instructions ? [(guest ? sharedText : publicText)(b.instructions)] : []),
      group("模型配置", [textFor(modelName ?? "未设置")]),
      group("事项并发上限", [String(b.maxConcurrent ?? DEFAULT_BOT_MAX_CONCURRENT)]),
      group("规矩", s.rules.filter(r => r.botId === b.id).map(r => textFor(r.name))),
      ...(enabledSkillRows.length ? [group("已启用技能", enabledSkillRows)] : []),
      ...(!guest && s.settings.permissions.files ? [group("文件夹", [b.workspace, s.sharedFolder, ...b.folders].filter(Boolean))] : []),
    ];
  } else if (q.topic === "work") {
    const w = botWorks(s, b, guest).find(w => w.id === q.item);
    if (!w) throw new Error("此 Bot 没有该事项");
    const reports = await bridge.readPanelReports?.(s.assignments.filter(a => a.workId === w.id).map(a => a.id)) ?? [];
    const artifacts = s.artifacts.filter(a => a.workId === w.id);
    if (guest) return sharedWorkDetail(s, b, w, reports, artifacts);
    const criteria = w.criteria.map((c) => c.trim()).filter(Boolean);
    sections = [
      group(w.title, [status[w.phase]]),
      group("目标", [w.goal]),
      ...(criteria.length ? [group("验收标准", criteria)] : []),
      group("进展", w.progress ? [w.progress] : []),
      group("报告", reports.map(r => r.text)),
    ];
    const relaySection = workRelaySection(s, b, w, false);
    if (relaySection) sections.push(relaySection);
    if (fileRefs) files = artifacts.map(a => ({ artifactId: a.id, name: a.name, hasFile: !!a.path }));
    else sections.push(group("产物", artifacts.map(a => a.name)));
  } else if (q.topic === "approvals") {
    if (guest) throw ownerOnly();
    return { version: "item", reset: true, sections: [] };
  } else if (q.topic === "routine") {
    // Privacy boundary: guests must never read private routine.prompt or detailed routine configuration.
    if (guest) throw ownerOnly();
    const r = s.routines.find(item => item.id === q.item && item.botId === b.id);
    if (!r) throw new Error("此 Bot 没有该例行");
    const work = r.trigger.kind === "work_done"
      ? (() => {
          const targetWorkId = r.trigger.workId;
          return s.works.find(item => item.id === targetWorkId && item.ownerBotId === b.id);
        })()
      : undefined;
    const triggerRows = r.trigger.kind === "schedule"
      ? [
          "按时间",
          `下次运行：${formatPanelTime(r.trigger.nextRunAt)}`,
          r.trigger.intervalMs ? `每 ${r.trigger.intervalMs / 60000} 分钟重复` : "仅运行一次",
        ]
      : [
          "事项完成后（一次）",
          work ? `上游事项：${work.title}（${status[work.phase]}）` : "上游事项：不存在",
        ];
    const historyRows: string[] = [];
    if (r.settlement) {
      const reasonMap = {
        triggered: "已一次性触发",
        work_failed: "上游事项失败，已自动停用",
        work_cancelled: "上游事项取消，已自动停用",
        work_missing: "关联事项不存在，已自动停用",
      } as const;
      historyRows.push(`${reasonMap[r.settlement.reason]}（${formatPanelTime(r.settlement.at)}）`);
    } else if (r.lastRunAt !== undefined) {
      historyRows.push(`最近触发：${formatPanelTime(r.lastRunAt)}`);
    } else {
      historyRows.push("尚未触发");
    }
    sections = [
      group("名称与状态", [r.name, routineRowState(r, work?.title)]),
      group("触发方式", triggerRows),
      group("任务说明", [r.prompt]),
      group("执行记录", historyRows),
    ];
  } else if (q.topic === "memory") {
    const m = s.memories.find(m => m.id === q.item && m.botId === b.id);
    if (!m) throw new Error("此 Bot 没有该记忆");
    sections = [group("记住的事", [textFor(m.text)])];
  } else {
    const a = s.artifacts.find(a => a.id === q.item);
    if (!a || !botWorks(s, b, guest).some(w => w.id === a.workId)) throw new Error("此 Bot 没有该资料");
    if (guest) {
      const rows = a.text ? [sharedText(a.text)] : [];
      if (a.path) rows.push("文件需通过已授权的聊天附件查看");
      return { version: "item", reset: true, sections: [group(sharedArtifactName(a), rows)] };
    }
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

/** Snapshot events wake conditional reads. Only list summaries are kept by the subscription. */
export class PanelHub {
  private watches = new Map<string, Watch>();
  private generation = 0;
  private closed = new Map<string, ReturnType<typeof setTimeout>>();
  private drop(key: string) {
    const watch = this.watches.get(key);
    this.watches.delete(key);
    if (watch) { clearTimeout(watch.expiry); watch.wake?.(); }
  }
  notify(botId?: string) {
    ++this.generation;
    for (const watch of this.watches.values()) {
      if (botId === undefined || watch.botId === botId) watch.wake?.();
    }
  }
  forget(viewer?: string) {
    const matches = (key: string) => viewer === undefined || key.startsWith(viewer + "/");
    for (const key of this.watches.keys()) if (matches(key)) this.drop(key);
    for (const [key, timer] of this.closed) if (matches(key)) { clearTimeout(timer); this.closed.delete(key); }
  }
  async read(bridge: PanelSource, viewer: string, hostId: string, label: string, botId: string, epoch: number,
    q: PanelQuery, access: PanelAccess): Promise<PanelResult> {
    if (!panelQuery(q) || !/^[\w-]{8,80}$/.test(q.watch) || (q.item?.length ?? 0) > 512 || !access.active()) throw new Error("查看授权无效");
    const scope = JSON.stringify([botId, epoch, q.topic, q.item, q.watch]);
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
      if (!access.active() || !b) throw new Error("Bot 归属或查看授权已变化");
      if (access.kind === "guest") access.assertOwner(b);
      return { s, b };
    };
    const guest = access.kind === "guest";
    const liveWork = guest && q.topic === "work";
    if (!liveWork && !PANEL_LIST_TOPICS.some(topic => topic === q.topic)) {
      const { s, b } = await local();
      const result = await item(bridge, s, b, q, access);
      await local();
      return result;
    }
    if (prev?.scope !== scope) {
      this.drop(key);
      const sameViewer = [...this.watches.keys()].filter(k => k.startsWith(viewer + "/"));
      if (sameViewer.length >= 4) this.drop(sameViewer[0]!);
      prev = { botId, scope, count: PAGE, version: "", serial: 0 };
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
        if (liveWork) {
          const work = s.works.find(work => work.id === q.item && shareWorkBelongsToBot(work, b));
          if (!work) throw new Error("此 Bot 没有该事项");
          const version = digest([work.revision, work.updatedAt]);
          if (version !== q.after) {
            const result = await item(bridge, s, b, q, access);
            await local();
            if (this.watches.get(key) !== w || w.serial !== serial) return { version: "" };
            if (generation !== this.generation && Date.now() < deadline) continue;
            return { ...result, version };
          }
          if (Date.now() >= deadline) return { version, workDone: isDoneWork(work) };
        } else {
          const current = summary(s, b, label, q.topic, w.count, guest), version = digest(current);
          if (!old || q.next || version !== q.after || Date.now() >= deadline) {
            w.version = version; w.window = current;
            return delta(old, current, version);
          }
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
