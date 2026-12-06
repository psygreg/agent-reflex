// Tiny local-model enhancer.
//
// Very small language models served on loopback/LAN endpoints have three
// recurring weaknesses: they ignore format rules, they lose the thread when a
// tool output is long, and their context window fills quickly. This module
// provides the policy and the reusable primitives for the enhancer wired in
// index.ts:
//
// - a local-model gate (the feature is inert for remote models),
// - a task router (code/terminal, documents, web, tool use) whose primary
//   signal is the embeddings model, with a lexical and a typed decision-model
//   fallback,
// - compact task contracts that state only the rules a tiny model actually
//   needs for the current task,
// - aggressive per-round history compaction parameters,
// - extractive tool-output compression: the embeddings model scores sentences
//   against the user's request and the enhancer keeps the most relevant ones
//   instead of appending a huge web page or log to a small context.
//
// Everything fails open. A missing endpoint, an unknown model or a failed
// request leaves the session exactly as it would have been without the module.

import { askSystemOneQuestions, contentToText, renderToolOutput } from "./decision";
import { cosineSimilarity } from "./embed";
import type { EmbeddingClient } from "./embed";
import { isLocalHost } from "./provider";
import type { EffortLevel, SystemOneConfig } from "./provider";

export type TinyTaskKind = "code" | "docs" | "web" | "tools" | "general";

export const TINY_TASK_KINDS: TinyTaskKind[] = ["code", "docs", "web", "tools", "general"];

// Few-shot exemplars for the embedding router. They describe the *shape* of a
// request, not a specific project, so one set serves every repository. The
// router uses the mean of the two closest exemplars per kind, mirroring the
// complexity classifier's calibrated margin rule.
export const TINY_TASK_EXEMPLARS: Record<TinyTaskKind, string[]> = {
  code: [
    "fix this bug in my TypeScript code",
    "create a bash command to list the largest files",
    "debug this stack trace and find the failing line",
    "write a function that parses a config file",
  ],
  docs: [
    "summarize this article in five bullet points",
    "write a README section about installation",
    "rewrite this paragraph more clearly",
    "draft a professional email to the client",
  ],
  web: [
    "search the web for the latest Bun release notes",
    "find current information about this library online",
    "compare these websites and summarize the differences",
    "summarize these web search results",
  ],
  tools: [
    "use the read tool on package.json and report the scripts",
    "which tool should I call to search the codebase",
    "call the web search tool with a query",
    "what arguments does the edit tool require",
  ],
  general: [
    "what is the capital of France",
    "explain what a monad is",
    "help me plan a weekend trip",
    "tell me a joke",
  ],
};

// A tier must clear both the absolute similarity floor and a margin over the
// runner-up, otherwise the lexical router gets the final word. Calibrated on
// Nomic Embed v1.5: genuine task prompts land around 0.72-0.87 while an
// unrelated generic prompt stays below 0.6.
export const TINY_TASK_MIN_SIMILARITY = 0.55;
export const TINY_TASK_MIN_MARGIN = 0.05;
// The decision model is only consulted when embeddings cannot answer. Tiny
// decision models are calibrated for narrow typed policies, not open intent
// classification, so a decisive answer is required and silence is preferred.
export const TINY_TASK_DECISION_MIN_CONFIDENCE = 0.8;

export interface TinyTaskClassification {
  kind: TinyTaskKind;
  confidence: number;
  source: "embedding" | "lexical" | "decision" | "default";
}

// ---------------------------------------------------------------------------
// Local-model gate
// ---------------------------------------------------------------------------

export interface TinyModelTarget {
  local: boolean;
  contextWindow: number;
  baseURL?: string;
}

const TINY_DEFAULT_CONTEXT_WINDOW = 8_192;
const TINY_MIN_CONTEXT_WINDOW = 2_048;
const TINY_MAX_CONTEXT_WINDOW = 131_072;
// A local main model's advertised window is not its useful window. Long
// histories are slow, and a quantized K/V cache degrades both latency and
// answer stability well before a 64k+ server limit. The enhancer plans against
// this smaller effective window even when the server reports more.
export const TINY_EFFECTIVE_CONTEXT_MAX = 16_384;
const TINY_MODEL_TARGET_TTL_MS = 30_000;
const TINY_ENDPOINT_TTL_MS = 10 * 60_000;
const TINY_ENDPOINT_MAX_ENTRIES = 128;

interface CachedModelTarget {
  expires: number;
  value: TinyModelTarget;
}

const modelTargetCache = new Map<string, CachedModelTarget>();
const endpointByModel = new Map<string, { url: string; at: number }>();
const contextProbeByOrigin = new Map<string, Promise<number | null>>();

export function tinyModelKey(model: any): string {
  const providerID = String(model?.providerID ?? "").trim();
  const id = String(model?.id ?? model?.modelID ?? "").trim();
  return providerID || id ? `${providerID}\u0000${id}` : "";
}

function normalizeBaseURL(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : undefined;
}

function baseURLFromRecord(record: any): string | undefined {
  if (!record || typeof record !== "object") return undefined;
  const objects = [
    record,
    record.settings,
    record.body,
    record.options,
    record.api,
    record.connection,
  ];
  for (const object of objects) {
    if (!object || typeof object !== "object") continue;
    for (const key of ["baseURL", "baseUrl", "base_url", "apiBase", "endpoint", "url", "host"]) {
      const url = normalizeBaseURL((object as any)[key]);
      if (url) return url;
    }
  }
  return undefined;
}

function isKnownLocalProvider(provider: any, model: any): boolean {
  const text = [
    provider?.id,
    provider?.name,
    provider?.package,
    provider?.canonical,
    model?.package,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return /(?:^|[\s/_.-])(?:ollama|llamacpp|llama[.-]?cpp|lmstudio|lm[.-]?studio|local)(?:$|[\s/_.-])/i.test(text);
}

function reportedContextWindow(modelInfo: any, model: any): number | null {
  const values = [
    modelInfo?.limit?.context,
    modelInfo?.contextWindow,
    model?.limit?.context,
    model?.contextWindow,
  ];
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) {
      return Math.max(TINY_MIN_CONTEXT_WINDOW, Math.min(TINY_MAX_CONTEXT_WINDOW, Math.round(n)));
    }
  }
  return null;
}

// Local llama.cpp servers report the actual served window in /models metadata.
// Provider catalogs sometimes leave `limit.context` generic or empty, so this
// one-time probe keeps the compaction budget honest. A failed probe is cached
// and the conservative default is used.
function probeLocalContextWindow(baseURL: string, modelID: string): Promise<number | null> {
  let origin: string;
  try {
    origin = new URL(baseURL).origin;
  } catch {
    return Promise.resolve(null);
  }
  const key = `${origin}\u0000${modelID}`;
  const cached = contextProbeByOrigin.get(key);
  if (cached) return cached;

  const probe = (async () => {
    try {
      const response = await fetch(`${baseURL.replace(/\/+$/, "")}/models`, {
        signal: AbortSignal.timeout(1_500),
      });
      if (!response.ok) return null;
      const data = (await response.json()) as any;
      const entries: any[] = Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.models)
          ? data.models
          : Array.isArray(data)
            ? data
            : [];
      const idOf = (entry: any) => String(entry?.id ?? entry?.model ?? entry?.name ?? "");
      const selected =
        entries.find((entry) => idOf(entry) === modelID) ??
        entries.find((entry) => idOf(entry).endsWith(`/${modelID}`)) ??
        entries[0];
      if (!selected) return null;
      for (const value of [
        selected?.meta?.n_ctx,
        selected?.n_ctx,
        selected?.context_length,
        selected?.max_model_len,
        selected?.max_context_length,
        selected?.context_window,
      ]) {
        const n = Number(value);
        if (Number.isFinite(n) && n > 0) {
          return Math.max(TINY_MIN_CONTEXT_WINDOW, Math.min(TINY_MAX_CONTEXT_WINDOW, Math.round(n)));
        }
      }
      return null;
    } catch {
      return null;
    }
  })();
  contextProbeByOrigin.set(key, probe);
  return probe;
}

async function providerRecordFor(ctx: any, providerID: string): Promise<any> {
  if (!providerID || typeof ctx?.provider?.get !== "function") return undefined;
  try {
    const result = await ctx.provider.get({ providerID });
    return result?.data ?? result;
  } catch {
    return undefined;
  }
}

async function modelInfoFor(ctx: any, providerID: string, modelID: string): Promise<any> {
  if (typeof ctx?.model?.list !== "function") return undefined;
  try {
    const result = await ctx.model.list();
    const rows = result?.data ?? result;
    if (!Array.isArray(rows)) return undefined;
    return rows.find(
      (model: any) =>
        String(model?.providerID ?? "") === providerID &&
        (String(model?.id ?? "") === modelID || String(model?.modelID ?? "") === modelID),
    );
  } catch {
    return undefined;
  }
}

function requestBaseURL(url: string): string {
  try {
    const parsed = new URL(url);
    let path = parsed.pathname.replace(/\/+$/, "");
    path = path.replace(/\/(?:chat\/completions|responses|messages|completions|embeddings)$/i, "");
    parsed.pathname = path || "/v1";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return url;
  }
}

function rememberEndpoint(key: string, url: string): void {
  const now = Date.now();
  endpointByModel.set(key, { url, at: now });
  while (endpointByModel.size > TINY_ENDPOINT_MAX_ENTRIES) {
    const oldest = endpointByModel.keys().next().value;
    if (oldest === undefined) break;
    endpointByModel.delete(oldest);
  }
}

// Records the real URL of a primary model request. Provider metadata is the
// preferred source, but a provider that hides its base URL can still be
// classified here; the next model call then sees the local/remote verdict.
export function noteTinyModelEndpoint(model: any, url: unknown): void {
  const key = tinyModelKey(model);
  const normalized = normalizeBaseURL(url);
  if (!key || !normalized) return;
  rememberEndpoint(key, requestBaseURL(normalized));
  modelTargetCache.delete(key);
}

// Resolves whether the model that will answer this request is served locally.
// Unknown endpoints are treated as remote: the enhancer must never activate for
// a cloud model just because its provider metadata was incomplete.
export async function resolveTinyModelTarget(ctx: any, model: any): Promise<TinyModelTarget> {
  const key = tinyModelKey(model);
  if (!key) {
    return { local: false, contextWindow: TINY_DEFAULT_CONTEXT_WINDOW };
  }
  const cached = modelTargetCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;

  const providerID = String(model?.providerID ?? "").trim();
  const modelID = String(model?.id ?? model?.modelID ?? "").trim();
  const [modelInfo, provider] = await Promise.all([
    modelInfoFor(ctx, providerID, modelID),
    providerRecordFor(ctx, providerID),
  ]);
  const providerURL =
    baseURLFromRecord(provider) ??
    baseURLFromRecord(provider?.provider) ??
    baseURLFromRecord(provider?.sourceConnection);
  const modelURL = baseURLFromRecord(modelInfo) ?? baseURLFromRecord(model);
  const recorded = endpointByModel.get(key);
  const recordedURL = recorded && Date.now() - recorded.at < TINY_ENDPOINT_TTL_MS ? recorded.url : undefined;
  const baseURL = providerURL ?? modelURL ?? recordedURL;
  const local = baseURL ? isLocalHost(baseURL) : isKnownLocalProvider(provider, modelInfo ?? model);

  let contextWindow = reportedContextWindow(modelInfo, model);
  if (local && baseURL && contextWindow === null) {
    contextWindow = (await probeLocalContextWindow(baseURL, modelID)) ?? TINY_DEFAULT_CONTEXT_WINDOW;
  }
  if (contextWindow === null) contextWindow = TINY_DEFAULT_CONTEXT_WINDOW;

  const value: TinyModelTarget = { local, contextWindow, baseURL };
  modelTargetCache.set(key, { expires: Date.now() + TINY_MODEL_TARGET_TTL_MS, value });
  return value;
}

// Test hook: clears the process-wide gate caches.
export function resetTinyEnhancerCaches(): void {
  modelTargetCache.clear();
  endpointByModel.clear();
  contextProbeByOrigin.clear();
}

// ---------------------------------------------------------------------------
// Task router
// ---------------------------------------------------------------------------

interface LexicalRule {
  kind: Exclude<TinyTaskKind, "general">;
  pattern: RegExp;
  weight: number;
}

const LEXICAL_RULES: LexicalRule[] = [
  { kind: "code", pattern: /```|\b(?:code|function|class|method|bug|fix|debug|refactor|compile|typescript|javascript|python|rust|golang|java|sql|regex|stack\s*trace|unit\s*test|test|api|cli|patch|repo|repository|src\/|package\.json|tsconfig)\b/gi, weight: 2 },
  { kind: "code", pattern: /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|cs|cpp|c|h|rb|php|sh|bash|json|ya?ml|toml|sql)\b/gi, weight: 1 },
  { kind: "code", pattern: /\b(?:bash|shell|terminal|command|npm|pnpm|bun|yarn|git|docker|curl|grep|find|sed|awk|ls|cd|mkdir|chmod|rm|make|build)\b/gi, weight: 2 },
  { kind: "docs", pattern: /\b(?:summarize|summary|rewrite|proofread|document|documentation|readme|article|paragraph|email|letter|report|notes|outline|draft|translate|wording|tone)\b/gi, weight: 2 },
  { kind: "docs", pattern: /\b(?:write|edit|format|translate)\b/gi, weight: 1 },
  { kind: "web", pattern: /\b(?:web|online|internet|search|google|browse|website|url|link|news|latest|current|up[- ]to[- ]date|research|sources?|citations?|price|weather)\b/gi, weight: 2 },
  { kind: "web", pattern: /https?:\/\/\S+/gi, weight: 3 },
  { kind: "tools", pattern: /\b(?:tool|tools|call|invoke|arguments?|schema|reflex_run|read\s+tool|grep\s+tool|shell\s+tool|edit\s+tool)\b/gi, weight: 2 },
];

function matchCount(text: string, pattern: RegExp): number {
  const matches = text.match(pattern);
  return matches?.length ?? 0;
}

export function classifyTinyTaskLexically(prompt: string): TinyTaskClassification {
  const text = String(prompt ?? "").toLowerCase();
  if (!text.trim()) return { kind: "general", confidence: 0, source: "lexical" };
  const scores: Record<Exclude<TinyTaskKind, "general">, number> = {
    code: 0,
    docs: 0,
    web: 0,
    tools: 0,
  };
  for (const rule of LEXICAL_RULES) {
    scores[rule.kind] += matchCount(text, rule.pattern) * rule.weight;
  }
  // "search the web for ... and summarize" is a web task, not a document task.
  if (scores.web > 0) scores.web += 1;
  const ranked = (Object.entries(scores) as Array<[Exclude<TinyTaskKind, "general">, number]>)
    .sort((a, b) => b[1] - a[1]);
  const [kind, score] = ranked[0] ?? ["general", 0];
  if (!score) return { kind: "general", confidence: 0, source: "lexical" };
  const runnerUp = ranked[1]?.[1] ?? 0;
  return {
    kind,
    confidence: Math.max(0, score - runnerUp) / Math.max(1, score),
    source: "lexical",
  };
}

export async function classifyTinyTaskSemantically(
  client: EmbeddingClient,
  prompt: string,
): Promise<TinyTaskClassification | null> {
  const query = String(prompt ?? "").trim();
  if (!query) return null;

  const entries: Array<{ kind: TinyTaskKind; text: string }> = [];
  for (const kind of TINY_TASK_KINDS) {
    for (const text of TINY_TASK_EXEMPLARS[kind]) entries.push({ kind, text });
  }
  const vectors = await client.embed(
    [query, ...entries.map((entry) => entry.text)],
    { stable: (_text, index) => index > 0, task: "classification" },
  );
  const queryVector = vectors[0];
  if (!queryVector) return null;
  if (vectors.slice(1).some((vector) => !vector)) return null;

  const perKind = new Map<TinyTaskKind, number[]>();
  entries.forEach((entry, index) => {
    const vector = vectors[index + 1];
    if (!vector) return;
    const list = perKind.get(entry.kind) ?? [];
    list.push(cosineSimilarity(queryVector, vector));
    perKind.set(entry.kind, list);
  });

  const ranked = TINY_TASK_KINDS.map((kind) => {
    const scores = (perKind.get(kind) ?? []).sort((a, b) => b - a);
    const top = scores.slice(0, 2);
    return {
      kind,
      score: top.length > 0 ? top.reduce((sum, value) => sum + value, 0) / top.length : 0,
    };
  }).sort((a, b) => b.score - a.score);

  const best = ranked[0];
  const second = ranked[1];
  if (!best || !second) return null;
  const margin = best.score - second.score;
  if (best.score < TINY_TASK_MIN_SIMILARITY || margin < TINY_TASK_MIN_MARGIN) return null;
  return { kind: best.kind, confidence: margin, source: "embedding" };
}

// Typed decision-model fallback. Kept deliberately narrow: the model sees one
// short state and one five-way choice, and a low-confidence answer is ignored.
export async function classifyTinyTaskWithDecision(
  config: SystemOneConfig,
  prompt: string,
): Promise<TinyTaskClassification | null> {
  const state = `Request: ${String(prompt ?? "").trim().slice(0, 1_200)}`;
  if (state.trim() === "Request:") return null;
  try {
    const answers = await askSystemOneQuestions(config, state, {
      tinyTask: {
        type: "choice",
        instructions: "Classify the request by what the user wants. Pick exactly one option.",
        criteria: {
          code: "Code, debugging, files, shell commands or terminal work",
          docs: "Writing, editing, rewriting or summarizing a document",
          web: "Searching the web, checking current information or citing online sources",
          tools: "Choosing, calling or using a tool and its arguments",
          general: "A direct question or conversation that needs none of the above",
        },
      },
    });
    const answer = answers.tinyTask;
    if (!answer?.choice || !TINY_TASK_KINDS.includes(answer.choice as TinyTaskKind)) return null;
    const confidence = answer.probabilities
      ? Math.max(0, ...Object.values(answer.probabilities))
      : 0;
    if (confidence < TINY_TASK_DECISION_MIN_CONFIDENCE) return null;
    return {
      kind: answer.choice as TinyTaskKind,
      confidence,
      source: "decision",
    };
  } catch {
    return null;
  }
}

// Embeddings first, lexical second, decision model last. A confident
// non-general embedding verdict wins; a strong lexical signal overrides a
// vague "general" verdict; the decision model is only asked when the semantic
// and lexical paths leave the task unclear.
export async function resolveTinyTask(
  config: SystemOneConfig,
  embeddings: EmbeddingClient | null,
  prompt: string,
): Promise<TinyTaskClassification> {
  const query = String(prompt ?? "").trim();
  if (!query) return { kind: "general", confidence: 0, source: "default" };

  let semantic: TinyTaskClassification | null = null;
  if (embeddings) {
    try {
      semantic = await classifyTinyTaskSemantically(embeddings, query);
    } catch {
      semantic = null;
    }
  }
  if (semantic && semantic.kind !== "general") return semantic;

  const lexical = classifyTinyTaskLexically(query);
  if (lexical.kind !== "general") return lexical;
  if (semantic) return semantic;

  const decision = await classifyTinyTaskWithDecision(config, query);
  return decision ?? { kind: "general", confidence: 0, source: "default" };
}

// ---------------------------------------------------------------------------
// Prompt contracts
// ---------------------------------------------------------------------------

const TINY_UNIVERSAL =
  "You are running on a small local model. Keep the answer compact and work in short steps. " +
  "Use only facts from the conversation, files you read or tool results; never invent paths, APIs, commands, numbers or citations. " +
  "Call one tool at a time with exact schema arguments; use `reflex_run` only when you cannot choose the tool. " +
  "Read a file before editing it and verify the change.";

const TINY_UNIVERSAL_COMPACT =
  "Small local model: answer compactly. Use only facts from the conversation, files or tool results; never invent paths, APIs, commands or citations. " +
  "Call one tool at a time with exact arguments; read before editing and verify after.";

const TINY_TASK_GUIDANCE: Record<TinyTaskKind, string> = {
  code:
    "For code or terminal work: name the exact file or command, give the smallest working change, " +
    "put commands in one fenced block with no placeholders, and state how you verified it. " +
    "Do not paste whole files unless asked.",
  docs:
    "For writing: follow the requested format and length. Keep names, numbers, dates and decisions exact. " +
    "For a summary, give the gist in one line, then 3-6 bullets. If the input is incomplete, say what is missing instead of filling it in.",
  web:
    "For web work: use a short search query, prefer primary or authoritative sources, note dates, " +
    "and cite the URL for each claim. Summarize only what the results actually say; if they conflict, say so.",
  tools:
    "For tool use: copy argument names from the schema exactly and include every required argument. " +
    "Never guess a path, id or query; use paths exactly as the user gave them and do not add an absolute prefix. " +
    "Run one tool, read its result, then choose the next step. " +
    "If a call fails, report the error and try one narrower call. " +
    "When the user asks for arguments as text, return valid JSON only; do not wrap it in XML or a tool-call tag.",
  general: "Answer the question directly; do not add unrelated advice.",
};

// The last instruction in the contract carries the most weight with a tiny
// model. These rules target the measured cache-sensitive failures: format
// drift, competing alternative answers, invented citations and malformed tool
// arguments.
const TINY_OUTPUT_RULE: Record<TinyTaskKind, string> = {
  code:
    "Final rule: give exactly one solution in one fenced block and one verification line; no alternatives or self-correction.",
  docs:
    "Final rule: output only the requested text; do not restate the task, add notes or comment on your answer.",
  web:
    "Final rule: cite only URLs that appeared in the input; never invent a URL or source.",
  tools:
    "Final rule: the user asked for arguments as text, so do not call a tool. Output one JSON object only, starting with { and ending with }, using the exact schema keys; no <tool_call>, XML, markdown or fences.",
  general: "Final rule: give one direct answer; do not add unrelated advice.",
};

export function buildTinyEnhancerBlock(
  task: TinyTaskKind,
  options: { compact?: boolean } = {},
): string {
  const universal = options.compact ? TINY_UNIVERSAL_COMPACT : TINY_UNIVERSAL;
  const guidance = TINY_TASK_GUIDANCE[task] ?? "";
  const rule = TINY_OUTPUT_RULE[task] ?? "";
  const label = options.compact ? "[Tiny model]" : "[Tiny model mode]";
  return `${label}: ${universal}${guidance ? ` ${guidance}` : ""}${rule ? ` ${rule}` : ""}`;
}

// Deterministic rescue for the facts a tiny model most often needs after
// compaction: explicit decisions, agreements, requirements, constraints and
// defaults. The embedding digest selects at most one line per bucket, so a
// conversation with several decisions can lose all but one of them. These
// lines are extracted without another model call and merged into the same
// bounded fold block (deduplicated by mergeHistoryBlock).
const TINY_FACT_RE =
  /(?:\bdecision\b|\bdecided\b|\bagreed\b|\bchose\b|\bchosen\b|\brequirement\b|\bconstraint\b|\bdefaults?\s+to\b|\bmust\s+(?:run|use|stay|remain|be|keep)\b|\b(?:we|will)\s+use\b)/i;

export function extractTinyHistoryFacts(text: string, maxLines = 8): string[] {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const raw of String(text ?? "").split(/(?<=[.!?])\s+|\n+/)) {
    const sentence = raw
      .replace(/^\s*\[(?:user|assistant|system|tool)\]:\s*/i, "")
      .replace(/\s+/g, " ")
      .replace(/\s+Step\s+\d+\b.*$/i, "")
      .trim();
    if (sentence.length < 20 || sentence.length > 400) continue;
    if (/^step\s+\d+\s+is\s+complete;\s*next\s+inspect\b/i.test(sentence)) continue;
    if (!TINY_FACT_RE.test(sentence)) continue;
    const key = sentence.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`- ${sentence.length > 240 ? `${sentence.slice(0, 237)}...` : sentence}`);
    if (lines.length >= maxLines) break;
  }
  return lines;
}

export function buildTinyReminder(task: TinyTaskKind): string {
  const guidance: Record<TinyTaskKind, string> = {
    code: "keep it to the smallest change; exact paths/commands; verify before continuing",
    docs: "keep the requested format; preserve names, numbers and dates; invent nothing",
    web: "summarize only the results; cite URLs; note when sources conflict",
    tools: "copy exact schema arguments; one tool at a time; read the result before the next call",
    general: "stay compact and answer directly",
  };
  return `[Tiny model reminder] ${guidance[task]}; do not invent files, APIs or results.`;
}

// ---------------------------------------------------------------------------
// Aggressive compaction policy
// ---------------------------------------------------------------------------

export interface TinyCompactionPlan {
  // Compact once the transcript is longer than this, on every model call.
  minMessages: number;
  // Most recent messages kept verbatim per complexity level.
  keepRecent: Record<EffortLevel, number>;
  // Older prose messages kept verbatim after relevance ranking.
  maxPreserved: number;
  foldBatchMin: number;
  foldBatchChars: number;
  foldTextMaxChars: number;
  blockMaxLines: number;
  blockMaxChars: number;
  blockLineChars: number;
  // Longest model-facing tool output before extractive compression.
  toolOutputMaxChars: number;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

// The plan scales with the model's useful context window, not with a cloud
// model's nominal limit. Even a 64k local window gets a much smaller verbatim
// window than the default 48-message trigger: a tiny model attends poorly to
// long histories and pays for every token it re-reads on each tool round. The
// effective cap keeps a quantized K/V cache from accumulating a long, slow
// transcript that the model cannot reliably use.
export function tinyCompactionPlan(contextWindow: number): TinyCompactionPlan {
  const reported = clampInt(
    Number.isFinite(contextWindow) ? contextWindow : TINY_DEFAULT_CONTEXT_WINDOW,
    TINY_MIN_CONTEXT_WINDOW,
    TINY_MAX_CONTEXT_WINDOW,
  );
  const context = Math.min(reported, TINY_EFFECTIVE_CONTEXT_MAX);
  let keepRecent: Record<EffortLevel, number>;
  let minMessages: number;
  let maxPreserved: number;
  if (context <= 4_096) {
    keepRecent = { simple: 4, medium: 6, high: 8 };
    minMessages = 10;
    maxPreserved = 2;
  } else if (context <= 8_192) {
    keepRecent = { simple: 6, medium: 8, high: 10 };
    minMessages = 12;
    maxPreserved = 2;
  } else if (context <= 16_384) {
    keepRecent = { simple: 8, medium: 10, high: 14 };
    minMessages = 16;
    maxPreserved = 3;
  } else if (context <= 32_768) {
    keepRecent = { simple: 10, medium: 14, high: 18 };
    minMessages = 20;
    maxPreserved = 4;
  } else {
    keepRecent = { simple: 14, medium: 20, high: 26 };
    minMessages = 28;
    maxPreserved = 6;
  }
  const small = context <= 8_192;
  return {
    minMessages,
    keepRecent,
    maxPreserved,
    foldBatchMin: small ? 2 : 3,
    foldBatchChars: small ? 1_200 : 2_400,
    foldTextMaxChars: small ? 6_000 : 10_000,
    blockMaxLines: small ? 12 : 16,
    blockMaxChars: small ? 1_000 : 1_200,
    blockLineChars: 200,
    toolOutputMaxChars: clampInt(context * 0.75, 1_200, 6_000),
  };
}

// ---------------------------------------------------------------------------
// Tool-output compression
// ---------------------------------------------------------------------------

const TINY_SKIP_TOOL_RE =
  /^(?:read|edit|write|glob|grep|skill|question|task|search|reflex_run|semantic_search|systemone_|reflex_(?:remember|forget))/i;
const TINY_WEB_TOOL_RE =
  /(?:^|[_\-. ])(?:web|webfetch|websearch|browser|fetch|http|https|url|research)(?:[_\-. ]|$)/i;
const TINY_SHELL_TOOL_RE = /^(?:bash|shell|terminal|exec|command|run|process)$/i;
const TINY_TOOL_COMPRESSION_MARKER = "[Tiny enhancer]";

export function isTinyCompressionTarget(tool: string, input: any, text: string): boolean {
  const name = String(tool ?? "").trim();
  if (!name || TINY_SKIP_TOOL_RE.test(name)) return false;
  if (TINY_WEB_TOOL_RE.test(name)) return true;
  if (TINY_SHELL_TOOL_RE.test(name)) {
    const command = String(input?.command ?? input?.cmd ?? input?.script ?? "").trim();
    // A command that prints a file is often the input for an immediate edit;
    // compressing it would remove the exact text the model needs to change.
    if (/^(?:cat|head|tail|sed\s+-n|less|more|diff|git\s+(?:diff|show|log))\b/i.test(command)) return false;
    return true;
  }
  // Unknown tools are compressed only when their payload is clearly a web page
  // or a list of links, never for arbitrary JSON or source code.
  if (/<(?:html|body|!doctype)/i.test(text.slice(0, 2_000))) return true;
  return (text.match(/https?:\/\//g)?.length ?? 0) >= 3;
}

function cleanTinyToolText(text: string): string {
  const value = String(text ?? "");
  if (!/<(?:html|body|div|p|span|script|style|a|ul|li|h[1-6])\b/i.test(value.slice(0, 4_000))) {
    return value;
  }
  return value
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_match, href, label) => `${label} (${href})`)
    .replace(/<\/(?:p|div|li|h[1-6]|tr|section|article)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

interface TinyTextUnit {
  text: string;
  index: number;
  salient: boolean;
}

function splitTinyTextBlock(block: string, maxUnitChars: number): string[] {
  const trimmed = block.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxUnitChars) return [trimmed];
  const parts = trimmed.split(/(?<=[.!?])\s+/);
  const out: string[] = [];
  let buffer = "";
  for (const part of parts) {
    if (part.length > maxUnitChars) {
      if (buffer) {
        out.push(buffer);
        buffer = "";
      }
      for (let i = 0; i < part.length; i += maxUnitChars) {
        out.push(part.slice(i, i + maxUnitChars));
      }
      continue;
    }
    if ((buffer ? `${buffer} ${part}` : part).length > maxUnitChars) {
      if (buffer) out.push(buffer);
      buffer = part;
    } else {
      buffer = buffer ? `${buffer} ${part}` : part;
    }
  }
  if (buffer) out.push(buffer);
  return out;
}

function splitTinyTextUnits(text: string): TinyTextUnit[] {
  const normalized = String(text ?? "").replace(/\r\n/g, "\n").replace(/\t/g, "  ");
  const lineCount = normalized.split("\n").length;
  const blockCount = normalized.split(/\n{2,}/).length;
  const raw: string[] =
    lineCount > 30 && blockCount < 5
      ? normalized.split("\n").map((line) => line.trim()).filter(Boolean)
      : normalized
          .split(/\n{2,}/)
          .flatMap((block) => splitTinyTextBlock(block, 1_200));

  const units: TinyTextUnit[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    const text = value.replace(/[ \t]+/g, " ").trim();
    if (text.length < 8) continue;
    const key = text.toLowerCase().replace(/\s+/g, " ").slice(0, 240);
    if (seen.has(key)) continue;
    seen.add(key);
    const salient =
      /(?:^|\b)(?:error|warn(?:ing)?|fail(?:ed|ure)?|exception|denied|not found|timeout|refused|http\s+[45]\d\d)(?:\b|$)/i.test(text) ||
      /https?:\/\/\S+/i.test(text);
    units.push({ text, index: units.length, salient });
    if (units.length >= 180) break;
  }
  return units;
}

const TINY_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "your", "you", "are", "was", "were",
  "can", "could", "would", "should", "have", "has", "had", "not", "but", "into", "about",
  "what", "when", "where", "which", "who", "how", "why", "all", "any", "use", "using", "its",
]);

function tinyTerms(text: string): Set<string> {
  const terms = new Set<string>();
  for (const token of String(text ?? "").toLowerCase().match(/[\p{L}\p{N}_./-]{3,}/gu) ?? []) {
    if (!TINY_STOPWORDS.has(token)) terms.add(token);
  }
  return terms;
}

function lexicalTinyScores(units: TinyTextUnit[], query: string): Map<number, number> {
  const queryTerms = tinyTerms(query);
  const scores = new Map<number, number>();
  if (queryTerms.size === 0) {
    for (const unit of units) scores.set(unit.index, unit.salient ? 0.5 : 0);
    return scores;
  }
  for (const unit of units) {
    const terms = tinyTerms(unit.text);
    let overlap = 0;
    for (const term of queryTerms) if (terms.has(term)) overlap++;
    const density = overlap / Math.max(1, Math.min(queryTerms.size, terms.size));
    const urlBonus = /https?:\/\//i.test(unit.text) ? 0.15 : 0;
    scores.set(unit.index, density + (unit.salient ? 0.1 : 0) + urlBonus);
  }
  return scores;
}

async function semanticTinyScores(
  units: TinyTextUnit[],
  query: string,
  embeddings: EmbeddingClient,
): Promise<Map<number, number> | null> {
  const trimmed = query.trim();
  if (!trimmed || units.length === 0) return null;
  const lexical = lexicalTinyScores(units, trimmed);
  const candidateIndices = [...units.keys()]
    .sort((a, b) => (lexical.get(b) ?? 0) - (lexical.get(a) ?? 0))
    .slice(0, 28);
  const selected = new Set<number>(candidateIndices);
  for (let i = 0; i < Math.min(2, units.length); i++) selected.add(i);
  for (let i = Math.max(0, units.length - 2); i < units.length; i++) selected.add(i);
  for (const unit of units) {
    if (unit.salient) selected.add(unit.index);
    if (selected.size >= 36) break;
  }
  const indices = [...selected].sort((a, b) => a - b);
  const documents = indices.map((index) => units[index].text.slice(0, 1_500));

  try {
    const vectors = await embeddings.embed([trimmed, ...documents], {
      task: "search",
      role: (_text, index) => (index === 0 ? "query" : "document"),
    });
    const queryVector = vectors[0];
    if (!queryVector || vectors.slice(1).some((vector) => !vector)) return null;
    const scores = lexical;
    indices.forEach((unitIndex, position) => {
      const vector = vectors[position + 1];
      if (!vector) return;
      const cosine = cosineSimilarity(queryVector, vector);
      // The semantic score is primary; the cheap lexical score only breaks
      // near-ties and keeps error/URL lines in view.
      scores.set(unitIndex, cosine + (lexical.get(unitIndex) ?? 0) * 0.08);
    });
    return scores;
  } catch {
    return null;
  }
}

function tinyHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n… [middle omitted for the small context window] …\n";
  const head = Math.max(16, Math.floor((maxChars - marker.length) * 0.65));
  const tail = Math.max(16, maxChars - marker.length - head);
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

export interface TinyToolCompressionOptions {
  text: string;
  query: string;
  maxChars: number;
  embeddings?: EmbeddingClient | null;
}

export interface TinyToolCompression {
  text: string;
  changed: boolean;
  before: number;
  after: number;
}

export async function compressTinyToolOutput(
  options: TinyToolCompressionOptions,
): Promise<TinyToolCompression> {
  const original = String(options.text ?? "");
  const before = original.length;
  const maxChars = Math.max(600, Math.round(options.maxChars || 0));
  if (!original.trim() || before <= maxChars) {
    return { text: original, changed: false, before, after: before };
  }

  const cleaned = cleanTinyToolText(original);
  const units = splitTinyTextUnits(cleaned);
  if (units.length < 2) {
    const text = tinyHeadTail(cleaned, maxChars - 180);
    const output = `${text}\n\n${TINY_TOOL_COMPRESSION_MARKER} Compressed ${before} → ${text.length} characters for a small context window. Re-run with a narrower query if a detail is missing.`;
    return { text: output, changed: output.length < before, before, after: output.length };
  }

  const scores =
    options.embeddings && options.query.trim()
      ? await semanticTinyScores(units, options.query, options.embeddings).catch(() => null)
      : null;
  const rankedScores = scores ?? lexicalTinyScores(units, options.query);

  const markerReserve = 190;
  const budget = Math.max(260, maxChars - markerReserve);
  const chosen = new Set<number>();
  let used = 0;
  const add = (unitIndex: number): void => {
    if (chosen.has(unitIndex)) return;
    const unit = units[unitIndex];
    if (!unit) return;
    const cost = unit.text.length + 1;
    if (used + cost > budget) return;
    chosen.add(unitIndex);
    used += cost;
  };

  // Head and tail anchor the document; salient error/URL lines are kept even
  // when their cosine score is low, because they are often the actionable part.
  add(0);
  if (units.length > 1) add(1);
  if (units.length > 1) add(units.length - 1);
  if (units.length > 2) add(units.length - 2);
  let salientKept = 0;
  for (const unit of units) {
    if (!unit.salient || salientKept >= 8) continue;
    add(unit.index);
    salientKept++;
  }
  for (const [unitIndex] of [...rankedScores.entries()].sort((a, b) => b[1] - a[1])) {
    add(unitIndex);
  }

  const ordered = [...chosen].sort((a, b) => a - b);
  const parts: string[] = [];
  let previous = -1;
  for (const index of ordered) {
    if (previous >= 0 && index > previous + 1) parts.push("…");
    parts.push(units[index].text);
    previous = index;
  }
  let body = parts.join("\n").trim();
  if (!body) body = tinyHeadTail(cleaned, budget);
  if (body.length > budget) body = tinyHeadTail(body, budget);
  const output = `${body}\n\n${TINY_TOOL_COMPRESSION_MARKER} Kept ${chosen.size} of ${units.length} passages (${before} → ${body.length} characters). Re-run with a narrower query if a detail is missing.`;
  const finalText = output.length > maxChars ? tinyHeadTail(output, maxChars) : output;
  return { text: finalText, changed: finalText.length < before, before, after: finalText.length };
}

// Replaces only the text portion of a tool result, preserving structured
// metadata and file parts. The model sees the compressed excerpt; the UI and
// any later tool still receive the original metadata.
export function replaceTinyToolResultText(result: any, text: string): any {
  if (result == null) return result;
  if (typeof result === "string") return text;
  if (typeof result !== "object" || Array.isArray(result)) return result;
  const content = (result as any).content;
  if (typeof content === "string" || content === undefined) {
    return { ...(result as any), content: text };
  }
  if (Array.isArray(content)) {
    const firstTextIndex = content.findIndex(
      (part: any) => part?.type === "text" || typeof part === "string",
    );
    const nonText = content.filter(
      (part: any) => !(part?.type === "text" || typeof part === "string"),
    );
    const part = { type: "text", text };
    if (firstTextIndex < 0) nonText.unshift(part);
    else nonText.splice(Math.min(firstTextIndex, nonText.length), 0, part);
    return { ...(result as any), content: nonText };
  }
  return { ...(result as any), content: text };
}

// Convenience wrapper used by index.ts: decides whether the tool is eligible,
// renders its text, compresses it, and returns the replacement result.
export async function enhanceTinyToolResult(options: {
  tool: string;
  input: any;
  result: any;
  query: string;
  maxChars: number;
  embeddings?: EmbeddingClient | null;
}): Promise<{ result: any; changed: boolean; before: number; after: number }> {
  const rendered = renderToolOutput(options.result);
  if (!rendered || !isTinyCompressionTarget(options.tool, options.input, rendered)) {
    return { result: options.result, changed: false, before: rendered.length, after: rendered.length };
  }
  const compressed = await compressTinyToolOutput({
    text: rendered,
    query: options.query || contentToText(options.input?.query ?? options.input?.url ?? ""),
    maxChars: options.maxChars,
    embeddings: options.embeddings,
  });
  if (!compressed.changed) {
    return { result: options.result, changed: false, before: compressed.before, after: compressed.after };
  }
  return {
    result: replaceTinyToolResultText(options.result, compressed.text),
    changed: true,
    before: compressed.before,
    after: compressed.after,
  };
}
