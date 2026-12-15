import type {
  T3CatalogModel,
  T3CatalogOption,
  T3CatalogProvider,
  T3ModelOption,
  T3ModelRequest,
  T3ModelSelection,
  T3RuntimeMode,
} from "../protocol.ts";
import { isArray, isRecord, oneOf } from "../wire-values.ts";

const runtimeModeValue = oneOf("approval-required", "auto-accept-edits", "auto", "full-access");

const THINKING_OPTION_KEYS = [
  "effort",
  "reasoningeffort",
  "thoughtlevel",
  "thinkinglevel",
  "thinking",
  "reasoning",
  "reasoninglevel",
  "thinkingeffort",
  "thoughteffort",
  "effortlevel",
] as const;

const THINKING_NAME_STEMS = new Set(["thinking", "thought", "think", "reasoning", "effort"]);

const NON_THINKING_NAME_TOKENS = new Set([
  "verbosity",
  "verbose",
  "speed",
  "priority",
  "quality",
  "resolution",
  "detail",
  "summary",
  "display",
  "visibility",
  "format",
  "safety",
  "tone",
  "service",
  "context",
  "window",
  "timeout",
  "concurrency",
  "retry",
  "log",
  "volume",
  "compression",
  "temperature",
  "creativity",
  "cost",
]);

const CORE_THINKING_VALUES = new Set([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "ultrathink",
]);

const AUX_THINKING_VALUES = new Set(["off", "none", "auto", "default", "t3:default"]);

function normalizeOptionKey(id: string): string {
  return id.toLowerCase().replace(/[\s_-]+/g, "");
}

function tokenizeOptionId(id: string): string[] {
  return id
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const PROVIDER_ALIASES: Record<string, string> = {
  "反重力": "antigravity",
  "反动力": "antigravity",
  "agy": "antigravity",
  "claude": "claudeAgent",
  "claude code": "claudeAgent",
};

const THINKING_LEVEL_ALIASES: Record<string, string> = {
  "关闭": "off",
  "无": "off",
  "极低": "minimal",
  "低": "low",
  "中": "medium",
  "中等": "medium",
  "高": "high",
  "超高": "xhigh",
  "极高": "xhigh",
  "最高": "max",
  "最大": "max",
  "自动": "auto",
};

export type T3Capabilities = {
  runtimeMode?: T3RuntimeMode;
  inheritedSelection?: T3ModelSelection;
  providers?: T3CatalogProvider[];
};

/** Normalize a T3 ModelSelection from project metadata or dispatch input, supporting legacy provider/object options. */
export function normalizeT3ModelSelection(raw: unknown): T3ModelSelection | undefined {
  if (!isRecord(raw)) return undefined;
  const instanceRaw = typeof raw.instanceId === "string"
    ? raw.instanceId
    : typeof raw.provider === "string"
      ? raw.provider
      : "";
  const instanceId = instanceRaw.trim();
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!instanceId || !model) return undefined;
  const options = normalizeT3ModelOptions(raw.options);
  return { instanceId, model, ...(options.length ? { options } : {}) };
}

export function normalizeT3ModelOptions(raw: unknown): T3ModelOption[] {
  const byId = new Map<string, string | boolean>();
  if (isArray(raw)) {
    for (const entry of raw) {
      if (!isRecord(entry) || typeof entry.id !== "string") continue;
      const id = entry.id.trim();
      if (!id || (typeof entry.value !== "string" && typeof entry.value !== "boolean")) continue;
      byId.set(id, entry.value);
    }
  } else if (isRecord(raw)) {
    for (const [rawId, value] of Object.entries(raw)) {
      const id = rawId.trim();
      if (!id || (typeof value !== "string" && typeof value !== "boolean")) continue;
      byId.set(id, value);
    }
  }
  return [...byId.entries()].map(([id, value]) => ({ id, value }));
}

export function hasT3ModelRequest(request: T3ModelRequest | undefined): boolean {
  if (!request) return false;
  return Boolean(
    request.provider?.trim() ||
    request.model?.trim() ||
    request.thinkingLevel?.trim() ||
    request.options?.length,
  );
}

/** Validate and normalize a partial or full T3 model request coming from tool args. */
export function parseT3ModelRequest(input: {
  t3Provider?: string | undefined;
  t3Model?: string | undefined;
  t3ThinkingLevel?: string | undefined;
  t3ModelSelection?: {
    instanceId?: string | undefined;
    model?: string | undefined;
    thinkingLevel?: string | undefined;
    options?: T3ModelOption[] | undefined;
  } | undefined;
}): T3ModelRequest | undefined {
  const sel = input.t3ModelSelection;
  if (sel) {
    if (sel.instanceId !== undefined && !sel.instanceId.trim()) {
      throw new Error("t3ModelSelection 需要有效的 instanceId 和 model");
    }
    if (sel.model !== undefined && !sel.model.trim()) {
      throw new Error("t3ModelSelection 需要有效的 instanceId 和 model");
    }
    if (sel.options) {
      const seen = new Set<string>();
      for (const entry of sel.options) {
        const id = entry.id.trim();
        if (!id || (typeof entry.value !== "string" && typeof entry.value !== "boolean") || seen.has(id)) {
          throw new Error("t3ModelSelection.options 包含无效或重复的选项");
        }
        seen.add(id);
      }
    }
  }
  const provider = (input.t3Provider ?? sel?.instanceId)?.trim() || undefined;
  const model = (input.t3Model ?? sel?.model)?.trim() || undefined;
  const thinkingLevel = (input.t3ThinkingLevel ?? sel?.thinkingLevel)?.trim() || undefined;
  const options = sel?.options?.length
    ? sel.options.map((entry) => ({ id: entry.id.trim(), value: entry.value }))
    : undefined;
  if (input.t3Provider !== undefined && !input.t3Provider.trim()) {
    throw new Error("t3Provider 不能为空");
  }
  if (input.t3Model !== undefined && !input.t3Model.trim()) {
    throw new Error("t3Model 不能为空");
  }
  if (input.t3ThinkingLevel !== undefined && !input.t3ThinkingLevel.trim()) {
    throw new Error("t3ThinkingLevel 不能为空");
  }
  if (!provider && !model && !thinkingLevel && !options?.length) return undefined;
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(options?.length ? { options } : {}),
  };
}

/** Parse the response of T3's `orchestrator_capabilities` tool. */
export function parseT3Capabilities(raw: unknown): T3Capabilities {
  if (!isRecord(raw)) return {};
  const runtimeMode = runtimeModeValue(raw.runtimeMode) ? raw.runtimeMode : undefined;
  const inheritedSelection = normalizeT3ModelSelection({
    instanceId: raw.inheritedProviderInstanceId,
    model: raw.inheritedModel,
    options: raw.inheritedOptions,
  });
  let providers: T3CatalogProvider[] | undefined;
  if (isArray(raw.providers)) {
    providers = [];
    for (const entry of raw.providers) {
      if (!isRecord(entry) || typeof entry.providerInstanceId !== "string") continue;
      const id = entry.providerInstanceId.trim();
      if (!id) continue;
      const driverKind = typeof entry.driverKind === "string" && entry.driverKind.trim()
        ? entry.driverKind.trim()
        : undefined;
      const name = typeof entry.displayName === "string" && entry.displayName.trim()
        ? entry.displayName.trim()
        : id;
      const constraints = isArray(entry.constraints)
        ? entry.constraints.filter((c): c is string => typeof c === "string" && c.trim().length > 0).map(c => c.trim())
        : [];
      const omittedModels = typeof entry.omittedModels === "number" && entry.omittedModels > 0
        ? Math.floor(entry.omittedModels)
        : undefined;
      const models: T3CatalogModel[] = [];
      if (isArray(entry.models)) {
        for (const m of entry.models) {
          if (!isRecord(m) || typeof m.id !== "string" || !m.id.trim()) continue;
          const modelId = m.id.trim();
          const label = typeof m.label === "string" && m.label.trim() ? m.label.trim() : undefined;
          const options: T3CatalogOption[] = [];
          if (isArray(m.options)) {
            for (const opt of m.options) {
              if (!isRecord(opt) || typeof opt.id !== "string" || !opt.id.trim() || !isArray(opt.values)) continue;
              const values = opt.values.filter((v): v is string | boolean => typeof v === "string" || typeof v === "boolean");
              if (!values.length) continue;
              const def = typeof opt.default === "string" || typeof opt.default === "boolean" ? opt.default : undefined;
              options.push({ id: opt.id.trim(), values, ...(def !== undefined ? { default: def } : {}) });
            }
          }
          models.push({
            id: modelId,
            ...(label ? { label } : {}),
            ...(options.length ? { options } : {}),
          });
        }
      }
      const disabled = constraints.some(c => /disabled|not installed|unavailable|unauthenticated|not configured/i.test(c))
        || (models.length === 0 && !omittedModels);
      providers.push({
        id,
        ...(driverKind ? { driverKind } : {}),
        name,
        enabled: !disabled,
        models,
        ...(omittedModels ? { omittedModels } : {}),
        ...(constraints.length ? { constraints } : {}),
      });
    }
  }
  return {
    ...(runtimeMode ? { runtimeMode } : {}),
    ...(inheritedSelection ? { inheritedSelection } : {}),
    ...(providers ? { providers } : {}),
  };
}

export function findT3ThinkingOption(model: T3CatalogModel | undefined): T3CatalogOption | undefined {
  if (!model?.options?.length) return undefined;
  const candidates = model.options
    .map((opt) => ({
      opt,
      key: normalizeOptionKey(opt.id),
      tokens: tokenizeOptionId(opt.id),
      values: opt.values
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim().toLowerCase())
        .filter(Boolean),
    }))
    .filter((entry) => entry.values.length > 0);
  if (!candidates.length) return undefined;

  for (const preferred of THINKING_OPTION_KEYS) {
    const found = candidates.find((entry) => entry.key === preferred);
    if (found) return found.opt;
  }

  const bySemanticName = candidates.find(
    (entry) =>
      entry.tokens.some((token) => THINKING_NAME_STEMS.has(token)) &&
      !entry.tokens.some((token) => NON_THINKING_NAME_TOKENS.has(token)) &&
      entry.values.some((v) => CORE_THINKING_VALUES.has(v)),
  );
  if (bySemanticName) return bySemanticName.opt;

  // Fallback for neutral option names (e.g. OpenCode's `variant`) whose value set is purely thinking levels.
  const byValueSet = candidates.find((entry) => {
    if (entry.tokens.some((token) => NON_THINKING_NAME_TOKENS.has(token))) return false;
    if (!entry.values.every((v) => CORE_THINKING_VALUES.has(v) || AUX_THINKING_VALUES.has(v))) return false;
    const coreCount = entry.values.filter((v) => CORE_THINKING_VALUES.has(v)).length;
    if (coreCount >= 2) return true;
    return coreCount >= 1 && entry.values.some((v) => v === "off" || v === "none" || v === "t3:default");
  });
  return byValueSet?.opt;
}

export function formatFrontT3Providers(providers: readonly T3CatalogProvider[] | undefined) {
  if (!providers?.length) return undefined;
  return providers.map((p) => ({
    id: p.id,
    name: p.name,
    enabled: p.enabled,
    ...(p.constraints?.length ? { constraints: p.constraints } : {}),
    models: p.models.map((m) => {
      const thinking = findT3ThinkingOption(m);
      const thinkingLevels = thinking?.values.filter((v): v is string => typeof v === "string");
      return {
        id: m.id,
        ...(m.label && m.label !== m.id ? { label: m.label } : {}),
        ...(thinkingLevels?.length ? { thinkingOptionId: thinking!.id, thinkingLevels } : {}),
        ...(typeof thinking?.default === "string" ? { defaultThinkingLevel: thinking.default } : {}),
      };
    }),
    ...(p.omittedModels ? { omittedModels: p.omittedModels } : {}),
  }));
}

function matchProviderInList(providers: readonly T3CatalogProvider[], rawQuery: string): T3CatalogProvider | undefined {
  const query = rawQuery.trim();
  if (!query) return undefined;
  const lower = query.toLowerCase();
  const aliased = PROVIDER_ALIASES[lower] ?? PROVIDER_ALIASES[query];
  const targets = aliased ? [lower, aliased.toLowerCase()] : [lower];
  return (
    providers.find((p) => targets.includes(p.id.toLowerCase())) ??
    providers.find((p) => p.driverKind && targets.includes(p.driverKind.toLowerCase())) ??
    providers.find((p) => targets.includes(p.name.toLowerCase()))
  );
}

function matchModelInProvider(provider: T3CatalogProvider, rawQuery: string): T3CatalogModel | undefined {
  const query = rawQuery.trim();
  if (!query) return undefined;
  const lower = query.toLowerCase();
  return (
    provider.models.find((m) => m.id === query) ??
    provider.models.find((m) => m.id.toLowerCase() === lower) ??
    provider.models.find((m) => m.label?.toLowerCase() === lower)
  );
}

function formatEnabledProviders(providers: readonly T3CatalogProvider[]): string {
  const enabled = providers.filter((p) => p.enabled);
  if (!enabled.length) return "无可用提供商";
  return enabled.map((p) => (p.name !== p.id ? `${p.name} (${p.id})` : p.id)).join("、");
}

function formatProviderModels(provider: T3CatalogProvider): string {
  if (!provider.models.length) return "无公开模型";
  const listed = provider.models.slice(0, 8).map((m) => m.id).join("、");
  const extra = (provider.models.length > 8 ? provider.models.length - 8 : 0) + (provider.omittedModels ?? 0);
  return extra > 0 ? `${listed} 等共 ${provider.models.length + (provider.omittedModels ?? 0)} 个` : listed;
}

function resolveThinkingValue(option: T3CatalogOption, rawLevel: string, providerLabel: string, modelId: string): string {
  const allowed = option.values.filter((v): v is string => typeof v === "string");
  const trimmed = rawLevel.trim();
  const lower = trimmed.toLowerCase();
  const aliased = THINKING_LEVEL_ALIASES[trimmed] ?? THINKING_LEVEL_ALIASES[lower];
  const matched =
    allowed.find((v) => v.toLowerCase() === lower) ??
    (aliased ? allowed.find((v) => v.toLowerCase() === aliased.toLowerCase()) : undefined);
  if (!matched) {
    throw new Error(
      `T3 Code 模型「${modelId}」（${providerLabel}）不支持思考等级「${trimmed}」，可选值：${allowed.join("、")}`,
    );
  }
  return matched;
}

function fallbackThinkingOptionId(instanceId: string): string {
  if (/codex/i.test(instanceId)) return "reasoningEffort";
  if (/antigravity|agy/i.test(instanceId)) return "thought_level";
  if (/pi/i.test(instanceId)) return "thinking";
  if (/claude|fx/i.test(instanceId)) return "effort";
  return "effort";
}

function mergeOptions(base: readonly T3ModelOption[] | undefined, extra: readonly T3ModelOption[]): T3ModelOption[] {
  const byId = new Map<string, string | boolean>();
  for (const item of base ?? []) byId.set(item.id, item.value);
  for (const item of extra) byId.set(item.id, item.value);
  return [...byId.entries()].map(([id, value]) => ({ id, value }));
}

function matchCatalogOptionValue(
  schema: T3CatalogOption,
  value: string | boolean,
): string | boolean | undefined {
  return schema.values.find((candidate) =>
    typeof candidate === "string" && typeof value === "string"
      ? candidate.toLowerCase() === value.trim().toLowerCase()
      : candidate === value,
  );
}

/** Drop unknown or disallowed options from inherited/default T3 selections using the model's current catalog schema. */
function sanitizeCatalogOptions(
  model: T3CatalogModel,
  options: readonly T3ModelOption[] | undefined,
): T3ModelOption[] {
  if (!options?.length || !model.options?.length) return [];
  const sanitized: T3ModelOption[] = [];
  for (const opt of options) {
    const schema = model.options.find((candidate) => candidate.id === opt.id);
    if (!schema) continue;
    const matched = matchCatalogOptionValue(schema, opt.value);
    if (matched === undefined) continue;
    sanitized.push({ id: schema.id, value: matched });
  }
  return sanitized;
}

function validateAndMergeCatalogOptions(
  provider: T3CatalogProvider,
  model: T3CatalogModel,
  baseOptions: readonly T3ModelOption[] | undefined,
  thinkingLevel: string | undefined,
  explicitOptions: readonly T3ModelOption[] | undefined,
): T3ModelOption[] {
  const providerLabel = provider.name !== provider.id ? `${provider.name} (${provider.id})` : provider.id;
  const additions: T3ModelOption[] = [];
  if (explicitOptions?.length) {
    for (const opt of explicitOptions) {
      const schema = model.options?.find((candidate) => candidate.id === opt.id);
      if (model.options?.length && !schema) {
        const known = model.options.map((c) => c.id).join("、");
        throw new Error(`T3 Code 模型「${model.id}」（${providerLabel}）不支持选项「${opt.id}」，可用选项：${known}`);
      }
      if (schema) {
        const matched = matchCatalogOptionValue(schema, opt.value);
        if (matched === undefined) {
          throw new Error(
            `T3 Code 模型「${model.id}」（${providerLabel}）的选项「${opt.id}」不支持「${String(opt.value)}」，可选值：${schema.values.map(String).join("、")}`,
          );
        }
        additions.push({ id: schema.id, value: matched });
      } else {
        additions.push(opt);
      }
    }
  }
  if (thinkingLevel) {
    const thinkingOpt = findT3ThinkingOption(model);
    if (!thinkingOpt) {
      throw new Error(`T3 Code 模型「${model.id}」（${providerLabel}）不支持设置思考等级`);
    }
    const resolved = resolveThinkingValue(thinkingOpt, thinkingLevel, providerLabel, model.id);
    additions.push({ id: thinkingOpt.id, value: resolved });
  }
  return mergeOptions(sanitizeCatalogOptions(model, baseOptions), additions);
}

/**
 * Resolve any combination of T3 provider / model / thinkingLevel / options against the T3 catalog
 * and defaults (explicit connector default, project default, inherited thread default).
 *
 * - None specified -> returns fallback default (`connector > projectDefault > undefined`), stripping stale catalog options.
 * - Partial or full specification -> resolves missing parts from defaults/catalog and validates strictly.
 */
export async function resolveT3ModelRequest(input: {
  request?: T3ModelRequest | undefined;
  explicitSelection?: T3ModelSelection | undefined;
  connector?: { provider?: string | undefined; model?: string | undefined } | undefined;
  projectDefault?: T3ModelSelection | null | undefined;
  capabilities?: T3Capabilities | undefined;
  searchCapabilities?: (query: string) => Promise<T3Capabilities | undefined>;
}): Promise<T3ModelSelection | undefined> {
  const normalizedExplicit = normalizeT3ModelSelection(input.explicitSelection);
  const req = input.request;
  const wantsExplicit = Boolean(normalizedExplicit) || hasT3ModelRequest(req);

  const connectorSelection = input.connector?.provider?.trim() && input.connector?.model?.trim()
    ? normalizeT3ModelSelection({ instanceId: input.connector.provider, model: input.connector.model })
    : undefined;
  const projectDefault = normalizeT3ModelSelection(input.projectDefault);
  const inherited = input.capabilities?.inheritedSelection;
  const baseDefault = connectorSelection ?? projectDefault ?? inherited;
  const providers = input.capabilities?.providers;

  const searchCache = new Map<string, T3Capabilities | undefined>();
  const searchOnce = async (query: string): Promise<T3Capabilities | undefined> => {
    const key = query.trim().toLowerCase();
    if (!key || !input.searchCapabilities) return undefined;
    if (!searchCache.has(key)) {
      searchCache.set(key, await input.searchCapabilities(query.trim()).catch(() => undefined));
    }
    return searchCache.get(key);
  };

  const resolveModelOnProvider = async (
    provider: T3CatalogProvider,
    modelQuery: string,
  ): Promise<T3CatalogModel | undefined> => {
    const direct = matchModelInProvider(provider, modelQuery);
    if (direct) return direct;
    if ((provider.omittedModels ?? 0) > 0) {
      const searched = await searchOnce(modelQuery);
      const searchedProvider = searched?.providers?.find((p) => p.id === provider.id);
      if (searchedProvider) {
        const found = matchModelInProvider(searchedProvider, modelQuery);
        if (found) return found;
      }
    }
    return undefined;
  };

  if (!wantsExplicit) {
    if (connectorSelection) return connectorSelection;
    if (!projectDefault) return undefined;
    if (!projectDefault.options?.length || !providers) return projectDefault;
    const provider =
      providers.find((p) => p.id === projectDefault.instanceId) ??
      matchProviderInList(providers, projectDefault.instanceId);
    if (!provider) return projectDefault;
    const model = await resolveModelOnProvider(provider, projectDefault.model);
    if (!model) return projectDefault;
    const options = sanitizeCatalogOptions(model, projectDefault.options);
    return {
      instanceId: projectDefault.instanceId,
      model: projectDefault.model,
      ...(options.length ? { options } : {}),
    };
  }

  const reqProvider = req?.provider?.trim() || normalizedExplicit?.instanceId;
  const reqModel = req?.model?.trim() || normalizedExplicit?.model;
  const reqThinking = req?.thinkingLevel?.trim() || undefined;
  const reqOptions = req?.options?.length ? req.options : normalizedExplicit?.options;

  // Legacy / minimal T3 server without `orchestrator_capabilities.providers`:
  if (!providers) {
    const instanceId = reqProvider ?? baseDefault?.instanceId;
    const model = reqModel ?? (
      !reqProvider || (baseDefault && baseDefault.instanceId.toLowerCase() === reqProvider.toLowerCase())
        ? baseDefault?.model
        : undefined
    );
    if (!instanceId || !model) {
      throw new Error("当前 T3 Code 服务未提供模型目录，无法仅指定部分参数自动补全；请同时指定提供商和模型");
    }
    const baseOpts = baseDefault && baseDefault.instanceId === instanceId && baseDefault.model === model
      ? baseDefault.options
      : undefined;
    const extra: T3ModelOption[] = [...(reqOptions ?? [])];
    if (reqThinking) {
      const aliased = THINKING_LEVEL_ALIASES[reqThinking] ?? THINKING_LEVEL_ALIASES[reqThinking.toLowerCase()] ?? reqThinking.toLowerCase();
      extra.push({ id: fallbackThinkingOptionId(instanceId), value: aliased });
    }
    const merged = mergeOptions(baseOpts, extra);
    return { instanceId, model, ...(merged.length ? { options: merged } : {}) };
  }

  const assertProviderEnabled = (provider: T3CatalogProvider) => {
    if (provider.enabled) return;
    const label = provider.name !== provider.id ? `${provider.name} (${provider.id})` : provider.id;
    const reason = provider.constraints?.join("；") || "未启用或无可用模型";
    throw new Error(`T3 Code 的提供商「${label}」当前不可用：${reason}。当前可用提供商：${formatEnabledProviders(providers)}`);
  };

  let resolvedProvider: T3CatalogProvider | undefined;
  let resolvedModel: T3CatalogModel | undefined;
  let inheritBaseOptions = false;

  if (reqProvider && reqModel) {
    resolvedProvider = matchProviderInList(providers, reqProvider);
    if (!resolvedProvider) {
      throw new Error(`T3 Code 中找不到提供商「${reqProvider}」。当前可用提供商：${formatEnabledProviders(providers)}`);
    }
    assertProviderEnabled(resolvedProvider);
    resolvedModel = await resolveModelOnProvider(resolvedProvider, reqModel);
    if (!resolvedModel) {
      const label = resolvedProvider.name !== resolvedProvider.id
        ? `${resolvedProvider.name} (${resolvedProvider.id})`
        : resolvedProvider.id;
      throw new Error(
        `T3 Code 提供商「${label}」下找不到模型「${reqModel}」。该提供商可用模型：${formatProviderModels(resolvedProvider)}`,
      );
    }
    inheritBaseOptions = Boolean(
      baseDefault &&
      baseDefault.instanceId === resolvedProvider.id &&
      baseDefault.model === resolvedModel.id &&
      !reqOptions?.length,
    );
  } else if (reqProvider && !reqModel) {
    resolvedProvider = matchProviderInList(providers, reqProvider);
    if (!resolvedProvider) {
      throw new Error(`T3 Code 中找不到提供商「${reqProvider}」。当前可用提供商：${formatEnabledProviders(providers)}`);
    }
    assertProviderEnabled(resolvedProvider);
    if (baseDefault && baseDefault.instanceId === resolvedProvider.id) {
      const fromBase = await resolveModelOnProvider(resolvedProvider, baseDefault.model);
      if (fromBase) {
        resolvedModel = fromBase;
        inheritBaseOptions = !reqOptions?.length;
      }
    }
    if (!resolvedModel) {
      resolvedModel = resolvedProvider.models[0];
    }
    if (!resolvedModel) {
      const label = resolvedProvider.name !== resolvedProvider.id
        ? `${resolvedProvider.name} (${resolvedProvider.id})`
        : resolvedProvider.id;
      throw new Error(`T3 Code 提供商「${label}」当前没有可用模型`);
    }
  } else if (!reqProvider && reqModel) {
    const enabledProviders = providers.filter((p) => p.enabled);
    const matches: { provider: T3CatalogProvider; model: T3CatalogModel }[] = [];
    for (const p of enabledProviders) {
      const m = matchModelInProvider(p, reqModel);
      if (m) matches.push({ provider: p, model: m });
    }
    if (!matches.length && enabledProviders.some((p) => (p.omittedModels ?? 0) > 0)) {
      const searched = await searchOnce(reqModel);
      for (const p of enabledProviders) {
        const sp = searched?.providers?.find((candidate) => candidate.id === p.id);
        const m = sp ? matchModelInProvider(sp, reqModel) : undefined;
        if (m) matches.push({ provider: p, model: m });
      }
    }
    if (!matches.length) {
      const disabledMatch = providers
        .filter((p) => !p.enabled)
        .map((p) => ({ provider: p, model: matchModelInProvider(p, reqModel) }))
        .find((entry) => Boolean(entry.model));
      if (disabledMatch) {
        const p = disabledMatch.provider;
        const label = p.name !== p.id ? `${p.name} (${p.id})` : p.id;
        throw new Error(
          `模型「${reqModel}」所属的 T3 Code 提供商「${label}」当前不可用：${p.constraints?.join("；") || "未启用"}。当前可用提供商：${formatEnabledProviders(providers)}`,
        );
      }
      const catalogHint = enabledProviders
        .map((p) => `${p.name}(${p.id}): ${formatProviderModels(p)}`)
        .join("；");
      throw new Error(`T3 Code 当前可用提供商中找不到模型「${reqModel}」。${catalogHint ? `可用模型：${catalogHint}` : "当前没有可用提供商"}`);
    }
    let chosen = matches[0]!;
    if (matches.length > 1) {
      const fromDefault = baseDefault && matches.find((m) => m.provider.id === baseDefault.instanceId);
      if (fromDefault) {
        chosen = fromDefault;
      } else {
        const list = matches.map((m) => (m.provider.name !== m.provider.id ? `${m.provider.name} (${m.provider.id})` : m.provider.id)).join("、");
        throw new Error(`多个 T3 Code 提供商都提供模型「${reqModel}」（${list}），请同时指定要使用的提供商`);
      }
    }
    resolvedProvider = chosen.provider;
    resolvedModel = chosen.model;
    inheritBaseOptions = Boolean(
      baseDefault &&
      baseDefault.instanceId === resolvedProvider.id &&
      baseDefault.model === resolvedModel.id &&
      !reqOptions?.length,
    );
  } else {
    // Only thinkingLevel and/or extra options were specified: start from T3's current default.
    if (!baseDefault) {
      const enabledProviders = providers.filter((p) => p.enabled && p.models.length > 0);
      if (enabledProviders.length === 1) {
        resolvedProvider = enabledProviders[0]!;
        resolvedModel = resolvedProvider.models[0]!;
      } else {
        throw new Error(
          `当前 T3 Code 项目没有保存默认模型，仅指定思考等级无法确定目标模型；请同时指定提供商或模型（当前可用提供商：${formatEnabledProviders(providers)}）`,
        );
      }
    } else {
      resolvedProvider = matchProviderInList(providers, baseDefault.instanceId);
      if (!resolvedProvider) {
        throw new Error(`T3 Code 默认提供商「${baseDefault.instanceId}」已不存在。当前可用提供商：${formatEnabledProviders(providers)}`);
      }
      assertProviderEnabled(resolvedProvider);
      resolvedModel = await resolveModelOnProvider(resolvedProvider, baseDefault.model);
      if (!resolvedModel) {
        throw new Error(`T3 Code 默认模型「${baseDefault.model}」在提供商「${resolvedProvider.id}」中已不可用`);
      }
      inheritBaseOptions = true;
    }
  }

  const options = validateAndMergeCatalogOptions(
    resolvedProvider,
    resolvedModel,
    inheritBaseOptions ? baseDefault?.options : undefined,
    reqThinking,
    reqOptions,
  );

  return {
    instanceId: resolvedProvider.id,
    model: resolvedModel.id,
    ...(options.length ? { options } : {}),
  };
}
