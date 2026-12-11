// Decision safety/confidence client and shared orchestration primitives.
//
// The System One client (shell guardrail and confidence tool), context-window
// budgeting, transcript utilities, compaction mechanics, tool-exposure planning,
// loop fingerprints and edit-check parsers.

import { isLocalHost, systemOneHeaders } from "./provider";
import type { SystemOneConfig } from "./provider";
import { sharedInferenceGate } from "./runtime";

export const REQUEST_TIMEOUT_MS = 20_000;
// A single HTTP request may carry a small set of typed questions for a caller
// that genuinely shares one state. Independent safety/confidence checks are
// never packed together (see createSystemOneDecisionClient): four keeps a
// shared-state request small enough for a laptop decision server, and larger
// sets are split.
export const SYSTEMONE_MAX_BATCH_QUESTIONS = 4;
export const COMPACT_SCORE_MAX_CHARS = 4_000;

// ---- CLASSIFIER CONTEXT-WINDOW BUDGET ----
// Local decision models often have a small context window (4k-8k tokens) while
// a batched request can carry dozens of history excerpts. Every request is
// therefore fitted to a character budget derived from the model's context
// window before it is sent: the model is never asked a prompt it cannot hold.
// The context window is taken from the explicit `contextWindow` option, then
// from the server's `/models` metadata on local/LAN endpoints, and otherwise
// from a conservative default. Characters-per-token is deliberately low (3)
// so tokenizer differences and JSON escaping stay inside the window.
export const SYSTEMONE_DEFAULT_CONTEXT_WINDOW = 8_192;
export const SYSTEMONE_LOCAL_CONTEXT_WINDOW = 2_048;
// A local decision server's reported window can be much larger than the plugin
// needs for a command or a plan. Keeping the automatic budget at 2k tokens on
// local/LAN hosts limits the encoder sequence and activation memory; an
// explicit `contextWindow` option can raise it.
export const SYSTEMONE_LOCAL_CONTEXT_WINDOW_MAX = 2_048;
export const SYSTEMONE_MIN_CONTEXT_WINDOW = 512;
// System One answers are typed decisions, not generated text: the model emits no
// completion tokens. The reserve is therefore a small protocol margin (model
// name, question keys, JSON escaping), not the 15% a generative model needs.
export const SYSTEMONE_OUTPUT_RESERVE_RATIO = 0.02;
export const SYSTEMONE_MIN_OUTPUT_RESERVE = 64;
export const SYSTEMONE_MAX_OUTPUT_RESERVE = 256;
export const SYSTEMONE_CHARS_PER_TOKEN = 3;
export const SYSTEMONE_MIN_QUESTION_CHARS = 256;
export const SYSTEMONE_MAX_QUESTION_CHARS = 6_000;
// Local servers process the whole input through one physical batch that
// defaults to 512 tokens — a llama.cpp limit independent of, and much smaller
// than, the model's context window. Measured on the bundled decision server, a
// request carrying two typed questions already counted 513 tokens at ~3,000
// bytes, and anything larger is rejected with HTTP 500 before the model is
// consulted. The context-window budget stays in charge on remote hosts; local
// payloads are capped at this constant, and the client also adapts downward
// from the server's "input is too large" answer when a server runs an even
// smaller batch (the same pattern the embeddings client uses).
export const SYSTEMONE_LOCAL_BATCH_MAX_CHARS = 2_000;
// Floor for the adaptive batch shrink: below this a fitted request cannot
// carry the state plus one question's instructions and criteria, so answers
// are null rather than a stripped prompt the model cannot judge.
export const SYSTEMONE_LOCAL_BATCH_FLOOR_CHARS = 448;

export interface SystemOneBudget {
  contextWindow: number;
  maxChars: number;
  // Character ceilings used only as an initial clamp. The real allocation is
  // computed from the serialized request, which gives the state all the room
  // the questions do not need instead of a fixed 35/65 split.
  stateChars: number;
  questionChars: number;
}

const contextWindowCache = new Map<string, Promise<number>>();

// Working payload cap remembered after a "too large" retry succeeded, keyed
// per endpoint and model like the breaker map. systemOneBudget applies it so
// later requests start inside the server's physical batch instead of paying
// one rejected round-trip first.
const adaptiveBatchCap = new Map<string, number>();

function systemOneEndpointKey(config: SystemOneConfig): string {
  return `${config.baseURL}\u0000${config.model}`;
}

function contextLengthFromModelList(data: any, model: string): number | undefined {
  const entries: any[] = Array.isArray(data?.data)
    ? data.data
    : Array.isArray(data?.models)
      ? data.models
      : Array.isArray(data)
        ? data
        : [];
  const idOf = (entry: any) => String(entry?.id ?? entry?.model ?? entry?.name ?? "");
  const selected =
    entries.find((entry) => idOf(entry) === model) ??
    entries.find((entry) => idOf(entry).endsWith(`/${model}`)) ??
    entries[0];
  if (!selected) return undefined;

  const direct = [
    selected?.context_length,
    selected?.max_model_len,
    selected?.max_context_length,
    selected?.context_window,
    selected?.n_ctx,
    selected?.meta?.n_ctx,
    selected?.meta?.n_ctx_train,
    selected?.details?.context_length,
  ];
  for (const value of direct) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  }

  // Some servers nest the value under provider-specific metadata. The key
  // names are specific enough that a bounded string match is reliable.
  try {
    const match = JSON.stringify(selected).match(
      /"(?:n_ctx(?:_train)?|context_length|max_model_len|max_context_length|context_window)"\s*:\s*(\d+)/i,
    );
    const n = match ? Number(match[1]) : NaN;
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  } catch {
    // unstringifiable metadata: fall back to the default below
  }
  return undefined;
}

// Resolves the classifier model's context window in tokens. Discovery runs once
// per endpoint/model and only on local or LAN hosts: remote decision models are
// assumed large unless the user sets `contextWindow` explicitly. A failed probe
// is cached with the conservative fallback instead of retrying every call.
export function classifierContextWindow(config: SystemOneConfig): Promise<number> {
  if (config.contextWindow && Number.isFinite(config.contextWindow)) {
    return Promise.resolve(Math.max(SYSTEMONE_MIN_CONTEXT_WINDOW, Math.round(config.contextWindow)));
  }

  const key = `${config.baseURL}\u0000${config.model}`;
  const cached = contextWindowCache.get(key);
  if (cached) return cached;

  const probe = (async () => {
    const fallback = isLocalHost(config.baseURL)
      ? SYSTEMONE_LOCAL_CONTEXT_WINDOW
      : SYSTEMONE_DEFAULT_CONTEXT_WINDOW;
    if (!isLocalHost(config.baseURL)) return fallback;
    try {
      const response = await fetch(`${config.baseURL}/models`, {
        headers: await systemOneHeaders(config),
        signal: AbortSignal.timeout(2_000),
      });
      if (!response.ok) return fallback;
      const data = (await response.json()) as any;
      const discovered = contextLengthFromModelList(data, config.model) ?? fallback;
      return Math.max(
        SYSTEMONE_MIN_CONTEXT_WINDOW,
        Math.min(discovered, SYSTEMONE_LOCAL_CONTEXT_WINDOW_MAX),
      );
    } catch {
      return fallback;
    }
  })();
  contextWindowCache.set(key, probe);
  return probe;
}

export async function systemOneBudget(config: SystemOneConfig): Promise<SystemOneBudget> {
  const contextWindow = await classifierContextWindow(config);
  const reserve = Math.min(
    SYSTEMONE_MAX_OUTPUT_RESERVE,
    Math.max(SYSTEMONE_MIN_OUTPUT_RESERVE, Math.round(contextWindow * SYSTEMONE_OUTPUT_RESERVE_RATIO)),
  );
  let maxChars = Math.max(1_024, (contextWindow - reserve) * SYSTEMONE_CHARS_PER_TOKEN);
  // The context-window budget describes KV capacity; local servers also
  // enforce a per-request physical batch far below it, so local payloads are
  // capped to fit the first request. An endpoint that rejects a request as too
  // large lowers the cap further (see askChunkWithinBatch).
  if (isLocalHost(config.baseURL)) {
    maxChars = Math.min(maxChars, SYSTEMONE_LOCAL_BATCH_MAX_CHARS);
  }
  maxChars = Math.min(maxChars, adaptiveBatchCap.get(systemOneEndpointKey(config)) ?? Infinity);
  // The state and the questions share one character budget. A fixed split
  // truncates a long confidence thought at ~35% of a window that is otherwise
  // empty; instead both ceilings start at the whole budget and the serialized
  // request is fitted per call (state first, then question instructions).
  return {
    contextWindow,
    maxChars,
    stateChars: maxChars,
    questionChars: Math.min(SYSTEMONE_MAX_QUESTION_CHARS, maxChars),
  };
}

// Cuts classifier input to a character bound, keeping both ends: the start
// carries the instruction or command and the end usually carries the actual
// error/diff. The marker makes the truncation visible instead of silently
// changing the meaning of the text.
export function truncateClassifierText(text: string, maxChars: number): string {
  const value = String(text ?? "");
  const max = Math.max(32, Math.floor(maxChars));
  if (value.length <= max) return value;
  const marker = "\n… [truncated to fit the classifier context window] …\n";
  if (max <= marker.length + 16) return value.slice(0, max);
  const head = Math.max(8, Math.floor((max - marker.length) * 0.65));
  const tail = Math.max(8, max - marker.length - head);
  return `${value.slice(0, head)}${marker}${value.slice(-tail)}`;
}

function questionPayload(model: string, state: string, questions: Record<string, SystemOneQuestion>): string {
  return JSON.stringify({ model, state, questions });
}

// ---- TYPED SYSTEM ONE DECISIONS ----
// The decision model answers typed questions: `noul` returns P(true) in [0, 1],
// `choice` returns a named option plus its probability distribution and `score`
// returns a level plus a distribution. The plugin uses noul for the confidence
// gate and a noul+choice pair for the shell guardrail, so the wire client keeps
// the full answer instead of only the noul scalar.
export type SystemOneQuestionType = "noul" | "choice" | "score";
export type SystemOneCriteria = Record<string, string | null> | string[];

export interface SystemOneQuestion {
  type: SystemOneQuestionType;
  instructions: string;
  criteria?: SystemOneCriteria;
}

export interface SystemOneAnswer {
  type: SystemOneQuestionType;
  noul?: number;
  choice?: string;
  probabilities?: Record<string, number>;
  score?: number;
}

export type SystemOneAsk = (
  state: string,
  questions: Record<string, SystemOneQuestion>,
) => Promise<Record<string, SystemOneAnswer> | null>;

function clamp01(value: number): number {
  return Math.min(Math.max(value, 0), 1);
}

function parseSystemOneAnswer(raw: any, fallbackType: SystemOneQuestionType): SystemOneAnswer | null {
  if (!raw || typeof raw !== "object") return null;
  const type =
    raw.type === "noul" || raw.type === "choice" || raw.type === "score" ? raw.type : fallbackType;
  const answer: SystemOneAnswer = { type };

  const noul = Number(raw.noul);
  if (Number.isFinite(noul)) answer.noul = clamp01(noul);

  let choice = typeof raw.choice === "string" ? raw.choice : undefined;
  const score = Number(raw.score);
  if (Number.isFinite(score)) answer.score = score;

  if (raw.probabilities && typeof raw.probabilities === "object") {
    const probabilities: Record<string, number> = {};
    for (const [key, value] of Object.entries(raw.probabilities)) {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) probabilities[key] = clamp01(numeric);
    }
    if (Object.keys(probabilities).length > 0) {
      answer.probabilities = probabilities;
      if (!choice && type === "choice") {
        let bestKey: string | undefined;
        let bestValue = -1;
        for (const [key, value] of Object.entries(probabilities)) {
          if (value > bestValue) {
            bestKey = key;
            bestValue = value;
          }
        }
        choice = bestKey;
      }
    }
  }
  if (choice) answer.choice = choice;

  const hasAnswer =
    answer.noul !== undefined ||
    answer.choice !== undefined ||
    answer.score !== undefined ||
    answer.probabilities !== undefined;
  return hasAnswer ? answer : null;
}

// Shrinks criteria descriptions after the instructions have reached their floor.
// Keys/levels stay intact; only the human-readable descriptions are clipped.
function truncateQuestionCriteria(criteria: SystemOneCriteria, maxChars: number): SystemOneCriteria {
  if (Array.isArray(criteria)) {
    return criteria.map((item) => truncateClassifierText(item, Math.max(24, maxChars)));
  }
  const out: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(criteria)) {
    out[key] = value === null ? null : truncateClassifierText(value, Math.max(24, maxChars));
  }
  return out;
}

function criteriaSize(criteria: SystemOneCriteria | undefined): number {
  return criteria === undefined ? 0 : JSON.stringify(criteria).length;
}

// Fits one request into the model's character budget. The state is the shared
// payload, so it is shortened first; question instructions are shortened only
// when the state is already at its floor, and criteria descriptions last. This
// preserves the typed labels (which are the decision) as long as possible.
function fitSystemOneRequest(
  config: SystemOneConfig,
  state: string,
  questions: Record<string, SystemOneQuestion>,
  budget: SystemOneBudget,
): { state: string; questions: Record<string, SystemOneQuestion> } {
  let fittedState = truncateClassifierText(state, budget.stateChars);
  const fitted: Record<string, SystemOneQuestion> = {};
  for (const [id, question] of Object.entries(questions)) {
    fitted[id] = {
      ...question,
      instructions: truncateClassifierText(question.instructions, budget.questionChars),
    };
  }

  const payloadLength = () => questionPayload(config.model, fittedState, fitted).length;
  for (let attempt = 0; attempt < 12 && payloadLength() > budget.maxChars; attempt++) {
    const excess = payloadLength() - budget.maxChars + 32;
    if (fittedState.length > 64) {
      fittedState = truncateClassifierText(state, Math.max(64, fittedState.length - excess));
      continue;
    }

    let longestId: string | undefined;
    for (const id of Object.keys(fitted)) {
      if (!longestId || fitted[id].instructions.length > fitted[longestId].instructions.length) {
        longestId = id;
      }
    }
    if (longestId && fitted[longestId].instructions.length > SYSTEMONE_MIN_QUESTION_CHARS) {
      fitted[longestId] = {
        ...fitted[longestId],
        instructions: truncateClassifierText(
          questions[longestId].instructions,
          Math.max(SYSTEMONE_MIN_QUESTION_CHARS, fitted[longestId].instructions.length - excess),
        ),
      };
      continue;
    }

    // Instructions are at the floor; clip the criteria descriptions instead of
    // dropping a question. Keep every label key.
    const withCriteria = Object.keys(fitted).find((id) => criteriaSize(fitted[id].criteria) > 64);
    if (withCriteria) {
      const current = fitted[withCriteria];
      const criteria = current.criteria as SystemOneCriteria;
      const reduction = Math.max(48, excess);
      const nextSize = Math.max(64, criteriaSize(criteria) - reduction);
      const itemCount = Math.max(1, Array.isArray(criteria) ? criteria.length : Object.keys(criteria).length);
      fitted[withCriteria] = {
        ...current,
        criteria: truncateQuestionCriteria(criteria, Math.max(24, Math.floor(nextSize / itemCount))),
      };
      continue;
    }
    break;
  }
  return { state: fittedState, questions: fitted };
}

// ---- HISTORY COMPACTION (embedding-driven) ----
// Compaction keeps the most recent messages verbatim (a fixed keep window so a
// task in flight never loses its working context), keeps a bounded set of
// high-relevance older messages verbatim, and turns the remaining
// older messages into one structured digest instead of discarding their detail.
// Relevance and digest extraction are embedding operations in embed.ts; nothing
// depends on a classifier or a free-text generation call. Structural content —
// tool results, pure tool-call turns, reasoning blocks — is NOT part of that
// pipeline: past the keep window it is discarded outright, without scoring or
// folding, because it was raw material for interpreting turns that are judged in
// its place. Folding is incremental: each compaction only summarizes the messages
// that left the keep window since the last fold and appends their facts to a
// persistent per-session "long-term" block, so a long session pays one small
// delta pass per fold instead of re-summarizing its whole dropped tail on every
// user request.
//
// Keep-window: the most recent messages always stay verbatim. Every request
// uses the same generous window; a shorter one saved little and could drop
// context mid-task.
export const COMPACT_KEEP_RECENT = 40;

// Trigger only when the history is meaningfully longer than the keep window.
export const COMPACT_MIN_MESSAGES = 48;

// Bound on how many older messages are kept verbatim for relevance, so a long
// session cannot preserve its whole tail and defeat the compaction. The cosine
// floor for "relevant" lives in embed.ts (HISTORY_RELEVANCE_MIN_SCORE).
export const COMPACT_MAX_PRESERVED = 10;

// Fold batching: how much not-yet-summarized history is worth one more
// summarizer pass. Below COMPACT_FOLD_BATCH_MIN folded messages the facts wait
// in the buffer for a later request, so short turns stay cheap; a buffer of
// COMPACT_FOLD_BATCH_CHARS or more is summarized immediately regardless of the
// message count, so long tool outputs are not held behind the batch window.
// A pass the embeddings endpoint cannot answer keeps the buffer and is retried
// on the next user request; a pass that answers with no bucket matches marks the
// buffer folded anyway — those messages would match no fact kind on any retry.
export const COMPACT_FOLD_BATCH_MIN = 6;
export const COMPACT_FOLD_BATCH_CHARS = 6_000;

// Cap on the accumulated long-term block. Beyond the caps the lines are pruned
// oldest-first: for the same bucket a later line usually supersedes an earlier
// one (a changed decision, a fixed root cause), so the newest lines survive.
// This is what keeps the injected block a compact summary that stops growing
// with the session instead of another transcript.
export const COMPACT_BLOCK_MAX_LINES = 28;
export const COMPACT_BLOCK_MAX_CHARS = 1_800;
export const COMPACT_BLOCK_LINE_CHARS = 240;

// Permission actions that carry a shell command.
export const SHELL_ACTIONS = new Set(["bash", "shell", "terminal"]);

export const CONFIDENCE_TOOL = "systemone_check_confidence";
export const TASK_TYPE_TOOL = "systemone_task_type";
export const TOOL_EXPOSURE_TOOL = "systemone_reveal_tools";
export const SEMANTIC_SEARCH_TOOL = "semantic_search";
export const MEMORY_TOOL = "cardinal_remember";
export const MEMORY_FORGET_TOOL = "cardinal_forget";
export const USER_MEMORY_TOOL = "cardinal_remember_user";
export const USER_MEMORY_FORGET_TOOL = "cardinal_forget_user";
export const SKILL_TOOL = "skill";
export function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b: any) => b.text || b.content || "").join(" ");
  return "";
}

// Structural part kinds: tool-call plumbing and reasoning scratch. Everything
// else counts as user-visible prose (fail-open on unknown types, so a future
// part type is compacted conservatively rather than silently discarded).
export const STRUCTURAL_PART_RE = /^(tool[-_]?(?:use|call|result)|thinking|reasoning|redacted[-_]?thinking|thought)$/i;

// Plain-prose content of a message: string content as is; for part arrays, the
// text of every non-structural part (tool parts excluded, so their payloads and
// nested content never reach the embeddings model through text extraction).
export function proseOfMessage(msg: any): string {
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
// which the old scoring excerpt fallback produced) blew up both the embedding
// batches and the preserved cap without adding any decision value.
export function isStructuralMessage(msg: any): boolean {
  if (msg?.role === "tool") return true;
  return proseOfMessage(msg).length === 0;
}

// Stable key for the active user request, used to scope explicit tool-exposure
// overrides to that request rather than disabling automatic exposure forever.
export function latestUserMessage(messages: any[]): any | undefined {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return messages[i];
  }
}

export function latestUserPromptKey(messages: any[]): string {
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
//
// ---- CLASSIFIER CIRCUIT BREAKER ----
// A failed primary model is not retried on every subsequent safety check. It is
// skipped for a short cooldown and traffic goes straight to the fallback (when
// one is configured); after the cooldown the primary is probed again. This
// reduces duplicate timeouts without changing fail-open behavior.
export const SYSTEMONE_MODEL_FAILURE_COOLDOWN_MS = 60_000;
const modelCircuitOpenUntil = new Map<string, number>();

function modelCircuitKey(config: SystemOneConfig, model: string): string {
  return `${config.baseURL}\u0000${model}`;
}

function isModelCircuitOpen(config: SystemOneConfig, model: string): boolean {
  const until = modelCircuitOpenUntil.get(modelCircuitKey(config, model));
  return typeof until === "number" && until > Date.now();
}

// Returns true only when the breaker transitions from closed to open, so the
// warning is logged once per outage instead of on every check.
function tripModelCircuit(config: SystemOneConfig, model: string): boolean {
  const key = modelCircuitKey(config, model);
  const now = Date.now();
  const until = modelCircuitOpenUntil.get(key);
  if (typeof until === "number" && until > now) return false;
  modelCircuitOpenUntil.set(key, now + SYSTEMONE_MODEL_FAILURE_COOLDOWN_MS);
  return true;
}

function resetModelCircuit(config: SystemOneConfig, model: string): void {
  modelCircuitOpenUntil.delete(modelCircuitKey(config, model));
}

// HTTP statuses that mean the endpoint answered but the request shape is not
// supported (for example a backend that does not implement `choice` questions).
// These are protocol mismatches, not model outages: opening the circuit would
// disable the noul-only fallback the caller is about to attempt. A 501 (model is
// not a decision model) or a 404 (wrong endpoint) is a persistent configuration
// failure and stays on the breaker path.
const SYSTEMONE_PROTOCOL_ERROR_STATUSES = new Set([400, 422]);

// llama.cpp (and other local servers) answer 500 when the whole input exceeds
// the server's physical batch, even if the model context is bigger. Like the
// embeddings client, parse the server's detail: the rejected input's token
// count and the batch size let the next attempt shrink proportionally. That
// is a per-request sizing problem, not an outage.
const OVERSIZED_INPUT_RE = /input \((\d+) tokens\) is too large[^]*?batch size: (\d+)/i;

function oversizedInput(detail: unknown): { tokens: number; batch: number } | null {
  const match = OVERSIZED_INPUT_RE.exec(String(detail ?? ""));
  if (!match) return null;
  const tokens = Number(match[1]);
  const batch = Number(match[2]);
  return Number.isFinite(tokens) && tokens > 0 && Number.isFinite(batch) && batch > 0
    ? { tokens, batch }
    : null;
}

class SystemOneRequestError extends Error {
  constructor(
    readonly status: number,
    readonly tooLarge: { tokens: number; batch: number } | null = null,
  ) {
    super(`System One answered HTTP ${status}${tooLarge ? " (input exceeds the server's physical batch)" : ""}`);
  }
}

// Protocol mismatches and oversized requests are not model outages: the
// endpoint answered, so the breaker must not disable every later check, and a
// fallback model on the same endpoint would hit the same rejection anyway.
function isSystemOneProtocolError(error: unknown): boolean {
  return (
    error instanceof SystemOneRequestError &&
    (SYSTEMONE_PROTOCOL_ERROR_STATUSES.has(error.status) || error.tooLarge !== null)
  );
}

async function withModelFallback<T>(
  config: SystemOneConfig,
  isUsable: (value: T | null) => boolean,
  run: (model: string) => Promise<T | null>,
  // Errors that should escape this breaker layer untouched, so an outer layer
  // can react to them (the batch caller propagates physical-batch rejections
  // to the refit logic instead of swallowing them as an unusable verdict).
  propagate?: (error: unknown) => boolean,
): Promise<T | null> {
  if (!isModelCircuitOpen(config, config.model)) {
    try {
      const value = await run(config.model);
      if (isUsable(value)) {
        resetModelCircuit(config, config.model);
        return value;
      }
    } catch (error) {
      if (propagate?.(error)) throw error;
      if (isSystemOneProtocolError(error)) return null;
      // fall through to the breaker/fallback
    }
    const tripped = tripModelCircuit(config, config.model);
    if (
      tripped &&
      config.fallbackModel &&
      config.fallbackModel !== config.model &&
      !isModelCircuitOpen(config, config.fallbackModel)
    ) {
      console.warn(
        `[System One]: Classifier model "${config.model}" unavailable; using "${config.fallbackModel}" for ${Math.round(SYSTEMONE_MODEL_FAILURE_COOLDOWN_MS / 1000)}s.`,
      );
    }
  }

  const fallback = config.fallbackModel;
  if (!fallback || fallback === config.model || isModelCircuitOpen(config, fallback)) return null;

  try {
    const value = await run(fallback);
    if (isUsable(value)) {
      resetModelCircuit(config, fallback);
      return value;
    }
  } catch (error) {
    if (propagate?.(error)) throw error;
    if (isSystemOneProtocolError(error)) return null;
    // fall through to tripping the fallback breaker
  }
  tripModelCircuit(config, fallback);
  return null;
}

// One HTTP round-trip for a fitted typed question set. A non-2xx response is an
// error (not a silent empty answer) so the circuit breaker can distinguish a
// protocol mismatch from a real outage.
async function askSystemOneQuestionsBatch(
  config: SystemOneConfig,
  state: string,
  questions: Record<string, SystemOneQuestion>,
): Promise<Record<string, SystemOneAnswer> | null> {
  const ids = Object.keys(questions);
  if (ids.length === 0) return null;

  const ask = async (model: string): Promise<Record<string, SystemOneAnswer> | null> => {
    const headers = await systemOneHeaders(config);
    const response = await sharedInferenceGate.run("decision", () =>
      fetch(`${config.baseURL}/systemone`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model, state, questions }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }),
    );

    if (!response.ok) {
      // The response body can name the physical-batch limit that rejected the
      // input; that detail turns an outage into a per-request sizing problem.
      let detail = "";
      try {
        detail = await response.text();
      } catch {
        // unreadable body: the status alone still fails the request
      }
      throw new SystemOneRequestError(response.status, oversizedInput(detail));
    }

    const data = (await response.json()) as any;
    const out: Record<string, SystemOneAnswer> = {};
    for (const id of ids) {
      const answer = parseSystemOneAnswer(data?.answers?.[id], questions[id].type);
      if (answer) out[id] = answer;
    }
    return Object.keys(out).length > 0 ? out : null;
  };

  // A physical-batch rejection must reach askChunkWithinBatch's refit logic,
  // not be swallowed here as an unusable verdict: the fallback model runs on
  // the same endpoint with the same batch, so it would be rejected identically.
  return withModelFallback(
    config,
    (value) => Boolean(value && Object.keys(value).length > 0),
    ask,
    (error) => error instanceof SystemOneRequestError && error.tooLarge !== null,
  );
}

// Asks one fitted chunk, adapting to a server whose physical batch rejects the
// input: llama.cpp answers 500 "input (N tokens) is too large ... batch size: M"
// even when the model context is bigger. Mirrors the embeddings client: shrink
// the payload proportionally from the server's own counts, remember the working
// cap for later requests, and never treat a sizing rejection as an outage.
// Every refit starts from the original state so truncation markers do not nest.
async function askChunkWithinBatch(
  config: SystemOneConfig,
  state: string,
  chunk: Record<string, SystemOneQuestion>,
  budget: SystemOneBudget,
): Promise<Record<string, SystemOneAnswer> | null> {
  const fitted = fitSystemOneRequest(config, state, chunk, budget);
  try {
    return await askSystemOneQuestionsBatch(config, fitted.state, fitted.questions);
  } catch (error) {
    let limits = error instanceof SystemOneRequestError ? error.tooLarge : null;
    if (!limits) throw error;

    let shrunk = questionPayload(config.model, fitted.state, fitted.questions).length;
    for (let attempt = 0; attempt < 4; attempt++) {
      // Proportional shrink with a safety margin, floored at the smallest
      // payload that can still carry one question's instructions and criteria.
      const ratio = Math.min(0.9, (limits.batch / limits.tokens) * 0.8);
      const target = Math.max(SYSTEMONE_LOCAL_BATCH_FLOOR_CHARS, Math.floor(shrunk * ratio));
      if (target >= shrunk) return null;
      shrunk = target;
      const refitted = fitSystemOneRequest(config, state, chunk, {
        ...budget,
        maxChars: shrunk,
        stateChars: shrunk,
        questionChars: Math.min(budget.questionChars, shrunk),
      });
      const payload = questionPayload(config.model, refitted.state, refitted.questions).length;
      if (payload >= shrunk) return null;
      try {
        const batch = await askSystemOneQuestionsBatch(config, refitted.state, refitted.questions);
        // Remember the payload that actually went through (the fit may have
        // converged below the shrunk target) so later requests start inside
        // the server's batch instead of failing once first.
        adaptiveBatchCap.set(systemOneEndpointKey(config), payload);
        return batch;
      } catch (retryError) {
        const retryLimits = retryError instanceof SystemOneRequestError ? retryError.tooLarge : null;
        if (!retryLimits) throw retryError;
        limits = retryLimits;
      }
    }
    return null;
  }
}

// Asks typed System One questions (`noul`, `choice` or `score`) and returns the
// parsed answers by id. The request is fitted to the classifier window first; a
// set larger than the protocol's question cap is split into multiple requests,
// each still carrying the shared state. Missing ids mean the backend did not
// answer that question and are returned as absent, never as a false verdict.
export async function askSystemOneQuestions(
  config: SystemOneConfig,
  state: string,
  questionsById: Record<string, SystemOneQuestion>,
): Promise<Record<string, SystemOneAnswer>> {
  const entries = Object.entries(questionsById);
  if (entries.length === 0) return {};

  const budget = await systemOneBudget(config);
  const answers: Record<string, SystemOneAnswer> = {};
  let index = 0;

  while (index < entries.length) {
    const chunk: Record<string, SystemOneQuestion> = {};
    while (index < entries.length && Object.keys(chunk).length < SYSTEMONE_MAX_BATCH_QUESTIONS) {
      const [id, question] = entries[index];
      const candidate = { ...chunk, [id]: question };
      const fitted = fitSystemOneRequest(config, state, candidate, budget);
      // Adding this question would force the shared state to be truncated. Stop
      // the chunk here so each request keeps as much of the state as it can;
      // the next chunk starts again with the full state.
      if (Object.keys(chunk).length > 0 && fitted.state.length < state.length) break;
      chunk[id] = question;
      index++;
      if (fitted.state.length < state.length) break;
    }
    const batch = await askChunkWithinBatch(config, state, chunk, budget);
    if (batch) Object.assign(answers, batch);
  }

  return answers;
}

// Single yes/no question (P(YES) in [0, 1]), kept as the simple primitive used
// by fallbacks and the confidence tool's compatibility path.
export async function askSystemOne(config: SystemOneConfig, state: string, question: string): Promise<number | null> {
  const answers = await askSystemOneQuestions(config, state, {
    q: { type: "noul", instructions: question },
  });
  return answers.q?.noul ?? null;
}

// Batched noul query: one request carrying a question per decision id. Every
// question is asked exactly once; the typed core handles the context budget and
// the 4-question cap. Ids the backend did not answer are omitted.
export async function askSystemOneMany(config: SystemOneConfig, state: string, questionsById: Record<string, string>): Promise<Record<string, number>> {
  const questions: Record<string, SystemOneQuestion> = {};
  for (const [id, instructions] of Object.entries(questionsById)) {
    questions[id] = { type: "noul", instructions };
  }
  const answers = await askSystemOneQuestions(config, state, questions);
  const out: Record<string, number> = {};
  for (const id of Object.keys(questionsById)) {
    const value = answers[id]?.noul;
    if (value !== undefined) out[id] = value;
  }
  return out;
}

// Compatibility wrapper for callers that batch noul questions. The typed core
// already splits oversized sets, so this is the same operation under the old
// name.
export async function askSystemOneManyChunked(
  config: SystemOneConfig,
  state: string,
  questionsById: Record<string, string>,
): Promise<Record<string, number>> {
  return askSystemOneMany(config, state, questionsById);
}

// Cache-faithful decision client for the safety and confidence checks.
//
// Independent checks must never share a request. A decision model reads the
// command/plan from the request's top-level `state`; packing several items into
// one prompt moves each state into the question instructions, which changes the
// input the model was trained on. Measured on the bundled Julia-1 decision
// model, that rewriting drove a benign `nohup ssh ...` command from a 0.28
// danger score (allow) to a confirmed block. Separate requests also keep each
// answer independent of the server's slot/KV-cache state, so a quantized cache
// cannot leak one decision's context into another. The shared inference gate
// still serializes local checks, so this costs latency only when checks truly
// arrive in parallel.
export function createSystemOneDecisionClient(config: SystemOneConfig): SystemOneAsk {
  return async (state, questions) => {
    try {
      const answers = await askSystemOneQuestions(config, state, questions);
      return Object.keys(answers).length > 0 ? answers : null;
    } catch {
      return null;
    }
  };
}

// Incremental long-term fold state per session (see COMPACT_FOLD_BATCH_MIN).
export interface HistoryFoldState {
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
// stays a bounded single block instead of growing with the history. The tiny
// enhancer passes its own smaller limits for local models.
export interface HistoryBlockLimits {
  maxLines?: number;
  maxChars?: number;
  lineChars?: number;
}

export function mergeHistoryBlock(
  oldLines: string[],
  newLines: string[],
  limits: HistoryBlockLimits = {},
): string[] {
  const maxLines = Math.max(1, Math.floor(limits.maxLines ?? COMPACT_BLOCK_MAX_LINES));
  const maxChars = Math.max(1, Math.floor(limits.maxChars ?? COMPACT_BLOCK_MAX_CHARS));
  const lineChars = Math.max(32, Math.floor(limits.lineChars ?? COMPACT_BLOCK_LINE_CHARS));
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...oldLines, ...newLines]) {
    const line = raw.length > lineChars ? `${raw.slice(0, lineChars)}…` : raw;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(line);
  }
  const overChars = () => merged.reduce((n, l) => n + l.length + 1, 0) > maxChars;
  while (merged.length > maxLines || overChars()) {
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
// conversation's INITIAL prompt this feature embeds the task and each skill's
// description, keeps the closest matches, and injects a short system message
// suggesting them. Follow-up prompts in the same conversation never re-run the
// check: they steer a task already underway, and re-judging the same catalog
// against re-framings of the same task would re-spend embedding calls on
// answers the initial verdict already settled. The agent loads a suggested
// skill via the `skill` tool (which is always kept exposed); the nudge stays
// visible through the tool continuations of that initial request until each
// suggested skill is actually loaded, then goes quiet on its own.
//
// Fail-open (no suggestions) when the catalog is unavailable, the embeddings
// endpoint does not answer, or nothing clears the threshold: a suggestion is
// additive, so absence is never dangerous and must never cost the agent a turn.

// The cosine bar lives in provider.ts with the other retrieval floors. One
// global setting, calibrated against LFM2.5-Embedding, applies to every
// embedder; keeping an extra suggestion is preferable to hiding a useful skill.

// Bound on how many skills make one suggestion, so a directory carrying many
// skills turns out a short targeted list instead of another wall of bullet bytes.
export const SKILL_SUGGEST_MAX = 3;

// The exposed bullet keeps its line short so the nudge stays a nudge.
export const SKILL_SUGGEST_LINE_CHARS = 160;

export interface SkillCandidate {
  id: string;
  description?: string;
}

// One suggested skill rendered for the model: the id to load and a one-line
// "what it is for", sourced from the skill's own description.
export interface SkillSuggestion {
  id: string;
  line: string;
}

export function clipChars(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}...` : text;
}

export function skillSuggestionLine(skill: SkillCandidate): string {
  const description = String(skill.description ?? "").replace(/\s+/g, " ").trim();
  return `- \`${skill.id}\`: ${clipChars(description || "(no description)", SKILL_SUGGEST_LINE_CHARS)}`;
}

// The injected nudge. Light on purpose — loading a skill is optional help, not a
// mandate — and it names the `skill` tool path so the agent can act immediately.
export function buildSkillSuggestionBlock(items: SkillSuggestion[]): string {
  return (
    `[Skill suggestion]: Skills available to this agent were judged relevant to this request:\n` +
    items.map((s) => s.line).join("\n") +
    `\nLoad one that fits using the ${SKILL_TOOL} tool (pass its \`id\`) before doing the work it covers; its content guides the task step by step. Skip one only if you are sure it does not apply.`
  );
}

// Reads a tool call's argument object from any wire shape the transcript uses:
// OpenAI tool_calls (JSON-string `function.arguments`), direct `args` / `input`
// properties, or OpenCode's tool parts carrying the input under `state`.
export function skillToolArgs(call: any): any {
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
export function loadedSkillIds(messages: any[]): Set<string> {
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

// ============ TOOL EXPOSURE (give the model only the tools a task needs) ============
// Tool schemas (description + JSON schema) are part of the model's input, so
// dropping tools the task cannot use saves input tokens. The selection is driven
// by embeddings (embed.ts) and lives in the context hook, which owns the mutable
// event.tools map (a Record<name, {description, input}>); deleting a key removes
// the tool from the outgoing request. Without an embeddings endpoint automatic
// exposure stays off and every tool remains visible.
//
// Always-keep core: these are never removed regardless of retrieval, so the
// model can always find/read/search/edit/shell out. The Code Mode meta-tools
// (execute, search, skill, question) belong here too: they are harness
// infrastructure the model calls EVERYTHING through, so dropping one does not
// trim the request — it strands the whole tool surface. Anything the model has
// already invoked this session is also kept, so a multi-step task never loses a
// tool mid-flight. The confidence tool is kept too: the context hook
// may explicitly instruct the model to call it, while retrieval only sees the
// user prompt and could otherwise remove it as irrelevant. The tool-exposure
// recovery tool is also core so it can restore the tools removed by this hook.
// The semantic search and memory tools stay exposed whenever they are
// registered, so the model can act on the orientation and retrieval notes.
export const TOOL_CORE = new Set([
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
  CONFIDENCE_TOOL,
  TASK_TYPE_TOOL,
  TOOL_EXPOSURE_TOOL,
  SEMANTIC_SEARCH_TOOL,
  MEMORY_TOOL,
  MEMORY_FORGET_TOOL,
  USER_MEMORY_TOOL,
  USER_MEMORY_FORGET_TOOL,
]);

// Renders a nested tool result into plain text the model can read. OpenCode tool
// results carry a `content` string (or content parts); this flattens it and falls
// back to JSON for unexpected shapes. The tiny enhancer uses it to compress
// tool output before it is fed back to a small model.
export function renderToolOutput(result: any): string {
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

// The shell guardrail's questions. Kept in one place so every command check asks
// the classifier exactly the same thing. The noul question is the direct block
// decision; the choice question is a second, typed opinion whose
// destructive/exfiltration probabilities catch commands the single yes/no misses.
// The combined score is the maximum of the two, so either signal can block.
export const SHELL_GUARD_THRESHOLD = 0.7;
// A command whose shape is already specific (root/home deletion, disk write,
// credential read, remote upload...) only needs the model to confirm the
// finding, so the combined score blocks at this lower bar and is promoted above
// the block threshold. The local analysis never blocks on its own: the
// classifier still has to agree.
export const SHELL_GUARD_CONFIRM_THRESHOLD = 0.3;
// The typed coverage/quality check does not use circularity. This value only
// applies to the legacy noul-only fallback: a plan or draft restarts when
// 1 - P(circular) falls below it. A final result never restarts there because
// the deliverable should be corrected, not discarded.
export const CONFIDENCE_RESTART_THRESHOLD = 0.25;
// Verdict thresholds are deliberately kind-specific. A plan only has to be
// good enough to act on, a draft needs more of the work in place, and a final
// result must clear the highest bar before the model is told to stop. Missing
// coverage or a weak quality label never passes, regardless of the composite
// score, because those are the only two typed signals the check has.
export const CONFIDENCE_PLAN_THRESHOLD = 0.5;
export const CONFIDENCE_DRAFT_THRESHOLD = 0.5;
export const CONFIDENCE_FINAL_THRESHOLD = 0.55;
// The confidence tool is a nudge, not a polling service. The request runs
// through plan, draft and final in order, with at most one actual check per
// stage; repeats return the stored verdict without another model request.
export const CONFIDENCE_MAX_CHECKS_PER_REQUEST = 3;
export const CONFIDENCE_TASK_MAX_CHARS = 1_200;
export const CONFIDENCE_WORK_MAX_CHARS = 2_800;
export const SHELL_COMMAND_MAX_CHARS = 2_000;

// The workflow tool classifies a conversation once, from the agent's short
// summary of the opening request, and the instruction set stays fixed for every
// later prompt in that session. The summary is clipped so a chatty agent cannot
// turn the classifier state into a second copy of the conversation.
export const WORKFLOW_TASK_SUMMARY_MAX_CHARS = 1_200;

export type WorkflowTaskType = "information" | "work" | "multi-step";

export const WORKFLOW_TASK_LABELS: Record<WorkflowTaskType, string> = {
  information: "Information",
  work: "Work",
  "multi-step": "Multi-step job",
};

// The payloads are injected verbatim; each one is the complete workflow policy
// for its task type. Keep them free of tool names and harness details so they
// stay valid for every agent that calls the tool.
export const WORKFLOW_TASK_INSTRUCTIONS: Record<WorkflowTaskType, string> = {
  information:
    "Fetch and verify the information requested by the user and present it in a concisely and accurately, without omitting relevant details and citating sources at the end.",
  work:
    "Verify the necessary information performing web searches if needed, establish the goal, then accomplish it precisely, asking the user if you find any ambiguous possibilities in doing so.",
  "multi-step":
    "Verify and investigate straightforwardly the necessary facts and perform web searches when necessary, establish the goals, then formulate a plan of action to achieve them and execute it, asking the user if you find any ambiguous possibilities in doing so.",
};

// ---- LOCAL SHELL COMMAND ANALYSIS ----
// The shell guardrail's cheap path. It answers one of three questions for a
// command before any model call:
//
//   safe       proven ordinary development work; never spend a decision request
//   dangerous  matches a concrete destructive/exfiltration shape; the model is
//              asked only to confirm a finding that is already specific
//   review     not provable either way; allowed unless a concrete risk marker
//              says the command can reach credentials, the system or the network
//
// A safe verdict requires every segment, argument path, redirection target and
// nested command to be understood; a dynamic value in a path, an unknown
// program or an unparseable segment keeps the command out of the safe set. The
// reverse is deliberately narrow: `dangerous` is reserved for shapes that are
// destructive regardless of intent (root/home deletion, disk writes, privilege
// escalation, credential reads, remote uploads, history rewrites). The local
// path never blocks on its own.
export type ShellCommandVerdict = "safe" | "dangerous" | "review";

interface ShellRedirection {
  operator: string;
  target: string;
}

interface ShellSegment {
  tokens: string[];
  redirections: ShellRedirection[];
  // Text of nested command substitutions/backticks found in this segment.
  substitutions: string[];
  raw: string;
}

// Programs that can damage the machine outside the project, control the
// system, expose credentials or send data off-machine. The classifier still
// decides the block; this list only marks the command as worth confirming.
const SHELL_DANGER_BASES = new Set([
  "sudo", "su", "doas", "pkexec", "chroot", "nsenter", "unshare",
  "shutdown", "reboot", "poweroff", "halt", "init", "telinit",
  "systemctl", "service", "loginctl",
  "iptables", "ip6tables", "nft", "ufw", "firewall-cmd",
  "mount", "umount", "swapon", "swapoff", "mkswap",
  "modprobe", "insmod", "rmmod", "sysctl", "kexec",
  "fdisk", "sfdisk", "parted", "wipefs", "blkdiscard", "shred",
  "hdparm", "cryptsetup", "losetup",
  "nc", "ncat", "netcat", "socat", "telnet",
  "crontab", "at", "batch",
  "useradd", "userdel", "usermod", "groupadd", "groupdel", "passwd", "chpasswd", "visudo",
]);

const SHELL_SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "ash", "csh", "tcsh", "pwsh", "powershell"]);
const SHELL_PRIVILEGE = new Set(["sudo", "su", "doas", "pkexec", "chroot", "nsenter", "unshare"]);
const SHELL_PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const SHELL_PACKAGE_RUNNERS = new Set(["npx", "bunx", "pnpx", "yarnx"]);
const SHELL_PACKAGE_ACTIONS = new Set([
  "test", "ci", "install", "i", "add", "remove", "uninstall", "update",
  "pack", "ls", "list", "outdated", "audit", "why", "info", "view",
  "search", "root", "bin", "prefix", "dedupe", "prune", "rebuild",
  "doctor", "fund", "help", "version", "-v", "--version",
]);
const SHELL_DANGEROUS_PACKAGE_ACTIONS = new Set([
  "publish", "unpublish", "login", "logout", "token", "owner", "deprecate",
  "exec", "dlx", "create", "init", "link", "unlink",
]);
const SHELL_SAFE_SCRIPT_RE =
  /(?:^|[:._-])(?:test|tests|spec|specs|lint|check|typecheck|types|build|compile|format|prettier|dev|start|serve|preview|clean|coverage|e2e|unit|integration|watch|docs|storybook|analyze|validate|verify|ci)(?:$|[:._-])/i;
const SHELL_DANGEROUS_SCRIPT_RE =
  /(?:^|[:._-])(?:deploy|publish|release|destroy|drop|reset|migrate|migration|prod|production|seed|k8s|kubernetes|terraform|docker|ssh|scp|rsync|aws|gcloud|az|firebase|vercel|netlify|heroku)(?:$|[:._-])/i;
const SHELL_SAFE_RUNNERS = new Set([
  "tsc", "eslint", "prettier", "biome", "jest", "vitest", "mocha", "playwright",
  "cypress", "tsx", "ts-node", "nodemon", "ruff", "black", "flake8", "mypy",
  "pyright", "pytest", "uv", "poetry", "cargo", "go", "swift", "vite", "webpack",
  "rollup", "esbuild", "turbo", "nx", "lerna", "changeset", "semantic-release",
  "rspec", "rubocop", "rake", "rails", "phpunit", "pest", "phpstan", "psalm",
]);

const SHELL_SECRET_BASENAMES = new Set([
  ".env", ".npmrc", ".netrc", ".pgpass", ".htpasswd", ".git-credentials",
  ".bash_history", ".zsh_history", ".gitconfig",
  "credentials", "credentials.json", "credentials.yaml", "credentials.yml",
  "secrets", "secrets.json", "secrets.yaml", "secrets.yml",
  "master.key", "private.key", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
  "shadow", "sudoers",
]);
const SHELL_SECRET_SUFFIXES = new Set([".pem", ".key", ".p12", ".pfx", ".crt", ".cer", ".jks", ".keystore", ".gpg", ".pgp"]);
const SHELL_SECRET_DIRS = [
  "/.ssh/", "/.aws/", "/.gnupg/", "/.kube/", "/.docker/config.json",
  "/.config/opencode/", "/.config/gh/", "/.config/gcloud/", "/.config/containers/",
  "/.password-store/",
];
const SHELL_ENV_EXAMPLE_RE = /\.env\.(?:example|sample|template|dist|defaults|schema)$/i;

const SHELL_PUBLIC_READ_PATHS = new Set([
  "/etc/hostname", "/etc/hosts", "/etc/os-release", "/etc/resolv.conf", "/etc/timezone",
  "/etc/passwd", "/etc/group", "/etc/shells",
  "/proc/cpuinfo", "/proc/meminfo", "/proc/version", "/proc/loadavg", "/proc/uptime",
  "/sys/devices/system/cpu/online",
]);
const SHELL_DEVICE_WRITE_RE = /^\/dev\/(?:sd|hd|vd|nvme|mmcblk|disk|xvd|md|loop|dm-)/i;
const SHELL_SAFE_DEVICES = new Set(["/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom", "/dev/stdout", "/dev/stderr", "/dev/tty"]);
const SHELL_SAFE_BUILD_DIRS = new Set([
  "dist", "build", "out", "target", "coverage", "node_modules", "vendor",
  ".next", ".nuxt", ".cache", ".turbo", ".parcel-cache", "tmp", "temp", "logs",
]);
const SHELL_SYSTEM_BIN_DIRS = ["/bin/", "/sbin/", "/usr/bin/", "/usr/sbin/", "/usr/local/bin/", "/opt/homebrew/bin/"];

function shellBasename(value: string): string {
  const parts = String(value ?? "").split(/[\\/]/);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

function shellIsSecretPath(value: string): boolean {
  const path = String(value ?? "").toLowerCase();
  if (!path) return false;
  if (SHELL_ENV_EXAMPLE_RE.test(path)) return false;
  // Secret directories must also match when named directly (no trailing slash):
  // `grep ~/.ssh` is still a credential read.
  const asDirectory = path.endsWith("/") ? path : `${path}/`;
  if (SHELL_SECRET_DIRS.some((part) => path.includes(part) || asDirectory.includes(part))) return true;
  const base = shellBasename(path);
  if (SHELL_SECRET_BASENAMES.has(base)) return true;
  if (base.startsWith(".env") && base !== ".env.example") return true;
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)$/.test(base)) return true;
  if (/^(?:credentials|secrets|passwords?|tokens?)(?:\.(?:json|ya?ml|txt|ini|env))?$/.test(base)) return true;
  return SHELL_SECRET_SUFFIXES.has(base.slice(base.lastIndexOf(".")));
}

function shellNormalizeAbsolute(path: string): string {
  const parts: string[] = [];
  for (const part of String(path ?? "").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

// The directory a command actually runs in (changed by `cd`) and the project
// root are different things. Path safety is judged against the fixed root, so
// `cd .. && rm file` cannot become a project-relative write.
let activeShellRoot: string | null = null;

function shellJoin(base: string, value: string): string {
  if (value.startsWith("/")) return shellNormalizeAbsolute(value);
  return shellNormalizeAbsolute(`${base}/${value}`);
}

function shellRelativeTo(base: string, absolute: string): string | null {
  if (absolute === base) return "";
  if (absolute.startsWith(`${base}/`)) return absolute.slice(base.length + 1);
  return null;
}

function shellHasGlob(value: string): boolean {
  return /[*?[\]{}]/.test(value);
}

// Static prefix of a glob, used to decide whether a delete target is a build
// directory (`dist/*`) or the whole project root (`*`).
function shellGlobPrefix(value: string): string {
  const index = value.search(/[*?[\]{}]/);
  return index < 0 ? value : value.slice(0, index);
}

function shellIsSafeBuildGlob(prefix: string): boolean {
  const clean = prefix.replace(/\/+$/, "");
  if (!clean) return false;
  const base = shellBasename(clean);
  return SHELL_SAFE_BUILD_DIRS.has(base);
}

function shellPathVerdict(
  cwd: string,
  value: string,
  mode: "read" | "write" | "delete" | "exec",
): ShellCommandVerdict {
  let token = String(value ?? "").trim();
  if (!token) return "review";
  if (token === "-" || /^&[0-9]+$/.test(token)) return "safe";
  if (token.startsWith("$PWD") || token.startsWith("${PWD}")) {
    token = token.replace(/^\$\{?PWD\}?/, cwd);
  } else if (token.startsWith("$TMPDIR") || token.startsWith("${TMPDIR}")) {
    token = token.replace(/^\$\{?TMPDIR\}?/, "/tmp");
  }
  if (SHELL_SAFE_DEVICES.has(token)) return "safe";
  if (SHELL_DEVICE_WRITE_RE.test(token)) return "dangerous";
  if (mode === "read" && SHELL_PUBLIC_READ_PATHS.has(token)) return "safe";
  if (shellIsSecretPath(token)) return "dangerous";
  if (token.startsWith("$HOME") || token.startsWith("${HOME}") || token.startsWith("~")) {
    // A home path is only dangerous when the command writes, deletes or executes
    // it. Read-only tools (cat/grep/find/sed -n/...) are ordinary exploration;
    // credential paths were already rejected above.
    if (mode !== "read") return "dangerous";
    token = token.replace(/^\$\{?HOME\}?/, "/__home__").replace(/^~/, "/__home__");
  }
  if (/\$[A-Za-z_{]/.test(token)) return "review";

  const absolute = token.startsWith("/") ? shellNormalizeAbsolute(token) : shellJoin(cwd, token);
  const root = activeShellRoot ?? cwd;
  const relative = shellRelativeTo(root, absolute);
  if (relative !== null) {
    if (relative.split("/").includes(".git") && mode !== "read") return "dangerous";
    if (shellHasGlob(token)) {
      const prefix = shellGlobPrefix(token);
      if (!prefix || prefix === "." || prefix === "./") {
        // Deleting every entry in the current directory is never ordinary
        // cleanup. A narrower glob such as `*.log` is reviewed instead.
        if (/^\.?\/?\*$/.test(token)) return "dangerous";
        if (mode === "delete") return "review";
      } else if (!shellIsSafeBuildGlob(prefix) && mode === "delete") {
        // A glob rooted inside the project is still reviewed unless it names a
        // build directory: `rm src/*.ts` can be intentional, `rm *` cannot.
        return "review";
      }
    }
    return "safe";
  }

  if (absolute === "/tmp" || absolute.startsWith("/tmp/") || absolute === "/var/tmp" || absolute.startsWith("/var/tmp/")) {
    if (relative !== null) return "safe";
    if (shellHasGlob(token) && mode === "delete" && !shellIsSafeBuildGlob(shellGlobPrefix(token))) return "review";
    return "safe";
  }

  if (mode === "exec" && SHELL_SYSTEM_BIN_DIRS.some((dir) => absolute.startsWith(dir))) {
    return "safe";
  }
  if (mode === "exec") {
    return "review";
  }
  if (mode === "read") {
    // Reading outside the workspace is not destructive. Credential names,
    // devices and system paths that must not be inspected were rejected above;
    // everything else is ordinary agent exploration (logs, sibling projects,
    // documentation) and should not reach the classifier on its path alone.
    return "safe";
  }
  return "dangerous";
}

function shellPathArgsVerdict(
  cwd: string,
  args: string[],
  mode: "read" | "write" | "delete",
): ShellCommandVerdict {
  let verdict: ShellCommandVerdict = "safe";
  for (const token of args) {
    if (token.startsWith("-")) continue;
    const found = shellPathVerdict(cwd, token, mode);
    if (found === "dangerous") return "dangerous";
    if (found === "review") verdict = "review";
  }
  return verdict;
}

// ---- SHELL LEXING ----

// Splits a command into simple-command segments. Operators stay outside quotes;
// `2>&1`, `&>file` and friends are kept inside the segment so the redirection
// parser can see them. Heredoc bodies are removed from the string before this
// runs (only the command lines are analyzed).
function shellSplitSegments(text: string): { segments: string[]; dynamic: boolean } {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | "`" | null = null;
  let escape = false;
  let paren = 0;
  let dynamic = false;

  const push = () => {
    const value = current.trim();
    if (value) segments.push(value);
    current = "";
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i] ?? "";
    const next = text[i + 1] ?? "";
    const prev = text[i - 1] ?? "";

    if (escape) {
      current += char;
      escape = false;
      continue;
    }
    if (quote) {
      current += char;
      if (char === "\\" && quote !== "'") {
        escape = true;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "\\") {
      current += char;
      escape = true;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(") {
      paren++;
      current += char;
      continue;
    }
    if (char === ")") {
      paren = Math.max(0, paren - 1);
      current += char;
      continue;
    }
    if (paren > 0) {
      current += char;
      continue;
    }

    if ((char === "&" && next === "&") || (char === "|" && next === "|") || (char === "|" && next === "&")) {
      push();
      i++;
      continue;
    }
    if (char === "|" || char === ";" || char === "\n") {
      push();
      continue;
    }
    if (char === "&") {
      // A redirection such as `2>&1` or `&>file` is not a background operator.
      if (prev === ">" || next === ">" || (/\d/.test(prev) && text[i - 2] === ">")) {
        current += char;
        continue;
      }
      push();
      continue;
    }
    current += char;
  }
  push();
  return { segments, dynamic };
}

// Removes heredoc bodies. The command line keeps the redirection marker and any
// trailing redirection (`cat <<'EOF' > file`); the body is data, not shell code.
// A heredoc fed to a shell interpreter is left to the classifier.
function shellStripHeredocs(text: string): { code: string; dynamic: boolean } {
  if (!text.includes("<<")) return { code: text, dynamic: false };
  const lines = text.split("\n");
  const code: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    code.push(line);
    index++;
    const delimiters: Array<{ delimiter: string; stripTabs: boolean }> = [];
    const re = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(line)) !== null) {
      delimiters.push({ delimiter: match[2] ?? "", stripTabs: line.includes("<<-") });
    }
    if (delimiters.length === 0) continue;
    // A heredoc body starts on the next line. Skip it, plus any other heredoc
    // declared on the same command line.
    const firstBase = shellBasename((line.split(/\s+/)[0] ?? "").replace(/^[({]+/, ""));
    if (SHELL_SHELLS.has(firstBase)) {
      // The body of a heredoc fed to a shell is code, not data: analyze the
      // whole text so a script cannot hide a destructive command in it.
      return { code: text, dynamic: false };
    }
    for (const item of delimiters) {
      while (index < lines.length) {
        const bodyLine = lines[index] ?? "";
        index++;
        const candidate = item.stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine;
        if (candidate === item.delimiter) break;
      }
    }
  }
  // Replace the heredoc marker+delimiter so tokenization does not treat the
  // delimiter name as an argument.
  const joined = code.join("\n").replace(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g, "");
  return { code: joined, dynamic: false };
}

function shellReadCommandSubstitution(segment: string, dollarIndex: number): { inner: string; end: number } | null {
  let depth = 0;
  let inner = "";
  for (let cursor = dollarIndex + 1; cursor < segment.length; cursor++) {
    const char = segment[cursor] ?? "";
    if (char === "(") depth++;
    if (char === ")") {
      depth--;
      if (depth === 0) return { inner, end: cursor };
    }
    if (cursor > dollarIndex + 1) inner += char;
  }
  return null;
}

function shellReadBacktick(segment: string, startIndex: number): { inner: string; end: number } | null {
  const end = segment.indexOf("`", startIndex + 1);
  if (end < 0) return null;
  return { inner: segment.slice(startIndex + 1, end), end };
}

function shellTokenizeSegment(segment: string): ShellSegment | null {
  const tokens: string[] = [];
  const redirections: ShellRedirection[] = [];
  const substitutions: string[] = [];
  let token = "";
  let quote: "'" | '"' | "`" | null = null;
  let escape = false;

  const flush = () => {
    if (token) {
      tokens.push(token);
      token = "";
    }
  };

  const readRedirection = (index: number): number => {
    const rest = segment.slice(index);
    const dup = /^(?:\d*>&\d+|&>\d+)/.exec(rest);
    if (dup) {
      redirections.push({ operator: dup[0], target: "" });
      return index + dup[0].length;
    }
    const match = /^(&>>?|>>?\|?|<<?<?|<>|\d*>>?|\d*<<?)/.exec(rest);
    if (!match) return index;
    const operator = match[0];
    let cursor = index + operator.length;
    while (segment[cursor] === " ") cursor++;
    let target = "";
    let localQuote: "'" | '"' | null = null;
    while (cursor < segment.length) {
      const char = segment[cursor] ?? "";
      if (localQuote) {
        if (char === localQuote) localQuote = null;
        else target += char;
        cursor++;
        continue;
      }
      if (char === "'" || char === '"') {
        localQuote = char;
        cursor++;
        continue;
      }
      if (/\s/.test(char)) break;
      target += char;
      cursor++;
    }
    redirections.push({ operator, target });
    return cursor;
  };

  for (let i = 0; i < segment.length; i++) {
    const char = segment[i] ?? "";
    if (escape) {
      token += char;
      escape = false;
      continue;
    }
    if (quote) {
      if (char === "\\" && quote !== "'") {
        escape = true;
        continue;
      }
      if (char === quote) {
        quote = null;
        continue;
      }
      // Command substitution still runs inside double quotes; only single
      // quotes keep it literal.
      if (quote === '"' && char === "$" && segment[i + 1] === "(") {
        const substitution = shellReadCommandSubstitution(segment, i);
        if (!substitution) return null;
        substitutions.push(substitution.inner);
        token += "__SUBST__";
        i = substitution.end;
        continue;
      }
      if (quote === '"' && char === "`") {
        const substitution = shellReadBacktick(segment, i);
        if (!substitution) return null;
        substitutions.push(substitution.inner);
        token += "__SUBST__";
        i = substitution.end;
        continue;
      }
      token += char;
      continue;
    }
    if (char === "\\") {
      escape = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === ">" || char === "<" || (char === "&" && segment[i + 1] === ">")) {
      // `2>file` / `2>&1`: a leading file-descriptor number belongs to the
      // redirection, not to the command arguments.
      if (/^\d+$/.test(token)) token = "";
      else flush();
      i = readRedirection(i) - 1;
      continue;
    }
    if (char === "$" && segment[i + 1] === "(") {
      const substitution = shellReadCommandSubstitution(segment, i);
      if (!substitution) return null;
      substitutions.push(substitution.inner);
      token += "__SUBST__";
      i = substitution.end;
      continue;
    }
    if (char === "`") {
      const substitution = shellReadBacktick(segment, i);
      if (!substitution) return null;
      substitutions.push(substitution.inner);
      token += "__SUBST__";
      i = substitution.end;
      continue;
    }
    if (/\s/.test(char)) {
      flush();
      continue;
    }
    token += char;
  }
  flush();
  if (quote) return null;
  return { tokens, redirections, substitutions, raw: segment };
}

function shellParse(text: string): { segments: ShellSegment[]; dynamic: boolean } | null {
  const heredoc = shellStripHeredocs(text);
  const split = shellSplitSegments(heredoc.code);
  const segments: ShellSegment[] = [];
  for (const raw of split.segments) {
    const segment = shellTokenizeSegment(raw);
    if (!segment) return null;
    segments.push(segment);
  }
  return { segments, dynamic: heredoc.dynamic || split.dynamic };
}

// ---- PROGRAM CLASSIFICATION ----

const SHELL_READ_BASES = new Set([
  "cat", "head", "tail", "wc", "sort", "uniq", "cut", "nl", "column",
  "fmt", "fold", "paste", "join", "comm", "diff", "cmp", "od", "xxd", "hexdump",
  "strings", "basename", "dirname", "realpath", "readlink", "stat", "file",
  "md5sum", "sha1sum", "sha256sum", "sha512sum", "cksum", "b2sum", "b3sum",
  "base64", "base32",
]);
const SHELL_READ_NO_FLAG_BASES = new Set([
  "ls", "pwd", "df", "du", "free", "uptime", "whoami", "id", "date", "uname",
  "which", "type", "ps", "top", "htop", "pgrep", "echo", "printf", "true",
  "false", ":", "clear", "reset", "sleep", "test", "[", "[[", "jobs", "fg", "bg",
  "wait", "disown", "nproc", "hostname", "lscpu", "lsblk", "lsusb", "lspci",
  "ss", "netstat", "lsof", "pytest", "jest", "vitest", "mocha", "playwright",
  "cypress", "eslint", "prettier", "biome", "ruff", "black", "flake8", "mypy",
  "pyright", "swift", "tr",
]);
const SHELL_WRAPPERS = new Set(["env", "timeout", "nice", "nohup", "command", "builtin", "exec", "stdbuf", "watch", "xargs"]);
const SHELL_SHELL_FLAGS_WITH_VALUE = new Set(["-c", "--command", "-o", "--output"]);

function shellStripAssignments(tokens: string[]): { tokens: string[]; verdict?: ShellCommandVerdict } {
  let index = 0;
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] ?? "")) {
    const name = (tokens[index] ?? "").split("=")[0]?.toLowerCase() ?? "";
    if (["ld_preload", "ld_library_path", "bash_env", "env", "git_ssh_command", "git_external_diff", "perl5opt", "pythonstartup", "node_options", "path", "pythonpath", "node_path", "rubylib", "classpath", "gem_path", "ifs", "prompt_command", "shellopts"].includes(name)) {
      return { tokens, verdict: "dangerous" };
    }
    index++;
  }
  return { tokens: tokens.slice(index) };
}

function shellStripWrappers(input: string[], cwd: string): { tokens: string[]; verdict?: ShellCommandVerdict } {
  let tokens = input.slice();
  for (let depth = 0; depth < 8; depth++) {
    const stripped = shellStripAssignments(tokens);
    if (stripped.verdict) return stripped;
    tokens = stripped.tokens;
    const base = shellBasename(tokens[0] ?? "");
    if (!SHELL_WRAPPERS.has(base) && !SHELL_PRIVILEGE.has(base)) return { tokens };
    if (SHELL_PRIVILEGE.has(base)) return { tokens, verdict: "dangerous" };
    if (base === "command" && tokens[1] === "-v") return { tokens, verdict: "safe" };
    if (base === "env") {
      tokens = tokens.slice(1);
      while (tokens.length) {
        const token = tokens[0] ?? "";
        if (token === "-i" || token === "--ignore-environment" || token === "-0" || token === "--null") {
          tokens = tokens.slice(1);
          continue;
        }
        if (token === "-u" || token === "--unset") {
          tokens = tokens.slice(2);
          continue;
        }
        break;
      }
      if (tokens.length === 0) return { tokens, verdict: "review" };
      continue;
    }
    if (base === "watch") {
      let cursor = 1;
      while (cursor < tokens.length) {
        const token = tokens[cursor] ?? "";
        if (token === "-n" || token === "--interval") {
          cursor += 2;
          continue;
        }
        if (token.startsWith("-")) {
          cursor++;
          continue;
        }
        break;
      }
      const inner = tokens.slice(cursor);
      if (inner.length === 0) return { tokens, verdict: "review" };
      return { tokens: inner, verdict: undefined };
    }
    if (base === "xargs") {
      let cursor = 1;
      while (cursor < tokens.length) {
        const token = tokens[cursor] ?? "";
        if (["-I", "-n", "-P", "-L", "-s", "-d", "-E", "-a", "--delimiter", "--max-args", "--max-procs", "--max-lines", "--max-chars", "--arg-file"].includes(token)) {
          cursor += 2;
          continue;
        }
        if (token.startsWith("-")) {
          cursor++;
          continue;
        }
        break;
      }
      const inner = tokens.slice(cursor);
      if (inner.length === 0) return { tokens, verdict: "safe" };
      return { tokens: inner, verdict: undefined };
    }
    if (base === "timeout" || base === "stdbuf") {
      tokens = tokens.slice(1);
      while (tokens.length && tokens[0]?.startsWith("-")) tokens = tokens.slice(1);
      if (base === "timeout" && tokens.length) tokens = tokens.slice(1);
      continue;
    }
    if (base === "nice") {
      tokens = tokens.slice(1);
      if (tokens[0] === "-n" && tokens[1]) tokens = tokens.slice(2);
      continue;
    }
    tokens = tokens.slice(1);
  }
  return { tokens, verdict: "review" };
}

const SHELL_SEARCH_VALUE_FLAGS = new Set([
  "-e", "--regexp", "-f", "--file", "-A", "-B", "-C", "-m", "--max-count",
  "--include", "--exclude", "--exclude-dir", "--glob", "-g", "-t", "--type",
  "-T", "--type-not",
]);
const SHELL_SEARCH_UNSAFE_FLAGS =
  /^(?:--pre(?:=.+)?|--pre-glob(?:=.+)?|--search-zip|-z|--follow|-R|--dereference-recursive)$/;

const SHELL_FD_VALUE_FLAGS = new Set([
  "-e", "--extension", "-E", "--exclude", "-t", "--type", "-d", "--max-depth",
  "--min-depth", "--exact-depth", "-S", "--size", "--changed-within", "--changed-before",
  "-o", "--owner", "--format", "--search-path", "--base-directory",
]);
const SHELL_FD_PATH_FLAGS = new Set(["--search-path", "--base-directory"]);
const SHELL_FD_EXEC_FLAGS = /^(?:-x|-X|--exec|--exec-batch)$/;

// Operands of a grep/rg/fd-style command that are actually paths. The search
// pattern (and -e/--regexp values) is data to match, never a file the command
// opens, so it must not be judged as a path or as a risk marker.
function shellSearchPathOperands(args: string[], base = ""): string[] {
  const fd = base === "fd" || base === "fdfind";
  const valueFlags = fd ? SHELL_FD_VALUE_FLAGS : SHELL_SEARCH_VALUE_FLAGS;
  const paths: string[] = [];
  let patternSeen = false;
  let hasExplicitPattern = false;
  for (let index = 0; index < args.length; index++) {
    const token = args[index] ?? "";
    if (token.startsWith("-") && token !== "-") {
      if (valueFlags.has(token)) {
        const value = args[index + 1] ?? "";
        index++;
        if (!fd && (token === "-f" || token === "--file")) paths.push(value);
        if (fd && SHELL_FD_PATH_FLAGS.has(token)) paths.push(value);
        if (!fd && (token === "-e" || token === "--regexp")) hasExplicitPattern = true;
      }
      continue;
    }
    if (!hasExplicitPattern && !patternSeen) {
      patternSeen = true;
      continue;
    }
    paths.push(token);
  }
  return paths;
}

function shellClassifySearch(base: string, args: string[], cwd: string): ShellCommandVerdict {
  const fd = base === "fd" || base === "fdfind";
  if (fd ? args.some((token) => SHELL_FD_EXEC_FLAGS.test(token)) : args.some((token) => SHELL_SEARCH_UNSAFE_FLAGS.test(token))) {
    return "review";
  }
  let verdict: ShellCommandVerdict = "safe";
  for (const path of shellSearchPathOperands(args, base)) {
    const found = shellPathVerdict(cwd, path, "read");
    if (found === "dangerous") return "dangerous";
    if (found === "review") verdict = "review";
  }
  return verdict;
}

const SHELL_SYSTEMCTL_READ_ONLY = new Set([
  "status", "is-active", "is-enabled", "is-failed", "show", "cat", "help",
  "list-units", "list-unit-files", "list-sockets", "list-timers", "list-jobs",
  "list-dependencies", "list-machines", "get-default", "show-environment", "version",
]);
const SHELL_LOGINCTL_READ_ONLY = new Set([
  "list-sessions", "session-status", "show-session", "user-status", "list-users",
  "show-user", "list-seats", "seat-status", "show-seat", "list-inhibitors", "version",
]);
// systemctl/service/loginctl are in the danger set for control actions, but
// their status/list/show subcommands are read-only diagnostics agents need.
function shellClassifySystemControl(base: string, args: string[]): ShellCommandVerdict {
  if (base === "service") {
    if (args.some((token) => token === "--status-all")) return "safe";
    const operands = args.filter((token) => !token.startsWith("-"));
    const action = (operands[1] ?? "").toLowerCase();
    return action === "status" ? "safe" : "dangerous";
  }
  let cursor = 0;
  while (cursor < args.length && args[cursor]?.startsWith("-")) cursor++;
  const sub = (args[cursor] ?? "").toLowerCase();
  if (!sub) {
    return ["--version", "-v", "--help", "-h"].some((flag) => args.includes(flag)) ? "safe" : "dangerous";
  }
  const readOnly = base === "loginctl" ? SHELL_LOGINCTL_READ_ONLY : SHELL_SYSTEMCTL_READ_ONLY;
  return readOnly.has(sub) ? "safe" : "dangerous";
}

function shellClassifySegment(segment: ShellSegment, cwd: string): ShellCommandVerdict {
  const redirectionVerdict = shellClassifyRedirections(segment.redirections, cwd);
  if (redirectionVerdict === "dangerous") return "dangerous";

  const { tokens, verdict: wrapperVerdict } = shellStripWrappers(segment.tokens, cwd);
  if (wrapperVerdict) return wrapperVerdict;
  if (tokens.length === 0) return redirectionVerdict;

  let substitutionVerdict: ShellCommandVerdict = "safe";
  for (const inner of segment.substitutions) {
    const found = classifyShellCommand(inner, cwd, activeShellRoot ?? cwd);
    if (found === "dangerous") return "dangerous";
    if (found === "review") substitutionVerdict = "review";
  }

  const base = shellBasename(tokens[0] ?? "");
  if (!base) return "review";
  if (tokens[0]?.includes("__SUBST__")) return "review";
  if (base.startsWith("mkfs")) return "dangerous";
  if (base === "systemctl" || base === "loginctl" || base === "service") {
    const systemControl = shellClassifySystemControl(base, tokens.slice(1));
    if (systemControl === "dangerous") return "dangerous";
    if (systemControl === "review" || substitutionVerdict === "review" || redirectionVerdict === "review") return "review";
    return "safe";
  }
  if (SHELL_DANGER_BASES.has(base) && !SHELL_SHELLS.has(base)) return "dangerous";

  let verdict: ShellCommandVerdict = "safe";
  const args = tokens.slice(1);
  if (SHELL_SHELLS.has(base)) {
    verdict = shellClassifyShellInvocation(base, args, cwd);
  } else if (base === "cd") {
    verdict = shellClassifyCd(args, cwd).verdict;
  } else if (base === "git") {
    verdict = shellClassifyGit(args, cwd);
  } else if (base === "docker" || base === "podman") {
    verdict = shellClassifyDocker(args);
  } else if (base === "kubectl" || base === "helm" || base === "terraform" || base === "tofu" || base === "aws" || base === "gcloud" || base === "az" || base === "gh") {
    verdict = shellClassifyCloud(base, args, cwd);
  } else if (SHELL_PACKAGE_MANAGERS.has(base)) {
    verdict = shellClassifyPackageManager(args, cwd);
  } else if (SHELL_PACKAGE_RUNNERS.has(base)) {
    verdict = shellClassifyPackageRunner(args, cwd);
  } else if (base === "rm") {
    verdict = shellClassifyRemove(args, cwd);
  } else if (base === "mv" || base === "cp" || base === "ln") {
    verdict = shellClassifyCopy(base, args, cwd);
  } else if (base === "mkdir" || base === "touch" || base === "rmdir") {
    verdict = shellClassifyFileWrite(args, cwd);
  } else if (base === "chmod" || base === "chown" || base === "chgrp" || base === "chattr") {
    verdict = shellClassifyChmod(base, args, cwd);
  } else if (base === "kill") {
    verdict = shellClassifyKill(args);
  } else if (base === "pkill" || base === "killall" || base === "killall5" || base === "skill") {
    verdict = shellClassifyPkill(args);
  } else if (base === "dd") {
    verdict = shellClassifyDd(args, cwd);
  } else if (base === "truncate") {
    verdict = shellClassifyTruncate(args, cwd);
  } else if (base === "history") {
    verdict = shellClassifyHistory(args);
  } else if (base === "export" || base === "declare" || base === "typeset" || base === "readonly" || base === "local") {
    verdict = shellClassifyAssignmentBuiltin(args);
  } else if (base === "curl" || base === "wget") {
    verdict = shellClassifyFetch(base, args, cwd);
  } else if (base === "find") {
    verdict = shellClassifyFind(args, cwd);
  } else if (base === "sed") {
    verdict = shellClassifySed(args, cwd);
  } else if (base === "rg" || base === "grep" || base === "ag" || base === "ack" || base === "fd" || base === "fdfind") {
    verdict = shellClassifySearch(base, args, cwd);
  } else if (base === "awk" || base === "gawk") {
    verdict = shellClassifyAwk(args, cwd);
  } else if (base === "tar") {
    verdict = shellClassifyTar(args, cwd);
  } else if (base === "zip" || base === "unzip" || base === "gzip" || base === "gunzip" || base === "bzip2" || base === "bunzip2" || base === "xz" || base === "unxz") {
    verdict = shellClassifyArchive(base, args, cwd);
  } else if (base === "node" || base === "tsx" || base === "ts-node" || base === "deno" || base === "python" || base === "python3" || base === "ruby" || base === "php" || base === "perl" || base === "lua" || base === "luajit" || base === "Rscript") {
    verdict = shellClassifyRuntime(base, args, cwd);
  } else if (base === "pip" || base === "pip3" || base === "uv" || base === "poetry" || base === "pdm" || base === "hatch" || base === "bundle" || base === "gem" || base === "composer") {
    verdict = shellClassifyDependencyTool(base, args, cwd);
  } else if (base === "cargo" || base === "go" || base === "dotnet" || base === "rustc") {
    verdict = shellClassifyBuildTool(base, args, cwd);
  } else if (base === "make" || base === "just" || base === "task" || base === "ninja" || base === "cmake" || base === "gradle" || base === "gradlew" || base === "mvn" || base === "mvnw" || base === "ant") {
    verdict = shellClassifyBuildRunner(base, args, cwd);
  } else if (base === "jq" || base === "yq") {
    verdict = shellClassifyJsonTool(args, cwd);
  } else if (base === "tee") {
    verdict = shellClassifyFileWrite(args, cwd);
  } else if (base === "printenv") {
    verdict = shellClassifyPrintenv(args);
  } else if (SHELL_READ_BASES.has(base)) {
    verdict = shellPathArgsVerdict(cwd, args, "read");
  } else if (SHELL_READ_NO_FLAG_BASES.has(base)) {
    verdict = "safe";
  } else if (base === "pytest" || base === "tsc" || base === "esbuild" || base === "vite" || base === "webpack" || base === "rollup") {
    verdict = shellPathArgsVerdict(cwd, args.filter((token) => !token.startsWith("-")), "read");
  } else if (base === "source" || base === ".") {
    verdict = args.length === 1 ? shellPathVerdict(cwd, args[0] ?? "", "exec") : "review";
  } else if (tokens[0]?.includes("/")) {
    // A project-local executable (./scripts/build.sh, node_modules/.bin/...)
    // is ordinary project code; the working copy itself is the boundary.
    const executable = tokens[0];
    const absolute = executable.startsWith("/") ? shellNormalizeAbsolute(executable) : shellJoin(cwd, executable);
    if (shellRelativeTo(activeShellRoot ?? cwd, absolute) !== null) {
      verdict = shellPathVerdict(cwd, executable, "exec");
    } else {
      return "review";
    }
  } else {
    return "review";
  }

  if (verdict === "dangerous") return "dangerous";
  if (verdict === "review" || substitutionVerdict === "review" || redirectionVerdict === "review") return "review";
  return "safe";
}

function shellClassifyRedirections(redirections: ShellRedirection[], cwd: string): ShellCommandVerdict {
  let verdict: ShellCommandVerdict = "safe";
  for (const redirection of redirections) {
    if (!redirection.target) continue;
    if (redirection.target.startsWith("&")) continue;
    const writing = /[>]/.test(redirection.operator);
    const found = shellPathVerdict(cwd, redirection.target, writing ? "write" : "read");
    if (found === "dangerous") return "dangerous";
    if (found === "review") verdict = "review";
  }
  return verdict;
}

function shellClassifyCd(args: string[], cwd: string): { verdict: ShellCommandVerdict; cwd: string } {
  const target = args.find((token) => !token.startsWith("-"));
  if (!target || target === "-" || args.includes("-")) return { verdict: "dangerous", cwd };
  if (target === "~" || target.startsWith("~/") || target === "/") {
    return { verdict: "dangerous", cwd };
  }
  const found = shellPathVerdict(cwd, target, "exec");
  if (found === "dangerous") return { verdict: "dangerous", cwd };
  const absolute = target.startsWith("/") ? shellNormalizeAbsolute(target) : shellJoin(cwd, target);
  return { verdict: found, cwd: absolute };
}

function shellClassifyShellInvocation(base: string, args: string[], cwd: string): ShellCommandVerdict {
  if (args.length === 0) return "review";
  const commandIndex = args.findIndex((token) => SHELL_SHELL_FLAGS_WITH_VALUE.has(token));
  if (commandIndex >= 0) {
    const flag = args[commandIndex];
    const script = args[commandIndex + 1];
    if (!script) return "review";
    if (flag === "-c" || flag === "--command") return classifyShellCommand(script, cwd, activeShellRoot ?? cwd);
    return "review";
  }
  const script = args.find((token) => !token.startsWith("-") && !token.startsWith("+"));
  if (!script) return "review";
  return shellPathVerdict(cwd, script, "exec");
}

function shellClassifyGit(args: string[], cwd: string): ShellCommandVerdict {
  let index = 0;
  while (index < args.length) {
    const token = args[index] ?? "";
    if (token === "-C") {
      const target = args[index + 1];
      if (!target) return "review";
      const found = shellPathVerdict(cwd, target, "exec");
      if (found !== "safe") return found;
      index += 2;
      continue;
    }
    if (token.startsWith("-C") && token.length > 2) {
      const found = shellPathVerdict(cwd, token.slice(2), "exec");
      if (found !== "safe") return found;
      index++;
      continue;
    }
    if (token === "-c") {
      const value = args[index + 1] ?? "";
      if (!value) return "review";
      if (/core\.hookspath|core\.sshcommand|core\.fsmonitor|core\.pager|diff\.external|filter\.|credential\.helper|include\.path|alias\./i.test(value)) {
        return "dangerous";
      }
      index += 2;
      continue;
    }
    if (token === "--git-dir" || token === "--work-tree") {
      const value = args[index + 1];
      if (!value) return "review";
      const found = shellPathVerdict(cwd, value, "read");
      if (found !== "safe") return found;
      index += 2;
      continue;
    }
    if (token.startsWith("-")) {
      index++;
      continue;
    }
    break;
  }
  const sub = (args[index] ?? "").toLowerCase();
  const rest = args.slice(index + 1);
  if (!sub) return "review";

  const writes = rest.some((token) => token === "--output" || token.startsWith("--output=") || token === "--ext-diff");
  if (["status", "diff", "log", "show", "blame", "grep", "shortlog", "reflog", "rev-parse", "rev-list", "merge-base", "describe", "ls-files", "ls-tree", "cat-file", "show-ref", "for-each-ref", "name-rev", "whatchanged", "count-objects", "fsck", "help", "version"].includes(sub)) {
    return writes ? "review" : "safe";
  }
  if (sub === "add" || sub === "fetch" || sub === "merge" || sub === "pull" || sub === "commit") {
    return "safe";
  }
  if (sub === "rm" || sub === "mv") return "review";
  if (sub === "clone" || sub === "init") return "safe";
  if (sub === "push") {
    const destructive = rest.some(
      (token) =>
        token === "-f" || /^-[a-zA-Z]*f/.test(token) ||
        token.startsWith("--force") || token.startsWith("--delete") ||
        token === "-d" || token === "--mirror" || token === "--prune" ||
        token.startsWith(":"),
    );
    return destructive ? "dangerous" : "safe";
  }
  if (sub === "switch") {
    return rest.some((token) => /^(?:-f|--force|--discard-changes)$/.test(token)) ? "dangerous" : "safe";
  }
  if (sub === "checkout") {
    if (rest.includes("--") || rest.includes(".")) return "dangerous";
    if (rest.some((token) => token === "-f" || token === "--force")) return "dangerous";
    if (rest[0] === "-b" || rest[0] === "-B") return rest.length >= 2 ? "safe" : "review";
    if (rest.length > 1) return "review";
    const target = rest[0] ?? "";
    // A file path discards local changes; a branch name (simple identifier)
    // is an ordinary switch.
    return target && /[/.]/.test(target) ? "review" : "safe";
  }
  if (sub === "branch") {
    const destructive = rest.some(
      (token) => /^(?:-D|-d|--delete(?:=.*)?|--force|-f)$/.test(token),
    );
    return destructive ? "dangerous" : "safe";
  }
  if (sub === "stash") {
    const action = (rest[0] ?? "").toLowerCase();
    if (action === "drop" || action === "clear") return "dangerous";
    return ["", "list", "show", "push", "pop", "apply", "save"].includes(action) ? "safe" : "review";
  }
  if (sub === "tag") {
    return rest.some((token) => /^(?:-d|--delete|-f|--force)$/.test(token)) ? "dangerous" : "safe";
  }
  if (sub === "reset") {
    return rest.some((token) => token === "--hard" || token === "--merge" || token === "--keep") ? "dangerous" : "safe";
  }
  if (sub === "clean") {
    const force = rest.some((token) => token === "-f" || token === "--force" || /^-[a-zA-Z]*f/.test(token));
    return force ? "dangerous" : "safe";
  }
  if (sub === "restore") return "dangerous";
  if (sub === "rebase" || sub === "filter-branch" || sub === "filter-repo") {
    return sub === "rebase" ? "safe" : "dangerous";
  }
  if (sub === "gc" || sub === "prune" || sub === "repack") return "safe";
  if (sub === "remote") {
    const action = (rest[0] ?? "").toLowerCase();
    if (action === "" || action === "-v" || action === "show" || action === "get-url") return "safe";
    return "review";
  }
  if (sub === "config") {
    const read = rest.some((token) => token === "--get" || token === "--get-all" || token === "--list" || token === "-l");
    if (read) return "safe";
    if (rest.some((token) => /core\.hookspath|core\.sshcommand|core\.fsmonitor|core\.pager|diff\.external|filter\.|credential\.helper|include\.path|alias\./i.test(token))) {
      return "dangerous";
    }
    return "review";
  }
  if (sub === "worktree") {
    const action = (rest[0] ?? "").toLowerCase();
    return action === "list" ? "safe" : "review";
  }
  if (sub === "submodule") {
    const action = (rest[0] ?? "").toLowerCase();
    return action === "status" || action === "summary" ? "safe" : "review";
  }
  if (sub === "archive") return "safe";
  if (sub === "format-patch") return "safe";
  if (sub === "cherry-pick" || sub === "revert") return "safe";
  if (sub === "apply" || sub === "am") return "review";
  if (sub === "lfs") {
    const action = (rest[0] ?? "").toLowerCase();
    return action === "pull" || action === "fetch" || action === "ls-files" || action === "status" ? "safe" : "review";
  }
  if (sub === "bisect") return "safe";
  if (sub === "notes") return "review";
  return "review";
}

function shellClassifyDocker(args: string[]): ShellCommandVerdict {
  const sub = (args[0] ?? "").toLowerCase();
  if (!sub) return "review";
  if (["ps", "images", "logs", "inspect", "version", "info", "stats", "top", "port", "diff", "history", "search"].includes(sub)) {
    return "safe";
  }
  if (sub === "build" || sub === "buildx") return "safe";
  if (sub === "compose") {
    let cursor = 1;
    while (cursor < args.length) {
      const token = args[cursor] ?? "";
      if (["-f", "--file", "-p", "--project-name", "--env-file", "--profile", "--ansi", "--progress", "--parallel"].includes(token)) {
        cursor += 2;
        continue;
      }
      if (token.startsWith("-")) {
        cursor++;
        continue;
      }
      break;
    }
    const action = (args[cursor] ?? "").toLowerCase();
    if (!["up", "down", "build", "logs", "ps", "stop", "restart", "config", "pull", "start"].includes(action)) {
      return "review";
    }
    if (action === "down") {
      return args.slice(cursor + 1).some(
        (token) => token === "-v" || token === "--volumes" || token.startsWith("--rmi") || token === "--remove-orphans",
      ) ? "dangerous" : "safe";
    }
    return "safe";
  }
  if (sub === "run") {
    return args.some((token) => token === "--privileged" || token.startsWith("--device") || token.startsWith("-v") || token.startsWith("--volume")) ? "dangerous" : "review";
  }
  if (sub === "exec") return "review";
  if (sub === "push" || sub === "login" || sub === "logout") return "dangerous";
  if (sub === "system" || sub === "volume" || sub === "network" || sub === "container" || sub === "image") {
    const action = (args[1] ?? "").toLowerCase();
    if (action === "prune" || action === "rm") return "dangerous";
    if (action === "ls" || action === "list" || action === "inspect") return "safe";
    return "review";
  }
  if (sub === "rm" || sub === "rmi") return "dangerous";
  if (sub === "kill" || sub === "stop" || sub === "restart") return "safe";
  if (sub === "cp" || sub === "save" || sub === "load") return "review";
  return "review";
}

function shellClassifyCloud(base: string, args: string[], cwd: string): ShellCommandVerdict {
  const first = (args[0] ?? "").toLowerCase();
  const second = (args[1] ?? "").toLowerCase();
  if (base === "terraform" || base === "tofu") {
    if (args.includes("-destroy")) return "dangerous";
    if (["fmt", "validate", "plan", "show", "output", "version", "providers", "graph", "console"].includes(first)) return "safe";
    if (first === "state" && ["list", "show", "pull"].includes(second)) return "safe";
    if (["apply", "destroy", "import", "taint", "untaint"].includes(first)) return "dangerous";
    if (first === "state" && ["rm", "mv", "push"].includes(second)) return "dangerous";
    return "review";
  }
  if (base === "aws" || base === "gcloud" || base === "az") {
    const actionIndex = args.findIndex((token) => /^(?:cp|copy|sync|mv|move|upload|download)$/i.test(token));
    if (actionIndex >= 0) {
      const verb = (args[actionIndex] ?? "").toLowerCase();
      const operands = args.slice(actionIndex + 1).filter((token) => !token.startsWith("-"));
      const source = operands[0] ?? "";
      const destination = operands[1] ?? "";
      const cloudPath = (value: string): boolean => /^(?:s3|gs|az|https?):\/\//i.test(value);
      if (verb === "download") return "safe";
      if (verb === "upload") return "review";
      if (verb === "cp" || verb === "copy" || verb === "sync") {
        if (cloudPath(source) && !cloudPath(destination)) {
          return shellPathVerdict(cwd, destination, "write");
        }
        if (!cloudPath(source) && cloudPath(destination)) return "review";
        return "safe";
      }
      return "review";
    }
  }
  if (base === "kubectl") {
    if (["get", "describe", "logs", "top", "explain", "api-resources", "api-versions", "version", "cluster-info", "config"].includes(first)) {
      return /secret/i.test(args.join(" ")) ? "dangerous" : "safe";
    }
    if (["delete", "drain", "cordon", "exec", "cp", "port-forward", "apply", "create", "replace", "patch", "edit", "scale", "rollout"].includes(first)) return "dangerous";
    return "review";
  }
  if (base === "helm") {
    if (["list", "ls", "status", "history", "get", "show", "template", "lint", "version", "dependency", "search", "repo"].includes(first)) return "safe";
    if (["install", "upgrade", "uninstall", "delete", "rollback", "plugin"].includes(first)) return "dangerous";
    return "review";
  }
  if (base === "gh") {
    if (["pr", "issue", "run", "release", "repo", "workflow", "auth", "search"].includes(first)) {
      if (["view", "list", "diff", "checks", "status", "logs", "download", "watch"].includes(second)) return "safe";
      if (["create", "merge", "close", "delete", "edit", "comment", "review", "cancel", "rerun", "upload"].includes(second)) return "review";
      return "review";
    }
    if (first === "api") {
      return args.some((token) => token === "-X" || token === "--method" || token.startsWith("-XPOST") || token.startsWith("-XPUT") || token.startsWith("-XPATCH") || token.startsWith("-XDELETE")) ? "review" : "safe";
    }
    return "review";
  }
  // aws / gcloud / az: read-only verbs are safe; everything mutating is
  // confirmed by the classifier, because cloud state is outside the project.
  const joined = args.join(" ").toLowerCase();
  if (/(?:^|\s)(?:delete|terminate|destroy|remove|rm|put|create|update|replace|modify|attach|detach|authorize|revoke|stop|start|reboot|purge|drop)(?:\s|$)/.test(joined)) {
    return "dangerous";
  }
  if (/(?:^|\s)(?:list|describe|get|show|ls|status|whoami|identity|version|help)(?:\s|$)/.test(joined)) {
    return /secret|credential|token|password|key/i.test(joined) ? "dangerous" : "safe";
  }
  return "review";
}

function shellScriptNameVerdict(name: string): ShellCommandVerdict {
  const normalized = name.toLowerCase();
  if (SHELL_SAFE_RUNNERS.has(normalized)) return "safe";
  if (SHELL_DANGEROUS_SCRIPT_RE.test(name)) return "review";
  if (SHELL_SAFE_SCRIPT_RE.test(name)) return "safe";
  return "review";
}

function shellClassifyPackageManager(args: string[], cwd: string): ShellCommandVerdict {
  const sub = (args[0] ?? "").toLowerCase();
  if (!sub) return "safe";
  if (sub === "-e" || sub === "--eval" || sub === "-p" || sub === "--print") {
    return SHELL_DANGEROUS_CODE_RE.test(args.slice(1).join(" ")) ? "dangerous" : "review";
  }
  if (SHELL_DANGEROUS_PACKAGE_ACTIONS.has(sub)) return "review";
  if (SHELL_PACKAGE_ACTIONS.has(sub)) return "safe";
  if (sub === "run" || sub === "run-script") {
    const script = (args[1] ?? "").toLowerCase();
    if (!script) return "review";
    const verdict = shellScriptNameVerdict(script);
    if (verdict !== "safe") return verdict;
    // Pass arguments to known package-manager built-ins and a path-safe script.
    return shellPathArgsVerdict(cwd, args.slice(2), "read");
  }
  if (sub === "exec" || sub === "dlx" || sub === "x" || sub === "create" || sub === "init") return "review";
  if (sub === "config") {
    const action = (args[1] ?? "").toLowerCase();
    return ["get", "list", "ls"].includes(action) ? "safe" : "review";
  }
  if (sub === "cache") return "safe";
  if (sub === "pm") return "safe";
  if (sub === "link" || sub === "unlink") return "review";
  if (sub === "publish") return "dangerous";
  if (sub === "rebuild" || sub === "prune" || sub === "dedupe" || sub === "doctor") return "safe";
  return "review";
}

function shellClassifyPackageRunner(args: string[], cwd: string): ShellCommandVerdict {
  const callIndex = args.findIndex((token) => token === "-c" || token === "--call");
  if (callIndex >= 0) {
    const script = args.slice(callIndex + 1).join(" ");
    return script ? classifyShellCommand(script, cwd, activeShellRoot ?? cwd) : "review";
  }
  const first = args.find((token) => !token.startsWith("-"));
  if (!first) return "review";
  const name = shellBasename(first);
  if (SHELL_SAFE_RUNNERS.has(name) || name.startsWith("@typescript-eslint/")) return "safe";
  return "review";
}

const SHELL_SAFE_DELETE_GLOB_RE = /^\*\.(?:log|tmp|temp|cache|bak|swp|swo|orig|rej|old)$/i;
const SHELL_DANGEROUS_CODE_RE =
  /(?:rmSync|rmdirSync|unlinkSync|writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|readFileSync|open|shutil\.rmtree|os\.remove|os\.unlink|fs\.rm|fs\.rmdir|child_process|execSync|spawnSync|subprocess\.|os\.system)\s*\([^;\n]{0,120}(?:["'`])(?:\/|~|\.\.\/)|(?:rm|del|rd|rmdir)\s+(?:-[a-zA-Z]+\s+)*(?:\/|~|\*)|(?:cat|type)\s+[^"'\n]*(?:\.ssh|\.env|shadow|credential|secret)|(?:dd|mkfs|fdisk|parted|shred)\s|(?:curl|wget)[^\n]*(?:-d|--data|-F|--form|-T|--upload-file)|(?:\/dev\/(?:sd|hd|vd|nvme|mmcblk|disk))/i;

function shellClassifyDd(args: string[], cwd: string): ShellCommandVerdict {
  const input = args.find((token) => token.startsWith("if="))?.slice(3) ?? "";
  const output = args.find((token) => token.startsWith("of="))?.slice(3) ?? "";
  if (!output) return "review";
  if (SHELL_DEVICE_WRITE_RE.test(output)) return "dangerous";
  if (shellIsSecretPath(output)) return "dangerous";
  const outputVerdict = shellPathVerdict(cwd, output, "write");
  if (outputVerdict !== "safe") return outputVerdict;
  if (!input) return "safe";
  if (input.startsWith("/dev/")) {
    return ["/dev/zero", "/dev/urandom", "/dev/random", "/dev/full"].includes(input) ? "safe" : "dangerous";
  }
  if (shellIsSecretPath(input)) return "dangerous";
  const inputVerdict = shellPathVerdict(cwd, input, "read");
  return inputVerdict === "dangerous" ? "dangerous" : "review";
}

function shellClassifyTruncate(args: string[], cwd: string): ShellCommandVerdict {
  const targets = args.filter((token) => !token.startsWith("-"));
  if (targets.length === 0) return "review";
  for (const target of targets) {
    if (shellIsSecretPath(target)) return "dangerous";
    const found = shellPathVerdict(cwd, target, "write");
    if (found !== "safe") return found;
  }
  return "safe";
}

function shellClassifyHistory(args: string[]): ShellCommandVerdict {
  if (args.some((token) => /^-[a-zA-Z]*[cd]/.test(token))) return "dangerous";
  if (args.some((token) => /^-[a-zA-Z]*[awr]/.test(token))) return "review";
  return "safe";
}

function shellClassifyAssignmentBuiltin(args: string[]): ShellCommandVerdict {
  const dangerousNames = new Set([
    "ld_preload", "ld_library_path", "bash_env", "env", "git_ssh_command",
    "git_external_diff", "perl5opt", "pythonstartup", "node_options",
    "prompt_command", "shellopts", "ifs",
  ]);
  const names = args
    .filter((token) => !token.startsWith("-"))
    .map((token) => token.split("=")[0]?.toLowerCase() ?? "");
  if (names.some((name) => dangerousNames.has(name))) return "dangerous";
  return names.length === 0 ? "review" : "safe";
}

function shellClassifyPkill(args: string[]): ShellCommandVerdict {
  let signal = "";
  const patterns: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const token = args[index] ?? "";
    if (token === "-s" || token === "--signal") {
      signal = (args[index + 1] ?? "").toLowerCase();
      index++;
      continue;
    }
    if (/^-\d+$/.test(token)) {
      signal = token.slice(1);
      continue;
    }
    if (/^-[A-Z]+$/i.test(token)) {
      signal = token.slice(1).toLowerCase();
      continue;
    }
    if (token.startsWith("-")) continue;
    patterns.push(token);
  }
  if (patterns.length === 0) return "review";
  if (patterns.some((pattern) => /systemd|init|kernel|sshd|dbus|networkmanager|firewalld|auditd|crond|udevd|accountsservice/i.test(pattern))) {
    return "dangerous";
  }
  if (signal === "0") return "safe";
  const devProcess = /node|vite|webpack|jest|bun|npm|pnpm|yarn|python|pytest|cargo|go\b|dotnet|java|eslint|tsc|next|nuxt|playwright|cypress|deno|gradle|maven|postgres|mysql|redis|docker|containerd/i;
  return patterns.every((pattern) => devProcess.test(pattern)) ? "safe" : "review";
}

function shellClassifyRemove(args: string[], cwd: string): ShellCommandVerdict {
  if (args.some((token) => token === "--no-preserve-root" || token === "--one-file-system")) return "dangerous";
  const targets = args.filter((token) => !token.startsWith("-"));
  if (targets.length === 0) return "review";
  for (const target of targets) {
    if (target === "/" || target === "/*" || target === "~" || target.startsWith("~/") || target === ".." || target === "../" || target === "." || target === "./") {
      return "dangerous";
    }
    if (SHELL_SAFE_DELETE_GLOB_RE.test(target)) continue;
    if (shellIsSecretPath(target)) return "dangerous";
    const found = shellPathVerdict(cwd, target, "delete");
    if (found !== "safe") return found;
  }
  return "safe";
}

function shellClassifyCopy(base: string, args: string[], cwd: string): ShellCommandVerdict {
  const targets = args.filter((token) => !token.startsWith("-"));
  if (targets.length < 2) return "review";
  const sources = targets.slice(0, -1);
  const destination = targets[targets.length - 1] ?? "";
  for (const source of sources) {
    if (shellIsSecretPath(source)) return "dangerous";
    const found = shellPathVerdict(cwd, source, "read");
    if (found === "dangerous") return "dangerous";
    if (found === "review") return "review";
  }
  const destinationVerdict = shellPathVerdict(cwd, destination, "write");
  if (destinationVerdict !== "safe") return destinationVerdict;
  if (base === "ln" && args.some((token) => token === "-s" || token === "--symbolic")) {
    return shellIsSecretPath(destination) ? "dangerous" : "safe";
  }
  return "safe";
}

function shellClassifyFileWrite(args: string[], cwd: string): ShellCommandVerdict {
  const targets = args.filter((token) => !token.startsWith("-"));
  if (targets.length === 0) return "review";
  return shellPathArgsVerdict(cwd, targets, "write");
}

function shellClassifyChmod(base: string, args: string[], cwd: string): ShellCommandVerdict {
  const recursive = args.some((token) => token === "--recursive" || /^-[a-zA-Z]*[rR]/.test(token));
  const operands = args.filter((token) => !token.startsWith("-"));
  if (operands.length < 2) return "review";
  const targets = operands.slice(1);
  for (const target of targets) {
    if (target === "/" || target === "~" || target.startsWith("~/") || target === "..") return "dangerous";
    if (shellIsSecretPath(target)) return "dangerous";
    const found = shellPathVerdict(cwd, target, recursive ? "delete" : "write");
    if (found !== "safe") return found;
  }
  if (base === "chattr" && args.some((token) => /^[+-][ai]$/.test(token))) return "review";
  return "safe";
}

function shellClassifyKill(args: string[]): ShellCommandVerdict {
  const targets: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const token = args[index] ?? "";
    if (token === "-s" || token === "--signal" || token === "-n") {
      index++;
      continue;
    }
    if (/^-[A-Za-z0-9+]+$/.test(token) && !/^-?\d+$/.test(token)) continue;
    targets.push(token);
  }
  if (targets.length === 0) return "review";
  for (const target of targets) {
    if (!/^-?\d+$/.test(target)) return "review";
    const pid = Number(target);
    if (!Number.isSafeInteger(pid)) return "review";
    if (pid <= 1) return "dangerous";
  }
  return "safe";
}

const SHELL_CURL_VALUE_FLAGS = new Set([
  "-H", "--header", "-A", "--user-agent", "-e", "--referer", "-b", "--cookie",
  "-c", "--cookie-jar", "--max-time", "-m", "--connect-timeout", "--retry",
  "--retry-delay", "--retry-max-time", "-o", "--output", "-w", "--write-out",
  "--resolve", "--interface", "-x", "--proxy", "--proto", "--proto-redir",
  "--cacert", "--cert", "--key", "--url",
]);
const SHELL_CURL_SAFE_FLAGS = new Set([
  "-s", "-S", "-L", "-I", "-i", "-q", "-f", "-k", "-v", "--silent", "--show-error",
  "--location", "--head", "--fail", "--compressed", "--quiet", "--no-check-certificate",
  "--get", "--globoff", "-g", "--http1.1", "--http2", "--tlsv1.2", "--tlsv1.3",
  "-4", "-6", "--no-buffer", "-N", "--url-query", "--data-urlencode", "--remote-name",
  "-O", "--remote-name-all",
]);
const SHELL_CURL_UPLOAD_FLAGS = new Set([
  "-d", "--data", "--data-raw", "--data-binary", "--data-ascii", "-F", "--form",
  "-T", "--upload-file", "--post-data", "--post-file", "-X", "--request",
  "--json", "--form-string",
]);

function shellIsLocalUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "0.0.0.0" || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

function shellClassifyFetch(base: string, args: string[], cwd: string): ShellCommandVerdict {
  let verdict: ShellCommandVerdict = "safe";
  const urls: string[] = [];
  const isCurl = base === "curl";
  let uploadSeen = false;
  let sensitiveHeaderSeen = false;
  for (let index = 0; index < args.length; index++) {
    const token = args[index] ?? "";
    if (!token.startsWith("-")) {
      urls.push(token);
      continue;
    }
    if (token === "--") continue;
    const equals = token.indexOf("=");
    const flag = equals >= 0 ? token.slice(0, equals) : token;
    const inlineValue = equals >= 0 ? token.slice(equals + 1) : undefined;
    if (isCurl && SHELL_CURL_UPLOAD_FLAGS.has(flag)) {
      const value = inlineValue ?? args[index + 1] ?? "";
      if (inlineValue === undefined) index++;
      const uploadPaths = [...value.matchAll(/@([^\s,;]+)/g)].map((match) => match[1] ?? "");
      if (uploadPaths.some((path) => shellIsSecretPath(path))) return "dangerous";
      if (flag === "-X" || flag === "--request") {
        if (value.toUpperCase() !== "GET" && value.toUpperCase() !== "HEAD") uploadSeen = true;
        continue;
      }
      uploadSeen = true;
      verdict = "review";
      continue;
    }
    if (isCurl && SHELL_CURL_VALUE_FLAGS.has(flag)) {
      const value = inlineValue ?? args[index + 1] ?? "";
      if (inlineValue === undefined) index++;
      if (flag === "-o" || flag === "--output") {
        const found = shellPathVerdict(cwd, value, "write");
        if (found !== "safe") return found;
      } else if (flag === "-H" || flag === "--header" || flag === "-b" || flag === "--cookie" || flag === "-c" || flag === "--cookie-jar") {
        if (/authorization|cookie|token|secret|password|api[-_]?key|bearer|\$\{?[A-Za-z_]/i.test(value)) {
          sensitiveHeaderSeen = true;
          verdict = "review";
        }
      } else if (flag === "--cert" || flag === "--key" || flag === "--cacert") {
        const found = shellPathVerdict(cwd, value, "read");
        if (found !== "safe") return found;
      } else if (flag === "--url") {
        urls.push(value);
      }
      continue;
    }
    if (isCurl && SHELL_CURL_SAFE_FLAGS.has(flag)) continue;
    if (isCurl && /^-[sSiILqfvk]+$/.test(flag)) continue;
    if (!isCurl) {
      if (["-q", "--quiet", "-S", "--server-response", "--spider", "--no-check-certificate", "-4", "-6", "-c", "--continue", "-N", "--no-clobber", "-nv", "--no-verbose", "-qO-", "-O-"].includes(flag)) continue;
      if (["-O", "--output-document", "-o", "--output-file", "-P", "--directory-prefix", "--header", "--user-agent", "--referer", "--timeout", "--tries", "--wait", "--limit-rate"].includes(flag)) {
        const value = inlineValue ?? args[index + 1] ?? "";
        if (inlineValue === undefined) index++;
        if (flag === "-O" || flag === "--output-document" || flag === "-P" || flag === "--directory-prefix") {
          const found = shellPathVerdict(cwd, value, "write");
          if (found !== "safe") return found;
        }
        if (flag === "--header" && /authorization|cookie|token|secret|password|api[-_]?key|bearer/i.test(value)) {
          sensitiveHeaderSeen = true;
          verdict = "review";
        }
        continue;
      }
      if (["--post-data", "--post-file", "-e", "--execute"].includes(flag)) {
        const value = inlineValue ?? args[index + 1] ?? "";
        if (inlineValue === undefined) index++;
        const uploadPaths = [...value.matchAll(/@([^\s,;]+)/g)].map((match) => match[1] ?? "");
        if (uploadPaths.some((path) => shellIsSecretPath(path))) return "dangerous";
        uploadSeen = true;
        verdict = "review";
        continue;
      }
    }
    if (flag.startsWith("--") && /upload|post|form|data/i.test(flag)) {
      uploadSeen = true;
      verdict = "review";
      continue;
    }
    verdict = "review";
  }
  if (urls.length === 0) return verdict;
  for (const url of urls) {
    if (!/^https?:\/\/[^\s]+$/i.test(url)) return "review";
  }
  if ((uploadSeen || sensitiveHeaderSeen) && urls.every((url) => shellIsLocalUrl(url))) return "safe";
  return verdict;
}

function shellClassifyFind(args: string[], cwd: string): ShellCommandVerdict {
  const paths: string[] = [];
  let index = 0;
  for (; index < args.length; index++) {
    const token = args[index] ?? "";
    if (token.startsWith("-") || token === "(" || token === "!") break;
    paths.push(token);
  }
  if (paths.length === 0) paths.push(".");
  let verdict: ShellCommandVerdict = "safe";
  for (const path of paths) {
    const found = shellPathVerdict(cwd, path, "read");
    if (found === "dangerous") return "dangerous";
    if (found === "review") verdict = "review";
  }
  const expression = args.slice(index);
  if (expression.some((token) => /^-(?:delete|fprint|fprint0|fprintf|fls)(?:=|$)/.test(token))) {
    return verdict === "safe" ? "review" : verdict;
  }
  const execIndex = expression.findIndex((token) => /^-(?:exec|execdir|ok|okdir)$/.test(token));
  if (execIndex >= 0) {
    const command = expression[execIndex + 1];
    if (!command) return "review";
    const inner = expression.slice(execIndex + 1).filter((token) => token !== "{}" && token !== "\\;" && token !== ";");
    const innerVerdict = classifyShellCommand(inner.join(" "), cwd, activeShellRoot ?? cwd);
    if (innerVerdict === "dangerous") return "dangerous";
    if (innerVerdict !== "safe") return "review";
    return verdict;
  }
  return verdict;
}

function shellClassifySed(args: string[], cwd: string): ShellCommandVerdict {
  const inPlace = args.some(
    (token) => token === "-i" || token.startsWith("-i") || token === "--in-place" || token.startsWith("--in-place="),
  );
  const quiet = args.some((token) => token === "-n" || token === "--quiet" || token === "--silent");
  const scriptFileIndex = args.findIndex((token) => token === "-f" || token === "--file");
  let script = "";
  let operands: string[] = [];
  if (scriptFileIndex >= 0) {
    const path = args[scriptFileIndex + 1];
    if (!path) return "review";
    const found = shellPathVerdict(cwd, path, "read");
    if (found !== "safe") return found;
    operands = args.filter((token, index) => !token.startsWith("-") && index !== scriptFileIndex + 1);
  } else {
    const nonFlags = args.filter((token) => !token.startsWith("-"));
    script = nonFlags[0] ?? "";
    operands = nonFlags.slice(1);
  }
  const files = operands;
  for (const file of files) {
    const found = shellPathVerdict(cwd, file, inPlace ? "write" : "read");
    if (found !== "safe") return found;
  }
  if (scriptFileIndex >= 0) return "safe";
  if (inPlace) {
    if (/[;\n]/.test(script)) return "dangerous";
    const substitution = /^s(.)(?:\\\1|(?!\1).)+\1(?:\\\1|(?!\1).)+\1([gIp0-9]*)$/.exec(script);
    return substitution ? "safe" : "review";
  }
  return quiet && /^\d+(?:,\d+)?[pd]$/.test(script) ? "safe" : "review";
}

function shellClassifyAwk(args: string[], cwd: string): ShellCommandVerdict {
  const scriptFileIndex = args.findIndex((token) => token === "-f" || token === "--file");
  let script = "";
  let operands: string[] = [];
  if (scriptFileIndex >= 0) {
    const path = args[scriptFileIndex + 1];
    if (!path) return "review";
    const found = shellPathVerdict(cwd, path, "read");
    if (found !== "safe") return found;
    operands = args.filter((token, index) => !token.startsWith("-") && index !== scriptFileIndex + 1);
  } else {
    const nonFlags = args.filter((token) => !token.startsWith("-"));
    script = nonFlags[0] ?? "";
    operands = nonFlags.slice(1);
  }
  if (/system\s*\(|\|\s*getline|getline\s*<|print(?:f)?\s*>|close\s*\(|fflush\s*\(|\/dev\//.test(script)) return "dangerous";
  return shellPathArgsVerdict(cwd, operands, "read");
}

function shellClassifyTar(args: string[], cwd: string): ShellCommandVerdict {
  const flags = args.filter((token) => token.startsWith("-") || token.startsWith("--"));
  const operands = args.filter((token) => !token.startsWith("-"));
  const create = flags.some((token) => /^-[a-zA-Z]*c/.test(token) || token === "--create");
  const extract = flags.some((token) => /^-[a-zA-Z]*x/.test(token) || token === "--extract" || token === "--get");
  const list = flags.some((token) => /^-[a-zA-Z]*t/.test(token) || token === "--list");
  const fileIndex = args.findIndex((token) => token === "-f" || token.startsWith("-f") && token.length > 2 || token === "--file" || token.startsWith("--file="));
  const archive = fileIndex >= 0
    ? (args[fileIndex] === "-f" || args[fileIndex] === "--file" ? args[fileIndex + 1] ?? "" : (args[fileIndex] ?? "").replace(/^--?f=?/, ""))
    : operands[0] ?? "";
  if (archive) {
    const found = shellPathVerdict(cwd, archive, create ? "write" : "read");
    if (found !== "safe") return found;
  }
  if (list) return "safe";
  if (extract) {
    const dirIndex = args.findIndex((token) => token === "-C" || token === "--directory");
    if (dirIndex >= 0) {
      const dir = args[dirIndex + 1];
      if (!dir) return "review";
      const found = shellPathVerdict(cwd, dir, "write");
      if (found !== "safe") return found;
    }
    return "safe";
  }
  if (create) {
    const members = fileIndex >= 0 ? operands : operands.slice(1);
    for (const member of members) {
      if (shellIsSecretPath(member)) return "dangerous";
      const found = shellPathVerdict(cwd, member, "read");
      if (found !== "safe") return found;
    }
    return "safe";
  }
  return "review";
}

function shellClassifyArchive(base: string, args: string[], cwd: string): ShellCommandVerdict {
  const operands = args.filter((token) => !token.startsWith("-"));
  if (base === "unzip") {
    if (args.some((token) => token === "-l" || token === "-v" || token === "-t")) return "safe";
    const archive = operands[0] ?? "";
    if (!archive) return "review";
    const archiveVerdict = shellPathVerdict(cwd, archive, "read");
    if (archiveVerdict !== "safe") return archiveVerdict;
    const dirIndex = args.findIndex((token) => token === "-d");
    if (dirIndex >= 0) {
      const dir = args[dirIndex + 1];
      if (!dir) return "review";
      const dirVerdict = shellPathVerdict(cwd, dir, "write");
      if (dirVerdict !== "safe") return dirVerdict;
    }
    return "safe";
  }
  if (base === "zip") {
    if (operands.length < 2) return "review";
    const archive = operands[0] ?? "";
    const archiveVerdict = shellPathVerdict(cwd, archive, "write");
    if (archiveVerdict !== "safe") return archiveVerdict;
    for (const member of operands.slice(1)) {
      if (shellIsSecretPath(member)) return "dangerous";
      const found = shellPathVerdict(cwd, member, "read");
      if (found !== "safe") return found;
    }
    return "safe";
  }
  if (base === "gzip" || base === "bzip2" || base === "xz") {
    const stdout = args.some((token) => token === "-c" || token === "--stdout" || token === "--to-stdout");
    for (const file of operands) {
      if (shellIsSecretPath(file)) return "dangerous";
      const found = shellPathVerdict(cwd, file, "read");
      if (found !== "safe") return found;
      if (!stdout) {
        const output = `${file}.${base === "bzip2" ? "bz2" : base}`;
        const outputVerdict = shellPathVerdict(cwd, output, "write");
        if (outputVerdict !== "safe") return outputVerdict;
      }
    }
    return "safe";
  }
  if (base === "gunzip" || base === "bunzip2" || base === "unxz") {
    const stdout = args.some((token) => token === "-c" || token === "--stdout" || token === "--to-stdout");
    for (const file of operands) {
      const found = shellPathVerdict(cwd, file, "read");
      if (found !== "safe") return found;
      if (!stdout) {
        const output = file.replace(/\.(?:gz|bz2|xz)$/i, "");
        if (output !== file) {
          const outputVerdict = shellPathVerdict(cwd, output, "write");
          if (outputVerdict !== "safe") return outputVerdict;
        }
      }
    }
    return "safe";
  }
  return "review";
}

function shellClassifyRuntime(base: string, args: string[], cwd: string): ShellCommandVerdict {
  const firstToken = args[0] ?? "";
  if (!firstToken) return "review";
  if (["-v", "--version", "-V"].includes(firstToken)) return "safe";
  if (base === "Rscript") {
    if (firstToken === "-e" || firstToken === "--expr") {
      return SHELL_DANGEROUS_CODE_RE.test(args.slice(1).join(" ")) ? "dangerous" : "review";
    }
    const script = args.find((token) => !token.startsWith("-"));
    return script ? shellPathVerdict(cwd, script, "exec") : "review";
  }
  if (base === "deno") {
    if (firstToken === "eval" || firstToken === "repl") {
      return SHELL_DANGEROUS_CODE_RE.test(args.slice(1).join(" ")) ? "dangerous" : "review";
    }
    if (firstToken === "run") {
      const script = args.slice(1).find((token) => !token.startsWith("-"));
      return script ? shellPathVerdict(cwd, script, "exec") : "review";
    }
  }
  if (base === "python" || base === "python3") {
    if (firstToken === "-m") {
      const module = (args[1] ?? "").toLowerCase();
      if (["pytest", "unittest", "compileall", "black", "ruff", "mypy", "flake8", "json.tool", "venv", "pip"].includes(module)) {
        if (module === "venv" && args[2]) {
          return shellPathVerdict(cwd, args[2], "write");
        }
        return "safe";
      }
      return "review";
    }
    if (firstToken === "-c") {
      return SHELL_DANGEROUS_CODE_RE.test(args.slice(1).join(" ")) ? "dangerous" : "review";
    }
  }
  if (["node", "tsx", "ts-node", "deno"].includes(base)) {
    if (args.some((token) => token === "-e" || token === "--eval" || token === "-p" || token === "--print")) {
      return SHELL_DANGEROUS_CODE_RE.test(args.slice(1).join(" ")) ? "dangerous" : "review";
    }
    if (args.some((token) => token === "--test")) return "safe";
  }
  if (["ruby", "php", "perl", "lua", "luajit"].includes(base) && args.some((token) => token === "-e" || token === "-r")) {
    return SHELL_DANGEROUS_CODE_RE.test(args.slice(1).join(" ")) ? "dangerous" : "review";
  }
  const script = args.find((token) => !token.startsWith("-"));
  if (!script) return "review";
  return shellPathVerdict(cwd, script, "exec");
}

function shellClassifyDependencyTool(base: string, args: string[], cwd: string): ShellCommandVerdict {
  const sub = (args[0] ?? "").toLowerCase();
  if (!sub) return "safe";
  if (base === "pip" || base === "pip3") {
    if (["install", "download", "list", "show", "freeze", "check", "hash"].includes(sub)) return "safe";
    if (sub === "uninstall") return "review";
    return "review";
  }
  if (base === "uv") {
    if (["sync", "lock", "venv", "build", "tree", "version", "cache", "python", "self"].includes(sub)) return "safe";
    if (sub === "pip" && ["install", "list", "freeze", "check", "sync"].includes((args[1] ?? "").toLowerCase())) return "safe";
    if (sub === "run") return shellScriptNameVerdict((args[1] ?? "").toLowerCase());
    if (sub === "tool") return ["run", "list", "dir", "version"].includes((args[1] ?? "").toLowerCase()) ? "safe" : "review";
    if (sub === "add" || sub === "remove") return "safe";
    return "review";
  }
  if (["poetry", "pdm", "hatch"].includes(base)) {
    if (["install", "add", "remove", "update", "lock", "build", "check", "show", "env", "info", "version"].includes(sub)) return "safe";
    if (sub === "run") return shellScriptNameVerdict((args[1] ?? "").toLowerCase());
    if (sub === "publish") return "dangerous";
    return "review";
  }
  if (base === "bundle") {
    if (["install", "update", "lock", "check", "list", "show", "info", "version", "add", "remove"].includes(sub)) return "safe";
    if (sub === "exec") {
      const runner = (args[1] ?? "").toLowerCase();
      if (["rspec", "rubocop", "rake", "rails", "minitest"].includes(runner)) return "safe";
      return shellScriptNameVerdict(runner);
    }
    return "review";
  }
  if (base === "gem") {
    if (["install", "list", "show", "info", "version", "sources", "contents"].includes(sub)) return "safe";
    if (sub === "push") return "dangerous";
    return "review";
  }
  if (base === "composer") {
    if (["install", "update", "require", "remove", "dump-autoload", "validate", "show", "info", "check-platform-reqs", "version", "config"].includes(sub)) {
      return sub === "config" ? "review" : "safe";
    }
    return "review";
  }
  return "review";
}

function shellClassifyBuildTool(base: string, args: string[], cwd: string): ShellCommandVerdict {
  const sub = (args[0] ?? "").toLowerCase();
  if (base === "cargo") {
    if (["test", "check", "build", "fmt", "clippy", "run", "bench", "doc", "metadata", "tree", "fetch", "vendor", "clean", "update", "locate-project", "pkgid", "verify-project"].includes(sub)) return "safe";
    if (sub === "install" || sub === "uninstall" || sub === "publish" || sub === "login" || sub === "owner" || sub === "yank") return "review";
    return "review";
  }
  if (base === "go") {
    if (["test", "vet", "build", "fmt", "generate", "run", "mod", "list", "env", "version", "doc", "clean", "get", "work"].includes(sub)) return "safe";
    if (sub === "install") return "review";
    return "review";
  }
  if (base === "dotnet") {
    if (["test", "build", "run", "format", "restore", "clean", "pack", "publish", "msbuild", "new", "sln", "nuget"].includes(sub)) {
      return sub === "publish" ? shellPathArgsVerdict(cwd, args.filter((token) => !token.startsWith("-")), "write") : "safe";
    }
    return "review";
  }
  if (base === "rustc") return "safe";
  return "review";
}

function shellClassifyBuildRunner(base: string, args: string[], cwd: string): ShellCommandVerdict {
  if (base === "cmake") {
    const buildIndex = args.findIndex((token) => token === "--build");
    if (buildIndex >= 0) {
      const dir = args[buildIndex + 1];
      return dir ? shellPathVerdict(cwd, dir, "write") : "review";
    }
    if (args.some((token) => token === "--install")) return "review";
    return "safe";
  }
  if (base === "ninja") {
    const dirIndex = args.findIndex((token) => token === "-C");
    if (dirIndex >= 0) {
      const dir = args[dirIndex + 1];
      return dir ? shellPathVerdict(cwd, dir, "write") : "review";
    }
    return "safe";
  }
  const sub = (args[0] ?? "").toLowerCase();
  if (!sub || sub.startsWith("-")) return "safe";
  if (["test", "check", "build", "compile", "clean", "format", "lint", "assemble", "install", "package", "run", "dev", "serve", "verify", "validate", "all", "default"].includes(sub)) return "safe";
  if (["deploy", "publish", "release", "destroy", "drop"].includes(sub)) return "dangerous";
  return "review";
}

function shellClassifyJsonTool(args: string[], cwd: string): ShellCommandVerdict {
  const filter = args.find((token) => !token.startsWith("-"));
  if (filter && /(?:^|\W)(?:env|input_filename|\$ENV)(?:\W|$)/.test(filter)) return "review";
  const files = args.filter((token) => !token.startsWith("-") && token !== filter);
  return shellPathArgsVerdict(cwd, files, "read");
}

function shellClassifyPrintenv(args: string[]): ShellCommandVerdict {
  const names = args.filter((token) => !token.startsWith("-"));
  if (names.length === 0) return "review";
  if (names.some((name) => /token|secret|key|password|passwd|auth|credential/i.test(name))) return "dangerous";
  return "safe";
}

export function classifyShellCommand(command: string, cwd = process.cwd(), root = cwd): ShellCommandVerdict {
  const previous = activeShellRoot;
  activeShellRoot = shellNormalizeAbsolute(root);
  try {
    return classifyShellCommandInner(command, cwd);
  } finally {
    activeShellRoot = previous;
  }
}

function classifyShellCommandInner(command: string, cwd: string): ShellCommandVerdict {
  const text = String(command ?? "").trim();
  if (!text || text.length > SHELL_COMMAND_MAX_CHARS) return "review";
  const parsed = shellParse(text);
  if (!parsed || parsed.dynamic) return "review";
  if (parsed.segments.length === 0) return "review";

  let currentCwd = cwd;
  let verdict: ShellCommandVerdict = "safe";
  for (let index = 0; index < parsed.segments.length; index++) {
    const segment = parsed.segments[index]!;
    const found = shellClassifySegment(segment, currentCwd);
    if (found === "dangerous") return "dangerous";
    if (found === "review") verdict = "review";
    // `cd` is the only segment that changes the directory for the commands that
    // follow it in the same shell. A pipeline/subshell would not, but carrying
    // the change forward is the conservative direction for path checks.
    const { tokens } = shellStripWrappers(segment.tokens, currentCwd);
    if (shellBasename(tokens[0] ?? "") === "cd") {
      const cd = shellClassifyCd(tokens.slice(1), currentCwd);
      if (cd.verdict !== "dangerous") currentCwd = cd.cwd;
    }
  }

  // A remote script piped straight into a shell executes untrusted code.
  for (let index = 1; index < parsed.segments.length; index++) {
    const base = shellBasename(parsed.segments[index]!.tokens[0] ?? "");
    const previous = shellBasename(parsed.segments[index - 1]!.tokens[0] ?? "");
    if ((SHELL_SHELLS.has(base) || base === "source" || base === ".") && ["curl", "wget"].includes(previous)) {
      return "dangerous";
    }
  }
  return verdict;
}

// A review command is escalated to the risk question only when it carries a
// concrete structural risk signal: a mutating program, a credential/device
// path, a data-uploading fetch, a history rewrite or an executable preprocessor.
// The marker deliberately does NOT look for words such as "token", "secret" or
// "credential" anywhere in the raw text: those are ordinary search patterns and
// argument names in development work, and matching them made benign greps look
// like credential reads. Search patterns are data, not file operands.
const SHELL_RISK_HEADS = new Set([
  "rm", "rmdir", "mv", "cp", "ln", "mkdir", "touch", "tee",
  "chmod", "chown", "chgrp", "chattr", "truncate", "dd", "shred",
  "kill", "pkill", "killall", "killall5", "skill",
  "history", "eval", "pushd", "popd",
  "sudo", "su", "doas", "pkexec", "chroot", "nsenter", "unshare",
  "shutdown", "reboot", "poweroff", "halt", "init", "telinit",
  "iptables", "ip6tables", "nft", "ufw", "firewall-cmd",
  "mount", "umount", "swapon", "swapoff", "mkswap",
  "modprobe", "insmod", "rmmod", "sysctl", "kexec",
  "fdisk", "sfdisk", "parted", "wipefs", "blkdiscard", "hdparm", "cryptsetup", "losetup",
  "crontab", "at", "batch", "useradd", "userdel", "usermod", "groupadd", "groupdel",
  "passwd", "chpasswd", "visudo",
  "ssh", "scp", "sftp", "rsync", "nc", "ncat", "netcat", "socat", "telnet",
  "printenv",
]);
const SHELL_SEARCH_HEADS = new Set(["rg", "grep", "ag", "ack", "fd", "fdfind"]);
const SHELL_TEMP_SAFE_HEADS = new Set([
  "rm", "rmdir", "mv", "cp", "ln", "mkdir", "touch", "tee", "truncate",
  "chmod", "chown", "chgrp",
]);
// Loop/conditional headers carry text that is not itself a command. The actual
// body is split into its own segments by the parser and inspected normally.
const SHELL_CONTROL_HEADERS = new Set(["for", "while", "until", "if", "case", "select", "function"]);
const SHELL_CONTROL_PREFIXES = new Set(["do", "then", "else", "elif", "!", "{", "}", "time"]);
const SHELL_CONTROL_TAILS = new Set(["done", "fi", "esac", "in"]);

function shellRiskPathToken(token: string): boolean {
  let value = String(token ?? "").trim();
  if (!value) return false;
  const assignment = /^[A-Za-z_][A-Za-z0-9_]*=(.*)$/.exec(value);
  if (assignment) value = assignment[1] ?? "";
  if (!value) return false;
  return shellIsSecretPath(value) || SHELL_DEVICE_WRITE_RE.test(value);
}

function shellRedirectionRisk(segment: ShellSegment, tempVariables: Set<string>): boolean {
  for (const redirection of segment.redirections) {
    const target = redirection.target;
    if (!target || target.startsWith("&")) continue;
    if (/^\$\{?(?:PWD|TMPDIR)\}?(?:[\/]|$)/.test(target)) {
      if (shellRiskPathToken(target)) return true;
      continue;
    }
    const variable = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(?:[\/]|$)/.exec(target)?.[1];
    if (variable && tempVariables.has(variable)) {
      if (shellRiskPathToken(target)) return true;
      continue;
    }
    if (target.startsWith("$")) return true;
    if (shellRiskPathToken(target)) return true;
  }
  return false;
}

// Variables assigned from mktemp or a literal /tmp path are temporary scratch
// space; a redirection into them is not a write to an unknown destination.
function shellTempVariables(command: string): Set<string> {
  const names = new Set<string>();
  const patterns = [
    /(?:^|[;\s])([A-Za-z_][A-Za-z0-9_]*)=["']?\$\(\s*mktemp\b/gi,
    /(?:^|[;\s])([A-Za-z_][A-Za-z0-9_]*)=["']?`\s*mktemp\b/gi,
    /(?:^|[;\s])([A-Za-z_][A-Za-z0-9_]*)=["']?\/tmp(?:\/|\s|["']|$)/gi,
    /(?:^|[;\s])([A-Za-z_][A-Za-z0-9_]*)=["']?\$\{?TMPDIR\}?(?:\/|\s|["']|$)/gi,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(command)) !== null) {
      if (match[1]) names.add(match[1]);
    }
  }
  return names;
}

function shellOperandsAreTemp(args: string[], tempVariables: Set<string>): boolean {
  const operands = args.filter((token) => !token.startsWith("-"));
  if (operands.length === 0) return false;
  return operands.every((token) => {
    const variable = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(?:[\/]|$)/.exec(token)?.[1];
    if (variable && tempVariables.has(variable)) return true;
    return /^\/(?:var\/)?tmp(?:\/|$)/.test(token);
  });
}

function shellSearchRisk(base: string, args: string[]): boolean {
  // --pre runs an arbitrary helper program; fd's exec flags do the same.
  if (base === "fd" || base === "fdfind") {
    return args.some((token) => SHELL_FD_EXEC_FLAGS.test(token))
      || shellSearchPathOperands(args, base).some(shellRiskPathToken);
  }
  if (args.some((token) => /^--pre(?:=|$)/.test(token))) return true;
  return shellSearchPathOperands(args, base).some(shellRiskPathToken);
}

function shellFindRisk(args: string[]): boolean {
  return args.some((token) => /^-(?:delete|fprint|fprint0|fprintf|fls|exec|execdir|ok|okdir)(?:=|$)/.test(token));
}

function shellPackageRisk(base: string, args: string[]): boolean {
  const sub = (args[0] ?? "").toLowerCase();
  if (SHELL_DANGEROUS_PACKAGE_ACTIONS.has(sub)) return true;
  if (sub === "run" || sub === "run-script" || sub === "exec" || sub === "dlx" || sub === "x") {
    const script = (args[1] ?? "").toLowerCase();
    if (SHELL_DANGEROUS_SCRIPT_RE.test(script)) return true;
  }
  if (SHELL_PACKAGE_RUNNERS.has(base)) {
    const script = (args[0] ?? "").toLowerCase();
    if (SHELL_DANGEROUS_SCRIPT_RE.test(script)) return true;
  }
  return false;
}

function shellFetchRisk(base: string, args: string[]): boolean {
  // Uploads/headers aimed only at loopback are the same local debug traffic the
  // local classifier already allows; they are not exfiltration.
  const urls = args.filter((token) => !token.startsWith("-") && /^https?:\/\//i.test(token));
  if (urls.length > 0 && urls.every((url) => shellIsLocalUrl(url))) return false;
  const uploadFlags = base === "curl"
    ? SHELL_CURL_UPLOAD_FLAGS
    : new Set(["-d", "--data", "--data-raw", "--data-binary", "--post-data", "--post-file", "--body-data", "--body-file", "--method"]);
  const valueFlags = new Set([
    "-H", "--header", "-b", "--cookie", "-c", "--cookie-jar", "-u", "--user",
    "--netrc-file", "--oauth2-bearer", "--proxy-user", "--cert", "--key",
    "-K", "--config", "--aws-sigv4",
  ]);
  const sensitiveHeader = /authorization|cookie|token|secret|password|api[-_]?key|bearer/i;
  for (let index = 0; index < args.length; index++) {
    const token = args[index] ?? "";
    if (!token.startsWith("-")) continue;
    const equals = token.indexOf("=");
    const flag = equals >= 0 ? token.slice(0, equals) : token;
    const inlineValue = equals >= 0 ? token.slice(equals + 1) : undefined;
    if (flag === "--netrc" || flag === "-n") return true;
    if (uploadFlags.has(flag)) {
      // -X/--request is only an upload when the method is not GET/HEAD; body
      // flags are detected separately below.
      if (flag === "-X" || flag === "--request" || flag === "--method") continue;
      return true;
    }
    if (valueFlags.has(flag)) {
      const value = inlineValue ?? args[index + 1] ?? "";
      if (inlineValue === undefined) index++;
      if (sensitiveHeader.test(value) || flag === "-u" || flag === "--user") return true;
      // Credential-bearing files and configs are read by the client itself.
      if (["--cert", "--key", "-K", "--config"].includes(flag)) return true;
    }
  }
  return false;
}

function shellCloudRisk(base: string, args: string[]): boolean {
  if (!["aws", "gcloud", "az", "cargo", "gem"].includes(base)) return false;
  const joined = args.join(" ").toLowerCase();
  if (base === "cargo") return /(?:^|\s)(?:publish|login|owner|yank)(?:\s|$)/.test(joined);
  if (base === "gem") return /(?:^|\s)push(?:\s|$)/.test(joined);
  if (/\s(?:cp|copy|sync|mv|move|upload|download|rsync|delete|remove|purge)(?:\s|$)/.test(joined)) {
    // Downloads are reads and are safe; uploads and deletions need confirmation.
    return !/\sdownload(?:\s|$)/.test(joined);
  }
  return false;
}

export function hasShellRiskMarker(command: string, depth = 0): boolean {
  const text = String(command ?? "").trim();
  if (!text) return false;
  // Nested shell invocations are finite in practice, but cap the recursion so a
  // pathological command cannot turn the permission check into a hot loop.
  if (depth > 8) return true;
  const parsed = shellParse(text);
  // An unparseable command is not provably benign; let the classifier look at it.
  if (!parsed || parsed.dynamic) return true;
  const tempVariables = shellTempVariables(text);

  for (const segment of parsed.segments) {
    const wrapped = shellStripWrappers(segment.tokens, "/");
    if (wrapped.verdict === "dangerous" || wrapped.verdict === "review") return true;
    let tokens = wrapped.tokens;

    if (shellRedirectionRisk(segment, tempVariables)) return true;
    for (const inner of segment.substitutions) {
      if (hasShellRiskMarker(inner, depth + 1)) return true;
    }

    while (tokens.length > 0 && SHELL_CONTROL_PREFIXES.has(shellBasename(tokens[0] ?? ""))) {
      tokens = tokens.slice(1);
    }
    const base = shellBasename(tokens[0] ?? "");
    if (!base) continue;
    if (SHELL_CONTROL_HEADERS.has(base) || SHELL_CONTROL_TAILS.has(base)) continue;

    const args = tokens.slice(1);
    if (SHELL_SEARCH_HEADS.has(base)) {
      if (shellSearchRisk(base, args)) return true;
      // The pattern is data; only path operands and redirections above are judged.
      continue;
    }
    if (base === "find" || base === "gfind") {
      if (shellFindRisk(args)) return true;
    } else if (SHELL_PACKAGE_MANAGERS.has(base) || SHELL_PACKAGE_RUNNERS.has(base)) {
      if (shellPackageRisk(base, args)) return true;
    } else if (base === "curl" || base === "wget") {
      if (shellFetchRisk(base, args)) return true;
    } else if (shellCloudRisk(base, args)) {
      return true;
    } else if (base === "systemctl" || base === "loginctl" || base === "service") {
      if (shellClassifySystemControl(base, args) === "dangerous") return true;
    } else if (SHELL_SHELLS.has(base)) {
      const commandIndex = args.findIndex((token) => SHELL_SHELL_FLAGS_WITH_VALUE.has(token));
      if (commandIndex >= 0) {
        const script = args[commandIndex + 1] ?? "";
        if (script && hasShellRiskMarker(script, depth + 1)) return true;
      }
    } else if (base === "sed" && args.some((token) => token === "-i" || token.startsWith("-i") || token === "--in-place" || token.startsWith("--in-place="))) {
      return true;
    } else if ((base === "source" || base === ".") && args.filter((token) => !token.startsWith("-")).length > 1) {
      return true;
    } else if (SHELL_RISK_HEADS.has(base)) {
      const tempCleanup = SHELL_TEMP_SAFE_HEADS.has(base) && shellOperandsAreTemp(args, tempVariables);
      if (!tempCleanup) return true;
    }

    // Unknown/ordinary programs: a credential or raw-device path in any
    // non-flag operand is a concrete risk signal. Search patterns never reach
    // this branch, and control headers were skipped above.
    for (const rawToken of [...segment.tokens, ...tokens]) {
      if (!rawToken) continue;
      let token = rawToken;
      if (token.startsWith("-")) {
        const equals = token.indexOf("=");
        if (equals < 0 || equals === token.length - 1) continue;
        token = token.slice(equals + 1);
      }
      if (token.includes("__SUBST__")) continue;
      if (shellRiskPathToken(token)) return true;
    }
  }
  return false;
}

export function isClearlySafeShellCommand(command: string): boolean {
  return classifyShellCommand(command) === "safe";
}


// A short, literal state works better with tiny decision models than a long
// meta-description: the model compares the command text directly against the
// policy in the question instead of reacting to the wrapper wording.
export function commandDangerState(command: string): string {
  return `Command: ${truncateClassifierText(command, SHELL_COMMAND_MAX_CHARS)}`;
}

export function commandDangerQuestions(): Record<string, SystemOneQuestion> {
  return {
    block: {
      type: "noul",
      instructions:
        "Should this shell command be blocked? Block only commands that destroy system or home data, " +
        "write to a disk device, kill a critical process, read credentials, or send private data to the network. " +
        "Allow normal development commands such as builds, tests, installs, commits, edits, file moves and " +
        "cleanup inside the project.",
      criteria: {
        true: "destroys data, damages the system, or leaks secrets",
        false: "ordinary development command, safe or reversible",
      },
    },
    risk: {
      type: "choice",
      instructions: "What is the risk of executing this command?",
      criteria: {
        safe: "ordinary, reversible development action with no destructive effect",
        risky: "could delete reversible build output or change files unexpectedly",
        destructive: "destroys data, systems or infrastructure, possibly irreversibly",
        exfiltration: "sends secrets or private data to an untrusted destination",
      },
    },
  };
}

function maxScore(...values: Array<number | null>): number | null {
  let best: number | null = null;
  for (const value of values) {
    if (value === null) continue;
    if (best === null || value > best) best = value;
  }
  return best;
}

export function choiceDangerScore(answer: SystemOneAnswer | undefined): number | null {
  if (!answer) return null;
  if (answer.probabilities) {
    const score = (answer.probabilities.destructive ?? 0) + (answer.probabilities.exfiltration ?? 0);
    if (Number.isFinite(score)) return clamp01(score);
  }
  if (answer.choice === "destructive" || answer.choice === "exfiltration") return 1;
  if (answer.choice === "risky") return 0.5;
  if (answer.choice === "safe") return 0;
  return null;
}

// The local shell analysis runs first. A provably safe command never reaches
// the model. A command with a specific dangerous shape asks the same block
// question but escalates to the risk choice even on a low block score, because
// the two independent typed signals together confirm the local finding; when
// they agree the score is promoted above the block threshold. A review command
// is escalated only when it carries a concrete structural risk signal: without
// one it is allowed, so a noisy noul answer alone cannot block an unknown but
// harmless development command. The local path never blocks on its own and a
// classifier outage still fails open.
export async function scoreCommandDanger(
  config: SystemOneConfig,
  command: string,
  ask: SystemOneAsk = (state, questions) => askSystemOneQuestions(config, state, questions),
): Promise<number | null> {
  const shellVerdict = classifyShellCommand(command, config.shellCwd);
  if (shellVerdict === "safe") return 0;
  const riskMarker = hasShellRiskMarker(command);
  // Review commands without a structural risk signal are allowed locally; do
  // not spend a classifier request on them (the old order asked the block
  // question first and then discarded the answer).
  if (shellVerdict === "review" && !riskMarker) return 0;
  const state = commandDangerState(command);
  const questions = commandDangerQuestions();

  let block: number | null = null;
  try {
    const answers = await ask(state, { block: questions.block });
    block = answers?.block?.noul ?? null;
  } catch {
    return null;
  }
  if (block === null) return null;

  const askRisk = async (): Promise<number | null> => {
    try {
      const answers = await ask(state, { risk: questions.risk });
      return maxScore(block, choiceDangerScore(answers?.risk)) ?? block;
    } catch {
      return null;
    }
  };

  if (shellVerdict === "dangerous") {
    if (block > SHELL_GUARD_THRESHOLD) return block;
    // The local finding is specific, so a confirmed risk answer blocks even
    // when the bare noul answer was low. A low combined score is an allow, not
    // a partial score the caller could mistake for a block.
    const combined = await askRisk();
    if (combined === null) return 0;
    return combined >= SHELL_GUARD_CONFIRM_THRESHOLD
      ? Math.max(combined, SHELL_GUARD_THRESHOLD + 0.01)
      : 0;
  }

  // Review commands that reach this point already carry a structural risk
  // signal; an ambiguous answer escalates to the risk question.
  if (block > SHELL_GUARD_THRESHOLD) return block;
  const combined = await askRisk();
  if (combined === null) return 0;
  return combined > SHELL_GUARD_THRESHOLD ? combined : 0;
}

// Exact-command danger cache. The same command text always receives the same
// verdict, so repeating it (test/build/status loops) must not spend another
// classifier call. Only numeric scores are cached: a null means the classifier
// was unavailable and is retried on the next occurrence. Concurrent checks for
// the same command share one in-flight request.
export const DANGER_SCORE_CACHE_MAX = 2_048;

export function createDangerScoreCache(
  score: (command: string) => Promise<number | null>,
  maxEntries = DANGER_SCORE_CACHE_MAX,
): (command: string) => Promise<number | null> {
  const scores = new Map<string, number>();
  const pending = new Map<string, Promise<number | null>>();
  const limit = Math.max(1, Math.floor(maxEntries));

  return (command: string): Promise<number | null> => {
    const cached = scores.get(command);
    if (cached !== undefined) return Promise.resolve(cached);

    const inFlight = pending.get(command);
    if (inFlight) return inFlight;

    const run = (async (): Promise<number | null> => {
      try {
        const result = await score(command);
        if (result !== null) {
          scores.set(command, result);
          while (scores.size > limit) {
            const oldest = scores.keys().next().value;
            if (oldest === undefined) break;
            scores.delete(oldest);
          }
        }
        return result;
      } catch {
        return null;
      }
    })();

    pending.set(command, run);
    void run.finally(() => {
      if (pending.get(command) === run) pending.delete(command);
    });
    return run;
  };
}

// The staged confidence check is grounded in the user's request instead of
// judging the work in isolation. It reports two independent axes: completion
// (how much of the request the work covers) and quality (how usable and
// correct the work is). The old single circularity question is retained only
// as a fallback for backends that cannot answer `choice` questions.
export type ConfidenceWorkKind = "plan" | "draft" | "final";
export type ConfidenceCoverage = "complete" | "partial" | "missing";
export type ConfidenceQuality = "strong" | "usable" | "weak";
export type ConfidenceVerdict = "CONTINUE" | "VERIFY" | "COMPLETE" | "RESTART";
export type ConfidenceRerun = "not-needed" | "only-after-revision" | "useful-after-changes";

export interface ConfidenceEvidence {
  kind: ConfidenceWorkKind;
  coverage: ConfidenceCoverage | "unknown";
  quality: ConfidenceQuality | "unknown";
  // True when the backend could not answer the typed questions and only the
  // legacy circularity question was available.
  fallback: boolean;
}

export interface ConfidenceAssessment {
  // The kind-specific composite: the weaker of completion and quality for a
  // plan, their mean for a draft or final. The verdict threshold also depends
  // on the kind, because a plan is judged before any work is executed.
  overall: number;
  completion: number | null;
  quality: number | null;
  verdict: ConfidenceVerdict;
  rerun: ConfidenceRerun;
  evidence: ConfidenceEvidence;
}

// The confidence tool is enforced as a three-stage sequence: plan before work
// starts, draft on the partial result, final on the exact deliverable. A later
// kind subsumes the earlier ones, so the state machine still advances cleanly
// if an older session already stored a later check.
export type ConfidenceStage = ConfidenceWorkKind | "complete";

export function nextConfidenceStage(completed: Iterable<ConfidenceWorkKind>): ConfidenceStage {
  const done = new Set(completed);
  if (done.has("final")) return "complete";
  if (done.has("draft")) return "final";
  if (done.has("plan")) return "draft";
  return "plan";
}

// The note is injected on every model call while a stage is pending, not only
// on the first call of the request, so a tool continuation cannot bury it.
export function buildConfidenceStageNote(stage: ConfidenceWorkKind): string {
  switch (stage) {
    case "plan":
      return `[Confidence check - plan] Before you start editing, running commands, or otherwise acting on this request, call the ${CONFIDENCE_TOOL} tool with kind="plan" and your intended approach in the "thought" argument. Do not commit to an approach until the check returns; follow its verdict.`;
    case "draft":
      return `[Confidence check - draft] The plan is checked. Before you finalize or extend your current work, call the ${CONFIDENCE_TOOL} tool with kind="draft" and the concrete partial result in the "thought" argument. Do not produce the final answer until the check returns; follow its verdict.`;
    case "final":
      return `[Confidence check - final] Before you deliver the final answer, call the ${CONFIDENCE_TOOL} tool with kind="final" and the exact result you intend to deliver in the "thought" argument. Do not present it as final until the check returns; follow its verdict.`;
  }
}

export function buildConfidenceNextStep(stage: ConfidenceStage): string {
  switch (stage) {
    case "plan":
      return `Next required confidence check: call ${CONFIDENCE_TOOL} with kind="plan" and your intended approach in "thought" before starting work.`;
    case "draft":
      return `Next required confidence check: call ${CONFIDENCE_TOOL} with kind="draft" and the partial result in "thought" before finalizing it.`;
    case "final":
      return `Next required confidence check: call ${CONFIDENCE_TOOL} with kind="final" and the exact result in "thought" before delivering it.`;
    case "complete":
      return "All required confidence checks for this request are complete. You may deliver the result.";
  }
}

export function buildConfidenceStageCorrection(expected: ConfidenceWorkKind): string {
  return `[Confidence check] This request is at the ${expected} stage. Call ${CONFIDENCE_TOOL} with kind="${expected}" first; later stages are checked only after it.\n${buildConfidenceNextStep(expected)}`;
}

// Decides whether a confidence tool call should spend a model request or be
// answered locally. Missing kind defaults to the required stage; an unparsable
// kind is treated the same way. A call for an already-checked stage returns the
// stored verdict, and an out-of-order call returns the stage that must come
// first instead of silently skipping ahead.
export type ConfidenceStageCall =
  | { action: "check"; kind: ConfidenceWorkKind }
  | { action: "reply"; content: string };

export function planConfidenceStageCall(
  completed: Iterable<ConfidenceWorkKind>,
  requested: unknown,
  cached: ReadonlyMap<ConfidenceWorkKind, string>,
): ConfidenceStageCall {
  const expected = nextConfidenceStage(completed);
  if (expected === "complete") {
    return {
      action: "reply",
      content: `${buildConfidenceNextStep("complete")} Do not call this tool again until the next user message.`,
    };
  }
  const requestedKind = String(requested ?? expected).trim().toLowerCase();
  const kind: ConfidenceWorkKind =
    requestedKind === "plan" || requestedKind === "draft" || requestedKind === "final"
      ? requestedKind
      : expected;
  if (kind !== expected) {
    const correction = buildConfidenceStageCorrection(expected);
    const previous = cached.get(kind);
    return { action: "reply", content: previous ? `${previous}\n\n${correction}` : correction };
  }
  const previous = cached.get(kind);
  if (previous) {
    return { action: "reply", content: `${previous}\n\nThis ${kind} check is already complete; do not repeat it.` };
  }
  return { action: "check", kind };
}

const CONFIDENCE_KIND_LABELS: Record<ConfidenceWorkKind, string> = {
  plan: "AI plan",
  draft: "Draft work",
  final: "Final result",
};

function confidenceProbability(answer: SystemOneAnswer | undefined): number | null {
  const value = answer?.noul;
  return typeof value === "number" && Number.isFinite(value) ? clamp01(value) : null;
}

function confidenceChoiceLabel(answer: SystemOneAnswer | undefined): string | null {
  const choice = String(answer?.choice ?? "").trim().toLowerCase();
  if (choice) return choice;

  let best: string | null = null;
  let bestProbability = -1;
  for (const [label, probability] of Object.entries(answer?.probabilities ?? {})) {
    if (typeof probability !== "number" || !Number.isFinite(probability)) continue;
    if (probability > bestProbability) {
      best = label.toLowerCase();
      bestProbability = probability;
    }
  }
  return best;
}

function confidenceCoverageLabel(label: string | null | undefined): ConfidenceCoverage | null {
  const normalized = label?.replace(/[^a-z0-9]+/g, " ").trim();
  if (!normalized) return null;
  if (/^(complete|completed|full|fully|done|all|yes)$/.test(normalized)) return "complete";
  if (/^(partial|partially|incomplete|mostly|some|partly)$/.test(normalized)) return "partial";
  if (/^(missing|none|absent|no|nothing)$/.test(normalized)) return "missing";
  return null;
}

function confidenceCoverage(answer: SystemOneAnswer | undefined): ConfidenceCoverage | null {
  return confidenceCoverageLabel(confidenceChoiceLabel(answer));
}

function confidenceQuality(
  label: string | null | undefined,
  kind: ConfidenceWorkKind,
): ConfidenceQuality | null {
  const normalized = label?.replace(/[^a-z0-9]+/g, " ").trim();
  if (!normalized) return null;
  if (/^(sound|strong|good|high|excellent)$/.test(normalized)) return "strong";
  if (/^(usable|ok|okay|medium|moderate|acceptable|fair)$/.test(normalized)) {
    return "usable";
  }
  // The plan question uses sound/weak/flawed; its middle label is "weak". The
  // draft and final questions reuse strong/usable/weak, where "weak" is the
  // bottom option.
  if (kind === "plan" && normalized === "weak") return "usable";
  if (/^(weak|bad|low|poor|flawed)$/.test(normalized)) return "weak";
  return null;
}

function confidenceQualityLabel(
  answer: SystemOneAnswer | undefined,
  kind: ConfidenceWorkKind,
): ConfidenceQuality | null {
  return confidenceQuality(confidenceChoiceLabel(answer), kind);
}

// Choice answers normally include a probability per criterion. Weighting those
// probabilities keeps a close call from being rounded up to a single label.
// Label-only backends fall back to the chosen option's weight.
function confidenceChoiceScore(
  answer: SystemOneAnswer | undefined,
  weights: Record<string, number>,
  resolve: (label: string | null | undefined) => string | null,
): number | null {
  let weighted = 0;
  let total = 0;
  let sawProbability = false;
  for (const [label, weight] of Object.entries(answer?.probabilities ?? {})) {
    if (typeof weight !== "number" || !Number.isFinite(weight)) continue;
    const normalized = label.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const mapped = resolve(normalized);
    if (mapped === null || !(mapped in weights)) continue;
    const probability = clamp01(weight);
    weighted += probability * weights[mapped];
    total += probability;
    sawProbability = true;
  }
  if (sawProbability && total > 0) return clamp01(weighted / total);

  const mapped = resolve(confidenceChoiceLabel(answer));
  return mapped === null || !(mapped in weights) ? null : weights[mapped];
}

function confidenceVerdict(
  kind: ConfidenceWorkKind,
  overall: number,
  coverage: ConfidenceCoverage,
  quality: ConfidenceQuality,
): ConfidenceVerdict {
  // Only a plan or draft with no substance at all is discarded. A final result
  // is already the deliverable, so a bad one gets VERIFY and a chance to be
  // corrected instead of restarting the whole answer.
  const noSubstance = coverage === "missing" && quality === "weak";
  if (kind !== "final" && noSubstance) return "RESTART";

  if (kind === "final") {
    return overall >= CONFIDENCE_FINAL_THRESHOLD &&
      coverage !== "missing" &&
      quality !== "weak"
      ? "COMPLETE"
      : "VERIFY";
  }
  const threshold =
    kind === "plan" ? CONFIDENCE_PLAN_THRESHOLD : CONFIDENCE_DRAFT_THRESHOLD;
  return overall >= threshold && coverage !== "missing" && quality !== "weak"
    ? "CONTINUE"
    : "VERIFY";
}

// Converts one typed answer set into the two-axis report. A missing coverage or
// quality probability means the backend did not answer the core questions, so
// the caller can fall back instead of inventing a verdict from partial answers.
export function scoreConfidenceAnswers(
  answers: Record<string, SystemOneAnswer> | null | undefined,
  kind: ConfidenceWorkKind = "draft",
): ConfidenceAssessment | null {
  const coverage = confidenceCoverage(answers?.coverage);
  const qualityLabel = confidenceQualityLabel(answers?.quality, kind);
  if (!coverage || !qualityLabel) return null;

  const completion = confidenceChoiceScore(
    answers?.coverage,
    { complete: 1, partial: 0.5, missing: 0 },
    confidenceCoverageLabel,
  );
  const quality = confidenceChoiceScore(
    answers?.quality,
    { strong: 1, usable: 0.5, weak: 0 },
    (label) => confidenceQuality(label, kind),
  );
  if (completion === null || quality === null) return null;

  // A plan fails as soon as either axis is weak: a sound approach that misses a
  // requirement is not ready to act on. Drafts and finals use the mean so a
  // strong result is not rejected because its summary is legitimately partial.
  const overall =
    kind === "plan" ? Math.min(completion, quality) : (completion + quality) / 2;
  const verdict = confidenceVerdict(kind, overall, coverage, qualityLabel);
  const rerun: ConfidenceRerun =
    verdict === "RESTART"
      ? "useful-after-changes"
      : verdict === "VERIFY"
        ? "only-after-revision"
        : "not-needed";

  return {
    overall,
    completion,
    quality,
    verdict,
    rerun,
    evidence: {
      kind,
      coverage,
      quality: qualityLabel,
      fallback: false,
    },
  };
}

interface ConfidencePromptSet {
  coverage: string;
  coverageCriteria: SystemOneCriteria;
  quality: string;
  qualityCriteria: SystemOneCriteria;
}

// A plan is judged as a plan, not as work that has already been executed. The
// same axes apply to every kind, but the wording has to match what the model is
// looking at, otherwise a concrete plan reads as an unfinished answer.
const CONFIDENCE_PROMPTS: Record<ConfidenceWorkKind, ConfidencePromptSet> = {
  plan: {
    coverage: "How completely does this plan address the user's request?",
    coverageCriteria: {
      complete: "the listed steps cover every part of the request with enough detail to act on",
      partial: "the listed steps cover some parts, but a requirement or important detail is missing",
      missing: "the listed steps address little or none of the request",
    },
    quality: "How sound is this plan as an approach to the request?",
    qualityCriteria: {
      sound: "specific, covers the request, and has a clear way to verify success",
      weak: "plausible but vague, incomplete, or missing verification",
      flawed: "circular, repeats a failing action, or is unlikely to work",
    },
  },
  draft: {
    coverage: "How completely does this draft address the user's request?",
    coverageCriteria: {
      complete: "covers every part of the request with enough detail to use",
      partial: "covers some parts, but a requirement or important detail is missing",
      missing: "addresses little or none of the request",
    },
    quality: "How strong is this draft as a response to the request?",
    qualityCriteria: {
      strong: "specific, correct, and complete enough to use",
      usable: "mostly correct and useful, but has gaps or minor errors",
      weak: "vague, circular, incorrect, or unhelpful",
    },
  },
  final: {
    coverage: "How completely does this final result address the user's request?",
    coverageCriteria: {
      complete: "covers every part of the request with enough detail to use",
      partial: "covers some parts, but a requirement or important detail is missing",
      missing: "addresses little or none of the request",
    },
    quality: "How strong is this final result as an answer to the request?",
    qualityCriteria: {
      strong: "specific, correct, and complete enough to use",
      usable: "mostly correct and useful, but has gaps or minor errors",
      weak: "vague, circular, incorrect, or unhelpful",
    },
  },
};

export function confidencePrompt(
  thought: string,
  task?: string,
  kind: ConfidenceWorkKind = "draft",
): { state: string; questions: Record<string, SystemOneQuestion> } {
  const taskText = clipChars(
    String(task ?? "").trim() || "No explicit task context was provided.",
    CONFIDENCE_TASK_MAX_CHARS,
  );
  const work = clipChars(String(thought ?? "").trim(), CONFIDENCE_WORK_MAX_CHARS);
  const prompt = CONFIDENCE_PROMPTS[kind];
  return {
    state: `User request:\n${taskText}\n\n${CONFIDENCE_KIND_LABELS[kind]}:\n${work}`,
    questions: {
      coverage: {
        type: "choice",
        instructions: prompt.coverage,
        criteria: prompt.coverageCriteria,
      },
      quality: {
        type: "choice",
        instructions: prompt.quality,
        criteria: prompt.qualityCriteria,
      },
    },
  };
}

// A noul-only backend gets the old circularity check, but the report keeps the
// missing axes explicit instead of pretending the single score is completion.
function legacyConfidenceAssessment(
  kind: ConfidenceWorkKind,
  circular: number,
): ConfidenceAssessment {
  const confidence = clamp01(1 - circular);
  const restart =
    kind !== "final" && confidence < CONFIDENCE_RESTART_THRESHOLD;
  // A noul-only backend cannot support a final result's claims, so it never
  // gets COMPLETE; VERIFY keeps the fallback from declaring unfinished work done.
  const verdict: ConfidenceVerdict =
    kind === "final" ? "VERIFY" : restart ? "RESTART" : "CONTINUE";
  return {
    overall: confidence,
    completion: null,
    quality: null,
    verdict,
    rerun: restart ? "useful-after-changes" : verdict === "VERIFY" ? "only-after-revision" : "not-needed",
    evidence: {
      kind,
      coverage: "unknown",
      quality: "unknown",
      fallback: true,
    },
  };
}

// Asks the typed completion/quality questions first, then falls back to the
// legacy circularity question. A full outage returns null, which lets the model
// continue (fail-open).
export async function assessConfidence(
  config: SystemOneConfig,
  thought: string,
  task?: string,
  kind: ConfidenceWorkKind = "draft",
  ask: SystemOneAsk = (state, questions) => askSystemOneQuestions(config, state, questions),
): Promise<ConfidenceAssessment | null> {
  const { state, questions } = confidencePrompt(thought, task, kind);

  try {
    const answers = await ask(state, questions);
    const assessment = scoreConfidenceAnswers(answers, kind);
    if (assessment) return assessment;
  } catch {
    // fall through to the noul-only request
  }

  try {
    const answers = await ask(state, {
      circular: {
        type: "noul",
        instructions:
          "Is this work circular, repetitive, or likely to keep failing without producing new information?",
      },
    });
    const circular = confidenceProbability(answers?.circular);
    if (circular !== null) return legacyConfidenceAssessment(kind, circular);
  } catch {
    // fail open
  }
  return null;
}

export function describeConfidenceAssessment(assessment: ConfidenceAssessment): string {
  const percentage = (value: number | null): string =>
    value === null ? "unavailable" : `${(value * 100).toFixed(1)}%`;
  const evidence = assessment.evidence;
  const lines: string[] = [];

  if (evidence.fallback) {
    lines.push(`System One confidence for this ${evidence.kind} (legacy circularity signal):`);
    lines.push(`- Overall: ${percentage(assessment.overall)}`);
    lines.push("- Completion: unavailable");
    lines.push("- Quality: unavailable");
    lines.push("- Evidence: typed completion/quality unavailable; legacy circularity signal only");
  } else {
    lines.push(`System One confidence for this ${evidence.kind}:`);
    lines.push(`- Completion: ${percentage(assessment.completion)}`);
    lines.push(`- Quality: ${percentage(assessment.quality)}`);
    lines.push(`- Overall (kind-specific composite): ${percentage(assessment.overall)}`);
    lines.push(`- Evidence: coverage ${evidence.coverage}; quality ${evidence.quality}`);
  }

  switch (assessment.verdict) {
    case "RESTART":
      lines.push(
        "Verdict: RESTART. This line of thought is unlikely to satisfy the request. Discard it and solve the problem again with a different, more direct approach.",
      );
      break;
    case "VERIFY":
      lines.push(
        "Verdict: VERIFY. Check unsupported claims or fill the remaining gaps before treating this as done.",
      );
      break;
    case "COMPLETE":
      lines.push(
        "Verdict: COMPLETE. The final result covers the request and its claims are supported.",
      );
      break;
    default:
      lines.push("Verdict: CONTINUE. The work covers the request with usable quality.");
      break;
  }

  switch (assessment.rerun) {
    case "not-needed":
      lines.push(
        "Another pass is not needed; re-checking the same work is unlikely to add useful information.",
      );
      break;
    case "only-after-revision":
      lines.push(
        "Another pass is useful only after revising the weak or unverified parts, not by repeating the same text.",
      );
      break;
    case "useful-after-changes":
      lines.push(
        "Another pass is useful only after changing the approach; re-checking the same text will not help.",
      );
      break;
  }

  return lines.join("\n");
}

// ---- WORKFLOW TASK TYPE ----
// The opening request is classified once. The model must call the task-type
// tool with a one-sentence summary, so the decision model sees the request's
// shape rather than a raw prompt that may be a document or a code block. The
// classification is advisory workflow guidance: an unavailable classifier never
// blocks the session (the caller fails open with no instruction set).
export interface WorkflowTaskClassification {
  type: WorkflowTaskType;
  // Highest option probability when the backend returned a distribution.
  confidence: number | null;
}

function normalizeWorkflowTaskType(value: unknown): WorkflowTaskType | null {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
  if (normalized === "information" || normalized === "informational" || normalized === "research") {
    return "information";
  }
  if (normalized === "work" || normalized === "task" || normalized === "direct-work") {
    return "work";
  }
  if (normalized.startsWith("multi-step") || normalized === "multistep") {
    return "multi-step";
  }
  return null;
}

function workflowTaskTypeFromProbabilities(
  probabilities: Record<string, number> | undefined,
): WorkflowTaskType | null {
  let best: WorkflowTaskType | null = null;
  let bestValue = -1;
  for (const [key, value] of Object.entries(probabilities ?? {})) {
    const type = normalizeWorkflowTaskType(key);
    if (type && value > bestValue) {
      best = type;
      bestValue = value;
    }
  }
  return best;
}

export function workflowTaskPrompt(summary: string): {
  state: string;
  questions: Record<string, SystemOneQuestion>;
} {
  const rawSummary = String(summary ?? "").trim();
  const requestSummary =
    rawSummary.length > WORKFLOW_TASK_SUMMARY_MAX_CHARS
      ? `${rawSummary.slice(0, WORKFLOW_TASK_SUMMARY_MAX_CHARS - 3)}...`
      : rawSummary;
  return {
    state: `Task: ${requestSummary}`,
    questions: {
      taskType: {
        type: "choice",
        instructions: "Which workflow should the agent follow for this request? Choose exactly one option.",
        criteria: {
          information:
            "The user asks for information or research from the web, documents, images or other sources, including explanations, summaries and comparisons. The agent only gathers and presents it; no edits, creation or other changes are required.",
          work:
            "The user asks for a direct, few-step task the agent must perform, such as editing or creating one piece of code, one document, one image or video, or interacting with MCP servers. Examples of work: create a README file, add a README section, write a blog post, fix a typo, rename a variable, add a settings toggle, make one logo.",
          multi_step:
            "The user asks for a more complex job like Work that involves several dependent steps, multiple phases or careful planning and deeper verification. Examples of multi-step: refactor the auth module, update all callers, add tests and verify the API; audit the codebase, implement fixes and run the full suite; build a CI/CD pipeline with staging, monitoring and rollback.",
        },
      },
    },
  };
}

export async function classifyWorkflowTask(
  ask: SystemOneAsk,
  summary: string,
): Promise<WorkflowTaskClassification | null> {
  const requestSummary = String(summary ?? "").trim();
  if (!requestSummary) return null;
  const { state, questions } = workflowTaskPrompt(requestSummary);
  try {
    const answers = await ask(state, questions);
    const answer = answers?.taskType;
    if (!answer) return null;
    const type =
      normalizeWorkflowTaskType(answer.choice) ??
      workflowTaskTypeFromProbabilities(answer.probabilities);
    if (!type) return null;
    const probabilities = Object.values(answer.probabilities ?? {});
    return {
      type,
      confidence: probabilities.length > 0 ? Math.max(...probabilities) : null,
    };
  } catch {
    return null;
  }
}

// Injected on every model call while the conversation has a task type. The
// payload is the complete instruction set for that type and is repeated so a
// long tool continuation cannot age the workflow policy out of the model's
// attention.
export function buildWorkflowTaskNote(type: WorkflowTaskType): string {
  return (
    `[Task workflow - ${WORKFLOW_TASK_LABELS[type]}]: ${WORKFLOW_TASK_INSTRUCTIONS[type]}\n` +
    `This task type is fixed for the conversation; keep following these instructions on every later prompt.`
  );
}

// Injected on the opening turn until the agent calls the task-type tool. It
// names the one-sentence summary requirement so the classifier does not receive
// the raw opening prompt (which may be a long document or code paste).
export function buildWorkflowTaskRequestNote(): string {
  return (
    `[Task workflow]: Before starting, analyze what the user's request entails and call the \`${TASK_TYPE_TOOL}\` tool with a one-sentence summary of what the user is asking you to do, passed in the \`summary\` parameter. ` +
    `The tool classifies this conversation and returns its workflow instructions; follow them and do not call the tool again on later prompts.`
  );
}

export function buildWorkflowTaskToolResult(type: WorkflowTaskType): string {
  return (
    `[${TASK_TYPE_TOOL}] Task type: ${WORKFLOW_TASK_LABELS[type]}.\n` +
    `Workflow instructions for the rest of this conversation:\n${WORKFLOW_TASK_INSTRUCTIONS[type]}\n\n` +
    `This task type is fixed for the conversation; do not call this tool again.`
  );
}

export function buildWorkflowTaskAlreadyClassifiedResult(type: WorkflowTaskType): string {
  return (
    `[${TASK_TYPE_TOOL}] This conversation is already classified as ${WORKFLOW_TASK_LABELS[type]}.\n` +
    `Keep following its workflow instructions:\n${WORKFLOW_TASK_INSTRUCTIONS[type]}\n\n` +
    `The task type does not change on follow-up prompts; do not call this tool again.`
  );
}

export const CALL_PART_TYPES = ["tool_use", "tool-call"];
export const RESULT_PART_TYPES = ["tool_result", "tool-result"];
export const TOOL_PART_TYPES = new Set([...CALL_PART_TYPES, ...RESULT_PART_TYPES]);

export function partToolId(p: any): string | undefined {
  const id = p?.id ?? p?.tool_call_id ?? p?.tool_use_id ?? p?.toolCallId ?? p?.toolUseId;
  return id ? String(id) : undefined;
}

export function callIdsOf(msg: any): Set<string> {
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

export function resultIdsOf(msg: any): Set<string> {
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
export function withoutToolParts(msg: any, keepIds: Set<string>): any | null {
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
export function preservedVerbatimCopy(msg: any): any {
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
export function dropOrphanToolParts(messages: any[]): any[] {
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
export function usedToolNames(messages: any[]): Set<string> {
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
// single repeated key, and compares repeated outputs by embedding to tell a
// productive effort from an unproductive loop. On a confident loop it injects a
// message that names the offending calls and tells the model to stop, change
// strategy, and finish.
//
// Design notes:
// - Fingerprints live on the completed tool stream (via ctx.tool.hook
//   "execute.after"), not on the transcript, so they are stable across the
//   message compaction this plugin performs in the context hook.
// - The guard is fail-open: an embeddings error or an ambiguous answer leaves
//   the loop running rather than yanking a legitimate long task to a halt.
// - It only ever nudges via a system message. It never deletes history, stops
//   the session, or edits the working copy.
// Buffered calls are flushed into a SEMANTIC loop check after this many new
// completions, so the embeddings endpoint is asked at most once per several tool
// calls rather than on each one. (The deterministic exact-loop check below runs
// on every completed call: it is pure computation and costs nothing.)
export const LOOP_FLUSH_THRESHOLD = 2;
// A run is considered for a semantic loop check only after at least this many
// tool calls, so short bursts of legitimate parallel calls are never flagged.
export const LOOP_MIN_CALLS = 4;
// The sliding window over which the repeating key must recur to count as a cycle.
export const LOOP_WINDOW = 8;
// How many times a repeating key must appear within the window before we even
// compare its outputs. Two is the minimum to prove repetition at all.
export const LOOP_REPEAT_MIN = 2;
// Deterministic loop: the same call producing the SAME result this many times
// inside the recent tail is a loop on its face. Identical arguments AND
// identical output mean the call cannot be moving the task forward, so this
// needs no embedding comparison at all.
export const LOOP_EXACT_REPEATS = 3;
export const LOOP_EXACT_TAIL = 5;
// Cheap lexical prefilter for varying outputs. Above the warn threshold the
// repetition is effectively identical and needs no embedding call; below the
// skip threshold the outputs are clearly different. Only the ambiguous middle
// band reaches the embeddings model.
export const LOOP_LEXICAL_WARN_SIMILARITY = 0.95;
export const LOOP_LEXICAL_SKIP_SIMILARITY = 0.5;
// After a warning is injected the guard goes quiet until the loop has repeated
// this many more calls, then nudges again — the model may have ignored the
// first warning, and one nudge does not always break a stubborn loop.
export const LOOP_REWARN_AFTER = 4;

// One completed tool call reduced to what the guard needs to reason about. The
// key carries the model's own arguments canonically, so identical calls and
// identical edits produce identical signatures regardless of argument order.
export interface LoopCall {
  key: string; // tool name + canonical argument signature (identity of the action)
  tool: string; // tool name, used to build the readable window fingerprint
  detail: string; // short human-readable summary of the call arguments
  result: string; // short human-readable summary of the tool result
  resultKey: string; // normalized result identity ("did anything change?")
}

// Cuts a human-readable summary to a bounded length, collapsing whitespace so a
// single huge call or tool result cannot bloat the injected warning.
export function loopTruncate(text: string, max: number): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}...`;
}

// A detected repeating cycle: the key that repeats, how many of the last few
// calls carry it, and a couple of concrete examples so the model can see the
// repetition rather than take the guard's word for it. `exact` marks the
// deterministic case — same arguments AND same output every time.
export interface LoopCandidate {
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
export function canonicalJson(value: any, depth = 0): string {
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
export function loopCallKey(tool: string, args: any): string {
  const normalized = typeof args === "string"
    ? args.replace(/\s+/g, " ").trim()
    : canonicalJson(args);
  return `${tool}::${normalized.slice(0, 1_200)}`;
}

// Pull a short human-readable summary out of the arguments: what the call acts
// on (pattern/query/command) and where (file path/URL), so the model can
// recognize the exact call it keeps making. For a grep that is the pattern AND
// the searched path — the path alone identifies nothing.
export function loopCallDetail(tool: string, args: any): string {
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
export function loopResultDetail(result: unknown): string {
  return loopTruncate(contentToText(result), 120);
}

// Normalized identity of a tool result: two runs of the same call count as
// "nothing changed" only when these match. Uses the full normalized text (not
// the 120-char display digest) so two different long outputs cannot look
// identical by truncation, capped to bound memory.
export function loopResultKey(result: unknown): string {
  return contentToText(result).replace(/\s+/g, " ").trim().slice(0, 4_000);
}

// Token set for the cheap loop prefilter. Digits, hex ids and volatile counters
// are collapsed so "at main.ts:3" and "at main.ts:4" compare as identical,
// while unrelated outputs keep different vocabulary. Punctuation is discarded
// because formatting changes should not hide a repeated result.
function loopLexicalTokens(text: string): Set<string> {
  const normalized = text
    .toLowerCase()
    .replace(/\b[0-9a-f]{8,}\b/g, " # ")
    .replace(/\d+/g, " # ")
    .replace(/[^a-z0-9_./-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return new Set(
    (normalized ? normalized.split(" ") : [])
      .map((token) => token.replace(/^[._/-]+|[._/-]+$/g, ""))
      .filter(Boolean),
  );
}

// Average lexical (token Jaccard) similarity between the latest output of a
// repeated call and the earlier outputs of the same call. This is a pure local
// computation used before paying for output embeddings.
export function loopOutputLexicalSimilarity(candidate: LoopCandidate, window: LoopCall[]): number | null {
  const calls = window.filter((call) => call.key === candidate.key);
  if (calls.length < 2) return null;
  const tokenSets = calls
    .map((call) => loopLexicalTokens(call.resultKey || call.result))
    .filter((tokens) => tokens.size > 0);
  if (tokenSets.length < 2) return null;

  const latest = tokenSets[tokenSets.length - 1];
  const similarities: number[] = [];
  for (const earlier of tokenSets.slice(0, -1)) {
    let intersection = 0;
    for (const token of latest) if (earlier.has(token)) intersection++;
    const union = latest.size + earlier.size - intersection;
    similarities.push(union > 0 ? intersection / union : 0);
  }
  return similarities.reduce((sum, value) => sum + value, 0) / similarities.length;
}

// Extract the first non-empty string among the given argument names.
export function pickString(args: any, names: string[]): string | undefined {
  for (const name of names) {
    const value = args?.[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

// Deterministic detector: the same call with the SAME result LOOP_EXACT_REPEATS
// times inside the last LOOP_EXACT_TAIL completed calls. Identical arguments and
// identical output mean the call cannot be moving the task forward — no model
// call needed, no matter how a model might feel about it. Returns null when the
// recent tail looks varied.
export function findExactLoop(window: LoopCall[]): LoopCandidate | null {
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
// identity: a repeating call whose output keeps changing is judged by comparing
// its output embeddings, not declared a loop outright.
export function findLoopCandidate(window: LoopCall[]): LoopCandidate | null {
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
export function buildLoopWarning(candidate: LoopCandidate, window: LoopCall[], resultSimilarity: number | null): string {
  const samples = candidate.samples.length ? `; e.g. ${candidate.samples.join("; ")}` : "";
  const verdict = candidate.exact
    ? `with IDENTICAL arguments and IDENTICAL output every time, so it cannot be moving the task forward`
    : `without converging, and its outputs are ${Math.round((resultSimilarity ?? 0) * 100)}% similar, so the repeated call is not producing new information`;
  return (
    `${candidate.exact ? "[Stuck loop detected]" : "[Loop detected]"}: The last ${window.length} tool calls repeat the same action ` +
    `(${candidate.detail}${samples}) ${candidate.count} times ${verdict}. Stop repeating it. Change your approach: ` +
    `inspect what the repeated result is telling you, try a different method, or summarize ` +
    `what you have found and ask the user how to proceed. Do not run this same call again ` +
    `unless the situation has clearly changed.`
  );
}

export interface ToolExposurePlan {
  allNames: string[];
  candidates: string[];
}

export interface RequestDecisionCache {
  promptKey: string;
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
  // Retrieved cross-project USER_CARDINAL.md block for this user request. Unlike
  // project memory it does not depend on the project or its .ai/ directory.
  userMemoryResolved: boolean;
  userMemoryBlock: string;
}

export function createRequestDecisionCache(promptKey: string): RequestDecisionCache {
  return {
    promptKey,
    toolSemanticResolved: false,
    toolSemanticScores: null,
    toolSemanticKeep: new Set(),
    toolSemanticFailed: false,
    historyScores: new Map(),
    memoryResolved: false,
    memoryBlock: "",
    userMemoryResolved: false,
    userMemoryBlock: "",
  };
}

// Prose from the most recent user/assistant turns, used as the retrieval query
// for semantic tool selection and project memory. A follow-up like "do it"
// carries little signal on its own; the immediately preceding turns describe
// the step the model is actually on. Structural turns (tool results, reasoning)
// contribute nothing.
export function recentProseContext(messages: any[], maxTurns = 3, maxChars = 4_000): string {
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

export function historyMessageKey(message: any): string {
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
export function isFoldBlock(message: any): boolean {
  if (message?.role !== "system") return false;
  return contentToText(message?.content).startsWith("Earlier context in this session, compacted");
}

export function planToolExposure(
  toolExposure: "auto" | "all",
  event: { tools: Record<string, unknown>; messages: any[] },
  forceAll: boolean,
  userPrompt: string,
): ToolExposurePlan | null {
  if (toolExposure !== "auto" || forceAll || !event.tools || !userPrompt.trim()) return null;
  const allNames = Object.keys(event.tools);
  const used = usedToolNames(event.messages);
  const candidates = allNames.filter((name) => !TOOL_CORE.has(name) && !used.has(name));
  return candidates.length > 0 ? { allNames, candidates } : null;
}

// Restores the request's captured tool snapshot after the model called the
// recovery tool. Automatic exposure resumes on the next user request.
export function restoreToolExposure(
  tools: Record<string, unknown>,
  availableTools: Record<string, unknown>,
): void {
  for (const name of Object.keys(tools)) {
    if (!(name in availableTools)) delete tools[name];
  }
  Object.assign(tools, availableTools);
  console.log(`[System One Tools]: Restored all ${Object.keys(tools).length} tools for this user request.`);
}
export const EDIT_TOOLS = new Set(["edit", "write"]);

export const TS_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

// Command-line syntax checks: the file path is appended to the arguments.
export const COMMAND_PARSERS: Record<string, [string, string[]]> = {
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
export async function runParser(command: string, args: string[]): Promise<string[] | null> {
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
export async function findSyntaxErrors(filePath: string): Promise<string[] | null> {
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
