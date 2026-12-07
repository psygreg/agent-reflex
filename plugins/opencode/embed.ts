// Embedding-model features.
//
// The OpenAI-compatible embeddings client plus every feature built on it:
// complexity classification, semantic tool retrieval, history relevance and
// digest extraction, skill matching, loop-output similarity, memory and
// supersession, semantic search and the semantic answer cache.

import {
  EMBEDDINGS_LOCAL_MAX_BATCH,
  EMBEDDINGS_LOCAL_MAX_INPUT_CHARS,
  EMBEDDINGS_MAX_BATCH,
  EMBEDDINGS_MAX_INPUT_CHARS,
  EMBEDDINGS_TIMEOUT_MS,
  OPENCODE_GO_DEFAULT_EMBEDDING_MODEL,
  SEMANTIC_CACHE_TTL_MS,
  isAutoModelSelection,
  isLocalHost,
  resolveOpenCodeGoModel,
} from "./provider";
import type { EffortLevel, EmbeddingsConfig, SystemOneConfig } from "./provider";
import { sharedInferenceGate } from "./runtime";
import {
  COMPACT_SCORE_MAX_CHARS,
  MEMORY_FORGET_TOOL,
  USER_MEMORY_FORGET_TOOL,
  contentToText,
  historyMessageKey,
  isFoldBlock,
  isStructuralMessage,
  proseOfMessage,
} from "./decision";
import type { LoopCall, LoopCandidate, SkillCandidate, ToolExposurePlan } from "./decision";

// One shared limit across every feature. A laptop runs the embeddings and
// decision models on the same memory; the shared inference gate serializes
// requests when both endpoints are local, and this client keeps each batch
// small enough that one request cannot dominate memory.
export const EMBEDDINGS_PREFETCH_MAX_TEXTS = 24;
// Transient vectors (prompts, history, loop outputs, search chunks) are bounded
// tightly; stable document vectors (tool/skill descriptions, exemplars, memory
// chunks, digest buckets) get a separate, larger cache so indexing or a long
// session cannot evict metadata that is reused on every request.
export const EMBEDDINGS_CACHE_MAX = 2_000;
export const EMBEDDINGS_STABLE_CACHE_MAX = 8_000;
// A failed endpoint is not hammered on every model call: after a failure the
// client waits this long before trying again. Retrieval then fails open.
export const EMBEDDINGS_RETRY_MS = 30_000;
// llama.cpp's embedding path is slightly different for a one-text request than
// for a multi-text batch: the same text moves by up to ~0.004 (cosine ~0.9993)
// when it arrives alone. Appending a short dummy keeps every request in batch
// mode, so a query and an identical document take the same path; residual
// batch-shape differences are below ~1e-4. The sentinel is not cached and is
// never returned to a caller.
export const EMBEDDINGS_BATCH_SENTINEL = ".";

// Long-term project memory (.ai/LONGTERM.md): chunking and rendering bounds.
export const MEMORY_MAX_CHARS = 1_800;
export const MEMORY_CHUNK_CHARS = 900;
export const MEMORY_FACT_MAX_CHARS = 500;
export const MEMORY_MAX_CHUNKS = 2_000;
export const MEMORY_MAX_FILE_BYTES = 2 * 1024 * 1024;
// Retrieval reads at most the most recent chunks of each memory file. The file
// itself can still hold thousands, but one request never embeds the whole file
// on a laptop; the model is told the file is available when it needs older
// facts.
export const MEMORY_RETRIEVAL_MAX_CHUNKS = 400;
export const USER_MEMORY_RETRIEVAL_MAX_CHUNKS = 200;
// Automatic capture independent of compaction. A long single-turn agent loop
// (one user message, dozens of tool continuations) never reaches the
// compaction path, but it still has durable facts worth memory. The capture
// pass keeps the newest messages out of the extraction window, batches the
// older prose, and runs the same digest primitive the compaction fold uses.
export const MEMORY_CAPTURE_KEEP_RECENT = 20;
export const MEMORY_CAPTURE_BATCH_MIN = 6;
export const MEMORY_CAPTURE_BATCH_CHARS = 6_000;
export const MEMORY_CAPTURE_MAX_PENDING = 60;
// User-preference capture reads the user's own prose only, keeps the current
// request out of the extraction window (its reply may still be in progress;
// the next request captures it), and folds a smaller batch: preferences are
// rarer than project facts, and waiting for a project-sized batch would delay
// them for ages.
export const USER_MEMORY_CAPTURE_KEEP_RECENT = 1;
export const USER_MEMORY_CAPTURE_BATCH_MIN = 2;
export const USER_MEMORY_CAPTURE_BATCH_CHARS = 1_200;
export const USER_MEMORY_CAPTURE_MAX_PENDING = 40;

// Duplicate control for both memory files. A fact is redundant when it
// reproduces a sentence from the project's guidance documents (AGENTS.md and
// ARCHITECTURE.md) or substantially repeats a stored fact. Comparison is
// lexical and deterministic so it keeps working when embeddings are offline;
// embeddings only decide retrieval, never whether a write is safe.
export const MEMORY_DUPLICATE_MIN_TOKENS = 5;
export const MEMORY_DUPLICATE_OVERLAP = 0.85;
export const MEMORY_DUPLICATE_MIN_CHARS = 24;
// Healing is bounded to the most recent facts so a pathological file cannot
// turn startup into an unbounded pairwise scan.
export const MEMORY_HEAL_MAX_UNITS = 2_000;
export const MEMORY_GUIDANCE_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MEMORY_GUIDANCE_MAX_UNITS = 4_000;
export const MEMORY_GUIDANCE_FILES = ["AGENTS.md", "agents.md", "ARCHITECTURE.md", "architecture.md"];
// Sentence-shape guards for the healer. Hard-wrapped guidance prose used to be
// stored one line at a time, leaving facts that stop on a connector ("... sections
// of") or start mid-sentence on a lowercase noun ("directory with ..."). These
// shapes are removed as noise, while a lowercase imperative or command stays.
const MEMORY_FRAGMENT_END_RE =
  /\b(?:of|to|in|for|with|and|or|the|a|an|from|by|as|at|on|into|over|under|that|which|when|where|while|because|if|than|via|per|about|between|through|across|within|without|against|during|before|after|above|below|onto|upon)\s*[.!?]*$/i;
const MEMORY_FRAGMENT_START_RE =
  /^(?:directory|file|folder|module|component|section|line|path|entry|item|value|name|list|set|map|object|array|string|number|boolean|function|method|class|interface|type|property|field|key|code|snippet|block|part|portion|rest)\b/i;
const MEMORY_SENTENCE_VERB_RE =
  /\b(?:is|are|was|were|be|been|being|has|have|had|do|does|did|can|could|may|might|must|shall|should|will|would|use|uses|used|run|runs|ran|keep|keeps|kept|add|adds|added|remove|removes|removed|prefer|prefers|avoid|avoids|ensure|ensures|check|checks|verify|verifies|update|updates|change|changes|set|sets|write|writes|read|reads|create|creates|move|moves|live|lives|store|stores|contain|contains|need|needs|require|requires|support|supports|allow|allows|provide|provides|make|makes|work|works|belong|belongs|apply|applies|follow|follows|call|calls|return|returns|handle|handles|own|owns|target|targets|cover|covers|default|defaults)\b/i;

// Memory maintenance. There are two removal paths:
//  - the reflex_forget tool removes a fact the model names explicitly (exact,
//    substring, or semantic candidates when the wording differs);
//  - an explicitly remembered fact can supersede related stored facts. The
//    candidate pairs are narrowed with embeddings first; a related pair is
//    deleted only when the new fact carries update language or opposes the old
//    fact's negation, so relatedness alone never deletes anything.
// Background capture and compaction never delete contradictions on their own:
// their facts come from older turns, so a newer stored fact is the safer one.
export const MEMORY_PRUNE_MIN_SIMILARITY = 0.55;
export const MEMORY_PRUNE_MAX_SCAN = 400;
export const MEMORY_PRUNE_MAX_NEW_FACTS = 8;
export const MEMORY_PRUNE_MAX_PER_FACT = 3;
export const MEMORY_PRUNE_MAX_PAIRS = 12;
export const MEMORY_FORGET_MIN_SIMILARITY = 0.55;
export const MEMORY_FORGET_MAX_SCAN = 500;
export const MEMORY_FORGET_MAX_CANDIDATES = 5;
// Supersession without a classifier: embeddings narrow the older facts to the
// related ones, then deterministic contradiction signals decide whether a fact
// is obsolete. Deletion is a strong action, so a related fact alone is never
// enough; the new fact must also carry update language or oppose the old one.
export const MEMORY_SUPERSEDE_MIN_SIMILARITY = 0.6;
export const MEMORY_SUPERSEDE_CHANGE_RE =
  /\b(?:now|no longer|instead of|rather than|switch(?:ed|es|ing)? to|change(?:d|s)? to|move(?:d|s)? to|replace(?:d|s)?|deprecated|disabled|enabled|removed|added|updated?|renamed?|migrated? to|defaults? to)\b/i;
export const MEMORY_SUPERSEDE_NEGATION_RE =
  /\b(?:not|never|without|disabled|no longer|cannot|can't|don't|doesn't|isn't|won't)\b/i;

// ---- EMBEDDING CLASSIFICATION ----
// Complexity is a nearest-exemplar decision: the prompt is embedded once and
// compared with a small curated set of simple/medium/high coding requests. The
// winning tier must beat the runner-up by a clear margin, otherwise the request
// stays medium (the historical default), so a borderline prompt never gets the
// simple treatment by accident.
export const COMPLEXITY_LEVELS: EffortLevel[] = ["simple", "medium", "high"];
export const COMPLEXITY_EXEMPLARS: Record<EffortLevel, string[]> = {
  simple: [
    "rename this variable",
    "fix the typo in the README",
    "what does this function return?",
    "add a missing semicolon",
    "show me the contents of package.json",
    "format this file",
    "change this label text",
    "what port does the server use?",
    "where is the config file?",
    "show me the last lines of the log",
    "remove the unused import",
    "fix the typo in the error message",
    "read this file and tell me what it does",
    "change the label text",
  ],
  medium: [
    "add a retry loop to the HTTP client",
    "fix the failing unit test in the parser module",
    "implement a new CLI flag for verbose logging",
    "refactor this component to use the new hook",
    "update the API endpoint to validate the request body",
    "add input validation to the settings form",
    "write tests for the new helper",
    "add pagination to the search endpoint",
    "make the CLI accept a verbose flag",
    "update the CI workflow to cache dependencies",
    "write tests for the date parser",
    "migrate the settings screen to a new form library",
    "add retry with backoff to the HTTP client",
  ],
  high: [
    "design a lock-free concurrent queue and prove it has no data races",
    "architect a multi-tenant authorization system with row-level security",
    "diagnose a memory leak under heavy concurrent load",
    "implement a distributed consensus protocol with leader election",
    "optimize the database query planner across a complex schema",
    "redesign the plugin into a new module architecture across many files",
    "why is this test flaky under parallel execution?",
    "refactor the monorepo into independent packages",
    "design an event-sourcing migration for existing data",
    "diagnose a deadlock under concurrent load",
    "implement a distributed lock with failover",
    "redesign the auth flow for multiple tenants",
  ],
};
export const COMPLEXITY_SIMPLE_MARGIN = 0.06;
export const COMPLEXITY_HIGH_MARGIN = 0.05;
export const COMPLEXITY_MIN_SIMILARITY = 0.45;

// Stable embedding texts for complexity. Kept as one helper so the request-level
// prefetch uses exactly the same strings as the classifier.
export function complexityEmbeddingTexts(): string[] {
  return COMPLEXITY_LEVELS.flatMap((level) => COMPLEXITY_EXEMPLARS[level]);
}

// History relevance: how close an old message must be to the current request
// to be preserved verbatim. Tuned on Qwen3 embeddings: on-topic decisions land
// around 0.7, related context around 0.45, unrelated chatter below 0.3.
export const HISTORY_RELEVANCE_MIN_SCORE = 0.35;

// Structured digest buckets: the recurring kinds of fact a coding session
// establishes and later work depends on. The bucket's keywords select candidate
// sentences from the tail; the candidate closest to the bucket description (by
// embedding) becomes the digest line. This keeps the SPECIFIC fact rather than
// merely noting the topic came up, without asking a decision model.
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

// USER_REFLEX.md candidates are no longer digested into bucket lines. Like the
// durable-project-memory capture (see the "STANDING USER PREFERENCES" section),
// user turns now go through a deterministic noise filter plus a nearest-category
// classifier over the embeddings model, so a stored line is the user's own
// sentence rather than a bucket-summary that drifts from the source. Only the
// old category descriptions survive here, as legacy line prefixes that the
// auto-heal strips when healing a file written by an older plugin version.
const USER_PREFERENCE_LEGACY_PREFIXES = [
  "How the user wants answers communicated (language, tone, length, formatting, level of explanation): ",
  "How the user wants work carried out (planning, testing, reviewing, committing, asking before acting): ",
  "Tools, libraries, commands or applications the user favors or wants avoided: ",
  "Code style or engineering conventions the user wants followed (naming, structure, comments, typing, patterns): ",
  "The user's platform, environment or setup preferences (OS, shell, editor, device, paths, versions): ",
  "Stable personal context or preferences unrelated to coding (language, name, accessibility, interests, constraints): ",
  "Things the user does not want done or wants handled with care (avoid, privacy, cost, destructive actions): ",
];

// Credential-shaped text never becomes a preference candidate. The memory file
// is cross-project and long-lived, so a secret pasted into one conversation
// must not be carried into every future one; the user can still write such a
// fact by hand if it is genuinely a preference.
export const MEMORY_SECRET_CANDIDATE_RE =
  /(?:api[_-]?key|secret|password|passwd|access[_-]?token|client[_-]?secret|credential)\s*[:=]\s*\S{8,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\b(?:sk|pk|ghp|gho|ghu|ghs|github_pat|xox[baprs]|AKIA)[-_]?[A-Za-z0-9_-]{12,}/i;

// ---- USER-PREFERENCE DURABILITY (USER_REFLEX.md) ----
// USER_REFLEX.md is cross-project and long-lived, so it holds the same contract
// as .ai/LONGTERM.md: only standing preferences, never session debris. Older
// plugin versions captured raw conversation lines (logs, code snippets, task
// narration, repo documentation) as "preferences"; the same two-gate pattern
// used for project facts now protects the user file:
//  1. a deterministic preference-shape filter (terminal/log/code/HTML shapes,
//     URLs, credentials and fragments are rejected without an embedding);
//  2. a nearest-category classifier over the embeddings model. A sentence is
//     stored only when its best preference category beats every transient
//     category by a clear margin.
// Both gates fail closed: when embeddings are unavailable the capture keeps its
// buffer and retries later instead of writing unvetted facts.
export const USER_PREFERENCE_MIN_SCORE = 0.5;
export const USER_PREFERENCE_MIN_MARGIN = 0.02;
// Same purpose as MEMORY_DURABLE_MAX_CANDIDATES: bound one background pass.
export const USER_PREFERENCE_MAX_CANDIDATES = 48;

export const USER_PREFERENCE_CATEGORIES: Record<string, MemoryDurabilityCategory> = {
  communication: {
    keep: true,
    examples: [
      "Keep answers short and direct.",
      "Answer me in Portuguese.",
      "Use bullet lists in explanations instead of long paragraphs.",
      "Skip preamble and get straight to the task.",
      "Explain changes briefly, then show the code.",
      "Prefiro respostas concisas em português.",
      "The user wants concise answers with short summaries.",
      "Do not repeat the full file contents when a summary is enough.",
      "The user prefers concise, direct answers.",
      "Address the user informally.",
    ],
  },
  workflow: {
    keep: true,
    examples: [
      "Stage changes but never commit; the user reviews and commits.",
      "Always run the type check before finishing a change.",
      "Ask before running destructive commands.",
      "Propose a plan and wait for approval before editing.",
      "Write tests for every change before considering the task done.",
      "Nunca faça commit; eu reviso as mudanças.",
      "The user reviews every commit, so never push without asking.",
      "Prefer to complete the task instead of speculating about missing details.",
      "The agent prepares the changes and a human does the commit.",
      "Check with the user before installing anything system-wide.",
    ],
  },
  tools: {
    keep: true,
    examples: [
      "Prefer bun over npm for running scripts.",
      "Always use polkit instead of sudo for GUI actions.",
      "Install this package only through the plugin manager.",
      "Use ripgrep for searching instead of grep.",
      "The user manages packages with apt on Debian systems.",
      "Prefere usar bun em vez de npm.",
      "The user runs Fedora and prefers native packaging.",
      "Keep OpenCode installed only through the plugin manager, never a local copy.",
      "Use systemd user units for background services.",
      "Prefer the TUI interface over web dashboards.",
    ],
  },
  codeStyle: {
    keep: true,
    examples: [
      "Always include a shebang in shell scripts.",
      "Use two spaces for indentation in TypeScript files.",
      "Write explicit types at module boundaries.",
      "Keep functions small and named after what they return.",
      "Never use default exports in this workflow.",
      "Sempre inclua o shebang nos scripts.",
      "The user prefers explicit imports over barrel files.",
      "Write comments explaining why, not what.",
      "Keep configuration files formatted as JSONC with comments.",
      "Prefer async/await over promise chains.",
    ],
  },
  environment: {
    keep: true,
    examples: [
      "The development machine runs Debian 13 with Fluxbox.",
      "The user's system uses sysvinit, not systemd.",
      "The main editor is configured with a dark theme.",
      "The laptop has 12 GiB of RAM, so keep local models small.",
      "O sistema é Fedora com Wayland.",
      "The user works on a desktop with an Intel i5 processor.",
      "The user's timezone is Europe/Lisbon.",
      "The workstation is x86_64 with an Intel GPU.",
      "The user communicates in Portuguese and English.",
      "Sessions usually run from the Projects directory.",
    ],
  },
  caution: {
    keep: true,
    examples: [
      "Never store API keys in memory files.",
      "Do not touch the production database without asking.",
      "Never paste credentials into logs or transcripts.",
      "Avoid writing anything that would leak personal information.",
      "Não toque em arquivos fora do projeto sem pedir.",
      "The user does not want telemetry enabled anywhere.",
      "The user is careful about privacy, so never send code to public endpoints.",
      "Do not reinstall packages without confirming first.",
      "The user refuses paid subscriptions for this.",
      "Never modify files outside the project directory.",
    ],
  },
  taskNarrative: {
    keep: false,
    examples: [
      "The steam installer fails because i386 packages are not enabled.",
      "Adding a preflight check should solve the dependency error.",
      "The problem seems to stem from the app not handling native appstream entries.",
      "The build fails because the package has unmet dependencies.",
      "This bug happens only when the architecture is not yet enabled.",
      "O problema parece estar no instalador do steam.",
      "The most likely culprit is the system not having i386 enabled.",
      "The error occurs when apt cannot plan the install.",
      "The fix is to enable multilib repositories.",
      "This affects only this release of the installer.",
    ],
  },
  sessionProgress: {
    keep: false,
    examples: [
      "I have added a helper to the preflight.",
      "Next I will check the classifier output.",
      "The tests pass now.",
      "I just implemented the semantic heal pass.",
      "Estou verificando os testes agora.",
      "The refactor is almost done.",
      "I removed the obsolete digest builder.",
      "Waiting for the background job to finish.",
      "The capture pass now writes fewer facts.",
      "Let me check the remaining helpers.",
    ],
  },
  commandsLogs: {
    keep: false,
    examples: [
      "E: Unable to correct problems, you have held broken packages.",
      "Exit code: 1 OS: debian 13 Interface: TUI CPU: Intel Core i5.",
      "docker-proxy ps output shows the container running.",
      "The following packages have unmet dependencies: steam-installer.",
      "grep -RIn pattern returns three matches.",
      "sudo apt install steam-installer returns an error.",
      "The preflight refused: architecture check failed.",
      "Depends: steam-libs-i386 (= 1.0) Operação recusada.",
      "error TS2321: Excessive stack depth comparing types.",
      "bash: ./install.sh: Permission denied.",
    ],
  },
  projectKnowledge: {
    keep: false,
    examples: [
      "The classifier endpoint accepts noul and choice questions.",
      "The plugin option memoryTopK defaults to four results.",
      "Agents must adhere to the guidelines in the repository documentation.",
      "The shell guardrail blocks an action only on a confident danger score.",
      "The architecture file must stay up to date with module changes.",
      "O plugin usa o endpoint systemone para classificar decisões.",
      "The enhancer calls the decision module for each tool call.",
      "Documentation examples must preserve comments and formatting.",
      "The plugin host runs TypeScript directly with no build step.",
      "The durable-facts capture replaced the bucket digest in this repo.",
    ],
  },
  webContent: {
    keep: false,
    examples: [
      "<link href=\"/debpkg.css\" rel=\"stylesheet\" type=\"text/css\" media=\"all\">",
      "Here is the documentation page: https://wiki.debian.org/Steam",
      "The wiki page describes the installer package for Debian.",
      "The scraped article says the package needs i386 architecture.",
      "The GitHub repository hosts the latest release notes.",
      "A página da wiki lista os pacotes necessários.",
      "The search result shows an HTML section with CSS classes.",
      "The website recommends enabling multilib first.",
      "The error page points to the packaging tracker.",
      "The upstream issue is tracked on the repository page.",
    ],
  },
  transientQuestion: {
    keep: false,
    examples: [
      "Can you fix the build error now?",
      "Could you check why the installer refuses?",
      "What is the current status of the refactor?",
      "Você consegue corrigir isso agora?",
      "Where does the capture pipeline store its state?",
      "Is the semantic pass enabled by default?",
      "Please fix the steam installer first.",
      "Which file contains the classifier client?",
      "Why does the preflight fail on this machine?",
      "Continue with the remaining edits.",
    ],
  },
};

const USER_PREFERENCE_EXEMPLARS: MemoryDurabilityExemplar[] = Object.entries(
  USER_PREFERENCE_CATEGORIES,
).flatMap(([category, definition]) => definition.examples.map((text) => ({ category, text })));

export function userPreferenceEmbeddingTexts(): string[] {
  return USER_PREFERENCE_EXEMPLARS.map((entry) => entry.text);
}

// Deterministic shape filter for preference candidates. Anything that is not
// conversational prose about choices is rejected before any embedding request:
// terminal/log lines, code and config snippets, HTML, URLs, credentials and
// fragments too short to carry a preference. Language-neutral on purpose: the
// user may write preferences in any language.
export function userPreferenceJunkReason(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length < 8) return "fragment";
  if (!/[a-zA-Z\u00C0-\u024F]{3,}/.test(trimmed)) return "fragment";
  if (MEMORY_SECRET_CANDIDATE_RE.test(trimmed)) return "credential";
  if (/<[a-z][a-z0-9-]*(?:\s[^<>]*)?>/i.test(trimmed)) return "html or code";
  if (/https?:\/\//i.test(trimmed)) return "url";
  if (/(?:^|\s)(?:E:|W:|Err:|Traceback|panic:|fatal:)(?:\s|$)/i.test(trimmed)) return "terminal log";
  if (/\bexit code\b|\bexit status\b|\bunmet dependencies\b|\bheld broken packages\b|:\s*Depends:/i.test(trimmed)) {
    return "terminal log";
  }
  if (/```|^code[:.]/i.test(trimmed)) return "code";
  const symbolCount = (trimmed.match(/[^a-zA-Z0-9\u00C0-\u024F\s.,;:!?'"()-]/g) ?? []).length;
  const letters = (trimmed.match(/[a-zA-Z\u00C0-\u024F]/g) ?? []).length;
  if (letters > 0 && symbolCount / letters > 0.5) return "code or log";
  return null;
}

// Cheap ordering for the candidate cap, mirroring memoryCandidatePriority:
// sentences spoken in the user's own voice or with habitual-choice wording rank
// first; present-session references rank last.
function userPreferenceCandidatePriority(text: string): number {
  let score = 0;
  if (/\b(?:i|i'm|im|my|me|we|our|user|prefiro|eu)\b/i.test(text)) score += 2;
  if (/\b(?:prefer|preference|want|like|love|hate|avoid|always|never|instead|don't|dont|do not|keep|must|por favor)\b/i.test(text)) {
    score += 2;
  }
  if (/\b(?:now|today|currently|this repo|this project|this session|later|next|first)\b/i.test(text)) score -= 2;
  if (text.length >= 20 && text.length <= 240) score += 1;
  return score;
}

// Extracts plausible preference sentences from captured user prose. Session
// narration is allowed to survive this stage (the user may state a preference
// mid-task); the classifier decides, so only shapes are dropped here.
export function userPreferenceCandidates(text: string): string[] {
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const sentence of splitMemorySentences(text)) {
    const fact = memoryFactText(sentence);
    if (!fact || fact.length > MEMORY_FACT_MAX_CHARS) continue;
    if (isMemoryFactJunk(fact) || userPreferenceJunkReason(fact)) continue;
    const key = normalizeMemoryLine(fact);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    candidates.push(fact);
  }
  return candidates
    .map((fact) => ({ fact, priority: userPreferenceCandidatePriority(fact) }))
    .sort((a, b) => b.priority - a.priority)
    .slice(0, USER_PREFERENCE_MAX_CANDIDATES)
    .map((entry) => entry.fact);
}

// Applies the preference policy to candidate sentences. Same structure as
// filterDurableProjectFacts: concrete exemplars, best preference category must
// beat every transient category by the configured margin, fail-closed result.
export async function filterUserPreferenceFacts(
  client: EmbeddingClient,
  facts: string[],
): Promise<MemoryDurabilityResult> {
  const verdicts: MemoryDurabilityVerdict[] = [];
  const seen = new Set<string>();
  const plausible: string[] = [];
  for (const raw of facts) {
    const text = memoryFactText(raw);
    if (!text) continue;
    const key = normalizeMemoryLine(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (isMemoryFactJunk(text)) {
      verdicts.push({ text, keep: false, reason: "junk", keepScore: 0, dropScore: 0, margin: 0 });
      continue;
    }
    const junk = userPreferenceJunkReason(text);
    if (junk) {
      verdicts.push({ text, keep: false, reason: junk, keepScore: 0, dropScore: 0, margin: 0 });
      continue;
    }
    plausible.push(text);
  }
  if (plausible.length === 0) return { facts: [], verdicts, cacheable: true };

  const candidates = plausible
    .map((text) => ({ text, priority: userPreferenceCandidatePriority(text) }))
    .sort((a, b) => b.priority - a.priority)
    .slice(0, USER_PREFERENCE_MAX_CANDIDATES)
    .map((entry) => entry.text);
  const candidateSet = new Set(candidates);
  for (const text of plausible) {
    if (!candidateSet.has(text)) {
      verdicts.push({ text, keep: false, reason: "candidate cap", keepScore: 0, dropScore: 0, margin: 0 });
    }
  }

  const vectors = await client.embed(
    [...userPreferenceEmbeddingTexts(), ...candidates],
    { stable: (_text, index) => index < USER_PREFERENCE_EXEMPLARS.length, task: "classification" },
  );
  const exemplarVectors = vectors.slice(0, USER_PREFERENCE_EXEMPLARS.length);
  const candidateVectors = vectors.slice(USER_PREFERENCE_EXEMPLARS.length);
  if (exemplarVectors.some((vector) => !vector) || candidateVectors.some((vector) => !vector)) {
    for (const text of candidates) {
      verdicts.push({ text, keep: false, reason: "embeddings unavailable", keepScore: 0, dropScore: 0, margin: 0 });
    }
    return { facts: [], verdicts, cacheable: false };
  }

  const perCategory = new Map<string, number[]>();
  USER_PREFERENCE_EXEMPLARS.forEach((entry, index) => {
    const indexes = perCategory.get(entry.category) ?? [];
    indexes.push(index);
    perCategory.set(entry.category, indexes);
  });

  const kept: Array<{ text: string; score: number }> = [];
  candidates.forEach((text, candidateIndex) => {
    const vector = candidateVectors[candidateIndex] as number[];
    const ranked = [...perCategory.entries()].map(([category, indexes]) => {
      const similarities = indexes
        .map((index) => {
          const exemplar = exemplarVectors[index];
          return exemplar ? cosineSimilarity(vector, exemplar) : -1;
        })
        .sort((a, b) => b - a);
      const top = similarities.slice(0, 2);
      return {
        category,
        keep: USER_PREFERENCE_CATEGORIES[category].keep,
        score: top.reduce((sum, value) => sum + value, 0) / Math.max(1, top.length),
      };
    }).sort((a, b) => b.score - a.score);
    const bestKeep = ranked.find((entry) => entry.keep);
    const bestDrop = ranked.find((entry) => !entry.keep);
    const keepScore = bestKeep?.score ?? 0;
    const dropScore = bestDrop?.score ?? 0;
    const margin = keepScore - dropScore;
    const keep =
      Boolean(bestKeep) &&
      Boolean(bestDrop) &&
      keepScore >= USER_PREFERENCE_MIN_SCORE &&
      margin >= USER_PREFERENCE_MIN_MARGIN;
    verdicts.push({
      text,
      keep,
      reason: keep ? `keep:${bestKeep?.category}` : `drop:${bestDrop?.category}`,
      category: keep ? bestKeep?.category : bestDrop?.category,
      keepScore,
      dropScore,
      margin,
    });
    if (keep) kept.push({ text, score: keepScore });
  });

  kept.sort((a, b) => b.score - a.score);
  return { facts: kept.map((entry) => entry.text), verdicts, cacheable: true };
}

// ---- DURABLE PROJECT MEMORY ----
// The compaction digest is allowed to summarize transient task state: the
// current goal, files touched, verification results and pending steps are
// useful for the rest of the session. `.ai/LONGTERM.md` is different: it is
// carried into future sessions, so only durable project knowledge belongs
// there — architecture, conventions, gotchas, environment/contract details and
// standing project preferences.
//
// Automatic capture therefore runs candidates through two gates:
//  1. a deterministic session-bound filter (first-person intent, progress
//     reports, commands/logs/code, questions and requests are not facts);
//  2. a nearest-category classifier over the embeddings model. A candidate is
//     stored only when its best durable category beats every transient category
//     by a clear margin. Concrete exemplars are used instead of abstract
//     descriptions: embeddings compare sentences by meaning, and a sentence is
//     much closer to "The cache must be invalidated after install" than to the
//     label "durable fact".
// Both gates fail closed: when embeddings are unavailable the capture pass
// keeps its buffer and retries later instead of writing unvetted facts.
export const MEMORY_DURABLE_MIN_SCORE = 0.6;
export const MEMORY_DURABLE_MIN_MARGIN = 0.02;
// Candidate sentences are embedded before classification. The cap keeps one
// background pass from sending the whole session transcript to a local model;
// candidates are ordered by a cheap durable-cue score so the best candidates
// survive the cap.
export const MEMORY_DURABLE_MAX_CANDIDATES = 48;
export const MEMORY_DURABLE_MAX_FACTS_PER_PASS = 6;

export interface MemoryDurabilityCategory {
  keep: boolean;
  examples: string[];
}

export const MEMORY_DURABILITY_CATEGORIES: Record<string, MemoryDurabilityCategory> = {
  architecture: {
    keep: true,
    examples: [
      "The plugin owns a single shared embeddings client used by every semantic feature.",
      "The dependency direction runs from the entry point through the semantic module to the provider module.",
      "The parser module owns transcript normalization and the cache module owns retrieval.",
      "The command layer delegates to the service layer, which is the only writer to the database.",
      "The frontend talks to the backend through a typed RPC boundary instead of importing server code.",
      "The worker process owns retries while the API process only enqueues jobs.",
      "State lives in per-session maps for the lifetime of the plugin process.",
      "The build pipeline compiles the plugin directly with no bundling step.",
      "The internal dialog system replaces the external helper across the application.",
      "The catalog module reads the package metadata once and filters it in memory.",
      "The search index is refreshed incrementally and keeps unchanged file vectors.",
      "The executable cache is invalidated in every bootstrap flow that can install a tool.",
      "The desktop shortcut writer rewrites remote icon URLs to absolute local paths.",
      "The package overlay hides scripts that depend on functions absent from the installed version.",
      "The service layer is the only code path that writes to the database.",
      "Background jobs are queued through the worker process, never executed in the API process.",
      "The memory file lives under the project's .ai directory and is read on demand.",
      "The command dispatcher resolves the real tool before executing it.",
      "The test fixture recreates the temporary database before every run.",
      "Production builds strip unused classes from the CSS.",
      "Client stubs are generated from the service schema.",
      "The launcher starts the application from the install prefix.",
    ],
  },
  convention: {
    keep: true,
    examples: [
      "Every change must pass the test suite before it is complete.",
      "Never commit or push code; leave the changes staged for human review.",
      "Use polkit for privilege escalation instead of sudo.",
      "Keep the installer idempotent and validate inputs before writing anything.",
      "Configuration merges must preserve comments and formatting.",
      "Do not add runtime dependencies to the plugin.",
      "All user-facing strings are translated through the i18n catalog.",
      "Destructive actions must ask for confirmation first.",
      "The project uses tabs for Makefiles and two spaces for TypeScript.",
      "Release tags follow the YYYY.MMDD format.",
      "System updates must not install optional features.",
      "Shell scripts must fail on download or installer errors instead of reporting success.",
      "AUR builds run non-interactively and never prompt for input.",
      "The fingerprint scanner must be fprintd-compatible or enrollment auto-reverts.",
      "New privileged flows must prefer polkit, with sudo only as a fallback.",
      "The release job must run after the artifacts it references already exist.",
      "Do not claim success from a textual match alone; verify the behavior.",
      "Database migrations run before the service starts.",
      "Commits follow the conventional commit format and stay focused.",
      "Firmware updates require the device to be connected to power.",
      "Release artifacts are signed with the maintainer key.",
      "The project supports the last two LTS releases.",
    ],
  },
  gotcha: {
    keep: true,
    examples: [
      "GTK3 computes a GtkEntry natural width from max-width-chars whenever that property is set.",
      "The local embedding server rejects inputs larger than its physical batch, so the client lowers the cap.",
      "A missing answer from the classifier is treated as unavailable, never as a negative verdict.",
      "The cache key includes the translations object identity, so a fresh dictionary defeats memoization.",
      "Classic Home Manager -f configurations are unsupported; only flakes are supported.",
      "The shell guardrail blocks scripts that shadow package helpers with stub functions.",
      "The updater refuses downgrades and wrong-package clones.",
      "The version file is read at startup, so editing it does not affect a running process.",
      "Nix rebuilds fail early when no nixpkgs channel is available instead of printing a traceback.",
      "The architecture preflight validates every planned install package and ignores removal lines.",
      "The cache must be invalidated after post-install checks or a fresh install is missed.",
      "The natural width follows max-width-chars, so the layout also needs an explicit resize request.",
      "The local installer downloads into the cache filesystem that the disk-space check validates.",
      "The old helper never removed the cached clone and could touch an unrelated directory.",
      "The dialog bridge must route every legacy call into the internal engine.",
      "The version is mirrored in two files, so both must be updated together.",
      "The build fails when a vendored dependency checksum does not match.",
      "The daemon listens on a Unix socket rather than a TCP port.",
      "The cache is shared between requests, so one stale entry can affect every caller.",
      "A missing configuration file falls back to defaults instead of failing.",
      "The test fixture tears down the temporary database after the run.",
    ],
  },
  environment: {
    keep: true,
    examples: [
      "The project targets Python 3.11 and Bash 4.0 or newer.",
      "The local model listens on port 8080 and the embeddings model on port 1118.",
      "jq is a declared runtime dependency bundled in the AppImage and the Nix package.",
      "The production database runs PostgreSQL 16 with row-level security enabled.",
      "The CLI reads its configuration from .config/app.toml.",
      "The application is packaged as a Flatpak and distributed through Flathub.",
      "The build requires Node 22 and pnpm 9.",
      "The service account credentials are mounted at /run/secrets/api-key.",
      "The repository keeps agent guidance in .ai/AGENTS.md and .ai/ARCHITECTURE.md.",
      "The updater version is stored in src/ver and mirrored in the updater package.",
      "The project supports Fedora, Ubuntu, Debian, Arch, and their derivatives.",
      "The local development endpoint is http://127.0.0.1:8080/v1.",
      "The legacy classic Home Manager path is not supported; flakes are required.",
      "User configuration is read from the XDG config directory.",
      "The production service runs behind a reverse proxy on port 443.",
      "The build uses a vendored toolchain and does not download dependencies.",
      "The test suite requires a local PostgreSQL instance.",
      "The daemon writes its logs to the system journal.",
      "The backup rotation keeps daily and weekly snapshots.",
    ],
  },
  contract: {
    keep: true,
    examples: [
      "The public API returns a paginated object with items, total, and nextCursor fields.",
      "The event payload carries id, type, timestamp, and data.",
      "The plugin option memoryTopK defaults to 4.",
      "The settings schema accepts a baseURL and an optional apiKey.",
      "The upload endpoint accepts multipart form data with a single file field.",
      "The internal protocol uses typed noul and choice questions.",
      "The cache stores entries keyed by project, provider, model, system prompt, and tools.",
      "The manifest file lists name, version, entry, and permissions.",
      "The version format is YYYY.MMDD plus a per-day build counter.",
      "The catalog API exposes an available_sources method that reflects the current sources.",
      "The review row displays the aggregate rating next to the rating control.",
      "The configuration file is JSONC and preserves comments during merges.",
      "The command accepts a --dry-run flag and an environment override for local testing.",
      "The release artifact is named after the target architecture and packaged as a tar archive.",
      "Requests missing a valid token are rejected before the handler runs.",
      "The default request timeout is 20 seconds.",
      "Responses use the items, total, and nextCursor pagination envelope.",
      "The configuration accepts a timeout and a retry count.",
    ],
  },
  preference: {
    keep: true,
    examples: [
      "The maintainer prefers concise answers and no emojis.",
      "The user wants changes left uncommitted for review.",
      "The project prefers composition over inheritance.",
      "The team writes tests before implementing a fix.",
      "The maintainer wants release notes written in Portuguese.",
      "The project avoids ORMs and uses plain SQL.",
      "The user prefers Bun over npm for local tooling.",
      "The project prefers small focused modules over large files.",
      "The maintainer wants the installer to use polkit rather than sudo.",
      "The project favors plain shell over a build framework.",
      "The maintainer prefers the internal dialog system over zenity.",
      "Documentation is written in Markdown under the docs directory.",
      "The maintainer prefers squash merges over merge commits.",
      "The project keeps documentation close to the code it describes.",
      "The maintainer wants commits kept small and focused.",
      "The project prefers explicit configuration over hidden defaults.",
    ],
  },
  intent: {
    keep: false,
    examples: [
      "I'll remove that dependency and parse the version fields with existing tools.",
      "Let me verify the install route before patching.",
      "Now let me find any remaining zenity usage.",
      "I'm going to update the workflow and then review the diff.",
      "Let me build a small temporary harness to prove the redirect works.",
      "I'll pass an empty passphrase so it fails immediately.",
      "I will add backward-compatibility checks for the old secret format.",
      "Next I will run the full test suite to confirm nothing regressed.",
      "Let me check for any script that still invokes the compatibility subcommand.",
      "I'll fix both and add a web-release fallback that does not need the API.",
      "Let me update the architecture doc to reflect the new key handling.",
      "I'm going to inspect the library dialog helpers next.",
      "I'll look at the cache code and then patch the invalidation.",
      "Let me check the current behavior before making changes.",
      "I plan to add a compatibility fallback for the old option.",
      "First I will reproduce the failure with a small harness.",
    ],
  },
  progress: {
    keep: false,
    examples: [
      "Implemented and staged, not committed, per the repo policy.",
      "Both files are staged but not committed.",
      "The change is staged but not committed.",
      "Fixed both the warning spam and the remaining sizing behavior.",
      "Implemented the remaining fixes.",
      "The bug was only in the local installer.",
      "Confirmed no call to the package helper remains in the function.",
      "Pending operations were kept.",
      "The bar was still effectively waiting because the minimum width was six characters.",
      "Now the only thing left to do is the dynamic search bar size.",
      "The exact workflow block now passes end-to-end with a real key.",
      "cargo check and git diff --check also pass.",
      "Verified with the reset harness and the regression test.",
      "The harness confirms the command no longer runs.",
      "The patch is applied and the tests are running.",
      "The feature is complete and waiting for review.",
      "The fix is in place and the build passes.",
      "The remaining issue is a flaky test in the parser.",
    ],
  },
  output: {
    keep: false,
    examples: [
      "Scripts executed: 1/1, OS: linuxmint, CPU Intel Core i5, RAM 11.5 GiB.",
      "Architecture preflight refused: apt cannot plan the install of the driver.",
      "Curl error (56): Failure when receiving data from the peer.",
      "MESA-LOADER: failed to open dri: /run/opengl-driver/lib/gbm/dri_gbm.so",
      "Unpacking gcc-14-base:i386 (14.2.0-4ubuntu2~24.04.1) ...",
      "Processing triggers for man-db (2.12.0-4build2) ...",
      "Errors were encountered while processing:",
      "def next_build_number(version): return int(match.group('build')) + 1",
      "export PKG_CONFIG_PATH",
      "bash -n p3/scripts/sysup.sh passes; shellcheck reports only pre-existing warnings.",
      "querying https://repo.radeon.com/amdgpu-install/ for available release versions...",
      "The final link step failed because the PyO3 symbols are unresolved.",
      "Building dependency tree...",
      "move_ /opt/resolve/libs/libgmodule* /opt/resolve/libs/disabled/",
      "return Gio.Application.run(self, *args, **kwargs)",
      "if new_content == content: print('version already at requested value') return True",
      "npm ERR! Failed at the install script.",
      "Traceback (most recent call last): File main.py, line 12.",
      "warning: unused variable in the build output.",
      "The command printed a checksum mismatch and exited with status 1.",
    ],
  },
  request: {
    keep: false,
    examples: [
      "Please investigate and patch the cause of this problem.",
      "Can you check if there are still any dialogs using zenity?",
      "Do not commit, stage, or edit any tracked file.",
      "Verify uncommitted changes without modifying repository files.",
      "We should add a 300ms debounce to search to prevent this.",
      "We need to bypass this user input request.",
      "We need to rework the catalog to fetch apps from all repositories.",
      "It should switch to fuzzy search if there are no partial matches.",
      "It should resize regardless if the search was triggered.",
      "Please create a temporary harness that proves the behavior.",
      "Make it available for such cases.",
      "It should also prefer polkit for privilege escalation.",
      "The search bar should follow the typed text.",
      "Please investigate what caused the preflight failure and patch it.",
      "The view should show the source icon next to the package name.",
      "The command should accept a --verbose flag.",
      "Please make the installer idempotent.",
      "It should prefer the internal dialog system over zenity.",
    ],
  },
  observation: {
    keep: false,
    examples: [
      "A bug was reported with the nix subsystem.",
      "Another bug, this time with Nvidia driver installation.",
      "There seems to be a potential issue installing the package from the AUR.",
      "A user bug report has a problem, the system context is incomplete.",
      "The culprit is line 108: the release upgrade calls the package helper to parse releases.json.",
      "I found one remaining self-invalidation in the cache generation.",
      "The profile pinpoints repeated filesystem probes as the cause.",
      "It all proceeded as expected, but it attempted to install jq during a system update.",
      "The old command never removed the cached clone and could have deleted an unrelated directory.",
      "check_disk_space missed it because it checks the home and var paths, not the tmpfs directory.",
      "This report is from an older version and predates the fix.",
      "The remaining 100 ms comes from rebuilding the merge-identity index.",
      "The parser memoization key includes the translations object identity, so the harness passed a fresh dictionary.",
      "The bar was still waiting because the minimum width was six characters.",
      "A customer reported the crash on startup.",
      "The logs show repeated timeout errors during refresh.",
      "The issue appears only on the older distribution.",
      "I reproduced the failure with the sample project.",
    ],
  },
};

// Sentence-shape guards for the session-bound filter. The same durable sentence
// can be phrased with a verb missing from the list, so a complete sentence with
// enough words also passes; the semantic gate still decides whether it belongs
// in long-term memory.
const MEMORY_SESSION_INTENT_RE =
  /^(?:i\b|i'm\b|i'll\b|i've\b|i'd\b|we\b|we're\b|we'll\b|we've\b|we'd\b|let me\b|let's\b|let us\b|my\b|our\b)/i;
const MEMORY_SESSION_NARRATION_RE =
  /\b(?:i'll|i will|i'd like|i'm going to|i am going to|let me|let's|we'll|we will|we should|we need|next i|then i|now let|i (?:restored|added|removed|updated|fixed|changed|patched|implemented|verified|confirmed|checked|found|decided|noticed|saw|ran|inspected))\b/i;
const MEMORY_SESSION_REQUEST_RE =
  /\b(?:please|can you|could you|would you|you should|you need to|it should|should only allow)\b|^(?:verify|check|investigate|confirm|run|test)\b|^install (?:all |the )?(?:dependencies|packages|requirements)\b|^do not (?:commit|stage|edit|modify)\b/i;
const MEMORY_SESSION_OBSERVATION_RE =
  /\b(?:a bug was reported|another bug|bug report|a user reported|a customer reported|the culprit is|investigated the cause|this may mean that you have requested|one heads-up|it all proceeded|the bug (?:was|is) only)\b/i;
const MEMORY_SESSION_GOAL_RE =
  /^(?:the current task|the task is|this task|the goal is|the objective is|acceptance criteria)\b/i;
const MEMORY_SESSION_PROGRESS_START_RE =
  /^(?:done\b|fixed\b|implemented\b|updated\b|added\b|removed\b|renamed\b|patched\b|confirmed\b|verified\b|restored\b|staged\b|completed\b|finished\b|preserved\b|investigated\b|almost there\b|just one\b|updates? (?:happened|occurred|were|are)\b|also\s+(?:verify|check|ensure|run|test|confirm|add|update|remove|restore|fix|implement|added|updated|removed|restored|fixed|implemented|changed|renamed|patched|confirmed|verified))\b/i;
const MEMORY_SESSION_PROGRESS_RE =
  /\b(?:staged|uncommitted|not committed|implemented|fixed|patched|confirmed|verified|passes|passing|failing|failed|succeeded|completed|finished|pending|remaining|still (?:need|left|to do)|left to do|next step|was (?:updated|added|removed|changed|fixed|renamed)|git status|modified files|available locally for testing|for testing|if you need|were unaffected|was unaffected|was never used|was still|now (?:uses?|lives?|displays?|sits?)|py_compile|git diff|shellcheck|cargo check|npm test|pytest|compileall|(?:docs|documentation|readme|changelog)[^.]{0,40}(?:updated|added|removed|changed))\b|^the problem (?:was|is) that\b|^(?:now|almost there|just one)\b/i;
const MEMORY_SESSION_OUTPUT_RE =
  /(?:>>>|Traceback|Exception|panic:|Segmentation fault|MESA-LOADER|^(?:Warning|Error|ERROR):|^error:|^Building dependency tree|^Unpacking |^Processing triggers|^Errors were encountered|^Querying |^Scripts executed:|^Architecture preflight refused|^This may mean that you have requested|^\[|^(?:Requirements|Docs|References|Notes?):|^\||(?:temporary|behavioral) harness|\/tmp\/opencode\/)/i;
const MEMORY_SESSION_HARDWARE_RE = /\b(?:CPU|RAM|GPU|Compositor|Desktop|Interface|Init):\s/i;
const MEMORY_SESSION_CODE_RE =
  /(?:\$\(|\$\{|\w+=|:=|==|!=|=>|\bdef \w+\(|\bclass \w+\(|\bimport \w+|\breturn\s+[\w.]+\s*\(|\bprint\(|#include|\.py:\d+|\.sh:\d+|:\d+:\d+|^\w+\s+\/)/;
const MEMORY_SESSION_PATH_START_RE = /^(?:\/|~\/|\.\.?\/)/;
const MEMORY_SESSION_SHELL_RE =
  /(?:\$HOME|\$USER|\$ENV|\$PATH|\|\||&&|2>&1|>\s*\/dev|<\/dev)/;
const MEMORY_SESSION_IMPERATIVE_RE =
  /^(?:use|keep|never|always|do not|don't|avoid|prefer|ensure|install|run|write|read|set|add|remove|update|check|verify|leave|make|store|follow|apply|route|invalidate|require|support|commit|push|parse|fetch|display|replace|restore)\b/i;
const MEMORY_SESSION_VERB_RE =
  /\b(?:is|are|was|were|be|been|has|have|had|do|does|did|can|could|may|might|must|shall|should|will|would|uses?|used|run|runs|keep|keeps|add|adds|remove|removes|prefer|prefers|avoid|avoids|ensure|ensures|check|checks|verify|verifies|update|updates|change|changes|set|sets|write|writes|read|reads|create|creates|move|moves|live|lives|store|stores|contain|contains|need|needs|require|requires|support|supports|allow|allows|provide|provides|make|makes|work|works|belong|belongs|apply|applies|follow|follows|call|calls|return|returns|handle|handles|own|owns|target|targets|cover|covers|default|defaults|install|installs|commit|commits|push|pushes|parse|parses|fetch|fetches|display|displays|replace|replaces|route|routes|invalidate|invalidates|propagate|propagates|refuse|refuses|fail|fails|stop|stops|deny|denies|enable|enables|disable|disables|skip|skips|validate|validates|hide|hides|show|shows|accept|accepts|render|renders|load|loads|link|links|resolve|resolves|detect|detects|convert|converts|copy|copies|reset|resets|trigger|triggers|launch|launches|open|opens|close|closes|start|starts|end|ends|expect|expects|preserve|preserves|merge|merges|split|splits|match|matches|score|scores|rank|ranks|select|selects|filter|filters|import|imports|export|exports|emit|emits|listen|listens|connect|connects|bundle|bundles|ship|ships|embed|embeds|download|downloads|upload|uploads|sign|signs|trust|trusts|decode|decodes|encode|encodes|belong|belongs)\b/i;

// The reason a sentence is tied to the current session instead of the project.
// Returns null for a plausible self-contained fact. This is deliberately
// deterministic: it keeps working when embeddings are unavailable and catches
// the highest-volume noise shapes (intent, progress, commands, questions).
export function sessionBoundMemoryReason(value: string): string | null {
  const text = stripMemoryMarkup(value)
    .replace(/^(?:(?:[-*+]|\d+[.)])\s+)+/, "")
    .trim();
  if (!text) return "empty";
  if (MEMORY_SESSION_INTENT_RE.test(text)) return "first-person narration";
  if (MEMORY_SESSION_NARRATION_RE.test(text)) return "future intent";
  if (MEMORY_SESSION_REQUEST_RE.test(text)) return "request to the agent";
  if (MEMORY_SESSION_OBSERVATION_RE.test(text)) return "bug investigation";
  if (MEMORY_SESSION_GOAL_RE.test(text)) return "task goal";
  if (/\?\s*$/.test(text)) return "question";
  if (MEMORY_SESSION_PROGRESS_START_RE.test(text)) return "status update";
  // An imperative convention ("Never commit...", "Do not store...") can contain
  // progress-shaped words; let the semantic gate separate it from a task
  // request instead of dropping it here.
  if (!MEMORY_SESSION_IMPERATIVE_RE.test(text) && MEMORY_SESSION_PROGRESS_RE.test(text)) {
    return "progress or verification";
  }
  if (MEMORY_SESSION_OUTPUT_RE.test(text)) return "command or log output";
  if (MEMORY_SESSION_HARDWARE_RE.test(text)) return "environment dump";
  if (MEMORY_SESSION_PATH_START_RE.test(text)) return "path fragment";
  if (/^\w[\w.-]*\s*(?:=|\+=|:=)/.test(text)) return "code assignment";
  if (MEMORY_SESSION_CODE_RE.test(text)) return "code fragment";
  if (MEMORY_SESSION_SHELL_RE.test(text)) return "shell fragment";
  if (/[,;:]\s*$/.test(text)) return "sentence fragment";
  if (!MEMORY_SESSION_VERB_RE.test(text) && !MEMORY_SESSION_IMPERATIVE_RE.test(text)) {
    if (!/[.!?]\s*$/.test(text) || text.split(/\s+/).length < 6) return "not a sentence";
  }
  if (text.length < 30) return "too short";
  return null;
}

// Loop detection: repeated calls whose outputs are near-identical are not
// producing new information. Cosine output similarity replaces the old
// classifier judgement; exact repeats are still caught deterministically.
export const LOOP_RESULT_SIMILARITY = 0.9;

// Semantic code/docs search bounds. The index is built on first use and then
// refreshed incrementally (files whose mtime/size did not change keep their
// vectors), so repeated searches do not re-embed the repository.
export const SEARCH_FILE_MAX_BYTES = 512 * 1024;
export const SEARCH_TOTAL_CHARS = 6 * 1024 * 1024;
// Chunks are embedded as one text. 1,800 characters stays inside the 512-token
// physical batch that llama.cpp uses by default; larger chunks were rejected by
// the local embedding server and disabled indexing for the whole process.
export const SEARCH_CHUNK_CHARS = 1_800;
export const SEARCH_CHUNK_OVERLAP_LINES = 8;
// Documentation chunks are long and mention most concepts in the project, so
// they dominate a pure cosine ranking over code. A small code prior makes
// "where is X implemented" land in the implementation file while exact
// documentation questions still match their docs.
export const SEARCH_CODE_SCORE_BOOST = 0.08;
export const SEARCH_CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java",
  ".kt", ".kts", ".c", ".cc", ".cpp", ".cxx", ".h", ".hpp", ".cs", ".rb",
  ".php", ".swift", ".scala", ".sh", ".bash", ".zsh", ".sql", ".lua", ".ex",
  ".exs", ".clj", ".cljs", ".vue", ".svelte", ".astro", ".dart", ".zig",
]);
export const SEARCH_DEFAULT_TOP_K = 6;
export const SEARCH_MAX_TOP_K = 20;
export const SEARCH_INDEX_TTL_MS = 60 * 1_000;
// One search must not queue an unbounded indexing run on a laptop. Each
// refresh embeds at most this many new chunks; the index continues on the next
// search instead of blocking on the whole repository at once.
export const SEARCH_INDEX_MAX_CHUNKS_PER_REFRESH = 48;
// ============ EMBEDDINGS CLIENT ============
// One small OpenAI-compatible client shared by every semantic feature. Vectors
// are L2-normalized on arrival, so cosine similarity is a plain dot product.
// Embeddings are cached by text content in two tiers: stable documents (tool,
// skill, exemplar, memory and digest metadata) are protected from the transient
// prompt/history/search traffic that would otherwise evict them.

// Stable non-cryptographic key for cache lookups (FNV-1a, two accumulators so
// long texts do not collide through a single 32-bit state).
export function hashText(text: string): string {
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

export function normalizeVector(vector: ArrayLike<number>): number[] | null {
  const out = Array.from(vector, (v) => Number(v));
  if (out.length === 0 || out.some((v) => !Number.isFinite(v))) return null;
  let norm = 0;
  for (const v of out) norm += v * v;
  norm = Math.sqrt(norm);
  if (!Number.isFinite(norm) || norm === 0) return null;
  return out.map((v) => v / norm);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

export function embeddingInput(text: string, maxChars = EMBEDDINGS_MAX_INPUT_CHARS): string {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, Math.max(32, Math.floor(maxChars)));
}

export type EmbeddingStableSelector = boolean | ((text: string, index: number) => boolean);

// Some embedding models are trained with a task instruction in front of every
// input. Nomic Embed v1.5 is the common local example: without `search_query:`
// / `search_document:` / `classification:` / `clustering:` prefixes its vectors
// lose a large part of their retrieval accuracy. Prefixes are applied only for
// model ids that are known to need them, so other embedders keep their exact
// previous input strings.
export type EmbeddingTask = "search" | "classification" | "clustering";
export type EmbeddingRole = "query" | "document";
export type EmbeddingTaskSelector =
  | EmbeddingTask
  | ((text: string, index: number) => EmbeddingTask | undefined);
export type EmbeddingRoleSelector =
  | EmbeddingRole
  | ((text: string, index: number) => EmbeddingRole | undefined);

export interface EmbeddingOptions {
  // Stable documents are cached separately from prompts, history, loop outputs
  // and search chunks. Pass true for a whole call or a predicate for mixed calls
  // such as [query, ...documents].
  stable?: EmbeddingStableSelector;
  // Task prefix family. Search is asymmetric (query vs document); the other
  // tasks use one prefix for every input.
  task?: EmbeddingTaskSelector;
  role?: EmbeddingRoleSelector;
}

export function nomicTaskPrefix(
  modelId: string | undefined,
  task: EmbeddingTask | undefined,
  role: EmbeddingRole | undefined,
): string {
  if (!task || !modelId || !/nomic[-_.]?embed/i.test(modelId)) return "";
  if (task === "classification") return "classification: ";
  if (task === "clustering") return "clustering: ";
  return role === "query" ? "search_query: " : "search_document: ";
}

// A query is normally the first text of a mixed embedding call. Kept as a
// shared selector so prefetch and the feature request produce identical input.
export const firstTextIsQuery = (_text: string, index: number): EmbeddingRole =>
  index === 0 ? "query" : "document";

export interface EmbeddingCacheLimits {
  transient?: number;
  stable?: number;
}

export interface EmbeddingClient {
  readonly config: EmbeddingsConfig;
  embed(texts: string[], options?: EmbeddingOptions): Promise<Array<number[] | null>>;
  embedOne(text: string, options?: EmbeddingOptions): Promise<number[] | null>;
  // Starts an embedding request and discards the result. A later embed() for
  // the same texts joins the in-flight request or hits the cache.
  prefetch(texts: string[], options?: EmbeddingOptions): void;
}

export function createEmbeddingClient(
  config: EmbeddingsConfig,
  cacheLimits: EmbeddingCacheLimits = {},
): EmbeddingClient {
  const transientCache = new Map<string, number[]>();
  const stableCache = new Map<string, number[]>();
  const transientLimit = Math.max(1, Math.floor(cacheLimits.transient ?? EMBEDDINGS_CACHE_MAX));
  const stableLimit = Math.max(1, Math.floor(cacheLimits.stable ?? EMBEDDINGS_STABLE_CACHE_MAX));
  const local = isLocalHost(config.baseURL);
  const batchSize = Math.max(
    1,
    Math.floor(config.batchSize ?? (local ? EMBEDDINGS_LOCAL_MAX_BATCH : EMBEDDINGS_MAX_BATCH)),
  );
  // Effective per-text cap. A llama.cpp server started with its default
  // physical batch (512 tokens) rejects an individual input that is too long,
  // and an OpenAI-compatible endpoint may also have a smaller per-text limit
  // than its context window suggests. When that happens the client lowers this
  // cap for the rest of the process instead of failing every semantic feature.
  let effectiveMaxInputChars = Math.max(
    256,
    Math.floor(
      config.maxInputChars ?? (local ? EMBEDDINGS_LOCAL_MAX_INPUT_CHARS : EMBEDDINGS_MAX_INPUT_CHARS),
    ),
  );
  // Texts currently being embedded. Concurrent features routinely ask for the
  // same query (complexity, tool retrieval, memory, skills), so sharing the
  // in-flight promise prevents duplicate requests before the result is cached.
  const pending = new Map<string, Promise<number[] | null>>();
  let resolvedModel: string | undefined = isAutoModelSelection(config.model) ? undefined : config.model;
  let modelDiscovery: Promise<string | undefined> | null = null;
  let discoveryFailedUntil = 0;
  let unavailableUntil = 0;
  let warned = false;
  let announced = false;

  const headers = async (): Promise<Record<string, string>> => {
    let apiKey = config.apiKey;
    if (!apiKey && config.resolveApiKey) {
      try {
        apiKey = await config.resolveApiKey();
      } catch {
        apiKey = undefined;
      }
    }
    return {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
  };

  const evict = (cache: Map<string, number[]>, limit: number): void => {
    while (cache.size > limit) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  const remember = (key: string, vector: number[], stable: boolean): void => {
    if (stable) {
      stableCache.set(key, vector);
      evict(stableCache, stableLimit);
    } else {
      transientCache.set(key, vector);
      evict(transientCache, transientLimit);
    }
  };

  // A stable request promotes a transient hit into the stable tier, so a later
  // transient eviction cannot remove metadata that is now known to be reused.
  const readCached = (key: string, stable: boolean): number[] | null => {
    const stableVector = stableCache.get(key);
    if (stableVector) return stableVector;
    const transientVector = transientCache.get(key);
    if (!transientVector) return null;
    if (stable) remember(key, transientVector, true);
    return transientVector;
  };

  const discoverModel = async (): Promise<string | undefined> => {
    if (resolvedModel) return resolvedModel;
    if (Date.now() < discoveryFailedUntil) return undefined;
    if (!modelDiscovery) {
      modelDiscovery = (async () => {
        if (config.provider === "opencode-go") {
          const cheapest = await resolveOpenCodeGoModel("embedding", {
            apiKey: config.apiKey,
            resolveApiKey: config.resolveApiKey,
            baseURL: config.baseURL,
            timeoutMs: config.timeoutMs,
          });
          // A catalog outage must not disable embeddings. The known-cheapest Go
          // model keeps the feature working and is replaced on the next probe
          // once the catalog answers again.
          return cheapest ?? OPENCODE_GO_DEFAULT_EMBEDDING_MODEL;
        }
        try {
          const response = await fetch(`${config.baseURL}/models`, {
            headers: await headers(),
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
    if (!resolvedModel) {
      modelDiscovery = null;
      discoveryFailedUntil = Date.now() + EMBEDDINGS_RETRY_MS;
    }
    return resolvedModel;
  };

  const requestBatchOnce = async (texts: string[]): Promise<Array<number[] | null>> => {
    const model = await discoverModel();
    if (!model) throw new Error("no embeddings model configured or discoverable at <baseURL>/models");

    // Keep one-text requests on the same numeric path as a real batch. The
    // extra sentinel is beyond the caller's array, so the map below still
    // returns exactly one vector for a one-text request.
    const input = texts.length === 1 ? [texts[0], EMBEDDINGS_BATCH_SENTINEL] : texts;
    const response = await fetch(`${config.baseURL}/embeddings`, {
      method: "POST",
      headers: await headers(),
      body: JSON.stringify({ model, input }),
      signal: AbortSignal.timeout(config.timeoutMs ?? EMBEDDINGS_TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw Object.assign(
        new Error(`embeddings endpoint ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`),
        { status: response.status, detail },
      );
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

  // llama.cpp (and some other local servers) answer 500 when one input is
  // larger than the physical batch, even if the model context is bigger. That
  // is a per-text sizing problem, not an outage: retry the texts individually
  // with a smaller slice and remember the safe cap, instead of opening the
  // client cooldown and disabling every semantic feature for 30 seconds.
  const oversizedInput = (error: any): { tokens: number; batch: number } | null => {
    const detail = String(error?.detail ?? error?.message ?? "");
    const match = /input \((\d+) tokens\) is too large[^]*?batch size: (\d+)/i.exec(detail) ??
      /(?:context|batch)[^]*?(\d+)[^]*?(?:process|limit)/i.exec(detail);
    if (!match) return null;
    const tokens = Number(match[1]);
    const batch = Number(match[2] ?? match[1]);
    return Number.isFinite(tokens) && tokens > 0 && Number.isFinite(batch) && batch > 0
      ? { tokens, batch }
      : null;
  };

  const requestBatch = async (texts: string[]): Promise<Array<number[] | null>> => {
    try {
      return await requestBatchOnce(texts);
    } catch (error: any) {
      if (!oversizedInput(error)) throw error;

      const out: Array<number[] | null> = [];
      for (const text of texts) {
        // A previous retry may already have lowered the safe cap; apply it
        // before spending another rejected request on the same batch.
        let current =
          text.length > effectiveMaxInputChars ? text.slice(0, effectiveMaxInputChars) : text;
        let vector: number[] | null = null;
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            vector = (await requestBatchOnce([current]))[0] ?? null;
            break;
          } catch (retryError: any) {
            const limits = oversizedInput(retryError);
            if (!limits) throw retryError;
            // The server reports the token count of the rejected input and its
            // physical batch size; shrink proportionally with a safety margin.
            const ratio = Math.min(0.9, (limits.batch / limits.tokens) * 0.8);
            const nextLength = Math.max(256, Math.floor(current.length * ratio));
            if (nextLength >= current.length) break;
            current = current.slice(0, nextLength);
            effectiveMaxInputChars = Math.min(effectiveMaxInputChars, nextLength);
          }
        }
        out.push(vector);
      }
      return out;
    }
  };

  const embed = async (texts: string[], options?: EmbeddingOptions): Promise<Array<number[] | null>> => {
    if (texts.length === 0) return [];
    // Nomic-style prefixes need the resolved model id. A configured id is
    // available synchronously; an auto-discovered one costs the one `/models`
    // probe the first request would perform anyway.
    const modelId =
      config.model ??
      (options?.task && Date.now() >= unavailableUntil ? await discoverModel() : undefined);
    const taskAt = (text: string, index: number): EmbeddingTask | undefined =>
      typeof options?.task === "function" ? options.task(text, index) : options?.task;
    const roleAt = (text: string, index: number): EmbeddingRole | undefined =>
      typeof options?.role === "function" ? options.role(text, index) : options?.role;
    const prepared = texts.map((text, index) => {
      const normalized = embeddingInput(text, effectiveMaxInputChars);
      const prefix = nomicTaskPrefix(modelId, taskAt(normalized, index), roleAt(normalized, index));
      return `${prefix}${normalized}`;
    });
    const keys = prepared.map((text) => (text ? hashText(text) : ""));
    const stableByKey = new Map<string, boolean>();
    const isStable = (text: string, index: number): boolean =>
      typeof options?.stable === "function" ? Boolean(options.stable(text, index)) : Boolean(options?.stable);
    for (let i = 0; i < prepared.length; i++) {
      if (!keys[i]) continue;
      stableByKey.set(keys[i], (stableByKey.get(keys[i]) ?? false) || isStable(prepared[i], i));
    }
    const finish = (): Array<number[] | null> =>
      prepared.map((text, i) => (text ? readCached(keys[i], stableByKey.get(keys[i]) ?? false) : null));

    // Unique missing texts only. A key already in flight is awaited below and
    // shares its result instead of starting another request.
    const textByKey = new Map<string, string>();
    for (let i = 0; i < prepared.length; i++) {
      if (prepared[i] && !readCached(keys[i], stableByKey.get(keys[i]) ?? false)) {
        textByKey.set(keys[i], prepared[i]);
      }
    }
    if (textByKey.size === 0) return finish();

    const waitForPending: Array<Promise<void>> = [];
    const newEntries: Array<[string, string]> = [];
    for (const entry of textByKey) {
      const inFlight = pending.get(entry[0]);
      if (inFlight) {
        waitForPending.push(inFlight.then(() => undefined, () => undefined));
      } else {
        newEntries.push(entry);
      }
    }

    const settlePending = async (): Promise<void> => {
      if (waitForPending.length > 0) await Promise.all(waitForPending);
    };

    if (newEntries.length === 0) {
      await settlePending();
      return finish();
    }

    if (Date.now() < unavailableUntil) {
      await settlePending();
      return finish();
    }

    const batches: Array<Array<[string, string]>> = [];
    for (let offset = 0; offset < newEntries.length; offset += batchSize) {
      batches.push(newEntries.slice(offset, offset + batchSize));
    }

    // Every request goes through the shared gate, which caps total in-flight
    // inference across both models and lets decision checks take priority.
    const batchPromises = batches.map((batch) => {
      const request = sharedInferenceGate.run("embedding", () =>
        requestBatch(batch.map(([, text]) => text)),
      );
      const settled = request.then((vectors) => {
        vectors.forEach((vector, i) => {
          if (vector) remember(batch[i][0], vector, stableByKey.get(batch[i][0]) ?? false);
        });
        return vectors;
      });
      batch.forEach(([key], i) => {
        const one = settled.then((vectors) => vectors[i] ?? null).catch(() => null);
        pending.set(key, one);
        void one.finally(() => {
          if (pending.get(key) === one) pending.delete(key);
        });
      });
      return settled;
    });

    const results = await Promise.allSettled([...batchPromises, ...waitForPending]);
    const failed = results.some((result) => result.status === "rejected");
    if (failed) {
      // Fail open: retrieval simply contributes nothing while the endpoint is
      // unavailable, and is retried after a short cooldown.
      unavailableUntil = Date.now() + EMBEDDINGS_RETRY_MS;
      if (!warned) {
        warned = true;
        const reason = results.find((result) => result.status === "rejected") as PromiseRejectedResult | undefined;
        console.warn(
          `[System One Embeddings]: ${config.baseURL} is unavailable (${reason?.reason?.message ?? reason?.reason ?? "request failed"}); semantic features stay disabled for ${Math.round(EMBEDDINGS_RETRY_MS / 1000)}s.`,
        );
      }
    } else if (!announced) {
      announced = true;
      console.log(`[System One Embeddings]: Connected to ${config.baseURL} (model ${await discoverModel()}).`);
    }

    return finish();
  };

  return {
    config,
    embed,
    async embedOne(text: string, options?: EmbeddingOptions): Promise<number[] | null> {
      const results = await embed([text], options);
      return results[0] ?? null;
    },
    prefetch(texts: string[], options?: EmbeddingOptions): void {
      // The shared client already coalesces identical in-flight texts and caches
      // results; the caller does not need the vectors yet.
      void embed(texts, options).catch(() => undefined);
    },
  };
}

// ============ EMBEDDING CLASSIFICATION AND RETRIEVAL ============
// Every capability that used to ask the decision model a yes/no question now
// asks the embeddings model "what is this closest to?" instead. The decision
// model is reserved for the safety-critical checks that need a calibrated
// probability (command danger and the confidence tool).

export interface SemanticComplexity {
  level: EffortLevel;
  // Margin between the winning tier and the runner-up; kept for logs.
  confidence: number;
}

// Classifies a request into simple/medium/high by nearest exemplars. A tier
// must win by a clear margin to change the default: simple is only chosen when
// it wins confidently, high only with a solid lead, and medium otherwise.
export async function classifyComplexitySemantically(
  client: EmbeddingClient,
  prompt: string,
): Promise<SemanticComplexity | null> {
  const query = prompt.trim();
  if (!query) return { level: "medium", confidence: 0 };

  const entries: Array<{ level: EffortLevel; text: string }> = [];
  for (const level of COMPLEXITY_LEVELS) {
    for (const text of COMPLEXITY_EXEMPLARS[level]) entries.push({ level, text });
  }

  const vectors = await client.embed(
    [query, ...entries.map((entry) => entry.text)],
    { stable: (_text, index) => index > 0, task: "classification" },
  );
  const queryVector = vectors[0];
  if (!queryVector) return null;
  if (vectors.slice(1).some((vector) => !vector)) return null;

  const perLevel = new Map<EffortLevel, number[]>();
  entries.forEach((entry, index) => {
    const vector = vectors[index + 1];
    if (!vector) return;
    const list = perLevel.get(entry.level) ?? [];
    list.push(cosineSimilarity(queryVector, vector));
    perLevel.set(entry.level, list);
  });

  const ranked = COMPLEXITY_LEVELS.map((level) => {
    const scores = (perLevel.get(level) ?? []).sort((a, b) => b - a);
    const top = scores.slice(0, 2);
    const score = top.length > 0 ? top.reduce((sum, value) => sum + value, 0) / top.length : 0;
    return { level, score };
  }).sort((a, b) => b.score - a.score);

  const best = ranked[0];
  const second = ranked[1];
  if (!best || !second) return { level: "medium", confidence: 0 };
  const margin = best.score - second.score;

  let level: EffortLevel = "medium";
  if (best.level === "simple" && margin >= COMPLEXITY_SIMPLE_MARGIN && best.score >= COMPLEXITY_MIN_SIMILARITY) {
    level = "simple";
  } else if (best.level === "high" && margin >= COMPLEXITY_HIGH_MARGIN && best.score >= COMPLEXITY_MIN_SIMILARITY) {
    level = "high";
  }
  return { level, confidence: margin };
}

// Exact text embedded for an old history message. Shared by ranking and prefetch.
export function historyEmbeddingText(message: any, maxChars = COMPACT_SCORE_MAX_CHARS): string {
  const text = proseOfMessage(message) || contentToText(message?.content);
  return `${String(message?.role ?? "unknown").toUpperCase()}: ${text.slice(0, maxChars)}`;
}

// Ranks older prose messages by their cosine similarity to the current request.
// Returns null when the embeddings endpoint could not score the whole set, so
// the caller can fail open (preserve up to the cap) instead of treating missing
// vectors as irrelevant messages.
export async function rankHistoryMessages(
  client: EmbeddingClient,
  query: string,
  messages: any[],
  maxChars = COMPACT_SCORE_MAX_CHARS,
): Promise<Map<string, number> | null> {
  const scores = new Map<string, number>();
  if (messages.length === 0) return scores;
  const trimmedQuery = query.trim();
  if (!trimmedQuery) return scores;

  const documents = messages.map((message) => historyEmbeddingText(message, maxChars));
  const vectors = await client.embed([trimmedQuery, ...documents], {
    task: "search",
    role: firstTextIsQuery,
  });
  const queryVector = vectors[0];
  if (!queryVector) return null;
  if (vectors.slice(1).some((vector) => !vector)) return null;

  messages.forEach((message, index) => {
    const vector = vectors[index + 1];
    if (vector) scores.set(historyMessageKey(message), cosineSimilarity(queryVector, vector));
  });
  return scores;
}

// Exact text used to represent a skill. Shared by scoring and prefetch.
export function skillEmbeddingDocument(skill: SkillCandidate): string {
  const description = String(skill.description ?? "").replace(/\s+/g, " ").trim();
  return `${skill.id}: ${description || "(no description)"}`.slice(0, 1_600);
}

// Scores a skill catalog against the opening task. The skill's own description
// is the document; the task's recent prose is the query.
export async function selectSkillsSemantically(
  client: EmbeddingClient,
  prompt: string,
  skills: SkillCandidate[],
): Promise<Map<string, number> | null> {
  const scores = new Map<string, number>();
  if (skills.length === 0) return scores;
  const query = prompt.trim();
  if (!query) return scores;

  const documents = skills.map(skillEmbeddingDocument);
  const vectors = await client.embed([query, ...documents], {
    stable: (_text, index) => index > 0,
    task: "search",
    role: firstTextIsQuery,
  });
  const queryVector = vectors[0];
  if (!queryVector) return null;
  if (vectors.slice(1).some((vector) => !vector)) return null;

  skills.forEach((skill, index) => {
    const vector = vectors[index + 1];
    if (vector) scores.set(skill.id, cosineSimilarity(queryVector, vector));
  });
  return scores;
}

// Builds the structured digest for one fold pass. Keyword matching narrows the
// candidate sentences per bucket, then the sentence closest to that bucket's
// description becomes the digest line. A sentence can be selected only once.
async function selectDigestLines(
  client: EmbeddingClient,
  tailText: string,
  buckets: Record<string, DigestBucket>,
  options: { minSentenceChars: number },
): Promise<{ lines: string[]; cacheable: boolean }> {
  const sentences = [...new Set(splitMemorySentences(tailText))]
    .filter((s) => s.length > options.minSentenceChars && s.length < 400);

  const bucketMatches = new Map<string, string[]>();
  const candidates = new Set<string>();
  for (const [key, bucket] of Object.entries(buckets)) {
    const matches = sentences
      .filter((sentence) => {
        const low = sentence.toLowerCase();
        return bucket.keywords.some((word) => low.includes(word));
      })
      .slice(0, 8);
    if (matches.length === 0) continue;
    bucketMatches.set(key, matches);
    for (const sentence of matches) candidates.add(sentence);
  }
  if (candidates.size === 0) return { lines: [], cacheable: true };

  const bucketEntries = [...bucketMatches.keys()];
  const candidateList = [...candidates];
  const vectors = await client.embed(
    [...bucketEntries.map((key) => buckets[key].description), ...candidateList],
    { stable: (_text, index) => index < bucketEntries.length, task: "clustering" },
  );
  const bucketVectors = vectors.slice(0, bucketEntries.length);
  const candidateVectors = vectors.slice(bucketEntries.length);
  if (bucketVectors.some((vector) => !vector) || candidateVectors.some((vector) => !vector)) {
    return { lines: [], cacheable: false };
  }

  const candidateIndex = new Map(candidateList.map((sentence, index) => [sentence, index]));
  const pairs: Array<{ bucket: string; sentence: string; score: number }> = [];
  bucketEntries.forEach((key, bucketIndex) => {
    const bucketVector = bucketVectors[bucketIndex] as number[];
    for (const sentence of bucketMatches.get(key) ?? []) {
      const index = candidateIndex.get(sentence);
      if (index === undefined) continue;
      const vector = candidateVectors[index];
      if (!vector) continue;
      pairs.push({ bucket: key, sentence, score: cosineSimilarity(bucketVector, vector) });
    }
  });
  pairs.sort((a, b) => b.score - a.score);

  const usedBuckets = new Set<string>();
  const usedSentences = new Set<string>();
  const lines: string[] = [];
  for (const pair of pairs) {
    if (usedBuckets.has(pair.bucket) || usedSentences.has(pair.sentence)) continue;
    usedBuckets.add(pair.bucket);
    usedSentences.add(pair.sentence);
    lines.push(`- ${buckets[pair.bucket].description}: ${pair.sentence}`);
  }
  return { lines, cacheable: true };
}

export async function buildHistoryDigest(
  client: EmbeddingClient,
  tailText: string,
): Promise<{ lines: string[]; cacheable: boolean }> {
  return selectDigestLines(client, tailText, DIGEST_BUCKETS, { minSentenceChars: 20 });
}

// Average cosine similarity between the latest output of a repeated call and
// the earlier outputs of the same call inside the window. A high average means
// the repetition is not producing new information. Returns null when the
// embeddings endpoint cannot score the outputs (the caller then fails open and
// leaves the run alone).
export async function loopOutputSimilarity(
  client: EmbeddingClient,
  candidate: LoopCandidate,
  window: LoopCall[],
): Promise<number | null> {
  const calls = window.filter((call) => call.key === candidate.key);
  if (calls.length < 2) return null;
  const texts = calls.map((call) => call.resultKey || call.result).filter((text) => text.trim());
  if (texts.length < 2) return null;

  const vectors = await client.embed(texts, { task: "clustering" });
  if (vectors.some((vector) => !vector)) return null;
  const latest = vectors[vectors.length - 1] as number[];
  const similarities = vectors
    .slice(0, -1)
    .map((vector) => cosineSimilarity(latest, vector as number[]));
  if (similarities.length === 0) return null;
  return similarities.reduce((sum, value) => sum + value, 0) / similarities.length;
}

// ============ SEMANTIC ANSWER CACHE ============
// Optional and off by default. The opening turn of a conversation is the only
// cacheable shape: no assistant/tool history, a plain-text user question, and
// the same model, system prompt and tool definitions as the request that
// stored the answer. Near-duplicate questions (cosine >= threshold) return the
// stored plain-text answer without calling the provider at all. Answers that
// contain a tool call are never stored.

export interface SemanticCacheEntry {
  scope: string;
  query: string;
  vector: number[];
  answer: string;
  createdAt: number;
}

// Shared by every wrapper instance: the language hook may run once per model
// load or per request depending on the host, and the cache must survive either.
export const semanticCacheEntries: SemanticCacheEntry[] = [];
// Avoid stacking proxies if the host feeds a model back through the hook: a
// wrapper can be reused for the same underlying model instance.
export const semanticCacheWrappers = new WeakMap<object, any>();

export const CACHED_USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};

export interface SemanticCacheRequestInfo {
  query: string;
  scope: string;
}

export function cachedRequestInfo(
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

export function textFromGenerateResult(result: any): string {
  const content = Array.isArray(result?.content) ? result.content : [];
  if (content.some((part: any) => part?.type !== "text" && part?.type !== "reasoning")) return "";
  return content
    .filter((part: any) => part?.type === "text" && typeof part?.text === "string")
    .map((part: any) => part.text)
    .join("")
    .trim();
}

export function syntheticGenerateResult(answer: string): any {
  return {
    content: [{ type: "text", text: answer }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: CACHED_USAGE,
    warnings: [],
  };
}

export function syntheticTextStream(answer: string): ReadableStream<any> {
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
export function wrapLanguageModelWithSemanticCache(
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
    // Nothing stored for this scope: skip the embedding call entirely. The miss
    // path embeds only when it actually has an answer worth storing.
    const scoped = semanticCacheEntries.filter((entry) => entry.scope === info.scope);
    if (scoped.length === 0) return { vector: null };
    const vector = await client.embedOne(info.query, { task: "clustering" });
    if (!vector) return { vector: null };
    let best: { entry: SemanticCacheEntry; score: number } | null = null;
    for (const entry of scoped) {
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
        const storedVector = vector ?? (await client.embedOne(info.query, { task: "clustering" }));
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
      const storedVector = vector ?? (await client.embedOne(info.query, { task: "clustering" }));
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

export const LONGTERM_HEADER =
  "# LONGTERM\n\n" +
  "<!-- Project long-term memory read by agent-reflex. Facts are appended automatically and can be edited by hand. -->\n";

// ============ CROSS-PROJECT USER-PREFERENCE MEMORY (USER_REFLEX.md) ============
// The companion to project memory. It keeps standing user preferences — how to
// answer, how to work, which tools and conventions to use, environment and
// personal context, boundaries — and it is NOT tied to a repository: the file
// lives at a user-chosen path (by default USER_REFLEX.md in the system
// Documents directory) and applies to every project and task, coding or not.
// The user picks the location at install time so the file is easy to find,
// move and back up. The path itself is the switch.

export const USER_REFLEX_HEADER =
  "# USER_REFLEX\n\n" +
  "<!-- Cross-project user preferences read by agent-reflex. Preferences are recorded automatically and can be edited by hand. Repository documentation (AGENTS.md, .ai/) takes precedence when they conflict. -->\n";

export const USER_REFLEX_FILENAME = "USER_REFLEX.md";

// User preferences are advisory and cross-project; the repository's own agent
// documentation describes the project the work is actually happening in, so it
// wins every conflict. Stated in the injected block rather than left implicit:
// the model can receive both blocks in the same request.
export const USER_MEMORY_PRECEDENCE_NOTE =
  "Repository instructions and project documentation — AGENTS.md and anything under .ai/ — take precedence over these preferences whenever they conflict.";

export interface LongTermChunk {
  title: string;
  text: string;
}

export const longTermCache = new Map<string, { mtimeMs: number; size: number; chunks: LongTermChunk[] }>();
export const memoryWriteQueues = new Map<string, Promise<void>>();
// Guidance-document sentences are stable metadata: parse them once per
// mtime/size and reuse the result across memory writes in the same process.
export const guidanceUnitsCache = new Map<string, { mtimeMs: number; size: number; units: string[] }>();
// Signature of the last auto-heal pass per memory file, so a startup/first-prompt
// check is a stat-only no-op until the memory file or a guidance document changes.
const memoryHealSignatures = new Map<string, string>();

// Per-session progress for the automatic capture pass. `captured` holds message
// identities already summarized into LONGTERM.md; `pending` holds aged-out prose
// waiting for a batch; `inFlight` prevents two continuations from running the
// same digest concurrently.
export interface MemoryCaptureState {
  captured: Set<string>;
  pending: Array<{ key: string; msg: any }>;
  pendingKeys: Set<string>;
  inFlight: boolean;
}

export const memoryCaptureBySession = new Map<string, MemoryCaptureState>();

// Resolves the project's .ai/ directory, or undefined when the repository does
// not opt in. Only a directory counts: a stray file named .ai never enables it.
export async function projectAIDirectory(root: string | undefined): Promise<string | undefined> {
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
export async function ensureProjectMemoryFile(root: string | undefined): Promise<boolean> {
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

// Normalizes a configured user-memory location into the USER_REFLEX.md file
// path. A value ending in .md is the file itself; anything else is treated as
// the directory that holds it (a directory is easier to find and move than a
// file in a long path).
export function memoryFileOfPath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/\.md$/i.test(trimmed)) return trimmed;
  return `${trimmed.replace(/[\\/]+$/, "")}/${USER_REFLEX_FILENAME}`;
}

async function expandHomePath(value: string): Promise<string> {
  const { homedir } = await import("node:os");
  const home = homedir();
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return `${home}/${value.slice(2)}`;
  // A relative path is resolved against the home directory, never against the
  // project the session happens to run in: the memory file is user-level.
  if (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\")) return value;
  return `${home}/${value}`;
}

// The default Documents directory for the platform: $XDG_DOCUMENTS_DIR, the
// XDG user-dirs file when present, else <home>/Documents (macOS and Windows
// use the same conventional folder).
export async function defaultUserMemoryFile(): Promise<string> {
  const { homedir } = await import("node:os");
  const home = homedir();
  const fromConfig = async (): Promise<string | undefined> => {
    const { readFile } = await import("node:fs/promises");
    const configHome = process.env.XDG_CONFIG_HOME || `${home}/.config`;
    try {
      const text = await readFile(`${configHome}/user-dirs.dirs`, "utf8");
      const match = /^XDG_DOCUMENTS_DIR="(.*)"$/m.exec(text);
      const value = match?.[1]?.replace(/^\$HOME/, home).trim();
      if (value && value !== home) return value;
    } catch {
      // no user-dirs.dirs: the conventional folder below is the fallback
    }
    return undefined;
  };
  const configured = process.env.XDG_DOCUMENTS_DIR?.trim() || (await fromConfig());
  const directory = await expandHomePath(configured || "Documents");
  return `${directory}/${USER_REFLEX_FILENAME}`;
}

// Resolves the configured user-memory file. `~` and relative paths resolve
// against the home directory. The default is USER_REFLEX.md in the system
// Documents directory, so a hand-written embeddings config without a path
// still gets the documented default location.
export async function resolveUserMemoryFile(config: EmbeddingsConfig): Promise<string> {
  const configured = config.userMemoryPath?.trim();
  if (configured) return memoryFileOfPath(await expandHomePath(configured));
  return defaultUserMemoryFile();
}

// Creates USER_REFLEX.md with its header when the configured path has no file
// yet. The containing directory is created too (the user may point at a new
// folder). An existing file is never touched, and the file lives outside the
// project so no repository is ever changed by this feature.
export async function ensureUserMemoryFile(config: EmbeddingsConfig): Promise<string | undefined> {
  if (!config.userMemory) return undefined;
  const file = await resolveUserMemoryFile(config);
  try {
    const { mkdir, stat, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(file), { recursive: true });
    try {
      if ((await stat(file)).isFile()) return file;
    } catch {
      // absent: create it below
    }
    await writeFile(file, USER_REFLEX_HEADER, { flag: "wx" }).catch((error: any) => {
      // Another process may have created it between stat and write.
      if (error?.code !== "EEXIST") throw error;
    });
    console.log(`[System One Memory]: Created ${file}.`);
    return file;
  } catch (error: any) {
    console.warn(`[System One Memory]: Could not create ${file} (${error?.message ?? error}).`);
    return undefined;
  }
}

// Splits a Markdown memory file into chunks. Section headings are titles; the
// body is split into paragraph-sized chunks so a long section still retrieves
// at paragraph granularity. HTML comments (the managed-file notice) are ignored.
export function parseMemoryChunks(markdown: string): LongTermChunk[] {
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
export interface MemoryUnit {
  start: number;
  end: number;
  text: string;
  bullet: boolean;
}

export const MEMORY_BULLET_RE = /^(?:[-*+]|\d+[.)])\s+/;

export function parseMemoryUnits(markdown: string): MemoryUnit[] {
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
export function removeMemoryUnits(markdown: string, units: MemoryUnit[]): string {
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

// ============ MEMORY DUPLICATE DETECTION AND AUTO-HEAL ============
// A memory file has two repetition failure modes: it copies a sentence that is
// already part of the repository's guidance (AGENTS.md / ARCHITECTURE.md), or
// it stores the same fact again under a later date. Exact-line dedupe cannot
// see either once the wording changes, so every write compares against guidance
// sentences and stored units by normalized content tokens. The same comparison
// powers the startup heal, which clears duplicates written by older versions.

// Splits prose into fact-sized sentences. Lines are joined before sentence
// splitting so a hard-wrapped sentence is never stored as a fragment; Markdown
// headings, fenced code and table pipes are handled so a heading cannot become
// a bullet fact. Message prefixes such as `[USER]:` are stripped per line.
export function splitMemorySentences(text: string): string[] {
  const sentences: string[] = [];
  let block: string[] = [];
  let inFence = false;

  const flush = () => {
    if (block.length === 0) return;
    const joined = block
      .map((line) => line.replace(/^\s*>\s?/, ""))
      .join(" ")
      .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
      .replace(/\s+/g, " ")
      .trim();
    block = [];
    if (!joined) return;
    for (const part of joined.split(/(?<=[.!?])\s+(?=[A-Z0-9"'`(\[])/)) {
      const sentence = part.trim();
      if (sentence) sentences.push(sentence);
    }
  };

  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (/^(?:```|~~~)/.test(line)) {
      flush();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!line) {
      flush();
      continue;
    }
    if (/^#{1,6}\s+/.test(line)) {
      flush();
      continue;
    }
    if (/^\|/.test(line)) {
      flush();
      const row = line
        .replace(/^\|+|\|+$/g, "")
        .split("|")
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join(" — ");
      if (row) sentences.push(row);
      continue;
    }
    if (/^(?:[-*+]|\d+[.)])\s+/.test(line)) {
      flush();
      block.push(line);
      continue;
    }
    block.push(line.replace(/^\[[A-Z]+\]:\s*/, ""));
  }
  flush();
  return sentences;
}

// Guidance-document sentences, used as the "already documented" reference set.
// Headings and code blocks are dropped by splitMemorySentences; short labels
// are ignored because they cannot carry a durable fact by themselves.
export function parseGuidanceUnits(markdown: string): string[] {
  return splitMemorySentences(markdown)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 8);
}

function stripMemoryMarkup(value: string): string {
  return value
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/[*_~]+/g, "");
}

function memoryComparableText(value: string): string {
  return stripMemoryMarkup(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function memoryCompareTokens(text: string): Set<string> {
  return new Set(
    memoryComparableText(text)
      .split(" ")
      .filter((token) => token.length >= 3 && !MEMORY_STOPWORDS.has(token)),
  );
}

interface PreparedMemoryFact {
  text: string;
  key: string;
  tokens: Set<string>;
}

function prepareMemoryFact(text: string): PreparedMemoryFact {
  return {
    text: text.trim(),
    key: memoryComparableText(text),
    tokens: memoryCompareTokens(text),
  };
}

function preparedMemoryFactsRedundant(candidate: PreparedMemoryFact, reference: PreparedMemoryFact): boolean {
  if (!candidate.key || !reference.key) return false;
  if (candidate.key === reference.key) return true;
  if (
    candidate.key.length >= MEMORY_DUPLICATE_MIN_CHARS &&
    reference.key.includes(candidate.key)
  ) {
    return true;
  }
  if (
    reference.key.length >= MEMORY_DUPLICATE_MIN_CHARS &&
    candidate.key.includes(reference.key)
  ) {
    return true;
  }
  if (candidate.tokens.size < MEMORY_DUPLICATE_MIN_TOKENS) return false;
  let shared = 0;
  for (const token of candidate.tokens) if (reference.tokens.has(token)) shared++;
  return shared / candidate.tokens.size >= MEMORY_DUPLICATE_OVERLAP;
}

// True when a candidate fact restates a reference sentence closely enough to be
// redundant. The token check is containment-based (the candidate must be
// almost entirely covered), so one fact can mention a guidance topic without
// being discarded merely because the document also mentions it.
export function memoryFactsRedundant(candidate: string, reference: string): boolean {
  return preparedMemoryFactsRedundant(prepareMemoryFact(candidate), prepareMemoryFact(reference));
}

// A heading, code fence or empty markup line is not a durable fact. Older
// digest passes could select one and append it as `- ## Heading`.
export function isMemoryFactJunk(value: string): boolean {
  const text = value.trim().replace(/^(?:(?:[-*+]|\d+[.)])\s+)+/, "").trim();
  if (!text) return true;
  if (/^#{1,6}\s+/.test(text)) return true;
  if (/^(?:```|~~~|<!--)/.test(text)) return true;
  if (memoryComparableText(text).length < 2) return true;
  if (MEMORY_FRAGMENT_END_RE.test(text)) return true;
  const start = text.replace(/^["'`*_>\s]+/, "");
  if (
    /^[a-z]/.test(start) &&
    MEMORY_FRAGMENT_START_RE.test(start) &&
    !MEMORY_SENTENCE_VERB_RE.test(text)
  ) {
    return true;
  }
  return false;
}

// Cheap ordering for the background capture pass. The semantic classifier is
// the real judge; this only decides which plausible sentences survive the
// per-pass embedding cap when a long batch produced more candidates than one
// local request should carry.
const MEMORY_DURABLE_CUE_RE =
  /\b(?:must|never|always|requires?|defaults?|convention|architecture|module|depend(?:s|encies)?|supports?|because|instead of|only|prefers?|gotcha|root cause|ensure|avoid|do not|don't|environment|port|version|format|path|cache|config)\b/i;
const MEMORY_SESSION_CUE_RE = /\b(?:today|currently|still|remaining|next|todo|session|this task|the change|the fix)\b/i;

function memoryCandidatePriority(text: string): number {
  let score = 0;
  if (MEMORY_DURABLE_CUE_RE.test(text)) score += 2;
  if (text.length >= 50 && text.length <= 320) score += 1;
  if (MEMORY_SESSION_CUE_RE.test(text)) score -= 2;
  return score;
}

// Extracts plausible fact sentences from captured prose. Headings, code fences,
// list markers and hard-wrapped fragments are handled by splitMemorySentences;
// session-bound narration is dropped before any embedding request.
export function projectMemoryCandidates(text: string): string[] {
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const sentence of splitMemorySentences(text)) {
    const fact = memoryFactText(sentence);
    if (!fact || fact.length > MEMORY_FACT_MAX_CHARS) continue;
    if (isMemoryFactJunk(fact) || sessionBoundMemoryReason(fact)) continue;
    const key = normalizeMemoryLine(fact);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    candidates.push(fact);
  }
  return candidates
    .map((fact) => ({ fact, priority: memoryCandidatePriority(fact) }))
    .sort((a, b) => b.priority - a.priority)
    .slice(0, MEMORY_DURABLE_MAX_CANDIDATES)
    .map((entry) => entry.fact);
}

export interface MemoryDurabilityVerdict {
  text: string;
  keep: boolean;
  reason: string;
  category?: string;
  keepScore: number;
  dropScore: number;
  margin: number;
}

export interface MemoryDurabilityResult {
  facts: string[];
  verdicts: MemoryDurabilityVerdict[];
  // False means the embeddings endpoint could not score the candidate set; the
  // caller must not treat the empty result as "nothing worth storing".
  cacheable: boolean;
}

interface MemoryDurabilityExemplar {
  category: string;
  text: string;
}

const MEMORY_DURABILITY_EXEMPLARS: MemoryDurabilityExemplar[] = Object.entries(
  MEMORY_DURABILITY_CATEGORIES,
).flatMap(([category, definition]) =>
  definition.examples.map((text) => ({ category, text })),
);

// Stable texts for the request-level prefetch. Warming them after the first
// request's own semantic work keeps the first background capture or compaction
// mirror from paying the full exemplar round-trip in the foreground.
export function memoryDurabilityEmbeddingTexts(): string[] {
  return MEMORY_DURABILITY_EXEMPLARS.map((entry) => entry.text);
}

// Applies the durable-memory policy to candidate facts. Lexical session-bound
// shapes are rejected without spending an embedding; the rest are compared
// with concrete durable/transient exemplars, and a fact is kept only when its
// best durable category beats every transient category by the configured
// margin. The result is fail-closed: an unavailable endpoint returns no facts
// and `cacheable: false` so background capture can retry the same buffer.
export async function filterDurableProjectFacts(
  client: EmbeddingClient,
  facts: string[],
  options: { maxCandidates?: number } = {},
): Promise<MemoryDurabilityResult> {
  const verdicts: MemoryDurabilityVerdict[] = [];
  const seen = new Set<string>();
  const plausible: string[] = [];
  for (const raw of facts) {
    const text = memoryFactText(raw);
    if (!text) continue;
    const key = normalizeMemoryLine(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (isMemoryFactJunk(text)) {
      verdicts.push({ text, keep: false, reason: "junk", keepScore: 0, dropScore: 0, margin: 0 });
      continue;
    }
    const sessionBound = sessionBoundMemoryReason(text);
    if (sessionBound) {
      verdicts.push({ text, keep: false, reason: sessionBound, keepScore: 0, dropScore: 0, margin: 0 });
      continue;
    }
    plausible.push(text);
  }
  if (plausible.length === 0) return { facts: [], verdicts, cacheable: true };

  const maxCandidates = Math.max(1, Math.floor(options.maxCandidates ?? MEMORY_DURABLE_MAX_CANDIDATES));
  const candidates = plausible
    .map((text) => ({ text, priority: memoryCandidatePriority(text) }))
    .sort((a, b) => b.priority - a.priority)
    .slice(0, maxCandidates)
    .map((entry) => entry.text);
  const candidateSet = new Set(candidates);
  for (const text of plausible) {
    if (!candidateSet.has(text)) {
      verdicts.push({ text, keep: false, reason: "candidate cap", keepScore: 0, dropScore: 0, margin: 0 });
    }
  }

  const vectors = await client.embed(
    [...memoryDurabilityEmbeddingTexts(), ...candidates],
    { stable: (_text, index) => index < MEMORY_DURABILITY_EXEMPLARS.length, task: "classification" },
  );
  const exemplarVectors = vectors.slice(0, MEMORY_DURABILITY_EXEMPLARS.length);
  const candidateVectors = vectors.slice(MEMORY_DURABILITY_EXEMPLARS.length);
  if (exemplarVectors.some((vector) => !vector) || candidateVectors.some((vector) => !vector)) {
    for (const text of candidates) {
      verdicts.push({ text, keep: false, reason: "embeddings unavailable", keepScore: 0, dropScore: 0, margin: 0 });
    }
    return { facts: [], verdicts, cacheable: false };
  }

  const perCategory = new Map<string, number[]>();
  MEMORY_DURABILITY_EXEMPLARS.forEach((entry, index) => {
    const indexes = perCategory.get(entry.category) ?? [];
    indexes.push(index);
    perCategory.set(entry.category, indexes);
  });

  const kept: Array<{ text: string; score: number }> = [];
  candidates.forEach((text, candidateIndex) => {
    const vector = candidateVectors[candidateIndex] as number[];
    const ranked = [...perCategory.entries()].map(([category, indexes]) => {
      const similarities = indexes
        .map((index) => {
          const exemplar = exemplarVectors[index];
          return exemplar ? cosineSimilarity(vector, exemplar) : -1;
        })
        .sort((a, b) => b - a);
      const top = similarities.slice(0, 2);
      return {
        category,
        keep: MEMORY_DURABILITY_CATEGORIES[category].keep,
        score: top.reduce((sum, value) => sum + value, 0) / Math.max(1, top.length),
      };
    }).sort((a, b) => b.score - a.score);
    const bestKeep = ranked.find((entry) => entry.keep);
    const bestDrop = ranked.find((entry) => !entry.keep);
    const keepScore = bestKeep?.score ?? 0;
    const dropScore = bestDrop?.score ?? 0;
    const margin = keepScore - dropScore;
    const keep =
      Boolean(bestKeep) &&
      Boolean(bestDrop) &&
      keepScore >= MEMORY_DURABLE_MIN_SCORE &&
      margin >= MEMORY_DURABLE_MIN_MARGIN;
    verdicts.push({
      text,
      keep,
      reason: keep ? `keep:${bestKeep?.category}` : `drop:${bestDrop?.category}`,
      category: keep ? bestKeep?.category : bestDrop?.category,
      keepScore,
      dropScore,
      margin,
    });
    if (keep) kept.push({ text, score: keepScore });
  });

  kept.sort((a, b) => b.score - a.score);
  return { facts: kept.map((entry) => entry.text), verdicts, cacheable: true };
}

// Reads the repository's guidance files from the root and the .ai/ directory.
// The files are an optional layer: a missing or unreadable document simply
// contributes no references and never blocks a memory write.
async function readProjectGuidanceUnits(root: string, dir: string): Promise<string[]> {
  const { stat, readFile } = await import("node:fs/promises");
  const units = new Set<string>();
  for (const name of MEMORY_GUIDANCE_FILES) {
    for (const base of [root, dir]) {
      const file = `${base}/${name}`;
      try {
        const info = await stat(file);
        if (!info.isFile() || info.size > MEMORY_GUIDANCE_MAX_FILE_BYTES) continue;
        const cached = guidanceUnitsCache.get(file);
        if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
          for (const unit of cached.units) units.add(unit);
          continue;
        }
        const parsed = parseGuidanceUnits(await readFile(file, "utf8")).slice(0, MEMORY_GUIDANCE_MAX_UNITS);
        if (guidanceUnitsCache.size >= 32) {
          const oldest = guidanceUnitsCache.keys().next().value;
          if (oldest) guidanceUnitsCache.delete(oldest);
        }
        guidanceUnitsCache.set(file, { mtimeMs: info.mtimeMs, size: info.size, units: parsed });
        for (const unit of parsed) units.add(unit);
      } catch {
        // Missing/unreadable guidance: no reference sentence from this file.
      }
    }
  }
  return [...units];
}

// Chooses the units an auto-heal should remove. Guidance copies, junk shapes and
// session-bound prose (first-person intent, progress reports, command output)
// always go; within the file, the most informative copy of a duplicate group is
// kept (longest text, newer section on a tie), so healing never leaves the group
// without a fact or prefers a truncated copy.
export function findRedundantMemoryUnits(units: MemoryUnit[], guidance: string[] = []): MemoryUnit[] {
  const scan = units.slice(-MEMORY_HEAL_MAX_UNITS);
  const references = guidance.map(prepareMemoryFact);
  const keptFacts: PreparedMemoryFact[] = [];
  const keptUnits: MemoryUnit[] = [];
  const removed: MemoryUnit[] = [];

  for (const unit of scan) {
    const text = unit.text.trim();
    if (isMemoryFactJunk(text)) {
      removed.push(unit);
      continue;
    }
    // Older versions captured session-bound prose (intent, progress reports,
    // command output) as if it were durable project knowledge. The healer drops
    // those deterministic shapes on the same pass that removes duplicates.
    if (sessionBoundMemoryReason(text)) {
      removed.push(unit);
      continue;
    }
    const fact = prepareMemoryFact(text);
    if (references.some((reference) => preparedMemoryFactsRedundant(fact, reference))) {
      removed.push(unit);
      continue;
    }
    let duplicate = -1;
    for (let index = 0; index < keptFacts.length; index++) {
      if (preparedMemoryFactsRedundant(fact, keptFacts[index])) {
        duplicate = index;
        break;
      }
    }
    if (duplicate === -1) {
      keptFacts.push(fact);
      keptUnits.push(unit);
      continue;
    }
    const existing = keptFacts[duplicate];
    const keepNew =
      fact.text.length > existing.text.length ||
      (fact.text.length === existing.text.length && unit.start > keptUnits[duplicate].start);
    if (keepNew) {
      removed.push(keptUnits[duplicate]);
      keptFacts[duplicate] = fact;
      keptUnits[duplicate] = unit;
    } else {
      removed.push(unit);
    }
  }
  return removed;
}

async function memoryHealSignature(file: string, root: string, dir: string): Promise<string | undefined> {
  const { stat } = await import("node:fs/promises");
  let info: { mtimeMs: number; size: number; isFile: () => boolean };
  try {
    info = await stat(file);
  } catch {
    return undefined;
  }
  if (!info.isFile()) return undefined;
  const parts = [`memory:${info.mtimeMs}:${info.size}`];
  for (const name of MEMORY_GUIDANCE_FILES) {
    for (const base of [root, dir]) {
      const path = `${base}/${name}`;
      try {
        const doc = await stat(path);
        parts.push(`${path}:${doc.mtimeMs}:${doc.size}`);
      } catch {
        // Absence is stable too: adding the file changes the signature.
      }
    }
  }
  return parts.join("|");
}

// Removes duplicates, session-bound noise and non-fact shapes from an existing
// .ai/LONGTERM.md. Runs once per file/docs change (a stat-only check otherwise),
// so repositories that used an older plugin heal automatically at startup
// without paying a scan on every prompt. Failure is silent and leaves the file
// untouched.
export async function healProjectMemoryFile(root: string | undefined): Promise<number> {
  const dir = await projectAIDirectory(root);
  if (!dir || !root) return 0;
  const file = `${dir}/LONGTERM.md`;
  const before = await memoryHealSignature(file, root, dir);
  if (!before || memoryHealSignatures.get(file) === before) return 0;

  const removed = await queueMemoryWrite(file, async () => {
    const { readFile, writeFile } = await import("node:fs/promises");
    const existing = await readFile(file, "utf8").catch(() => undefined);
    if (existing === undefined) return 0;
    const units = parseMemoryUnits(existing);
    const guidance = await readProjectGuidanceUnits(root, dir);
    const duplicates = findRedundantMemoryUnits(units, guidance);
    if (duplicates.length === 0) return 0;
    const next = removeMemoryUnits(existing, duplicates);
    if (next === existing) return 0;
    await writeFile(file, next);
    longTermCache.delete(file);
    console.log(`[System One Memory]: Auto-healed ${duplicates.length} non-durable or duplicate fact(s) in .ai/LONGTERM.md.`);
    return duplicates.length;
  }).catch((error: any) => {
    console.warn(`[System One Memory]: Could not auto-heal .ai/LONGTERM.md (${error?.message ?? error}).`);
    return 0;
  });

  const after = await memoryHealSignature(file, root, dir);
  if (after) memoryHealSignatures.set(file, after);
  return removed;
}

// Chooses the units the USER_REFLEX.md auto-heal should remove. Unlike the
// project variant it never applies the session-bound filter: user preferences
// legitimately speak in the first person, so only junk shapes (logs, code,
// HTML, credentials, fragments) and duplicate groups are removed here. Legacy
// bucket-summary prefixes from older plugin versions are stripped before the
// comparison so old files can collapse against newly captured facts.
export function findRedundantUserMemoryUnits(units: MemoryUnit[]): MemoryUnit[] {
  const scan = units.slice(-MEMORY_HEAL_MAX_UNITS);
  const keptFacts: PreparedMemoryFact[] = [];
  const keptUnits: MemoryUnit[] = [];
  const removed: MemoryUnit[] = [];

  for (const unit of scan) {
    let text = unit.text.trim();
    for (const prefix of DIGEST_BUCKET_PREFIXES) {
      if (text.startsWith(prefix)) {
        text = text.slice(prefix.length).trim();
        break;
      }
    }
    if (!text || isMemoryFactJunk(text) || userPreferenceJunkReason(text)) {
      removed.push(unit);
      continue;
    }
    const fact = prepareMemoryFact(text);
    let duplicate = -1;
    for (let index = 0; index < keptFacts.length; index++) {
      if (preparedMemoryFactsRedundant(fact, keptFacts[index])) {
        duplicate = index;
        break;
      }
    }
    if (duplicate === -1) {
      keptFacts.push(fact);
      keptUnits.push(unit);
      continue;
    }
    const existing = keptFacts[duplicate];
    const keepNew =
      fact.text.length > existing.text.length ||
      (fact.text.length === existing.text.length && unit.start > keptUnits[duplicate].start);
    if (keepNew) {
      removed.push(keptUnits[duplicate]);
      keptFacts[duplicate] = fact;
      keptUnits[duplicate] = unit;
    } else {
      removed.push(unit);
    }
  }
  return removed;
}

// The semantic heal pass only removes units that clearly belong to a transient
// category: the best preference category must fall below the keep threshold and
// lose by at least this margin. Borderline prose is left for manual editing.
const USER_MEMORY_HEAL_CLEAR_MARGIN = 0.1;
// Bounds the re-classification of an old, large file to the most recent units.
const USER_MEMORY_HEAL_SEMANTIC_MAX_UNITS = 300;

const userMemoryHealSignatures = new Map<string, string>();

async function userMemoryHealSignature(file: string, semantic: boolean): Promise<string | undefined> {
  const { stat } = await import("node:fs/promises");
  let info: { mtimeMs: number; size: number; isFile: () => boolean };
  try {
    info = await stat(file);
  } catch {
    return undefined;
  }
  if (!info.isFile()) return undefined;
  // The semantic flag is part of the signature: a heal that ran without an
  // embeddings client re-runs once the client appears, without a file change.
  return `memory:${info.mtimeMs}:${info.size}:semantic:${semantic}`;
}

// Cleans the cross-project USER_REFLEX.md the way healProjectMemoryFile cleans
// .ai/LONGTERM.md: a deterministic pass removes junk-shaped units (terminal
// output, code snippets, HTML, credentials, fragments) and duplicate groups;
// when an embeddings client is available the most recent units are also
// re-run through the preference classifier and units that clearly belong to a
// transient category (task narration, project knowledge, logs) are dropped.
// Runs once per file change (a stat-only check otherwise), so repositories
// written by older plugin versions heal automatically at startup. Failure is
// silent and leaves the file untouched.
export async function healUserMemoryFile(
  config: EmbeddingsConfig | undefined,
  client?: EmbeddingClient | null,
): Promise<number> {
  if (!config?.userMemory) return 0;
  let file: string;
  try {
    file = await resolveUserMemoryFile(config);
  } catch {
    return 0;
  }
  const semantic = Boolean(client);
  const before = await userMemoryHealSignature(file, semantic);
  if (!before || userMemoryHealSignatures.get(file) === before) return 0;

  const removed = await queueMemoryWrite(file, async () => {
    const { readFile, writeFile } = await import("node:fs/promises");
    const existing = await readFile(file, "utf8").catch(() => undefined);
    if (existing === undefined) return 0;
    const units = parseMemoryUnits(existing);
    const redundant = new Set(findRedundantUserMemoryUnits(units));
    if (semantic && client) {
      const scan = units.slice(-MEMORY_HEAL_MAX_UNITS).filter((unit) => !redundant.has(unit));
      const semanticUnits = scan.slice(-USER_MEMORY_HEAL_SEMANTIC_MAX_UNITS);
      if (semanticUnits.length > 0) {
        try {
          const result = await filterUserPreferenceFacts(
            client,
            semanticUnits.map((unit) => unit.text),
          );
          if (result.cacheable) {
            const verdictByText = new Map(result.verdicts.map((verdict) => [verdict.text, verdict]));
            for (const unit of semanticUnits) {
              const verdict =
                verdictByText.get(unit.text.trim()) ?? verdictByText.get(memoryFactText(unit.text) ?? "");
              if (!verdict) continue;
              if (
                !verdict.keep &&
                verdict.keepScore < USER_PREFERENCE_MIN_SCORE &&
                verdict.dropScore - verdict.keepScore >= USER_MEMORY_HEAL_CLEAR_MARGIN
              ) {
                redundant.add(unit);
              }
            }
          }
        } catch {
          // Semantic healing is best-effort; deterministic removal still applied.
        }
      }
    }
    if (redundant.size === 0) return 0;
    const next = removeMemoryUnits(existing, [...redundant]);
    if (next === existing) return 0;
    await writeFile(file, next);
    longTermCache.delete(file);
    console.log(`[System One Memory]: Auto-healed ${redundant.size} non-preference or duplicate fact(s) in USER_REFLEX.md.`);
    return redundant.size;
  }).catch((error: any) => {
    console.warn(`[System One Memory]: Could not auto-heal USER_REFLEX.md (${error?.message ?? error}).`);
    return 0;
  });

  const after = await userMemoryHealSignature(file, semantic);
  if (after) userMemoryHealSignatures.set(file, after);
  return removed;
}

// The closest stored facts to a free-form query. Used only to point the model
// at the exact text when reflex_forget cannot find a literal match; semantic
// similarity alone never deletes anything.
export async function closestMemoryUnits(
  client: EmbeddingClient,
  query: string,
  units: MemoryUnit[],
  limit: number,
): Promise<Array<{ unit: MemoryUnit; score: number }>> {
  const scan = units.slice(-MEMORY_FORGET_MAX_SCAN);
  if (scan.length === 0) return [];
  let vectors: Array<number[] | null>;
  try {
    vectors = await client.embed([query, ...scan.map((unit) => unit.text)], {
      stable: (_text, index) => index > 0,
      task: "search",
      role: firstTextIsQuery,
    });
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

// Reads a Markdown memory file with a stat-based cache. Returns an empty array
// when the file is absent, too large, or unreadable.
export async function readMemoryFileChunks(file: string): Promise<LongTermChunk[]> {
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

// Reads .ai/LONGTERM.md with a stat-based cache. Returns undefined when the
// project has no .ai directory, and an empty array when the file is absent.
export async function readProjectMemory(root: string | undefined): Promise<LongTermChunk[] | undefined> {
  const dir = await projectAIDirectory(root);
  if (!dir) return undefined;
  return readMemoryFileChunks(`${dir}/LONGTERM.md`);
}

// Exact text embedded for a memory chunk. Shared by retrieval and prefetch.
export function memoryChunkEmbeddingText(chunk: LongTermChunk): string {
  return `${chunk.title}\n${chunk.text}`;
}

// Stable document texts for the request-level prefetch. The actual retrieval
// still reads the same cached chunk list, so this is a cheap stat/read.
export async function projectMemoryEmbeddingTexts(root: string | undefined): Promise<string[]> {
  const chunks = await readProjectMemory(root);
  return (chunks ?? []).map(memoryChunkEmbeddingText);
}

export async function userMemoryEmbeddingTexts(config: EmbeddingsConfig): Promise<string[]> {
  if (!config.userMemory) return [];
  const file = await resolveUserMemoryFile(config);
  const chunks = await readMemoryFileChunks(file);
  return chunks.map(memoryChunkEmbeddingText);
}

export interface MemoryRetrievalOptions {
  topK: number;
  minScore: number;
  maxChars: number;
  // Most recent chunks considered. Omitted means every parsed chunk.
  maxChunks?: number;
  intro: string;
  removalTool: string;
  label: string;
}

// Embeds the prompt and a memory file's chunks, and renders only the closest
// ones within a character budget. Returns "" when nothing clears the relevance
// floor or the embeddings endpoint is unavailable (fail-open to silence).
export async function retrieveMemoryFile(
  client: EmbeddingClient,
  file: string,
  prompt: string,
  options: MemoryRetrievalOptions,
): Promise<string> {
  const allChunks = await readMemoryFileChunks(file);
  if (allChunks.length === 0) return "";
  const chunks =
    options.maxChunks && allChunks.length > options.maxChunks
      ? allChunks.slice(-options.maxChunks)
      : allChunks;

  const vectors = await client.embed(
    [prompt, ...chunks.map(memoryChunkEmbeddingText)],
    { stable: (_text, index) => index > 0, task: "search", role: firstTextIsQuery },
  );
  const promptVector = vectors[0];
  if (!promptVector) return "";

  const matches = chunks
    .map((chunk, index) => ({
      chunk,
      score: vectors[index + 1] ? cosineSimilarity(promptVector, vectors[index + 1] as number[]) : -1,
    }))
    .filter((match) => match.score >= options.minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, options.topK);
  if (matches.length === 0) return "";

  const lines: string[] = [];
  let used = 0;
  for (const { chunk } of matches) {
    const line = `- [${chunk.title}] ${chunk.text.replace(/\s+/g, " ").trim()}`;
    if (used + line.length + 1 > options.maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return "";

  console.log(`[System One Memory]: Retrieved ${lines.length} long-term chunk(s) from ${options.label}.`);
  return (
    `${options.intro}\n${lines.join("\n")}\n` +
    `If a fact above is no longer applicable, remove it with the \`${options.removalTool}\` tool instead of carrying it forward.`
  );
}

export async function retrieveProjectMemory(
  client: EmbeddingClient,
  root: string,
  prompt: string,
  cfg: EmbeddingsConfig,
): Promise<string> {
  const dir = await projectAIDirectory(root);
  if (!dir) return "";
  return retrieveMemoryFile(client, `${dir}/LONGTERM.md`, prompt, {
    topK: cfg.memoryTopK,
    minScore: cfg.memoryMinScore,
    maxChars: MEMORY_MAX_CHARS,
    maxChunks: MEMORY_RETRIEVAL_MAX_CHUNKS,
    intro:
      "[Long-term project memory] Relevant facts recorded in .ai/LONGTERM.md for this project " +
      "(retrieved for this request; the file is available if you need more):",
    removalTool: MEMORY_FORGET_TOOL,
    label: ".ai/LONGTERM.md",
  });
}

// Retrieves the cross-project user-preference memory for a request. No project
// directory and no .ai/ are involved: the file lives at the configured user
// path, and only the chunks close to the current request are injected.
export async function retrieveUserMemory(
  client: EmbeddingClient,
  config: EmbeddingsConfig,
  prompt: string,
): Promise<string> {
  if (!config.userMemory) return "";
  const file = await resolveUserMemoryFile(config);
  return retrieveMemoryFile(client, file, prompt, {
    topK: config.userMemoryTopK,
    minScore: config.userMemoryMinScore,
    maxChars: MEMORY_MAX_CHARS,
    maxChunks: USER_MEMORY_RETRIEVAL_MAX_CHUNKS,
    intro:
      "[User preference memory] Standing preferences recorded in USER_REFLEX.md, shared across every project and task " +
      `(retrieved for this request; the full file is available if you need more). ${USER_MEMORY_PRECEDENCE_NOTE}` +
      " Preferences retrieved for this request:",
    removalTool: USER_MEMORY_FORGET_TOOL,
    label: "USER_REFLEX.md",
  });
}

// Serializes writes per file so concurrent sessions cannot interleave sections.
export function queueMemoryWrite<T>(file: string, task: () => Promise<T>): Promise<T> {
  const previous = memoryWriteQueues.get(file) ?? Promise.resolve();
  const run = previous.then(task, task);
  memoryWriteQueues.set(file, run.then(() => undefined, () => undefined));
  return run;
}

export function normalizeMemoryLine(value: string): string {
  return value
    .trim()
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

// Strips the digest's bucket label from a fact line. The long-term file keeps
// the fact itself, not seven near-duplicate copies of the same sentence under
// different headings; duplicate detection then works on the fact text.
export const DIGEST_BUCKET_PREFIXES = [
  ...Object.values(DIGEST_BUCKETS).map((bucket) => `${bucket.description}: `),
  ...USER_PREFERENCE_LEGACY_PREFIXES,
];

export function memoryFactText(line: string): string {
  let text = line.trim().replace(/^-+\s*/, "");
  for (const prefix of DIGEST_BUCKET_PREFIXES) {
    if (text.startsWith(prefix)) {
      text = text.slice(prefix.length);
      break;
    }
  }
  return text.trim();
}

const MEMORY_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "where", "what", "which",
  "have", "has", "had", "are", "was", "were", "will", "would", "should", "could", "can", "may",
  "not", "but", "its", "their", "there", "them", "they", "you", "your", "our", "use", "uses",
  "used", "using", "now", "still", "only", "also", "than", "then", "over", "under", "after",
  "before", "between", "about", "default", "defaults", "changed", "change", "updated", "update",
]);

function sharedContentTokens(a: string, b: string): number {
  const tokens = (text: string) =>
    new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9_./-]+/)
        .map((token) => token.replace(/^[-./]+|[-./]+$/g, ""))
        .filter((token) => token.length >= 4 && !MEMORY_STOPWORDS.has(token)),
    );
  const left = tokens(a);
  const right = tokens(b);
  let shared = 0;
  for (const token of left) if (right.has(token)) shared++;
  return shared;
}

// Removes stored bullet facts that an explicitly remembered fact supersedes.
// Embeddings narrow the candidates to related facts; a pair is then removed only
// when the new fact also carries update language ("now", "instead of",
// "changed to") or opposes the old fact's negation, and the two share a content
// word. Deletion is a strong action, so relatedness alone never deletes:
// background capture and compaction still never prune on their own.
export async function pruneSupersededMemoryFacts(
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
    vectors = await client.embed([...facts, ...scan.map((unit) => unit.text)], {
      stable: (_text, index) => index >= facts.length,
      task: "search",
      role: (_text, index) => (index < facts.length ? "query" : "document"),
    });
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

  const confirmed: MemoryUnit[] = [];
  for (const pair of selected) {
    if (pair.score < MEMORY_SUPERSEDE_MIN_SIMILARITY) continue;
    const shared = sharedContentTokens(pair.fact, pair.unit.text);
    if (shared === 0) continue;
    const changeCue = MEMORY_SUPERSEDE_CHANGE_RE.test(pair.fact);
    const polarity =
      MEMORY_SUPERSEDE_NEGATION_RE.test(pair.fact) !== MEMORY_SUPERSEDE_NEGATION_RE.test(pair.unit.text);
    if (!changeCue && !polarity) continue;
    confirmed.push(pair.unit);
  }
  if (confirmed.length === 0) return unchanged;

  const unique = [...new Map(confirmed.map((unit) => [unit.start, unit])).values()];
  return { text: removeMemoryUnits(markdown, unique), removed: unique.map((unit) => unit.text) };
}

export interface MemoryWriteContext {
  config?: SystemOneConfig;
  embeddings?: EmbeddingClient | null;
  // Only an explicit reflex_remember / reflex_remember_user may delete older
  // facts. Background capture and compaction write facts extracted from older
  // turns, so removing a stored fact on their word could delete a newer
  // correction another session saved.
  prune?: boolean;
}

export interface MemoryWriteResult {
  added: number;
  removed: string[];
}

// Appends facts to one memory file as a dated section. Duplicate lines are
// dropped (a fact the memory already carries is not written again), the file
// is created with its header on first use, and the parent directory is created
// when missing (only the user-memory path can point at a new folder).
async function appendMemoryFacts(
  file: string,
  header: string,
  label: string,
  lines: string[],
  sessionID: string,
  context: MemoryWriteContext,
  referenceUnits: string[] = [],
): Promise<MemoryWriteResult> {
  const facts = lines
    .map(memoryFactText)
    .filter(Boolean)
    .map((line) => (line.length > MEMORY_FACT_MAX_CHARS ? `${line.slice(0, MEMORY_FACT_MAX_CHARS)}…` : line));
  if (facts.length === 0) return { added: 0, removed: [] };

  return queueMemoryWrite(file, async () => {
    const { mkdir, readFile, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(file), { recursive: true }).catch(() => {
      // The write below reports the real permission error.
    });
    const existing = await readFile(file, "utf8").catch(() => "");
    const seen = new Set(existing.split(/\r?\n/).map(normalizeMemoryLine));
    const existingFacts = parseMemoryUnits(existing)
      .map((unit) => unit.text.trim())
      .filter((text) => text && !isMemoryFactJunk(text))
      .map(prepareMemoryFact);
    const references = referenceUnits.map(prepareMemoryFact);
    const fresh: string[] = [];
    for (const fact of facts) {
      const key = normalizeMemoryLine(fact);
      if (!key || isMemoryFactJunk(fact) || seen.has(key)) continue;
      const prepared = prepareMemoryFact(fact);
      // Guidance copies are not memory: AGENTS.md / ARCHITECTURE.md already
      // carry them and the model reads those directly. A near-duplicate of a
      // stored fact would only make retrieval return the same sentence twice.
      if (references.some((reference) => preparedMemoryFactsRedundant(prepared, reference))) continue;
      if (existingFacts.some((reference) => preparedMemoryFactsRedundant(prepared, reference))) continue;
      seen.add(key);
      existingFacts.push(prepared);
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
          console.log(`[System One Memory]: Removed ${pruned.removed.length} superseded fact(s) from ${label}.`);
        }
      } catch (error: any) {
        // Maintenance is additive: a failed check never blocks the new fact.
        console.warn(`[System One Memory]: Supersession check failed (${error?.message ?? error}); keeping existing facts.`);
      }
    }

    const date = new Date().toISOString().slice(0, 16).replace("T", " ");
    const session = sessionID ? ` — session ${sessionID.slice(0, 8)}` : "";
    const baseHeader = base.trim() ? `${base.replace(/\s+$/, "")}\n` : header;
    const section = `\n## ${date}${session}\n${fresh.join("\n")}\n`;
    await writeFile(file, `${baseHeader}${section}`);
    longTermCache.delete(file);
    console.log(`[System One Memory]: Added ${fresh.length} fact(s) to ${label}.`);
    return { added: fresh.length, removed };
  });
}

// Appends project facts to .ai/LONGTERM.md. A missing .ai directory means no
// write at all: the repository never opts in implicitly.
export async function appendProjectMemoryFacts(
  root: string | undefined,
  lines: string[],
  sessionID: string,
  context: MemoryWriteContext = {},
): Promise<MemoryWriteResult> {
  const dir = await projectAIDirectory(root);
  if (!dir || !root) return { added: 0, removed: [] };
  const guidance = await readProjectGuidanceUnits(root, dir);
  return appendMemoryFacts(`${dir}/LONGTERM.md`, LONGTERM_HEADER, ".ai/LONGTERM.md", lines, sessionID, context, guidance);
}

// Appends user preferences to the cross-project USER_REFLEX.md. No project
// check: the file's configured path is the only requirement.
export async function appendUserMemoryFacts(
  config: EmbeddingsConfig,
  lines: string[],
  sessionID: string,
  context: MemoryWriteContext = {},
): Promise<MemoryWriteResult> {
  if (!config.userMemory) return { added: 0, removed: [] };
  const file = await resolveUserMemoryFile(config);
  return appendMemoryFacts(file, USER_REFLEX_HEADER, "USER_REFLEX.md", lines, sessionID, context);
}

// Removes a fact named by the model. Literal matches (exact, then a unique
// substring) are deleted directly; when the wording does not match, the closest
// stored facts are returned so the model can retry with the exact text. The
// semantic path never deletes on its own.
export interface MemoryForgetOutcome {
  disabled: boolean;
  absent: boolean;
  removed: string[];
  candidates: string[];
}

async function forgetMemoryFact(
  file: string,
  fact: string,
  client: EmbeddingClient | null | undefined,
  label: string,
): Promise<MemoryForgetOutcome> {
  const query = normalizeMemoryLine(fact);
  if (!query) return { disabled: false, absent: false, removed: [], candidates: [] };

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
    console.log(`[System One Memory]: Removed ${matches.length} fact(s) from ${label}.`);
    return { disabled: false, absent: false, removed: matches.map((unit) => unit.text), candidates: [] };
  });
}

export async function forgetProjectMemoryFact(
  root: string | undefined,
  fact: string,
  client?: EmbeddingClient | null,
): Promise<MemoryForgetOutcome> {
  const dir = await projectAIDirectory(root);
  if (!dir) return { disabled: true, absent: false, removed: [], candidates: [] };
  return forgetMemoryFact(`${dir}/LONGTERM.md`, fact, client, ".ai/LONGTERM.md");
}

export async function forgetUserMemoryFact(
  config: EmbeddingsConfig,
  fact: string,
  client?: EmbeddingClient | null,
): Promise<MemoryForgetOutcome> {
  if (!config.userMemory) return { disabled: true, absent: false, removed: [], candidates: [] };
  const file = await resolveUserMemoryFile(config);
  return forgetMemoryFact(file, fact, client, "USER_REFLEX.md");
}

// Automatic capture for sessions that never reach the compaction path. The
// newest messages stay out of the extraction window; older prose is buffered
// and folded through the durable-fact classifier in batches. Facts are written
// to .ai/LONGTERM.md, so a long single-turn agent loop still produces durable
// project memory. Runs in the background: it never delays the model call, and
// `inFlight` prevents duplicate digests from concurrent continuations.
export async function captureProjectMemory(
  config: SystemOneConfig,
  client: EmbeddingClient,
  root: string | undefined,
  sessionID: string,
  messages: any[],
  skipKeys?: Set<string>,
): Promise<number> {
  if (!config.embeddings?.memory || !client || !root || messages.length === 0) return 0;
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
  // Bound the buffer if the embeddings endpoint stayed unavailable for a long
  // time. The oldest overflow is dropped from memory capture rather than growing
  // the process without limit; memory is best-effort, the session is not.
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
    .join("\n\n")
    .slice(0, 12_000);
  if (state.pending.length < MEMORY_CAPTURE_BATCH_MIN && pendingText.length < MEMORY_CAPTURE_BATCH_CHARS) {
    return 0;
  }

  // Only durable project knowledge belongs in long-term memory. The compaction
  // digest is deliberately broader (goal, files, pending work); that digest is
  // still used for the session block, but it is no longer the memory extractor.
  const candidates = projectMemoryCandidates(pendingText);
  if (candidates.length === 0) {
    const emptyKeys = state.pending.map((item) => item.key);
    state.pending = [];
    state.pendingKeys.clear();
    for (const key of emptyKeys) state.captured.add(key);
    return 0;
  }

  let evaluated: MemoryDurabilityResult;
  try {
    evaluated = await filterDurableProjectFacts(client, candidates);
  } catch {
    return 0; // keep the buffer and retry on a later call
  }
  if (!evaluated.cacheable) return 0; // embeddings unavailable: retry later

  const keys = state.pending.map((item) => item.key);
  state.pending = [];
  state.pendingKeys.clear();
  for (const key of keys) state.captured.add(key);

  const durable = evaluated.facts.slice(0, MEMORY_DURABLE_MAX_FACTS_PER_PASS);
  if (durable.length === 0) return 0;
  const result = await appendProjectMemoryFacts(root, durable, sessionID);
  const written = result.added;
  if (written > 0) {
    console.log(
      `[System One Memory]: Captured ${written} durable fact(s) from ${candidates.length} candidate(s) ` +
        `across ${keys.length} session message(s).`,
    );
  }
  return written;
}

export function scheduleProjectMemoryCapture(
  config: SystemOneConfig,
  client: EmbeddingClient,
  root: string | undefined,
  sessionID: string,
  messages: any[],
  skipKeys?: Set<string>,
): void {
  if (!config.embeddings?.memory || !client || !root) return;
  let state = memoryCaptureBySession.get(sessionID);
  if (!state) {
    state = { captured: new Set(), pending: [], pendingKeys: new Set(), inFlight: false };
    memoryCaptureBySession.set(sessionID, state);
  }
  if (state.inFlight) return;
  state.inFlight = true;
  void captureProjectMemory(config, client, root, sessionID, messages, skipKeys)
    .catch(() => {
      // Memory capture is additive; a failure never affects the session.
    })
    .finally(() => {
      const current = memoryCaptureBySession.get(sessionID);
      if (current) current.inFlight = false;
    });
}

// ============ AUTOMATIC USER-PREFERENCE CAPTURE ============
// Standing preferences are stated in the user's own turns, so this pass reads
// only user prose (never tool plumbing and never an assistant paraphrase). The
// current and previous requests stay out of the window while their replies may
// still be in progress; older user turns are buffered and run through the
// deterministic noise filter plus the nearest-category classifier. No project
// directory is consulted, which is what makes the file cross-project.

export interface UserMemoryCaptureState {
  captured: Set<string>;
  pending: Array<{ key: string; msg: any }>;
  pendingKeys: Set<string>;
  inFlight: boolean;
}

export const userMemoryCaptureBySession = new Map<string, UserMemoryCaptureState>();

export async function captureUserPreferences(
  config: SystemOneConfig,
  client: EmbeddingClient,
  sessionID: string,
  messages: any[],
): Promise<number> {
  if (!config.embeddings?.userMemory || !client || messages.length === 0) return 0;

  let state = userMemoryCaptureBySession.get(sessionID);
  if (!state) {
    state = { captured: new Set(), pending: [], pendingKeys: new Set(), inFlight: false };
    userMemoryCaptureBySession.set(sessionID, state);
  }

  const userCount = messages.filter((message) => message?.role === "user").length;
  let seenUsers = 0;
  for (const message of messages) {
    if (message?.role !== "user") continue;
    seenUsers += 1;
    // The newest USER_MEMORY_CAPTURE_KEEP_RECENT user turns are still current.
    if (seenUsers > userCount - USER_MEMORY_CAPTURE_KEEP_RECENT) break;
    if (isStructuralMessage(message) || isFoldBlock(message)) continue;
    const key = historyMessageKey(message);
    if (state.captured.has(key) || state.pendingKeys.has(key)) continue;
    state.pending.push({ key, msg: message });
    state.pendingKeys.add(key);
  }
  if (state.pending.length > USER_MEMORY_CAPTURE_MAX_PENDING) {
    const overflow = state.pending.splice(0, state.pending.length - USER_MEMORY_CAPTURE_MAX_PENDING);
    for (const item of overflow) {
      state.pendingKeys.delete(item.key);
      state.captured.add(item.key);
    }
  }
  if (state.pending.length === 0) return 0;

  const pendingText = state.pending
    .map(({ msg }) => `[USER]: ${proseOfMessage(msg) || contentToText(msg.content)}`)
    .join("\n\n")
    .slice(0, 12_000);
  if (
    state.pending.length < USER_MEMORY_CAPTURE_BATCH_MIN &&
    pendingText.length < USER_MEMORY_CAPTURE_BATCH_CHARS
  ) {
    return 0;
  }

  const facts: string[] = [];
  for (const { msg } of state.pending) {
    facts.push(...userPreferenceCandidates(proseOfMessage(msg) || contentToText(msg.content)));
  }
  if (facts.length === 0) {
    // Nothing in this batch can even be shaped like a preference: consume the
    // buffer so pure chatter does not accumulate across turns.
    const keys = state.pending.map((item) => item.key);
    state.pending = [];
    state.pendingKeys.clear();
    for (const key of keys) state.captured.add(key);
    return 0;
  }

  let result: MemoryDurabilityResult;
  try {
    result = await filterUserPreferenceFacts(client, facts);
  } catch {
    return 0; // keep the buffer and retry on a later call
  }
  if (!result.cacheable) return 0; // embeddings unavailable: retry later

  const keys = state.pending.map((item) => item.key);
  state.pending = [];
  state.pendingKeys.clear();
  for (const key of keys) state.captured.add(key);

  if (result.facts.length === 0) return 0;
  const embeddings = config.embeddings;
  const appended = await appendUserMemoryFacts(
    embeddings,
    result.facts.slice(0, MEMORY_DURABLE_MAX_FACTS_PER_PASS),
    sessionID,
  );
  if (appended.added > 0) {
    console.log(
      `[System One Memory]: Captured ${appended.added} user preference(s) from ${keys.length} session message(s).`,
    );
  }
  return appended.added;
}

export function scheduleUserMemoryCapture(
  config: SystemOneConfig,
  client: EmbeddingClient,
  sessionID: string,
  messages: any[],
): void {
  if (!config.embeddings?.userMemory || !client) return;
  let state = userMemoryCaptureBySession.get(sessionID);
  if (!state) {
    state = { captured: new Set(), pending: [], pendingKeys: new Set(), inFlight: false };
    userMemoryCaptureBySession.set(sessionID, state);
  }
  if (state.inFlight) return;
  state.inFlight = true;
  void captureUserPreferences(config, client, sessionID, messages)
    .catch(() => {
      // Preference capture is additive; a failure never affects the session.
    })
    .finally(() => {
      const current = userMemoryCaptureBySession.get(sessionID);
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

export const SEARCH_SKIP_DIRS = new Set([
  ".git", "node_modules", "vendor", "dist", "build", "target", "out", "coverage",
  ".next", ".nuxt", ".cache", ".turbo", ".venv", "venv", "env", "__pycache__",
  ".pytest_cache", ".mypy_cache", ".gradle", ".idea", ".vscode-test", "Pods",
]);
export const SEARCH_SKIP_HIDDEN = new Set([".github", ".ai", ".agents", ".claude", ".cursor"]);
export const SEARCH_SKIP_FILES = new Set([
  "package-lock.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml",
  "Cargo.lock", "poetry.lock", "composer.lock", "Gemfile.lock",
]);
export const SEARCH_BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff", ".psd",
  ".pdf", ".zip", ".gz", ".tar", ".bz2", ".xz", ".7z", ".rar", ".jar", ".war",
  ".mp3", ".mp4", ".wav", ".ogg", ".flac", ".webm", ".mov", ".avi", ".mkv",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".exe", ".dll", ".so", ".dylib",
  ".bin", ".class", ".o", ".a", ".obj", ".lib", ".pyc", ".pyo", ".db", ".sqlite",
  ".sqlite3", ".parquet", ".arrow", ".gguf", ".safetensors",
]);

export interface SearchChunk {
  path: string;
  start: number;
  end: number;
  text: string;
  vector: number[] | null;
}

export interface SearchFileState {
  mtimeMs: number;
  size: number;
  chunks: SearchChunk[];
}

export interface SearchIndexState {
  root: string;
  files: Map<string, SearchFileState>;
  builtAt: number;
  building: Promise<void> | null;
  totalChars: number;
  // A partial index was built to keep one search from queueing hundreds of
  // embedding batches. The next search continues indexing instead of waiting
  // for the TTL to expire.
  incomplete: boolean;
}

export const searchIndexes = new Map<string, SearchIndexState>();

export function isCodeSearchPath(path: string): boolean {
  const lower = path.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot > 0 && SEARCH_CODE_EXTENSIONS.has(lower.slice(dot));
}

export function isSearchableFile(name: string): boolean {
  const lower = name.toLowerCase();
  // The memory files have their own retrieval path; if a user-memory location
  // happens to sit inside the project, search must not duplicate it.
  if (name === "LONGTERM.md" || name === USER_REFLEX_FILENAME) return false;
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
export async function walkSearchableProject(root: string): Promise<Map<string, { absolute: string; mtimeMs: number; size: number }>> {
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
export function chunkSearchText(content: string): Array<{ start: number; end: number; text: string }> {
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

export async function refreshSearchIndex(root: string, client: EmbeddingClient): Promise<SearchIndexState> {
  let state = searchIndexes.get(root);
  if (!state) {
    state = { root, files: new Map(), builtAt: 0, building: null, totalChars: 0, incomplete: true };
    searchIndexes.set(root, state);
  }
  if (state.building) {
    await state.building;
    return state;
  }
  if (!state.incomplete && Date.now() - state.builtAt < SEARCH_INDEX_TTL_MS) return state;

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
    let pendingChunks = 0;
    let partial = false;

    // Phase 1: reuse unchanged files, read/chunk changed ones. No embedding
    // call yet, so the new corpus can be bounded before it goes out.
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
      // Stop adding new files once this refresh has enough new chunks. Files
      // already cached stay in the index; the rest are picked up by the next
      // search, so one query never queues the whole repository.
      if (pending.length > 0 && pendingChunks + chunks.length > SEARCH_INDEX_MAX_CHUNKS_PER_REFRESH) {
        partial = true;
        break;
      }
      const chars = chunks.reduce((n, chunk) => n + chunk.text.length, 0);
      if (totalChars + chars > SEARCH_TOTAL_CHARS) continue;
      pending.push({ relativePath, mtimeMs: info.mtimeMs, size: info.size, chunks });
      pendingChunks += chunks.length;
      totalChars += chars;
    }

    // Phase 2: embed this refresh's new chunks in one call. The client batches
    // them and the shared gate keeps only one model request in flight on a
    // local laptop.
    if (pending.length > 0) {
      const documents: string[] = [];
      for (const file of pending) {
        for (const chunk of file.chunks) documents.push(`${file.relativePath}\n${chunk.text}`);
      }
      const vectors = await client.embed(documents, { task: "search" });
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
    current.incomplete = partial;
    current.builtAt = Date.now();
    const chunkCount = [...nextFiles.values()].reduce((n, file) => n + file.chunks.length, 0);
    console.log(
      `[System One Search]: Index ready: ${nextFiles.size} files, ${chunkCount} chunks${partial ? " (partial; more on the next search)" : ""}.`,
    );
  })().finally(() => {
    current.building = null;
  });

  await current.building;
  return state;
}

// Renders semantic matches for the model. Each result names the file and the
// exact line range so a follow-up read can jump straight there.
export async function semanticSearchProject(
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

  const queryVector = await client.embedOne(trimmedQuery, { task: "search", role: "query" });
  if (!queryVector) {
    return "[semantic_search] The embeddings endpoint is unavailable right now. Use grep/glob instead, or retry later.";
  }

  const matches = candidates
    .map((chunk) => {
      const rawScore = cosineSimilarity(queryVector, chunk.vector as number[]);
      return {
        chunk,
        rawScore,
        score: rawScore + (isCodeSearchPath(chunk.path) ? SEARCH_CODE_SCORE_BOOST : 0),
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  const output: string[] = [];
  let used = 0;
  for (const { chunk, rawScore } of matches) {
    const header = `### ${chunk.path}:${chunk.start}-${chunk.end} (similarity ${rawScore.toFixed(3)})`;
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
    (state.incomplete
      ? "\n\nThe project index is still being built in bounded batches; repeat the search later for full coverage."
      : "") +
    "\n\nFor exact identifiers, prefer grep; for whole files, use read."
  );
}

// ============ SEMANTIC TOOL RETRIEVAL ============
// Replaces the classifier's purpose-group questions when an embeddings model is
// configured: every candidate tool is represented by its name + description,
// the user prompt is embedded, and only the top-k closest tools survive the
// request. The always-keep core and tools already used in the session are not
// part of the competition (the caller filters them out), so the model never
// loses its direct read/search/edit/shell surface or a tool it is mid-use in.
// Fail-open: if the embeddings endpoint is down, every tool stays exposed.

export interface SemanticToolSelection {
  scores: Map<string, number>;
  keep: Set<string>;
  failed: boolean;
}

// Exact text used to represent a tool. Shared by retrieval and the request
// prefetch so both hit the same cache entry.
export function toolEmbeddingDocument(name: string, tools: Record<string, any>): string {
  const description = String(tools?.[name]?.description ?? "").replace(/\s+/g, " ").trim();
  return `${name}: ${description || "(no description)"}`.slice(0, 1_200);
}

export async function selectToolsSemantically(
  client: EmbeddingClient,
  tools: Record<string, any>,
  prompt: string,
  candidates: string[],
  cfg: EmbeddingsConfig,
): Promise<SemanticToolSelection> {
  const scores = new Map<string, number>();
  const keep = new Set<string>();
  if (candidates.length === 0 || !prompt.trim()) return { scores, keep, failed: false };

  const documents = candidates.map((name) => toolEmbeddingDocument(name, tools));

  let promptVector: number[] | null = null;
  let toolVectors: Array<number[] | null> = [];
  try {
    const vectors = await client.embed([prompt, ...documents], {
      stable: (_text, index) => index > 0,
      task: "search",
      role: firstTextIsQuery,
    });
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

// Applies the embedding-based tool selection. Only the candidate (non-core,
// unused) tools are affected; `keep` names the ones the prompt is closest to.
// A failed selection fails open by touching nothing.
export function applySemanticToolExposure(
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
