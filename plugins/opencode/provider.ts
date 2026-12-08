// Provider configuration.
//
// Presets, plugin options, credentials and endpoint classification.

export type ProviderPreset =
  | "llamacpp"
  | "ollama"
  | "lmstudio"
  | "typesafe"
  | "openrouter"
  | "vercel"
  | "opencode"
  | "opencode-go"
  | "custom";

// Default base URLs per provider preset. Every preset below serves the same
// System One request shape (model, state, questions) at <baseURL>/systemone:
// the local runtimes' System One APIs (llama.cpp's, Ollama's and LM Studio's
// /v1/systemone endpoints — Ollama 0.35 and LM Studio 0.4.26 onwards), the
// TypeSafe API (Jev), OpenRouter's System One surface, the Vercel AI Gateway's
// TypeSafe-compatible surface, OpenCode Zen, and OpenCode Go's Jev endpoint.
// "custom" (or an omitted preset) needs an explicit baseURL.
//
// "opencode-go" is opt-in: it reads the signed-in OpenCode account credential
// through the plugin context instead of requiring an API key, so it stays
// disabled unless the user selects that provider on purpose.
export const PRESET_BASE_URLS: Record<string, string | undefined> = {
  llamacpp: "http://127.0.0.1:8080/v1",
  ollama: "http://127.0.0.1:11434/v1",
  lmstudio: "http://127.0.0.1:1234/v1",
  typesafe: "https://api.typesafe.ai/v1",
  openrouter: "https://openrouter.ai/api/v1",
  vercel: "https://ai-gateway.vercel.sh/typesafe/v1",
  opencode: "https://opencode.ai/zen/v1",
  "opencode-go": "https://opencode.ai/inference/go/systemone/v1",
};

// OpenCode Go exposes decision and embedding models through different protocol
// surfaces under the same account. The catalog lists every Go model (with its
// list price) in OpenAI's list shape, so an omitted model can be resolved to
// the cheapest model of the requested kind at runtime.
export const OPENCODE_GO_CATALOG_URL = "https://opencode.ai/inference/go/v1/models";
export const OPENCODE_GO_EMBEDDINGS_BASE_URL = "https://opencode.ai/inference/go/openai/v1";
export const OPENCODE_GO_DEFAULT_DECISION_MODEL = "jev-1.14";
export const OPENCODE_GO_DEFAULT_EMBEDDING_MODEL = "qwen3-embedding-8b";
export const OPENCODE_GO_CATALOG_TIMEOUT_MS = 10_000;
export type OpenCodeGoModelKind = "decision" | "embedding";

// Embeddings presets that have a dedicated OpenAI-compatible endpoint. Other
// providers keep using the generic local default or an explicit baseURL.
export const EMBEDDINGS_PRESET_BASE_URLS: Partial<Record<ProviderPreset, string>> = {
  "opencode-go": OPENCODE_GO_EMBEDDINGS_BASE_URL,
};

// ---- EMBEDDINGS (optional retrieval features) ----
// A text embeddings endpoint enables the semantic features: tool retrieval,
// long-term project memory, semantic code/docs search and the semantic answer
// cache. The endpoint is OpenAI-compatible (POST <baseURL>/embeddings with
// { model, input }); llama.cpp, Ollama and LM Studio all serve that shape.
// Everything is disabled unless the `embeddings` option is configured, so the
// default installation never contacts this endpoint.
export const EMBEDDINGS_DEFAULT_BASE_URL = "http://127.0.0.1:1118/v1";
export const EMBEDDINGS_TIMEOUT_MS = 20_000;
// Local inference servers share the machine with the decision model. Small
// batches and short inputs keep every request inside a laptop's memory budget;
// remote endpoints can afford larger batches.
export const EMBEDDINGS_LOCAL_MAX_BATCH = 4;
export const EMBEDDINGS_MAX_BATCH = 16;
// llama.cpp defaults to a 512-token physical batch. A 4,000-character text can
// exceed that and makes the whole batch fail, so local inputs default to a
// conservative 2,000 characters; the client also adapts downward from a server
// "input is too large" response when a server uses an even smaller batch.
export const EMBEDDINGS_LOCAL_MAX_INPUT_CHARS = 2_000;
export const EMBEDDINGS_MAX_INPUT_CHARS = 8_000;
// Automatic cross-model concurrency: one request when the embeddings endpoint
// is local (or only the decision model is configured), two when only the
// decision endpoint is local, and three when both are remote. A top-level
// `inferenceConcurrency` option overrides this.
export const INFERENCE_CONCURRENCY_MAX = 8;
// Semantic tool retrieval: the prompt is embedded and compared with each exposed
// tool's name + description. The always-keep core and any tool already used in
// the session are untouched; only the long-tail candidates compete for the
// remaining top-k slots.
export const TOOL_RETRIEVAL_TOP_K = 8;
// One global floor works across embedder families. It is calibrated on the
// bundled LFM2.5-Embedding-350M with a deliberate bias toward recall: hiding a
// tool the task needs is worse than keeping an extra schema. At 0.18 the
// calibration kept every intended tool in 38 of 39 tasks; the only miss was a
// paraphrase with no lexical overlap. Lower floors recovered nothing and only
// pulled unrelated MCP schemas into prompts that needed none.
export const TOOL_RETRIEVAL_MIN_SCORE = 0.18;
// Skill suggestion floor. Calibrated against LFM2.5-Embedding-350M with the
// description-only skill document over 24 opening prompts (20 with a relevant
// skill, 4 without): at 0.2 the right skill ranked first on 18 of the 20,
// 25/26 intended skill hits appeared in the top three, and the four prompts
// with no relevant skill suggested none. The same floor is used for every
// embedder; an explicit `skillMinScore` overrides it. A floor tuned to one
// model family would hide useful skills elsewhere.
export const SKILL_SUGGEST_MIN_SCORE = 0.2;

export function isLfm25EmbeddingModel(modelId: string | undefined): boolean {
  return Boolean(modelId && /lfm[-_.]?2\.5[-_.]?embedding/i.test(modelId));
}

// Long-term project memory (.ai/LONGTERM.md): retrieval floor and bounds.
export const MEMORY_TOP_K = 4;
export const MEMORY_MIN_SCORE = 0.3;
// Cross-project user-preference memory (USER_CARDINAL.md): unlike project memory
// it is not tied to a repository's .ai/ directory — it lives at a fixed
// user-chosen path and applies to every project and task.
export const USER_MEMORY_TOP_K = 4;
export const USER_MEMORY_MIN_SCORE = 0.3;
// Semantic answer cache: off unless explicitly enabled. Only the opening turn
// of a conversation is cached (system prompt + tool set + model must match),
// and only plain-text answers with no tool calls are stored.
export const SEMANTIC_CACHE_THRESHOLD = 0.95;
export const SEMANTIC_CACHE_MAX_ENTRIES = 200;
export const SEMANTIC_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;

// Local inference servers (llama.cpp, Ollama, LM Studio...) run on loopback or
// private-network hosts. Endpoint locality selects compact embedding batches
// and activates the tiny local-model enhancer.
export function isLocalHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "::1" ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    );
  } catch {
    return false;
  }
}

// Optional text-embeddings features. Configuring an endpoint opts the whole
// group in; individual features can still be switched off inside the object.
// `cache` is the exception: it is opt-in even when embeddings are configured,
// because replaying a stored answer is a much stronger intervention than
// narrowing retrieval.
export interface EmbeddingsConfig {
  // Preset that supplies the default endpoint. "opencode-go" points at Go's
  // OpenAI-compatible embeddings surface and uses the signed-in OpenCode
  // account when no apiKey is set.
  provider?: ProviderPreset;
  baseURL: string;
  // Model ID served by the embeddings endpoint. Empty means auto-discovery
  // through GET <baseURL>/models on first use (llama.cpp reports the loaded
  // GGUF path there); on OpenCode Go it resolves to the cheapest advertised
  // embeddings model from the Go catalog.
  model?: string;
  apiKey?: string;
  // Resolves the bearer token at request time for OpenCode Go's embedding
  // models. Attached only when `provider: "opencode-go"` is selected, so no
  // other provider ever reads the OpenCode account credential.
  resolveApiKey?: () => Promise<string | undefined>;
  timeoutMs?: number;
  // Request batching and per-text bounds. Local endpoints default smaller so a
  // laptop never receives several large embedding batches at once.
  batchSize?: number;
  maxInputChars?: number;
  // Replace the classifier-driven tool-group exposure with semantic top-k.
  toolRetrieval: boolean;
  // Tool exposure policy. "auto" narrows the exposed set with embeddings;
  // "all" keeps every schema. Without embeddings the resolved value is "all".
  toolExposure: "auto" | "all";
  toolTopK: number;
  // Cosine floor for semantic tool retrieval.
  toolMinScore: number;
  // Cosine floor for skill suggestions.
  skillMinScore: number;
  // Long-term project memory in .ai/LONGTERM.md (only active when .ai exists).
  memory: boolean;
  memoryTopK: number;
  memoryMinScore: number;
  // Remove a stored fact when an explicitly remembered fact supersedes it.
  memoryPrune: boolean;
  // Cross-project user-preference memory in USER_CARDINAL.md. Always active
  // regardless of .ai/: the file lives at a fixed user-chosen path. An absent
  // path falls back to USER_CARDINAL.md in the system Documents directory.
  userMemory: boolean;
  userMemoryPath?: string;
  userMemoryTopK: number;
  userMemoryMinScore: number;
  // The semantic_search tool over project docs and code.
  search: boolean;
  // Semantic answer cache (opening turn, plain-text answers only).
  cache: boolean;
  cacheThreshold: number;
  cacheMaxEntries: number;
}

export interface DecisionConfig {
  provider: ProviderPreset;
  baseURL: string;
  model: string;
  // Optional classifier fallback: retried once (same endpoint and key) when the
  // primary model rejects the request, e.g. when a limited-time free model
  // window closes.
  fallbackModel?: string;
  apiKey?: string;
  // Resolves the bearer token at request time for providers that use the
  // signed-in OpenCode account instead of a configured API key (OpenCode Go).
  // It is only attached when that provider is explicitly selected, so the
  // credential lookup is never reached by the default configuration.
  resolveApiKey?: () => Promise<string | undefined>;
  // Context window of the classifier model, in tokens. When omitted the plugin
  // asks `<baseURL>/models` once for the model's reported context length and
  // otherwise falls back to a conservative default (smaller for local hosts).
  // Every System One request is fitted to this budget before it is sent, so a
  // decision model with a small window never receives an oversized prompt.
  contextWindow?: number;
  // Workspace root used by the local shell analysis. Set from the plugin
  // location at setup; relative command paths are resolved against it so a
  // project-relative write is not mistaken for an outside path.
  shellCwd?: string;
  // Workflow task type: on a conversation's opening prompt the plugin asks the
  // model for a one-sentence summary and classifies it (Information / Work /
  // Multi-step job) with one typed question. The matching instruction payload
  // is then injected for the rest of that conversation. Default on; lives in
  // the decision block because it depends on the classifier endpoint.
  workflowTask?: boolean;
}

export interface SystemOneConfig extends DecisionConfig {
  debugLog?: string;
  // Global cap on in-flight inference requests across the decision and
  // embeddings clients. When omitted the plugin picks 1 when both endpoints are
  // local, 2 when only one is, and 3 when both are remote.
  inferenceConcurrency?: number;
  // Loop detection: "auto" (default) watches tool executions across each turn and
  // tells the model to break out when it repeats the same calls with the same
  // results or keeps producing near-identical output; "off" disables the whole
  // feature. Anything else is treated as "auto".
  loopDetection: "auto" | "off";
  // Project agent-docs nudge: "auto" (default) checks the repository root once
  // per conversation, on its initial prompt, and when the project carries
  // agent guidance (an AGENTS.md file or a .ai/ directory) injects a one-line
  // system note asking the model to read it before starting the task. The
  // note is never fed again on later prompts. "off" disables the whole
  // feature. Anything else is treated as "auto".
  agentDocs: "auto" | "off";
  // Tiny local-model enhancer: active by default for models served from a
  // loopback/LAN endpoint. It injects short task-specific contracts, compacts
  // the transcript on every model call with a window-sized plan, and compresses
  // long tool outputs extractively. Remote models are never touched. Set to
  // false to disable the whole feature.
  tinyEnhancer: boolean;
  // Optional embeddings endpoint. Absent means every orchestration feature is
  // disabled (tools stay unfiltered, no memory/search); the decision model is
  // still used for the shell guardrail and confidence.
  embeddings?: EmbeddingsConfig;
  // Warnings produced while resolving legacy top-level options. index.ts logs
  // them once at setup; an empty or absent array means the config uses the
  // current decision/embeddings blocks only.
  deprecations?: string[];
}

// Resolves an {env:NAME} placeholder to the environment value. The config
// string is otherwise used as written.
export function resolveEnv(value: string | undefined): string | undefined {
  if (typeof value === "string") {
    const m = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
    if (m) return process.env[m[1]] ?? "";
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasTopLevelOption(options: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(options, key) && options[key] !== undefined;
}

function deprecateTopLevelOptions(
  options: Record<string, unknown>,
  keys: string[],
  target: "decision" | "embeddings",
  deprecations: string[],
): void {
  for (const key of keys) {
    if (!hasTopLevelOption(options, key)) continue;
    const message = `The top-level "${key}" option is deprecated; move it into "${target}" instead.`;
    if (!deprecations.includes(message)) deprecations.push(message);
  }
}

// Resolves the decision-model block. `decision` is the current shape; the
// historical top-level provider/baseURL/model/fallback/apiKey/contextWindow
// keys are read per-field as deprecated fallbacks and produce warnings.
export function resolveDecisionConfig(
  value: unknown,
  legacy: Record<string, unknown> = {},
  deprecations: string[] = [],
): DecisionConfig | null {
  const block = isRecord(value) ? value : undefined;
  deprecateTopLevelOptions(
    legacy,
    ["provider", "baseURL", "model", "decisionModel", "fallbackModel", "apiKey", "contextWindow"],
    "decision",
    deprecations,
  );

  const pick = (key: string): unknown => block?.[key] ?? legacy[key];
  const provider = (pick("provider") as ProviderPreset | undefined) ?? "custom";
  const baseURL = (pick("baseURL") as string | undefined) ?? PRESET_BASE_URLS[provider];
  const blockModel =
    typeof block?.model === "string"
      ? block.model
      : typeof block?.decisionModel === "string"
        ? block.decisionModel
        : undefined;
  const legacyModel =
    typeof legacy.decisionModel === "string"
      ? legacy.decisionModel
      : typeof legacy.model === "string"
        ? legacy.model
        : undefined;
  const configuredModel = blockModel ?? legacyModel;
  const model = typeof configuredModel === "string" ? configuredModel.trim() : "";
  const autoModel = provider === "opencode-go" && isAutoModelSelection(model);
  if (!baseURL || (!model && !autoModel)) return null;

  const fallbackModel = pick("fallbackModel");
  const apiKey = pick("apiKey");
  const contextWindow = pick("contextWindow");
  return {
    provider,
    baseURL: baseURL.replace(/\/+$/, ""),
    model: autoModel ? "" : model,
    fallbackModel: typeof fallbackModel === "string" ? fallbackModel : undefined,
    apiKey: resolveEnv(typeof apiKey === "string" ? apiKey : undefined) || undefined,
    contextWindow:
      contextWindow === undefined
        ? undefined
        : Math.round(clampNumber(contextWindow, 0, 512, 2_000_000)) || undefined,
    workflowTask: block?.workflowTask !== false,
    resolveApiKey: undefined,
  };
}

// Parses the optional `embeddings` option. Accepted shapes:
//   { "baseURL": "...", "model": "...", ... }  (full object)
//   "http://host:port/v1"                       (baseURL shorthand)
//   true                                        (defaults, model auto-discovered)
// Absent, false or null disables every semantic feature.
export function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// An omitted model (or the explicit aliases "auto"/"cheapest") asks the plugin
// to pick the cheapest model the provider advertises. Only OpenCode Go exposes
// per-model pricing today; every other provider keeps its previous behavior.
export function isAutoModelSelection(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "" || normalized === "auto" || normalized === "cheapest";
}

function catalogEntries(data: any): any[] {
  return Array.isArray(data?.data)
    ? data.data
    : Array.isArray(data?.models)
      ? data.models
      : Array.isArray(data)
        ? data
        : [];
}

function catalogModelKind(entry: any): OpenCodeGoModelKind | undefined {
  const type = String(entry?.type ?? "").trim().toLowerCase();
  if (type === "decision" || type === "embedding") return type;
  if (entry?.api?.systemone || String(entry?.recommended_api ?? "").toLowerCase() === "systemone") {
    return "decision";
  }
  if (entry?.api?.embeddings || String(entry?.recommended_api ?? "").toLowerCase() === "embeddings") {
    return "embedding";
  }
  return undefined;
}

// List price per 1M input tokens. Decision and embedding models have no billed
// output, so the input price is the whole comparison key. Entries without a
// usable price are not eligible for automatic selection.
export function catalogInputPrice(entry: any): number | undefined {
  const text = entry?.cost?.text;
  const raw =
    text?.input?.price ??
    (typeof text?.input === "number" ? text.input : undefined) ??
    entry?.cost?.input?.price ??
    entry?.input_price;
  const price = Number(raw);
  return Number.isFinite(price) && price >= 0 ? price : undefined;
}

export function cheapestCatalogModel(data: any, kind: OpenCodeGoModelKind): string | undefined {
  let best: { id: string; price: number } | undefined;
  for (const entry of catalogEntries(data)) {
    if (catalogModelKind(entry) !== kind) continue;
    const price = catalogInputPrice(entry);
    if (price === undefined) continue;
    const id = String(entry?.id ?? entry?.model ?? entry?.name ?? "").trim();
    if (!id) continue;
    // Strictly cheaper wins; equal prices are ordered by id so the selection
    // does not depend on catalog response order.
    if (!best || price < best.price || (price === best.price && id < best.id)) {
      best = { id, price };
    }
  }
  return best?.id;
}

export function openCodeGoCatalogUrl(baseURL?: string): string {
  if (typeof baseURL === "string" && /opencode\.ai\/inference\/go\//i.test(baseURL)) {
    return baseURL.replace(/\/inference\/go\/.*$/i, "/inference/go/v1/models");
  }
  return OPENCODE_GO_CATALOG_URL;
}

// Resolves the cheapest advertised model of a kind from the OpenCode Go
// catalog. Returns undefined on any catalog failure so the caller can fall back
// to a known default without disabling the feature.
export async function resolveOpenCodeGoModel(
  kind: OpenCodeGoModelKind,
  options: {
    apiKey?: string;
    resolveApiKey?: () => Promise<string | undefined>;
    baseURL?: string;
    timeoutMs?: number;
  } = {},
): Promise<string | undefined> {
  let apiKey = options.apiKey;
  if (!apiKey && options.resolveApiKey) {
    try {
      apiKey = await options.resolveApiKey();
    } catch {
      apiKey = undefined;
    }
  }
  try {
    const response = await fetch(openCodeGoCatalogUrl(options.baseURL), {
      headers: {
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? OPENCODE_GO_CATALOG_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const data = (await response.json()) as any;
    return cheapestCatalogModel(data, kind);
  } catch {
    return undefined;
  }
}

export interface EmbeddingsOptionAliases {
  tools?: string;
  toolExposure?: string;
}

export function resolveEmbeddingsConfig(
  value: unknown,
  // Legacy top-level user-memory location. The current shape puts the path in
  // the embeddings block, but old configurations are still accepted so a move
  // does not silently forget the file.
  fallbackUserMemoryPath?: string,
  // Deprecated top-level feature switches. They are folded into the block when
  // the block does not set them, so old configs keep their behavior.
  aliases: EmbeddingsOptionAliases = {},
): EmbeddingsConfig | undefined {
  if (value === undefined || value === null || value === false) return undefined;

  const object = typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  const provider =
    typeof object?.provider === "string" && object.provider.trim()
      ? (object.provider.trim() as ProviderPreset)
      : undefined;
  const baseURL =
    typeof value === "string"
      ? resolveEnv(value)
      : resolveEnv(
          (object?.baseURL as string | undefined) ??
            (object?.url as string | undefined) ??
            (provider ? EMBEDDINGS_PRESET_BASE_URLS[provider] : undefined),
        );
  const rawModel =
    typeof value === "string"
      ? undefined
      : resolveEnv((object?.model as string | undefined) ?? (object?.modelId as string | undefined));
  const model = isAutoModelSelection(rawModel) ? undefined : rawModel;
  const apiKey = object ? resolveEnv(object.apiKey as string | undefined) : undefined;
  const userMemoryPath = resolveEnv(
    (object?.userMemoryPath as string | undefined) ?? fallbackUserMemoryPath,
  );
  const toolsOpt =
    (object?.tools as string | undefined) ??
    (object?.toolExposure as string | undefined) ??
    aliases.tools ??
    aliases.toolExposure;
  const resolvedBaseURL = (baseURL || EMBEDDINGS_DEFAULT_BASE_URL).replace(/\/+$/, "");
  const local = isLocalHost(resolvedBaseURL);

  return {
    provider,
    baseURL: resolvedBaseURL,
    model: model || undefined,
    apiKey: apiKey || undefined,
    timeoutMs: clampNumber(object?.timeoutMs, EMBEDDINGS_TIMEOUT_MS, 1_000, 120_000),
    batchSize: Math.round(
      clampNumber(
        object?.batchSize,
        local ? EMBEDDINGS_LOCAL_MAX_BATCH : EMBEDDINGS_MAX_BATCH,
        1,
        64,
      ),
    ),
    maxInputChars: Math.round(
      clampNumber(
        object?.maxInputChars,
        local ? EMBEDDINGS_LOCAL_MAX_INPUT_CHARS : EMBEDDINGS_MAX_INPUT_CHARS,
        256,
        32_000,
      ),
    ),
    toolRetrieval: object?.toolRetrieval !== false,
    // Configuring embeddings with tool retrieval opts into automatic exposure
    // unless the block explicitly says "all"; a setup without embeddings keeps
    // the historical fail-open default in index.ts.
    toolExposure:
      toolsOpt === "auto" || (toolsOpt === undefined && object?.toolRetrieval !== false)
        ? "auto"
        : "all",
    toolTopK: Math.round(clampNumber(object?.toolTopK, TOOL_RETRIEVAL_TOP_K, 1, 64)),
    toolMinScore: clampNumber(object?.toolMinScore, TOOL_RETRIEVAL_MIN_SCORE, 0, 1),
    skillMinScore: clampNumber(object?.skillMinScore, SKILL_SUGGEST_MIN_SCORE, 0, 1),
    memory: object?.memory !== false,
    memoryTopK: Math.round(clampNumber(object?.memoryTopK, MEMORY_TOP_K, 1, 16)),
    memoryMinScore: clampNumber(object?.memoryMinScore, MEMORY_MIN_SCORE, 0, 1),
    memoryPrune: object?.memoryPrune !== false,
    userMemory: object?.userMemory !== false,
    userMemoryPath: userMemoryPath?.trim() || undefined,
    userMemoryTopK: Math.round(clampNumber(object?.userMemoryTopK, USER_MEMORY_TOP_K, 1, 16)),
    userMemoryMinScore: clampNumber(object?.userMemoryMinScore, USER_MEMORY_MIN_SCORE, 0, 1),
    search: object?.search !== false,
    cache: object?.cache === true,
    cacheThreshold: clampNumber(object?.cacheThreshold, SEMANTIC_CACHE_THRESHOLD, 0.5, 1),
    cacheMaxEntries: Math.round(clampNumber(object?.cacheMaxEntries, SEMANTIC_CACHE_MAX_ENTRIES, 1, 2_000)),
  };
}

export function resolveConfig(options: Record<string, unknown>): SystemOneConfig | null {
  const deprecations: string[] = [];
  const decision = resolveDecisionConfig(options.decision, options, deprecations);
  if (!decision) return null;

  const embeddings = resolveEmbeddingsConfig(
    options.embeddings,
    typeof options.userMemoryPath === "string" ? resolveEnv(options.userMemoryPath) : undefined,
    {
      tools: typeof options.tools === "string" ? options.tools : undefined,
      toolExposure: typeof options.toolExposure === "string" ? options.toolExposure : undefined,
    },
  );
  deprecateTopLevelOptions(
    options,
    ["tools", "toolExposure", "userMemoryPath"],
    "embeddings",
    deprecations,
  );
  // Skill suggestions no longer have a reduced or off mode; keep accepting the
  // old switches so an existing config still loads, but say they do nothing.
  for (const key of ["skillSuggestions", "skills"]) {
    if (Object.prototype.hasOwnProperty.call(options, key)) {
      deprecations.push(`The top-level "${key}" option is ignored; skill suggestions always use the full policy.`);
    }
    if (isRecord(options.embeddings) && Object.prototype.hasOwnProperty.call(options.embeddings, key)) {
      deprecations.push(`The embeddings "${key}" option is ignored; skill suggestions always use the full policy.`);
    }
  }

  const loopOpt = options.loopDetection as string | undefined;
  const docsOpt = options.agentDocs as string | undefined;
  return {
    ...decision,
    debugLog: typeof options.debugLog === "string" ? options.debugLog : undefined,
    inferenceConcurrency:
      options.inferenceConcurrency === undefined
        ? undefined
        : Math.round(clampNumber(options.inferenceConcurrency, 1, 1, INFERENCE_CONCURRENCY_MAX)),
    loopDetection: loopOpt === "off" ? "off" : LOOP_DETECTION_DEFAULT,
    agentDocs: docsOpt === "off" ? "off" : "auto",
    tinyEnhancer: options.tinyEnhancer !== false,
    embeddings,
    deprecations,
  };
}

export const LOOP_DETECTION_DEFAULT: SystemOneConfig["loopDetection"] = "auto";
// The OpenCode Go Jev preset has no standalone API key: its bearer token is the
// access token of the OpenCode account signed in through the OpenCode
// integration. The host exposes the active connection's credential to plugins,
// so the token is read from there and cached in memory until it nears expiry.
// This resolver is only attached for the explicitly selected "opencode-go"
// provider; every other preset keeps its configured apiKey (or no auth).
export function createOpenCodeGoTokenProvider(ctx: any): () => Promise<string | undefined> {
  let cached: { token: string; expires: number } | undefined;
  let warned = false;

  return async () => {
    if (cached && cached.expires > Date.now() + 60_000) return cached.token;

    const connection =
      (await ctx?.integration?.connection?.active?.("opencode")) ??
      (await ctx?.integration?.connection?.active?.("opencode-go"));
    if (!connection) {
      if (!warned) {
        warned = true;
        console.warn(
          "[System One]: OpenCode Go selected but no OpenCode account is connected. " +
            "Sign in with the OpenCode integration or set an apiKey.",
        );
      }
      return undefined;
    }

    const credential = await ctx.integration.connection.resolve(connection);
    if (!credential) return undefined;

    // A key credential (a personal OpenCode API key) works the same way.
    if (credential.type === "key" && credential.key) {
      cached = { token: credential.key, expires: Number.MAX_SAFE_INTEGER };
      return credential.key;
    }

    if (credential.type === "oauth" && credential.access) {
      const expires = Number(credential.expires) || 0;
      if (expires > 0 && expires <= Date.now() + 60_000 && !warned) {
        warned = true;
        console.warn(
          "[System One]: The OpenCode Go credential is expired. " +
            "Sign in again with the OpenCode integration; requests continue unauthenticated until then.",
        );
      }
      cached = { token: credential.access, expires };
      return credential.access;
    }

    return undefined;
  };
}

// Bearer token for a System One request: the configured apiKey wins, then the
// selected provider's account-based resolver. Undefined keeps the request
// unauthenticated (fail-open) instead of throwing.
export async function systemOneApiKey(config: SystemOneConfig): Promise<string | undefined> {
  if (config.apiKey) return config.apiKey;
  if (!config.resolveApiKey) return undefined;
  try {
    return await config.resolveApiKey();
  } catch (error: any) {
    console.warn(`[System One]: OpenCode account credential unavailable (${error?.message ?? error}).`);
    return undefined;
  }
}

export async function systemOneHeaders(config: SystemOneConfig): Promise<Record<string, string>> {
  const apiKey = await systemOneApiKey(config);
  return {
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };
}
