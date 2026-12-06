// Provider configuration and request-dialect tracking.
//
// Presets, plugin options, credentials, and the per-request effort dialect of
// the model the primary provider is actually serving.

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
export const TOOL_RETRIEVAL_MIN_SCORE = 0.2;
// Long-term project memory (.ai/LONGTERM.md): retrieval floor and bounds.
export const MEMORY_TOP_K = 4;
export const MEMORY_MIN_SCORE = 0.3;
// Cross-project user-preference memory (USER_REFLEX.md): unlike project memory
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

// Requested settings per complexity level, applied only while the agent's effort
// is at its default. Explicit variants or provider effort settings take precedence.
// effort: Anthropic output_config.effort; OpenAI Responses reasoning.effort /
// Chat Completions reasoning_effort; local reasoning_effort ("low" keeps
// thinking at its lowest level).
// thinking: llama.cpp chat template enable_thinking (on/off, Qwen-style templates).
// maxTokens: level cap on generated tokens, sent through event.options (ignored by the
// OpenCode Go provider) and enforced on the wire for Z.ai GLM (max_completion_tokens).
export const LEVEL_REQUEST = {
  simple: { maxTokens: 8192, effort: "low", thinking: false },
  medium: { maxTokens: 65536, effort: "medium", thinking: true },
  high: { maxTokens: 131072, effort: "high", thinking: true },
} as const;

export type EffortLevel = keyof typeof LEVEL_REQUEST;

export function isExplicitEffortValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== "string") return true;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "default" && normalized !== "auto";
}

export function hasExplicitEffortOptions(options: any, visited = new Set<object>()): boolean {
  if (!options || typeof options !== "object") return false;
  if (visited.has(options)) return false;
  visited.add(options);
  const values = [
    options.reasoningEffort,
    options.reasoning_effort,
    options.effort,
    options.reasoning?.effort,
    options.outputConfig?.effort,
    options.output_config?.effort,
    options.thinking?.type,
    options.thinking?.budgetTokens,
    options.thinking?.budget_tokens,
    options.enableThinking,
    options.enable_thinking,
  ];
  if (values.some(isExplicitEffortValue)) return true;

  // Provider-specific settings may be nested by provider ID or under `body`.
  for (const nested of Object.values(options)) {
    if (nested && typeof nested === "object" && hasExplicitEffortOptions(nested, visited)) return true;
  }
  return false;
}

// OpenCode exposes an explicitly selected model variant on Model.Ref and passes
// provider/agent settings through context options. A missing/default variant with
// no effort option means the plugin may apply its per-request complexity level.
export function hasUserEffortOverride(model: any, options: any): boolean {
  return isExplicitEffortValue(model?.variant) || hasExplicitEffortOptions(options);
}

// Z.ai GLM request fields per complexity level (models from GLM-5.2 onwards).
// thinking toggles the chain of thought (GLM-4.6+). reasoning_effort scales it
// (GLM-5.2+): "medium" is not a valid GLM-5.3 reasoning_effort, so the medium level maps to "high".
export const ZAI_LEVEL_REQUEST = {
  simple: { thinking: false, effort: "low" },
  medium: { thinking: true, effort: "high" },
  high: { thinking: true, effort: "max" },
} as const;

// The OpenCode Go gateway (https://opencode.ai/inference/go/...) proxies GLM models with
// its own request dialect: reasoning_effort is honored, but Z.ai's native "thinking"
// field is rejected as an unknown parameter (verified against the live endpoint).
export const OPENCODE_GO_URL = /https?:\/\/[^/]*opencode\.ai\/inference\/go\//i;

// GLM capabilities parsed from the model id found in a request body.
export interface GlmModel {
  supportsEffort: boolean; // reasoning_effort parameter exists (GLM-5.2 onwards)
  forcedThinking: boolean; // thinking cannot be turned off (GLM-5.3 onwards)
}

// Matches "glm-5.2", "GLM-5.3-Flash", "glm-5-2", "glm5.3", "z-ai/glm-5.2"... The
// leading boundary keeps older "chatglm" ids from matching as newer GLM versions.
export function parseGlmModel(model: unknown): GlmModel | null {
  if (typeof model !== "string") return null;
  const match = model.toLowerCase().match(/(?:^|[^a-z])glm[-_.\s]?v?(\d+)(?:[-_.](\d+))?/);
  if (!match) return null;
  const major = parseInt(match[1], 10);
  const minor = match[2] ? parseInt(match[2], 10) : 0;
  const atLeast = (needMajor: number, needMinor: number) => major > needMajor || (major === needMajor && minor >= needMinor);
  return {
    supportsEffort: atLeast(5, 2),
    // Future versions are treated as forced-thinking: skipping "disabled" on a model
    // that allows it only loses the speed optimization, but sending "disabled" to a
    // model that rejects it fails the whole request.
    forcedThinking: atLeast(5, 3),
  };
}

// Applies the session's level to a GLM chat/completions request body (in place).
// Returns false when the request must stay untouched (not a GLM-5.2+ model).
export function applyZaiLevel(body: any, level: EffortLevel, url: string): boolean {
  const glm = parseGlmModel(body?.model);
  if (!glm?.supportsEffort) return false;

  const zai = ZAI_LEVEL_REQUEST[level];

  if (OPENCODE_GO_URL.test(url)) {
    // The gateway rejects the "thinking" field, so effort rides on reasoning_effort alone.
    // glm-5.2 accepts "minimal" (skips thinking entirely); glm-5.3+ cannot skip thinking,
    // so simple tasks fall back to "low". "none" is rejected and is never sent.
    delete body.thinking;
    body.reasoning_effort = zai.thinking || glm.forcedThinking ? zai.effort : "minimal";
    // The Go provider ignores event.options.maxTokens, so the level cap is enforced
    // on the wire instead (the field OpenCode itself sends on this route). OpenCode's
    // pre-filled cap is model-aware, so the level cap only ever lowers it.
    const wanted = LEVEL_REQUEST[level].maxTokens;
    const existing = body.max_completion_tokens ?? body.max_tokens;
    body.max_completion_tokens =
      typeof existing === "number" && existing > 0 ? Math.min(wanted, existing) : wanted;
    return true;
  }

  // Direct Z.ai API (https://api.z.ai/api/paas/v4): thinking.type plus reasoning_effort.
  // reasoning_effort only takes effect while thinking is enabled.
  if (!zai.thinking && !glm.forcedThinking) {
    body.thinking = { ...(body.thinking ?? {}), type: "disabled" };
    delete body.reasoning_effort;
  } else {
    body.thinking = { ...(body.thinking ?? {}), type: "enabled" };
    body.reasoning_effort = zai.effort;
  }
  return true;
}

// Applies the session's level to OpenAI GPT reasoning requests. OpenAI's
// Responses API uses reasoning.effort; Chat Completions uses reasoning_effort.
export function applyOpenAiLevel(body: any, level: EffortLevel, url: string): boolean {
  const pathname = url.split(/[?#]/, 1)[0].replace(/\/+$/, "");
  const effort = LEVEL_REQUEST[level].effort;

  if (/\/responses$/i.test(pathname)) {
    body.reasoning = {
      ...(body.reasoning && typeof body.reasoning === "object" ? body.reasoning : {}),
      effort,
    };
    return true;
  }

  if (/\/chat\/completions$/i.test(pathname)) {
    body.reasoning_effort = effort;
    return true;
  }

  return false;
}

// Xiaomi MiMo request fields per complexity level (MiMo-V2.5 onwards).
// thinking: the chain-of-thought toggle (thinking.type on /v1/chat/completions
// and on the Anthropic-compatible /messages surface). On the Responses API
// thinking is controlled through reasoning.effort: "none" disables it, while
// "low", "medium" and "high" all enable thinking with identical behavior today
// (Xiaomi does not yet differentiate their intensity), so the levels map one to
// one for when it does. Only none/low/medium/high are ever sent: those are the
// values MiMo's chat completions surface accepts (verified live through the
// OpenCode Go gateway, which proxies MiMo on its openai-compatible route).
export const MIMO_LEVEL_REQUEST = {
  simple: { thinking: false, effort: "none" },
  medium: { thinking: true, effort: "medium" },
  high: { thinking: true, effort: "high" },
} as const;

// Matches "mimo-v2.5", "MiMo-V2.6-Pro", "xiaomi/mimo-v2.5-pro",
// "mimo-v2.6-pro-ultraspeed", "mimo2.6", "mimo-v2.6.1"... The negative
// lookahead keeps size-suffixed legacy ids ("MiMo-7B-RL", "mimo-70b") from
// matching. Only MiMo-V2.5 onwards is accepted: earlier versions
// ("mimo-v2-flash") have no thinking controls, and future versions keep working.
export function parseMimoModel(model: unknown): boolean {
  if (typeof model !== "string") return false;
  const match = model.toLowerCase().match(/(?:^|[^a-z])mimo[-_.\s]?v?(\d+)(?:[-_.](\d+))?(?!\d|b(?![a-z]))/);
  if (!match) return false;
  const major = parseInt(match[1], 10);
  const minor = match[2] ? parseInt(match[2], 10) : 0;
  return major > 2 || (major === 2 && minor >= 5);
}

// OpenRouter speaks one unified reasoning parameter on every route and strips
// provider-specific shapes such as MiMo's "thinking".
export function isOpenRouterUrl(url: string): boolean {
  try {
    return /(^|\.)openrouter\.ai$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

// Applies the session's level to a Xiaomi MiMo request body (in place). Returns
// false when the request must stay untouched (not a MiMo-V2.5+ model, or an
// endpoint shape MiMo does not serve). The field dialect is chosen per surface:
// - /responses (Xiaomi's OpenAI Responses surface): reasoning.effort, where
//   "none" disables thinking. The reasoning object holds effort alone.
// - /chat/completions on the OpenCode Go gateway: reasoning_effort plus
//   max_completion_tokens, since the Go provider ignores event.options.maxTokens.
//   Verified live: the route accepts none/low/medium/high ("minimal" is rejected)
//   and the level caps fit its 131072-token completion limit.
// - /chat/completions on OpenRouter: the unified reasoning.effort parameter
//   (effort replaces the reasoning object; effort and max_tokens are mutually
//   exclusive there).
// - /chat/completions elsewhere (Xiaomi's own API and compatible endpoints) and
//   the Anthropic-compatible /messages surface: the native thinking.type, whose
//   object holds type alone (no budget is accepted).
export function applyMimoLevel(body: any, level: EffortLevel, url: string): boolean {
  if (!parseMimoModel(body?.model)) return false;

  const request = MIMO_LEVEL_REQUEST[level];
  const pathname = url.split(/[?#]/, 1)[0].replace(/\/+$/, "");
  const isChat = /\/chat\/completions$/i.test(pathname);

  if (/\/responses$/i.test(pathname)) {
    body.reasoning = { effort: request.effort };
    return true;
  }

  if (isChat && OPENCODE_GO_URL.test(url)) {
    body.reasoning_effort = request.effort;
    body.max_completion_tokens = LEVEL_REQUEST[level].maxTokens;
    return true;
  }

  if (isChat && isOpenRouterUrl(url)) {
    body.reasoning = { effort: request.effort };
    return true;
  }

  if (isChat || isAnthropicMessagesEndpoint(url)) {
    body.thinking = { type: request.thinking ? "enabled" : "disabled" };
    return true;
  }

  return false;
}

// Google Gemini levels per complexity level (Gemini 3 onwards, thinkingLevel).
// Thinking cannot be fully disabled on Gemini 3+ and "minimal" is deliberately
// not used: it errors on Gemini 3.8+ and Gemini 4, while "low" is Google's
// documented latency/cost tier and is supported everywhere.
export const GEMINI_LEVEL_REQUEST = {
  simple: "low",
  medium: "medium",
  high: "high",
} as const;

// Matches "gemini-3-flash-preview", "gemini-3.1-pro-preview", "gemini-3.8-flash",
// "gemini-4-argon", "google/gemini-3.5-flash-lite"... Only Gemini 3 onwards: the
// 2.5 generation speaks the older thinkingBudget instead of thinkingLevel.
// Media/specialist variants (image, tts, live, audio, speech, robotics) have
// their own level sets and stay untouched, as do versionless aliases.
export function parseGeminiModel(model: unknown): { supportsMedium: boolean } | null {
  if (typeof model !== "string") return null;
  const id = model.toLowerCase();
  if (/(?:image|tts|live|audio|speech|robotics)/.test(id)) return null;
  const match = id.match(/(?:^|[^a-z])gemini[-_.\s]?v?(\d+)(?:[-_.](\d+))?(?!\d)/);
  if (!match) return null;
  const major = parseInt(match[1], 10);
  const minor = match[2] ? parseInt(match[2], 10) : 0;
  if (major < 3) return null;
  // gemini-3-pro (3.0) supports only "low" and "high"; every later model adds "medium".
  return { supportsMedium: !(major === 3 && minor === 0 && /pro/.test(id)) };
}

// Google-style endpoints carry the model in the path (/models/{model}:action)
// instead of the request body.
export function modelFromGooglePath(url: string): string | null {
  return url.split(/[?#]/, 1)[0].match(/\/models\/([^/:]+)(?::|$)/)?.[1] ?? null;
}

// Applies the session's level to a Google Gemini request body (in place).
// Returns false when the request must stay untouched (not a Gemini 3+ model, or
// an endpoint shape Gemini does not serve). The field dialect:
// - :generateContent / :streamGenerateContent (Google AI, Vertex AI and the
//   OpenCode Go google route): generationConfig.thinkingConfig.thinkingLevel.
//   Gemini 3+ rejects thinkingBudget and thinkingLevel together (verified live
//   through Go: "You can only set only one of thinking budget and thinking
//   level"), so any budget is dropped. The level cap is enforced as
//   maxOutputTokens on the Go route only, where event.options.maxTokens is
//   ignored (verified live: the route accepts the full 131072 cap).
// - /chat/completions (Google's OpenAI-compatible surface, OpenRouter, Go's
//   openai route): reasoning_effort, which those surfaces map to thinkingLevel.
export function applyGeminiLevel(body: any, level: EffortLevel, url: string): boolean {
  const gemini = parseGeminiModel(typeof body?.model === "string" ? body.model : modelFromGooglePath(url));
  if (!gemini) return false;

  const pathname = url.split(/[?#]/, 1)[0].replace(/\/+$/, "");
  const thinkingLevel = level === "medium" && !gemini.supportsMedium ? "high" : GEMINI_LEVEL_REQUEST[level];

  if (/:(?:streamGenerateContent|generateContent)$/i.test(pathname)) {
    const generationConfig = { ...(body.generationConfig ?? {}) };
    const thinkingConfig: any = { ...(generationConfig.thinkingConfig ?? {}) };
    delete thinkingConfig.thinkingBudget;
    generationConfig.thinkingConfig = { ...thinkingConfig, thinkingLevel };
    if (OPENCODE_GO_URL.test(url)) generationConfig.maxOutputTokens = LEVEL_REQUEST[level].maxTokens;
    body.generationConfig = generationConfig;
    return true;
  }

  if (/\/chat\/completions$/i.test(pathname)) {
    body.reasoning_effort = thinkingLevel;
    return true;
  }

  return false;
}

// Xiaomi MiMo and Google Gemini are matched by version; Qwen additionally
// matches versionless product ids (qwen-plus, qwen-max...) because Alibaba
// keeps those as live hybrid-thinking aliases.

// Qwen levels per complexity level. Qwen's native knob is a boolean
// (enable_thinking / thinking.type) to turn thought on or off, plus an
// intensity: reasoning_effort on Chat Completions/DashScope (low/medium/xhigh
// on Qwen3.8; low/medium/high on Qwen3.5-3.7), reasoning.effort on the
// Responses surface (supports xhigh there), and output_config.effort (Claude
// style) on the Anthropic-compatible surface. "high" is mapped to "xhigh" where
// Qwen's top tier is xhigh. Simple turns thinking off entirely
// (enable_thinking=false / thinking.type=disabled). thinking_budget and
// thinking.budget_tokens are never sent: they conflict with or are rejected
// alongside the effort knobs.
export const QWEN_LEVEL_REQUEST = {
  simple: { thinking: false, effort: "low" },
  medium: { thinking: true, effort: "medium" },
  high: { thinking: true, effort: "high" },
} as const;

// Matches "qwen3.8-max", "qwen3.7-plus", "qwen3.6-flash", "qwen3.5-plus",
// "qwen3.8-omni-flash", "qwen3-coder-plus", "qwen/qwen3.7-max" (OpenRouter
// prefix), and the versionless flagship aliases "qwen-plus", "qwen-max",
// "qwen-turbo", "qwen-flash". Gate at Qwen3.5+ or a versionless flagship alias.
// Qwen3-Coder, Qwen3-VL, Qwen3.5-Omni (self-contradictory thinking support) and
// qwen1.5/2.x have no safe thinking knob and are excluded. "thinkingOnly" marks
// the few models that always think and cannot disable it (their simple level
// falls back to the lowest effort instead of off); "xhigh" marks models whose top
// effort tier is xhigh rather than high (Qwen3.8+).
export function parseQwenModel(model: unknown): { thinkingOnly: boolean; xhigh: boolean } | null {
  if (typeof model !== "string") return null;
  const id = model.toLowerCase().split("/").pop() ?? "";
  if (!id.startsWith("qwen")) return null;

  // Versionless flagship aliases (no digit right after "qwen").
  if (!/^qwen\d/.test(id)) {
    if (/^(qwen)-(plus|max|turbo|flash)(-|$)/.test(id)) return { thinkingOnly: false, xhigh: false };
    return null;
  }

  // A version digit follows. Reject Qwen3-Coder / Qwen3-VL / audio / math and
  // the Qwen3.5-Omni speech family (its thinking support is self-contradictory
  // across Alibaba's pages, so it is left untouched rather than risk a foreign field).
  if (/^qwen3-(coder|vl|audio|math)/.test(id)) return null;
  if (/^qwen3\.5-omni/.test(id)) return null;
  const match = id.match(/^qwen(\d+)(?:[._-](\d+))?/);
  if (!match) return null;
  const major = parseInt(match[1], 10);
  const minor = match[2] ? parseInt(match[2], 10) : 0;

  if (major < 3) return null;
  if (major === 3 && minor === 0 && /-(coder|vl|omni|audio|math)/.test(id)) return null;
  if (major === 3 && minor < 5 && !/-(plus|max|turbo|flash)/.test(id)) return null;

  // Qwen3.8's top effort tier is "xhigh" (not "high"); 3.5-3.7 use "high".
  const xhigh = major > 3 || (major === 3 && minor >= 8);
  // Thinking-only models cannot disable thinking.
  const thinkingOnly = /^qwen3\.8-2\.4t/.test(id) || /-preview$/.test(id) || /^qwen3\.7-max-2026-05-17/.test(id);
  return { thinkingOnly, xhigh };
}

// Applies the session's level to a Qwen request body (in place). Returns false
// when the request must stay untouched (not a Qwen model, or an endpoint shape
// Qwen does not serve). The field dialect is chosen per surface:
// - /chat/completions (OpenAI-compatible, DashScope, OpenRouter, Go): the
//   boolean enable_thinking to turn thought on/off, plus reasoning_effort as
//   the intensity. Simple sets enable_thinking=false (and drops any effort or
//   budget so no conflicting knob survives).
// - /responses (OpenAI-compatible Responses): reasoning.effort, the documented
//   knob there. Simple maps to "none" when the model supports off, else "low".
// - /messages (Anthropic-compatible): thinking.type to turn thought on/off, with
//   output_config.effort (Claude-style) as the intensity. thinking.budget_tokens
//   is deliberately NOT sent — the Go anthropic route and Claude-style surfaces
//   reject it, while output_config.effort is the portable intensity knob. Simple
//   sets type=disabled (dropping any budget). Verified live through Go.
export function applyQwenLevel(body: any, level: EffortLevel, url: string): boolean {
  const qwen = parseQwenModel(body?.model);
  if (!qwen) return false;

  const request = QWEN_LEVEL_REQUEST[level];
  const pathname = url.split(/[?#]/, 1)[0].replace(/\/+$/, "");
  const on = level !== "simple" || qwen.thinkingOnly;
  const effort = level === "high" && qwen.xhigh ? "xhigh" : request.effort;

  if (/\/responses$/i.test(pathname)) {
    body.reasoning = { effort: on ? effort : qwen.thinkingOnly ? "low" : "none" };
    return true;
  }

  if (/\/chat\/completions$/i.test(pathname)) {
    delete body.thinking_budget;
    delete body.reasoning;
    if (!on) {
      delete body.reasoning_effort;
      body.enable_thinking = false;
    } else {
      body.enable_thinking = true;
      body.reasoning_effort = effort;
    }
    return true;
  }

  if (isAnthropicMessagesEndpoint(url)) {
    const thinking: any = { ...(body.thinking ?? {}) };
    delete thinking.budget_tokens;
    thinking.type = on ? "enabled" : "disabled";
    body.thinking = thinking;
    if (on) body.output_config = { ...(body.output_config ?? {}), effort };
    return true;
  }

  return false;
}

// Moonshot Kimi levels per complexity level. Kimi's thinking control differs per
// generation (Moonshot's Model Parameter Reference, verified live through the
// OpenCode Go openai route):
// - kimi-k3: thinking always on; intensity via top-level reasoning_effort
//   ("low"/"high"/"max", default "max"). No thinking parameter (errors if sent).
//   Verified: reasoning_effort low reduces reasoning tokens vs max.
// - kimi-k2.7-code / -highspeed: thinking always on, cannot be disabled
//   (thinking {type:"disabled"} -> 400 "only type=enabled is allowed for this
//   model"). No documented effort field; it always reasons.
// - kimi-k2.6: thinking switchable via thinking.type ("enabled"/"disabled");
//   no effort field.
// Intensity is therefore only expressible on K3 (reasoning_effort low/max). K3
// "high" is not sent — its documented top is "max" and "high" maps ambiguously,
// so medium/high both use "max". Simple disables thinking where the model allows
// (k2.6), else falls back to the lowest effort (k3 "low"; k2.7 always reasons).
export const KIMI_LEVEL_REQUEST = {
  simple: { thinking: false, effort: "low", maxEffort: "low" },
  medium: { thinking: true, effort: "high", maxEffort: "max" },
  high: { thinking: true, effort: "max", maxEffort: "max" },
} as const;

// Matches the active Kimi models "kimi-k2.7-code", "kimi-k2.7-code-highspeed",
// "kimi-k2.6", "kimi-k3", "kimi-k3-swarm-max", and OpenRouter-prefixed
// "kimi/kimi-k2.7-code" / "moonshotai/kimi-k3". Gate at kimi-k2.7+ or kimi-k3:
// the retired kimi-k2-thinking / kimi-k2.5 / moonshot-v1-* ids and non-Kimi ids
// (glm, qwen, mimo) stay untouched. "kind" is "k3" (effort field), "k27"
// (thinking-only, no effort field) or "k26" (switchable thinking, no effort field).
export function parseKimiModel(model: unknown): { kind: "k3" | "k27" | "k26" } | null {
  if (typeof model !== "string") return null;
  const id = model.toLowerCase().split("/").pop() ?? "";
  if (!id.startsWith("kimi")) return null;

  if (/^kimi-k?3/.test(id)) return { kind: "k3" };
  if (/^kimi-k2\.7/.test(id)) return { kind: "k27" };
  if (/^kimi-k2\.6/.test(id)) return { kind: "k26" };
  return null;
}

// Applies the session's level to a Moonshot Kimi request body (in place).
// Returns false when the request must stay untouched (not an active Kimi model,
// or an endpoint shape Kimi does not serve). The field dialect per generation:
// - kimi-k3: reasoning_effort (low/high/max) on /chat/completions and /responses
//   (reasoning.effort); thinking is always on so no toggle is sent.
// - kimi-k2.7-code: thinking always on; only {"type":"enabled","keep":"all"} is
//   accepted on /chat/completions (verified against Moonshot's reference), so the
//   rewrite emits exactly that and never "disabled" (which errors).
// - kimi-k2.6: thinking.type ("enabled"/"disabled") toggles thought on/off.
// The /messages (Anthropic) surface maps thinking.type there; K3 effort rides on
// output_config.effort on that surface (Claude-style).
export function applyKimiLevel(body: any, level: EffortLevel, url: string): boolean {
  const kimi = parseKimiModel(body?.model);
  if (!kimi) return false;

  const request = KIMI_LEVEL_REQUEST[level];
  const pathname = url.split(/[?#]/, 1)[0].replace(/\/+$/, "");
  // Only k2.6 can turn thinking off; k3 and k2.7 always think.
  const canDisable = kimi.kind === "k26";
  const on = level !== "simple" || !canDisable;

  if (/\/chat\/completions$/i.test(pathname)) {
    delete body.reasoning;
    if (kimi.kind === "k3") {
      delete body.thinking;
      body.reasoning_effort = on ? request.maxEffort : "low";
      return true;
    }
    delete body.reasoning_effort;
    if (kimi.kind === "k27") {
      // Thinking-only: only {"type":"enabled","keep":"all"} is accepted.
      body.thinking = { type: "enabled", keep: "all" };
      return true;
    }
    // k2.6: switchable thinking, no effort field.
    body.thinking = { type: on ? "enabled" : "disabled" };
    return true;
  }

  if (/\/responses$/i.test(pathname)) {
    if (kimi.kind === "k3") {
      body.reasoning = { effort: on ? request.maxEffort : "low" };
      return true;
    }
    return false;
  }

  if (isAnthropicMessagesEndpoint(url)) {
    if (kimi.kind === "k3") {
      // K3 always thinks and exposes no toggle; effort rides on output_config.
      delete body.thinking;
      body.output_config = { ...(body.output_config ?? {}), effort: on ? request.maxEffort : "low" };
      return true;
    }
    const thinking: any = { ...(body.thinking ?? {}) };
    if (kimi.kind === "k27") {
      // Thinking-only; keep is not documented on the Anthropic surface, so only type.
      thinking.type = "enabled";
    } else {
      thinking.type = on ? "enabled" : "disabled";
    }
    body.thinking = thinking;
    return true;
  }

  return false;
}

// xAI Grok request fields per complexity level. Grok's knob is reasoning_effort
// on /chat/completions and reasoning.effort on /responses; there is no separate
// thinking toggle. What differs per generation is the vocabulary and whether
// reasoning can be turned off (xAI's Reasoning docs and the grok-4.3 model card):
// - grok-4.3: reasoning is configurable and CAN be disabled ("none"), with
//   low/medium/high/xhigh effort tiers (default "low").
// - grok-4.5 / 4.6 / 4.7: reasoning CANNOT be disabled; tiers are low/medium/high
//   (default "high"), plus "xhigh" from grok-4.6 onwards.
// - grok-4 and older (grok-3-mini, retired grok-4-fast): effort is either
//   rejected (grok-4 errors on reasoning_effort) or is a separate model id, so
//   they are left untouched rather than risk a foreign or 400ing field.
// Simple disables reasoning only where the model allows it (grok-4.3 "none"),
// falling back to the lowest effort otherwise. "high" maps to "xhigh" where the
// model's top tier is xhigh (grok-4.3/4.6+), mirroring the Qwen convention.
export const GROK_LEVEL_REQUEST = {
  simple: { thinking: false, effort: "low" },
  medium: { thinking: true, effort: "medium" },
  high: { thinking: true, effort: "high" },
} as const;

// Grok capabilities parsed from the model id found in a request body.
// canDisable: reasoning can be switched off ("none") — grok-4.3 only. Models
// that cannot disable it fall back to the lowest effort on the simple level.
// xhigh: the top effort tier is "xhigh" rather than "high" (grok-4.3, 4.6+).
export interface GrokModel {
  canDisable: boolean;
  xhigh: boolean;
}

// Matches "grok-4.3", "grok-4.5", "Grok-4.6", "grok-4.7", "x-ai/grok-4.3",
// "grok4.3"... Only grok-4.3 onwards is accepted: the 4.0 generation rejects
// reasoning_effort, and grok-3-mini / grok-4-fast use their own (retired) ids.
// Multi-agent variants route their reasoning knob at agent count, not effort,
// so they are excluded, as are media models (imagine, voice, vision, tts).
export function parseGrokModel(model: unknown): GrokModel | null {
  if (typeof model !== "string") return null;
  const id = model.toLowerCase().split("/").pop() ?? "";
  if (/(?:imagine|voice|vision|tts|image|agent)/.test(id)) return null;
  const match = id.match(/^grok[-_.\s]?v?(\d+)(?:[._-](\d+))?/);
  if (!match) return null;
  const major = parseInt(match[1], 10);
  const minor = match[2] ? parseInt(match[2], 10) : 0;
  // grok-4.3 is the first generation with a configurable reasoning knob.
  if (major < 4 || (major === 4 && minor < 3)) return null;
  const atLeast = (needMajor: number, needMinor: number) => major > needMajor || (major === needMajor && minor >= needMinor);
  return {
    // "none" is a grok-4.3-only tier; 4.5+ cannot disable reasoning.
    canDisable: !atLeast(4, 5),
    // grok-4.3 and grok-4.6+ top out at xhigh; grok-4.5 is high-only.
    xhigh: !atLeast(4, 5) || atLeast(4, 6),
  };
}

// Applies the session's level to a Grok request body (in place). Returns false
// when the request must stay untouched (not a grok-4.3+ model, or an endpoint
// shape Grok does not serve). The field dialect per surface:
// - /responses (xAI's OpenAI Responses surface): reasoning.effort.
// - /chat/completions (xAI's OpenAI-compatible surface, OpenRouter, any gateway):
//   reasoning_effort, unless OpenRouter's unified reasoning.effort is expected.
// Simple sets "none" where the model supports it (grok-4.3), else the lowest
// effort (Grok 4.5+ reasons regardless). presencePenalty, frequencyPenalty and
// stop are rejected by Grok reasoning models, but those are the caller's fields
// and are left alone here.
export function applyGrokLevel(body: any, level: EffortLevel, url: string): boolean {
  const grok = parseGrokModel(body?.model);
  if (!grok) return false;

  const request = GROK_LEVEL_REQUEST[level];
  const pathname = url.split(/[?#]/, 1)[0].replace(/\/+$/, "");
  const effort = level === "high" && grok.xhigh ? "xhigh" : request.effort;
  const value = level === "simple" && !grok.canDisable ? effort : level === "simple" ? "none" : effort;

  if (/\/responses$/i.test(pathname)) {
    body.reasoning = { ...(body.reasoning && typeof body.reasoning === "object" ? body.reasoning : {}), effort: value };
    return true;
  }

  if (/\/chat\/completions$/i.test(pathname)) {
    if (isOpenRouterUrl(url)) body.reasoning = { effort: value };
    else body.reasoning_effort = value;
    return true;
  }

  return false;
}

// MiniMax request fields per complexity level (MiniMax-M3 family onwards).
// MiniMax exposes two separate knobs (MiniMax's OpenAI SDK / Chat Completions docs):
// - thinking: {type} is the on/off switch. Its type is only "disabled" or
//   "adaptive" — NOT "enabled" (unlike Xiaomi MiMo / Kimi / Qwen, which use
//   "enabled"). Omitting thinking leaves thinking on (adaptive). "disabled" is
//   honored on MiniMax-M3 alone; MiniMax-M3.1-Flash-Preview returns HTTP 400
//   (it always thinks) and the M2.x models accept-but-ignore it.
// - reasoning_effort tunes thinking depth: low | medium | high | xhigh | max
//   (default "max"). It is honored on MiniMax-M3.1-Flash-Preview only; M3 and
//   M2.x ignore it. "none" is NOT accepted anywhere and returns HTTP 400.
// M2.x and older think at a fixed depth and can neither be disabled nor tuned,
// so they are left untouched rather than risk a foreign or 400ing field.
export const MINIMAX_LEVEL_REQUEST = {
  // MiniMax-M3 needs adaptive thinking for reliable agent/tool turns. Keep it
  // enabled even on simple prompts; disabling it can produce an empty response.
  simple: { effort: "low" },
  medium: { effort: "medium" },
  high: { effort: "max" },
} as const;

// MiniMax capabilities parsed from the model id in a request body.
// supportsThinkingToggle: M3 accepts thinking.type, but the agent always sets it
// to adaptive because disabling it can yield an empty response. M3.1+ cannot
// disable thinking and instead tunes depth through effort. Models without either
// capability are left untouched.
export interface MiniMaxModel {
  supportsThinkingToggle: boolean;
  tunable: boolean;
}

// Matches "MiniMax-M3", "minimax-m3.1-flash-preview", "minimax/minimax-m3",
// "minimax-m3.1"... Gate at MiniMax-M3 onwards: the M2.x generation (M2, M2.1,
// M2.5, M2.7 and their -highspeed pairs) can neither disable thinking nor tune
// its depth, and the M1 / abab lines predate thinking controls entirely. Both
// flags come from the version: M3 (3.0) can disable but not tune depth; M3.1+
// (the Flash preview) always thinks but tunes depth via reasoning_effort.
export function parseMiniMaxModel(model: unknown): MiniMaxModel | null {
  if (typeof model !== "string") return null;
  const id = model.toLowerCase().split("/").pop() ?? "";
  const match = id.match(/^minimax[-_.\s]?m?(\d+)(?:[._-](\d+))?/);
  if (!match) return null;
  const major = parseInt(match[1], 10);
  const minor = match[2] ? parseInt(match[2], 10) : 0;
  if (major < 3) return null;
  return {
    // thinking.type "disabled" is accepted by MiniMax-M3 only (M3.1-Flash 400s).
    supportsThinkingToggle: minor === 0,
    // reasoning_effort tunes depth on M3.1-Flash-Preview only (M3 ignores it).
    tunable: minor > 0,
  };
}

// Applies the session's level to a MiniMax request body (in place). Returns false
// when the request must stay untouched (not a MiniMax-M3+ model, or an endpoint
// shape MiniMax does not serve). The field dialect per surface:
// - /messages (MiniMax's Anthropic-compatible surface, the one OpenCode Go and
//   other agents use): thinking.type as the on/off switch where the model accepts
//   it (MiniMax-M3), plus output_config.effort where the model tunes depth
//   (M3.1-Flash). Note the M3 default here is OFF when thinking is omitted, so
//   the switch is written on every level (adaptive enables it).
// - /chat/completions (MiniMax's OpenAI-compatible surface): thinking.type where
//   the model accepts it (MiniMax-M3, default ON), plus reasoning_effort where the
//   model tunes depth (M3.1-Flash). OpenRouter speaks its unified reasoning.effort
//   instead of either field.
// - /responses (MiniMax's OpenAI Responses surface): reasoning.effort, whose
//   "none" is rejected exactly like reasoning_effort, so the simple level sends
//   the lowest effort there.
// MiniMax-M3 keeps adaptive thinking enabled at every level: disabling it can
// yield an empty response, and agent turns need its interleaved reasoning to
// consume tool results reliably. Simple M3.1 turns use the lowest effort instead.
// presence_penalty, frequency_penalty and logit_bias are ignored by MiniMax, but
// those are the caller's fields and are left alone here.
export function applyMiniMaxLevel(body: any, level: EffortLevel, url: string): boolean {
  const minimax = parseMiniMaxModel(body?.model);
  if (!minimax) return false;

  const request = MINIMAX_LEVEL_REQUEST[level];
  const pathname = url.split(/[?#]/, 1)[0].replace(/\/+$/, "");

  if (isAnthropicMessagesEndpoint(url)) {
    // MiniMax's /messages: keep M3 adaptive at every level; M3.1-Flash always
    // thinks and tunes depth through output_config.effort. "none" is not accepted.
    if (minimax.supportsThinkingToggle) body.thinking = { type: "adaptive" };
    if (minimax.tunable) body.output_config = { ...(body.output_config ?? {}), effort: request.effort };
    return true;
  }

  if (/\/responses$/i.test(pathname)) {
    // reasoning.effort has no "none"; the lowest effort stands in for off.
    body.reasoning = { ...(body.reasoning && typeof body.reasoning === "object" ? body.reasoning : {}), effort: request.effort };
    return true;
  }

  if (/\/chat\/completions$/i.test(pathname)) {
    if (isOpenRouterUrl(url)) {
      body.reasoning = { effort: request.effort };
      return true;
    }
    if (minimax.supportsThinkingToggle) body.thinking = { type: "adaptive" };
    if (minimax.tunable) body.reasoning_effort = request.effort;
    return true;
  }

  return false;
}

// Effort dialect detection is per request, from the model actually being requested.
// The http.request hook event carries the provider's own model reference
// (event.model), even when a gateway like OpenCode Go proxies many models
// (Claude, GLM, GPT...) through a single server, so one model's dialect is
// never injected into another model's request.

// Claude models speak the Anthropic /v1/messages dialect (api.anthropic.com or
// compatible gateways). Claude through a chat/completions endpoint stays untouched.
export function isAnthropicMessagesEndpoint(url: string): boolean {
  const pathname = url.split(/[?#]/, 1)[0].replace(/\/+$/, "");
  return /\/messages$/i.test(pathname);
}

// GPT reasoning models accept reasoning effort: gpt-5 onwards plus the o-series.
export const OPENAI_REASONING_MODEL = /(?:^|[/\-_.\s])(?:gpt-[5-9]|o[134])(?:[-_.\s]|$)/i;

// Local inference servers (llama.cpp, Ollama, LM Studio...) run on loopback or
// LAN hosts. The kind of server is identified once per origin via GET /v1/models
// (data[].owned_by): "llamacpp" for llama.cpp, "library" (the default Ollama
// username) or "ollama" for Ollama, and "lmstudio"/"organization_owner" for
// LM Studio. A probe that fails is cached as null (unknown) and retried only
// after the plugin reloads.
export type LocalServer = "llamacpp" | "ollama" | "lmstudio";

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

export const localServerByOrigin = new Map<string, Promise<LocalServer | null>>();

export function detectLocalServer(url: string): Promise<LocalServer | null> {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return Promise.resolve(null);
  }

  let probe = localServerByOrigin.get(origin);
  if (!probe) {
    probe = (async () => {
      try {
        const response = await fetch(`${origin}/v1/models`, { signal: AbortSignal.timeout(2_000) });
        if (!response.ok) return null;
        const owners: string[] = (((await response.json()) as any)?.data ?? []).map((m: any) =>
          String(m?.owned_by ?? "")
        );
        if (owners.includes("llamacpp")) return "llamacpp";
        if (owners.includes("lmstudio") || owners.includes("organization_owner")) return "lmstudio";
        if (owners.some((owner) => owner === "library" || owner === "ollama")) return "ollama";
        return null;
      } catch {
        return null;
      }
    })();
    localServerByOrigin.set(origin, probe);
  }
  return probe;
}

// Reasoning effort written to local llama.cpp and Ollama requests. Both runtimes
// accept top-level reasoning_effort on /v1/chat/completions: "low" keeps
// thinking on at its lowest level, and "medium"/"high" scale it (the level
// reaches the chat template on llama.cpp and is mapped per model on Ollama).
export const LOCAL_EFFORT = {
  simple: "low",
  medium: "medium",
  high: "high",
} as const;

// Decides which effort dialect a request speaks from the model being requested
// (event.model, falling back to the request body's model field). Requests with
// an unknown dialect stay untouched. "local": a local inference server on a
// loopback or LAN host, whose kind (llama.cpp or Ollama) is probed separately.
export function detectBackend(model: { providerID?: string; id?: string } | undefined, body: any, url: string): EffortDialect | null {
  const modelId =
    typeof model?.id === "string" && model.id
      ? model.id
      : typeof body?.model === "string"
        ? body.model
        : "";

  // GLM models from 5.2 onwards, through the Z.ai API or the OpenCode Go gateway.
  if (parseGlmModel(modelId)?.supportsEffort) return "zai";
  // Claude models on a /v1/messages endpoint.
  if (/claude/i.test(modelId)) return isAnthropicMessagesEndpoint(url) ? "anthropic" : null;
  // GPT reasoning models through the OpenAI API or OpenCode Go.
  if (OPENAI_REASONING_MODEL.test(modelId)) return "openai";
  // Xiaomi MiMo models from v2.5 onwards through a remote API. A locally served
  // MiMo keeps the local server's own controls (reasoning_effort,
  // chat_template_kwargs) instead of the remote MiMo dialect.
  if (parseMimoModel(modelId) && !isLocalHost(url)) return "mimo";
  // Google Gemini models from Gemini 3 onwards through a remote API (the model
  // may live in the /models/{model}: URL path instead of the request body).
  if (parseGeminiModel(modelId || modelFromGooglePath(url)) && !isLocalHost(url)) return "gemini";
  // Qwen models from Qwen3.5 onwards, plus the versionless flagship aliases
  // (qwen-plus, qwen-max...), through a remote API. A locally served Qwen keeps
  // the local server's own controls.
  if (parseQwenModel(modelId) && !isLocalHost(url)) return "qwen";
  // Moonshot Kimi models from kimi-k2.7+/kimi-k3 through a remote API. A locally
  // served Kimi keeps the local server's own controls.
  if (parseKimiModel(modelId) && !isLocalHost(url)) return "kimi";
  if (parseGrokModel(modelId) && !isLocalHost(url)) return "grok";
  // MiniMax models from M3 onwards through a remote API. A locally served MiniMax
  // keeps the local server's own controls.
  if (parseMiniMaxModel(modelId) && !isLocalHost(url)) return "minimax";
  // Local inference servers (llama.cpp, Ollama) on loopback or LAN hosts.
  if (isLocalHost(url)) return "local";
  return null;
}

// Applies the session's level to a primary request body (in place) using the
// dialect detectBackend chose. Returns false when the request must stay
// untouched. The local branch probes the server kind once per origin.
export async function applyEffortToRequest(
  body: any,
  level: EffortLevel,
  url: string,
  dialect: EffortDialect,
): Promise<boolean> {
  if (dialect === "anthropic") {
    body.output_config = { ...body.output_config, effort: LEVEL_REQUEST[level].effort };
    return true;
  }
  if (dialect === "openai") return applyOpenAiLevel(body, level, url);
  if (dialect === "zai") return applyZaiLevel(body, level, url);
  if (dialect === "mimo") return applyMimoLevel(body, level, url);
  if (dialect === "gemini") return applyGeminiLevel(body, level, url);
  if (dialect === "qwen") return applyQwenLevel(body, level, url);
  if (dialect === "kimi") return applyKimiLevel(body, level, url);
  if (dialect === "grok") return applyGrokLevel(body, level, url);
  if (dialect === "minimax") return applyMiniMaxLevel(body, level, url);

  // Local inference server. Ollama and llama.cpp both take top-level
  // reasoning_effort on /v1/chat/completions; llama.cpp additionally takes
  // chat_template_kwargs for Qwen-style on/off templates. LM Studio's
  // OpenAI-compatible endpoint documents no reasoning field, so its requests
  // stay untouched.
  const pathname = url.split(/[?#]/, 1)[0].replace(/\/+$/, "");
  if (!/\/chat\/completions$/i.test(pathname)) return false;
  const server = await detectLocalServer(url);
  if (!server || server === "lmstudio") return false;
  if (server === "llamacpp") {
    body.chat_template_kwargs = {
      ...body.chat_template_kwargs,
      enable_thinking: LEVEL_REQUEST[level].thinking,
    };
  }
  body.reasoning_effort = LOCAL_EFFORT[level];
  return true;
}

// Effort dialect a primary request may speak, decided per request from the model
// being requested. "local": a local inference server (llama.cpp or Ollama) on a
// loopback or LAN host.
export type EffortDialect = "anthropic" | "openai" | "zai" | "mimo" | "gemini" | "qwen" | "kimi" | "grok" | "minimax" | "local";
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
  toolMinScore: number;
  // Compare the opening task with available skill descriptions using
  // embeddings and suggest the closest matches. Off when set to "off".
  skillSuggestions: "auto" | "off";
  // Long-term project memory in .ai/LONGTERM.md (only active when .ai exists).
  memory: boolean;
  memoryTopK: number;
  memoryMinScore: number;
  // Remove a stored fact when an explicitly remembered fact supersedes it.
  memoryPrune: boolean;
  // Cross-project user-preference memory in USER_REFLEX.md. Always active
  // regardless of .ai/: the file lives at a fixed user-chosen path. An absent
  // path falls back to USER_REFLEX.md in the system Documents directory.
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
  // disabled (complexity stays medium, tools stay unfiltered, no memory/search);
  // the decision model is still used for the shell guardrail and confidence.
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
  skillSuggestions?: string;
  skills?: string;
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
  const skillsOpt =
    (object?.skillSuggestions as string | undefined) ??
    (object?.skills as string | undefined) ??
    aliases.skillSuggestions ??
    aliases.skills;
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
    skillSuggestions: skillsOpt === "off" ? "off" : "auto",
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
      skillSuggestions:
        typeof options.skillSuggestions === "string" ? options.skillSuggestions : undefined,
      skills: typeof options.skills === "string" ? options.skills : undefined,
    },
  );
  deprecateTopLevelOptions(
    options,
    ["tools", "toolExposure", "skillSuggestions", "skills", "userMemoryPath"],
    "embeddings",
    deprecations,
  );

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
