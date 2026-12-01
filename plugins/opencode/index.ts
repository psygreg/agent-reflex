import { Plugin } from "@opencode/plugin";

type ProviderPreset =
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
const PRESET_BASE_URLS: Record<string, string | undefined> = {
  llamacpp: "http://127.0.0.1:8080/v1",
  ollama: "http://127.0.0.1:11434/v1",
  lmstudio: "http://127.0.0.1:1234/v1",
  typesafe: "https://api.typesafe.ai/v1",
  openrouter: "https://openrouter.ai/api/v1",
  vercel: "https://ai-gateway.vercel.sh/typesafe/v1",
  opencode: "https://opencode.ai/zen/v1",
  "opencode-go": "https://opencode.ai/inference/go/systemone/v1",
};

const REQUEST_TIMEOUT_MS = 20_000;
const SYSTEMONE_MAX_BATCH_QUESTIONS = 32;
const SYSTEMONE_DECISION_BATCH_WINDOW_MS = 12;
const COMPACT_SCORE_MAX_CHARS = 4_000;

// ---- EMBEDDINGS (optional retrieval features) ----
// A text embeddings endpoint enables the semantic features: tool retrieval,
// long-term project memory, semantic code/docs search and the semantic answer
// cache. The endpoint is OpenAI-compatible (POST <baseURL>/embeddings with
// { model, input }); llama.cpp, Ollama and LM Studio all serve that shape.
// Everything is disabled unless the `embeddings` option is configured, so the
// default installation never contacts this endpoint.
const EMBEDDINGS_DEFAULT_BASE_URL = "http://127.0.0.1:1118/v1";
const EMBEDDINGS_TIMEOUT_MS = 20_000;
const EMBEDDINGS_MAX_BATCH = 16;
const EMBEDDINGS_MAX_INPUT_CHARS = 8_000;
const EMBEDDINGS_CACHE_MAX = 8_000;
// A failed endpoint is not hammered on every model call: after a failure the
// client waits this long before trying again. Retrieval then fails open.
const EMBEDDINGS_RETRY_MS = 30_000;

// Semantic tool retrieval: the prompt is embedded and compared with each exposed
// tool's name + description. The always-keep core and any tool already used in
// the session are untouched; only the long-tail candidates compete for the
// remaining top-k slots.
const TOOL_RETRIEVAL_TOP_K = 8;
const TOOL_RETRIEVAL_MIN_SCORE = 0.2;

// Long-term project memory (.ai/LONGTERM.md): retrieval floor and bounds.
const MEMORY_TOP_K = 4;
const MEMORY_MIN_SCORE = 0.3;
const MEMORY_MAX_CHARS = 1_800;
const MEMORY_CHUNK_CHARS = 900;
const MEMORY_FACT_MAX_CHARS = 500;
const MEMORY_MAX_CHUNKS = 2_000;
const MEMORY_MAX_FILE_BYTES = 2 * 1024 * 1024;
// Automatic capture independent of compaction. A long single-turn agent loop
// (one user message, dozens of tool continuations) never reaches the
// compaction path, but it still has durable facts worth memory. The capture
// pass keeps the newest messages out of the extraction window, batches the
// older prose, and runs the same digest primitive the compaction fold uses.
const MEMORY_CAPTURE_KEEP_RECENT = 20;
const MEMORY_CAPTURE_BATCH_MIN = 6;
const MEMORY_CAPTURE_BATCH_CHARS = 6_000;
const MEMORY_CAPTURE_MAX_PENDING = 60;

// Memory maintenance. There are two removal paths:
//  - the reflex_forget tool removes a fact the model names explicitly (exact,
//    substring, or semantic candidates when the wording differs);
//  - an explicitly remembered fact can supersede related stored facts. The
//    candidate pairs are narrowed with embeddings first, then one classifier
//    question per pair decides whether the older fact would now mislead future
//    work. Only pairs above the confirmation threshold are deleted.
// Background capture and compaction never delete contradictions on their own:
// their facts come from older turns, so a newer stored fact is the safer one.
const MEMORY_PRUNE_MIN_SIMILARITY = 0.55;
const MEMORY_PRUNE_CONFIRM_SCORE = 0.85;
const MEMORY_PRUNE_MAX_SCAN = 400;
const MEMORY_PRUNE_MAX_NEW_FACTS = 8;
const MEMORY_PRUNE_MAX_PER_FACT = 3;
const MEMORY_PRUNE_MAX_PAIRS = 12;
const MEMORY_FORGET_MIN_SIMILARITY = 0.55;
const MEMORY_FORGET_MAX_SCAN = 500;
const MEMORY_FORGET_MAX_CANDIDATES = 5;

// Semantic answer cache: off unless explicitly enabled. Only the opening turn
// of a conversation is cached (system prompt + tool set + model must match),
// and only plain-text answers with no tool calls are stored.
const SEMANTIC_CACHE_THRESHOLD = 0.95;
const SEMANTIC_CACHE_MAX_ENTRIES = 200;
const SEMANTIC_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;

// Semantic code/docs search bounds. The index is built on first use and then
// refreshed incrementally (files whose mtime/size did not change keep their
// vectors), so repeated searches do not re-embed the repository.
const SEARCH_FILE_MAX_BYTES = 512 * 1024;
const SEARCH_TOTAL_CHARS = 6 * 1024 * 1024;
const SEARCH_CHUNK_CHARS = 2_400;
const SEARCH_CHUNK_OVERLAP_LINES = 8;
const SEARCH_DEFAULT_TOP_K = 6;
const SEARCH_MAX_TOP_K = 20;
const SEARCH_INDEX_TTL_MS = 60 * 1_000;

// Requested settings per complexity level, applied only while the agent's effort
// is at its default. Explicit variants or provider effort settings take precedence.
// effort: Anthropic output_config.effort; OpenAI Responses reasoning.effort /
// Chat Completions reasoning_effort; local reasoning_effort ("low" keeps
// thinking at its lowest level).
// thinking: llama.cpp chat template enable_thinking (on/off, Qwen-style templates).
// maxTokens: level cap on generated tokens, sent through event.options (ignored by the
// OpenCode Go provider) and enforced on the wire for Z.ai GLM (max_completion_tokens).
const LEVEL_REQUEST = {
  simple: { maxTokens: 8192, effort: "low", thinking: false },
  medium: { maxTokens: 65536, effort: "medium", thinking: true },
  high: { maxTokens: 131072, effort: "high", thinking: true },
} as const;

type EffortLevel = keyof typeof LEVEL_REQUEST;

// Complexity score cut-offs: below 0.40 is simple, above 0.70 is high, anything
// in between (cut-offs included) is medium. The cut-offs sit low on purpose: the
// classifier tends to undershoot on real coding work, so medium is the default
// guess and only a clearly trivial request gets the simple treatment.
function classifyComplexity(score: number): EffortLevel {
  if (score > 0.70) return "high";
  if (score < 0.40) return "simple";
  return "medium";
}

function isExplicitEffortValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== "string") return true;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "default" && normalized !== "auto";
}

function hasExplicitEffortOptions(options: any, visited = new Set<object>()): boolean {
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
function hasUserEffortOverride(model: any, options: any): boolean {
  return isExplicitEffortValue(model?.variant) || hasExplicitEffortOptions(options);
}

// ---- HISTORY COMPACTION (decision-driven) ----
// Compaction keeps the most recent messages verbatim (the keep window, sized by
// complexity level so a task in flight never loses its working context), keeps a
// bounded set of high-relevance older messages verbatim, and turns the remaining
// older messages into one structured digest instead of discarding their detail.
// The digest is produced by the classifier through a "choice" decision (the
// System One surface returns typed decisions, not prose), so nothing depends on
// a free-text generation call. Structural content — tool results, pure
// tool-call turns, reasoning blocks — is NOT part of that pipeline: past the
// keep window it is discarded outright, without scoring or folding, because it
// was raw material for interpreting turns that are judged in its place.
// Folding is incremental: each compaction only summarizes the messages that
// left the keep window since the last fold and appends their facts to a
// persistent per-session "long-term" block, so a long session pays one small
// delta pass per fold instead of re-summarizing its whole dropped tail on every
// user request.
//
// Keep-window (most recent messages always kept verbatim) per complexity level.
// High-complexity work has the most moving parts, so it keeps the most context.
const COMPACT_KEEP_RECENT: Record<EffortLevel, number> = { simple: 12, medium: 26, high: 40 };

// Trigger only when the history is meaningfully longer than the keep window.
const COMPACT_MIN_MESSAGES = 48;

// Relevance floor for keeping an older message verbatim. Above this the message
// is preserved in full; at or below it the message is folded into the digest.
// Deliberately higher than a coin-flip so only clearly load-bearing messages
// survive — the rest are compressed, not thrown away.
const COMPACT_RELEVANCE_KEEP = 0.65;

// Bound on how many older messages are kept verbatim for relevance, so a long
// session cannot preserve its whole tail and defeat the compaction.
const COMPACT_MAX_PRESERVED = 10;

// Fold batching: how much not-yet-summarized history is worth one more
// summarizer pass. Below COMPACT_FOLD_BATCH_MIN folded messages the facts wait
// in the buffer for a later request, so short turns stay cheap; a buffer of
// COMPACT_FOLD_BATCH_CHARS or more is summarized immediately regardless of the
// message count, so long tool outputs are not held behind the batch window.
// A pass the classifier cannot answer keeps the buffer and is retried on the
// next user request; a pass that answers with no bucket matches marks the
// buffer folded anyway — those messages would match no fact kind on any retry.
const COMPACT_FOLD_BATCH_MIN = 6;
const COMPACT_FOLD_BATCH_CHARS = 6_000;

// Cap on the accumulated long-term block. Beyond the caps the lines are pruned
// oldest-first: for the same bucket a later line usually supersedes an earlier
// one (a changed decision, a fixed root cause), so the newest lines survive.
// This is what keeps the injected block a compact summary that stops growing
// with the session instead of another transcript.
const COMPACT_BLOCK_MAX_LINES = 28;
const COMPACT_BLOCK_MAX_CHARS = 1_800;
const COMPACT_BLOCK_LINE_CHARS = 240;

// The structured digest buckets: the recurring kinds of fact a coding session
// establishes and later work depends on. Each bucket carries theme keywords used
// to select candidate sentences from the tail; for each bucket, the tail's own
// matching sentences become "choice" candidates and the classifier picks the most
// representative one, so the digest preserves the SPECIFIC fact rather than merely
// noting the topic came up. This is the extraction step: it distills the tail into
// a small, structured record using the "choice" primitive rather than free-form
// summarization.
interface DigestBucket {
  description: string;
  keywords: string[];
}
const DIGEST_BUCKETS: Record<string, DigestBucket> = {
  goal: { description: "The overall task goal, objective, or problem being solved", keywords: ["goal", "objective", "task is", "we need to", "trying to", "aim", "problem is"] },
  architecture: { description: "Architectural structure, module boundaries, or a chosen design/approach", keywords: ["architect", "design", "structure", "module", "component", "pattern", "layer", "service", "pipeline"] },
  requirements: { description: "Functional or non-functional requirements, scope, or acceptance criteria", keywords: ["requirement", "must", "should", "needs to", "scope", "acceptance", "criteria", "expected"] },
  constraints: { description: "Named constraints, rules, standards, or 'must/must not' decisions to honor", keywords: ["constraint", "rule", "standard", "must not", "do not", "never", "always", "prefer", "policy", "convention", "limit", "instead of"] },
  interfaces: { description: "Defined or changed APIs, data shapes, schemas, contracts, or key signatures", keywords: ["api", "interface", "schema", "contract", "signature", "function", "type", "endpoint", "param", "returns"] },
  decisions: { description: "A decision that was made and its rationale", keywords: ["decided", "decision", "chose", "we will use", "going with", "instead of", "because", "rationale", "tradeoff"] },
  files: { description: "Specific files or modules that were created, changed, or are central to the work", keywords: ["file", "folder", "directory", "path", "module", "created", "edited", "added", "renamed", ".ts", ".js", ".py", ".json", ".md"] },
  verification: { description: "Commands to build/test/lint/run, or how correctness was verified", keywords: ["test", "run", "build", "lint", "command", "npm", "bun", "pytest", "verify", "check", "passing", "failing", "suite"] },
  state: { description: "Prior findings, bug causes, error messages, or facts established about the code", keywords: ["bug", "error", "issue", "cause", "found", "because", "fails", "broken", "root cause", "exception", "traceback"] },
  environment: { description: "Environment or configuration details — versions, paths, ports, env vars, dependencies", keywords: ["version", "config", "environment", "port", "env", "dependency", "install", "path", "node", "python", "docker"] },
  pending: { description: "Open questions, TODOs, or next steps agreed but not yet completed", keywords: ["todo", "next", "later", "pending", "open question", "remaining", "still need", "follow up", "unresolved"] },
};

// Z.ai GLM request fields per complexity level (models from GLM-5.2 onwards).
// thinking toggles the chain of thought (GLM-4.6+). reasoning_effort scales it
// (GLM-5.2+): "medium" is not a valid GLM-5.3 reasoning_effort, so the medium level maps to "high".
const ZAI_LEVEL_REQUEST = {
  simple: { thinking: false, effort: "low" },
  medium: { thinking: true, effort: "high" },
  high: { thinking: true, effort: "max" },
} as const;

// The OpenCode Go gateway (https://opencode.ai/inference/go/...) proxies GLM models with
// its own request dialect: reasoning_effort is honored, but Z.ai's native "thinking"
// field is rejected as an unknown parameter (verified against the live endpoint).
const OPENCODE_GO_URL = /https?:\/\/[^/]*opencode\.ai\/inference\/go\//i;

// GLM capabilities parsed from the model id found in a request body.
interface GlmModel {
  supportsEffort: boolean; // reasoning_effort parameter exists (GLM-5.2 onwards)
  forcedThinking: boolean; // thinking cannot be turned off (GLM-5.3 onwards)
}

// Matches "glm-5.2", "GLM-5.3-Flash", "glm-5-2", "glm5.3", "z-ai/glm-5.2"... The
// leading boundary keeps older "chatglm" ids from matching as newer GLM versions.
function parseGlmModel(model: unknown): GlmModel | null {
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
function applyZaiLevel(body: any, level: EffortLevel, url: string): boolean {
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
function applyOpenAiLevel(body: any, level: EffortLevel, url: string): boolean {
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
const MIMO_LEVEL_REQUEST = {
  simple: { thinking: false, effort: "none" },
  medium: { thinking: true, effort: "medium" },
  high: { thinking: true, effort: "high" },
} as const;

// Matches "mimo-v2.5", "MiMo-V2.6-Pro", "xiaomi/mimo-v2.5-pro",
// "mimo-v2.6-pro-ultraspeed", "mimo2.6", "mimo-v2.6.1"... The negative
// lookahead keeps size-suffixed legacy ids ("MiMo-7B-RL", "mimo-70b") from
// matching. Only MiMo-V2.5 onwards is accepted: earlier versions
// ("mimo-v2-flash") have no thinking controls, and future versions keep working.
function parseMimoModel(model: unknown): boolean {
  if (typeof model !== "string") return false;
  const match = model.toLowerCase().match(/(?:^|[^a-z])mimo[-_.\s]?v?(\d+)(?:[-_.](\d+))?(?!\d|b(?![a-z]))/);
  if (!match) return false;
  const major = parseInt(match[1], 10);
  const minor = match[2] ? parseInt(match[2], 10) : 0;
  return major > 2 || (major === 2 && minor >= 5);
}

// OpenRouter speaks one unified reasoning parameter on every route and strips
// provider-specific shapes such as MiMo's "thinking".
function isOpenRouterUrl(url: string): boolean {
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
function applyMimoLevel(body: any, level: EffortLevel, url: string): boolean {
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
const GEMINI_LEVEL_REQUEST = {
  simple: "low",
  medium: "medium",
  high: "high",
} as const;

// Matches "gemini-3-flash-preview", "gemini-3.1-pro-preview", "gemini-3.8-flash",
// "gemini-4-argon", "google/gemini-3.5-flash-lite"... Only Gemini 3 onwards: the
// 2.5 generation speaks the older thinkingBudget instead of thinkingLevel.
// Media/specialist variants (image, tts, live, audio, speech, robotics) have
// their own level sets and stay untouched, as do versionless aliases.
function parseGeminiModel(model: unknown): { supportsMedium: boolean } | null {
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
function modelFromGooglePath(url: string): string | null {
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
function applyGeminiLevel(body: any, level: EffortLevel, url: string): boolean {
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
const QWEN_LEVEL_REQUEST = {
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
function parseQwenModel(model: unknown): { thinkingOnly: boolean; xhigh: boolean } | null {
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
function applyQwenLevel(body: any, level: EffortLevel, url: string): boolean {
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
const KIMI_LEVEL_REQUEST = {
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
function parseKimiModel(model: unknown): { kind: "k3" | "k27" | "k26" } | null {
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
function applyKimiLevel(body: any, level: EffortLevel, url: string): boolean {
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
const GROK_LEVEL_REQUEST = {
  simple: { thinking: false, effort: "low" },
  medium: { thinking: true, effort: "medium" },
  high: { thinking: true, effort: "high" },
} as const;

// Grok capabilities parsed from the model id found in a request body.
// canDisable: reasoning can be switched off ("none") — grok-4.3 only. Models
// that cannot disable it fall back to the lowest effort on the simple level.
// xhigh: the top effort tier is "xhigh" rather than "high" (grok-4.3, 4.6+).
interface GrokModel {
  canDisable: boolean;
  xhigh: boolean;
}

// Matches "grok-4.3", "grok-4.5", "Grok-4.6", "grok-4.7", "x-ai/grok-4.3",
// "grok4.3"... Only grok-4.3 onwards is accepted: the 4.0 generation rejects
// reasoning_effort, and grok-3-mini / grok-4-fast use their own (retired) ids.
// Multi-agent variants route their reasoning knob at agent count, not effort,
// so they are excluded, as are media models (imagine, voice, vision, tts).
function parseGrokModel(model: unknown): GrokModel | null {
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
function applyGrokLevel(body: any, level: EffortLevel, url: string): boolean {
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
const MINIMAX_LEVEL_REQUEST = {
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
interface MiniMaxModel {
  supportsThinkingToggle: boolean;
  tunable: boolean;
}

// Matches "MiniMax-M3", "minimax-m3.1-flash-preview", "minimax/minimax-m3",
// "minimax-m3.1"... Gate at MiniMax-M3 onwards: the M2.x generation (M2, M2.1,
// M2.5, M2.7 and their -highspeed pairs) can neither disable thinking nor tune
// its depth, and the M1 / abab lines predate thinking controls entirely. Both
// flags come from the version: M3 (3.0) can disable but not tune depth; M3.1+
// (the Flash preview) always thinks but tunes depth via reasoning_effort.
function parseMiniMaxModel(model: unknown): MiniMaxModel | null {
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
function applyMiniMaxLevel(body: any, level: EffortLevel, url: string): boolean {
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
function isAnthropicMessagesEndpoint(url: string): boolean {
  const pathname = url.split(/[?#]/, 1)[0].replace(/\/+$/, "");
  return /\/messages$/i.test(pathname);
}

// GPT reasoning models accept reasoning effort: gpt-5 onwards plus the o-series.
const OPENAI_REASONING_MODEL = /(?:^|[/\-_.\s])(?:gpt-[5-9]|o[134])(?:[-_.\s]|$)/i;

// Local inference servers (llama.cpp, Ollama, LM Studio...) run on loopback or
// LAN hosts. The kind of server is identified once per origin via GET /v1/models
// (data[].owned_by): "llamacpp" for llama.cpp, "library" (the default Ollama
// username) or "ollama" for Ollama, and "lmstudio"/"organization_owner" for
// LM Studio. A probe that fails is cached as null (unknown) and retried only
// after the plugin reloads.
type LocalServer = "llamacpp" | "ollama" | "lmstudio";

function isLocalHost(url: string): boolean {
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

const localServerByOrigin = new Map<string, Promise<LocalServer | null>>();

function detectLocalServer(url: string): Promise<LocalServer | null> {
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
const LOCAL_EFFORT = {
  simple: "low",
  medium: "medium",
  high: "high",
} as const;

// Decides which effort dialect a request speaks from the model being requested
// (event.model, falling back to the request body's model field). Requests with
// an unknown dialect stay untouched. "local": a local inference server on a
// loopback or LAN host, whose kind (llama.cpp or Ollama) is probed separately.
function detectBackend(model: { providerID?: string; id?: string } | undefined, body: any, url: string): EffortDialect | null {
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

// Permission actions that carry a shell command.
const SHELL_ACTIONS = new Set(["bash", "shell", "terminal"]);

const CONFIDENCE_TOOL = "systemone_check_confidence";
const TOOL_EXPOSURE_TOOL = "systemone_reveal_tools";
const SEMANTIC_SEARCH_TOOL = "semantic_search";
const MEMORY_TOOL = "reflex_remember";
const MEMORY_FORGET_TOOL = "reflex_forget";
const SKILL_TOOL = "skill";

// Effort dialect a primary request may speak, decided per request from the model
// being requested. "local": a local inference server (llama.cpp or Ollama) on a
// loopback or LAN host.
type EffortDialect = "anthropic" | "openai" | "zai" | "mimo" | "gemini" | "qwen" | "kimi" | "grok" | "minimax" | "local";

// Optional text-embeddings features. Configuring an endpoint opts the whole
// group in; individual features can still be switched off inside the object.
// `cache` is the exception: it is opt-in even when embeddings are configured,
// because replaying a stored answer is a much stronger intervention than
// narrowing retrieval.
interface EmbeddingsConfig {
  baseURL: string;
  // Model ID served by the embeddings endpoint. Empty means auto-discovery
  // through GET <baseURL>/models on first use (llama.cpp reports the loaded
  // GGUF path there).
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
  // Replace the classifier-driven tool-group exposure with semantic top-k.
  toolRetrieval: boolean;
  toolTopK: number;
  toolMinScore: number;
  // Long-term project memory in .ai/LONGTERM.md (only active when .ai exists).
  memory: boolean;
  memoryTopK: number;
  memoryMinScore: number;
  // Remove a stored fact when an explicitly remembered fact supersedes it.
  memoryPrune: boolean;
  // The semantic_search tool over project docs and code.
  search: boolean;
  // Semantic answer cache (opening turn, plain-text answers only).
  cache: boolean;
  cacheThreshold: number;
  cacheMaxEntries: number;
}

interface SystemOneConfig {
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
  debugLog?: string;
  // Tool exposure: "auto" (default) lets System One decide which tools the task
  // needs and drops the rest from the request; "all" disables filtering and keeps
  // every tool. Anything else is treated as "all" (fail-open).
  toolExposure: "auto" | "all";
  // Loop detection: "auto" (default) watches tool executions across each turn and
  // tells the model to break out when it repeats the same calls with the same
  // results or keeps failing at the same task; "off" disables the whole feature.
  // Anything else is treated as "auto".
  loopDetection: "auto" | "off";
  // Skill suggestions: "auto" (default) asks the classifier on a conversation's
  // initial prompt which skills available to the agent fit the task, and nudges
  // the model to load the relevant ones (once per conversation; follow-up
  // prompts are not re-checked); "off" disables the whole feature. Anything
  // else is treated as "auto".
  skillSuggestions: "auto" | "off";
  // Project agent-docs nudge: "auto" (default) checks the repository root once
  // per conversation, on its initial prompt, and when the project carries
  // agent guidance (an AGENTS.md file or a .ai/ directory) injects a one-line
  // system note asking the model to read it before starting the task. The
  // note is never fed again on later prompts. "off" disables the whole
  // feature. Anything else is treated as "auto".
  agentDocs: "auto" | "off";
  // Optional text-embeddings features. Absent means every semantic feature is
  // disabled and the decision-model classifier remains the only retrieval path.
  embeddings?: EmbeddingsConfig;
}

// Resolves an {env:NAME} placeholder to the environment value. The config
// string is otherwise used as written.
function resolveEnv(value: string | undefined): string | undefined {
  if (typeof value === "string") {
    const m = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
    if (m) return process.env[m[1]] ?? "";
  }
  return value;
}

// Parses the optional `embeddings` option. Accepted shapes:
//   { "baseURL": "...", "model": "...", ... }  (full object)
//   "http://host:port/v1"                       (baseURL shorthand)
//   true                                        (defaults, model auto-discovered)
// Absent, false or null disables every semantic feature.
function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function resolveEmbeddingsConfig(value: unknown): EmbeddingsConfig | undefined {
  if (value === undefined || value === null || value === false) return undefined;

  const object = typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  const baseURL =
    typeof value === "string"
      ? resolveEnv(value)
      : resolveEnv((object?.baseURL as string | undefined) ?? (object?.url as string | undefined));
  const model =
    typeof value === "string"
      ? undefined
      : resolveEnv((object?.model as string | undefined) ?? (object?.modelId as string | undefined));
  const apiKey = object ? resolveEnv(object.apiKey as string | undefined) : undefined;

  return {
    baseURL: (baseURL || EMBEDDINGS_DEFAULT_BASE_URL).replace(/\/+$/, ""),
    model: model || undefined,
    apiKey: apiKey || undefined,
    timeoutMs: clampNumber(object?.timeoutMs, EMBEDDINGS_TIMEOUT_MS, 1_000, 120_000),
    toolRetrieval: object?.toolRetrieval !== false,
    toolTopK: Math.round(clampNumber(object?.toolTopK, TOOL_RETRIEVAL_TOP_K, 1, 64)),
    toolMinScore: clampNumber(object?.toolMinScore, TOOL_RETRIEVAL_MIN_SCORE, 0, 1),
    memory: object?.memory !== false,
    memoryTopK: Math.round(clampNumber(object?.memoryTopK, MEMORY_TOP_K, 1, 16)),
    memoryMinScore: clampNumber(object?.memoryMinScore, MEMORY_MIN_SCORE, 0, 1),
    memoryPrune: object?.memoryPrune !== false,
    search: object?.search !== false,
    cache: object?.cache === true,
    cacheThreshold: clampNumber(object?.cacheThreshold, SEMANTIC_CACHE_THRESHOLD, 0.5, 1),
    cacheMaxEntries: Math.round(clampNumber(object?.cacheMaxEntries, SEMANTIC_CACHE_MAX_ENTRIES, 1, 2_000)),
  };
}

function resolveConfig(options: Record<string, unknown>): SystemOneConfig | null {
  const provider = (options.provider as ProviderPreset | undefined) ?? "custom";
  const baseURL = (options.baseURL as string | undefined) ?? PRESET_BASE_URLS[provider];
  const model = options.model as string | undefined;
  if (!baseURL || !model) return null;

  const toolsOpt = (options.tools as string | undefined) ?? (options.toolExposure as string | undefined);
  const loopOpt = options.loopDetection as string | undefined;
  const skillsOpt = (options.skillSuggestions as string | undefined) ?? (options.skills as string | undefined);
  const docsOpt = options.agentDocs as string | undefined;
  const embeddings = resolveEmbeddingsConfig(options.embeddings);
  return {
    provider,
    baseURL: baseURL.replace(/\/+$/, ""),
    model,
    fallbackModel: typeof options.fallbackModel === "string" ? options.fallbackModel : undefined,
    apiKey: resolveEnv(options.apiKey as string | undefined) || undefined,
    debugLog: typeof options.debugLog === "string" ? options.debugLog : undefined,
    // Configuring embeddings with tool retrieval opts into automatic exposure:
    // the semantic path is what makes that mode cheap. An explicit "all" still
    // wins, and a setup without embeddings keeps the historical fail-open default.
    toolExposure:
      toolsOpt === "auto" || (toolsOpt === undefined && embeddings?.toolRetrieval) ? "auto" : "all",
    loopDetection: loopOpt === "off" ? "off" : LOOP_DETECTION_DEFAULT,
    skillSuggestions: skillsOpt === "off" ? "off" : "auto",
    agentDocs: docsOpt === "off" ? "off" : "auto",
    embeddings,
  };
}

const LOOP_DETECTION_DEFAULT: SystemOneConfig["loopDetection"] = "auto";

// ============ EMBEDDINGS CLIENT ============
// One small OpenAI-compatible client shared by every semantic feature. Vectors
// are L2-normalized on arrival, so cosine similarity is a plain dot product.
// Embeddings are cached by text content; a prompt is the only input that
// changes between requests, while tool descriptions and memory chunks are
// embedded once and then served from memory.

// Stable non-cryptographic key for cache lookups (FNV-1a, two accumulators so
// long texts do not collide through a single 32-bit state).
function hashText(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a ^= c;
    a = Math.imul(a, 0x01000193);
    b ^= c + i;
    b = Math.imul(b, 0x85ebca6b);
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`;
}

function normalizeVector(vector: ArrayLike<number>): number[] | null {
  const out = Array.from(vector, (v) => Number(v));
  if (out.length === 0 || out.some((v) => !Number.isFinite(v))) return null;
  let norm = 0;
  for (const v of out) norm += v * v;
  norm = Math.sqrt(norm);
  if (!Number.isFinite(norm) || norm === 0) return null;
  return out.map((v) => v / norm);
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

function embeddingInput(text: string): string {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, EMBEDDINGS_MAX_INPUT_CHARS);
}

interface EmbeddingClient {
  readonly config: EmbeddingsConfig;
  embed(texts: string[]): Promise<Array<number[] | null>>;
  embedOne(text: string): Promise<number[] | null>;
}

function createEmbeddingClient(config: EmbeddingsConfig): EmbeddingClient {
  const cache = new Map<string, number[]>();
  let resolvedModel: string | undefined = config.model;
  let modelDiscovery: Promise<string | undefined> | null = null;
  let unavailableUntil = 0;
  let warned = false;
  let announced = false;

  const headers = (): Record<string, string> => ({
    "Content-Type": "application/json",
    ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
  });

  const remember = (key: string, vector: number[]) => {
    cache.set(key, vector);
    while (cache.size > EMBEDDINGS_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  const discoverModel = async (): Promise<string | undefined> => {
    if (resolvedModel) return resolvedModel;
    if (!modelDiscovery) {
      modelDiscovery = (async () => {
        try {
          const response = await fetch(`${config.baseURL}/models`, {
            headers: headers(),
            signal: AbortSignal.timeout(config.timeoutMs ?? EMBEDDINGS_TIMEOUT_MS),
          });
          if (!response.ok) return undefined;
          const data = (await response.json()) as any;
          const first = data?.data?.[0] ?? data?.models?.[0];
          const id = first?.id ?? first?.model ?? first?.name;
          return typeof id === "string" && id ? id : undefined;
        } catch {
          return undefined;
        }
      })();
    }
    resolvedModel = await modelDiscovery;
    // A failed discovery must be retried after the client's cooldown rather
    // than pinning "no model" for the whole process lifetime.
    if (!resolvedModel) modelDiscovery = null;
    return resolvedModel;
  };

  const requestBatch = async (texts: string[]): Promise<Array<number[] | null>> => {
    const model = await discoverModel();
    if (!model) throw new Error("no embeddings model configured or discoverable at <baseURL>/models");

    const response = await fetch(`${config.baseURL}/embeddings`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model, input: texts }),
      signal: AbortSignal.timeout(config.timeoutMs ?? EMBEDDINGS_TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`embeddings endpoint ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }

    const data = (await response.json()) as any;
    const rows: any[] = Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.embeddings)
        ? data.embeddings
        : Array.isArray(data)
          ? data
          : [];
    const ordered = rows
      .map((row, index) => ({ row, index: Number.isFinite(Number(row?.index)) ? Number(row.index) : index }))
      .sort((a, b) => a.index - b.index);

    return texts.map((_, i) => {
      const embedding = ordered[i]?.row?.embedding ?? ordered[i]?.row;
      return Array.isArray(embedding) ? normalizeVector(embedding) : null;
    });
  };

  const embed = async (texts: string[]): Promise<Array<number[] | null>> => {
    if (texts.length === 0) return [];
    const prepared = texts.map(embeddingInput);
    const keys = prepared.map((text) => (text ? hashText(text) : ""));
    const out: Array<number[] | null> = prepared.map((text, i) => (text ? cache.get(keys[i]) ?? null : null));

    // Only texts not already cached need the endpoint.
    const missing = new Set<string>();
    for (let i = 0; i < prepared.length; i++) {
      if (!prepared[i] || out[i]) continue;
      missing.add(keys[i]);
    }
    if (missing.size === 0) return out;

    if (Date.now() < unavailableUntil) return out;

    const textByKey = new Map<string, string>();
    for (let i = 0; i < prepared.length; i++) {
      if (prepared[i] && !out[i]) textByKey.set(keys[i], prepared[i]);
    }
    const missingEntries = [...textByKey.entries()];
    const batches: Array<Array<[string, string]>> = [];
    for (let offset = 0; offset < missingEntries.length; offset += EMBEDDINGS_MAX_BATCH) {
      batches.push(missingEntries.slice(offset, offset + EMBEDDINGS_MAX_BATCH));
    }

    try {
      // A handful of requests in flight keeps first-use indexing of a real
      // repository from serializing hundreds of small round-trips.
      let next = 0;
      const workers = Array.from({ length: Math.min(4, batches.length) }, async () => {
        for (;;) {
          const batch = batches[next++];
          if (!batch) return;
          const vectors = await requestBatch(batch.map(([, text]) => text));
          vectors.forEach((vector, i) => {
            if (vector) remember(batch[i][0], vector);
          });
        }
      });
      await Promise.all(workers);
      if (!announced) {
        announced = true;
        console.log(`[System One Embeddings]: Connected to ${config.baseURL} (model ${await discoverModel()}).`);
      }
    } catch (error: any) {
      // Fail open: retrieval simply contributes nothing while the endpoint is
      // unavailable, and is retried after a short cooldown.
      unavailableUntil = Date.now() + EMBEDDINGS_RETRY_MS;
      if (!warned) {
        warned = true;
        console.warn(
          `[System One Embeddings]: ${config.baseURL} is unavailable (${error?.message ?? error}); semantic features stay disabled for ${Math.round(EMBEDDINGS_RETRY_MS / 1000)}s.`,
        );
      }
      return texts.map(() => null);
    }

    return prepared.map((text, i) => (text ? cache.get(keys[i]) ?? null : null));
  };

  return {
    config,
    embed,
    async embedOne(text: string): Promise<number[] | null> {
      const results = await embed([text]);
      return results[0] ?? null;
    },
  };
}


// ============ SEMANTIC ANSWER CACHE ============
// Optional and off by default. The opening turn of a conversation is the only
// cacheable shape: no assistant/tool history, a plain-text user question, and
// the same model, system prompt and tool definitions as the request that
// stored the answer. Near-duplicate questions (cosine >= threshold) return the
// stored plain-text answer without calling the provider at all. Answers that
// contain a tool call are never stored.

interface SemanticCacheEntry {
  scope: string;
  query: string;
  vector: number[];
  answer: string;
  createdAt: number;
}

// Shared by every wrapper instance: the language hook may run once per model
// load or per request depending on the host, and the cache must survive either.
const semanticCacheEntries: SemanticCacheEntry[] = [];
// Avoid stacking proxies if the host feeds a model back through the hook: a
// wrapper can be reused for the same underlying model instance.
const semanticCacheWrappers = new WeakMap<object, any>();

const CACHED_USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};

interface SemanticCacheRequestInfo {
  query: string;
  scope: string;
}

function cachedRequestInfo(
  options: any,
  modelId: string,
  project: string,
  provider: string,
): SemanticCacheRequestInfo | null {
  const prompt = Array.isArray(options?.prompt) ? options.prompt : [];
  if (prompt.length === 0) return null;

  const users = prompt.filter((message: any) => message?.role === "user");
  const hasHistory = prompt.some((message: any) => message?.role === "assistant" || message?.role === "tool");
  if (hasHistory || users.length !== 1) return null;

  const parts = Array.isArray(users[0]?.content) ? users[0].content : [];
  if (parts.length === 0 || !parts.every((part: any) => part?.type === "text")) return null;
  const query = parts.map((part: any) => String(part?.text ?? "")).join("\n").trim();
  if (!query || query.length > 4_000) return null;

  const system = prompt
    .filter((message: any) => message?.role === "system")
    .map((message: any) => String(message?.content ?? ""))
    .join("\n");
  const tools = (Array.isArray(options?.tools) ? options.tools : [])
    .map((tool: any) => `${String(tool?.name ?? "")}:${String(tool?.description ?? "")}`)
    .sort()
    .join("\n");
  const sampling = {
    maxOutputTokens: options?.maxOutputTokens,
    temperature: options?.temperature,
    topP: options?.topP,
    topK: options?.topK,
    responseFormat: options?.responseFormat,
    stopSequences: options?.stopSequences,
  };
  let samplingKey: string;
  try {
    samplingKey = JSON.stringify(sampling);
  } catch {
    samplingKey = "";
  }
  return { query, scope: hashText(`${project}\n${provider}\n${modelId}\n${system}\n${samplingKey}\n${tools}`) };
}

function textFromGenerateResult(result: any): string {
  const content = Array.isArray(result?.content) ? result.content : [];
  if (content.some((part: any) => part?.type !== "text" && part?.type !== "reasoning")) return "";
  return content
    .filter((part: any) => part?.type === "text" && typeof part?.text === "string")
    .map((part: any) => part.text)
    .join("")
    .trim();
}

function syntheticGenerateResult(answer: string): any {
  return {
    content: [{ type: "text", text: answer }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: CACHED_USAGE,
    warnings: [],
  };
}

function syntheticTextStream(answer: string): ReadableStream<any> {
  const id = `semantic-cache-${hashText(answer)}`;
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id });
      controller.enqueue({ type: "text-delta", id, delta: answer });
      controller.enqueue({ type: "text-end", id });
      controller.enqueue({
        type: "finish",
        usage: CACHED_USAGE,
        finishReason: { unified: "stop", raw: "stop" },
      });
      controller.close();
    },
  });
}

// Wraps a LanguageModelV3 so its doGenerate/doStream paths consult the semantic
// cache. A miss delegates to the real model and stores the plain-text answer;
// tool-call answers are ignored, so the cache never replays a tool invocation.
function wrapLanguageModelWithSemanticCache(
  model: any,
  client: EmbeddingClient,
  cfg: EmbeddingsConfig,
  project: string,
): any {
  if (!model || typeof model !== "object") return model;
  const existing = semanticCacheWrappers.get(model);
  if (existing) return existing;

  const prune = () => {
    const cutoff = Date.now() - SEMANTIC_CACHE_TTL_MS;
    for (let i = semanticCacheEntries.length - 1; i >= 0; i--) {
      if (semanticCacheEntries[i].createdAt < cutoff) semanticCacheEntries.splice(i, 1);
    }
    while (semanticCacheEntries.length > cfg.cacheMaxEntries) semanticCacheEntries.shift();
  };

  const lookup = async (info: SemanticCacheRequestInfo): Promise<{ answer?: string; vector: number[] | null }> => {
    prune();
    // Nothing stored yet: skip the embedding call entirely, the miss path will
    // embed only when it actually has an answer worth storing.
    if (semanticCacheEntries.length === 0) return { vector: null };
    const vector = await client.embedOne(info.query);
    if (!vector) return { vector: null };
    let best: { entry: SemanticCacheEntry; score: number } | null = null;
    for (const entry of semanticCacheEntries) {
      if (entry.scope !== info.scope) continue;
      const score = cosineSimilarity(vector, entry.vector);
      if (!best || score > best.score) best = { entry, score };
    }
    if (best && best.score >= cfg.cacheThreshold) return { answer: best.entry.answer, vector };
    return { vector };
  };

  const store = (info: SemanticCacheRequestInfo, vector: number[], answer: string) => {
    const text = answer.trim();
    if (!text) return;
    semanticCacheEntries.push({ scope: info.scope, query: info.query, vector, answer: text, createdAt: Date.now() });
    prune();
    console.log(`[System One Cache]: Stored answer for a future near-duplicate query (${semanticCacheEntries.length} entries).`);
  };

  const doGenerate = async (options: any): Promise<any> => {
    const info = cachedRequestInfo(options, String(model.modelId ?? ""), project, String(model.provider ?? ""));
    let vector: number[] | null = null;
    if (info) {
      const hit = await lookup(info);
      vector = hit.vector;
      if (hit.answer) {
        console.log("[System One Cache]: Reused a cached answer (generate), provider call skipped.");
        return syntheticGenerateResult(hit.answer);
      }
    }

    const result = await model.doGenerate(options);
    if (info && result?.finishReason?.unified === "stop") {
      const answer = textFromGenerateResult(result);
      if (answer) {
        const storedVector = vector ?? (await client.embedOne(info.query));
        if (storedVector) store(info, storedVector, answer);
      }
    }
    return result;
  };

  const doStream = async (options: any): Promise<any> => {
    const info = cachedRequestInfo(options, String(model.modelId ?? ""), project, String(model.provider ?? ""));
    let vector: number[] | null = null;
    if (info) {
      const hit = await lookup(info);
      vector = hit.vector;
      if (hit.answer) {
        console.log("[System One Cache]: Reused a cached answer (stream), provider call skipped.");
        return { stream: syntheticTextStream(hit.answer) };
      }
    }

    const result = await model.doStream(options);
    if (!info || !result?.stream || typeof result.stream.tee !== "function") return result;

    // Tee: the consumer receives one branch untouched while the other is
    // drained to collect the plain text for the cache.
    const [visible, background] = result.stream.tee();
    void (async () => {
      const reader = background.getReader();
      let text = "";
      let toolCall = false;
      let finish: string | null = null;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const part = value as any;
          if (part?.type === "text-delta") text += String(part.delta ?? "");
          else if (part?.type === "tool-input-start" || part?.type === "tool-call" || part?.type === "tool-result") toolCall = true;
          else if (part?.type === "finish") finish = String(part?.finishReason?.unified ?? "");
        }
      } catch {
        return;
      }
      if (toolCall || finish !== "stop" || !text.trim()) return;
      const storedVector = vector ?? (await client.embedOne(info.query));
      if (storedVector) store(info, storedVector, text);
    })().catch(() => {
      // The cache must never affect a stream the model is already producing.
    });

    return { ...result, stream: visible };
  };

  // Proxy so any provider-specific surface beyond the three core members still
  // reaches the real model.
  const wrapped = new Proxy(model, {
    get(target, property, receiver) {
      if (property === "doGenerate") return doGenerate;
      if (property === "doStream") return doStream;
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  semanticCacheWrappers.set(model, wrapped);
  semanticCacheWrappers.set(wrapped as object, wrapped);
  return wrapped;
}


// The OpenCode Go Jev preset has no standalone API key: its bearer token is the
// access token of the OpenCode account signed in through the OpenCode
// integration. The host exposes the active connection's credential to plugins,
// so the token is read from there and cached in memory until it nears expiry.
// This resolver is only attached for the explicitly selected "opencode-go"
// provider; every other preset keeps its configured apiKey (or no auth).
function createOpenCodeGoTokenProvider(ctx: any): () => Promise<string | undefined> {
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
async function systemOneApiKey(config: SystemOneConfig): Promise<string | undefined> {
  if (config.apiKey) return config.apiKey;
  if (!config.resolveApiKey) return undefined;
  try {
    return await config.resolveApiKey();
  } catch (error: any) {
    console.warn(`[System One]: OpenCode account credential unavailable (${error?.message ?? error}).`);
    return undefined;
  }
}

async function systemOneHeaders(config: SystemOneConfig): Promise<Record<string, string>> {
  const apiKey = await systemOneApiKey(config);
  return {
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b: any) => b.text || b.content || "").join(" ");
  return "";
}

// Structural part kinds: tool-call plumbing and reasoning scratch. Everything
// else counts as user-visible prose (fail-open on unknown types, so a future
// part type is compacted conservatively rather than silently discarded).
const STRUCTURAL_PART_RE = /^(tool[-_]?(?:use|call|result)|thinking|reasoning|redacted[-_]?thinking|thought)$/i;

// Plain-prose content of a message: string content as is; for part arrays, the
// text of every non-structural part (tool parts excluded, so their payloads and
// nested content do not reach the classifier through text extraction).
function proseOfMessage(msg: any): string {
  if (typeof msg?.content === "string") return msg.content;
  const parts = Array.isArray(msg?.content) ? msg.content : [];
  return parts
    .filter((p: any) => !STRUCTURAL_PART_RE.test(String(p?.type ?? "")))
    .map((p: any) => (typeof p?.text === "string" && p.text ? p.text : typeof p?.content === "string" ? p.content : ""))
    .join(" ")
    .trim();
}

// Messages whose content is entirely structural: tool results (role "tool"),
// pure tool-call turns (OpenAI-style tool_calls with no prose), reasoning-only
// turns, image-only turns... Past the keep window these are discarded outright
// at compaction — never scored, never preserved, never folded into the digest.
// Their payload was raw material for interpreting turns that get judged in
// their place, and carrying full old tool outputs (or their serialized form,
// which the old scoring excerpt fallback produced) blew up both the classifier
// batches and the preserved cap without adding any decision value.
function isStructuralMessage(msg: any): boolean {
  if (msg?.role === "tool") return true;
  return proseOfMessage(msg).length === 0;
}

// Stable key for the active user request, used to scope explicit tool-exposure
// overrides to that request rather than disabling automatic exposure forever.
function latestUserMessage(messages: any[]): any | undefined {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return messages[i];
  }
}

function latestUserPromptKey(messages: any[]): string {
  const message = latestUserMessage(messages);
  if (!message) return "";
  if (typeof message.id === "string" && message.id) return `id:${message.id}`;
  try {
    return `content:${JSON.stringify(message.content)}`;
  } catch {
    return `content:${contentToText(message.content)}`;
  }
}

// Asks a yes/no question to a System One endpoint (the local runtimes' System One
// API, the TypeSafe API, OpenRouter, the Vercel AI Gateway, OpenCode Zen or
// OpenCode Go — all serve the same shape at <baseURL>/systemone) and returns
// P(YES) in [0, 1].
// Returns null when the model gives no usable number. System One models return
// typed decisions, never text, so every classifier request uses this shape.
// When the primary model rejects the request (e.g. a limited-time free model
// window closes) and a fallbackModel is configured, the question is retried
// once on the same endpoint and key.
async function askSystemOne(config: SystemOneConfig, state: string, question: string): Promise<number | null> {
  const ask = async (model: string): Promise<number | null> => {
    const response = await fetch(`${config.baseURL}/systemone`, {
      method: "POST",
      headers: await systemOneHeaders(config),
      body: JSON.stringify({
        model,
        state,
        questions: { q: { type: "noul", instructions: question } },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) return null;

    const data = (await response.json()) as any;
    const value = Number(data.answers?.q?.noul);
    return Number.isFinite(value) ? Math.min(Math.max(value, 0), 1) : null;
  };

  let answer: number | null;
  try {
    answer = await ask(config.model);
  } catch {
    answer = null;
  }
  if (answer !== null) return answer;

  if (config.fallbackModel && config.fallbackModel !== config.model) {
    console.warn(`[System One]: Classifier model "${config.model}" unavailable, retrying with "${config.fallbackModel}".`);
    try {
      return await ask(config.fallbackModel);
    } catch {
      return null;
    }
  }
  return null;
}

// Batched System One query: one request carrying a question per decision id, so a
// whole tool set is scored in a single round-trip. The request shape is the same
// System One wire format as askSystemOne (model, state, questions) but with a key
// per tool; the response is read per key (answers.<id>.noul). Returns a map of
// id -> P(YES) in [0, 1]. Ids the backend did not answer are omitted, which
// lets a caller detect a backend that only honors a single question and fall
// back rather than treat silence as "not relevant".
async function askSystemOneMany(config: SystemOneConfig, state: string, questionsById: Record<string, string>): Promise<Record<string, number>> {
  const ids = Object.keys(questionsById);
  if (ids.length === 0) return {};

  const ask = async (model: string): Promise<Record<string, number> | null> => {
    const questions: Record<string, { type: string; instructions: string }> = {};
    for (const id of ids) questions[id] = { type: "noul", instructions: questionsById[id] };

    const response = await fetch(`${config.baseURL}/systemone`, {
      method: "POST",
      headers: await systemOneHeaders(config),
      body: JSON.stringify({ model, state, questions }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;

    const data = (await response.json()) as any;
    const out: Record<string, number> = {};
    for (const id of ids) {
      const value = Number(data.answers?.[id]?.noul);
      if (Number.isFinite(value)) out[id] = Math.min(Math.max(value, 0), 1);
    }
    return out;
  };

  try {
    const primary = await ask(config.model);
    if (primary && Object.keys(primary).length > 0) return primary;
  } catch {
    // fall through to the fallback model
  }

  if (config.fallbackModel && config.fallbackModel !== config.model) {
    try {
      return (await ask(config.fallbackModel)) ?? {};
    } catch {
      return {};
    }
  }
  return {};
}

// Keep decision batches bounded for smaller local models while still replacing
// the old one-request-per-message compaction loop with a handful of batched calls.
async function askSystemOneManyChunked(
  config: SystemOneConfig,
  state: string,
  questionsById: Record<string, string>,
): Promise<Record<string, number>> {
  const entries = Object.entries(questionsById);
  const answers: Record<string, number> = {};
  for (let i = 0; i < entries.length; i += SYSTEMONE_MAX_BATCH_QUESTIONS) {
    const batch = Object.fromEntries(entries.slice(i, i + SYSTEMONE_MAX_BATCH_QUESTIONS));
    Object.assign(answers, await askSystemOneMany(config, state, batch));
  }
  return answers;
}

// Coalesce independent noul checks that arrive together from parallel tool
// executions (permissions, confidence, and post-edit checks). Sequential checks
// still run separately because their inputs only exist after each action.
function createSystemOneDecisionBatcher(config: SystemOneConfig): (state: string, question: string) => Promise<number | null> {
  const pending: Array<{
    state: string;
    question: string;
    resolve: (score: number | null) => void;
  }> = [];
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  const scheduleFlush = () => {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      void flush();
    }, SYSTEMONE_DECISION_BATCH_WINDOW_MS);
  };

  const flush = async () => {
    const batch = pending.splice(0, pending.length);
    if (batch.length === 0) return;

    if (batch.length === 1) {
      try {
        batch[0].resolve(await askSystemOne(config, batch[0].state, batch[0].question));
      } catch {
        batch[0].resolve(null);
      }
    } else {
      const questionsById: Record<string, string> = {};
      batch.forEach((item, index) => {
        questionsById[`parallel_${index}`] = `Decision-specific context:\n${item.state}\n\nQuestion:\n${item.question}`;
      });
      try {
        const answers = await askSystemOneManyChunked(
          config,
          "Evaluate each independent item using only the context embedded in that item's question. Answer each one separately.",
          questionsById,
        );
        batch.forEach((item, index) => item.resolve(answers[`parallel_${index}`] ?? null));
      } catch {
        batch.forEach((item) => item.resolve(null));
      }
    }

    if (pending.length > 0) scheduleFlush();
  };

  return (state, question) => new Promise((resolve) => {
    pending.push({ state, question, resolve });
    scheduleFlush();
  });
}

// A "choice" decision: pick one option from named criteria. Returns the chosen key
// plus per-option probabilities and an overall confidence, or null when the model
// gives no usable answer. This is the primitive Reflex uses to select which sub-tool
// to dispatch — the decision model picks the tool in one forward pass. Uses the
// configured model (like every other classifier call) and falls back to
// fallbackModel when the primary gives no answer.
interface ChoiceAnswer {
  choice: string | null;
  probabilities: Record<string, number>;
  confidence: number | null;
}

async function askSystemOneChoice(
  config: SystemOneConfig,
  state: string,
  question: string,
  criteria: Record<string, string>,
): Promise<ChoiceAnswer | null> {
  if (Object.keys(criteria).length === 0) return null;

  const ask = async (model: string): Promise<ChoiceAnswer | null> => {
    const response = await fetch(`${config.baseURL}/systemone`, {
      method: "POST",
      headers: await systemOneHeaders(config),
      body: JSON.stringify({
        model,
        state,
        questions: { q: { type: "choice", instructions: question, criteria } },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;

    const data = (await response.json()) as any;
    const answer = data.answers?.q;
    if (!answer || answer.type !== "choice") return null;

    const probabilities: Record<string, number> = {};
    if (answer.probabilities && typeof answer.probabilities === "object") {
      for (const [key, value] of Object.entries(answer.probabilities)) {
        const n = Number(value);
        if (Number.isFinite(n)) probabilities[key] = n;
      }
    }
    return {
      choice: typeof answer.choice === "string" ? answer.choice : null,
      probabilities,
      confidence: Number.isFinite(Number(answer.confidence)) ? Number(answer.confidence) : null,
    };
  };

  let primary: ChoiceAnswer | null;
  try {
    primary = await ask(config.model);
  } catch {
    primary = null;
  }
  if (primary && primary.choice) return primary;

  if (config.fallbackModel && config.fallbackModel !== config.model) {
    try {
      return await ask(config.fallbackModel);
    } catch {
      return primary;
    }
  }
  return primary;
}

// Batched "choice" decisions: one request carrying a question per id, each with
// its own criteria, answered in a single round-trip. Used by history compaction to
// extract every digest bucket at once. Ids the backend did not answer are omitted,
// so a caller can tell a backend that only honors a single question and degrade
// gracefully. Falls back to fallbackModel when the primary returns nothing usable.
async function askSystemOneChoiceMany(
  config: SystemOneConfig,
  state: string,
  questionsById: Record<string, { instructions: string; criteria: Record<string, string> }>,
): Promise<Record<string, ChoiceAnswer>> {
  const ids = Object.keys(questionsById);
  if (ids.length === 0) return {};

  const ask = async (model: string): Promise<Record<string, ChoiceAnswer> | null> => {
    const questions: Record<string, any> = {};
    for (const id of ids) {
      questions[id] = { type: "choice", instructions: questionsById[id].instructions, criteria: questionsById[id].criteria };
    }
    const response = await fetch(`${config.baseURL}/systemone`, {
      method: "POST",
      headers: await systemOneHeaders(config),
      body: JSON.stringify({ model, state, questions }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;

    const data = (await response.json()) as any;
    const out: Record<string, ChoiceAnswer> = {};
    for (const id of ids) {
      const answer = data.answers?.[id];
      if (!answer || answer.type !== "choice") continue;
      const probabilities: Record<string, number> = {};
      if (answer.probabilities && typeof answer.probabilities === "object") {
        for (const [key, value] of Object.entries(answer.probabilities)) {
          const n = Number(value);
          if (Number.isFinite(n)) probabilities[key] = n;
        }
      }
      out[id] = {
        choice: typeof answer.choice === "string" ? answer.choice : null,
        probabilities,
        confidence: Number.isFinite(Number(answer.confidence)) ? Number(answer.confidence) : null,
      };
    }
    return out;
  };

  let primary: Record<string, ChoiceAnswer> | null;
  try {
    primary = await ask(config.model);
  } catch {
    primary = null;
  }
  if (primary && Object.keys(primary).length > 0) return primary;

  if (config.fallbackModel && config.fallbackModel !== config.model) {
    try {
      return (await ask(config.fallbackModel)) ?? {};
    } catch {
      return primary ?? {};
    }
  }
  return primary ?? {};
}

// Builds the structured digest for one fold pass over a batch of folded
// messages. For each bucket, the batch's own sentences that match the bucket's
// theme become candidate values, and one batched "choice" call asks the
// classifier to pick the single most representative one — so the digest
// preserves the SPECIFIC fact ("auth uses event-sourcing") rather than merely
// noting that the topic came up. Buckets with no matching sentences are
// skipped. Returns the digest lines, or an empty array when the classifier
// gives nothing usable (the caller then keeps the batch unfolded and nothing is
// lost outright).
async function buildHistoryDigest(config: SystemOneConfig, tailText: string): Promise<{ lines: string[]; cacheable: boolean }> {
  // Split the tail into candidate sentences and score each against every bucket's
  // theme keywords. A sentence becomes a candidate for a bucket when it shares that
  // bucket's keywords.
  const sentences = tailText
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/^\[[A-Z]+\]:\s*/, "").trim())
    .filter((s) => s.length > 20 && s.length < 400);

  const questionsById: Record<string, { instructions: string; criteria: Record<string, string> }> = {};
  const bucketSentences: Record<string, string[]> = {};
  for (const [key, bucket] of Object.entries(DIGEST_BUCKETS)) {
    const matches = sentences
      .filter((s) => {
        const low = s.toLowerCase();
        return bucket.keywords.some((w) => low.includes(w));
      })
      .slice(0, 6);
    if (matches.length === 0) continue;

    const criteria: Record<string, string> = {};
    matches.forEach((s, i) => {
      criteria[`v${i}`] = s;
    });
    criteria["none"] = "None of these capture it.";
    bucketSentences[key] = matches;
    questionsById[key] = {
      instructions: `From this earlier conversation, which statement best captures ${bucket.description}? Pick the single most representative one, or "none".`,
      criteria,
    };
  }
  if (Object.keys(questionsById).length === 0) return { lines: [], cacheable: true };

  const answers = await askSystemOneChoiceMany(config, tailText, questionsById);

  const lines: string[] = [];
  for (const [key, bucket] of Object.entries(DIGEST_BUCKETS)) {
    const pick = answers[key]?.choice;
    if (!pick || pick === "none") continue;
    const idx = Number(pick.replace(/^v/, ""));
    const chosen = bucketSentences[key]?.[idx];
    if (chosen) lines.push(`- ${bucket.description}: ${chosen}`);
  }
  return { lines, cacheable: Object.keys(answers).length > 0 };
}

// Incremental long-term fold state per session (see COMPACT_FOLD_BATCH_MIN).
interface HistoryFoldState {
  // Message identities (historyMessageKey) already summarized into the block,
  // so a message is folded at most once per session no matter how many times
  // compaction re-derives the same dropped tail.
  folded: Set<string>;
  // Aged-out messages not yet summarized, in conversation order.
  pending: Array<{ key: string; msg: any }>;
  // The accumulated long-term block lines (deduped, trimmed, capped).
  lines: string[];
}

// Appends new digest lines to the long-term block and keeps the block compact:
// duplicates (even after truncation) are dropped, every line is trimmed to
// COMPACT_BLOCK_LINE_CHARS, and the whole block is pruned oldest-first to
// COMPACT_BLOCK_MAX_LINES / COMPACT_BLOCK_MAX_CHARS so the injected summary
// stays a bounded single block instead of growing with the history.
function mergeHistoryBlock(oldLines: string[], newLines: string[]): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...oldLines, ...newLines]) {
    const line = raw.length > COMPACT_BLOCK_LINE_CHARS ? `${raw.slice(0, COMPACT_BLOCK_LINE_CHARS)}…` : raw;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(line);
  }
  const overChars = () => merged.reduce((n, l) => n + l.length + 1, 0) > COMPACT_BLOCK_MAX_CHARS;
  while (merged.length > COMPACT_BLOCK_MAX_LINES || overChars()) {
    // The last remaining fact is never pruned into an empty block.
    if (merged.length <= 1) break;
    merged.shift();
  }
  return merged;
}

// ============ SKILL SUGGESTION (surface the skills a task should use) ============
// Skills are the cheapest help an agent never asks for: the catalog is there,
// the agent does not know which entries fit the current task, and the task's
// SYSTEM prompt only notes them briefly. On the FIRST model call of the
// conversation's INITIAL prompt this feature asks the decision model — one
// "noul" question per available skill, riding the same batched System One
// request as complexity, tool-group relevance and history scoring — which
// skills fit the task the conversation opens with, and injects a short system
// message suggesting the top-scoring ones. Follow-up prompts in the same
// conversation never re-run the check: they steer a task already underway, and
// re-judging the same catalog against re-framings of the same task would
// re-spend the classifier on answers the initial verdict already settled. The
// agent loads a suggested skill via the `skill` tool (which is always kept
// exposed); the nudge stays visible through the tool continuations of that
// initial request until each suggested skill is actually loaded, then goes
// quiet on its own.
//
// Fail-open (no suggestions) when the catalog is unavailable, the classifier
// does not answer, or nothing clears the threshold: a suggestion is additive,
// so absence is never dangerous and must never cost the agent a turn.

// The verdict bar for suggesting a skill. Deliberately higher than a coin-flip,
// matching the compaction relevance floor: the nudge should name only skills a
// working model would be glad to have it pointed at, never the whole catalog.
const SKILL_SUGGEST_THRESHOLD = 0.65;

// Bound on how many skills make one suggestion, so a directory carrying many
// skills turns out a short targeted list instead of another wall of bullet bytes.
const SKILL_SUGGEST_MAX = 3;

// Caps inside the injected content: the per-skill question keeps the description
// short so a batch of skills stays one small request, and the exposed bullet
// keeps its line short so the nudge stays a nudge.
const SKILL_SUGGEST_DESC_CHARS = 200;
const SKILL_SUGGEST_LINE_CHARS = 160;

interface SkillCandidate {
  id: string;
  description?: string;
}

// One suggested skill rendered for the model: the id to load and a one-line
// "what it is for", sourced from the skill's own description.
interface SkillSuggestion {
  id: string;
  line: string;
}

function clipChars(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}...` : text;
}

// The per-skill question sent in the batched decision request.
function skillSuggestQuestion(skill: SkillCandidate): string {
  const description = clipChars(String(skill.description ?? "").replace(/\s+/g, " ").trim(), SKILL_SUGGEST_DESC_CHARS);
  return (
    `Should the agent load the "${skill.id}" skill while working on this request?` +
    (description ? ` It is: ${description}.` : "") +
    ` Answer YES only if following its guidance would clearly help complete this specific request.`
  );
}

function skillSuggestionLine(skill: SkillCandidate): string {
  const description = String(skill.description ?? "").replace(/\s+/g, " ").trim();
  return `- \`${skill.id}\`: ${clipChars(description || "(no description)", SKILL_SUGGEST_LINE_CHARS)}`;
}

// The injected nudge. Light on purpose — loading a skill is optional help, not a
// mandate — and it names the `skill` tool path so the agent can act immediately.
function buildSkillSuggestionBlock(items: SkillSuggestion[]): string {
  return (
    `[Skill suggestion]: Skills available to this agent were judged relevant to this request:\n` +
    items.map((s) => s.line).join("\n") +
    `\nLoad one that fits using the ${SKILL_TOOL} tool (pass its \`id\`) before doing the work it covers; its content guides the task step by step. Skip one only if you are sure it does not apply.`
  );
}

// Reads a tool call's argument object from any wire shape the transcript uses:
// OpenAI tool_calls (JSON-string `function.arguments`), direct `args` / `input`
// properties, or OpenCode's tool parts carrying the input under `state`.
function skillToolArgs(call: any): any {
  const direct = call?.args ?? call?.input ?? call?.arguments ?? call?.state?.input ?? call?.function?.arguments;
  if (direct && typeof direct === "object") return direct;
  if (typeof direct === "string") {
    try {
      return JSON.parse(direct);
    } catch {
      return null;
    }
  }
  return null;
}

// Skill ids the model has already loaded in this transcript: scan `skill` tool
// calls (call- and result-style content parts both carry the input) and collect
// their `id`. Already-loaded skills are not suggested again — the nudge must not
// nag about a skill the agent deliberately skipped or is already following.
function loadedSkillIds(messages: any[]): Set<string> {
  const ids = new Set<string>();
  for (const msg of messages ?? []) {
    const calls = Array.isArray(msg?.tool_calls)
      ? msg.tool_calls
      : Array.isArray(msg?.content)
        ? msg.content.filter((p: any) => CALL_PART_TYPES.includes(String(p?.type)))
        : [];
    for (const call of calls) {
      const name = String(call?.function?.name ?? call?.name ?? call?.tool ?? "");
      if (name !== SKILL_TOOL) continue;
      const id = pickString(skillToolArgs(call), ["id", "skillId", "skill_id"]);
      if (id) ids.add(id);
    }
    for (const part of Array.isArray(msg?.content) ? msg.content : []) {
      if (!RESULT_PART_TYPES.includes(String(part?.type))) continue;
      if (String(part?.tool ?? "") !== SKILL_TOOL) continue;
      const id = pickString(skillToolArgs(part?.state?.input ?? part), ["id", "skillId", "skill_id"]);
      if (id) ids.add(id);
    }
  }
  return ids;
}

// ============ PROJECT AGENT-DOCS NUDGE (AGENTS.md / .ai) ============
// It has become a convention for repositories to carry agent guidance at
// their root: an AGENTS.md file (the cross-agent standard, optionally also
// nested per subdirectory) or a .ai/ directory of structure and style notes.
// A model that never looks at them works against the project's own rules, so
// on the INITIAL prompt of a conversation — and only there — this feature
// checks the project directory for the two standard locations and, when
// guidance exists, injects a short system note asking the model to read it
// before starting the task. The note rides every model call of that opening
// turn and is never fed again afterwards: follow-up prompts steer a task
// already underway, and repeating the same pointer on each of them would
// only spend tokens on guidance the model was already told to apply. The
// check itself is a deterministic filesystem stat, not a classifier
// decision: it costs nothing beyond the first model call of a session, and
// a repository without guidance gets no note at all.

interface AgentDocsFound {
  agentsMd: boolean;
  aiDir: boolean;
}

// Checks the project root for agent guidance: an AGENTS.md file (lowercase
// agents.md counts too, for case-sensitive filesystems) and a non-empty .ai/
// directory. Only existence is checked — the note points the model at the
// files, it does not inline them; their size and content stay the project's
// own choice, read on demand through the agent's file tools.
async function detectAgentDocs(directory: string | undefined): Promise<AgentDocsFound> {
  const found: AgentDocsFound = { agentsMd: false, aiDir: false };
  if (!directory) return found;
  try {
    const { stat, readdir } = await import("node:fs/promises");
    for (const name of ["AGENTS.md", "agents.md"]) {
      try {
        if ((await stat(`${directory}/${name}`)).isFile()) {
          found.agentsMd = true;
          break;
        }
      } catch {
        // not there (or unreadable): the next candidate may still be
      }
    }
    try {
      if ((await readdir(`${directory}/.ai`)).length > 0) found.aiDir = true;
    } catch {
      // missing, or .ai is a file rather than a directory: no guidance there
    }
  } catch {
    // filesystem unavailable: fail to no guidance, never to a broken request
  }
  return found;
}

// The injected note, naming only what was actually found. It asks the model
// to read the guidance itself rather than inlining any of it, and mentions
// the per-subdirectory convention so the model also checks for an AGENTS.md
// in the directories it works in.
function buildAgentDocsNote(found: AgentDocsFound): string {
  const targets: string[] = [];
  if (found.agentsMd) targets.push("`AGENTS.md`");
  if (found.aiDir) targets.push("the `.ai/` directory");
  if (targets.length === 0) return "";
  const pronoun = targets.length === 1 ? "it" : "them";
  return (
    `[Project guidance]: This repository provides agent guidance in ${targets.join(" and ")}. ` +
    `Read ${pronoun} now, before starting the task, and follow the structure, conventions and rules described there for the rest of this conversation. ` +
    `Subdirectories may carry their own AGENTS.md covering the areas they contain: check for one when you start working in a new directory. ` +
    `This note is shown only on this initial prompt and is not repeated later.`
  );
}

// Tells the model that semantic retrieval is available and when it beats the
// literal search tools. The tool schema alone says what the tool does; this
// note says to reach for it first on concept-level lookups, which is the
// behavior that actually saves the grep/list/read round-trips.
function buildSemanticSearchNote(): string {
  return (
    `[Semantic search]: The \`${SEMANTIC_SEARCH_TOOL}\` tool is available in this project. ` +
    `Use it when you need to find where a concept, behavior or decision is handled but do not know the exact identifier: ` +
    `describe the intent in natural language instead of guessing grep terms. ` +
    `Reach for grep when you already know the exact text to match, and read when you need a whole file. ` +
    `This note is shown only on this initial prompt and is not repeated later.`
  );
}

interface ProjectNoteOptions {
  agentDocs: boolean;
  semanticSearch: boolean;
}

// The opening-turn orientation note. It combines the guidance pointer and the
// semantic-search advice into one system message, so the model pays for the
// pointers once per conversation instead of on every prompt. Each part is
// independently gated and an empty combination produces no note at all.
function buildProjectNote(found: AgentDocsFound, options: ProjectNoteOptions): string {
  const parts: string[] = [];
  if (options.agentDocs) {
    const docs = buildAgentDocsNote(found);
    if (docs) parts.push(docs);
  }
  if (options.semanticSearch) parts.push(buildSemanticSearchNote());
  return parts.join("\n\n");
}

// ============ LONG-TERM PROJECT MEMORY (.ai/LONGTERM.md) ============
// A repository that carries a .ai/ directory can keep durable project facts in
// .ai/LONGTERM.md. The file stays human-readable Markdown: every `##` section is
// a memory chunk. New facts are appended by the compaction fold (old turns,
// compressed into the structured digest) and by the reflex_remember tool (an
// explicit user preference or learned fact). At each new user request the
// prompt is embedded, the closest chunks are retrieved, and only those are
// injected — the whole file is never carried in context.
//
// The directory is the switch: without .ai/ the feature does nothing and never
// creates files. Retrieval is fail-open to silence.

const LONGTERM_HEADER =
  "# LONGTERM\n\n" +
  "<!-- Project long-term memory read by agent-reflex. Facts are appended automatically and can be edited by hand. -->\n";

interface LongTermChunk {
  title: string;
  text: string;
}

const longTermCache = new Map<string, { mtimeMs: number; size: number; chunks: LongTermChunk[] }>();
const memoryWriteQueues = new Map<string, Promise<void>>();

// Per-session progress for the automatic capture pass. `captured` holds message
// identities already summarized into LONGTERM.md; `pending` holds aged-out prose
// waiting for a batch; `inFlight` prevents two continuations from running the
// same digest concurrently.
interface MemoryCaptureState {
  captured: Set<string>;
  pending: Array<{ key: string; msg: any }>;
  pendingKeys: Set<string>;
  inFlight: boolean;
}

const memoryCaptureBySession = new Map<string, MemoryCaptureState>();

// Resolves the project's .ai/ directory, or undefined when the repository does
// not opt in. Only a directory counts: a stray file named .ai never enables it.
async function projectAIDirectory(root: string | undefined): Promise<string | undefined> {
  if (!root) return undefined;
  try {
    const { stat } = await import("node:fs/promises");
    if ((await stat(`${root}/.ai`)).isDirectory()) return `${root}/.ai`;
  } catch {
    // no .ai directory: memory stays off for this project
  }
  return undefined;
}

// Creates the memory file as soon as a .ai/ project opts in. A header-only
// file is intentional: it makes the feature visible and gives the automatic
// capture pass a destination, without inventing facts. An existing file (even
// a user-edited one) is never touched. A repo without .ai/ is never changed.
async function ensureProjectMemoryFile(root: string | undefined): Promise<boolean> {
  const dir = await projectAIDirectory(root);
  if (!dir) return false;
  const file = `${dir}/LONGTERM.md`;
  try {
    const { stat, writeFile } = await import("node:fs/promises");
    try {
      const info = await stat(file);
      if (info.isFile()) return true;
    } catch {
      // absent: create it below
    }
    await writeFile(file, LONGTERM_HEADER, { flag: "wx" }).catch((error: any) => {
      // Another process may have created it between stat and write.
      if (error?.code !== "EEXIST") throw error;
    });
    console.log(`[System One Memory]: Created ${file}.`);
    return true;
  } catch (error: any) {
    console.warn(`[System One Memory]: Could not create ${file} (${error?.message ?? error}).`);
    return false;
  }
}

// Splits a Markdown memory file into chunks. Section headings are titles; the
// body is split into paragraph-sized chunks so a long section still retrieves
// at paragraph granularity. HTML comments (the managed-file notice) are ignored.
function parseMemoryChunks(markdown: string): LongTermChunk[] {
  const clean = markdown.replace(/<!--[\s\S]*?-->/g, "");
  const sections: Array<{ title: string; lines: string[] }> = [];
  let current: { title: string; lines: string[] } | null = null;

  for (const line of clean.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      if (current) sections.push(current);
      current = { title: heading[1], lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) sections.push(current);

  // A file with no `##` sections still works: its text becomes one section,
  // with the top-level `# LONGTERM` heading dropped.
  if (sections.length === 0) {
    const body = clean.replace(/^#\s+.*$/m, "").trim();
    if (body) sections.push({ title: "General", lines: body.split(/\r?\n/) });
  }

  const chunks: LongTermChunk[] = [];
  const seen = new Set<string>();
  const push = (title: string, text: string) => {
    const value = text.trim();
    if (!value) return;
    const key = `${title}\n${value}`.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    chunks.push({ title, text: value });
  };

  for (const section of sections) {
    const body = section.lines.join("\n").trim();
    if (!body) continue;
    const blocks = body.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
    if (blocks.length === 0) continue;

    // A section written as a bullet list is split per bullet, so a remembered
    // fact retrieves on its own instead of dragging its neighbours along.
    const bulletLines = blocks
      .flatMap((block) => block.split(/\r?\n/))
      .map((line) => line.trim())
      .filter(Boolean);
    if (bulletLines.length > 0 && bulletLines.every((line) => /^[-*+]\s+/.test(line))) {
      for (const line of bulletLines) push(section.title, line.replace(/^[-*+]\s+/, ""));
      continue;
    }

    let buffer = "";
    const flush = () => {
      const text = buffer.trim();
      buffer = "";
      if (!text) return;
      push(section.title, text);
    };
    for (const block of blocks) {
      if (buffer && buffer.length + block.length + 2 > MEMORY_CHUNK_CHARS) flush();
      buffer = buffer ? `${buffer}\n${block}` : block;
      while (buffer.length > MEMORY_CHUNK_CHARS * 2) {
        push(section.title, buffer.slice(0, MEMORY_CHUNK_CHARS));
        buffer = buffer.slice(MEMORY_CHUNK_CHARS);
      }
    }
    flush();
  }
  return chunks.slice(0, MEMORY_MAX_CHUNKS);
}

// A removable unit of the memory file: one bullet (the format the plugin
// writes) or one paragraph (a hand-edited fact). `start` and `end` are line
// indexes into the original text, so removal can leave every other line
// untouched.
interface MemoryUnit {
  start: number;
  end: number;
  text: string;
  bullet: boolean;
}

const MEMORY_BULLET_RE = /^(?:[-*+]|\d+[.)])\s+/;

function parseMemoryUnits(markdown: string): MemoryUnit[] {
  const lines = markdown.split(/\r?\n/);
  const units: MemoryUnit[] = [];
  let inComment = false;
  let paragraph: { start: number; lines: string[] } | null = null;

  const flushParagraph = () => {
    if (!paragraph) return;
    const text = paragraph.lines.join("\n").trim();
    if (text) {
      units.push({
        start: paragraph.start,
        end: paragraph.start + paragraph.lines.length,
        text,
        bullet: false,
      });
    }
    paragraph = null;
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    if (line.startsWith("<!--")) {
      flushParagraph();
      if (!line.includes("-->")) inComment = true;
      continue;
    }
    if (!line) {
      flushParagraph();
      continue;
    }
    if (/^#{1,6}\s+/.test(line)) {
      flushParagraph();
      // Headings separate units; `###`+ stay inside their `##` section, so
      // bullets below them remain removable rather than being skipped.
      continue;
    }
    if (MEMORY_BULLET_RE.test(line)) {
      flushParagraph();
      units.push({
        start: index,
        end: index + 1,
        text: line.replace(MEMORY_BULLET_RE, "").trim(),
        bullet: true,
      });
      continue;
    }
    if (!paragraph) paragraph = { start: index, lines: [] };
    paragraph.lines.push(line);
  }
  flushParagraph();
  return units.filter((unit) => unit.text.length > 0);
}

// Rewrites the memory file without the given units. A `##` section left with
// only headings or blank lines is dropped, blank runs are collapsed, and every
// other line stays intact apart from line-ending normalization and whitespace
// cleanup at the end.
function removeMemoryUnits(markdown: string, units: MemoryUnit[]): string {
  const lines = markdown.split(/\r?\n/);
  const remove = new Set<number>();
  for (const unit of units) {
    for (let index = unit.start; index < unit.end; index++) remove.add(index);
  }
  const remaining = lines.filter((_, index) => !remove.has(index));

  const kept: string[] = [];
  for (let index = 0; index < remaining.length; ) {
    const line = remaining[index];
    if (/^##\s+/.test(line)) {
      let end = index + 1;
      while (end < remaining.length && !/^#{1,2}\s+/.test(remaining[end])) end++;
      const body = remaining.slice(index + 1, end);
      const hasContent = body.some((entry) => entry.trim() && !/^#{1,6}\s+/.test(entry.trim()));
      if (!hasContent) {
        index = end;
        continue;
      }
      kept.push(...remaining.slice(index, end));
      index = end;
      continue;
    }
    kept.push(line);
    index++;
  }

  const collapsed: string[] = [];
  for (const line of kept) {
    if (!line.trim() && collapsed.length > 0 && !collapsed[collapsed.length - 1].trim()) continue;
    collapsed.push(line);
  }
  while (collapsed.length > 0 && !collapsed[collapsed.length - 1].trim()) collapsed.pop();
  return `${collapsed.join("\n")}\n`;
}

// The closest stored facts to a free-form query. Used only to point the model
// at the exact text when reflex_forget cannot find a literal match; semantic
// similarity alone never deletes anything.
async function closestMemoryUnits(
  client: EmbeddingClient,
  query: string,
  units: MemoryUnit[],
  limit: number,
): Promise<Array<{ unit: MemoryUnit; score: number }>> {
  const scan = units.slice(-MEMORY_FORGET_MAX_SCAN);
  if (scan.length === 0) return [];
  let vectors: Array<number[] | null>;
  try {
    vectors = await client.embed([query, ...scan.map((unit) => unit.text)]);
  } catch {
    return [];
  }
  const queryVector = vectors[0];
  if (!queryVector) return [];
  return scan
    .map((unit, index) => ({
      unit,
      score: vectors[index + 1] ? cosineSimilarity(queryVector, vectors[index + 1] as number[]) : -1,
    }))
    .filter((match) => match.score >= MEMORY_FORGET_MIN_SIMILARITY)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// Reads .ai/LONGTERM.md with a stat-based cache. Returns undefined when the
// project has no .ai directory, and an empty array when the file is absent.
async function readProjectMemory(root: string | undefined): Promise<LongTermChunk[] | undefined> {
  const dir = await projectAIDirectory(root);
  if (!dir) return undefined;
  const file = `${dir}/LONGTERM.md`;
  try {
    const { stat, readFile } = await import("node:fs/promises");
    const info = await stat(file);
    if (!info.isFile() || info.size > MEMORY_MAX_FILE_BYTES) return [];
    const cached = longTermCache.get(file);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.chunks;
    const chunks = parseMemoryChunks(await readFile(file, "utf8"));
    longTermCache.set(file, { mtimeMs: info.mtimeMs, size: info.size, chunks });
    return chunks;
  } catch {
    return [];
  }
}

// Embeds the prompt and the memory chunks, and renders only the closest ones
// within a character budget. Returns "" when nothing clears the relevance floor.
async function retrieveProjectMemory(
  client: EmbeddingClient,
  root: string,
  prompt: string,
  cfg: EmbeddingsConfig,
): Promise<string> {
  const chunks = await readProjectMemory(root);
  if (!chunks || chunks.length === 0) return "";

  const vectors = await client.embed([prompt, ...chunks.map((chunk) => `${chunk.title}\n${chunk.text}`)]);
  const promptVector = vectors[0];
  if (!promptVector) return "";

  const matches = chunks
    .map((chunk, index) => ({
      chunk,
      score: vectors[index + 1] ? cosineSimilarity(promptVector, vectors[index + 1] as number[]) : -1,
    }))
    .filter((match) => match.score >= cfg.memoryMinScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, cfg.memoryTopK);
  if (matches.length === 0) return "";

  const lines: string[] = [];
  let used = 0;
  for (const { chunk } of matches) {
    const line = `- [${chunk.title}] ${chunk.text.replace(/\s+/g, " ").trim()}`;
    if (used + line.length + 1 > MEMORY_MAX_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return "";

  console.log(`[System One Memory]: Retrieved ${lines.length} long-term chunk(s) from .ai/LONGTERM.md.`);
  return (
    `[Long-term project memory] Relevant facts recorded in .ai/LONGTERM.md for this project ` +
    `(retrieved for this request; the file is available if you need more):\n${lines.join("\n")}\n` +
    `If a fact above is no longer applicable, remove it with the \`${MEMORY_FORGET_TOOL}\` tool instead of carrying it forward.`
  );
}

// Serializes writes per file so concurrent sessions cannot interleave sections.
function queueMemoryWrite<T>(file: string, task: () => Promise<T>): Promise<T> {
  const previous = memoryWriteQueues.get(file) ?? Promise.resolve();
  const run = previous.then(task, task);
  memoryWriteQueues.set(file, run.then(() => undefined, () => undefined));
  return run;
}

function normalizeMemoryLine(value: string): string {
  return value
    .trim()
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

// Strips the digest's bucket label from a fact line. The long-term file keeps
// the fact itself, not seven near-duplicate copies of the same sentence under
// different headings; duplicate detection then works on the fact text.
const DIGEST_BUCKET_PREFIXES = Object.values(DIGEST_BUCKETS).map((bucket) => `${bucket.description}: `);

function memoryFactText(line: string): string {
  let text = line.trim().replace(/^-+\s*/, "");
  for (const prefix of DIGEST_BUCKET_PREFIXES) {
    if (text.startsWith(prefix)) {
      text = text.slice(prefix.length);
      break;
    }
  }
  return text.trim();
}

// Removes stored bullet facts that an explicitly remembered fact supersedes.
// Embeddings narrow the candidates to related facts, then one classifier
// question per pair does the actual judgement: this is a deletion path, so the
// confirmation bar is high and a missing answer keeps the fact. Returns the
// rewritten file text and the removed fact texts (empty when nothing changed).
async function pruneSupersededMemoryFacts(
  config: SystemOneConfig,
  client: EmbeddingClient,
  markdown: string,
  newFacts: string[],
): Promise<{ text: string; removed: string[] }> {
  const unchanged = { text: markdown, removed: [] as string[] };
  if (!config.embeddings?.memoryPrune) return unchanged;
  const facts = newFacts
    .map((fact) => fact.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, MEMORY_PRUNE_MAX_NEW_FACTS);
  const units = parseMemoryUnits(markdown).filter((unit) => unit.bullet && unit.text.trim());
  if (facts.length === 0 || units.length === 0) return unchanged;
  const scan = units.slice(-MEMORY_PRUNE_MAX_SCAN);

  let vectors: Array<number[] | null>;
  try {
    vectors = await client.embed([...facts, ...scan.map((unit) => unit.text)]);
  } catch {
    return unchanged;
  }
  const factVectors = vectors.slice(0, facts.length);
  const unitVectors = vectors.slice(facts.length);

  // Build every related (new fact, older fact) pair, then pick strongest first:
  // an older fact is judged against the new fact that relates to it most, and a
  // single new fact cannot delete an unbounded set of older facts.
  const candidates: Array<{ factIndex: number; fact: string; unit: MemoryUnit; score: number }> = [];
  for (let factIndex = 0; factIndex < facts.length; factIndex++) {
    const factVector = factVectors[factIndex];
    if (!factVector) continue;
    for (let unitIndex = 0; unitIndex < scan.length; unitIndex++) {
      const unitVector = unitVectors[unitIndex];
      if (!unitVector) continue;
      const score = cosineSimilarity(factVector, unitVector);
      if (score < MEMORY_PRUNE_MIN_SIMILARITY) continue;
      candidates.push({ factIndex, fact: facts[factIndex], unit: scan[unitIndex], score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);

  const chosenUnits = new Set<number>();
  const perFact = new Map<number, number>();
  const selected: typeof candidates = [];
  for (const candidate of candidates) {
    if (chosenUnits.has(candidate.unit.start)) continue;
    if ((perFact.get(candidate.factIndex) ?? 0) >= MEMORY_PRUNE_MAX_PER_FACT) continue;
    chosenUnits.add(candidate.unit.start);
    perFact.set(candidate.factIndex, (perFact.get(candidate.factIndex) ?? 0) + 1);
    selected.push(candidate);
    if (selected.length >= MEMORY_PRUNE_MAX_PAIRS) break;
  }
  if (selected.length === 0) return unchanged;

  const questionsById: Record<string, string> = {};
  selected.forEach((pair, index) => {
    questionsById[`prune_${index}`] =
      `Newly recorded project fact:\n"${pair.fact}"\n\n` +
      `Older stored project fact:\n"${pair.unit.text}"\n\n` +
      `Does the newly recorded fact contradict, replace, or otherwise make the older fact obsolete? ` +
      `Answer YES only if keeping the older fact would now mislead future work. ` +
      `Answer NO if both facts remain true or the older fact is still useful.`;
  });

  let answers: Record<string, number>;
  try {
    answers = await askSystemOneManyChunked(
      config,
      "Project memory maintenance: new durable facts were just recorded. Decide which older stored facts are now obsolete.",
      questionsById,
    );
  } catch {
    return unchanged; // classifier unavailable: keep every fact
  }

  const confirmed: MemoryUnit[] = [];
  selected.forEach((pair, index) => {
    if ((answers[`prune_${index}`] ?? 0) >= MEMORY_PRUNE_CONFIRM_SCORE) confirmed.push(pair.unit);
  });
  if (confirmed.length === 0) return unchanged;

  const unique = [...new Map(confirmed.map((unit) => [unit.start, unit])).values()];
  return { text: removeMemoryUnits(markdown, unique), removed: unique.map((unit) => unit.text) };
}

interface MemoryWriteContext {
  config?: SystemOneConfig;
  embeddings?: EmbeddingClient | null;
  // Only an explicit reflex_remember may delete older facts. Background capture
  // and compaction write facts extracted from older turns, so removing a stored
  // fact on their word could delete a newer correction another session saved.
  prune?: boolean;
}

interface MemoryWriteResult {
  added: number;
  removed: string[];
}

// Appends facts as one dated section. Duplicate lines are dropped (a fact the
// memory already carries is not written again), the file is created with its
// header on first use, and a missing .ai directory means no write at all.
async function appendProjectMemoryFacts(
  root: string | undefined,
  lines: string[],
  sessionID: string,
  context: MemoryWriteContext = {},
): Promise<MemoryWriteResult> {
  const dir = await projectAIDirectory(root);
  if (!dir) return { added: 0, removed: [] };
  const facts = lines
    .map(memoryFactText)
    .filter(Boolean)
    .map((line) => (line.length > MEMORY_FACT_MAX_CHARS ? `${line.slice(0, MEMORY_FACT_MAX_CHARS)}…` : line));
  if (facts.length === 0) return { added: 0, removed: [] };

  const file = `${dir}/LONGTERM.md`;
  return queueMemoryWrite(file, async () => {
    const { readFile, writeFile } = await import("node:fs/promises");
    const existing = await readFile(file, "utf8").catch(() => "");
    const seen = new Set(existing.split(/\r?\n/).map(normalizeMemoryLine));
    const fresh: string[] = [];
    for (const fact of facts) {
      const key = normalizeMemoryLine(fact);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      fresh.push(`- ${fact}`);
    }
    if (fresh.length === 0) return { added: 0, removed: [] };

    let base = existing;
    let removed: string[] = [];
    if (context.prune && context.config && context.embeddings) {
      try {
        const addedFacts = fresh.map((line) => line.replace(/^-+\s*/, ""));
        const pruned = await pruneSupersededMemoryFacts(context.config, context.embeddings, existing, addedFacts);
        if (pruned.removed.length > 0) {
          base = pruned.text;
          removed = pruned.removed;
          console.log(`[System One Memory]: Removed ${pruned.removed.length} superseded fact(s) from .ai/LONGTERM.md.`);
        }
      } catch (error: any) {
        // Maintenance is additive: a failed check never blocks the new fact.
        console.warn(`[System One Memory]: Supersession check failed (${error?.message ?? error}); keeping existing facts.`);
      }
    }

    const date = new Date().toISOString().slice(0, 16).replace("T", " ");
    const session = sessionID ? ` — session ${sessionID.slice(0, 8)}` : "";
    const header = base.trim() ? `${base.replace(/\s+$/, "")}\n` : LONGTERM_HEADER;
    const section = `\n## ${date}${session}\n${fresh.join("\n")}\n`;
    await writeFile(file, `${header}${section}`);
    longTermCache.delete(file);
    console.log(`[System One Memory]: Added ${fresh.length} fact(s) to .ai/LONGTERM.md.`);
    return { added: fresh.length, removed };
  });
}

// Removes a fact named by the model. Literal matches (exact, then a unique
// substring) are deleted directly; when the wording does not match, the closest
// stored facts are returned so the model can retry with the exact text. The
// semantic path never deletes on its own.
interface MemoryForgetOutcome {
  disabled: boolean;
  absent: boolean;
  removed: string[];
  candidates: string[];
}

async function forgetProjectMemoryFact(
  root: string | undefined,
  fact: string,
  client?: EmbeddingClient | null,
): Promise<MemoryForgetOutcome> {
  const dir = await projectAIDirectory(root);
  if (!dir) return { disabled: true, absent: false, removed: [], candidates: [] };
  const query = normalizeMemoryLine(fact);
  if (!query) return { disabled: false, absent: false, removed: [], candidates: [] };
  const file = `${dir}/LONGTERM.md`;

  return queueMemoryWrite(file, async () => {
    const { readFile, writeFile } = await import("node:fs/promises");
    const existing = await readFile(file, "utf8").catch(() => undefined);
    if (existing === undefined) return { disabled: false, absent: true, removed: [], candidates: [] };
    const units = parseMemoryUnits(existing);

    let matches = units.filter((unit) => normalizeMemoryLine(unit.text) === query);
    if (matches.length === 0) {
      const partial = units.filter((unit) => {
        const key = normalizeMemoryLine(unit.text);
        return (query.length >= 8 && key.includes(query)) || (key.length >= 16 && query.includes(key));
      });
      if (partial.length === 1) {
        matches = partial;
      } else if (partial.length > 1) {
        return {
          disabled: false,
          absent: false,
          removed: [],
          candidates: partial.slice(0, MEMORY_FORGET_MAX_CANDIDATES).map((unit) => unit.text),
        };
      }
    }

    if (matches.length === 0) {
      const closest = client ? await closestMemoryUnits(client, fact.trim(), units, MEMORY_FORGET_MAX_CANDIDATES) : [];
      return { disabled: false, absent: false, removed: [], candidates: closest.map((match) => match.unit.text) };
    }

    await writeFile(file, removeMemoryUnits(existing, matches));
    longTermCache.delete(file);
    console.log(`[System One Memory]: Removed ${matches.length} fact(s) from .ai/LONGTERM.md.`);
    return { disabled: false, absent: false, removed: matches.map((unit) => unit.text), candidates: [] };
  });
}

// Automatic capture for sessions that never reach the compaction path. The
// newest messages stay out of the extraction window; older prose is buffered
// and folded through the same structured digest in batches. Facts are written
// to .ai/LONGTERM.md, so a long single-turn agent loop still produces durable
// project memory. Runs in the background: it never delays the model call, and
// `inFlight` prevents duplicate digests from concurrent continuations.
async function captureProjectMemory(
  config: SystemOneConfig,
  root: string | undefined,
  sessionID: string,
  messages: any[],
  skipKeys?: Set<string>,
): Promise<number> {
  if (!config.embeddings?.memory || !root || messages.length === 0) return 0;
  const dir = await projectAIDirectory(root);
  if (!dir) return 0;

  let state = memoryCaptureBySession.get(sessionID);
  if (!state) {
    state = { captured: new Set(), pending: [], pendingKeys: new Set(), inFlight: false };
    memoryCaptureBySession.set(sessionID, state);
  }

  const cutoff = Math.max(0, messages.length - MEMORY_CAPTURE_KEEP_RECENT);
  for (let i = 0; i < cutoff; i++) {
    const message = messages[i];
    if (isStructuralMessage(message) || isFoldBlock(message)) continue;
    const key = historyMessageKey(message);
    if (state.captured.has(key) || state.pendingKeys.has(key) || skipKeys?.has(key)) continue;
    state.pending.push({ key, msg: message });
    state.pendingKeys.add(key);
  }
  // Bound the buffer if the classifier stayed unavailable for a long time.
  // The oldest overflow is dropped from memory capture rather than growing the
  // process without limit; memory is best-effort, the session is not.
  if (state.pending.length > MEMORY_CAPTURE_MAX_PENDING) {
    const overflow = state.pending.splice(0, state.pending.length - MEMORY_CAPTURE_MAX_PENDING);
    for (const item of overflow) {
      state.pendingKeys.delete(item.key);
      state.captured.add(item.key);
    }
  }
  if (state.pending.length === 0) return 0;

  const pendingText = state.pending
    .map(({ msg }) => `[${String(msg.role).toUpperCase()}]: ${proseOfMessage(msg) || contentToText(msg.content)}`)
    .join("\n")
    .slice(0, 12_000);
  if (state.pending.length < MEMORY_CAPTURE_BATCH_MIN && pendingText.length < MEMORY_CAPTURE_BATCH_CHARS) {
    return 0;
  }

  let digest: { lines: string[]; cacheable: boolean };
  try {
    digest = await buildHistoryDigest(config, pendingText);
  } catch {
    return 0; // keep the buffer and retry on a later call
  }
  if (!digest.cacheable) return 0; // classifier unavailable: retry later

  const keys = state.pending.map((item) => item.key);
  state.pending = [];
  state.pendingKeys.clear();
  for (const key of keys) state.captured.add(key);

  if (digest.lines.length === 0) return 0;
  const result = await appendProjectMemoryFacts(root, digest.lines, sessionID);
  const written = result.added;
  if (written > 0) {
    console.log(`[System One Memory]: Captured ${written} fact(s) from ${keys.length} session message(s).`);
  }
  return written;
}

function scheduleProjectMemoryCapture(
  config: SystemOneConfig,
  root: string | undefined,
  sessionID: string,
  messages: any[],
  skipKeys?: Set<string>,
): void {
  if (!config.embeddings?.memory || !root) return;
  let state = memoryCaptureBySession.get(sessionID);
  if (!state) {
    state = { captured: new Set(), pending: [], pendingKeys: new Set(), inFlight: false };
    memoryCaptureBySession.set(sessionID, state);
  }
  if (state.inFlight) return;
  state.inFlight = true;
  void captureProjectMemory(config, root, sessionID, messages, skipKeys)
    .catch(() => {
      // Memory capture is additive; a failure never affects the session.
    })
    .finally(() => {
      const current = memoryCaptureBySession.get(sessionID);
      if (current) current.inFlight = false;
    });
}

// ============ SEMANTIC CODE/DOCS SEARCH ============
// The semantic_search tool answers "where is this concept handled?" without the
// agent walking directories or reading whole files. The project is chunked by
// lines, chunks are embedded on first use, and only the closest few are
// returned with their path and line range. The index lives in plugin memory and
// refreshes incrementally: unchanged files keep their vectors, changed files
// are re-chunked and re-embedded. Heavy/generated directories are skipped and
// the whole index is bounded in files, bytes and chunks.

const SEARCH_SKIP_DIRS = new Set([
  ".git", "node_modules", "vendor", "dist", "build", "target", "out", "coverage",
  ".next", ".nuxt", ".cache", ".turbo", ".venv", "venv", "env", "__pycache__",
  ".pytest_cache", ".mypy_cache", ".gradle", ".idea", ".vscode-test", "Pods",
]);
const SEARCH_SKIP_HIDDEN = new Set([".github", ".ai", ".agents", ".claude", ".cursor"]);
const SEARCH_SKIP_FILES = new Set([
  "package-lock.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml",
  "Cargo.lock", "poetry.lock", "composer.lock", "Gemfile.lock",
]);
const SEARCH_BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff", ".psd",
  ".pdf", ".zip", ".gz", ".tar", ".bz2", ".xz", ".7z", ".rar", ".jar", ".war",
  ".mp3", ".mp4", ".wav", ".ogg", ".flac", ".webm", ".mov", ".avi", ".mkv",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".exe", ".dll", ".so", ".dylib",
  ".bin", ".class", ".o", ".a", ".obj", ".lib", ".pyc", ".pyo", ".db", ".sqlite",
  ".sqlite3", ".parquet", ".arrow", ".gguf", ".safetensors",
]);

interface SearchChunk {
  path: string;
  start: number;
  end: number;
  text: string;
  vector: number[] | null;
}

interface SearchFileState {
  mtimeMs: number;
  size: number;
  chunks: SearchChunk[];
}

interface SearchIndexState {
  root: string;
  files: Map<string, SearchFileState>;
  builtAt: number;
  building: Promise<void> | null;
  totalChars: number;
}

const searchIndexes = new Map<string, SearchIndexState>();

function isSearchableFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (name === "LONGTERM.md") return false; // project memory has its own retrieval path
  if (SEARCH_SKIP_FILES.has(name)) return false;
  // Never index credential material: semantic search must not become a path
  // around the shell guardrail's "do not leak environment keys" rule.
  if (/^\.env(?:\.|$)/i.test(name)) return false;
  if (/^(id_rsa|id_dsa|id_ecdsa|id_ed25519)/i.test(name)) return false;
  if (/\.(pem|key|p12|pfx|crt|cer|jks|keystore)$/i.test(name)) return false;
  if (/^(credentials|secrets?|kubeconfig)(?:\.|$)/i.test(name)) return false;
  if (/^(?:\.npmrc|\.netrc|\.pgpass)$/i.test(name)) return false;
  if (/\.(?:secret|secrets)$/i.test(name)) return false;
  if (lower.endsWith(".min.js") || lower.endsWith(".min.css") || lower.endsWith(".map")) return false;
  const dot = lower.lastIndexOf(".");
  const ext = dot > 0 ? lower.slice(dot) : "";
  return !SEARCH_BINARY_EXTENSIONS.has(ext);
}

// Walks the project, returning relative path -> absolute path/metadata. Hidden
// directories are skipped except the few that commonly carry project guidance.
async function walkSearchableProject(root: string): Promise<Map<string, { absolute: string; mtimeMs: number; size: number }>> {
  const { readdir, stat } = await import("node:fs/promises");
  const { join, relative } = await import("node:path");
  const found = new Map<string, { absolute: string; mtimeMs: number; size: number }>();
  const stack: string[] = [root];

  while (stack.length > 0) {
    const directory = stack.pop() as string;
    let entries: any[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));

    for (const entry of entries) {
      const name = String(entry.name);
      const absolute = join(directory, name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SEARCH_SKIP_DIRS.has(name)) continue;
        if (name.startsWith(".") && !SEARCH_SKIP_HIDDEN.has(name)) continue;
        stack.push(absolute);
        continue;
      }
      if (!entry.isFile() || !isSearchableFile(name)) continue;
      try {
        const info = await stat(absolute);
        if (!info.isFile() || info.size <= 0 || info.size > SEARCH_FILE_MAX_BYTES) continue;
        found.set(relative(root, absolute), { absolute, mtimeMs: info.mtimeMs, size: info.size });
        if (found.size >= 8_000) return found;
      } catch {
        // unreadable: skip it
      }
    }
  }
  return found;
}

// Splits a file's text into overlapping line chunks. A single very long line
// (minified data that slipped through) is clipped rather than embedded whole.
function chunkSearchText(content: string): Array<{ start: number; end: number; text: string }> {
  const lines = content.split(/\r?\n/);
  const chunks: Array<{ start: number; end: number; text: string }> = [];
  let start = 0;

  while (start < lines.length) {
    let end = start;
    let chars = 0;
    while (end < lines.length) {
      const length = Math.min(lines[end].length, SEARCH_CHUNK_CHARS * 2) + 1;
      if (end > start && chars + length > SEARCH_CHUNK_CHARS) break;
      chars += length;
      end++;
    }
    const text = lines
      .slice(start, Math.min(end, lines.length))
      .map((line) => (line.length > SEARCH_CHUNK_CHARS * 2 ? line.slice(0, SEARCH_CHUNK_CHARS * 2) : line))
      .join("\n")
      .trim();
    if (text) chunks.push({ start: start + 1, end: Math.min(end, lines.length), text });
    if (end >= lines.length) break;
    start = Math.max(end - SEARCH_CHUNK_OVERLAP_LINES, start + 1);
  }
  return chunks;
}

async function refreshSearchIndex(root: string, client: EmbeddingClient): Promise<SearchIndexState> {
  let state = searchIndexes.get(root);
  if (!state) {
    state = { root, files: new Map(), builtAt: 0, building: null, totalChars: 0 };
    searchIndexes.set(root, state);
  }
  if (state.building) {
    await state.building;
    return state;
  }
  if (Date.now() - state.builtAt < SEARCH_INDEX_TTL_MS) return state;

  const current = state;
  current.building = (async () => {
    const { readFile } = await import("node:fs/promises");
    const discovered = await walkSearchableProject(root);
    const nextFiles = new Map<string, SearchFileState>();
    const pending: Array<{
      relativePath: string;
      mtimeMs: number;
      size: number;
      chunks: Array<{ start: number; end: number; text: string }>;
    }> = [];
    let totalChars = 0;

    // Phase 1: reuse unchanged files, read/chunk changed ones. No embedding
    // call yet, so the whole new corpus can go out in one bounded batch.
    for (const [relativePath, info] of discovered) {
      if (totalChars >= SEARCH_TOTAL_CHARS) break;
      const cached = current.files.get(relativePath);
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        const chars = cached.chunks.reduce((n, chunk) => n + chunk.text.length, 0);
        if (totalChars + chars > SEARCH_TOTAL_CHARS) continue;
        nextFiles.set(relativePath, cached);
        totalChars += chars;
        continue;
      }

      let content: string;
      try {
        content = await readFile(info.absolute, "utf8");
      } catch {
        continue;
      }
      if (content.includes("\0")) continue; // binary data with a text extension
      const chunks = chunkSearchText(content);
      if (chunks.length === 0) continue;
      const chars = chunks.reduce((n, chunk) => n + chunk.text.length, 0);
      if (totalChars + chars > SEARCH_TOTAL_CHARS) continue;
      pending.push({ relativePath, mtimeMs: info.mtimeMs, size: info.size, chunks });
      totalChars += chars;
    }

    // Phase 2: embed every new chunk in one call. The client batches and runs
    // a few requests in parallel, so first-use indexing stays responsive.
    if (pending.length > 0) {
      const documents: string[] = [];
      for (const file of pending) {
        for (const chunk of file.chunks) documents.push(`${file.relativePath}\n${chunk.text}`);
      }
      const vectors = await client.embed(documents);
      if (vectors.length > 0 && vectors.every((vector) => !vector)) {
        throw new Error("embeddings endpoint unavailable while indexing");
      }
      let cursor = 0;
      for (const file of pending) {
        const stored: SearchChunk[] = file.chunks.map((chunk) => ({
          path: file.relativePath,
          start: chunk.start,
          end: chunk.end,
          text: chunk.text,
          vector: vectors[cursor++] ?? null,
        }));
        nextFiles.set(file.relativePath, { mtimeMs: file.mtimeMs, size: file.size, chunks: stored });
      }
    }

    current.files = nextFiles;
    current.totalChars = totalChars;
    current.builtAt = Date.now();
    const chunkCount = [...nextFiles.values()].reduce((n, file) => n + file.chunks.length, 0);
    console.log(`[System One Search]: Index ready: ${nextFiles.size} files, ${chunkCount} chunks.`);
  })().finally(() => {
    current.building = null;
  });

  await current.building;
  return state;
}

// Renders semantic matches for the model. Each result names the file and the
// exact line range so a follow-up read can jump straight there.
async function semanticSearchProject(
  client: EmbeddingClient,
  root: string | undefined,
  query: string,
  topK: number,
  scopePath?: string,
): Promise<string> {
  if (!root) return "No project directory is available for semantic search.";
  const trimmedQuery = query.trim();
  if (!trimmedQuery) return "No search query provided.";

  let scope = "";
  if (scopePath) {
    const { resolve, relative, isAbsolute } = await import("node:path");
    const absolute = isAbsolute(scopePath) ? scopePath : resolve(root, scopePath);
    const rel = relative(root, absolute);
    if (rel.startsWith("..")) return `The path \`${scopePath}\` is outside the project.`;
    scope = rel === "" ? "" : rel.replace(/\/+$/, "");
  }

  let state: SearchIndexState;
  try {
    state = await refreshSearchIndex(root, client);
  } catch (error: any) {
    return `[semantic_search] Indexing failed (${error?.message ?? error}). Use grep/glob instead.`;
  }

  const candidates: SearchChunk[] = [];
  for (const file of state.files.values()) {
    for (const chunk of file.chunks) {
      if (chunk.vector && (!scope || chunk.path === scope || chunk.path.startsWith(`${scope}/`))) {
        candidates.push(chunk);
      }
    }
  }
  if (candidates.length === 0) {
    return "[semantic_search] No indexable text was found in the project (or the embeddings endpoint is unavailable). Use grep/glob instead.";
  }

  const queryVector = await client.embedOne(trimmedQuery);
  if (!queryVector) {
    return "[semantic_search] The embeddings endpoint is unavailable right now. Use grep/glob instead, or retry later.";
  }

  const matches = candidates
    .map((chunk) => ({ chunk, score: cosineSimilarity(queryVector, chunk.vector as number[]) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  const output: string[] = [];
  let used = 0;
  for (const { chunk, score } of matches) {
    const header = `### ${chunk.path}:${chunk.start}-${chunk.end} (similarity ${score.toFixed(3)})`;
    const snippet = chunk.text.length > 900 ? `${chunk.text.slice(0, 900)}\n… [chunk truncated]` : chunk.text;
    const block = `${header}\n\`\`\`\n${snippet}\n\`\`\``;
    if (used + block.length > 12_000) break;
    output.push(block);
    used += block.length + 2;
  }
  if (output.length === 0) return "[semantic_search] No semantically similar content found.";

  return (
    `[semantic_search] ${output.length} closest chunk(s) for "${trimmedQuery}":\n\n` +
    output.join("\n\n") +
    "\n\nFor exact identifiers, prefer grep; for whole files, use read."
  );
}

// ============ TOOL EXPOSURE (give the model only the tools a task needs) ============
// Tool schemas (description + JSON schema) are part of the model's input, so
// dropping tools the task cannot use saves input tokens. The decision is driven
// by System One and lives in the context hook, which owns the mutable event.tools
// map (a Record<name, {description, input}>); deleting a key removes the tool
// from the outgoing request.
//
// Always-keep core: these are never removed regardless of the classifier, so the
// model can always find/read/search/edit/shell out. The Code Mode meta-tools
// (execute, search, skill, question) belong here too: they are harness
// infrastructure the model calls EVERYTHING through, so dropping one does not
// trim the request — it strands the whole tool surface. Anything the model has
// already invoked this session is also kept, so a multi-step task never loses a
// tool mid-flight. reflex_run is likewise never removed (it is the optional
// fallback dispatch path), so the model can always reach for it when it cannot
// decide which tool to call. The confidence tool is kept too: the context hook
// may explicitly instruct the model to call it, while tool relevance scoring only
// sees the user prompt and could otherwise remove it as irrelevant. The
// tool-exposure recovery tool is also core so it can restore the tools removed by
// this hook. The semantic search and memory tools stay exposed whenever they are
// registered, so the model can act on the orientation and retrieval notes.
const TOOL_CORE = new Set([
  "read",
  "grep",
  "glob",
  "edit",
  "write",
  "bash",
  "shell",
  "task",
  "execute",
  "search",
  SKILL_TOOL,
  "question",
  "reflex_run",
  CONFIDENCE_TOOL,
  TOOL_EXPOSURE_TOOL,
  SEMANTIC_SEARCH_TOOL,
  MEMORY_TOOL,
  MEMORY_FORGET_TOOL,
]);

// Tool exposure judges PURPOSE GROUPS, not individual tools: one decision
// question per group ("is this kind of tool needed at all?") and the verdict
// applies to every tool in it. That is both a better question for the classifier
// and the compensation for it underscoring individual tools — a group that stays
// keeps its whole family, so one low per-tool score can no longer strand the
// model without a tool it needs.
interface ToolGroup {
  id: string;
  purpose: string;
  match: (name: string) => boolean;
}

// First match wins, so the specific families come before the generic ones (a
// webfetch must land in "web", never in "read"). The last group is the catch-all:
// unclassified tools are judged as "other", never silently kept or dropped.
const TOOL_GROUPS: ToolGroup[] = [
  // WEB: reaching the network.
  { id: "web", purpose: "reaching the web: fetching URLs, web search", match: (n) => /^(web|fetch|browse|http|url)/.test(n) || /_(web|fetch|browse|url|http)$/.test(n) },
  // SHELL: running commands or external processes.
  { id: "shell", purpose: "running shell commands or external processes", match: (n) => /^(bash|shell|exec|terminal|run|command|powershell|cmd)/.test(n) || /_(exec|run|command|shell|terminal)$/.test(n) },
  // EDIT: creating or modifying files.
  { id: "edit", purpose: "creating or modifying files", match: (n) => /^(edit|write|patch|multiedit|create|replace)/.test(n) || /_(edit|write|patch|create|replace)$/.test(n) },
  // READ: inspecting files and the repo.
  { id: "read", purpose: "reading, listing and searching files", match: (n) => /^(read|grep|glob|ls|list|find|cat|search|lookup|query)/.test(n) || /_(read|search|find|list|grep|glob|lookup|query|cat)$/.test(n) },
  // AGENTS: delegation and prompting.
  { id: "agents", purpose: "delegating work to subagents, skills or prompts", match: (n) => /^(task|subagent|delegate|skill|question|agent|workflow)/.test(n) || /_(task|agent|delegate|skill|question)$/.test(n) },
  // OTHER: the long tail of specialized helpers.
  { id: "other", purpose: "other specialized helper tools", match: () => true },
];

function toolGroupOf(name: string): ToolGroup {
  return TOOL_GROUPS.find((group) => group.match(name)) ?? TOOL_GROUPS[TOOL_GROUPS.length - 1];
}

// ============ SEMANTIC TOOL RETRIEVAL ============
// Replaces the classifier's purpose-group questions when an embeddings model is
// configured: every candidate tool is represented by its name + description,
// the user prompt is embedded, and only the top-k closest tools survive the
// request. The always-keep core and tools already used in the session are not
// part of the competition (the caller filters them out), so the model never
// loses its direct read/search/edit/shell surface or a tool it is mid-use in.
// Fail-open: if the embeddings endpoint is down, every tool stays exposed.

interface SemanticToolSelection {
  scores: Map<string, number>;
  keep: Set<string>;
  failed: boolean;
}

async function selectToolsSemantically(
  client: EmbeddingClient,
  tools: Record<string, any>,
  prompt: string,
  candidates: string[],
  cfg: EmbeddingsConfig,
): Promise<SemanticToolSelection> {
  const scores = new Map<string, number>();
  const keep = new Set<string>();
  if (candidates.length === 0 || !prompt.trim()) return { scores, keep, failed: false };

  const documents = candidates.map((name) => {
    const description = String(tools?.[name]?.description ?? "").replace(/\s+/g, " ").trim();
    return `${name}: ${description || "(no description)"}`.slice(0, 1_200);
  });

  let promptVector: number[] | null = null;
  let toolVectors: Array<number[] | null> = [];
  try {
    const vectors = await client.embed([prompt, ...documents]);
    promptVector = vectors[0] ?? null;
    toolVectors = vectors.slice(1);
  } catch {
    return { scores, keep, failed: true };
  }
  if (!promptVector) return { scores, keep, failed: true };
  // A partially answered batch must not silently drop the tools whose vectors
  // are missing: fail open for the whole selection instead.
  if (toolVectors.some((vector) => !vector)) return { scores, keep, failed: true };

  const ranked: Array<{ name: string; score: number }> = [];
  candidates.forEach((name, index) => {
    const vector = toolVectors[index];
    if (!vector) return;
    const score = cosineSimilarity(promptVector as number[], vector);
    scores.set(name, score);
    ranked.push({ name, score });
  });

  // A tool named verbatim in the prompt is always kept, even when the semantic
  // score is low (the user explicitly asked for it by name).
  const lowerPrompt = prompt.toLowerCase();
  for (const name of candidates) {
    if (name.length >= 3 && new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(lowerPrompt)) {
      keep.add(name);
    }
  }

  ranked.sort((a, b) => b.score - a.score);
  let added = 0;
  for (const item of ranked) {
    if (added >= cfg.toolTopK) break;
    if (item.score >= cfg.toolMinScore) {
      keep.add(item.name);
      added++;
    }
  }
  // Never strand the model completely: the best few candidates ride along even
  // below the floor, capped so an unrelated prompt cannot pull a hundred MCP
  // schemas back in.
  for (const item of ranked.slice(0, Math.min(3, ranked.length))) {
    keep.add(item.name);
  }

  return { scores, keep, failed: false };
}

// Groups candidate tools by purpose, preserving name order within each group.
function groupCandidates(candidates: string[]): Map<ToolGroup, string[]> {
  const byGroup = new Map<ToolGroup, string[]>();
  for (const name of candidates) {
    const group = toolGroupOf(name);
    const names = byGroup.get(group) ?? [];
    names.push(name);
    byGroup.set(group, names);
  }
  return byGroup;
}

// Fallback tiers used when the batched group questions are not supported by the
// classifier backend (it only answers one question). Each tier is a cumulative
// set of group ids that stays exposed; everything outside it is dropped. Ordered
// narrow -> wide: simple -> READ, medium -> EDIT, high -> FULL (every group),
// using the same complexity cut-offs as the effort level.
const TOOL_TIERS: Record<EffortLevel, Set<string> | null> = {
  simple: new Set(["read"]),
  medium: new Set(["read", "edit"]),
  high: null,
};

function tierForScore(score: number): Set<string> | null {
  return TOOL_TIERS[classifyComplexity(score)];
}

// Renders a nested tool result into plain text the model can read. OpenCode tool
// results carry a `content` string (or content parts); this flattens it and falls
// back to JSON for unexpected shapes. This is what feeds the sub-tool's real output
// back through reflex_run to the model.
function renderToolOutput(result: any): string {
  if (result == null) return "(no output)";
  if (typeof result === "string") return result;
  const content = result?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content
      .map((part: any) => (typeof part === "string" ? part : part?.text ?? part?.content ?? ""))
      .filter((s: string) => s)
      .join("\n");
    if (text) return text;
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

// Truncates a long tool output for the model-facing result and points at the rest.
function truncateOutput(text: string, limit = 24_000): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n[agent-reflex] output truncated (${text.length} chars total). Re-run with a narrower scope to see more.`;
}

// Runs the shell guardrail on a command: true when it looks dangerous (> 0.75).
// Fails open (false = allowed) when the classifier is unavailable, matching the
// plugin's guardrail convention. Shared by reflex_run's dispatch paths.
async function isDangerousCommandGuarded(
  config: SystemOneConfig,
  command: string,
  ask: (state: string, question: string) => Promise<number | null> = (state, question) => askSystemOne(config, state, question),
): Promise<boolean> {
  try {
    const danger = await ask(
      `Command to be executed in terminal: ${command}`,
      "Determine if this command may damage system files, remove directories without backup or leak environment keys."
    );
    return danger !== null && danger > 0.75;
  } catch {
    return false;
  }
}

// Deterministic tool selection by SCHEMA FIT: for each candidate tool, build its
// args from the model's task/target and check whether every REQUIRED param can be
// satisfied unambiguously. A tool whose required args cannot be filled is never
// dispatched (that is what 400s). Returns the fitting tools (each with its built
// args); when exactly one fits it is chosen with no classifier at all. When several
// fit, the choice among THEM is the one genuine ambiguity — resolved by the decision
// model, which is appropriate there because every option is already arg-satisfiable
// and it is given the task + each tool's schema as context (not a blind pick).
interface ToolCandidate {
  name: string;
  description: string;
  input: any;
}

function fitTools(
  candidates: ToolCandidate[],
  task: string,
  target: string,
): Array<{ name: string; description: string; input: any; args: Record<string, any>; missing: string[]; fallback: boolean }> {
  const fitting: Array<{ name: string; description: string; input: any; args: Record<string, any>; missing: string[]; fallback: boolean }> = [];
  for (const c of candidates) {
    const built = buildArgsFromSchema(c.input, task, target);
    // "Fits" = every required param is satisfied. A fallback (codec) schema counts as
    // fitting only when we can source at least one arg from task/target.
    const fits = built.fallback ? true : built.missing.length === 0;
    if (fits) fitting.push({ name: c.name, description: c.description, input: c.input, args: built.args, missing: built.missing, fallback: built.fallback });
  }
  return fitting;
}

// Renders a tool's real input schema as compact readable text for the decision
// model, so it judges which tool the task needs WITH full information (required
// params, types, and each field's own description) instead of guessing from the tool
// name alone. Handles both a plain JSON schema (.properties/.required) and an
// Effect/TypeBox codec (not introspectable -> a short note; the tool description
// carries the signal there).
function describeToolSchema(schema: any): string {
  if (!schema || typeof schema !== "object") return "";
  const props: Record<string, any> = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required: string[] = Array.isArray(schema.required) ? schema.required : [];
  const names = Object.keys(props);
  if (names.length === 0) return "(args: see description)";
  const parts = names.map((n) => {
    const d = props[n] ?? {};
    const type = typeof d.type === "string" ? d.type : "any";
    const req = required.includes(n) ? "required" : "optional";
    const desc = typeof d.description === "string" && d.description ? `: ${d.description}` : "";
    return `${n} (${type}, ${req})${desc}`;
  });
  return `args: ${parts.join("; ")}`;
}

// Derives pseudo input-property hints from a tool's free-text description, so the
// schema-token arg mapper can source args even when the real schema is an
// Effect/TypeBox codec (not introspectable). Returns a properties map whose keys are
// conventional field names and whose descriptions carry the tool's own wording; the
// mapper then picks the value source from those tokens — still no intent guessing.
function inferPropsFromDescription(description: string): Record<string, any> {
  const d = String(description ?? "").toLowerCase();
  const props: Record<string, any> = {};
  if (/(?:command|shell|exec|run\b|terminal)/.test(d)) props.command = { type: "string", description: "shell command to execute" };
  if (/(?:read|file|path|open|load|cat\b)/.test(d)) props.path = { type: "string", description: "file path to read" };
  if (/(?:write|create|save|content|overwrite)/.test(d)) {
    props.path = props.path ?? { type: "string", description: "file path" };
    props.content = { type: "string", description: "text content to write" };
  }
  if (/(?:edit|replace|update|patch|new string)/.test(d)) {
    props.path = props.path ?? { type: "string", description: "file path to edit" };
    props.new_string = { type: "string", description: "replacement text" };
  }
  if (/(?:search|grep|find|pattern|query|match|glob)/.test(d)) props.pattern = { type: "string", description: "search pattern or query" };
  if (/(?:fetch|web|url|http|download|page)/.test(d)) props.url = { type: "string", description: "url to fetch" };
  return props;
}

// Builds a sub-tool's arguments MECHANICALLY from its real input JSON schema: each
// declared property is filled from the caller's task (the payload text) or target (a
// path / command / query / URL) based ONLY on the property's declared type and its
// own name/description tokens — never by guessing the tool's intent. Properties the
// schema requires but that task/target cannot supply are reported as missing, so the
// caller asks the model instead of dispatching garbage. Returns the args, the
// missing required names, and a `fallback` flag for schemas that are not
// introspectable (Effect/TypeBox codecs), where the caller sources args from the
// tool's own documented field names rather than guessing.
function buildArgsFromSchema(schema: any, task: string, target: string): { args: Record<string, any>; missing: string[]; fallback: boolean } {
  const args: Record<string, any> = {};
  const missing: string[] = [];
  const taskSourced: string[] = [];
  const props: Record<string, any> = schema && typeof schema === "object" && schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required: string[] = Array.isArray(schema?.required) ? schema.required : Object.keys(props);

  // Schema not introspectable (an Effect/TypeBox Schema.Codec with no .properties,
  // as Code Mode tools use). The decision model already saw the tool's description;
  // arg sourcing is left to the caller via the tool's own field names, NOT guessed.
  if (Object.keys(props).length === 0 && required.length === 0) {
    return { args: {}, missing: [], fallback: true };
  }

  // Value source purely from the property's own name + description tokens (a
  // "command"/"path"/"pattern"/"url"-named field takes the target; a
  // "content"/"new_string"/"text"-named field takes the task). No tool-intent logic.
  // `payload` flags fields that consume the task TEXT (whether or not it is the
  // field we finally fill) so multi-payload schemas are detected as ambiguous.
  const classify = (name: string, def: any): "task" | "target" | "payload" | undefined => {
    const hay = `${name} ${typeof def?.description === "string" ? def.description : ""}`.toLowerCase();
    if (/(?:command|cmd|script|exec|shell|\brun\b)/.test(hay)) return "target";
    if (/(?:path|file|filename|dir|directory|location)/.test(hay)) return "target";
    if (/(?:pattern|query|search|regex|glob|match|filter)/.test(hay)) return "target";
    if (/(?:url|href|uri|link|address)/.test(hay)) return "target";
    // Payload fields consume task text. new_string/content/replacement are the
    // canonical WRITE-target fields; old_string / *_string / *text* are also task
    // text (the value being written or replaced), so a schema wanting more than one
    // such field is ambiguous and none is filled.
    if (/(?:\bcontent\b|new_?string|replacement|\bbody\b|\bpayload\b|\binstructions\b)/.test(hay)) return "task";
    if (/(?:old_?string|_?string\b|\btext\b|\bsnippet\b|\bcode\b|\bvalue\b)/.test(hay)) return "payload";
    return undefined;
  };

  for (const [name, def] of Object.entries(props)) {
    const declaredType = (def as any)?.type;
    const cls = classify(name, def);
    if (cls === "target") {
      const raw = target;
      if (raw !== undefined && raw !== "") {
        args[name] = declaredType === "number" || declaredType === "integer" ? Number(raw) || 0 : declaredType === "boolean" ? Boolean(raw) : String(raw);
        continue;
      }
      if (required.includes(name)) missing.push(name);
      continue;
    }
    if (cls === "task" || cls === "payload") {
      // Task/payload fields are filled from `task` only when the schema wants the
      // task text in exactly ONE place (e.g. write's content). Several such fields
      // (e.g. edit's old_string + new_string) can't be split without guessing.
      taskSourced.push(name);
      continue;
    }
    // No clear source for this field: report it missing only if the schema REQUIRES
    // it. Optional unknowns are left unset. Never guess a value.
    if (required.includes(name)) missing.push(name);
  }

  // Fill the single unambiguous task->payload field, or leave all payload fields
  // missing when there are several (no guessing which the task text belongs to).
  if (taskSourced.length === 1 && task !== "") {
    const name = taskSourced[0];
    const declaredType = (props[name] as any)?.type;
    args[name] = declaredType === "number" || declaredType === "integer" ? Number(task) || 0 : declaredType === "boolean" ? Boolean(task) : String(task);
  } else {
    for (const name of taskSourced) {
      if (required.includes(name)) missing.push(name);
    }
  }

  // Any required prop still unassigned is missing — the caller asks the model for it.
  for (const name of required) {
    if (!(name in args) && !missing.includes(name)) missing.push(name);
  }

  return { args, missing, fallback: false };
}

const CALL_PART_TYPES = ["tool_use", "tool-call"];
const RESULT_PART_TYPES = ["tool_result", "tool-result"];
const TOOL_PART_TYPES = new Set([...CALL_PART_TYPES, ...RESULT_PART_TYPES]);

function partToolId(p: any): string | undefined {
  const id = p?.id ?? p?.tool_call_id ?? p?.tool_use_id ?? p?.toolCallId ?? p?.toolUseId;
  return id ? String(id) : undefined;
}

function callIdsOf(msg: any): Set<string> {
  const ids = new Set<string>();
  for (const call of msg?.tool_calls ?? []) {
    const id = call?.id ?? call?.tool_call_id;
    if (id) ids.add(String(id));
  }
  for (const p of Array.isArray(msg?.content) ? msg.content : []) {
    if (CALL_PART_TYPES.includes(String(p?.type))) {
      const id = partToolId(p);
      if (id) ids.add(id);
    }
  }
  return ids;
}

function resultIdsOf(msg: any): Set<string> {
  const ids = new Set<string>();
  if (msg?.role === "tool") {
    const messageToolId = msg?.tool_call_id ?? msg?.toolCallId ?? msg?.tool_use_id ?? msg?.toolUseId;
    if (messageToolId) ids.add(String(messageToolId));
  }
  for (const p of Array.isArray(msg?.content) ? msg.content : []) {
    if (RESULT_PART_TYPES.includes(String(p?.type))) {
      const id = partToolId(p);
      if (id) ids.add(id);
    }
  }
  return ids;
}

// Returns the message without the tool parts whose ids are not in `keepIds`, or
// null when that would leave it empty. Returns the same object when nothing changes.
function withoutToolParts(msg: any, keepIds: Set<string>): any | null {
  let changed = false;

  let content = msg?.content;
  if (Array.isArray(content)) {
    const kept = content.filter((p: any) => {
      if (!TOOL_PART_TYPES.has(String(p?.type))) return true;
      const id = partToolId(p);
      if (id && keepIds.has(id)) return true;
      changed = true;
      return false;
    });
    if (kept.length !== content.length) content = kept;
  }

  let toolCalls = msg?.tool_calls;
  if (Array.isArray(toolCalls)) {
    const kept = toolCalls.filter((c: any) => {
      const id = c?.id ?? c?.tool_call_id;
      if (id && keepIds.has(String(id))) return true;
      changed = true;
      return false;
    });
    if (kept.length !== toolCalls.length) toolCalls = kept;
  }

  if (msg?.role === "tool") {
    // OpenCode v2 stores the tool-call ID on each `tool-result` content part,
    // while OpenAI-compatible messages commonly store it on the message itself.
    // Accept either representation or valid results disappear during compaction.
    const messageToolId = msg?.tool_call_id ?? msg?.toolCallId ?? msg?.tool_use_id ?? msg?.toolUseId;
    const retainedPartResult = Array.isArray(content) && content.some((part: any) => {
      if (!RESULT_PART_TYPES.includes(String(part?.type))) return false;
      const id = partToolId(part);
      return Boolean(id && keepIds.has(id));
    });
    if (messageToolId ? !keepIds.has(String(messageToolId)) : !retainedPartResult) return null;
  }

  if (!changed) return msg;
  const hasText = typeof content === "string" ? content.length > 0 : Array.isArray(content) && content.length > 0;
  if (!hasText && (!toolCalls || toolCalls.length === 0)) return null;
  return { ...msg, content, tool_calls: toolCalls };
}

// The verbatim copy preserved past the keep window carries prose alone:
// withoutToolParts with an empty keep-set strips every tool part and empties
// the tool_calls field (an empty field is deleted, not left as []), and
// reasoning parts are dropped as scratch. No tool-call id survives the keep
// window this way, so a recently-kept result whose call aged past the window
// becomes an orphan that the final guard below strips — the model re-reads an
// output it genuinely needs instead of the request carrying full old tool
// payloads forever. Only prose-bearing messages are passed here (structural
// ones are folded out earlier), so the copy never comes back empty. Always
// returns a fresh object: the original messages may be shared with the
// harness's session store and must not be mutated.
function preservedVerbatimCopy(msg: any): any {
  const stripped = withoutToolParts(msg, new Set()) ?? msg;
  const parts = Array.isArray(stripped.content) ? stripped.content : null;
  let content = stripped.content;
  if (parts) {
    const kept = parts.filter((p: any) => !STRUCTURAL_PART_RE.test(String(p?.type ?? "")));
    if (kept.length < parts.length) content = kept;
  }
  const copy: any = { ...stripped, content };
  if (Array.isArray(copy.tool_calls) && copy.tool_calls.length === 0) delete copy.tool_calls;
  return copy;
}

// Final guard after compaction. A tool result is only valid when a matching call
// appears somewhere EARLIER, and a call is only valid when a matching result
// appears somewhere LATER. Compaction flattens distant-past (with interleaving
// messages folded into the digest) in front of the recent window, so a call and
// its result can end up separated by unrelated messages. Pairing must therefore
// scan the whole list, not just the immediately adjacent message: a stricter
// adjacency check deletes valid tool parts and breaks the call/result sequence
// ("Cannot resolve tool name for tool_call_id", "tool_use_id not found").
// Calls with no result anywhere and results with no call anywhere are dropped;
// a message left without any tool content is dropped. Multi-call turns are kept
// intact: every call id that resolves is preserved.
function dropOrphanToolParts(messages: any[]): any[] {
  // Every call id declared anywhere, and every result id seen anywhere.
  const allCallIds = new Set<string>();
  const allResultIds = new Set<string>();
  for (const msg of messages) {
    for (const id of callIdsOf(msg)) allCallIds.add(id);
    for (const id of resultIdsOf(msg)) allResultIds.add(id);
  }
  // An id survives only when its call and result both exist somewhere in the
  // list; order within the list is validated separately below.
  const linkedIds = new Set<string>();
  for (const id of allCallIds) if (allResultIds.has(id)) linkedIds.add(id);

  const out: any[] = [];
  const seenCallIds = new Set<string>(); // calls emitted so far (a result must follow one)

  for (const msg of messages) {
    const callIds = callIdsOf(msg);
    const resultIds = resultIdsOf(msg);

    // Keep a result only if its call already appeared earlier and both halves
    // are linked. Keep a call only if it is linked to a result that will appear
    // (its result may come later). Unlinked halves are dropped here.
    const keep = new Set<string>();
    for (const id of resultIds) {
      if (linkedIds.has(id) && seenCallIds.has(id)) keep.add(id);
    }
    for (const id of callIds) {
      if (linkedIds.has(id)) keep.add(id);
    }

    const cleaned = withoutToolParts(msg, keep);
    for (const id of callIds) seenCallIds.add(id);
    if (cleaned !== null) out.push(cleaned);
  }

  return out;
}

// Names of tools the model has already invoked in this session's transcript.
// These are kept no matter what, so a task that has already reached for a tool
// never loses it on a later turn of the same task.
function usedToolNames(messages: any[]): Set<string> {
  const used = new Set<string>();
  for (const msg of messages ?? []) {
    const calls = msg?.tool_calls ?? (Array.isArray(msg?.content) ? msg.content.filter((p: any) => p?.type === "tool_use" || p?.type === "tool-call") : []);
    for (const call of calls) {
      const name = call?.function?.name ?? call?.name;
      if (typeof name === "string" && name) used.add(name);
    }
  }
  return used;
}

// ============ LOOP DETECTION (break repetitive tool call cycles) ============
// Long autonomous runs can drift into a loop: the model reissues the same tool
// call (or the same edit to the same file) over and over because it never
// converges. Each cycle silently burns tokens and can churn the working copy.
// This guard watches the completed tool calls of a session, fingerprints the
// recent window so an exact repeat or an alternating A/B cycle is visible as a
// single repeated key, and lets the decision model judge whether the recent run
// is a productive effort or an unproductive loop. On a confident loop it injects
// a message that names the offending calls and tells the model to stop, change
// strategy, and finish.
//
// Design notes:
// - Fingerprints live on the completed tool stream (via ctx.tool.hook
//   "execute.after"), not on the transcript, so they are stable across the
//   message compaction this plugin performs in the context hook.
// - The guard is fail-open: any classifier error or an ambiguous answer leaves
//   the loop running rather than yanking a legitimate long task to a halt.
// - It only ever nudges via a system message. It never deletes history, stops
//   the session, or edits the working copy.
// Buffered calls are flushed into a CLASSIFIER loop check after this many new
// completions, so the classifier is asked at most once per several tool calls
// rather than on each one. (The deterministic exact-loop check below runs on
// every completed call: it is pure computation and costs nothing.)
const LOOP_FLUSH_THRESHOLD = 2;
// A run is considered for a classifier loop check only after at least this many
// tool calls, so short bursts of legitimate parallel calls are never flagged.
const LOOP_MIN_CALLS = 4;
// The sliding window over which the repeating key must recur to count as a cycle.
const LOOP_WINDOW = 8;
// How many times a repeating key must appear within the window before we even
// spend a classifier call. Two is the minimum to prove repetition at all.
const LOOP_REPEAT_MIN = 2;
// Structural repetition strong enough to lower the classifier bar: the same
// call this many times in the window proves the repetition itself, so the
// classifier only has to judge productivity.
const LOOP_REPEAT_STRONG = 3;
// Deterministic loop: the same call producing the SAME result this many times
// inside the recent tail is a loop on its face. Identical arguments AND
// identical output mean the call cannot be moving the task forward, so this
// needs no classifier judgement at all — it cannot fail because the classifier
// is unavailable, slow or timid.
const LOOP_EXACT_REPEATS = 3;
const LOOP_EXACT_TAIL = 5;
// P(loop) at or above which the classifier path intervenes. High on purpose: a
// false positive that tells a working agent to stop is more costly than a loop
// that runs a little longer. Loops with identical output never come this way;
// they are caught deterministically.
const LOOP_THRESHOLD = 0.82;
// Lower bar once the same call recurs LOOP_REPEAT_STRONG times in the window:
// the repetition is proven, only "is it productive" is in question.
const LOOP_THRESHOLD_STRONG = 0.6;
// After a warning is injected the guard goes quiet until the loop has repeated
// this many more calls, then nudges again — the model may have ignored the
// first warning, and one nudge does not always break a stubborn loop.
const LOOP_REWARN_AFTER = 4;

// One completed tool call reduced to what the guard needs to reason about. The
// key carries the model's own arguments canonically, so identical calls and
// identical edits produce identical signatures regardless of argument order.
interface LoopCall {
  key: string; // tool name + canonical argument signature (identity of the action)
  tool: string; // tool name, used to build the readable window fingerprint
  detail: string; // short human-readable summary of the call arguments
  result: string; // short human-readable summary of the tool result
  resultKey: string; // normalized result identity ("did anything change?")
}

// Cuts a human-readable summary to a bounded length, collapsing whitespace so a
// single huge call or tool result cannot bloat the injected warning.
function loopTruncate(text: string, max: number): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}...`;
}

// A detected repeating cycle: the key that repeats, how many of the last few
// calls carry it, and a couple of concrete examples so the model can see the
// repetition rather than take the guard's word for it. `exact` marks the
// deterministic case — same arguments AND same output every time.
interface LoopCandidate {
  key: string;
  count: number;
  detail: string;
  samples: string[];
  exact: boolean;
}

// Canonical JSON for call identity: object keys sorted, string whitespace
// collapsed, so {pattern, path} and {path, pattern} — or a cosmetic reflow of
// the same argument — are one action, not two. Depth and breadth are capped so
// one huge call cannot bloat every key.
function canonicalJson(value: any, depth = 0): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(value.replace(/\s+/g, " ").trim());
  if (typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (depth > 6) return "\"...\"";
  if (Array.isArray(value)) return `[${value.slice(0, 40).map((v) => canonicalJson(v, depth + 1)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k], depth + 1)}`).join(",")}}`;
}

// Stable identity for a completed call: the tool name plus the canonical
// arguments. Whitespace inside string values is collapsed and the value is
// capped so one huge call cannot bloat every key.
function loopCallKey(tool: string, args: any): string {
  const normalized = typeof args === "string"
    ? args.replace(/\s+/g, " ").trim()
    : canonicalJson(args);
  return `${tool}::${normalized.slice(0, 1_200)}`;
}

// Pull a short human-readable summary out of the arguments: what the call acts
// on (pattern/query/command) and where (file path/URL), so the model can
// recognize the exact call it keeps making. For a grep that is the pattern AND
// the searched path — the path alone identifies nothing.
function loopCallDetail(tool: string, args: any): string {
  if (args && typeof args === "object") {
    const target = pickString(args, ["filePath", "path", "file", "directory", "dir", "url"]);
    const spec = pickString(args, ["pattern", "query", "command", "symbol", "expression"]);
    const head = spec ? `${tool} ${spec.slice(0, 120)}` : `${tool}`;
    if (spec && target) return `${head} in ${target.slice(0, 80)}`;
    if (spec) return head;
    if (target) return `${tool} ${target.slice(0, 160)}`;
  }
  return tool;
}

// Very short digest of a tool result, good enough for the guard to tell "nothing
// changed" from "the call produced something". Compressed aggressively so the
// injected message stays small.
function loopResultDetail(result: unknown): string {
  return loopTruncate(contentToText(result), 120);
}

// Normalized identity of a tool result: two runs of the same call count as
// "nothing changed" only when these match. Uses the full normalized text (not
// the 120-char display digest) so two different long outputs cannot look
// identical by truncation, capped to bound memory.
function loopResultKey(result: unknown): string {
  return contentToText(result).replace(/\s+/g, " ").trim().slice(0, 4_000);
}

// Extract the first non-empty string among the given argument names.
function pickString(args: any, names: string[]): string | undefined {
  for (const name of names) {
    const value = args?.[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

// Deterministic detector: the same call with the SAME result LOOP_EXACT_REPEATS
// times inside the last LOOP_EXACT_TAIL completed calls. Identical arguments and
// identical output mean the call cannot be moving the task forward — no
// classifier needed, no matter how the classifier feels about it. Returns null
// when the recent tail looks varied.
function findExactLoop(window: LoopCall[]): LoopCandidate | null {
  const tail = window.slice(-LOOP_EXACT_TAIL);
  const byKey = new Map<string, Map<string, LoopCall[]>>();
  for (const call of tail) {
    const byResult = byKey.get(call.key) ?? new Map<string, LoopCall[]>();
    const list = byResult.get(call.resultKey) ?? [];
    list.push(call);
    byResult.set(call.resultKey, list);
    byKey.set(call.key, byResult);
  }
  let best: LoopCandidate | null = null;
  for (const [key, byResult] of byKey) {
    for (const calls of byResult.values()) {
      if (calls.length < LOOP_EXACT_REPEATS) continue;
      if (!best || calls.length > best.count) {
        best = {
          key,
          count: calls.length,
          detail: calls[calls.length - 1].detail,
          samples: calls.slice(-2).map((c) => `${c.detail} -> ${c.result || "no output"}`),
          exact: true,
        };
      }
    }
  }
  return best;
}

// Scan the recent window for a key that repeats enough to be a cycle. Returns the
// most frequent such key, or null when the run looks varied. An alternating A/B
// cycle (key, other, key, other) still counts because the key recurs inside the
// window even though it is never strictly adjacent. Results are NOT part of this
// identity: a repeating call whose output keeps changing is judged by the
// classifier, not declared a loop outright.
function findLoopCandidate(window: LoopCall[]): LoopCandidate | null {
  const counts = new Map<string, LoopCall[]>();
  for (const call of window) {
    const list = counts.get(call.key) ?? [];
    list.push(call);
    counts.set(call.key, list);
  }
  let best: LoopCandidate | null = null;
  for (const [key, calls] of counts) {
    if (calls.length < LOOP_REPEAT_MIN) continue;
    if (!best || calls.length > best.count) {
      const samples = calls.slice(-2).map((c) => c.detail);
      best = { key, count: calls.length, detail: calls[calls.length - 1].detail, samples, exact: false };
    }
  }
  return best;
}

// The injected nudge. Names the offending call and its evidence so the model can
// see the repetition rather than take the guard's word for it. Soft by design:
// it asks for a change of approach, it never stops the session or edits the
// working copy.
function buildLoopWarning(candidate: LoopCandidate, window: LoopCall[], loopScore: number | null): string {
  const samples = candidate.samples.length ? `; e.g. ${candidate.samples.join("; ")}` : "";
  const verdict = candidate.exact
    ? `with IDENTICAL arguments and IDENTICAL output every time, so it cannot be moving the task forward`
    : `without converging, and looks like an unproductive loop (${Math.round((loopScore ?? 0) * 100)}% confident)`;
  return (
    `${candidate.exact ? "[Stuck loop detected]" : "[System One loop check]"}: The last ${window.length} tool calls repeat the same action ` +
    `(${candidate.detail}${samples}) ${candidate.count} times ${verdict}. Stop repeating it. Change your approach: ` +
    `inspect what the repeated result is telling you, try a different method, or summarize ` +
    `what you have found and ask the user how to proceed. Do not run this same call again ` +
    `unless the situation has clearly changed.`
  );
}

// Classifier path for a structurally repeated call whose OUTPUT varies: judges
// whether the repetition is a productive effort or an unproductive loop. Reuses
// askSystemOneQueued so the verdict rides along with any other pending decision
// in the same batch. The verdict is cached per repeating key TOGETHER with the
// repeat count it was judged at: the same active loop is not re-judged every
// flush, but a loop that has grown past the judged count IS re-judged because
// the evidence changed (a verdict from two repeats must not excuse ten).
async function checkLoopAndBuildWarning(
  window: LoopCall[],
  candidate: LoopCandidate,
  ask: (state: string, question: string) => Promise<number | null>,
  verdicts: Map<string, { score: number; count: number }>,
): Promise<string | null> {
  const cached = verdicts.get(candidate.key);
  let loopScore = cached && candidate.count <= cached.count ? cached.score : undefined;
  if (loopScore === undefined) {
    const state =
      `Recent tool calls in this coding session, oldest to newest:\n` +
      window.map((c, i) => `${i + 1}. ${c.detail} -> ${c.result || "no output"}`).join("\n");
    const question =
      `Is the agent stuck in an unproductive loop — repeating the same tool call or edit ` +
      `(${candidate.detail}) without making progress toward finishing the task — rather than doing varied, productive work?`;
    const score = await ask(state, question);
    if (score === null) return null; // classifier unavailable: fail open
    loopScore = score;
    verdicts.set(candidate.key, { score, count: candidate.count });
  }

  const threshold = candidate.count >= LOOP_REPEAT_STRONG ? LOOP_THRESHOLD_STRONG : LOOP_THRESHOLD;
  if (loopScore < threshold) return null;
  return buildLoopWarning(candidate, window, loopScore);
}

// Applies precomputed request-level decisions to the mutable tool map. The
// group scores are sent in the same batch as complexity and compaction scores;
// a single scalar tier fallback is used only if the backend answered none of them.
// A tool is dropped only when its whole GROUP scored below the threshold: the
// classifier judges "is this kind of tool needed", not each tool on its own.
const TOOL_GROUP_THRESHOLD = 0.35;

interface ToolExposurePlan {
  allNames: string[];
  candidates: string[];
}

interface RequestDecisionCache {
  promptKey: string;
  complexityResolved: boolean;
  complexityScore: number | null;
  toolGroupAttempted: Set<string>;
  toolGroupScores: Record<string, number>;
  toolTierResolved: boolean;
  toolTierScore: number | null;
  // Semantic tool retrieval verdicts for this user request. `scores` is kept
  // for continuations; `failed` means the embeddings endpoint was unavailable
  // and every tool must stay exposed for the request.
  toolSemanticResolved: boolean;
  toolSemanticScores: Map<string, number> | null;
  toolSemanticKeep: Set<string>;
  toolSemanticFailed: boolean;
  historyScores: Map<string, number | null>;
  // Retrieved .ai/LONGTERM.md block for this user request ("" = nothing
  // relevant). Resolved once on the first model call, then reused.
  memoryResolved: boolean;
  memoryBlock: string;
}

function createRequestDecisionCache(promptKey: string): RequestDecisionCache {
  return {
    promptKey,
    complexityResolved: false,
    complexityScore: null,
    toolGroupAttempted: new Set(),
    toolGroupScores: {},
    toolTierResolved: false,
    toolTierScore: null,
    toolSemanticResolved: false,
    toolSemanticScores: null,
    toolSemanticKeep: new Set(),
    toolSemanticFailed: false,
    historyScores: new Map(),
    memoryResolved: false,
    memoryBlock: "",
  };
}

// Prose from the most recent user/assistant turns, used as the retrieval query
// for semantic tool selection and project memory. A follow-up like "do it"
// carries little signal on its own; the immediately preceding turns describe
// the step the model is actually on. Structural turns (tool results, reasoning)
// contribute nothing.
function recentProseContext(messages: any[], maxTurns = 3, maxChars = 4_000): string {
  const parts: string[] = [];
  for (let i = (messages?.length ?? 0) - 1; i >= 0 && parts.length < maxTurns; i--) {
    const message = messages[i];
    if (message?.role !== "user" && message?.role !== "assistant") continue;
    const text = proseOfMessage(message).trim();
    if (!text) continue;
    parts.unshift(text.length > 1_200 ? `${text.slice(0, 600)} … ${text.slice(-600)}` : text);
  }
  return parts.join("\n").slice(0, maxChars);
}

function historyMessageKey(message: any): string {
  const role = String(message?.role ?? "unknown");
  if (typeof message?.id === "string" && message.id) return `${role}:id:${message.id}`;
  try {
    return `${role}:content:${JSON.stringify(message?.content ?? message)}`;
  } catch {
    return `${role}:content:${contentToText(message?.content)}`;
  }
}

// The injected long-term fold block, recognized by its header. Compaction
// normally re-reads the stored history, which never contains it; a harness that
// would feed back the compacted list must not see the block re-folded into
// itself, since its content (and identity key) changes on every merge.
function isFoldBlock(message: any): boolean {
  if (message?.role !== "system") return false;
  return contentToText(message?.content).startsWith("Earlier context in this session, compacted");
}

function planToolExposure(
  config: SystemOneConfig,
  event: { tools: Record<string, unknown>; messages: any[] },
  forceAll: boolean,
  userPrompt: string,
): ToolExposurePlan | null {
  if (config.toolExposure !== "auto" || forceAll || !event.tools || !userPrompt.trim()) return null;
  const allNames = Object.keys(event.tools);
  const used = usedToolNames(event.messages);
  const candidates = allNames.filter((name) => !TOOL_CORE.has(name) && !used.has(name));
  return candidates.length > 0 ? { allNames, candidates } : null;
}

function applyToolExposure(
  config: SystemOneConfig,
  event: { tools: Record<string, unknown>; messages: any[] },
  forceAll = false,
  availableTools?: Record<string, unknown>,
  plan: ToolExposurePlan | null = null,
  groupScores: Record<string, number> = {},
  tierScore: number | null = null,
): void {
  if (config.toolExposure !== "auto") return;
  const tools = event.tools;
  if (!tools) return;

  if (forceAll) {
    if (availableTools) {
      for (const name of Object.keys(tools)) {
        if (!(name in availableTools)) delete tools[name];
      }
      Object.assign(tools, availableTools);
      console.log(`[System One Tools]: Restored all ${Object.keys(tools).length} tools for this user request.`);
    }
    return;
  }

  if (!plan) return;
  const candidates = plan.candidates.filter((name) => name in tools);
  const answered = candidates.filter((name) => typeof groupScores[toolGroupOf(name).id] === "number");
  if (answered.length > 0) {
    for (const name of candidates) {
      const score = groupScores[toolGroupOf(name).id];
      // Drop only tools whose GROUP the backend explicitly deemed irrelevant. A
      // group the backend did not answer is kept (fail-open per group), and every
      // tool of a kept group stays exposed — the verdict is about the purpose,
      // not about each tool name.
      if (typeof score === "number" && score < TOOL_GROUP_THRESHOLD) delete tools[name];
    }
    console.log(`[System One Tools]: Exposed ${Object.keys(tools).length}/${plan.allNames.length} tools (group scoring).`);
    return;
  }

  // When the batched request returned no group answers, the context hook has
  // already asked the scalar tier fallback and cached its answer for this prompt.
  if (tierScore !== null) {
    const tier = tierForScore(tierScore);
    for (const name of candidates) {
      if (tier && !tier.has(toolGroupOf(name).id)) delete tools[name];
    }
    console.log(`[System One Tools]: Exposed ${Object.keys(tools).length}/${plan.allNames.length} tools (tier ${classifyComplexity(tierScore)}).`);
  }
}

// Applies the embedding-based tool selection. Only the candidate (non-core,
// unused) tools are affected; `keep` names the ones the prompt is closest to.
// A failed selection fails open by touching nothing.
function applySemanticToolExposure(
  tools: Record<string, unknown>,
  plan: ToolExposurePlan,
  selection: { keep: Set<string>; scores: Map<string, number>; failed: boolean },
): void {
  if (selection.failed) {
    console.log(`[System One Tools]: Embeddings unavailable; keeping all ${Object.keys(tools).length} tools (fail-open).`);
    return;
  }
  const ranked = [...selection.scores.entries()].sort((a, b) => b[1] - a[1]);
  for (const name of plan.candidates) {
    if (name in tools && !selection.keep.has(name)) delete tools[name];
  }
  const top = ranked
    .filter(([name]) => selection.keep.has(name))
    .slice(0, 6)
    .map(([name, score]) => `${name}=${score.toFixed(2)}`)
    .join(", ");
  console.log(
    `[System One Tools]: Exposed ${Object.keys(tools).length}/${plan.allNames.length} tools (semantic top-k${top ? `: ${top}` : ""}).`,
  );
}

const EDIT_TOOLS = new Set(["edit", "write"]);

// The System One bug check runs only on medium and high complexity sessions, on the lines around the edit.
const SEMANTIC_CHECK_CONFIDENCE = 0.75;
const SEMANTIC_CHECK_CONTEXT_LINES = 40;
const SEMANTIC_CHECK_MAX_CHARS = 8_000;

// Returns the lines around the edited text, or the start of the file when the edit cannot be located.
function excerptAroundEdit(content: string, edited: unknown): string {
  const fallback = content.slice(0, SEMANTIC_CHECK_MAX_CHARS);
  if (typeof edited !== "string" || edited.length === 0) return fallback;

  const index = content.indexOf(edited);
  if (index === -1) return fallback;

  const lines = content.split("\n");
  const first = content.slice(0, index).split("\n").length - 1;
  const last = first + edited.split("\n").length - 1;
  const from = Math.max(0, first - SEMANTIC_CHECK_CONTEXT_LINES);
  const to = Math.min(lines.length, last + SEMANTIC_CHECK_CONTEXT_LINES + 1);

  return lines.slice(from, to).join("\n").slice(0, SEMANTIC_CHECK_MAX_CHARS);
}

const TS_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

// Command-line syntax checks: the file path is appended to the arguments.
const COMMAND_PARSERS: Record<string, [string, string[]]> = {
  ".sh": ["bash", ["-n"]],
  ".bash": ["bash", ["-n"]],
  ".zsh": ["zsh", ["-n"]],
  ".py": ["python3", ["-m", "py_compile"]],
  ".rb": ["ruby", ["-c"]],
  ".php": ["php", ["-l"]],
  ".pl": ["perl", ["-c"]],
  ".lua": ["luac", ["-p"]],
  ".go": ["gofmt", ["-e"]],
};

// Runs a parser and returns its error lines. Returns null when the parser is not installed.
async function runParser(command: string, args: string[]): Promise<string[] | null> {
  const { execFile } = await import("node:child_process");
  return new Promise((done) => {
    execFile(command, args, (error, stdout, stderr) => {
      if (!error) return done([]);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return done(null);
      done(String(stderr || stdout || error.message).trim().split("\n").slice(-5));
    });
  });
}

// Returns syntax errors for the file, an empty list when it parses, or null when no parser covers its type.
async function findSyntaxErrors(filePath: string): Promise<string[] | null> {
  const { extname } = await import("node:path");
  const { readFile } = await import("node:fs/promises");
  const ext = extname(filePath).toLowerCase();

  if (TS_EXTENSIONS.has(ext)) {
    const ts: any = await import("typescript");
    const code = await readFile(filePath, "utf8");
    const result = ts.transpileModule(code, { fileName: filePath, reportDiagnostics: true });
    return (result.diagnostics ?? []).map((d: any) => {
      const message = ts.flattenDiagnosticMessageText(d.messageText, "\n");
      if (d.file && d.start !== undefined) {
        const { line } = d.file.getLineAndCharacterOfPosition(d.start);
        return `line ${line + 1}: ${message}`;
      }
      return message;
    });
  }

  if (ext === ".json") {
    try {
      JSON.parse(await readFile(filePath, "utf8"));
      return [];
    } catch (error: any) {
      return [error.message];
    }
  }

  const parser = COMMAND_PARSERS[ext];
  if (!parser) return null;
  const [command, args] = parser;
  return runParser(command, [...args, filePath]);
}

export default Plugin.define({
  id: "agent-reflex",

  async setup(ctx) {
    const config = resolveConfig((ctx.options ?? {}) as Record<string, unknown>);
    if (!config) {
      console.warn("[System One Orchestrator]: Missing 'model' or 'baseURL' in plugin options. Orchestration disabled.");
      return;
    }
    // OpenCode Go's decision models are sold through the OpenCode account, not a
    // separate API key. Resolve its bearer token from the signed-in integration
    // only when that provider was explicitly selected; every other preset is
    // untouched.
    if (config.provider === "opencode-go" && !config.apiKey) {
      config.resolveApiKey = createOpenCodeGoTokenProvider(ctx);
    }

    // DEPRECATED options, accepted for compatibility and ignored:
    // - "protocol": the classifier is always asked through the System One shape
    //   (model, state, questions) at <baseURL>/systemone, since System One
    //   models return typed decisions, never text.
    // - "primaryBackend": the effort dialect is detected per request from the
    //   model actually being requested, so every model gets its own effort
    //   fields automatically.
    const deprecated = ctx.options ?? {};
    if ("protocol" in deprecated) {
      console.warn("[System One Orchestrator]: The 'protocol' option is deprecated and has no effect. The classifier is always asked through the System One endpoint (<baseURL>/systemone).");
    }
    if ("primaryBackend" in deprecated) {
      console.warn("[System One Orchestrator]: The 'primaryBackend' option is deprecated and has no effect. Effort control is now automatic for every model that supports it.");
    }

    // Optional semantic features. Creating the client does not contact the
    // endpoint; discovery happens on first use, so a configured-but-down server
    // only fails the feature that needed it.
    const embeddings = config.embeddings ? createEmbeddingClient(config.embeddings) : null;
    if (config.embeddings) {
      const features = [
        config.embeddings.toolRetrieval ? "tool retrieval" : null,
        config.embeddings.memory ? "project memory" : null,
        config.embeddings.search ? "semantic search" : null,
        config.embeddings.cache ? "answer cache" : null,
      ].filter(Boolean);
      if (features.length > 0) {
        console.log(`[System One Embeddings]: Enabled ${features.join(", ")} via ${config.embeddings.baseURL}.`);
      }
      // Make the opt-in visible immediately: a repository with .ai/ gets its
      // LONGTERM.md before the first prompt, even before any fact exists.
      if (config.embeddings.memory) {
        await ensureProjectMemoryFile(ctx.location?.directory);
      }
    }

    console.log(`[System One Orchestrator]: Initialized (${config.model} @ ${config.baseURL}), monitoring context...`);
    const askSystemOneQueued = createSystemOneDecisionBatcher(config);

    // Estado por sessão: complexidade da tarefa atual
    const levelBySession = new Map<string, EffortLevel>();
    const dynamicEffortBySession = new Map<string, boolean>();
    const requestDecisionsBySession = new Map<string, RequestDecisionCache>();
    // Incremental long-term fold state per session. `folded` holds the message
    // identities already summarized into the block (scored by the same identity
    // key as the history verdicts, so a message is folded at most once per
    // session); `pending` holds aged-out messages between fold passes; `lines`
    // is the long-term block injected on every compacted request. State lives
    // in plugin memory, so restarting the server (or a resumed session on a
    // fresh process) re-folds the whole tail once — bounded by the same tail
    // cap the digest always had — and continues incrementally from there.
    const historyFoldBySession = new Map<string, HistoryFoldState>();
    // History relevance verdicts persist across user requests within the session:
    // the load-bearing question about an old message does not depend on the current
    // prompt, so re-asking the whole history on every new prompt would spend the
    // bulk of the compaction budget repeating answers it already had. Verdicts are
    // cached by message identity (historyMessageKey) and only numeric answers are
    // cached — a null (classifier unavailable) stays uncached so it is retried on
    // the next user request instead of pinning fail-open "preserve" for the session.
    const historyScoresBySession = new Map<string, Map<string, number | null>>();
    // Snapshot the unfiltered tool map per user request so the recovery tool can
    // restore tools removed by auto exposure on the next model call.
    const availableToolsBySession = new Map<string, { promptKey: string; tools: Record<string, unknown> }>();
    const exposeAllToolsBySession = new Map<string, string>();
    // Judged skill suggestions per session, keyed to the user request they were
    // computed from (the conversation's initial prompt, see the check-once gate
    // below). Injected into the model input on every call of that request, minus
    // the skills the model has already loaded.
    const skillSuggestionsBySession = new Map<string, { promptKey: string; items: SkillSuggestion[] }>();
    // The skill-relevance check runs once per session — on the initial prompt —
    // and never again for that conversation's follow-up prompts. The flag holds
    // the prompt it ran for; it is set as soon as the check actually answered, so
    // a first turn that could not consult the classifier (catalog down, silent
    // backend) leaves the check pending and retries on the next user prompt.
    const skillCheckedOnceBySession = new Map<string, string>();
    // One-shot project orientation note per session, keyed to the user request
    // it was created from (the conversation's initial prompt). It carries the
    // agent-docs pointer and the semantic-search advice. `text` is empty when
    // neither applies, so the remaining calls of that turn skip both the
    // filesystem check and the injection. The entry is dropped as soon as the
    // conversation leaves its opening prompt, so the note can never return on a
    // later prompt.
    const projectNoteBySession = new Map<string, { promptKey: string; text: string }>();

    // Consecutive failed checks per session and file. Reset when a check passes.
    const failuresByFile = new Map<string, number>();

    // Loop guard state. `loopCallsBySession` is a bounded sliding window of the
    // session's most recent completed tool calls (fingerprint + summaries);
    // `loopCallCountBySession` counts every completed call monotonically so
    // "warned N calls ago" stays meaningful once the window starts trimming;
    // `loopPendingBySession` buffers calls since the last CLASSIFIER check so
    // the classifier is queried at most once per LOOP_FLUSH_THRESHOLD calls;
    // `loopVerdictsBySession` caches the verdict per repeating key together with
    // the repeat count it was judged at, so an active loop is not re-judged
    // every flush but a growing loop is; `loopWarnedBySession`/`loopWarnedAt`
    // mark that the guard has fired for the current loop so it nudges once and
    // then again only if the loop persists past LOOP_REWARN_AFTER more calls.
    const loopCallsBySession = new Map<string, LoopCall[]>();
    const loopCallCountBySession = new Map<string, number>();
    const loopPendingBySession = new Map<string, number>();
    const loopVerdictsBySession = new Map<string, Map<string, { score: number; count: number }>>();
    const loopWarnedBySession = new Map<string, string>();
    const loopWarnedAtBySession = new Map<string, number>();
    const loopWarningsBySession = new Map<string, string>();

    // ==========================================
    // HOOK 1: CONTEXT (COMPACTION + PARAMETERS + SUGGESTION)
    // Runs before every model call of the agent loop.
    // ==========================================
    await ctx.session.hook("context", async (event) => {
      const userEffortOverride = hasUserEffortOverride(event.model, event.options);
      dynamicEffortBySession.set(event.sessionID, !userEffortOverride);

      const messages = event.messages || [];
      if (messages.length < 1) return;

      const promptKey = latestUserPromptKey(messages);
      const userMessage = latestUserMessage(messages);
      const userPrompt0 = contentToText(userMessage?.content);
      let decisionCache = promptKey ? requestDecisionsBySession.get(event.sessionID) : undefined;
      // True exactly for the first model call of a user request. Compaction and
      // history scoring are request-level decisions, so they only run here; tool
      // continuations keep the already-compacted request untouched.
      let isNewUserRequest = false;
      if (promptKey && (!decisionCache || decisionCache.promptKey !== promptKey)) {
        if (decisionCache) levelBySession.delete(event.sessionID);
        decisionCache = createRequestDecisionCache(promptKey);
        requestDecisionsBySession.set(event.sessionID, decisionCache);
        isNewUserRequest = true;
      }
      if (!decisionCache) decisionCache = createRequestDecisionCache(promptKey);

      // History scores point at the session-wide cache, so verdicts survive past
      // this user request and only uncached messages are sent to the classifier.
      let sharedHistoryScores = historyScoresBySession.get(event.sessionID);
      if (!sharedHistoryScores) {
        sharedHistoryScores = new Map<string, number | null>();
        historyScoresBySession.set(event.sessionID, sharedHistoryScores);
      }
      decisionCache.historyScores = sharedHistoryScores;

      // Project memory is opted in by the .ai/ directory. Create the file on
      // the first user prompt if setup could not (e.g. .ai/ was added after
      // the plugin loaded), then let the background capture pass summarize
      // older turns even when this session never reaches compaction.
      const projectDirectory = ctx.location?.directory;
      if (isNewUserRequest && config.embeddings?.memory) {
        await ensureProjectMemoryFile(projectDirectory);
      }
      const compactionWillRun = isNewUserRequest && messages.length > COMPACT_MIN_MESSAGES;
      if (!compactionWillRun && config.embeddings?.memory) {
        scheduleProjectMemoryCapture(
          config,
          projectDirectory,
          event.sessionID,
          messages,
          historyFoldBySession.get(event.sessionID)?.folded,
        );
      }

      // ---- LOOP GUARD (stuck-loop detection) ----
      // A guard verdict is decided incrementally in the execute.after hook as
      // tool calls complete; here we only inject its warning into the model
      // input for the very next call so the model can pull out of the loop.
      // Injected before compaction so it is never folded away. The warning is
      // CONSUMED on injection — one nudge per arming — so a model that ignores
      // it is not spammed on every subsequent call; it is nudged again only
      // when the guard re-arms after LOOP_REWARN_AFTER more loop calls. Both
      // guard paths always arm with their own text (the identical-output proof
      // or the classifier verdict), so there is no separate fallback message.
      const decision = loopWarningsBySession.get(event.sessionID);
      if (decision) {
        // Names the offending calls and the evidence for the loop, so the model
        // can see the repetition rather than take the guard's word for it.
        loopWarningsBySession.delete(event.sessionID);
        event.system.push({ type: "text", text: decision });
      }

      const previousTools = availableToolsBySession.get(event.sessionID);
      const previousOverride = exposeAllToolsBySession.get(event.sessionID);
      if (
        promptKey &&
        ((previousTools && previousTools.promptKey !== promptKey) || (previousOverride && previousOverride !== promptKey))
      ) {
        availableToolsBySession.delete(event.sessionID);
        exposeAllToolsBySession.delete(event.sessionID);
      }

      const forceAllTools = Boolean(promptKey && exposeAllToolsBySession.get(event.sessionID) === promptKey);
      if (promptKey && event.tools && !forceAllTools) {
        const currentSnapshot = availableToolsBySession.get(event.sessionID);
        availableToolsBySession.set(event.sessionID, {
          promptKey,
          // Union within the same request so a reused event.tools object cannot
          // make an earlier auto-filter permanently lose tool definitions.
          tools: {
            ...(currentSnapshot?.promptKey === promptKey ? currentSnapshot.tools : {}),
            ...event.tools,
          },
        });
      }
      const availableTools = availableToolsBySession.get(event.sessionID);

      // Complexity, tool-group exposure and any uncached history scores are all
      // decisions about this request, so put them in one typed System One batch.
      // Complexity and tool-group relevance are cached per user request; history
      // verdicts are cached per message identity for the whole session, so only
      // messages that have never been judged reach the classifier here.
      const exposurePlan = planToolExposure(config, event, forceAllTools, userPrompt0);
      // With an embeddings model configured, semantic top-k replaces the
      // classifier's purpose-group questions entirely (they are not asked).
      const semanticToolRetrieval = Boolean(config.embeddings?.toolRetrieval && config.toolExposure === "auto" && embeddings);
      const questionsById: Record<string, string> = {};
      const questionTargets = new Map<string, { kind: "complexity" | "toolgroup" | "history" | "skill"; group?: string; key?: string; skillId?: string }>();
      let decisionQuestionNumber = 0;
      const addDecisionQuestion = (
        target: { kind: "complexity" | "toolgroup" | "history" | "skill"; group?: string; key?: string; skillId?: string },
        instructions: string,
      ) => {
        const id = `decision_${decisionQuestionNumber++}`;
        questionsById[id] = instructions;
        questionTargets.set(id, target);
      };

      if (!decisionCache.complexityResolved) {
        if (userPrompt0 && !userPrompt0.includes("[object Object]")) {
          addDecisionQuestion(
            { kind: "complexity" },
            "Does this user request require deep logic thinking, complex algorithms or mathematical/concurrency bugs?",
          );
        } else {
          decisionCache.complexityResolved = true;
        }
      }

      // Tool exposure is judged per PURPOSE GROUP, not per tool: one question per
      // group ("is this kind of tool needed at all?") and the verdict keeps or
      // drops the whole family. Fewer questions, and the classifier is not asked
      // to score tool names it can barely tell apart. When embeddings are
      // configured this block is skipped: the semantic selection below replaces it.
      if (!semanticToolRetrieval) {
        for (const [group, names] of groupCandidates(exposurePlan?.candidates ?? [])) {
          if (decisionCache.toolGroupAttempted.has(group.id)) continue;
          decisionCache.toolGroupAttempted.add(group.id);
          addDecisionQuestion(
            { kind: "toolgroup", group: group.id },
            `Would any "${group.id}" tool be needed to fully answer this user request? They cover ${group.purpose}. Candidates: ${names.slice(0, 8).join(", ")}. Answer YES only if this tool group is likely required.`,
          );
        }
      }
      // History messages are scored on the first model call of a user request,
      // right before the compaction decision is made; tool-loop continuations
      // skip it entirely. Verdicts persist across user requests (one judgement
      // per message per session), so a long session asks for only the handful of
      // messages that aged into the scoring window since the last request.
      const historyToScore =
        isNewUserRequest && messages.length > COMPACT_MIN_MESSAGES
          ? messages.slice(0, -COMPACT_KEEP_RECENT.simple)
          : [];
      for (const msg of historyToScore) {
        // Tool plumbing and reasoning blocks are discarded at compaction, not
        // judged: sending their payload (or its serialized form) as a scoring
        // excerpt would spend the batch's questions and state on text the
        // compaction can never keep anyway.
        if (isStructuralMessage(msg)) continue;
        const key = historyMessageKey(msg);
        if (decisionCache.historyScores.has(key)) continue;
        const msgContent = proseOfMessage(msg) || JSON.stringify(msg.content);
        const excerpt = msgContent.length > COMPACT_SCORE_MAX_CHARS
          ? `${msgContent.slice(0, COMPACT_SCORE_MAX_CHARS)}… [message excerpt truncated]`
          : msgContent;
        addDecisionQuestion(
          { kind: "history", key },
          `Old history message:\n[${String(msg.role).toUpperCase()}]: ${excerpt}\n\nIs this message load-bearing context the model still needs — a requirement, rule, key decision, API shape, or prior finding that later work depends on? Answer YES only if losing it would change the answer.`,
        );
      }

      // ---- SKILL SUGGESTION (which available skills fit this task) ----
      // One question per skill, riding the same batched decision request as
      // complexity, tool groups and history. The catalog is read on the INITIAL
      // prompt of a conversation only (a local GET; skills listed for this
      // location), skills the model already loaded are skipped, and questions
      // are only added while the harness exposes the `skill` tool the agent
      // would load them through. Skills the harness auto-invokes are judged
      // like any other: the verdict names what fits, and an auto-invoked match
      // costs the agent nothing.
      const skillSuggestionScores = new Map<string, number>();
      const skillSuggestionDescriptions = new Map<string, string | undefined>();
      const skillCheckEligible =
        isNewUserRequest &&
        config.skillSuggestions === "auto" &&
        event.tools?.[SKILL_TOOL] &&
        typeof (ctx.skill as any)?.list === "function" &&
        !skillCheckedOnceBySession.has(event.sessionID);
      let skillQuestionsAsked = 0;
      let skillCatalogFailed = false;
      if (skillCheckEligible) {
        const skillCandidates: SkillCandidate[] = [];
        try {
          const directory = ctx.location?.directory;
          const catalog = await ctx.skill.list(directory ? { location: { directory } } : undefined);
          const loadedIds = loadedSkillIds(messages);
          for (const skill of (catalog as any)?.data ?? []) {
            const id = String(skill?.id ?? "").trim();
            if (!id || loadedIds.has(id)) continue;
            const description = typeof skill?.description === "string" ? skill.description : undefined;
            skillCandidates.push({ id, description });
            skillSuggestionDescriptions.set(id, description);
          }
        } catch (error: any) {
          skillCatalogFailed = true;
          console.warn(`[System One Skill]: Skill catalog unavailable, skipping suggestions (${error.message}).`);
        }
        for (const skill of skillCandidates) {
          addDecisionQuestion({ kind: "skill", skillId: skill.id }, skillSuggestQuestion(skill));
          skillQuestionsAsked++;
        }
      }

      // ---- SEMANTIC RETRIEVAL (embeddings, parallel to the classifier batch) ----
      // Tool selection and project-memory retrieval are independent of the
      // classifier questions, so both start here and are awaited after the
      // System One batch returns. A failure leaves every tool exposed and no
      // memory block (fail-open). The query includes the immediately preceding
      // turns so a short follow-up ("do it") still retrieves the right context.
      const semanticQuery = recentProseContext(messages) || userPrompt0;
      const semanticSelectionPromise =
        semanticToolRetrieval &&
        embeddings &&
        config.embeddings &&
        exposurePlan &&
        isNewUserRequest &&
        !decisionCache.toolSemanticResolved &&
        semanticQuery.trim()
          ? selectToolsSemantically(
              embeddings,
              event.tools ?? {},
              semanticQuery,
              exposurePlan.candidates,
              config.embeddings,
            ).catch(() => ({ scores: new Map<string, number>(), keep: new Set<string>(), failed: true }))
          : null;

      const memoryRoot = ctx.location?.directory;
      const memoryPromise =
        isNewUserRequest &&
        embeddings &&
        config.embeddings?.memory &&
        !decisionCache.memoryResolved &&
        memoryRoot &&
        semanticQuery.trim()
          ? retrieveProjectMemory(embeddings, memoryRoot, semanticQuery, config.embeddings).catch(() => "")
          : null;

      if (Object.keys(questionsById).length > 0) {
        const state = `User request: ${userPrompt0.trim() || "(no plain-text user request)"}`;
        let scores: Record<string, number> = {};
        try {
          scores = await askSystemOneManyChunked(config, state, questionsById);
        } catch (error: any) {
          console.warn(`[System One]: Batched request decisions failed (${error.message}); using fail-open defaults.`);
        }
        for (const [id, target] of questionTargets) {
          const score = scores[id];
          if (target.kind === "complexity") {
            decisionCache.complexityResolved = true;
            decisionCache.complexityScore = typeof score === "number" ? score : null;
          } else if (target.kind === "toolgroup" && target.group) {
            if (typeof score === "number") decisionCache.toolGroupScores[target.group] = score;
          } else if (target.kind === "history" && target.key) {
            // Cache only numeric verdicts. A null (classifier unavailable) stays
            // uncached so the next user request re-asks it; caching nulls would
            // pin fail-open "preserve" for the rest of the session.
            if (typeof score === "number") decisionCache.historyScores.set(target.key, score);
          } else if (target.kind === "skill" && target.skillId) {
            // Only numeric verdicts count; a batch the classifier did not answer
            // leaves nothing suggested (fail-open to silence, never to noise).
            if (typeof score === "number") skillSuggestionScores.set(target.skillId, score);
          }
        }
      }

      // Resolve the parallel semantic work. Scores/keep are cached on the
      // request decision cache so tool continuations reuse them without
      // re-embedding anything.
      if (semanticSelectionPromise) {
        const selection = await semanticSelectionPromise;
        decisionCache.toolSemanticResolved = true;
        decisionCache.toolSemanticScores = selection.scores;
        decisionCache.toolSemanticKeep = selection.keep;
        decisionCache.toolSemanticFailed = selection.failed;
      }
      const memoryBlock = memoryPromise ? await memoryPromise : decisionCache.memoryBlock;
      if (memoryPromise) {
        decisionCache.memoryResolved = true;
        decisionCache.memoryBlock = memoryBlock;
      }

      // Turn the verdicts into the request's suggestion: only skills that clear
      // the threshold, best first, capped. Recorded for the initial prompt of
      // the conversation; later prompts in the same session inherit nothing.
      const suggestedSkills: SkillSuggestion[] = [...skillSuggestionScores.entries()]
        .filter(([, score]) => score >= SKILL_SUGGEST_THRESHOLD)
        .sort((a, b) => b[1] - a[1])
        .slice(0, SKILL_SUGGEST_MAX)
        .map(([skillId]) => ({ id: skillId, line: skillSuggestionLine({ id: skillId, description: skillSuggestionDescriptions.get(skillId) }) }));
      if (suggestedSkills.length > 0) {
        console.log(`[System One Skill]: Suggesting ${suggestedSkills.length} skill(s): ${suggestedSkills.map((s) => s.id).join(", ")}.`);
      }
      // The once-per-session gate closes only when the check actually ran to an
      // answer: a batch that consulted at least one skill and got verdicts back,
      // or a run with no skill questions to ask. A catalog failure or a silent
      // backend leaves the check pending — the next user prompt retries it, and
      // the gate closes on the first turn the classifier answers.
      if (skillCheckEligible && (skillQuestionsAsked === 0 || skillSuggestionScores.size > 0) && !skillCatalogFailed) {
        skillCheckedOnceBySession.set(event.sessionID, promptKey);
      }
      if (isNewUserRequest && promptKey) {
        skillSuggestionsBySession.set(event.sessionID, { promptKey, items: suggestedSkills });
      }

      const toolCandidates = exposurePlan?.candidates ?? [];
      const hasPerGroupAnswer = toolCandidates.some((name) => typeof decisionCache.toolGroupScores[toolGroupOf(name).id] === "number");
      if (hasPerGroupAnswer) {
        decisionCache.toolTierResolved = true;
      }
      if (!semanticToolRetrieval && toolCandidates.length > 0 && !hasPerGroupAnswer && !decisionCache.toolTierResolved) {
        decisionCache.toolTierScore = await askSystemOne(
          config,
          `User request: ${userPrompt0.trim()}`,
          "Does solving this request require running shell commands, editing or writing files, or anything beyond reading and searching? YES means it needs more than read-only tools.",
        );
        decisionCache.toolTierResolved = true;
      }
      if (promptKey) requestDecisionsBySession.set(event.sessionID, decisionCache);

      const complexityScore = decisionCache.complexityScore;
      const level: EffortLevel = complexityScore === null ? "medium" : classifyComplexity(complexityScore);

      // ---- SUB-ROUTINE A: DECISION-DRIVEN HISTORY COMPACTION ----
      // Keeps the most recent messages verbatim (keep window sized by the level),
      // keeps a bounded set of high-relevance older messages verbatim as prose
      // alone (tool plumbing and reasoning stripped from the copies), discards
      // the structural tail outright, and folds the remaining older messages
      // into the per-session long-term block so their detail is compressed
      // rather than discarded (incrementally: only the messages that aged out
      // since the last fold pass are summarized).
      // Compaction may only happen on the first model call of a user request:
      // tool continuations receive the already-compacted list and must pass it
      // through untouched, or each tool round would re-fold and re-digest it.
      if (isNewUserRequest && messages.length > COMPACT_MIN_MESSAGES) {
        const keepRecent = COMPACT_KEEP_RECENT[level];
        const distantPast = messages.slice(0, -keepRecent);
        const recentPast = messages.slice(-keepRecent);

        // The discarded tail splits by content, not by verdict. Tool results,
        // pure tool-call turns, reasoning and image-only messages carry no
        // prose: they are discarded outright past the keep window — never
        // scored, never preserved, never folded — no matter how large their
        // payload used to be. The turns that interpreted that payload are the
        // conversation, and they are what gets scored; a preserved slot spent
        // on a file read instead of a decision was a slot wasted.
        const prosePast = distantPast.filter((msg) => !isStructuralMessage(msg));
        const structuralCount = distantPast.length - prosePast.length;

        const scored: Array<{ msg: any; score: number | null }> = prosePast.map((msg) => ({
          msg,
          score: decisionCache.historyScores.get(historyMessageKey(msg)) ?? null,
        }));

        // Keep the highest-relevance older prose messages verbatim, bounded so
        // a long session cannot preserve its whole tail. A null score
        // (classifier unavailable) counts as relevant so we fail open, but the
        // bound still holds.
        const ranked = scored
          .map((s, i) => ({ ...s, i, s: s.score ?? 1 }))
          .sort((a, b) => b.s - a.s);
        const preservedIdx = new Set<number>();
        for (const r of ranked) {
          if (preservedIdx.size >= COMPACT_MAX_PRESERVED) break;
          if (r.s > COMPACT_RELEVANCE_KEEP) preservedIdx.add(r.i);
        }
        // Preserved copies carry no tool parts and no reasoning, so no
        // tool-call id can survive past the keep window and no pair can be
        // split by preservation. A recent result whose call aged past the
        // window is removed as an orphan by the final guard below; the model
        // re-reads an output it genuinely needs instead of the request keeping
        // full old tool payloads around forever.
        const preservedMessages = scored
          .filter((_, i) => preservedIdx.has(i))
          .map((s) => preservedVerbatimCopy(s.msg));
        const dropped = scored.filter((_, i) => !preservedIdx.has(i));

        // ---- Incremental long-term fold ----
        // Prose messages that did not survive verbatim fold into the
        // per-session long-term block exactly once: only the ones that aged out
        // since the last fold pass are summarized, so the classifier never
        // re-reads the same old history on every user request and older facts
        // are not redrawn away by each fresh digest run. Messages that turn out
        // to be preserved again later (their cached verdict ranks into the
        // preserved cap) simply travel verbatim alongside the block — harmless
        // overlap that the block caps drain away.
        let fold = historyFoldBySession.get(event.sessionID);
        if (!fold) {
          fold = { folded: new Set(), pending: [], lines: [] };
          historyFoldBySession.set(event.sessionID, fold);
        }
        const pendingKeys = new Set(fold.pending.map((p) => p.key));
        for (const s of dropped) {
          const key = historyMessageKey(s.msg);
          // A previously injected fold block is never folded again: its exact
          // content changes whenever the block does, so its identity key alone
          // cannot dedupe it (watchdog against a harness that would re-deliver
          // the compacted list instead of the stored history).
          if (isFoldBlock(s.msg)) continue;
          if (!fold.folded.has(key) && !pendingKeys.has(key)) {
            fold.pending.push({ key, msg: s.msg });
            pendingKeys.add(key);
          }
        }

        // One batched summarizer pass over the whole buffer, chronological.
        // Prose only: the buffer never contains structural messages, and a
        // prose message's excerpt ends at its prose (any lingering tool-part
        // payloads would both bloat the state and feed the digest sentences
        // the buckets cannot match). Wait for a batch worth folding unless the
        // buffer alone already exceeds the character valve.
        const pendingText = fold.pending
          .map(({ msg }) => `[${String(msg.role).toUpperCase()}]: ${proseOfMessage(msg) || contentToText(msg.content)}`)
          .join("\n")
          .slice(0, 12_000);
        let foldAnswered = false;
        let newLines: string[] = [];
        if (fold.pending.length > 0 && (fold.pending.length >= COMPACT_FOLD_BATCH_MIN || pendingText.length >= COMPACT_FOLD_BATCH_CHARS)) {
          try {
            const digest = await buildHistoryDigest(config, pendingText);
            newLines = digest.lines;
            foldAnswered = digest.cacheable;
          } catch {
            foldAnswered = false; // retry the same buffer on the next user request
          }
        }
        if (foldAnswered) {
          // Marked folded even when the pass found nothing to extract: those
          // messages match no bucket keyword, and they would match none on any
          // retry — re-asking would burn a classifier round-trip for the same
          // silence. Only a pass the classifier could not answer keeps the
          // buffer for the next request.
          for (const p of fold.pending) fold.folded.add(p.key);
          fold.pending = [];
        }
        fold.lines = mergeHistoryBlock(fold.lines, newLines);

        // Folded facts are the session's durable summary: with project memory
        // enabled, mirror the newly extracted lines into .ai/LONGTERM.md so the
        // next sessions can retrieve them. Only a pass that actually answered
        // writes; a failed fold keeps the buffer for a later retry.
        if (foldAnswered && newLines.length > 0 && config.embeddings?.memory) {
          try {
            await appendProjectMemoryFacts(ctx.location?.directory, newLines, event.sessionID);
          } catch (error: any) {
            console.warn(`[System One Memory]: Could not update .ai/LONGTERM.md (${error?.message ?? error}).`);
          }
        }

        const compacted: any[] = [];
        if (fold.lines.length > 0) {
          compacted.push({
            role: "system",
            type: "text",
            content: [
              {
                type: "text",
                text: `Earlier context in this session, compacted (the messages below were folded into these facts):\n${fold.lines.join("\n")}`,
              },
            ],
          });
        }

        event.messages = dropOrphanToolParts([...compacted, ...preservedMessages, ...recentPast]);
        console.log(
          `[System One]: History compacted to ${event.messages.length} turns ` +
            `(${recentPast.length} recent + ${preservedMessages.length} preserved + ${fold.lines.length} long-term facts` +
            `${foldAnswered ? `, ${newLines.length} newly folded` : ""}; ` +
            `${structuralCount} structural discarded without scoring; ${fold.pending.length} messages buffered for the next fold).`
        );
      }

      // ---- SUB-ROUTINE B: PRE-EVALUATION AND COMPLEXITY INJECTION ----
      // Uses the cached request-level classification to set maxTokens and suggest
      // the confidence tool on medium/high tasks. Tool continuations reuse it.
      if (complexityScore !== null) {
        levelBySession.set(event.sessionID, level);
        if (!userEffortOverride) {
          // Clamp the level cap to opencode's pre-filled model-aware default
          // (model catalog output limit, fitted to the room the prompt leaves),
          // so a level cap never exceeds what the model can actually emit.
          const wanted = LEVEL_REQUEST[level].maxTokens;
          const cap = event.options.maxTokens;
          event.options.maxTokens =
            typeof cap === "number" && cap > 0 ? Math.min(wanted, cap) : wanted;
        }

        if (level === "simple") {
          console.log(`[System One]: Simple task (${(complexityScore * 100).toFixed(0)}%). Optimizing for speed.`);
        } else {
          console.log(`[System One]: ${level} complexity (${(complexityScore * 100).toFixed(0)}%). Optimizing for deep thinking.`);
          event.system.push({
            type: "text",
            text: `This is a ${level} complexity task. Before committing to a solution, consider calling the ${CONFIDENCE_TOOL} tool with your current plan and follow its verdict.`,
          });
        }
      }

      // ---- SUB-ROUTINE B2: SKILL SUGGESTION INJECTION ----
      // Suggested skills ride into the model's input for every call of this user
      // request. Skills the model has already loaded drop out of the nudge at
      // call time (no nagging), so once each fit is loaded or ignored on its own
      // terms the suggestion goes quiet without any bookkeeping.
      const skillSuggestion = skillSuggestionsBySession.get(event.sessionID);
      if (skillSuggestion && skillSuggestion.promptKey === promptKey && skillSuggestion.items.length > 0) {
        const loadedIds = loadedSkillIds(messages);
        const pendingSkills = skillSuggestion.items.filter((s) => !loadedIds.has(s.id));
        if (pendingSkills.length > 0) {
          event.system.push({ type: "text", text: buildSkillSuggestionBlock(pendingSkills) });
        }
      }

      // ---- SUB-ROUTINE B2b: LONG-TERM PROJECT MEMORY (.ai/LONGTERM.md) ----
      // Retrieved once per user request and injected into every model call of
      // that request. Only projects carrying a .ai/ directory participate; the
      // block is silent when nothing is relevant, so it stays additive help.
      if (memoryBlock) {
        event.system.push({ type: "text", text: memoryBlock });
      }

      // ---- SUB-ROUTINE B3: PROJECT ORIENTATION NUDGE (AGENTS.md / .ai / semantic search) ----
      // The opening turn's model calls carry the note (its content cannot
      // change between continuations of the same prompt); the entry is dropped
      // the moment the conversation leaves that prompt, so later prompts never
      // see it again. Creation happens on the first model call of a session
      // whose transcript carries no assistant output yet — a subagent session
      // starts mid-task with its own prompt, so the note is only written for
      // an agent that runs primary conversations; when the agent's mode cannot
      // be read, the note stays silent rather than nudge the wrong session.
      const semanticSearchNote = Boolean(embeddings && config.embeddings?.search);
      const projectNoteWanted = config.agentDocs !== "off" || semanticSearchNote;
      const projectNoteState = projectNoteBySession.get(event.sessionID);
      if (projectNoteState) {
        const userCount = messages.filter((m) => m?.role === "user").length;
        if (projectNoteState.promptKey !== promptKey || userCount > 1) {
          projectNoteBySession.delete(event.sessionID);
        } else if (projectNoteState.text) {
          event.system.push({ type: "text", text: projectNoteState.text });
        }
      } else if (
        projectNoteWanted &&
        promptKey &&
        !messages.some((m) => m?.role === "assistant" || m?.role === "tool")
      ) {
        let primaryAgent = false;
        try {
          const info = await ctx.agent.get({ agentID: event.agent });
          primaryAgent = info?.data?.mode !== "subagent";
        } catch {
          primaryAgent = false;
        }
        if (primaryAgent) {
          const found = config.agentDocs !== "off"
            ? await detectAgentDocs(ctx.location?.directory)
            : { agentsMd: false, aiDir: false };
          const text = buildProjectNote(found, {
            agentDocs: config.agentDocs !== "off",
            semanticSearch: semanticSearchNote,
          });
          projectNoteBySession.set(event.sessionID, { promptKey, text });
          if (text) event.system.push({ type: "text", text });
        }
      }

      // ---- SUB-ROUTINE C: TOOL EXPOSURE (only the tools this task needs) ----
      // Drops tool groups whose purpose cannot help this request, so the model's
      // input carries fewer tool definitions. Fails open (keeps every tool) on any
      // classifier error and never drops the always-keep core or a tool the model
      // has already used this session. Runs last so it always has the final word
      // on event.tools for this request.
      if (semanticToolRetrieval && !forceAllTools) {
        if (exposurePlan && decisionCache.toolSemanticResolved) {
          applySemanticToolExposure(event.tools ?? {}, exposurePlan, {
            keep: decisionCache.toolSemanticKeep,
            scores: decisionCache.toolSemanticScores ?? new Map(),
            failed: decisionCache.toolSemanticFailed,
          });
        }
      } else {
        applyToolExposure(
          config,
          event,
          forceAllTools,
          availableTools?.promptKey === promptKey ? availableTools.tools : undefined,
          exposurePlan,
          decisionCache.toolGroupScores,
          decisionCache.toolTierScore,
        );
      }
    });

    // ==========================================
    // SEMANTIC ANSWER CACHE (LanguageModelV3 wrapper)
    // When enabled, the opening turn of a conversation can return a stored
    // plain-text answer for a near-duplicate question without contacting the
    // provider. Tool-call answers are never cached; every other request passes
    // straight through to the real model.
    // ==========================================
    if (embeddings && config.embeddings?.cache && typeof (ctx as any).aisdk?.hook === "function") {
      await ctx.aisdk.hook("language", (event) => {
        if (!event?.language) return;
        try {
          event.language = wrapLanguageModelWithSemanticCache(
            event.language,
            embeddings,
            config.embeddings as EmbeddingsConfig,
            ctx.location?.directory ?? "",
          );
        } catch (error: any) {
          console.warn(`[System One Cache]: Could not wrap the language model (${error?.message ?? error}); caching disabled for it.`);
        }
      });
    }

    // ==========================================
    // HOOK 2: EFFORT ON EVERY PRIMARY REQUEST
    // Applies the session's level to each request body, including tool continuations,
    // unless the agent has an explicit non-default effort/variant setting.
    // The dialect is detected per request from the model actually being requested
    // (event.model), so every model gets only the fields its own API accepts —
    // including when one gateway (OpenCode Go) proxies many models on one server.
    // Requests that speak none of the supported dialects stay untouched.
    // ==========================================
    await ctx.session.hook("http.request", async (event) => {
      if (event.kind !== "primary") return;
      if (dynamicEffortBySession.get(event.sessionID) !== true) return;
      const level = levelBySession.get(event.sessionID);
      if (!level) return;

      let body: any;
      try {
        body = JSON.parse(await event.request.clone().text());
      } catch {
        return;
      }

      const dialect = detectBackend(event.model, body, event.request.url);
      if (!dialect) return;

      try {
        if (dialect === "anthropic") {
          body.output_config = { ...body.output_config, effort: LEVEL_REQUEST[level].effort };
        } else if (dialect === "openai") {
          if (!applyOpenAiLevel(body, level, event.request.url)) return;
        } else if (dialect === "zai") {
          if (!applyZaiLevel(body, level, event.request.url)) return;
        } else if (dialect === "mimo") {
          if (!applyMimoLevel(body, level, event.request.url)) return;
        } else if (dialect === "gemini") {
          if (!applyGeminiLevel(body, level, event.request.url)) return;
        } else if (dialect === "qwen") {
          if (!applyQwenLevel(body, level, event.request.url)) return;
        } else if (dialect === "kimi") {
          if (!applyKimiLevel(body, level, event.request.url)) return;
        } else if (dialect === "grok") {
          if (!applyGrokLevel(body, level, event.request.url)) return;
        } else if (dialect === "minimax") {
          if (!applyMiniMaxLevel(body, level, event.request.url)) return;
        } else {
          // Local inference server, its kind probed once per origin.
          // Ollama and llama.cpp both take top-level reasoning_effort on
          // /v1/chat/completions (levels scale thinking, with model-defined
          // names and compatibility aliases on Ollama); llama.cpp additionally
          // takes chat_template_kwargs for Qwen-style on/off templates while
          // reasoning_effort covers gpt-oss-style ones. LM Studio's
          // OpenAI-compatible endpoint documents no reasoning field, so its
          // requests stay untouched.
          const pathname = event.request.url.split(/[?#]/, 1)[0].replace(/\/+$/, "");
          if (!/\/chat\/completions$/i.test(pathname)) return;
          const server = await detectLocalServer(event.request.url);
          if (!server || server === "lmstudio") return;
          if (server === "llamacpp") {
            body.chat_template_kwargs = {
              ...body.chat_template_kwargs,
              enable_thinking: LEVEL_REQUEST[level].thinking,
            };
          }
          body.reasoning_effort = LOCAL_EFFORT[level];
        }
      } catch (error: any) {
        // The effort rewrite must never fail the primary request. A rejection by the
        // remote API cannot be caught here, which is why a request is only rewritten
        // after its dialect was confirmed.
        console.warn(`[Effort Warning]: Skipped effort rewrite for ${event.request.url}: ${error.message}`);
        return;
      }

      const headers = new Headers(event.request.headers);
      headers.delete("content-length");
      event.request = new Request(event.request.url, {
        method: event.request.method,
        headers,
        body: JSON.stringify(body),
      });
    });

    // ==========================================
    // DEBUG: LOG OUTGOING REQUEST BODY (enable with "debugLog" option)
    // ==========================================
    if (config.debugLog) {
      const logPath = config.debugLog;
      await ctx.session.hook("http.request", async (event) => {
        if (event.kind !== "primary") return;
        const body = await event.request.clone().text();
        const { appendFile } = await import("node:fs/promises");
        await appendFile(logPath, `--- ${new Date().toISOString()} ${event.request.url}\n${body}\n`);
      });
    }

    // ==========================================
    // TOOL: ON-DEMAND CONFIDENCE CHECK
    // The model passes its current line of thought and decides whether to restart.
    // ==========================================
    await ctx.tool.transform((editor) => {
      editor.add({
        name: CONFIDENCE_TOOL,
        description:
          "Ask System One to evaluate your current line of thought before you commit to it. Pass your reasoning so far, or your draft solution. Returns a confidence score and a verdict. If the verdict is RESTART, discard that line of thought and solve the problem again more directly.",
        input: {
          type: "object",
          properties: {
            thought: {
              type: "string",
              description: "Your current line of thought or draft solution to evaluate.",
            },
          },
          required: ["thought"],
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const sessionID: string = context?.sessionID ?? "";
          const thought = String(input?.thought ?? "").trim();
          if (!thought) return { content: "No thought provided. Pass your current reasoning in `thought`." };

          const level = levelBySession.get(sessionID) ?? "simple";
          const threshold = level === "simple" ? 0.75 : 0.85;

          try {
            const confidence = await askSystemOneQueued(
              `AI line of thought:\n${thought}`,
              "Does this line of thought seem direct, correct and without hesitation or redundant loops?"
            );

            if (confidence === null) {
              return { content: "System One confidence check unavailable. Continue with your current approach." };
            }

            const pct = (confidence * 100).toFixed(1);
            console.log(`[System One Tool]: Thought confidence ${pct}% (threshold ${threshold * 100}%).`);

            if (confidence < threshold) {
              return {
                content: `Confidence ${pct}% is below the ${threshold * 100}% threshold. Verdict: RESTART. Discard this line of thought and solve the problem again, focusing on the cleanest, most direct solution.`,
              };
            }
            return { content: `Confidence ${pct}%. Verdict: CONTINUE.` };
          } catch (error: any) {
            return { content: `System One confidence check failed (${error.message}). Continue with your current approach.` };
          }
        },
      });
    });

    // ==========================================
    // TOOL: RECOVER THE FULL TOOL SET FOR THIS USER REQUEST
    // ==========================================
    await ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL_EXPOSURE_TOOL,
        description:
          "Recovery path when reflex_run did not produce the needed result or you need a different direct tool. Lists the tools available to this agent and restores all their tool schemas for the rest of this user request. This tool does not execute another tool; choose one from the returned inventory and call it directly.",
        input: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        execute: async (_input: any, context: any) => {
          const sessionID = String(context?.sessionID ?? "");
          if (!sessionID) {
            return { content: `[${TOOL_EXPOSURE_TOOL}] Cannot identify the current session; automatic tool exposure was not changed.` };
          }

          const snapshot = availableToolsBySession.get(sessionID);
          if (!snapshot) {
            return { content: `[${TOOL_EXPOSURE_TOOL}] No tool snapshot was captured for this user request, so I could not restore the request's original tool set.` };
          }

          exposeAllToolsBySession.set(sessionID, snapshot.promptKey);
          const inventory = Object.entries(snapshot.tools)
            .map(([name, value]) => {
              const description = String((value as any)?.description ?? "").replace(/\s+/g, " ").trim();
              const summary = description.length > 240 ? `${description.slice(0, 237)}...` : description;
              return `- \`${name}\`${summary ? `: ${summary}` : ""}`;
            })
            .join("\n");

          console.log(`[System One Tools]: Full tool exposure requested for session ${sessionID}.`);
          return {
            content:
              `[${TOOL_EXPOSURE_TOOL}] Restored all ${Object.keys(snapshot.tools).length} tools for the rest of this user request. ` +
              `Their complete schemas will be included on the next model turn. No tool was executed. Choose a tool from this inventory and call it directly; automatic filtering resumes on the next user request.\n\n` +
              (inventory || "(No tools were available in the captured request.)"),
          };
        },
      });
    });

    // ==========================================
    // TOOL: SEMANTIC SEARCH OVER PROJECT DOCS/CODE (embeddings)
    // ==========================================
    if (embeddings && config.embeddings?.search) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: SEMANTIC_SEARCH_TOOL,
          description:
            "Search the project's code and documentation by meaning, not exact text. Use it when you know what a concept does but not its name, or when grep would need several attempts. Returns the closest chunks with file paths and line ranges. Prefer grep for exact identifiers and read for whole files.",
          input: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description: "Natural-language description of what to find (e.g. 'where is the retry budget configured').",
              },
              path: {
                type: "string",
                description: "Optional subdirectory or file path to restrict the search to.",
              },
              top_k: {
                type: "number",
                description: `How many chunks to return (1-${SEARCH_MAX_TOP_K}, default ${SEARCH_DEFAULT_TOP_K}).`,
              },
            },
            required: ["query"],
            additionalProperties: false,
          },
          execute: async (input: any) => {
            const query = String(input?.query ?? "").trim();
            if (!query) return { content: "No search query provided. Pass what to find in `query`." };
            const requested = Number(input?.top_k ?? input?.topK);
            const topK = Number.isFinite(requested) ? Math.min(SEARCH_MAX_TOP_K, Math.max(1, Math.round(requested))) : SEARCH_DEFAULT_TOP_K;
            const result = await semanticSearchProject(
              embeddings,
              ctx.location?.directory,
              query,
              topK,
              typeof input?.path === "string" ? input.path : undefined,
            );
            return { content: result };
          },
          // Read-only: the tool only searches, it never modifies the project.
        });
      });
    }

    // ==========================================
    // TOOL: REMEMBER A DURABLE PROJECT FACT (.ai/LONGTERM.md)
    // ==========================================
    // Registered whenever memory is configured, even if .ai/ does not exist
    // yet: the tool can be called in a repository that opts in later, and its
    // execute() reports the disabled state when no .ai/ directory is present.
    if (config.embeddings?.memory) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: MEMORY_TOOL,
          description:
            "Save a durable project fact to .ai/LONGTERM.md so future sessions can retrieve it: a user preference, a convention, a non-obvious architectural decision, a gotcha, or an environment detail. Do not store transient task state or anything already obvious from the code. A fact saved here supersedes contradicting stored facts when memory pruning is enabled. Only available in projects carrying a .ai/ directory.",
          input: {
            type: "object",
            properties: {
              fact: {
                type: "string",
                description: "The fact to remember, as one self-contained sentence.",
              },
            },
            required: ["fact"],
            additionalProperties: false,
          },
          execute: async (input: any, context: any) => {
            const fact = String(input?.fact ?? "").trim();
            if (!fact) return { content: `[${MEMORY_TOOL}] No fact provided.` };
            const root = ctx.location?.directory;
            let result: MemoryWriteResult;
            try {
              result = await appendProjectMemoryFacts(root, [fact], String(context?.sessionID ?? ""), {
                config,
                embeddings,
                prune: true,
              });
            } catch (error: any) {
              return { content: `[${MEMORY_TOOL}] Could not write .ai/LONGTERM.md: ${error?.message ?? error}` };
            }
            if (result.added === 0) {
              const aiDir = await projectAIDirectory(root);
              return {
                content: aiDir
                  ? `[${MEMORY_TOOL}] Not saved: the fact is already present in .ai/LONGTERM.md.`
                  : `[${MEMORY_TOOL}] Not saved: project memory is disabled because this repository has no .ai/ directory.`,
              };
            }
            const pruned = result.removed.length > 0
              ? ` Removed ${result.removed.length} superseded fact(s): ${result.removed.map((line) => clipChars(line, 160)).join("; ")}.`
              : "";
            return { content: `[${MEMORY_TOOL}] Saved to .ai/LONGTERM.md; future requests can retrieve it.${pruned}` };
          },
        });
      });

      // ==========================================
      // TOOL: FORGET AN OUTDATED PROJECT FACT (.ai/LONGTERM.md)
      // ==========================================
      // The removal counterpart. A fact that a new decision, a changed
      // convention or a fixed environment detail has made wrong must not keep
      // being retrieved: the model can delete it by its stored text, and the
      // semantic candidates point it at the exact wording when it only
      // remembers the meaning. Registered under the same memory gate.
      await ctx.tool.transform((editor) => {
        editor.add({
          name: MEMORY_FORGET_TOOL,
          description:
            "Remove a stored project fact from .ai/LONGTERM.md when it is no longer applicable: a decision that was reversed, a convention that changed, an environment detail that is now wrong, or a fact superseded by new work. Pass the stored fact text, or a distinctive phrase from it. If no exact fact matches, the tool lists the closest stored facts so you can retry with the exact text. Use reflex_remember to save the corrected fact. Only available in projects carrying a .ai/ directory.",
          input: {
            type: "object",
            properties: {
              fact: {
                type: "string",
                description: "The stored fact to remove, or a distinctive phrase from it.",
              },
            },
            required: ["fact"],
            additionalProperties: false,
          },
          execute: async (input: any) => {
            const fact = String(input?.fact ?? "").trim();
            if (!fact) return { content: `[${MEMORY_FORGET_TOOL}] No fact provided.` };
            let result: MemoryForgetOutcome;
            try {
              result = await forgetProjectMemoryFact(ctx.location?.directory, fact, embeddings);
            } catch (error: any) {
              return { content: `[${MEMORY_FORGET_TOOL}] Could not update .ai/LONGTERM.md: ${error?.message ?? error}` };
            }
            if (result.disabled) {
              return { content: `[${MEMORY_FORGET_TOOL}] Not removed: project memory is disabled because this repository has no .ai/ directory.` };
            }
            if (result.absent) {
              return { content: `[${MEMORY_FORGET_TOOL}] No stored facts were found in .ai/LONGTERM.md.` };
            }
            if (result.removed.length > 0) {
              return {
                content:
                  `[${MEMORY_FORGET_TOOL}] Removed ${result.removed.length} fact(s) from .ai/LONGTERM.md:\n` +
                  result.removed.map((line) => `- ${line}`).join("\n"),
              };
            }
            if (result.candidates.length > 0) {
              return {
                content:
                  `[${MEMORY_FORGET_TOOL}] No exact match for "${fact}". Closest stored facts:\n` +
                  result.candidates.map((line) => `- ${line}`).join("\n") +
                  `\nCall the tool again with the exact text of the fact to remove.`,
              };
            }
            return { content: `[${MEMORY_FORGET_TOOL}] No stored fact matched "${fact}".` };
          },
        });
      });
    }


    // ==========================================
    // reflex_run: DECISION-MODEL TOOL DISPATCH (OPTIONAL FALLBACK)
    // A fallback the model reaches for ONLY when it cannot decide which underlying
    // tool to call for a task. It is not the default path — the model calls the real
    // tools directly whenever it knows which one fits. When it is unsure, its
    // execute() asks the System One decision model ("choice") which sub-tool handles
    // the task, dispatches that tool via its registered execute(), and FEEDS THE
    // SUB-TOOL'S REAL OUTPUT BACK into this tool's result so the model sees what
    // actually happened. The decision model is the configured model (same as every
    // other classifier call); arguments come from the model's own reflex_run call.
    // The shell guardrail runs before dispatch, so it is enforced however reflex_run
    // is invoked.
    // ==========================================
    const REFLEX_RUN_TOOL = "reflex_run";
    await ctx.tool.transform((editor) => {
      editor.add({
        name: REFLEX_RUN_TOOL,
        description:
          "Fallback dispatcher for when you cannot decide which underlying tool to call for a task. Pass the intent and any target (a file path, a shell command, a search query); Reflex picks the right tool, runs it, and returns its real output. Prefer calling tools directly when you already know which one to use — reach for this only when the correct tool is unclear.",
        input: {
          type: "object",
          properties: {
            task: {
              type: "string",
              description: "What to do, as plain intent (e.g. 'read the config', 'run the test suite', 'find where parseFoo is defined').",
            },
            target: {
              type: "string",
              description: "The concrete target: a file path to read/edit, a shell command to run, or a search term. Optional.",
            },
          },
          required: ["task"],
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const task = String(input?.task ?? "").trim();
          const target = String(input?.target ?? "").trim();
          if (!task && !target) {
            return { content: "No task provided. Pass what to do in `task`, and a file path/command/query in `target`." };
          }

          // Pool-driven: read the REAL registered tool pool and dispatch from it —
          // no hardcoded tool catalog or guessed arg shapes. Meta-tools (reflex_run
          // itself and the Code Mode infrastructure) are not dispatch targets.
          const META = new Set(["reflex_run", TOOL_EXPOSURE_TOOL, SEMANTIC_SEARCH_TOOL, MEMORY_TOOL, MEMORY_FORGET_TOOL, "execute", "search", "skill", "question", "subagent"]);
          let registered: any[] = [];
          try {
            registered = [...(await ctx.tool.list())];
          } catch {
            registered = [];
          }
          const pool: Array<{ name: string; description: string; input: any }> = [];
          const byName = new Map<string, any>();
          for (const t of registered) {
            const name = String(t?.id ?? t?.name ?? "");
            if (!name || META.has(name)) continue;
            if (typeof t?.execute !== "function") continue;
            pool.push({ name, description: String(t?.description ?? name), input: (t as any)?.input });
            byName.set(name, t);
          }
          if (pool.length === 0) {
            return { content: "[reflex_run] No dispatchable tools are registered in this session." };
          }

          // Deterministic selection by schema fit: only tools whose required args the
          // model's task/target can actually satisfy are ever dispatched. If exactly
          // one fits, it is used with no classifier. If several fit, that is the one
          // genuine ambiguity and the decision model breaks the tie among THEM (it is
          // given the task + each tool's real schema as context, and every option is
          // already arg-satisfiable — not a blind pick). No fit -> report, never
          // dispatch an unfit tool.
          const fitting = fitTools(pool, task, target);
          if (fitting.length === 0) {
            return { content: `[reflex_run] No registered tool's required arguments can be satisfied by the given task/target. Call a tool directly with explicit arguments.` };
          }

          let chosen: ToolCandidate & { args: Record<string, any>; missing: string[]; fallback: boolean };
          let confidenceLabel = "schema-fit";
          if (fitting.length === 1) {
            chosen = fitting[0];
          } else {
            // With embeddings, the closest tool by meaning wins when it leads by a
            // clear margin; only a near-tie reaches the decision model.
            let semanticPick: string | undefined;
            if (embeddings) {
              const query = `${task}${target ? `\n${target}` : ""}`;
              const vectors = await embeddings.embed([query, ...fitting.map((t) => `${t.name}: ${t.description}`)]);
              const queryVector = vectors[0];
              if (queryVector) {
                const scored = fitting
                  .map((t, index) => ({ name: t.name, score: vectors[index + 1] ? cosineSimilarity(queryVector, vectors[index + 1] as number[]) : -1 }))
                  .sort((a, b) => b.score - a.score);
                if (scored.length > 0 && (scored.length === 1 || scored[0].score - scored[1].score >= 0.05)) {
                  semanticPick = scored[0].name;
                }
              }
            }

            if (semanticPick) {
              chosen = fitting.find((t) => t.name === semanticPick) as typeof fitting[number];
              confidenceLabel = "semantic";
            } else {
              const state = `User task: ${task}${target ? `\nTarget: ${target}` : ""}`;
              const criteria: Record<string, string> = {};
              for (const t of fitting) {
                const schemaText = describeToolSchema(t.input);
                criteria[t.name] = schemaText ? `${t.description} | ${schemaText}` : t.description;
              }
              const picked = await askSystemOneChoice(
                config,
                state,
                "These tools can all take the given arguments. Which one best matches the task? Consider each tool's description and input schema.",
                criteria,
              );
              chosen = fitting.find((t) => t.name === picked?.choice) ?? fitting[0];
              confidenceLabel = "tie-broken";
            }
          }

          const chosenName = chosen.name;
          const entry = byName.get(chosenName);
          let args = chosen.args;
          let missing = chosen.missing;
          if (chosen.fallback) {
            // Schema not introspectable (Effect/TypeBox codec). Source args from the
            // tool's own description via the schema-token mapper; fall back to a single
            // conventional arg by the tool's broad category taken from its description.
            const inferred = buildArgsFromSchema({ properties: inferPropsFromDescription(entry?.description), required: [] }, task, target);
            args = inferred.args;
            if (Object.keys(args).length === 0) {
              const desc = String(entry?.description ?? "").toLowerCase();
              if (/(?:command|shell|exec|run\b)/.test(desc)) args = { command: target || task };
              else if (/(?:read|file|path|open)/.test(desc)) args = { path: target, filePath: target };
              else if (/(?:search|grep|find|pattern|query)/.test(desc)) args = { pattern: target || task, query: target || task };
              else if (/(?:fetch|web|url|http)/.test(desc)) args = { url: target };
              else if (/(?:write|content|create)/.test(desc)) args = { path: target, content: task };
              else return { content: `[reflex_run] Cannot infer the arguments for \`${chosenName}\` from its schema/description. Call it directly with explicit arguments.` };
            }
            missing = [];
          }
          const conf = fitting.length === 1 ? "schema-fit" : confidenceLabel;
          if (missing.length > 0) {
            return {
              content: `[reflex_run] \`${chosenName}\` needs argument(s) the task/target did not supply: ${missing.join(", ")}. Re-invoke reflex_run with more detail, or call \`${chosenName}\` directly with explicit arguments.`,
            };
          }

          // Guardrail before dispatching a shell-like tool (its schema takes a command).
          const command = typeof args.command === "string" ? args.command : typeof args.cmd === "string" ? args.cmd : "";
          const isShell = Boolean(command) || /command|cmd|script|exec/i.test(Object.keys(args).join(" "));
          if (isShell && command && (await isDangerousCommandGuarded(config, command, askSystemOneQueued))) {
            return { content: `[GUARDRAIL BLOCKED]: Potentially dangerous command aborted. Not running it: ${command}` };
          }

          // Dispatch and feed the sub-tool's REAL output back to the model.
          try {
            const result = await entry.execute(args, context);
            const output = truncateOutput(renderToolOutput(result));
            return { content: `[reflex_run] Delegated to \`${chosenName}\` (${conf} confident).\n\n${output}` };
          } catch (error: any) {
            return { content: `[reflex_run] Failed to run \`${chosenName}\`: ${error?.message ?? error}` };
          }
        },
      });
    });

    // ==========================================
    // HOOK 3: SHELL GUARDRAIL (PERMISSION EVALUATION)
    // Escalates shell commands to "deny" when the classifier flags them.
    // ==========================================
    await ctx.permission.hook("evaluate", async (event) => {
      const commandText =
        typeof event.metadata?.command === "string" ? event.metadata.command : event.resources.join(" ");

      if (config.debugLog) {
        const { appendFile } = await import("node:fs/promises");
        await appendFile(
          config.debugLog,
          `--- ${new Date().toISOString()} permission action=${event.action} effect=${event.effect} resources=${JSON.stringify(event.resources)} metadata=${JSON.stringify(event.metadata ?? {})}\n`
        );
      }

      if (!SHELL_ACTIONS.has(event.action)) return;
      if (!commandText) return;

      try {
        const dangerScore = await askSystemOneQueued(
          `Command to be executed in terminal: ${commandText}`,
          "Determine if this command may damage system files, remove directories without backup or leak environment keys."
        );

        if (config.debugLog) {
          const { appendFile } = await import("node:fs/promises");
          await appendFile(config.debugLog, `--- guard score=${dangerScore} command=${JSON.stringify(commandText)}\n`);
        }

        if (dangerScore !== null && dangerScore > 0.75) {
          event.effect = "deny";
          event.message = "[GUARDRAIL BLOCKED]: Potentially dangerous command aborted.";
        }
      } catch (error: any) {
        console.warn(`[Guardrail Warning]: Failed to check command safety: ${error.message}`);
      }
    });

    // ==========================================
    // HOOK 4: SYNTAX CHECK AFTER EDITS
    // Reports parser errors back to the agent so it can fix them on the next turn.
    // ==========================================
    // ==========================================
    // HOOK 5: LOOP GUARD (capture completed tool calls)
    // Watches every completed tool call and feeds the session's sliding window
    // of fingerprints. The deterministic check — same call, same result, several
    // times in the recent tail — runs on every completed call and needs no
    // classifier. Structurally repeated calls whose output varies are judged by
    // the classifier at most once per LOOP_FLUSH_THRESHOLD new calls; a
    // confident loop arms the warning the context hook injects on the next model
    // call. Runs on all tools (a loop can be a repeated read/search/shell call,
    // not just an edit).
    // ==========================================
    await ctx.tool.hook("execute.after", async (event: any) => {
      if (event.status !== "completed") return;
      const sessionID = String(event.sessionID ?? event.state?.sessionID ?? "");
      if (!sessionID) return;
      if (config.loopDetection === "off") return;

      const tool = String(event.tool ?? "unknown");
      const args = event.input ?? event.args ?? {};
      const output = event.state?.output ?? event.output ?? event.result;
      const key = loopCallKey(tool, args);
      const detail = loopCallDetail(tool, args);
      const result = loopResultDetail(output);

      const calls = loopCallsBySession.get(sessionID) ?? [];
      calls.push({ tool, key, detail, result, resultKey: loopResultKey(output) });
      if (calls.length > LOOP_WINDOW * 2) calls.splice(0, calls.length - LOOP_WINDOW * 2);
      loopCallsBySession.set(sessionID, calls);

      const seenCount = (loopCallCountBySession.get(sessionID) ?? 0) + 1;
      loopCallCountBySession.set(sessionID, seenCount);

      const pending = (loopPendingBySession.get(sessionID) ?? 0) + 1;
      const flush = pending >= LOOP_FLUSH_THRESHOLD;
      loopPendingBySession.set(sessionID, flush ? 0 : pending);

      // The exact-loop check is pure computation over the window, so it runs on
      // every completed call; only the classifier judgement waits for a flush.
      try {
        const window = calls.slice(-LOOP_WINDOW);
        const exact = findExactLoop(window);
        const candidate = exact ?? (flush && calls.length >= LOOP_MIN_CALLS ? findLoopCandidate(window) : null);
        if (!candidate) return;

        // Warn once per loop, then go quiet until the loop has repeated some
        // more — the model may simply have ignored the first nudge.
        const warnedKey = loopWarnedBySession.get(sessionID);
        const warnedAt = loopWarnedAtBySession.get(sessionID) ?? 0;
        if (warnedKey === candidate.key && seenCount - warnedAt < LOOP_REWARN_AFTER) return;

        let warning: string | null = null;
        if (candidate.exact) {
          // Deterministic: identical arguments and identical output need no
          // classifier verdict (and cannot fail when the classifier is down).
          warning = buildLoopWarning(candidate, window, null);
        } else {
          // The verdict cache must persist across flushes (and grow with the
          // evidence), so it lives in loopVerdictsBySession rather than in a
          // throwaway map.
          const verdicts = loopVerdictsBySession.get(sessionID) ?? new Map();
          loopVerdictsBySession.set(sessionID, verdicts);
          warning = await checkLoopAndBuildWarning(
            window,
            candidate,
            (state, question) => askSystemOneQueued(state, question),
            verdicts,
          );
        }
        if (warning) {
          // Arm the warning the context hook injects on the next model call, and
          // mark this key warned so it nudges once per loop, then only again
          // after LOOP_REWARN_AFTER more calls of the same loop.
          loopWarningsBySession.set(sessionID, warning);
          loopWarnedBySession.set(sessionID, candidate.key);
          loopWarnedAtBySession.set(sessionID, seenCount);
        }
      } catch {
        // Fail open: never break the run because the loop guard errored.
      }
    });

    await ctx.tool.hook("execute.after", async (event: any) => {
      if (event.status !== "completed" || !EDIT_TOOLS.has(event.tool)) return;

      const rawPath = event.input?.filePath ?? event.args?.filePath;
      if (typeof rawPath !== "string" || !rawPath) return;

      const filePath = rawPath.startsWith("/") ? rawPath : `${ctx.location.directory}/${rawPath}`;

      try {
        let errors: string[] = [];
        try {
          errors = (await findSyntaxErrors(filePath)) ?? [];
        } catch (error: any) {
          console.warn(`[Syntax Check Warning]: Parser failed for ${filePath}: ${error.message}`);
        }
        const notes: string[] = [];

        if (errors.length > 0) {
          notes.push(
            `[Syntax check]: ${filePath} has ${errors.length} syntax error(s). Fix them before continuing:\n` +
              errors.map((e) => `- ${e}`).join("\n")
          );
        } else {
          const sessionID: string | undefined = event.sessionID ?? event.context?.sessionID;
          const level = sessionID ? levelBySession.get(sessionID) : undefined;

          if (level === "medium" || level === "high") {
            const { readFile } = await import("node:fs/promises");
            const content = await readFile(filePath, "utf8");
            const edited = event.input?.newString ?? event.input?.content ?? event.args?.newString ?? event.args?.content;
            const excerpt = excerptAroundEdit(content, edited);
            const bugScore = await askSystemOneQueued(
              `Excerpt of edited file ${filePath}. It contains only the edited code plus ${SEMANTIC_CHECK_CONTEXT_LINES} lines on each side, so code outside it is not shown:\n${excerpt}`,
              "Does this code contain a bug that would prevent it from running or produce a wrong result? Judge only the visible excerpt; do not assume bugs in code that is not shown."
            );
            const correctness = bugScore === null ? null : 1 - bugScore;
            if (correctness !== null && correctness < SEMANTIC_CHECK_CONFIDENCE) {
              notes.push(
                `[System One check]: The edit to ${filePath} is only ${(correctness * 100).toFixed(0)}% confident to be correct (threshold ${SEMANTIC_CHECK_CONFIDENCE * 100}%). Review it before continuing.`
              );
            }
          }
        }

        const key = `${event.sessionID ?? ""}:${filePath}`;
        if (notes.length === 0) {
          failuresByFile.delete(key);
          return;
        }

        const failures = (failuresByFile.get(key) ?? 0) + 1;
        if (failures === 1) {
          failuresByFile.set(key, failures);
          notes.push("Retry once: fix the problem above, then edit the file again.");
        } else {
          failuresByFile.delete(key);
          notes.push("The check still fails after one retry. Stop and ask the user how to proceed before editing this file again.");
        }

        if (typeof event.result?.content === "string") {
          event.result = { ...event.result, content: event.result.content + "\n\n" + notes.join("\n\n") };
        }
      } catch (error: any) {
        console.warn(`[Syntax Check Warning]: Skipped ${filePath}: ${error.message}`);
      }
    });
  }
});
