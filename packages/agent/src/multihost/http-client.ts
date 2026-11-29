import { readHttpText, requestHttp } from "../runtime/http.ts";
import { isRecord } from "../wire-values.ts";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export class CoordinatorHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function coordinatorRequest<T extends Record<string, unknown>>(params: {
  baseUrl: string;
  path: string;
  method: "GET" | "POST";
  token?: string;
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<T> {
  const url = new URL(params.path, params.baseUrl);
  const headers: Record<string, string> = { accept: "application/json" };
  if (params.token) headers.authorization = `Bearer ${params.token}`;
  if (params.body !== undefined) headers["content-type"] = "application/json";

  let response: Response;
  try {
    response = await requestHttp(
      url,
      {
        method: params.method,
        headers,
        ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      },
      params.timeoutMs ?? 8_000,
    );
  } catch (error) {
    throw new CoordinatorHttpError(0, "COORDINATOR_UNREACHABLE", `无法连接协调服务：${error instanceof Error ? error.message : String(error)}`);
  }

  const raw = await readHttpText(response, MAX_RESPONSE_BYTES, "协调服务响应过大");
  let parsed: unknown = {};
  if (raw.trim()) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new CoordinatorHttpError(response.status, "INVALID_RESPONSE", `协调服务返回无效响应（HTTP ${response.status}）`);
    }
  }
  const obj = isRecord(parsed) ? parsed : {};
  if (!response.ok || obj.ok === false) {
    const code = typeof obj.code === "string" ? obj.code : `HTTP_${response.status}`;
    const message = typeof obj.message === "string" ? obj.message : `协调服务请求失败（${code}）`;
    throw new CoordinatorHttpError(response.status, code, message, obj);
  }
  return obj as T;
}
