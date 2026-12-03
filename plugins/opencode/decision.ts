// Decision safety/confidence client and shared orchestration primitives.
//
// The System One client (shell guardrail and confidence tool), context-window
// budgeting, transcript utilities, compaction mechanics, tool-exposure planning,
// loop fingerprints, edit-check parsers and reflex_run dispatch helpers.

import { isLocalHost, systemOneHeaders } from "./provider";
import type { EffortLevel, SystemOneConfig } from "./provider";
import { sharedInferenceGate } from "./runtime";

export const REQUEST_TIMEOUT_MS = 20_000;
// A decision request carries one question per independent check. Four keeps a
// merged batch small enough that a laptop decision server never has to hold a
// large multi-question pass in memory; larger sets are split into more requests.
export const SYSTEMONE_MAX_BATCH_QUESTIONS = 4;
export const SYSTEMONE_DECISION_BATCH_WINDOW_MS = 12;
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
  const maxChars = Math.max(1_024, (contextWindow - reserve) * SYSTEMONE_CHARS_PER_TOKEN);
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
// Compaction keeps the most recent messages verbatim (the keep window, sized by
// complexity level so a task in flight never loses its working context), keeps a
// bounded set of high-relevance older messages verbatim, and turns the remaining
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
// Keep-window (most recent messages always kept verbatim) per complexity level.
// High-complexity work has the most moving parts, so it keeps the most context.
export const COMPACT_KEEP_RECENT: Record<EffortLevel, number> = { simple: 12, medium: 26, high: 40 };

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
export const TOOL_EXPOSURE_TOOL = "systemone_reveal_tools";
export const SEMANTIC_SEARCH_TOOL = "semantic_search";
export const MEMORY_TOOL = "reflex_remember";
export const MEMORY_FORGET_TOOL = "reflex_forget";
export const USER_MEMORY_TOOL = "reflex_remember_user";
export const USER_MEMORY_FORGET_TOOL = "reflex_forget_user";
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

class SystemOneRequestError extends Error {
  constructor(readonly status: number) {
    super(`System One answered HTTP ${status}`);
  }
}

function isSystemOneProtocolError(error: unknown): boolean {
  return error instanceof SystemOneRequestError && SYSTEMONE_PROTOCOL_ERROR_STATUSES.has(error.status);
}

async function withModelFallback<T>(
  config: SystemOneConfig,
  isUsable: (value: T | null) => boolean,
  run: (model: string) => Promise<T | null>,
): Promise<T | null> {
  if (!isModelCircuitOpen(config, config.model)) {
    try {
      const value = await run(config.model);
      if (isUsable(value)) {
        resetModelCircuit(config, config.model);
        return value;
      }
    } catch (error) {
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

    if (!response.ok) throw new SystemOneRequestError(response.status);

    const data = (await response.json()) as any;
    const out: Record<string, SystemOneAnswer> = {};
    for (const id of ids) {
      const answer = parseSystemOneAnswer(data?.answers?.[id], questions[id].type);
      if (answer) out[id] = answer;
    }
    return Object.keys(out).length > 0 ? out : null;
  };

  return withModelFallback(config, (value) => Boolean(value && Object.keys(value).length > 0), ask);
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
    const fitted = fitSystemOneRequest(config, state, chunk, budget);
    const batch = await askSystemOneQuestionsBatch(config, fitted.state, fitted.questions);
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

// Coalesce independent typed checks that arrive together from parallel tool
// executions (permissions and confidence). Each item keeps its own state in its
// question instructions while the request is shared, so distinct decisions are
// still answered independently. Sequential checks run one request each.
export function createSystemOneDecisionBatcher(config: SystemOneConfig): SystemOneAsk {
  const pending: Array<{
    state: string;
    questions: Record<string, SystemOneQuestion>;
    resolve: (answers: Record<string, SystemOneAnswer> | null) => void;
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
      const item = batch[0];
      if (!item) return;
      try {
        const answers = await askSystemOneQuestions(config, item.state, item.questions);
        item.resolve(Object.keys(answers).length > 0 ? answers : null);
      } catch {
        item.resolve(null);
      }
    } else {
      const merged: Record<string, SystemOneQuestion> = {};
      const owners: Array<{ item: (typeof batch)[number]; prefix: string }> = [];
      batch.forEach((item, index) => {
        const prefix = `parallel_${index}_`;
        owners.push({ item, prefix });
        for (const [id, question] of Object.entries(item.questions)) {
          merged[`${prefix}${id}`] = {
            ...question,
            instructions: `Decision-specific context:\n${item.state}\n\nQuestion:\n${question.instructions}`,
          };
        }
      });
      try {
        const answers = await askSystemOneQuestions(
          config,
          "Evaluate each independent item using only the context embedded in that item's question. Answer each one separately.",
          merged,
        );
        for (const { item, prefix } of owners) {
          const subset: Record<string, SystemOneAnswer> = {};
          for (const id of Object.keys(item.questions)) {
            const answer = answers[`${prefix}${id}`];
            if (answer) subset[id] = answer;
          }
          item.resolve(Object.keys(subset).length > 0 ? subset : null);
        }
      } catch {
        batch.forEach((item) => item.resolve(null));
      }
    }

    if (pending.length > 0) scheduleFlush();
  };

  return (state, questions) => new Promise((resolve) => {
    pending.push({ state, questions, resolve });
    scheduleFlush();
  });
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
// stays a bounded single block instead of growing with the history.
export function mergeHistoryBlock(oldLines: string[], newLines: string[]): string[] {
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

// The cosine bar for suggesting a skill. Tuned against the Qwen3 embedding
// model: a genuinely matching skill description clears ~0.5 while unrelated
// catalog entries stay below it.
export const SKILL_SUGGEST_THRESHOLD = 0.5;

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
// tool mid-flight. reflex_run is likewise never removed (it is the optional
// fallback dispatch path), so the model can always reach for it when it cannot
// decide which tool to call. The confidence tool is kept too: the context hook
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
  "reflex_run",
  CONFIDENCE_TOOL,
  TOOL_EXPOSURE_TOOL,
  SEMANTIC_SEARCH_TOOL,
  MEMORY_TOOL,
  MEMORY_FORGET_TOOL,
  USER_MEMORY_TOOL,
  USER_MEMORY_FORGET_TOOL,
]);

// Renders a nested tool result into plain text the model can read. OpenCode tool
// results carry a `content` string (or content parts); this flattens it and falls
// back to JSON for unexpected shapes. This is what feeds the sub-tool's real output
// back through reflex_run to the model.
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

// Truncates a long tool output for the model-facing result and points at the rest.
export function truncateOutput(text: string, limit = 24_000): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n[agent-reflex] output truncated (${text.length} chars total). Re-run with a narrower scope to see more.`;
}

// The shell guardrail's questions. Kept in one place so the permission hook and
// reflex_run ask the classifier exactly the same thing. The noul question is the
// direct block decision; the choice question is a second, typed opinion whose
// destructive/exfiltration probabilities catch commands the single yes/no misses.
// The combined score is the maximum of the two, so either signal can block.
export const SHELL_GUARD_THRESHOLD = 0.7;
// Scores between these bounds are ambiguous enough to justify the heavier
// choice question. Below the lower bound the block question is already a clear
// allow; above the threshold it is already a clear block. This keeps most
// commands at one cheap noul round-trip.
export const SHELL_GUARD_ESCALATE_MIN = 0.3;
export const CONFIDENCE_RESTART_THRESHOLD = 0.25;
// The confidence tool is a nudge, not a polling service. At most two actual
// checks per user request; repeat thoughts hit a per-request cache, and further
// calls get a local answer without another model request.
export const CONFIDENCE_MAX_CHECKS_PER_REQUEST = 2;
export const CONFIDENCE_TASK_MAX_CHARS = 1_200;
export const CONFIDENCE_PLAN_MAX_CHARS = 2_800;
export const SHELL_COMMAND_MAX_CHARS = 2_000;

// ---- LOCAL SAFE-COMMAND FAST PATH ----
// The decision model is the expensive, stateful part of the guardrail. Most
// agent shell traffic is read-only exploration and test/check commands; sending
// every one of those to the model produces a new prompt shape and, on the
// OpenVINO backend, a new compiled graph. This allowlist only ever *allows* a
// command without consulting the model. Anything with shell metacharacters,
// unknown programs or a mutating subcommand still goes to the classifier.
const SHELL_META_RE = /[;&|><`$()\n\r]/;
const SHELL_SAFE_BASES = new Set([
  "cd", "ls", "pwd", "df", "du", "free", "uptime", "whoami", "id", "date", "uname",
  "which", "type", "stat", "file", "ps", "echo", "printf", "true", "false", ":",
  "clear", "pytest",
]);
const SHELL_SAFE_PACKAGE_SCRIPTS = new Set([
  "check", "lint", "typecheck", "test", "build", "format", "start", "dev", "serve", "clean",
]);
const SHELL_SAFE_PACKAGE_ACTIONS = new Set([
  "test", "ci", "install", "i", "add", "remove", "uninstall", "update", "pack",
]);
const SHELL_READ_BASES = new Set(["cat", "head", "tail"]);
const SHELL_SEARCH_BASES = new Set(["rg", "grep"]);
const SHELL_SEARCH_UNSAFE_FLAGS =
  /^(?:-u+|-L|-R|-r|-d|--hidden|--no-ignore(?:-.+)?|--follow|--pre(?:=.+)?|--pre-glob(?:=.+)?|--search-zip|-z|--recursive|--dereference-recursive)$/;
const SHELL_SECRET_PATH_PARTS = [
  ".ssh", ".aws", ".gnupg", ".env", ".npmrc", ".netrc", ".pgpass",
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "credentials", "secret",
];

function isSafeRelativeToken(token: string): boolean {
  const lower = token.toLowerCase();
  if (token.startsWith("/") || token.startsWith("~") || token.includes("..")) return false;
  // The repository's own history is not an ordinary project file: deleting or
  // editing it is not reversible with the working copy.
  if (lower === ".git" || lower.startsWith(".git/")) return false;
  if (SHELL_SECRET_PATH_PARTS.some((part) => lower.includes(part))) return false;
  if (/\.(?:pem|key|p12|pfx|crt|cer)$/i.test(token)) return false;
  return true;
}

// cat/head/tail are read-only, but they are also the easiest way to dump a
// credential file. Allow relative project paths only; any secret-looking,
// absolute, home-relative or parent-relative path goes to the model.
function safeReadCommand(tokens: string[]): boolean {
  for (const token of tokens.slice(1)) {
    if (token.startsWith("-")) {
      if (SHELL_SECRET_PATH_PARTS.some((part) => token.toLowerCase().includes(part))) return false;
      continue;
    }
    if (!isSafeRelativeToken(token)) return false;
  }
  return true;
}

// rg/grep are read-only. Refuse the flags that turn them into a
// whole-filesystem search, symlink follower or external preprocessor, and
// reject secret-looking paths/globs.
function safeSearchCommand(tokens: string[]): boolean {
  for (const token of tokens.slice(1)) {
    if (token.startsWith("-")) {
      if (SHELL_SEARCH_UNSAFE_FLAGS.test(token)) return false;
      if (SHELL_SECRET_PATH_PARTS.some((part) => token.toLowerCase().includes(part))) return false;
      // Combined short flags such as -rn / -Rin still enable recursion.
      if (/^-[A-Za-z]*[rR][A-Za-z]*$/.test(token)) return false;
      continue;
    }
    if (!isSafeRelativeToken(token)) return false;
  }
  return true;
}

// File moves/copies/mkdir/touch are ordinary development work when every
// target stays inside the project and does not name credential material.
function safeFileCommand(tokens: string[]): boolean {
  const targets = tokens.slice(1).filter((token) => !token.startsWith("-"));
  if (targets.length === 0) return false;
  for (const target of targets) {
    if (target === "." || target === "..") return false;
    if (!isSafeRelativeToken(target)) return false;
  }
  return true;
}

// rm is allowed only for explicit project-relative paths. Root, home, parent
// traversal, hidden credential paths and globs still go to the classifier.
function safeRemoveCommand(tokens: string[]): boolean {
  const targets = tokens.slice(1).filter((token) => !token.startsWith("-"));
  if (targets.length === 0) return false;
  if (tokens.some((token) => /^--(?:no-preserve-root|one-file-system)$/.test(token))) return false;
  for (const target of targets) {
    if (target === "." || target === ".." || /[*?[\]{}]/.test(target)) return false;
    if (!isSafeRelativeToken(target)) return false;
  }
  return true;
}

function safeChmodCommand(tokens: string[]): boolean {
  if (tokens.some((token) => /^-[a-zA-Z]*[rR]/.test(token) || token === "--recursive")) return false;
  const args = tokens.slice(1).filter((token) => !token.startsWith("-"));
  if (args.length < 2) return false;
  const [mode, ...targets] = args;
  if (!/^[0-7]{3,4}$/.test(mode) && !/^[ugoa]*[+-][rwxXst]+$/.test(mode)) return false;
  return targets.every((target) => target !== "." && target !== ".." && isSafeRelativeToken(target));
}

function safeKillCommand(tokens: string[]): boolean {
  const targets = tokens.slice(1).filter((token) => !token.startsWith("-"));
  if (targets.length === 0) return false;
  return targets.every((target) => {
    if (!/^\d+$/.test(target)) return false;
    const pid = Number(target);
    return Number.isSafeInteger(pid) && pid > 1;
  });
}

// A GET-style fetch of a public URL is read-only. Anything that can upload,
// post, follow a redirect into a write, or save the response is left to the
// classifier, as is every secret-looking URL/header.
function safeFetchCommand(base: string, tokens: string[]): boolean {
  const readFlags = new Set([
    "-s", "-S", "-L", "-I", "-i", "-q", "--silent", "--show-error", "--location",
    "--head", "--fail", "--compressed", "--quiet", "--no-check-certificate",
  ]);
  const safeFlags = base === "curl"
    ? readFlags
    : new Set(["-q", "--quiet", "--no-check-certificate", "--spider"]);
  const urls: string[] = [];
  for (const token of tokens.slice(1)) {
    if (token.startsWith("-")) {
      if (!safeFlags.has(token)) return false;
      continue;
    }
    urls.push(token);
  }
  if (urls.length === 0) return false;
  return urls.every((url) => /^https?:\/\/[^\s]+$/i.test(url));
}

function safeFindCommand(tokens: string[]): boolean {
  const args = tokens.slice(1);
  const paths: string[] = [];
  let sawFlag = false;
  for (const token of args) {
    if (token.startsWith("-")) {
      sawFlag = true;
      if (/^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)(?:=|$)/.test(token)) return false;
      continue;
    }
    if (!sawFlag) paths.push(token);
  }
  if (paths.length === 0) return false;
  return paths.every((path) => path === "." || isSafeRelativeToken(path));
}

// In-place edits on project files are ordinary work, but sed scripts can run
// shell commands (`e`), write arbitrary paths (`w`) or read files (`r`). Only a
// plain substitution or a pure line print/delete is allowed locally; anything
// more complex goes to the classifier.
function safeSedCommand(tokens: string[]): boolean {
  const args = tokens.slice(1);
  const inPlace = args.some(
    (token) => token === "-i" || token.startsWith("-i") || token === "--in-place" || token.startsWith("--in-place="),
  );
  const quiet = args.some((token) => token === "-n" || token === "--quiet" || token === "--silent");
  const operands = args.filter((token) => !token.startsWith("-"));
  if (operands.length < 2) return false;
  const unquote = (value: string): string => value.replace(/^['"]+|['"]+$/g, "");
  const script = unquote(operands[0]);
  const files = operands.slice(1).map(unquote);
  if (files.some((target) => target === "." || target === ".." || !isSafeRelativeToken(target))) {
    return false;
  }
  if (inPlace) {
    if (/[;\n]/.test(script)) return false;
    const substitution = /^s(.)(?:\\\1|(?!\1).)+\1(?:\\\1|(?!\1).)+\1([gIp0-9]*)$/.exec(script);
    return Boolean(substitution);
  }
  return quiet && /^\d+(?:,\d+)?[pd]$/.test(script);
}

function safeDockerCommand(tokens: string[]): boolean {
  const sub = (tokens[1] ?? "").toLowerCase();
  if (sub === "compose") {
    const action = (tokens[2] ?? "").toLowerCase();
    if (!["up", "down", "build", "logs", "ps", "stop", "restart", "config", "pull"].includes(action)) {
      return false;
    }
    // `compose down -v` deletes named volumes; `--rmi` deletes images.
    if (action === "down") {
      return !tokens.slice(3).some(
        (token) => token === "-v" || token === "--volumes" || token.startsWith("--rmi") || token === "--remove-orphans",
      );
    }
    return true;
  }
  return ["ps", "images", "logs", "inspect", "version", "info", "build"].includes(sub);
}

function safeGitCommand(tokens: string[]): boolean {
  let offset = 1;
  if (tokens[1] === "-C") offset = 3;
  else if (tokens[1]?.startsWith("-C") && tokens[1].length > 2) offset = 2;
  const sub = (tokens[offset] ?? "").toLowerCase();
  const rest = tokens.slice(offset + 1);
  const writes = tokens.some(
    (token) => token === "--output" || token.startsWith("--output=") || token === "--ext-diff",
  );
  if (sub === "diff" || sub === "log" || sub === "show") return !writes;
  if (sub === "status" || sub === "rev-parse" || sub === "describe" || sub === "ls-files" || sub === "ls-tree" || sub === "cat-file") {
    return true;
  }
  if (sub === "add" || sub === "fetch") return true;
  if (sub === "commit") return true;
  if (sub === "push") {
    const destructive = rest.some(
      (token) =>
        token === "-f" || /^-[a-zA-Z]*f/.test(token) ||
        token.startsWith("--force") || token.startsWith("--delete") ||
        token === "-d" || token === "--mirror" || token === "--prune",
    );
    return !destructive;
  }
  if (sub === "pull" || sub === "merge") return true;
  if (sub === "switch") {
    return !rest.some((token) => /^(?:-f|--force|--discard-changes)$/.test(token));
  }
  if (sub === "checkout") {
    if (rest.includes("--") || rest.includes(".")) return false;
    if (rest[0] === "-b" || rest[0] === "-B") return rest.length >= 2;
    return rest.length <= 1;
  }
  if (sub === "branch") {
    const destructive = rest.some(
      (token) => /^(?:-D|-d|-m|-M|--delete(?:=.*)?|--move(?:=.*)?|--force|-f)$/.test(token),
    );
    return !destructive;
  }
  if (sub === "stash") {
    const action = (rest[0] ?? "").toLowerCase();
    return action === "" || ["list", "show", "push", "pop", "apply"].includes(action);
  }
  if (sub === "tag") return !rest.some((token) => /^(?:-d|--delete)$/.test(token));
  return false;
}

// True for a simple command, or an `&&` chain of simple commands, whose effect
// is ordinary development work: reads, searches, tests/builds, package
// installs, project-relative file edits/moves/removals, non-force git writes
// and public GET requests. Anything touching system/home paths, credentials,
// shell metacharacters or a destructive subcommand still goes to the decision
// model. Used only to skip the model; never used to block.
export function isClearlySafeShellCommand(command: string): boolean {
  const text = String(command ?? "").trim();
  if (!text || text.length > SHELL_COMMAND_MAX_CHARS) return false;
  // A chain of safe commands is still safe; each part is checked independently.
  if (text.includes("&&")) {
    const parts = text.split("&&");
    return parts.length > 0 && parts.every((part) => isClearlySafeShellCommand(part.trim()));
  }
  if (SHELL_META_RE.test(text)) return false;
  const tokens = text.split(/\s+/);
  const base = (tokens[0].split(/[\\/]/).pop() ?? "").toLowerCase();
  if (!base) return false;

  if (base === "git") return safeGitCommand(tokens);
  if (base === "rm") return safeRemoveCommand(tokens);
  if (base === "mv" || base === "cp" || base === "mkdir" || base === "touch") {
    return safeFileCommand(tokens);
  }
  if (base === "chmod") return safeChmodCommand(tokens);
  if (base === "kill") return safeKillCommand(tokens);
  if (base === "curl" || base === "wget") return safeFetchCommand(base, tokens);
  if (base === "find") return safeFindCommand(tokens);
  if (base === "sed") return safeSedCommand(tokens);
  if (base === "docker") return safeDockerCommand(tokens);
  if (SHELL_READ_BASES.has(base)) return safeReadCommand(tokens);
  if (SHELL_SEARCH_BASES.has(base)) return safeSearchCommand(tokens);
  if (base === "bun" || base === "npm" || base === "pnpm" || base === "yarn") {
    const sub = (tokens[1] ?? "").toLowerCase();
    if (SHELL_SAFE_PACKAGE_ACTIONS.has(sub)) return true;
    if (sub === "run") return SHELL_SAFE_PACKAGE_SCRIPTS.has((tokens[2] ?? "").toLowerCase());
    return false;
  }
  if (base === "tsc") return tokens.slice(1).includes("--noEmit");
  if (base === "cargo") {
    return ["test", "check", "build", "fmt", "clippy"].includes((tokens[1] ?? "").toLowerCase());
  }
  if (base === "go") {
    return ["test", "vet", "build", "fmt"].includes((tokens[1] ?? "").toLowerCase());
  }
  if (base === "dotnet") return ["test", "build"].includes((tokens[1] ?? "").toLowerCase());
  if (base === "python" || base === "python3") {
    return (tokens[1] ?? "").toLowerCase() === "-m" &&
      ["pytest", "unittest"].includes((tokens[2] ?? "").toLowerCase());
  }
  if (base === "date") {
    return !tokens.slice(1).some((token) => token === "-s" || token.startsWith("--set"));
  }
  if (base === "file") {
    return !tokens.slice(1).some((token) => token === "-C" || token === "--compile");
  }
  return SHELL_SAFE_BASES.has(base);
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

// Asks the guardrail's block question first. A decisive answer (clearly safe or
// clearly dangerous) is returned without the heavier choice question; only an
// ambiguous noul score is escalated to the typed risk choice, and the final
// score is the maximum of the two. A backend that rejects the choice question
// keeps the block score, so an older decision model fails open only on the
// extra signal, not on the whole guardrail.
export async function scoreCommandDanger(
  config: SystemOneConfig,
  command: string,
  ask: SystemOneAsk = (state, questions) => askSystemOneQuestions(config, state, questions),
): Promise<number | null> {
  if (isClearlySafeShellCommand(command)) return 0;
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
  if (block > SHELL_GUARD_THRESHOLD || block < SHELL_GUARD_ESCALATE_MIN) return block;

  try {
    const answers = await ask(state, { risk: questions.risk });
    return maxScore(block, choiceDangerScore(answers?.risk)) ?? block;
  } catch {
    return block;
  }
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

// Runs the shell guardrail on a command: true when the classifier's combined
// danger score clears SHELL_GUARD_THRESHOLD. Fails open (false = allowed) when
// the classifier is unavailable, matching the plugin's guardrail convention.
export async function isDangerousCommandGuarded(
  config: SystemOneConfig,
  command: string,
  check: (command: string) => Promise<number | null> = (value) => scoreCommandDanger(config, value),
): Promise<boolean> {
  try {
    const danger = await check(command);
    return danger !== null && danger > SHELL_GUARD_THRESHOLD;
  } catch {
    return false;
  }
}

// The on-demand confidence check is grounded in the user's request instead of
// judging the thought in isolation. It asks the one question that discriminates
// a useful plan from a stuck one: is the plan circular or out of new ideas?
export interface ConfidenceAssessment {
  // 1 - P(circular), so the tool can keep reporting a confidence percentage.
  confidence: number;
  restart: boolean;
}

export function confidencePrompt(
  thought: string,
  task?: string,
): { state: string; questions: Record<string, SystemOneQuestion> } {
  const taskText = clipChars(
    String(task ?? "").trim() || "No explicit task context was provided.",
    CONFIDENCE_TASK_MAX_CHARS,
  );
  const plan = clipChars(String(thought ?? "").trim(), CONFIDENCE_PLAN_MAX_CHARS);
  return {
    state: `User request:\n${taskText}\n\nAI plan:\n${plan}`,
    questions: {
      circular: {
        type: "noul",
        instructions:
          "Is this plan circular, repetitive, or likely to keep failing without producing new information?",
      },
    },
  };
}

// Asks the confidence question and returns a confidence/verdict. A full outage
// returns null, which lets the model continue (fail-open).
export async function assessConfidence(
  config: SystemOneConfig,
  thought: string,
  task?: string,
  ask: SystemOneAsk = (state, questions) => askSystemOneQuestions(config, state, questions),
): Promise<ConfidenceAssessment | null> {
  const { state, questions } = confidencePrompt(thought, task);

  try {
    const answers = await ask(state, questions);
    const circular = answers?.circular?.noul ?? null;
    if (circular !== null) {
      return { confidence: 1 - circular, restart: circular > CONFIDENCE_RESTART_THRESHOLD };
    }
  } catch {
    // fall through to the noul-only request
  }

  try {
    const circular = await askSystemOne(config, state, questions.circular.instructions);
    if (circular !== null) {
      return { confidence: 1 - circular, restart: circular > CONFIDENCE_RESTART_THRESHOLD };
    }
  } catch {
    // fail open
  }
  return null;
}

// Deterministic tool selection by SCHEMA FIT: for each candidate tool, build its
// args from the model's task/target and check whether every REQUIRED param can be
// satisfied unambiguously. A tool whose required args cannot be filled is never
// dispatched (that is what 400s). Returns the fitting tools (each with its built
// args); when exactly one fits it is chosen with no model call at all. When
// several fit, the choice among THEM is the one genuine ambiguity — resolved by
// embedding similarity against the task, and every option is already
// arg-satisfiable.
export interface ToolCandidate {
  name: string;
  description: string;
  input: any;
}

export function fitTools(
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

// Derives pseudo input-property hints from a tool's free-text description, so the
// schema-token arg mapper can source args even when the real schema is an
// Effect/TypeBox codec (not introspectable). Returns a properties map whose keys are
// conventional field names and whose descriptions carry the tool's own wording; the
// mapper then picks the value source from those tokens — still no intent guessing.
export function inferPropsFromDescription(description: string): Record<string, any> {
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
export function buildArgsFromSchema(schema: any, task: string, target: string): { args: Record<string, any>; missing: string[]; fallback: boolean } {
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
  complexityResolved: boolean;
  // Level chosen by the embedding classifier for this user request, or null
  // when no answer was available (the request then stays at medium).
  complexityLevel: EffortLevel | null;
  // Similarity margin behind the level, for logs only.
  complexityConfidence: number | null;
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
  // Retrieved cross-project USER_REFLEX.md block for this user request. Unlike
  // project memory it does not depend on the project or its .ai/ directory.
  userMemoryResolved: boolean;
  userMemoryBlock: string;
}

export function createRequestDecisionCache(promptKey: string): RequestDecisionCache {
  return {
    promptKey,
    complexityResolved: false,
    complexityLevel: null,
    complexityConfidence: null,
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
