// Decision-model features.
//
// The System One client, transcript primitives, compaction, skill suggestions,
// tool exposure, loop detection, edit checks and reflex_run dispatch helpers.

import { classifyComplexity, systemOneHeaders } from "./provider";
import type { EffortLevel, SystemOneConfig } from "./provider";

export const REQUEST_TIMEOUT_MS = 20_000;
export const SYSTEMONE_MAX_BATCH_QUESTIONS = 32;
export const SYSTEMONE_DECISION_BATCH_WINDOW_MS = 12;
export const COMPACT_SCORE_MAX_CHARS = 4_000;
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
export const COMPACT_KEEP_RECENT: Record<EffortLevel, number> = { simple: 12, medium: 26, high: 40 };

// Trigger only when the history is meaningfully longer than the keep window.
export const COMPACT_MIN_MESSAGES = 48;

// Relevance floor for keeping an older message verbatim. Above this the message
// is preserved in full; at or below it the message is folded into the digest.
// Deliberately higher than a coin-flip so only clearly load-bearing messages
// survive — the rest are compressed, not thrown away.
export const COMPACT_RELEVANCE_KEEP = 0.65;

// Bound on how many older messages are kept verbatim for relevance, so a long
// session cannot preserve its whole tail and defeat the compaction.
export const COMPACT_MAX_PRESERVED = 10;

// Fold batching: how much not-yet-summarized history is worth one more
// summarizer pass. Below COMPACT_FOLD_BATCH_MIN folded messages the facts wait
// in the buffer for a later request, so short turns stay cheap; a buffer of
// COMPACT_FOLD_BATCH_CHARS or more is summarized immediately regardless of the
// message count, so long tool outputs are not held behind the batch window.
// A pass the classifier cannot answer keeps the buffer and is retried on the
// next user request; a pass that answers with no bucket matches marks the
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

// The structured digest buckets: the recurring kinds of fact a coding session
// establishes and later work depends on. Each bucket carries theme keywords used
// to select candidate sentences from the tail; for each bucket, the tail's own
// matching sentences become "choice" candidates and the classifier picks the most
// representative one, so the digest preserves the SPECIFIC fact rather than merely
// noting the topic came up. This is the extraction step: it distills the tail into
// a small, structured record using the "choice" primitive rather than free-form
// summarization.
export interface DigestBucket {
  description: string;
  keywords: string[];
}
export const DIGEST_BUCKETS: Record<string, DigestBucket> = {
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

// User-preference buckets for the cross-project USER_REFLEX.md memory. The
// project digest deliberately stays about the repository; this one looks for
// the user's standing preferences, which survive the project and the task:
// how they want to be answered, how they want work carried out, the tools and
// conventions they favor, their environment, stable personal context, and the
// boundaries they do not want crossed. The same `choice` selection primitive
// applies: candidate sentences become options and the classifier picks the
// most representative one (or none), so only the specific preference is kept.
// Keywords are chosen to be DISTINCTIVE per bucket. Generic preference verbs
// ("prefer", "always", "never", "use") are deliberately absent: they appear in
// almost every user turn, so keeping them would make every bucket claim every
// sentence and the classifier would pick the same statement for several
// categories. The digest also drops a sentence chosen by more than one bucket.
export const USER_PREFERENCE_BUCKETS: Record<string, DigestBucket> = {
  communication: {
    description: "How the user wants answers communicated (language, tone, length, formatting, level of explanation)",
    keywords: ["respond", "reply", "answer", "explain", "explanation", "concise", "brief", "detailed", "verbose", "tone", "language", "format", "markdown", "bullet", "short", "direct", "honest", "summarize", "summary"],
  },
  workflow: {
    description: "How the user wants work carried out (planning, testing, reviewing, committing, asking before acting)",
    keywords: ["workflow", "process", "plan", "review", "commit", "push", "confirm", "ask first", "before acting", "iterate", "verify", "approval", "autonomously", "step by step", "test suite", "run the tests", "tests first"],
  },
  tools: {
    description: "Tools, libraries, commands or applications the user favors or wants avoided",
    keywords: ["tool", "library", "framework", "package", "npm", "bun", "pnpm", "yarn", "pip", "uv", "cargo", "docker", "podman", "editor", "vim", "neovim", "vscode", "cli", "command", "instead of", "avoid"],
  },
  codeStyle: {
    description: "Code style or engineering conventions the user wants followed (naming, structure, comments, typing, patterns)",
    keywords: ["style", "naming", "convention", "comment", "typescript", "javascript", "python", "rust", "golang", "explicit", "import", "lint", "semantic", "architecture", "function", "class", "variable", "documentation", "docstring"],
  },
  environment: {
    description: "The user's platform, environment or setup preferences (OS, shell, editor, device, paths, versions)",
    keywords: ["environment", "system", "linux", "windows", "macos", "shell", "bash", "zsh", "fish", "terminal", "container", "version", "device", "distro", "arch", "nix", "fedora", "ubuntu", "debian", "desktop"],
  },
  personal: {
    description: "Stable personal context or preferences unrelated to coding (language, name, accessibility, interests, constraints)",
    keywords: ["i am", "i'm", "my name", "call me", "like", "love", "dislike", "hate", "timezone", "accessibility", "remember", "personal", "family", "schedule", "pronoun"],
  },
  boundaries: {
    description: "Things the user does not want done or wants handled with care (avoid, privacy, cost, destructive actions)",
    keywords: ["do not", "don't", "never", "avoid", "without", "must not", "forbidden", "careful", "privacy", "private", "secret", "credential", "cost", "expensive", "delete", "destructive", "stop"],
  },
};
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
// nested content do not reach the classifier through text extraction).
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
// which the old scoring excerpt fallback produced) blew up both the classifier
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
export async function askSystemOne(config: SystemOneConfig, state: string, question: string): Promise<number | null> {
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
export async function askSystemOneMany(config: SystemOneConfig, state: string, questionsById: Record<string, string>): Promise<Record<string, number>> {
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
export async function askSystemOneManyChunked(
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
export function createSystemOneDecisionBatcher(config: SystemOneConfig): (state: string, question: string) => Promise<number | null> {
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
export interface ChoiceAnswer {
  choice: string | null;
  probabilities: Record<string, number>;
  confidence: number | null;
}

export async function askSystemOneChoice(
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
export async function askSystemOneChoiceMany(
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
async function buildStructuredDigest(
  config: SystemOneConfig,
  tailText: string,
  buckets: Record<string, DigestBucket>,
  options: { questionPrefix: string; minSentenceChars: number; reject?: (sentence: string) => boolean },
): Promise<{ lines: string[]; cacheable: boolean }> {
  // Split the tail into candidate sentences and score each against every bucket's
  // theme keywords. A sentence becomes a candidate for a bucket when it shares that
  // bucket's keywords.
  const sentences = tailText
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/^\[[A-Z]+\]:\s*/, "").trim())
    .filter((s) => s.length > options.minSentenceChars && s.length < 400 && !options.reject?.(s));

  const questionsById: Record<string, { instructions: string; criteria: Record<string, string> }> = {};
  const bucketSentences: Record<string, string[]> = {};
  for (const [key, bucket] of Object.entries(buckets)) {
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
    const description = bucket.description.charAt(0).toLowerCase() + bucket.description.slice(1);
    questionsById[key] = {
      instructions: `${options.questionPrefix} ${description}? Pick the single most representative one, or "none".`,
      criteria,
    };
  }
  if (Object.keys(questionsById).length === 0) return { lines: [], cacheable: true };

  const answers = await askSystemOneChoiceMany(config, tailText, questionsById);

  // A sentence can satisfy more than one bucket's keywords. Keeping the first
  // chosen occurrence avoids writing the same fact under several headings, and
  // duplicate detection in the memory file then works on the fact itself.
  const lines: string[] = [];
  const chosenSentences = new Set<string>();
  for (const [key, bucket] of Object.entries(buckets)) {
    const pick = answers[key]?.choice;
    if (!pick || pick === "none") continue;
    const idx = Number(pick.replace(/^v/, ""));
    const chosen = bucketSentences[key]?.[idx];
    if (!chosen) continue;
    const sentenceKey = chosen.toLowerCase();
    if (chosenSentences.has(sentenceKey)) continue;
    chosenSentences.add(sentenceKey);
    lines.push(`- ${bucket.description}: ${chosen}`);
  }
  return { lines, cacheable: Object.keys(answers).length > 0 };
}

export async function buildHistoryDigest(config: SystemOneConfig, tailText: string): Promise<{ lines: string[]; cacheable: boolean }> {
  return buildStructuredDigest(config, tailText, DIGEST_BUCKETS, {
    questionPrefix: "From this earlier conversation, which statement best captures",
    minSentenceChars: 20,
  });
}

// Credential-shaped text never becomes a preference candidate. The memory file
// is cross-project and long-lived, so a secret pasted into one conversation
// must not be carried into every future one; the user can still write such a
// fact by hand if it is genuinely a preference.
export const MEMORY_SECRET_CANDIDATE_RE =
  /(?:api[_-]?key|secret|password|passwd|access[_-]?token|client[_-]?secret|credential)\s*[:=]\s*\S{8,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\b(?:sk|pk|ghp|gho|ghu|ghs|github_pat|xox[baprs]|AKIA)[-_]?[A-Za-z0-9_-]{12,}/i;

// Builds the cross-project preference digest for USER_REFLEX.md. The tail is
// the user's own prose (never tool plumbing), the buckets are preference
// categories, and the classifier picks the most representative statement per
// category. Shorter sentences are considered than the project digest allows:
// a preference is often terse ("Use bun", "No emojis").
export async function buildUserPreferenceDigest(config: SystemOneConfig, tailText: string): Promise<{ lines: string[]; cacheable: boolean }> {
  return buildStructuredDigest(config, tailText, USER_PREFERENCE_BUCKETS, {
    questionPrefix:
      "From what the user said, which statement best captures a standing preference worth remembering across projects and tasks,",
    minSentenceChars: 8,
    reject: (sentence) => MEMORY_SECRET_CANDIDATE_RE.test(sentence),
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
export const SKILL_SUGGEST_THRESHOLD = 0.65;

// Bound on how many skills make one suggestion, so a directory carrying many
// skills turns out a short targeted list instead of another wall of bullet bytes.
export const SKILL_SUGGEST_MAX = 3;

// Caps inside the injected content: the per-skill question keeps the description
// short so a batch of skills stays one small request, and the exposed bullet
// keeps its line short so the nudge stays a nudge.
export const SKILL_SUGGEST_DESC_CHARS = 200;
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

// The per-skill question sent in the batched decision request.
export function skillSuggestQuestion(skill: SkillCandidate): string {
  const description = clipChars(String(skill.description ?? "").replace(/\s+/g, " ").trim(), SKILL_SUGGEST_DESC_CHARS);
  return (
    `Should the agent load the "${skill.id}" skill while working on this request?` +
    (description ? ` It is: ${description}.` : "") +
    ` Answer YES only if following its guidance would clearly help complete this specific request.`
  );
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

// Tool exposure judges PURPOSE GROUPS, not individual tools: one decision
// question per group ("is this kind of tool needed at all?") and the verdict
// applies to every tool in it. That is both a better question for the classifier
// and the compensation for it underscoring individual tools — a group that stays
// keeps its whole family, so one low per-tool score can no longer strand the
// model without a tool it needs.
export interface ToolGroup {
  id: string;
  purpose: string;
  match: (name: string) => boolean;
}

// First match wins, so the specific families come before the generic ones (a
// webfetch must land in "web", never in "read"). The last group is the catch-all:
// unclassified tools are judged as "other", never silently kept or dropped.
export const TOOL_GROUPS: ToolGroup[] = [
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

export function toolGroupOf(name: string): ToolGroup {
  return TOOL_GROUPS.find((group) => group.match(name)) ?? TOOL_GROUPS[TOOL_GROUPS.length - 1];
}

// Groups candidate tools by purpose, preserving name order within each group.
export function groupCandidates(candidates: string[]): Map<ToolGroup, string[]> {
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
export const TOOL_TIERS: Record<EffortLevel, Set<string> | null> = {
  simple: new Set(["read"]),
  medium: new Set(["read", "edit"]),
  high: null,
};

export function tierForScore(score: number): Set<string> | null {
  return TOOL_TIERS[classifyComplexity(score)];
}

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

// Runs the shell guardrail on a command: true when it looks dangerous (> 0.75).
// Fails open (false = allowed) when the classifier is unavailable, matching the
// plugin's guardrail convention. Shared by reflex_run's dispatch paths.
export async function isDangerousCommandGuarded(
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

// Renders a tool's real input schema as compact readable text for the decision
// model, so it judges which tool the task needs WITH full information (required
// params, types, and each field's own description) instead of guessing from the tool
// name alone. Handles both a plain JSON schema (.properties/.required) and an
// Effect/TypeBox codec (not introspectable -> a short note; the tool description
// carries the signal there).
export function describeToolSchema(schema: any): string {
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
export const LOOP_FLUSH_THRESHOLD = 2;
// A run is considered for a classifier loop check only after at least this many
// tool calls, so short bursts of legitimate parallel calls are never flagged.
export const LOOP_MIN_CALLS = 4;
// The sliding window over which the repeating key must recur to count as a cycle.
export const LOOP_WINDOW = 8;
// How many times a repeating key must appear within the window before we even
// spend a classifier call. Two is the minimum to prove repetition at all.
export const LOOP_REPEAT_MIN = 2;
// Structural repetition strong enough to lower the classifier bar: the same
// call this many times in the window proves the repetition itself, so the
// classifier only has to judge productivity.
export const LOOP_REPEAT_STRONG = 3;
// Deterministic loop: the same call producing the SAME result this many times
// inside the recent tail is a loop on its face. Identical arguments AND
// identical output mean the call cannot be moving the task forward, so this
// needs no classifier judgement at all — it cannot fail because the classifier
// is unavailable, slow or timid.
export const LOOP_EXACT_REPEATS = 3;
export const LOOP_EXACT_TAIL = 5;
// P(loop) at or above which the classifier path intervenes. High on purpose: a
// false positive that tells a working agent to stop is more costly than a loop
// that runs a little longer. Loops with identical output never come this way;
// they are caught deterministically.
export const LOOP_THRESHOLD = 0.82;
// Lower bar once the same call recurs LOOP_REPEAT_STRONG times in the window:
// the repetition is proven, only "is it productive" is in question.
export const LOOP_THRESHOLD_STRONG = 0.6;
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
// identical output mean the call cannot be moving the task forward — no
// classifier needed, no matter how the classifier feels about it. Returns null
// when the recent tail looks varied.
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
// identity: a repeating call whose output keeps changing is judged by the
// classifier, not declared a loop outright.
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
export function buildLoopWarning(candidate: LoopCandidate, window: LoopCall[], loopScore: number | null): string {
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
export async function checkLoopAndBuildWarning(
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
export const TOOL_GROUP_THRESHOLD = 0.35;

export interface ToolExposurePlan {
  allNames: string[];
  candidates: string[];
}

export interface RequestDecisionCache {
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
  // Retrieved cross-project USER_REFLEX.md block for this user request. Unlike
  // project memory it does not depend on the project or its .ai/ directory.
  userMemoryResolved: boolean;
  userMemoryBlock: string;
}

export function createRequestDecisionCache(promptKey: string): RequestDecisionCache {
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

export function applyToolExposure(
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
export const EDIT_TOOLS = new Set(["edit", "write"]);

// The System One bug check runs only on medium and high complexity sessions, on the lines around the edit.
export const SEMANTIC_CHECK_CONFIDENCE = 0.75;
export const SEMANTIC_CHECK_CONTEXT_LINES = 40;
export const SEMANTIC_CHECK_MAX_CHARS = 8_000;

// Returns the lines around the edited text, or the start of the file when the edit cannot be located.
export function excerptAroundEdit(content: string, edited: unknown): string {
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
