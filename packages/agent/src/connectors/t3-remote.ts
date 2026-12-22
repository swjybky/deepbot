import type { Command } from "../protocol.ts";
import { fingerprint } from "../runtime/fingerprint.ts";
import { type RemoteT3Config } from "./config.ts";
import { parseT3Link, redeemT3Code, remoteT3Endpoint, t3Environment } from "./t3-pairing.ts";
import { T3CodeConnector } from "./t3code.ts";

export type RemoteT3Command = Extract<Command, { type: "connector.t3.link" | "connector.t3.save" | "connector.t3.connect" }>;

const RESERVED_NAMES = ["self", "t3", "t3 code", "t3code", "bot 自己", "codex acp", "acp", "hermes"];

export function remoteT3Connector(dataDir: string, config: RemoteT3Config, previous?: T3CodeConnector) {
  const { id, name, environmentId, enabled, token, approvalToken, runtimeMode } = config;
  return new T3CodeConnector({
    dataDir, url: remoteT3Endpoint(config.url), token, approvalToken, runtimeMode,
    remote: { id, name, environmentId, enabled },
    // Local path grants cannot authorize actions on another computer.
  }, previous);
}

function nameTaken(name: string, id: string, names: { id: string; name: string }[]) {
  const lower = name.toLowerCase();
  return RESERVED_NAMES.includes(lower) ||
    names.some(entry => entry.id !== id && (entry.name.toLowerCase() === lower || entry.id.toLowerCase() === lower));
}

/** The computer's own name, numbered when another executor already uses it. */
function availableName(label: string | undefined, id: string, names: { id: string; name: string }[]) {
  const base = label?.replace(/\s+/g, " ").trim().slice(0, 70) || "远端 T3 Code";
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base} ${n}`;
    if (!nameTaken(name, id, names)) return name;
  }
}

export async function remoteT3Candidate(
  cmd: RemoteT3Command & { requestId: string },
  digest: string,
  saved: RemoteT3Config[],
  names: { id: string; name: string }[],
  signal: AbortSignal,
): Promise<RemoteT3Config> {
  const replay = saved.find(config => config.requestId === cmd.requestId);
  if (replay) {
    if (replay.digest !== digest) throw new Error("requestId 已被其他内容使用");
    return replay;
  }
  const request = { requestId: cmd.requestId, digest };
  if (cmd.type === "connector.t3.link") {
    const { endpoint: url, code } = parseT3Link(cmd.link);
    if (!code) throw new Error("这条地址没有授权码，请在那台电脑的 T3 Code 创建配对链接后粘贴");
    const { environmentId, label } = await t3Environment(url, signal);
    // A new link for a known computer renews it, keeping its name, permission and work history.
    const known = saved.find(config => config.environmentId === environmentId);
    const id = known?.id ?? `t3-remote-${fingerprint(cmd.requestId, 24)}`;
    return {
      id, url, environmentId, enabled: true, ...request,
      name: known?.name ?? availableName(label, id, names),
      runtimeMode: known?.runtimeMode ?? "approval-required",
      ...await redeemT3Code(url, code, signal),
    };
  }
  const previous = saved.find(config => config.id === cmd.connectorId);
  if (!previous) throw new Error("远端 T3 Code 执行器不存在");
  if (cmd.type === "connector.t3.connect") return { ...previous, ...request, enabled: cmd.enabled };
  const name = cmd.name === undefined ? previous.name : cmd.name.trim();
  if (!name || name.length > 80 || /[\r\n]/.test(name)) throw new Error("请输入有效的执行器名称");
  if (nameTaken(name, previous.id, names)) throw new Error("已有同名执行器，请使用不同名称");
  return { ...previous, ...request, name, runtimeMode: cmd.runtimeMode ?? previous.runtimeMode };
}
