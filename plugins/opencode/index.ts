import { Plugin } from "@opencode/plugin";

import {
  createOpenCodeGoTokenProvider,
  isAutoModelSelection,
  isLocalHost,
  OPENCODE_GO_DEFAULT_DECISION_MODEL,
  resolveConfig,
  resolveOpenCodeGoModel,
} from "./provider";
import type { EmbeddingsConfig } from "./provider";
import { configureInferenceGate } from "./runtime";
import {
  COMPACT_FOLD_BATCH_CHARS,
  COMPACT_FOLD_BATCH_MIN,
  COMPACT_KEEP_RECENT,
  COMPACT_MAX_PRESERVED,
  COMPACT_MIN_MESSAGES,
  CONFIDENCE_TOOL,
  EDIT_TOOLS,
  LOOP_FLUSH_THRESHOLD,
  LOOP_LEXICAL_SKIP_SIMILARITY,
  LOOP_LEXICAL_WARN_SIMILARITY,
  LOOP_MIN_CALLS,
  LOOP_REWARN_AFTER,
  LOOP_WINDOW,
  MEMORY_FORGET_TOOL,
  MEMORY_TOOL,
  SEMANTIC_SEARCH_TOOL,
  SHELL_ACTIONS,
  SKILL_SUGGEST_MAX,
  SKILL_SUGGEST_THRESHOLD,
  SKILL_TOOL,
  TASK_TYPE_TOOL,
  TOOL_EXPOSURE_TOOL,
  USER_MEMORY_FORGET_TOOL,
  USER_MEMORY_TOOL,
  assessConfidence,
  buildArgsFromSchema,
  buildLoopWarning,
  buildSkillSuggestionBlock,
  buildWorkflowTaskAlreadyClassifiedResult,
  buildWorkflowTaskNote,
  buildWorkflowTaskRequestNote,
  buildWorkflowTaskToolResult,
  classifyWorkflowTask,
  clipChars,
  CONFIDENCE_MAX_CHECKS_PER_REQUEST,
  CONFIDENCE_RESTART_THRESHOLD,
  contentToText,
  createDangerScoreCache,
  createRequestDecisionCache,
  createSystemOneDecisionClient,
  dropOrphanToolParts,
  WORKFLOW_TASK_SUMMARY_MAX_CHARS,
  findExactLoop,
  findLoopCandidate,
  findSyntaxErrors,
  fitTools,
  historyMessageKey,
  inferPropsFromDescription,
  isDangerousCommandGuarded,
  isFoldBlock,
  isStructuralMessage,
  latestUserMessage,
  latestUserPromptKey,
  loadedSkillIds,
  loopCallDetail,
  loopCallKey,
  loopOutputLexicalSimilarity,
  loopResultDetail,
  loopResultKey,
  mergeHistoryBlock,
  planToolExposure,
  preservedVerbatimCopy,
  proseOfMessage,
  recentProseContext,
  renderToolOutput,
  restoreToolExposure,
  scoreCommandDanger,
  SHELL_GUARD_THRESHOLD,
  skillSuggestionLine,
  truncateOutput,
} from "./decision";
import type {
  HistoryFoldState,
  LoopCall,
  RequestDecisionCache,
  SkillCandidate,
  SkillSuggestion,
  ToolCandidate,
  WorkflowTaskType,
} from "./decision";
import {
  EMBEDDINGS_PREFETCH_MAX_TEXTS,
  HISTORY_RELEVANCE_MIN_SCORE,
  LOOP_RESULT_SIMILARITY,
  SEARCH_DEFAULT_TOP_K,
  SEARCH_MAX_TOP_K,
  appendProjectMemoryFacts,
  appendUserMemoryFacts,
  applySemanticToolExposure,
  buildHistoryDigest,
  cosineSimilarity,
  createEmbeddingClient,
  ensureProjectMemoryFile,
  ensureUserMemoryFile,
  filterDurableProjectFacts,
  forgetProjectMemoryFact,
  forgetUserMemoryFact,
  healProjectMemoryFile,
  healUserMemoryFile,
  historyEmbeddingText,
  loopOutputSimilarity,
  memoryDurabilityEmbeddingTexts,
  projectAIDirectory,
  projectMemoryEmbeddingTexts,
  rankHistoryMessages,
  retrieveProjectMemory,
  retrieveUserMemory,
  scheduleProjectMemoryCapture,
  scheduleUserMemoryCapture,
  selectSkillsSemantically,
  selectToolsSemantically,
  semanticSearchProject,
  skillEmbeddingDocument,
  toolEmbeddingDocument,
  userMemoryEmbeddingTexts,
  userPreferenceEmbeddingTexts,
  wrapLanguageModelWithSemanticCache,
} from "./embed";
import type { EmbeddingRole, EmbeddingTask, MemoryForgetOutcome, MemoryWriteResult } from "./embed";
import {
  buildTinyEnhancerBlock,
  buildTinyReminder,
  enhanceTinyToolResult,
  extractTinyHistoryFacts,
  noteTinyModelEndpoint,
  resolveTinyModelTarget,
  resolveTinyTask,
  tinyCompactionPlan,
} from "./enhancer";
import type { TinyCompactionPlan, TinyModelTarget, TinyTaskKind } from "./enhancer";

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
export default Plugin.define({
  id: "cardinal",

  async setup(ctx) {
    const config = resolveConfig((ctx.options ?? {}) as Record<string, unknown>);
    if (!config) {
      console.warn("[System One Orchestrator]: Missing 'decision.model' or 'decision.baseURL' in plugin options. Orchestration disabled.");
      return;
    }
    for (const warning of config.deprecations ?? []) {
      console.warn(`[System One Orchestrator]: ${warning}`);
    }
    // The local shell analysis resolves project-relative paths against the
    // workspace the plugin was loaded for.
    config.shellCwd = ctx.location?.directory;
    // OpenCode Go's decision and embedding models are sold through the OpenCode
    // account, not a separate API key. Resolve its bearer token from the
    // signed-in integration only when that provider was explicitly selected;
    // every other preset is untouched.
    if (config.provider === "opencode-go") {
      if (!config.apiKey) {
        config.resolveApiKey = createOpenCodeGoTokenProvider(ctx);
      }
      if (isAutoModelSelection(config.model)) {
        const selected = await resolveOpenCodeGoModel("decision", {
          apiKey: config.apiKey,
          resolveApiKey: config.resolveApiKey,
          baseURL: config.baseURL,
        });
        config.model = selected ?? OPENCODE_GO_DEFAULT_DECISION_MODEL;
        console.log(
          `[System One]: OpenCode Go decision model: ${config.model}` +
            `${selected ? " (cheapest advertised)" : " (catalog unavailable; default)"}.`,
        );
      }
    }
    if (config.embeddings?.provider === "opencode-go" && !config.embeddings.apiKey) {
      config.embeddings.resolveApiKey = createOpenCodeGoTokenProvider(ctx);
    }

    // One concurrency budget for both models. On a laptop both endpoints are
    // local and this serializes inference, so semantic prefetching and history
    // indexing cannot pile several large requests on top of a shell check.
    const decisionLocal = isLocalHost(config.baseURL);
    const embeddingsLocal = config.embeddings ? isLocalHost(config.embeddings.baseURL) : false;
    const localEndpoints = Number(decisionLocal) + Number(embeddingsLocal);
    // The embeddings requests are the memory-heavy ones. Serialize them when
    // the embeddings endpoint is local; a local decision endpoint alone can
    // still share the gate with a remote embedding request.
    const autoConcurrency = !config.embeddings ? 1 : embeddingsLocal ? 1 : decisionLocal ? 2 : 3;
    const inferenceConcurrency = config.inferenceConcurrency ?? autoConcurrency;
    configureInferenceGate(inferenceConcurrency);
    console.log(
      `[System One Orchestrator]: Inference gate: ${inferenceConcurrency} request(s) at a time ` +
        `(${decisionLocal ? "local" : "remote"} decision, ` +
        `${config.embeddings ? (embeddingsLocal ? "local" : "remote") : "no"} embeddings).`,
    );
    if (localEndpoints > 0) {
      console.log(
        "[System One Orchestrator]: Local inference detected. Start each local server with --parallel 1 " +
          "and a modest -c (for example --parallel 1 -c 2048) to bound the memory its own slots reserve.",
      );
    }

    // DEPRECATED option, accepted for compatibility and ignored:
    // - "protocol": the classifier is always asked through the System One shape
    //   (model, state, questions) at <baseURL>/systemone, since System One
    //   models return typed decisions, never text.
    const deprecated = ctx.options ?? {};
    if ("protocol" in deprecated) {
      console.warn("[System One Orchestrator]: The 'protocol' option is deprecated and has no effect. The classifier is always asked through the System One endpoint (<baseURL>/systemone).");
    }

    const tinyEnhancerEnabled = config.tinyEnhancer;
    if (tinyEnhancerEnabled) {
      console.log("[Tiny Enhancer]: Enabled for locally served models (remote models are never touched).");
    }
    // Optional semantic features. Creating the client does not contact the
    // endpoint; discovery happens on first use, so a configured-but-down server
    // only fails the feature that needed it.
    const embeddings = config.embeddings ? createEmbeddingClient(config.embeddings) : null;
    // The durable-memory exemplars are stable metadata used by background
    // capture and the compaction mirror. Warm them once, after the first
    // request's own semantic work, instead of paying the round-trip later.
    let durabilityExemplarsWarmed = false;
    let preferenceExemplarsWarmed = false;
    if (config.embeddings) {
      const features = [
        config.embeddings.toolRetrieval ? "tool retrieval" : null,
        config.embeddings.memory ? "project memory" : null,
        config.embeddings.userMemory ? "user memory" : null,
        config.embeddings.search ? "semantic search" : null,
        config.embeddings.cache ? "answer cache" : null,
      ].filter(Boolean);
      if (features.length > 0) {
        console.log(`[System One Embeddings]: Enabled ${features.join(", ")} via ${config.embeddings.baseURL}.`);
      }
      // Make the opt-in visible immediately: a repository with .ai/ gets its
      // LONGTERM.md before the first prompt, even before any fact exists. The
      // same check heals duplicates written by older plugin versions.
      if (config.embeddings.memory) {
        if (await ensureProjectMemoryFile(ctx.location?.directory)) {
          await healProjectMemoryFile(ctx.location?.directory);
        }
      }
      // The cross-project user-preference file is outside every project, so
      // its configured location is created once at startup, independently of
      // whether (or where) a repository is open. The same check heals
      // conversation debris written by older plugin versions.
      if (config.embeddings.userMemory) {
        await ensureUserMemoryFile(config.embeddings);
        await healUserMemoryFile(config.embeddings, embeddings);
      }
    }

    console.log(`[System One Orchestrator]: Initialized (${config.model} @ ${config.baseURL}), monitoring context...`);
    const askSystemOneQueued = createSystemOneDecisionClient(config);
    // Exact shell-command verdicts are shared between the permission guardrail
    // and cardinal_run. Repeated commands in a test/build loop skip the classifier.
    const commandDangerScore = createDangerScoreCache((command) =>
      scoreCommandDanger(config, command, askSystemOneQueued),
    );

    const requestDecisionsBySession = new Map<string, RequestDecisionCache>();
    // Latest user request text per session. The confidence tool grounds its
    // judgement in this task instead of evaluating a plan in isolation.
    const latestUserPromptBySession = new Map<string, string>();
    // Per-request confidence state: a repeated thought returns the cached verdict
    // and at most two actual model checks run for one user request.
    const confidenceStateBySession = new Map<
      string,
      { promptKey: string; count: number; cache: Map<string, string> }
    >();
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
    // the similarity of an old message to the work does not depend on the exact
    // prompt wording, so re-embedding the whole history on every new prompt would
    // spend the bulk of the compaction budget repeating scores it already had.
    // Verdicts are cached by message identity (historyMessageKey) and only numeric
    // answers are cached — a failure (embeddings unavailable) stays uncached so it
    // is retried on the next user request instead of pinning fail-open "preserve"
    // for the session.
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
    // a first turn that could not reach the embeddings endpoint leaves the check
    // pending and retries on the next user prompt.
    const skillCheckedOnceBySession = new Map<string, string>();
    // One-shot project orientation note per session, keyed to the user request
    // it was created from (the conversation's initial prompt). It carries the
    // agent-docs pointer and the semantic-search advice. `text` is empty when
    // neither applies, so the remaining calls of that turn skip both the
    // filesystem check and the injection. The entry is dropped as soon as the
    // conversation leaves its opening prompt, so the note can never return on a
    // later prompt.
    const projectNoteBySession = new Map<string, { promptKey: string; text: string }>();
    // Workflow task type per conversation. It is classified once from the
    // opening request and never re-evaluated on follow-up prompts, so every
    // later model call receives the same instruction set. The request-note map
    // holds the opening-turn nudge until the agent calls the task-type tool; the
    // attempted map prevents a classifier outage from making the note loop for
    // the rest of that prompt.
    const workflowTaskTypeBySession = new Map<string, WorkflowTaskType>();
    const workflowTaskRequestBySession = new Map<string, { promptKey: string; text: string }>();
    const workflowTaskAttemptedBySession = new Map<string, string>();

    // Tiny local-model enhancer state. `tinyModelBySession` is set on every
    // model call once the gate has confirmed a loopback/LAN endpoint; it also
    // gates tool-output compression. `tinyTaskBySession` stores the routed
    // task for the current prompt so tool continuations do not re-classify it.
    // `tinyContractPromptBySession` makes the full contract a once-per-prompt
    // message: continuations receive a short reminder instead.
    const tinyModelBySession = new Map<string, { target: TinyModelTarget; plan: TinyCompactionPlan }>();
    const tinyTaskBySession = new Map<string, { promptKey: string; task: TinyTaskKind }>();
    const tinyContractPromptBySession = new Map<string, string>();
    const tinyAnnouncedModels = new Set<string>();

    // Consecutive failed checks per session and file. Reset when a check passes.
    const failuresByFile = new Map<string, number>();

    // Loop guard state. `loopCallsBySession` is a bounded sliding window of the
    // session's most recent completed tool calls (fingerprint + summaries);
    // `loopCallCountBySession` counts every completed call monotonically so
    // "warned N calls ago" stays meaningful once the window starts trimming;
    // `loopPendingBySession` buffers calls since the last semantic check so the
    // embeddings endpoint is queried at most once per LOOP_FLUSH_THRESHOLD
    // calls; `loopWarnedBySession`/`loopWarnedAt` mark that the guard has fired
    // for the current loop so it nudges once and then again only if the loop
    // persists past LOOP_REWARN_AFTER more calls.
    const loopCallsBySession = new Map<string, LoopCall[]>();
    const loopCallCountBySession = new Map<string, number>();
    const loopPendingBySession = new Map<string, number>();
    const loopWarnedBySession = new Map<string, string>();
    const loopWarnedAtBySession = new Map<string, number>();
    const loopWarningsBySession = new Map<string, string>();

    // ==========================================
    // HOOK 1: CONTEXT (COMPACTION + PARAMETERS + SUGGESTION)
    // Runs before every model call of the agent loop.
    // ==========================================
    await ctx.session.hook("context", async (event) => {
      const messages = event.messages || [];
      if (messages.length < 1) return;

      // Tiny local-model gate. The provider record is authoritative when it
      // exposes a base URL; an endpoint observed on an earlier primary request
      // covers providers that hide it. Unknown endpoints stay remote, so a
      // cloud model can never receive the enhancer by accident.
      const tinyTarget = tinyEnhancerEnabled
        ? await resolveTinyModelTarget(ctx, event.model).catch(() => null)
        : null;
      const tinyActive = Boolean(tinyTarget?.local);
      let tinyPlan: TinyCompactionPlan | null = null;
      if (tinyActive && tinyTarget) {
        tinyPlan = tinyCompactionPlan(tinyTarget.contextWindow);
        tinyModelBySession.set(event.sessionID, { target: tinyTarget, plan: tinyPlan });
        const announcement = `${event.model?.providerID ?? ""}/${event.model?.id ?? ""}/${tinyTarget.contextWindow}`;
        if (!tinyAnnouncedModels.has(announcement)) {
          tinyAnnouncedModels.add(announcement);
          console.log(
            `[Tiny Enhancer]: Active for local model ${event.model?.id ?? "(unknown)"} ` +
              `(context ${tinyTarget.contextWindow}, keep ${tinyPlan.keepRecent} recent, ` +
              `compaction every ${tinyPlan.minMessages} messages).`,
          );
        }
      } else {
        tinyModelBySession.delete(event.sessionID);
        tinyTaskBySession.delete(event.sessionID);
        tinyContractPromptBySession.delete(event.sessionID);
      }

      const promptKey = latestUserPromptKey(messages);
      const userMessage = latestUserMessage(messages);
      const userPrompt0 = contentToText(userMessage?.content);
      if (userPrompt0.trim()) latestUserPromptBySession.set(event.sessionID, userPrompt0);
      const confidenceState = confidenceStateBySession.get(event.sessionID);
      if (!confidenceState || confidenceState.promptKey !== promptKey) {
        confidenceStateBySession.set(event.sessionID, { promptKey, count: 0, cache: new Map() });
      }
      let decisionCache = promptKey ? requestDecisionsBySession.get(event.sessionID) : undefined;
      // True exactly for the first model call of a user request. Request-level
      // semantic decisions (tool selection, memory retrieval, skill matching)
      // are computed once here. Compaction is deliberately NOT gated on this
      // flag: OpenCode V2 rebuilds `event.messages` from the session store for
      // every model call, so a compacted list produced on the first call is
      // not carried into tool continuations.
      let isNewUserRequest = false;
      if (promptKey && (!decisionCache || decisionCache.promptKey !== promptKey)) {
        decisionCache = createRequestDecisionCache(promptKey);
        requestDecisionsBySession.set(event.sessionID, decisionCache);
        isNewUserRequest = true;
      }
      if (!decisionCache) decisionCache = createRequestDecisionCache(promptKey);

      // History scores point at the session-wide cache, so verdicts survive past
      // this user request and only unscored messages are sent to the embeddings
      // endpoint.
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
        if (await ensureProjectMemoryFile(projectDirectory)) {
          await healProjectMemoryFile(projectDirectory);
        }
      }
      if (isNewUserRequest && config.embeddings?.userMemory) {
        await ensureUserMemoryFile(config.embeddings);
        await healUserMemoryFile(config.embeddings, embeddings);
      }
      // User preferences are independent of compaction and of the project:
      // the pass reads only the user's own turns and writes to the fixed
      // cross-project file. It runs even on a request that compacts, before the
      // history is shortened, so an old turn's preference is not lost. It never
      // deletes facts on its own.
      if (config.embeddings?.userMemory && embeddings) {
        scheduleUserMemoryCapture(config, embeddings, event.sessionID, messages);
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
      // or the near-identical embedding evidence), so there is no separate
      // fallback message.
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

      // Every request-level decision is now an embedding operation: tool
      // retrieval, history relevance and skill matching all compare the same
      // semantic query against their own candidate sets. The work starts here
      // and is awaited below; each feature fails open on its own when the
      // embeddings endpoint is unavailable.
      //
      // Prefer the latest user prompt: appending recent assistant prose adds
      // unrelated tool/skill vocabulary. Short follow-ups ("continue", "fix it")
      // still fall back to the recent prose context so their meaning is not lost.
      const recentQuery = recentProseContext(messages) || userPrompt0;
      const requestQuery = userPrompt0.trim().length >= 24 ? userPrompt0 : recentQuery;
      const exposurePlan = planToolExposure(
        config.embeddings?.toolExposure ?? "all",
        event,
        forceAllTools,
        userPrompt0,
      );
      const semanticToolRetrieval = Boolean(
        embeddings && config.embeddings?.toolRetrieval && config.embeddings?.toolExposure === "auto",
      );
      const memoryRoot = ctx.location?.directory;

      // History relevance: only prose that has never been scored in this
      // session is embedded. A failed ranking stays uncached so the next model
      // call retries it, and compaction treats an unscored message as relevant
      // (fail-open, bounded by the preservation cap).
      //
      // Every model call is checked, not only the first call of a user request:
      // the V2 host rebuilds the message list from the session store for each
      // call, so tool continuations would otherwise receive the full long
      // history again. A tiny local model uses its own window-sized trigger and
      // keep window. The shared score cache and incremental fold state still
      // prevent re-embedding or re-folding an already-processed message.
      const compactMinMessages = tinyPlan?.minMessages ?? COMPACT_MIN_MESSAGES;
      const compactionEligible = messages.length > compactMinMessages;
      const historyToScore = compactionEligible
        ? messages.slice(0, -(tinyPlan?.keepRecent ?? COMPACT_KEEP_RECENT))
        : [];
      const historyToRank: any[] = [];
      for (const message of historyToScore) {
        if (isStructuralMessage(message)) continue;
        const key = historyMessageKey(message);
        if (decisionCache.historyScores.has(key)) continue;
        historyToRank.push(message);
      }

      // ---- SKILL SUGGESTION (which available skills fit this task) ----
      // The catalog is read on the INITIAL prompt of a conversation only (a
      // local GET; skills listed for this location), skills the model already
      // loaded are skipped, and scores come from the embeddings model comparing
      // the task with each skill description. Suggestions always use the
      // high-level policy (score every skill, suggest every candidate above
      // threshold); there is no cheap reduced tier.
      const skillSuggestionScores = new Map<string, number>();
      const skillSuggestionDescriptions = new Map<string, string | undefined>();
      const skillCheckEligible =
        isNewUserRequest &&
        event.tools?.[SKILL_TOOL] &&
        typeof (ctx.skill as any)?.list === "function" &&
        !skillCheckedOnceBySession.has(event.sessionID);
      let skillCandidates: SkillCandidate[] = [];
      let skillCatalogFailed = false;
      if (skillCheckEligible) {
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
      }

      const wantsToolSelection = Boolean(
        semanticToolRetrieval &&
        embeddings &&
        exposurePlan &&
        isNewUserRequest &&
        !decisionCache.toolSemanticResolved &&
        requestQuery.trim(),
      );
      const wantsProjectMemory = Boolean(
        isNewUserRequest &&
        embeddings &&
        config.embeddings?.memory &&
        !decisionCache.memoryResolved &&
        memoryRoot &&
        requestQuery.trim(),
      );
      const wantsUserMemory = Boolean(
        isNewUserRequest &&
        embeddings &&
        config.embeddings?.userMemory &&
        !decisionCache.userMemoryResolved &&
        requestQuery.trim(),
      );
      const wantsHistory = Boolean(historyToRank.length > 0 && embeddings && requestQuery.trim());
      const wantsSkills = Boolean(skillCheckEligible && embeddings && skillCandidates.length > 0 && requestQuery.trim());

      // Request-level prefetch: collect every text the request will need and
      // start one shared embedding batch before the features begin. Each feature
      // still asks for its own slice below, joining the in-flight entries or the
      // cache instead of opening another request.
      if (
        isNewUserRequest &&
        embeddings &&
        requestQuery.trim() &&
        (wantsToolSelection || wantsProjectMemory || wantsUserMemory || wantsHistory || wantsSkills)
      ) {
        const prefetchTexts: string[] = [];
        const prefetchStable: boolean[] = [];
        const prefetchTasks: Array<EmbeddingTask | undefined> = [];
        const prefetchRoles: Array<EmbeddingRole | undefined> = [];
        const addPrefetch = (
          texts: string[],
          stable: boolean,
          task: EmbeddingTask,
          role?: EmbeddingRole,
        ) => {
          for (const text of texts) {
            if (!text.trim()) continue;
            prefetchTexts.push(text);
            prefetchStable.push(stable);
            prefetchTasks.push(task);
            prefetchRoles.push(role);
          }
        };

        addPrefetch([requestQuery], false, "search", "query");
        if (wantsToolSelection && exposurePlan) {
          addPrefetch(
            exposurePlan.candidates.map((name) => toolEmbeddingDocument(name, event.tools ?? {})),
            true,
            "search",
            "document",
          );
        }
        const [projectMemoryTexts, userMemoryTexts] = await Promise.all([
          wantsProjectMemory && memoryRoot
            ? projectMemoryEmbeddingTexts(memoryRoot).catch(() => [] as string[])
            : Promise.resolve([] as string[]),
          wantsUserMemory && config.embeddings
            ? userMemoryEmbeddingTexts(config.embeddings).catch(() => [] as string[])
            : Promise.resolve([] as string[]),
        ]);
        if (wantsProjectMemory) addPrefetch(projectMemoryTexts, true, "search", "document");
        if (wantsUserMemory) addPrefetch(userMemoryTexts, true, "search", "document");
        if (wantsHistory) {
          addPrefetch(
            historyToRank.map((message) => historyEmbeddingText(message)),
            false,
            "search",
            "document",
          );
        }
        if (wantsSkills) addPrefetch(skillCandidates.map(skillEmbeddingDocument), true, "search", "document");

        if (prefetchTexts.length > 1 && prefetchTexts.length <= EMBEDDINGS_PREFETCH_MAX_TEXTS) {
          embeddings.prefetch(prefetchTexts, {
            stable: (_text, index) => prefetchStable[index] === true,
            task: (_text, index) => prefetchTasks[index],
            role: (_text, index) => prefetchRoles[index],
          });
        }
      }

      const semanticSelectionPromise =
        wantsToolSelection && embeddings && exposurePlan
          ? selectToolsSemantically(
              embeddings,
              event.tools ?? {},
              requestQuery,
              exposurePlan.candidates,
              config.embeddings as EmbeddingsConfig,
            ).catch(() => ({ scores: new Map<string, number>(), keep: new Set<string>(), failed: true }))
          : null;

      const memoryPromise =
        wantsProjectMemory && embeddings && config.embeddings && memoryRoot
          ? retrieveProjectMemory(embeddings, memoryRoot, requestQuery, config.embeddings).catch(() => "")
          : null;
      // User-preference retrieval has no project gate: it asks the configured
      // cross-project file for the chunks closest to the current request.
      const userMemoryPromise =
        wantsUserMemory && embeddings && config.embeddings
          ? retrieveUserMemory(embeddings, config.embeddings, requestQuery).catch(() => "")
          : null;

      const historyRankingPromise =
        wantsHistory && embeddings
          ? rankHistoryMessages(embeddings, requestQuery, historyToRank).catch(() => null)
          : null;

      const skillScoresPromise =
        wantsSkills && embeddings
          ? selectSkillsSemantically(embeddings, requestQuery, skillCandidates).catch(() => null)
          : null;

      // Tiny task routing runs once per user prompt. The contract, the
      // compaction policy and the tool-output compressor all key off it, and
      // tool continuations reuse the stored verdict instead of paying for a
      // second classification.
      const cachedTinyTask = tinyTaskBySession.get(event.sessionID);
      const tinyTaskNeeded = Boolean(
        tinyPlan && promptKey && (!cachedTinyTask || cachedTinyTask.promptKey !== promptKey),
      );
      const tinyTaskPromise =
        tinyTaskNeeded ? resolveTinyTask(config, embeddings, requestQuery).catch(() => null) : null;

      // ---- AWAIT THE PARALLEL SEMANTIC WORK ----
      const [
        selection,
        memoryBlockValue,
        userMemoryBlockValue,
        historyRanks,
        skillScores,
        tinyTaskClassification,
      ] = await Promise.all([
        semanticSelectionPromise ?? Promise.resolve(null),
        memoryPromise ?? Promise.resolve(null),
        userMemoryPromise ?? Promise.resolve(null),
        historyRankingPromise ?? Promise.resolve(null),
        skillScoresPromise ?? Promise.resolve(null),
        tinyTaskPromise ?? Promise.resolve(null),
      ]);

      const tinyTaskKind: TinyTaskKind =
        tinyTaskClassification?.kind ??
        (cachedTinyTask?.promptKey === promptKey ? cachedTinyTask.task : "general");
      if (tinyPlan && promptKey && tinyTaskClassification) {
        tinyTaskBySession.set(event.sessionID, {
          promptKey,
          task: tinyTaskClassification.kind,
        });
      }

      // Start warming the durable-memory exemplar vectors only after this
      // request's own semantic work has been requested, so the prefetch cannot
      // queue ahead of the retrieval the model is waiting for. Best-effort:
      // failures are already swallowed by the client's cooldown.
      if (config.embeddings?.memory && wantsProjectMemory && embeddings && !durabilityExemplarsWarmed) {
        durabilityExemplarsWarmed = true;
        embeddings.prefetch(memoryDurabilityEmbeddingTexts(), { stable: true, task: "classification" });
      }
      // Same warm-up for the user-preference exemplar vectors, gated on the
      // user-memory capture pass that would otherwise need them on its first
      // batch. Best-effort, like the project-memory prefetch above.
      if (config.embeddings?.userMemory && embeddings && !preferenceExemplarsWarmed) {
        preferenceExemplarsWarmed = true;
        embeddings.prefetch(userPreferenceEmbeddingTexts(), { stable: true, task: "classification" });
      }

      // Capture runs after this request's retrieval work has been requested, so
      // its exemplar/candidate embeddings cannot queue ahead of the memory the
      // model is waiting for. It stays background-only and never blocks the call.
      // Durable-memory capture previously shared the "first call of a user
      // request / tiny session" boundary with compaction. Compaction now runs on
      // every over-threshold call, but background capture keeps its original
      // cadence (tool continuations of a regular session, where the fold is not
      // re-planning the whole tail) and does not race the fold pass for the same
      // new user request. Deduplication in the memory writer covers any overlap.
      const capturePrimaryPass = (isNewUserRequest || Boolean(tinyPlan)) && messages.length > compactMinMessages;
      if (!capturePrimaryPass && config.embeddings?.memory && embeddings) {
        scheduleProjectMemoryCapture(
          config,
          embeddings,
          projectDirectory,
          event.sessionID,
          messages,
          historyFoldBySession.get(event.sessionID)?.folded,
        );
      }

      if (selection) {
        decisionCache.toolSemanticResolved = true;
        decisionCache.toolSemanticScores = selection.scores;
        decisionCache.toolSemanticKeep = selection.keep;
        decisionCache.toolSemanticFailed = selection.failed;
      }

      if (memoryPromise && memoryBlockValue !== null) {
        decisionCache.memoryResolved = true;
        decisionCache.memoryBlock = memoryBlockValue;
      }
      if (userMemoryPromise && userMemoryBlockValue !== null) {
        decisionCache.userMemoryResolved = true;
        decisionCache.userMemoryBlock = userMemoryBlockValue;
      }
      const memoryBlock = decisionCache.memoryBlock;
      const userMemoryBlock = decisionCache.userMemoryBlock;

      if (historyRanks) {
        for (const [key, score] of historyRanks) decisionCache.historyScores.set(key, score);
      }

      // Turn the scores into the request's suggestion: only skills that clear
      // the threshold, best first, capped. Recorded for the initial prompt of
      // the conversation; later prompts in the same session inherit nothing.
      if (skillScores) {
        for (const [id, score] of skillScores) skillSuggestionScores.set(id, score);
      }
      const suggestedSkills: SkillSuggestion[] = [...skillSuggestionScores.entries()]
        .filter(([, score]) => score >= SKILL_SUGGEST_THRESHOLD)
        .sort((a, b) => b[1] - a[1])
        .slice(0, SKILL_SUGGEST_MAX)
        .map(([skillId]) => ({ id: skillId, line: skillSuggestionLine({ id: skillId, description: skillSuggestionDescriptions.get(skillId) }) }));
      if (suggestedSkills.length > 0) {
        console.log(`[System One Skill]: Suggesting ${suggestedSkills.length} skill(s): ${suggestedSkills.map((s) => s.id).join(", ")}.`);
      }
      // The once-per-session gate closes when the check ran to an answer: every
      // candidate was scored, or there was nothing to score. A catalog failure
      // or an embeddings outage leaves it pending so the next prompt retries.
      if (skillCheckEligible && !skillCatalogFailed && (skillCandidates.length === 0 || skillScores !== null)) {
        skillCheckedOnceBySession.set(event.sessionID, promptKey);
      } else if (skillCheckEligible && !embeddings) {
        // Without embeddings this feature can never produce a suggestion.
        skillCheckedOnceBySession.set(event.sessionID, promptKey);
      }
      if (isNewUserRequest && promptKey) {
        skillSuggestionsBySession.set(event.sessionID, { promptKey, items: suggestedSkills });
      }

      if (promptKey) requestDecisionsBySession.set(event.sessionID, decisionCache);

      // ---- SUB-ROUTINE A: DECISION-DRIVEN HISTORY COMPACTION ----
      // Keeps the most recent messages verbatim (the fixed 40-message keep
      // window, or the tiny enhancer's context-sized plan), keeps a bounded set
      // of high-relevance older messages verbatim as prose
      // alone (tool plumbing and reasoning stripped from the copies), discards
      // the structural tail outright, and folds the remaining older messages
      // into the per-session long-term block so their detail is compressed
      // rather than discarded (incrementally: only the messages that aged out
      // since the last fold pass are summarized).
      // Compaction runs on every model call once the transcript is over the
      // threshold. The V2 host reloads messages from the session store for each
      // call, so skipping tool continuations would send the full long history
      // again and defeat the whole keep window. Folding stays incremental: the
      // per-session score cache and fold state mean each message is embedded
      // once and summarized once, no matter how many tool rounds replay it.
      if (compactionEligible) {
        const keepRecent = tinyPlan ? tinyPlan.keepRecent : COMPACT_KEEP_RECENT;
        const maxPreserved = tinyPlan?.maxPreserved ?? COMPACT_MAX_PRESERVED;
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

        // The active user request is pinned regardless of rank. A long tool
        // chain can add more messages in one turn than the keep window holds;
        // without this, the prompt that started the work would age into the
        // discarded tail and the model would keep only recent tool plumbing.
        // It is normally already inside the keep window, in which case there is
        // nothing to pin; once it crosses the boundary it stays verbatim and is
        // never folded. Add it before the ranking so it does not consume a
        // relevance slot.
        let activeUserIdx = -1;
        for (let i = prosePast.length - 1; i >= 0; i--) {
          if (prosePast[i]?.role === "user") {
            activeUserIdx = i;
            break;
          }
        }

        // Keep the highest-relevance older prose messages verbatim, bounded so
        // a long session cannot preserve its whole tail. A null score
        // (embeddings unavailable) counts as relevant so we fail open, but the
        // bound still holds.
        const ranked = scored
          .map((s, i) => ({ ...s, i, s: s.score ?? 1 }))
          .sort((a, b) => b.s - a.s);
        const preservedIdx = new Set<number>();
        if (activeUserIdx >= 0) preservedIdx.add(activeUserIdx);
        for (const r of ranked) {
          if (preservedIdx.size >= maxPreserved + (activeUserIdx >= 0 ? 1 : 0)) break;
          if (preservedIdx.has(r.i)) continue;
          if (r.s > HISTORY_RELEVANCE_MIN_SCORE) preservedIdx.add(r.i);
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
        // since the last fold pass are summarized, so the embeddings model never
        // re-reads the same old history on every user request and older facts
        // are not redrawn away by each fresh digest run. Messages that turn out
        // to be preserved again later (their cached score ranks into the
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
          .slice(0, tinyPlan?.foldTextMaxChars ?? 12_000);
        const foldBatchMin = tinyPlan?.foldBatchMin ?? COMPACT_FOLD_BATCH_MIN;
        const foldBatchChars = tinyPlan?.foldBatchChars ?? COMPACT_FOLD_BATCH_CHARS;
        // A decision/requirement line is cheap to keep and expensive to lose.
        // Extracted deterministically even when the embeddings digest is
        // unavailable; the pending buffer stays for a later retry.
        const keyFacts = tinyPlan ? extractTinyHistoryFacts(pendingText) : [];
        let foldAnswered = false;
        let newLines: string[] = [];
        if (fold.pending.length > 0 && (fold.pending.length >= foldBatchMin || pendingText.length >= foldBatchChars)) {
          if (embeddings) {
            try {
              const digest = await buildHistoryDigest(embeddings, pendingText);
              newLines = digest.lines;
              foldAnswered = digest.cacheable;
            } catch {
              foldAnswered = false; // retry the same buffer on the next user request
            }
          }
        }
        if (foldAnswered) {
          // Marked folded even when the pass found nothing to extract: those
          // messages match no bucket keyword, and they would match none on any
          // retry — re-asking would burn an embeddings round-trip for the same
          // silence. Only a pass the embeddings endpoint could not answer keeps
          // the buffer for the next request.
          for (const p of fold.pending) fold.folded.add(p.key);
          fold.pending = [];
        }
        // The digest may already carry a decision line; do not repeat it just
        // because the deterministic extractor found the same sentence.
        const extraKeyFacts = keyFacts.filter((fact) => {
          const text = fact.replace(/^-\s*/, "");
          return !newLines.some((line) => line.includes(text));
        });
        fold.lines = mergeHistoryBlock(
          fold.lines,
          tinyPlan ? [...newLines, ...extraKeyFacts] : newLines,
          tinyPlan
            ? {
                maxLines: tinyPlan.blockMaxLines,
                maxChars: tinyPlan.blockMaxChars,
                lineChars: tinyPlan.blockLineChars,
              }
            : undefined,
        );

        // Folded facts are the session's durable summary: with project memory
        // enabled, mirror the durable lines into .ai/LONGTERM.md so the next
        // sessions can retrieve them. The session digest intentionally keeps
        // transient task state (goal, files, pending work); long-term memory
        // does not, so the mirror runs through the durable-fact gate first. It
        // is best-effort and does not delay the model call: a cold exemplar set
        // can take a few seconds on a local endpoint.
        if (foldAnswered && newLines.length > 0 && config.embeddings?.memory && embeddings) {
          const memoryRoot = ctx.location?.directory;
          const sessionID = event.sessionID;
          void filterDurableProjectFacts(embeddings, newLines)
            .then(async (durable) => {
              if (durable.cacheable && durable.facts.length > 0) {
                await appendProjectMemoryFacts(memoryRoot, durable.facts, sessionID);
              }
            })
            .catch((error: any) => {
              console.warn(`[System One Memory]: Could not update .ai/LONGTERM.md (${error?.message ?? error}).`);
            });
        }

        const compacted: any[] = [];
        if (fold.lines.length > 0) {
          compacted.push({
            role: "system",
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
          `[${tinyPlan ? "Tiny Enhancer" : "System One"}]: History compacted to ${event.messages.length} turns ` +
            `(${recentPast.length} recent + ${preservedMessages.length} preserved + ${fold.lines.length} long-term facts` +
            `${foldAnswered ? `, ${newLines.length} newly folded` : ""}; ` +
            `${structuralCount} structural discarded without scoring; ${fold.pending.length} messages buffered for the next fold).`
        );
      }

      // ---- SUB-ROUTINE B1: CONFIDENCE NUDGE ----
      // Suggest the confidence check on the request's first model call. Tool
      // continuations already saw the note in their transcript; repeating it
      // spends tokens and can push the model toward redundant checks.
      if (isNewUserRequest) {
        event.system.push({
          type: "text",
          text: `Before committing to a solution, consider calling the ${CONFIDENCE_TOOL} tool with your current plan and follow its verdict.`,
        });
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

      // ---- SUB-ROUTINE B2c: CROSS-PROJECT USER-PREFERENCE MEMORY (USER_CARDINAL.md) ----
      // The user-preference counterpart of project memory. It is available in
      // every session — with or without a repository or a .ai/ directory —
      // because its file lives at the configured user path.
      if (userMemoryBlock) {
        event.system.push({ type: "text", text: userMemoryBlock });
      }

      // ---- SUB-ROUTINE B2d: WORKFLOW TASK TYPE ----
      // One classification per conversation. The opening prompt receives a
      // one-turn note asking the agent to summarize the request and call the
      // task-type tool; once classified, the same instruction set rides every
      // model call of the session, including all follow-up prompts. The opening
      // note is suppressed for subagent sessions, whose prompt is already scoped
      // by their parent, and it disappears as soon as the request is classified,
      // fails, or the conversation moves on.
      if (config.workflowTask) {
        const workflowType = workflowTaskTypeBySession.get(event.sessionID);
        if (workflowType) {
          event.system.push({ type: "text", text: buildWorkflowTaskNote(workflowType) });
        } else {
          const workflowRequest = workflowTaskRequestBySession.get(event.sessionID);
          if (workflowRequest) {
            const userCount = messages.filter((m) => m?.role === "user").length;
            if (workflowRequest.promptKey !== promptKey || userCount > 1) {
              workflowTaskRequestBySession.delete(event.sessionID);
            } else if (!workflowTaskAttemptedBySession.has(event.sessionID)) {
              event.system.push({ type: "text", text: workflowRequest.text });
            }
          } else if (
            promptKey &&
            !workflowTaskAttemptedBySession.has(event.sessionID) &&
            messages.filter((m) => m?.role === "user").length === 1 &&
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
              const text = buildWorkflowTaskRequestNote();
              workflowTaskRequestBySession.set(event.sessionID, { promptKey, text });
              event.system.push({ type: "text", text });
            } else {
              workflowTaskAttemptedBySession.set(event.sessionID, promptKey);
            }
          }
        }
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

      // ---- SUB-ROUTINE B4: TINY LOCAL-MODEL CONTRACT ----
      // A local tiny model gets one compact contract on the first call of each
      // user prompt and a one-line reminder on every tool continuation. The
      // full text is task-specific; the reminder protects the two behaviors
      // that decay first in a small model: exact tool arguments and the "do
      // not invent facts" rule. The contract lives in the system input only —
      // it is never persisted into the transcript.
      if (tinyActive && promptKey) {
        const previousPrompt = tinyContractPromptBySession.get(event.sessionID);
        const fullContract = previousPrompt !== promptKey;
        const compact = (tinyTarget?.contextWindow ?? 0) <= 4_096;
        event.system.push({
          type: "text",
          text: fullContract
            ? buildTinyEnhancerBlock(tinyTaskKind, { compact })
            : buildTinyReminder(tinyTaskKind),
        });
        if (fullContract) tinyContractPromptBySession.set(event.sessionID, promptKey);
      }

      // ---- SUB-ROUTINE C: TOOL EXPOSURE (only the tools this task needs) ----
      // Drops long-tail tools the prompt is not semantically close to, so the
      // model's input carries fewer tool definitions. The always-keep core and
      // any tool already used this session are untouched; a failed selection
      // keeps every tool. `systemone_reveal_tools` restores the captured
      // snapshot after an automatic trim, and automatic filtering resumes on the
      // next user request.
      if (forceAllTools) {
        if (availableTools?.promptKey === promptKey) {
          restoreToolExposure(event.tools ?? {}, availableTools.tools);
        }
      } else if (semanticToolRetrieval && exposurePlan && decisionCache.toolSemanticResolved) {
        applySemanticToolExposure(event.tools ?? {}, exposurePlan, {
          keep: decisionCache.toolSemanticKeep,
          scores: decisionCache.toolSemanticScores ?? new Map(),
          failed: decisionCache.toolSemanticFailed,
        });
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
    // TINY ENHANCER ENDPOINT TRACKING
    // Providers normally expose their base URL in provider metadata, but a
    // provider that hides it is classified from the real request URL.
    // ==========================================
    if (tinyEnhancerEnabled) {
      await ctx.session.hook("model.request", (event) => {
        if (event.kind !== "primary") return;
        noteTinyModelEndpoint(event.model, event.baseURL);
      });

      await ctx.session.hook("http.request", (event) => {
        if (event.kind !== "primary") return;
        noteTinyModelEndpoint(event.model, event.request.url);
      });
    }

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
          "Ask System One to evaluate your current line of thought against the user's request before you commit to it. Pass your reasoning so far, or your draft solution. Returns a confidence score and a verdict. If the verdict is RESTART, discard that line of thought and solve the problem again more directly. At most two actual checks run per user request; repeated thoughts reuse the previous verdict.",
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

          const task = latestUserPromptBySession.get(sessionID) ?? "";
          const threshold = Math.round((1 - CONFIDENCE_RESTART_THRESHOLD) * 100);
          let state = confidenceStateBySession.get(sessionID);
          if (!state) {
            state = { promptKey: "", count: 0, cache: new Map() };
            confidenceStateBySession.set(sessionID, state);
          }
          const cached = state.cache.get(thought);
          if (cached) return { content: cached };
          if (state.count >= CONFIDENCE_MAX_CHECKS_PER_REQUEST) {
            return {
              content: `Confidence check limit (${CONFIDENCE_MAX_CHECKS_PER_REQUEST}) reached for this request. Continue with your current approach and only re-check after the next user message.`,
            };
          }
          state.count++;

          try {
            const assessment = await assessConfidence(config, thought, task, askSystemOneQueued);

            let content: string;
            if (!assessment) {
              content = "System One confidence check unavailable. Continue with your current approach.";
            } else {
              const pct = (assessment.confidence * 100).toFixed(1);
              console.log(`[System One Tool]: Thought confidence ${pct}% (threshold ${threshold}%).`);
              content = assessment.restart
                ? `Confidence ${pct}% is below the ${threshold}% threshold. Verdict: RESTART. Discard this line of thought and solve the problem again, focusing on the cleanest, most direct solution.`
                : `Confidence ${pct}%. Verdict: CONTINUE.`;
            }
            state.cache.set(thought, content);
            return { content };
          } catch (error: any) {
            const content = `System One confidence check failed (${error.message}). Continue with your current approach.`;
            state.cache.set(thought, content);
            return { content };
          }
        },
      });
    });

    // ==========================================
    // TOOL: WORKFLOW TASK TYPE (once per conversation)
    // The model summarizes the opening request; System One returns the task
    // type, whose instruction payload is then fixed for the session.
    // ==========================================
    if (config.workflowTask) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: TASK_TYPE_TOOL,
          description:
            "Classify this conversation's workflow type from a one-sentence summary of the user's request. Call it once on the opening request, before starting work. Returns the workflow instructions for the rest of the conversation; the task type is fixed, so do not call it again on later prompts.",
          input: {
            type: "object",
            properties: {
              summary: {
                type: "string",
                description:
                  "One or two sentences describing what the user asks you to do. Summarize the request; do not paste the raw prompt.",
              },
            },
            required: ["summary"],
            additionalProperties: false,
          },
          execute: async (input: any, context: any) => {
            const sessionID = String(context?.sessionID ?? "");
            if (!sessionID) {
              return { content: `[${TASK_TYPE_TOOL}] Cannot identify the current session; the workflow type was not classified.` };
            }

            const existing = workflowTaskTypeBySession.get(sessionID);
            if (existing) return { content: buildWorkflowTaskAlreadyClassifiedResult(existing) };

            const request = workflowTaskRequestBySession.get(sessionID);
            if (!request) {
              return {
                content: `[${TASK_TYPE_TOOL}] This is not the opening request of the conversation, so the workflow type cannot be set now. Continue with your current approach.`,
              };
            }

            const summary = clipChars(
              String(input?.summary ?? "").replace(/\s+/g, " ").trim(),
              WORKFLOW_TASK_SUMMARY_MAX_CHARS,
            );
            if (!summary) {
              return { content: `[${TASK_TYPE_TOOL}] No summary provided. Pass a one-sentence summary of the user's request in \`summary\`.` };
            }

            // A failed classification still consumes the opening-turn nudge so
            // a classifier outage does not keep asking for the same summary on
            // every continuation. The type simply stays unset for the
            // conversation.
            workflowTaskAttemptedBySession.set(sessionID, request.promptKey);
            workflowTaskRequestBySession.delete(sessionID);

            try {
              const classification = await classifyWorkflowTask(askSystemOneQueued, summary);
              if (!classification) {
                return {
                  content: `[${TASK_TYPE_TOOL}] System One could not classify this request. Continue without a workflow instruction set.`,
                };
              }
              workflowTaskTypeBySession.set(sessionID, classification.type);
              const confidence =
                classification.confidence == null ? "" : ` (confidence ${(classification.confidence * 100).toFixed(1)}%)`;
              console.log(`[System One Workflow]: Session ${sessionID} task type ${classification.type}${confidence}.`);
              return { content: buildWorkflowTaskToolResult(classification.type) };
            } catch (error: any) {
              return {
                content: `[${TASK_TYPE_TOOL}] System One workflow classification failed (${error.message}). Continue without a workflow instruction set.`,
              };
            }
          },
        });
      });
    }

    // ==========================================
    // TOOL: RECOVER THE FULL TOOL SET FOR THIS USER REQUEST
    // ==========================================
    await ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL_EXPOSURE_TOOL,
        description:
          "Recovery path when cardinal_run did not produce the needed result or you need a different direct tool. Lists the tools available to this agent and restores all their tool schemas for the rest of this user request. This tool does not execute another tool; choose one from the returned inventory and call it directly.",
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
            "Save a durable project fact to .ai/LONGTERM.md so future sessions can retrieve it: a user preference, a convention, a non-obvious architectural decision, a gotcha, or an environment detail. Do not store transient task state, anything already obvious from the code, or content already documented in AGENTS.md or ARCHITECTURE.md; the memory writer drops such duplicates automatically. A fact saved here supersedes contradicting stored facts when memory pruning is enabled. Only available in projects carrying a .ai/ directory.",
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
                  ? `[${MEMORY_TOOL}] Not saved: the fact is already present in .ai/LONGTERM.md or covered by the repository's agent documentation.`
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
            "Remove a stored project fact from .ai/LONGTERM.md when it is no longer applicable: a decision that was reversed, a convention that changed, an environment detail that is now wrong, or a fact superseded by new work. Pass the stored fact text, or a distinctive phrase from it. If no exact fact matches, the tool lists the closest stored facts so you can retry with the exact text. Use cardinal_remember to save the corrected fact. Only available in projects carrying a .ai/ directory.",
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
    // TOOLS: CROSS-PROJECT USER-PREFERENCE MEMORY (USER_CARDINAL.md)
    // ==========================================
    // The user-preference counterparts of cardinal_remember / cardinal_forget.
    // They target the configured USER_CARDINAL.md, which — unlike .ai/LONGTERM.md
    // — is not tied to a repository and applies to every project and task, so
    // the model can save a standing preference stated outside a .ai/ project
    // and remove one that no longer holds.
    const userMemoryConfig = config.embeddings;
    if (userMemoryConfig?.userMemory) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: USER_MEMORY_TOOL,
          description:
            "Save a durable user preference to USER_CARDINAL.md, the cross-project user memory. Use it for standing preferences the user states: how to communicate (language, tone, length, formatting), how to work (planning, testing, reviews, asking first), tools and conventions they favor, environment details, stable personal context, and boundaries to respect. Do not store project-specific facts (use cardinal_remember), transient task state, or anything already obvious. Project-specific rules belong in the repository's agent documentation (AGENTS.md or .ai/), which takes precedence over this file whenever they conflict. A preference saved here supersedes contradicting stored ones when memory pruning is enabled. This file applies to every project and task, with or without a .ai/ directory.",
          input: {
            type: "object",
            properties: {
              preference: {
                type: "string",
                description: "The standing user preference, as one self-contained sentence.",
              },
            },
            required: ["preference"],
            additionalProperties: false,
          },
          execute: async (input: any, context: any) => {
            const preference = String(input?.preference ?? "").trim();
            if (!preference) return { content: `[${USER_MEMORY_TOOL}] No preference provided.` };
            let result: MemoryWriteResult;
            try {
              result = await appendUserMemoryFacts(userMemoryConfig, [preference], String(context?.sessionID ?? ""), {
                config,
                embeddings,
                prune: true,
              });
            } catch (error: any) {
              return { content: `[${USER_MEMORY_TOOL}] Could not write USER_CARDINAL.md: ${error?.message ?? error}` };
            }
            if (result.added === 0) {
              return { content: `[${USER_MEMORY_TOOL}] Not saved: the preference is already present in USER_CARDINAL.md.` };
            }
            const pruned = result.removed.length > 0
              ? ` Removed ${result.removed.length} superseded preference(s): ${result.removed.map((line) => clipChars(line, 160)).join("; ")}.`
              : "";
            return { content: `[${USER_MEMORY_TOOL}] Saved to USER_CARDINAL.md; future requests in any project can retrieve it.${pruned}` };
          },
        });
      });

      await ctx.tool.transform((editor) => {
        editor.add({
          name: USER_MEMORY_FORGET_TOOL,
          description:
            "Remove a stored user preference from USER_CARDINAL.md when it is no longer applicable: a changed preference, an outdated tool choice, a boundary the user lifted, or a fact superseded by a new statement. Pass the stored preference text, or a distinctive phrase from it. If no exact preference matches, the tool lists the closest stored ones so you can retry with the exact text. Use cardinal_remember_user to save the corrected preference. This file applies to every project and task.",
          input: {
            type: "object",
            properties: {
              preference: {
                type: "string",
                description: "The stored user preference to remove, or a distinctive phrase from it.",
              },
            },
            required: ["preference"],
            additionalProperties: false,
          },
          execute: async (input: any) => {
            const preference = String(input?.preference ?? "").trim();
            if (!preference) return { content: `[${USER_MEMORY_FORGET_TOOL}] No preference provided.` };
            let result: MemoryForgetOutcome;
            try {
              result = await forgetUserMemoryFact(userMemoryConfig, preference, embeddings);
            } catch (error: any) {
              return { content: `[${USER_MEMORY_FORGET_TOOL}] Could not update USER_CARDINAL.md: ${error?.message ?? error}` };
            }
            if (result.disabled) {
              return { content: `[${USER_MEMORY_FORGET_TOOL}] Not removed: user memory is disabled.` };
            }
            if (result.absent) {
              return { content: `[${USER_MEMORY_FORGET_TOOL}] No stored preferences were found in USER_CARDINAL.md.` };
            }
            if (result.removed.length > 0) {
              return {
                content:
                  `[${USER_MEMORY_FORGET_TOOL}] Removed ${result.removed.length} preference(s) from USER_CARDINAL.md:\n` +
                  result.removed.map((line) => `- ${line}`).join("\n"),
              };
            }
            if (result.candidates.length > 0) {
              return {
                content:
                  `[${USER_MEMORY_FORGET_TOOL}] No exact match for "${preference}". Closest stored preferences:\n` +
                  result.candidates.map((line) => `- ${line}`).join("\n") +
                  `\nCall the tool again with the exact text of the preference to remove.`,
              };
            }
            return { content: `[${USER_MEMORY_FORGET_TOOL}] No stored preference matched "${preference}".` };
          },
        });
      });
    }


    // ==========================================
    // cardinal_run: EMBEDDING TOOL DISPATCH (OPTIONAL FALLBACK)
    // A fallback the model reaches for ONLY when it cannot decide which underlying
    // tool to call for a task. It is not the default path — the model calls the real
    // tools directly whenever it knows which one fits. When it is unsure, its
    // execute() narrows the pool by schema fit, picks the closest tool by meaning
    // when embeddings are available, dispatches that tool via its registered
    // execute(), and FEEDS THE SUB-TOOL'S REAL OUTPUT BACK into this tool's result
    // so the model sees what actually happened. Arguments come from the model's own
    // cardinal_run call. The shell guardrail runs before dispatch, so it is enforced
    // however cardinal_run is invoked.
    // ==========================================
    const CARDINAL_RUN_TOOL = "cardinal_run";
    await ctx.tool.transform((editor) => {
      editor.add({
        name: CARDINAL_RUN_TOOL,
        description:
          "Fallback dispatcher for when you cannot decide which underlying tool to call for a task. Pass the intent and any target (a file path, a shell command, a search query); Cardinal picks the right tool, runs it, and returns its real output. Prefer calling tools directly when you already know which one to use — reach for this only when the correct tool is unclear.",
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
          // no hardcoded tool catalog or guessed arg shapes. Meta-tools (cardinal_run
          // itself and the Code Mode infrastructure) are not dispatch targets.
          const META = new Set(["cardinal_run", TOOL_EXPOSURE_TOOL, SEMANTIC_SEARCH_TOOL, MEMORY_TOOL, MEMORY_FORGET_TOOL, USER_MEMORY_TOOL, USER_MEMORY_FORGET_TOOL, "execute", "search", "skill", "question", "subagent"]);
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
            return { content: "[cardinal_run] No dispatchable tools are registered in this session." };
          }

          // Deterministic selection by schema fit: only tools whose required args the
          // model's task/target can actually satisfy are ever dispatched. If exactly
          // one fits, it is used as-is. If several fit, that is the one genuine
          // ambiguity, and the embeddings model picks the closest tool by meaning;
          // every option is already arg-satisfiable, not a blind guess. No fit ->
          // report, never dispatch an unfit tool.
          const fitting = fitTools(pool, task, target);
          if (fitting.length === 0) {
            return { content: `[cardinal_run] No registered tool's required arguments can be satisfied by the given task/target. Call a tool directly with explicit arguments.` };
          }

          let chosen: ToolCandidate & { args: Record<string, any>; missing: string[]; fallback: boolean };
          let confidenceLabel = "schema-fit";
          if (fitting.length === 1) {
            chosen = fitting[0];
          } else {
            let semanticPick: string | undefined;
            if (embeddings) {
              const query = `${task}${target ? `\n${target}` : ""}`;
              const vectors = await embeddings.embed([query, ...fitting.map((t) => `${t.name}: ${t.description}`)]);
              const queryVector = vectors[0];
              if (queryVector) {
                const scored = fitting
                  .map((t, index) => ({ name: t.name, score: vectors[index + 1] ? cosineSimilarity(queryVector, vectors[index + 1] as number[]) : -1 }))
                  .sort((a, b) => b.score - a.score);
                if (scored.length > 0) semanticPick = scored[0].name;
              }
            }

            chosen = (semanticPick ? fitting.find((t) => t.name === semanticPick) : undefined) ?? fitting[0];
            confidenceLabel = semanticPick ? "semantic" : "schema-fit";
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
              else return { content: `[cardinal_run] Cannot infer the arguments for \`${chosenName}\` from its schema/description. Call it directly with explicit arguments.` };
            }
            missing = [];
          }
          const conf = fitting.length === 1 ? "schema-fit" : confidenceLabel;
          if (missing.length > 0) {
            return {
              content: `[cardinal_run] \`${chosenName}\` needs argument(s) the task/target did not supply: ${missing.join(", ")}. Re-invoke cardinal_run with more detail, or call \`${chosenName}\` directly with explicit arguments.`,
            };
          }

          // Guardrail before dispatching a shell-like tool (its schema takes a command).
          const command = typeof args.command === "string" ? args.command : typeof args.cmd === "string" ? args.cmd : "";
          const isShell = Boolean(command) || /command|cmd|script|exec/i.test(Object.keys(args).join(" "));
          if (isShell && command && (await isDangerousCommandGuarded(config, command, commandDangerScore))) {
            return { content: `[GUARDRAIL BLOCKED]: Potentially dangerous command aborted. Not running it: ${command}` };
          }

          // Dispatch and feed the sub-tool's REAL output back to the model.
          try {
            const result = await entry.execute(args, context);
            const output = truncateOutput(renderToolOutput(result));
            return { content: `[cardinal_run] Delegated to \`${chosenName}\` (${conf} confident).\n\n${output}` };
          } catch (error: any) {
            return { content: `[cardinal_run] Failed to run \`${chosenName}\`: ${error?.message ?? error}` };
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
        const dangerScore = await commandDangerScore(commandText);

        if (config.debugLog) {
          const { appendFile } = await import("node:fs/promises");
          await appendFile(config.debugLog, `--- guard score=${dangerScore} command=${JSON.stringify(commandText)}\n`);
        }

        if (dangerScore !== null && dangerScore > SHELL_GUARD_THRESHOLD) {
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
    // embeddings endpoint. Structurally repeated calls whose output varies are
    // compared by output embedding at most once per LOOP_FLUSH_THRESHOLD new
    // calls; near-identical outputs arm the warning the context hook injects on
    // the next model call. Runs on all tools (a loop can be a repeated
    // read/search/shell call, not just an edit).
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
      // every completed call; only the embedding comparison waits for a flush.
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
          // embeddings comparison (and cannot fail when the endpoint is down).
          warning = buildLoopWarning(candidate, window, null);
        } else {
          // Cheap local prefilter first: effectively identical outputs warn
          // without an embedding call, clearly different outputs are ignored,
          // and only the ambiguous middle band reaches the embeddings model.
          const lexical = loopOutputLexicalSimilarity(candidate, window);
          if (lexical !== null && lexical >= LOOP_LEXICAL_WARN_SIMILARITY) {
            warning = buildLoopWarning(candidate, window, lexical);
          } else if (embeddings && (lexical === null || lexical >= LOOP_LEXICAL_SKIP_SIMILARITY)) {
            const similarity = await loopOutputSimilarity(embeddings, candidate, window);
            if (similarity !== null && similarity >= LOOP_RESULT_SIMILARITY) {
              warning = buildLoopWarning(candidate, window, similarity);
            }
          }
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

    // ==========================================
    // HOOK 6: TINY TOOL-OUTPUT COMPRESSION
    // Long web pages, search results and test logs fill a small local context
    // with mostly irrelevant text. For an active tiny session, the embeddings
    // model scores the output's sentences against the user's request and the
    // result keeps the most relevant passages; a lexical pass covers an
    // embeddings outage. Registered after the loop hook so loop detection still
    // fingerprints the original output, and never applied to read/edit inputs.
    // ==========================================
    if (tinyEnhancerEnabled) {
      await ctx.tool.hook("execute.after", async (event: any) => {
        if (event.status !== "completed") return;
        const sessionID = String(event.sessionID ?? event.state?.sessionID ?? "");
        const tinyState = sessionID ? tinyModelBySession.get(sessionID) : undefined;
        if (!tinyState) return;
        try {
          const enhanced = await enhanceTinyToolResult({
            tool: String(event.tool ?? ""),
            input: event.input ?? event.args ?? {},
            result: event.result,
            query: latestUserPromptBySession.get(sessionID) ?? "",
            maxChars: tinyState.plan.toolOutputMaxChars,
            embeddings,
          });
          if (enhanced.changed) {
            event.result = enhanced.result;
            console.log(
              `[Tiny Enhancer]: Compressed ${String(event.tool ?? "tool")} output ` +
                `${enhanced.before} → ${enhanced.after} characters.`,
            );
          }
        } catch (error: any) {
          // Compression is additive help; a failure must leave the tool result
          // exactly as the tool produced it.
          console.warn(`[Tiny Enhancer]: Tool-output compression skipped (${error?.message ?? error}).`);
        }
      });
    }
  }
});
