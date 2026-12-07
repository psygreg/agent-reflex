# agent-reflex — Architecture

> Companion to `AGENTS.md` (rules) — this document describes *how the project is structured*, not *how to work in it*.

## 1. What agent-reflex is

agent-reflex is an **OpenCode V2 plugin** that puts an **embeddings model** in the agent loop and keeps a small **System One decision model** for safety-critical checks. The embeddings model drives orchestration: complexity, tool exposure, history compaction, skill suggestions, loop detection, memory, semantic search and answer caching. The decision model is asked typed `noul`/`choice` questions at `<baseURL>/systemone` for command danger and the confidence tool, and every classifier request is fitted to that model's context window before it is sent.

The runtime plugin is a small set of ESM modules loaded directly by OpenCode through `plugins/opencode/index.ts` — there is no build step. `index.ts` wires the hooks and tools; `provider.ts` holds provider/embeddings configuration and effort dialects; `decision.ts` holds the System One client, context-window budgeting, transcript utilities, compaction mechanics, tool-exposure planning, loop fingerprints, edit-check parsers and `reflex_run` helpers; `embed.ts` holds the embeddings client and every semantic feature; `enhancer.ts` holds the tiny local-model layer (local gate, task router, contracts, compaction plan and extractive tool-output compression). The repository also ships an annotated configuration reference and an agent skill that briefs other agents and explains the plugin options; installation is handled only by OpenCode's plugin manager.

| Capability | Trigger | Input | Effect |
|---|---|---|---|
| Complexity and effort | First model call of each user request | Embedding nearest exemplars | Selects `simple` / `medium` / `high`, sets `maxTokens` and the model's own effort fields, and recommends the confidence tool on medium/high |
| History compaction | Every model call whose history exceeds the plan threshold (48 messages by default) | Embedding similarity per old prose message, embedding-selected digest facts | Keeps a recent window, pins the active user request, preserves bounded high-relevance prose, folds the rest into a compact structured digest |
| Tiny local-model enhancer | Every model call whose main model is served locally (`tinyEnhancer`, default on) | Provider/observed base URL, embeddings task routing, lexical rules, typed decision fallback, embeddings passage scoring | Injects a task contract with a final output rule (reminder on continuations), compacts every round with a 16k-capped plan, and extractively compresses long web/search/shell outputs; remote models are untouched |
| Tool exposure | Each user request | Embedding top-k over tool name + description | Removes tool schemas the task cannot use while keeping the core toolset |
| Skill suggestions | Initial prompt of a conversation | Embedding similarity per skill description | Injects the top matching skills for the model to load through the `skill` tool |
| Project orientation note | Initial prompt of a conversation | Filesystem stat + configured features | Points the model at `AGENTS.md` / `.ai/` and advises `semantic_search`, once before work starts |
| Long-term project memory | Requests in a repository with `.ai/` | Embeddings retrieval plus a durable-fact gate on writes | Injects the closest `.ai/LONGTERM.md` chunks, captures only durable project facts in the background (session-bound narration, progress, commands and task state are rejected by a lexical filter and an embedding category classifier), and removes facts superseded by an explicit `reflex_remember` |
| Memory forget | `reflex_forget` tool call | Exact/substring match, then embeddings candidates | Deletes a stored fact that is no longer applicable; semantic similarity only points at the exact text, it never deletes by itself |
| Cross-project user memory | Every request, with or without a repository/`.ai/` | Embeddings retrieval plus a durable-preference gate on writes | Injects the closest `USER_REFLEX.md` preference chunks, captures only standing preferences from the user's own turns in the background (narration, task progress, logs, code and project knowledge are rejected by a shape filter and an embedding category classifier), heals stale noise written by older plugin versions, and removes preferences superseded by an explicit `reflex_remember_user`; repository instructions (`AGENTS.md`, `.ai/`) always win a conflict |
| User memory forget | `reflex_forget_user` tool call | Exact/substring match, then embeddings candidates | Deletes a stored user preference that is no longer applicable; semantic similarity only points at the exact text, it never deletes by itself |
| Semantic search | `semantic_search` tool call | Embeddings top-k | Returns the closest code/docs chunks with file paths and line ranges |
| Semantic answer cache | Opening turn of a conversation | Embeddings near-duplicate check | Returns a stored plain-text answer without contacting the provider; off by default |
| `reflex_run` dispatch | Model calls the fallback tool | Deterministic schema fit, then embedding similarity | Runs the real underlying tool and feeds its output back |
| Shell guardrail | Permission evaluation for shell actions | Three-way local shell analyzer (`safe` / `dangerous` / `review`) over quoted segments, paths, redirections, wrappers and nested commands; structural risk markers from command heads and path operands (never raw search patterns); cached classifier request per exact command (`noul` policy block plus `choice` risk confirmation) | Allows proven development traffic and non-credential read-only exploration locally; a concrete dangerous shape is confirmed by the classifier; an unknown command is escalated only with a concrete structural risk marker; denies above 0.70 |
| Edit checks | After `edit` / `write` | Parser output only | Appends syntax notes to the tool result |
| Loop detection | After every completed tool call | Deterministic exact-repeat check, lexical prefilter, plus output-embedding similarity for ambiguous outputs | Injects a warning that tells the model to change approach |

## 2. Repository tree (annotated)

```
agent-reflex/
├── package.json              # npm package identity; exports["."] → plugins/opencode/index.ts
├── tsconfig.json             # ES2022, strict, noEmit; includes plugins/**/*.ts
├── plugins/opencode/
│   ├── index.ts              # Entry: Plugin.define, hook/tool wiring, agent-docs nudge
│   ├── provider.ts           # Presets, options, credentials, model catalog, effort dialects
│   ├── runtime.ts            # Shared inference gate across decision and embedding clients
│   ├── decision.ts           # System One client, context budget and transcript/dispatch primitives
│   ├── embed.ts              # Embeddings client and every semantic feature
│   └── enhancer.ts           # Tiny local-model gate, task contracts, aggressive compaction and output compression
├── opencode.example.jsonc    # Annotated configuration reference for every provider preset
├── README.md                 # User-facing capabilities, requirements and install instructions
├── .agents/
│   └── skills/agent-reflex/
│       └── SKILL.md          # Agent skill: capability brief + configuration guide (no installer)
├── .ai/                      # Agent guidance and auto-maintained project memory
│   ├── AGENTS.md
│   ├── ARCHITECTURE.md
│   └── LONGTERM.md
├── .github/FUNDING.yml
├── LICENSE                   # Apache-2.0
├── node_modules/             # Local dev dependencies (gitignored)
└── bun.lock                  # Local lockfile (gitignored)
```

## 3. Runtime flow

```
OpenCode loads the package entry
  package.json exports["."] = plugins/opencode/index.ts
  └─> Plugin.define({ id: "agent-reflex", setup(ctx) })          # index.ts
        ├─> resolveConfig(ctx.options)                            # provider.ts
        │     └─ missing model/baseURL → warn and disable orchestration
        ├─> resolveOpenCodeGoModel(...)                           # only when Go auto-selects a decision model
        ├─> attach Go account token resolver(s)                    # decision and/or embeddings
        ├─> createEmbeddingClient(...)                            # embed.ts; only when embeddings is configured
        ├─> ensureProjectMemoryFile(...)                          # embed.ts; only when memory + .ai/ exist
        ├─> ensureUserMemoryFile(...)                             # embed.ts; only when user memory is enabled
        └─> register hooks and tools:
              ctx.session.hook("context")        # per model call; tiny gate/contract/compaction
              ctx.aisdk.hook("language")         # optional answer-cache wrapper
              ctx.session.hook("model.request")  # tiny-model endpoint tracking (when enabled)
              ctx.session.hook("http.request")   # effort rewrite + endpoint tracking + optional debug log
              ctx.tool.transform(...)            # confidence, reveal, search, memory, reflex_run
              ctx.permission.hook("evaluate")    # shell guardrail
              ctx.tool.hook("execute.after")     # loop guard + edit checks + tiny output compression
```

### Per-request pipeline

```
First model call of a user request (context hook):
  1. Resolve the tiny local-model gate (provider base URL, observed endpoint; unknown = remote)
  2. Derive promptKey from the latest user message; create a new RequestDecisionCache
  3. Inject any armed loop warning
  4. Snapshot the unfiltered tool map
  5. Prefetch the request's embedding texts in one shared batch, then start the
       feature work in parallel:
       complexity nearest-exemplar classification + semantic tool retrieval
       + history relevance + project memory + user-preference memory + skill matching
       + tiny task routing (embeddings, lexical fallback, guarded decision fallback)
       (features join the prefetched in-flight entries or the cache)
  6. Await the embedding work, write verdicts into the request cache
  7. Compact history on every model call when it exceeds the plan threshold (tiny: window-sized)
  8. Apply the level's maxTokens; add the confidence note on medium/high on the first model call only
  9. Inject skill suggestions, retrieved memory, the project orientation note and the tiny contract
 10. Apply tool exposure last, so it has the final word on event.tools

Tool continuations of the same request:
  reuse the cached complexity/tool/skill/memory/tiny-task verdicts; a tiny session
  still re-checks history and receives the short tiny reminder instead of the full contract
```

Per-session decisions live in module-level maps for the lifetime of the plugin process (session orchestration state in `index.ts`; semantic caches in `embed.ts`). A restarted server or a resumed session in a new process starts with empty caches and re-derives them on the next request.

## 4. Module map — `plugins/opencode/`

The runtime is split by responsibility. `index.ts` is the only entry point and the orchestration layer; capability dependencies flow one way: `index.ts` → `enhancer.ts` / `provider.ts` / `decision.ts` / `embed.ts` / `runtime.ts`, with `enhancer.ts` → `decision.ts` / `embed.ts` / `provider.ts`, `embed.ts` → `decision.ts` → `provider.ts`, and both `embed.ts` and `decision.ts` → `runtime.ts`. No capability module imports `index.ts`.

| File | Role |
|---|---|
| `index.ts` | `Plugin.define` and `setup`: reads configuration, configures the shared inference gate, creates the shared embedding client, registers every hook and tool, owns per-session state, and keeps the stat-only agent-docs / semantic-search orientation note |
| `provider.ts` | Provider presets, plugin-option resolution, bearer-token resolution (including the OpenCode Go account resolver), embeddings defaults, complexity levels, and the per-request effort dialect of the primary model |
| `runtime.ts` | One cross-model inference gate: caps total in-flight requests, gives decision checks priority over embedding batches, and is configured at setup from the endpoint locality |
| `decision.ts` | System One client (safety/confidence only), local shell command analysis, classifier context-window discovery and budgeting, transcript utilities, compaction mechanics, tool-exposure planning, loop fingerprints, edit-check parser helpers and `reflex_run` dispatch helpers |
| `embed.ts` | OpenAI-compatible embeddings client and every feature built on it: complexity classification, semantic tool retrieval, history relevance and digest extraction, skill matching, semantic answer cache, project and user memory, durable-fact classification, memory supersession, semantic search and loop-output similarity |
| `enhancer.ts` | Tiny local-model gate (provider URL, observed request URL, context discovery), task router (embedding exemplars → lexical → typed decision fallback), compact task contracts/reminders, window-sized per-round compaction plan, and extractive web/search/shell output compression with a lexical fallback |

| Area | Module | Key symbols | Role |
|---|---|---|---|
| Provider presets | `provider.ts` | `ProviderPreset`, `PRESET_BASE_URLS`, `EMBEDDINGS_PRESET_BASE_URLS` | Maps the named presets (`llamacpp`, `ollama`, `lmstudio`, `typesafe`, `openrouter`, `vercel`, `opencode`, `opencode-go`) to default System One base URLs and OpenCode Go to its embeddings surface; `custom` requires an explicit `baseURL` |
| Configuration | `provider.ts` | `DecisionConfig`, `SystemOneConfig`, `EmbeddingsConfig`, `resolveDecisionConfig`, `resolveConfig`, `resolveEmbeddingsConfig`, `resolveEnv`, `clampNumber`, `isLocalHost`, `isAutoModelSelection` | Parses the `decision` and `embeddings` blocks, keeps only general features at the top level, resolves `{env:NAME}`, normalizes bounds, and derives feature defaults; legacy top-level model/feature keys are folded in per field with deprecation warnings |
| OpenCode Go catalog | `provider.ts` | `OPENCODE_GO_*`, `OpenCodeGoModelKind`, `catalogInputPrice`, `cheapestCatalogModel`, `openCodeGoCatalogUrl`, `resolveOpenCodeGoModel` | Reads the live Go model list, filters decision/embedding models by `type`, compares `cost.text.input.price`, and returns the cheapest model; an omitted/`auto`/`cheapest` model uses it, with known cheapest fallbacks when the catalog is unavailable |
| Inference gate | `runtime.ts` | `sharedInferenceGate`, `configureInferenceGate`, `InferenceKind` | One process-wide concurrency budget for both models; decision requests take priority over embedding batches |
| Credentials | `provider.ts` | `systemOneApiKey`, `systemOneHeaders`, `createOpenCodeGoTokenProvider`, `EmbeddingsConfig.resolveApiKey` | Configured key first, then the opt-in OpenCode account resolver for the decision and/or embeddings client; an unavailable credential leaves the request unauthenticated |
| Complexity / levels | `provider.ts`, `embed.ts` | `LEVEL_REQUEST`, `EffortLevel`, `classifyComplexitySemantically`, `COMPLEXITY_EXEMPLARS`, `hasUserEffortOverride`, `hasExplicitEffortOptions` | Maps a request to `simple`/`medium`/`high` by embedding nearest exemplars and detects user-selected variants or effort settings that must win |
| Effort dialects | `provider.ts` | `parseGlmModel`, `parseMimoModel`, `parseGeminiModel`, `parseQwenModel`, `parseKimiModel`, `parseGrokModel`, `parseMiniMaxModel`, `applyZaiLevel`, `applyOpenAiLevel`, `applyMimoLevel`, `applyGeminiLevel`, `applyQwenLevel`, `applyKimiLevel`, `applyGrokLevel`, `applyMiniMaxLevel`, `applyEffortToRequest`, `isAnthropicMessagesEndpoint`, `isOpenRouterUrl`, `OPENCODE_GO_URL`, `detectBackend`, `detectLocalServer`, `LOCAL_EFFORT` | Detects the requested model's dialect and rewrites each primary request in the fields that model actually accepts |
| Message utilities | `decision.ts` | `contentToText`, `proseOfMessage`, `isStructuralMessage`, `latestUserMessage`, `latestUserPromptKey`, `historyMessageKey`, `isFoldBlock`, `recentProseContext` | Normalizes transcript shapes and separates prose from tool/reasoning plumbing |
| System One client | `decision.ts` | `SystemOneQuestion`, `SystemOneAnswer`, `askSystemOneQuestions`, `askSystemOne`, `askSystemOneMany`, `askSystemOneManyChunked`, `createSystemOneDecisionClient`, `ShellCommandVerdict`, `classifyShellCommand`, `isClearlySafeShellCommand`, `hasShellRiskMarker`, `commandDangerQuestions`, `scoreCommandDanger`, `createDangerScoreCache`, `SHELL_GUARD_THRESHOLD`, `SHELL_GUARD_CONFIRM_THRESHOLD`, `assessConfidence`, `confidencePrompt`, `CONFIDENCE_MAX_CHECKS_PER_REQUEST`, `SYSTEMONE_MODEL_FAILURE_COOLDOWN_MS` | A three-way local shell analyzer (segments, quoted tokens, redirections, wrappers, paths and nested commands), typed `noul`/`choice` decision calls for safety/confidence, fallback model retry, protocol-error detection, a 60-second per-model circuit breaker, state-faithful single-request decisions for parallel checks, window-bounded batching and exact-command danger caching |
| Classifier context budget | `decision.ts` | `SYSTEMONE_*`, `classifierContextWindow`, `systemOneBudget`, `truncateClassifierText` | Discovers the decision model's context window from `contextWindow` or `/models`, derives a character budget, truncates state/questions, and splits batches by serialized request size |
| History compaction | `decision.ts`, `embed.ts` | `COMPACT_*`, `HistoryFoldState`, `preservedVerbatimCopy`, `withoutToolParts`, `dropOrphanToolParts`, `rankHistoryMessages`, `HISTORY_RELEVANCE_MIN_SCORE`, `buildHistoryDigest` | Per-model-call incremental fold of old prose into a bounded digest, active-user pinning and safe tool-call/result pairing; relevance and digest facts are embedding-selected |
| Skill suggestions | `decision.ts`, `embed.ts` | `SkillCandidate`, `SkillSuggestion`, `selectSkillsSemantically`, `skillSuggestionLine`, `buildSkillSuggestionBlock`, `loadedSkillIds`, `skillToolArgs` | Scores the skill catalog against the opening prompt with embeddings and nudges only matches the model has not loaded |
| Agent-docs / orientation note | `index.ts` | `AgentDocsFound`, `detectAgentDocs`, `buildAgentDocsNote`, `buildSemanticSearchNote`, `buildProjectNote` | Stat-only detection of root `AGENTS.md` / `.ai/`, the one-shot pointer note, and the semantic-search advice; skipped for subagent sessions |
| Long-term memory | `embed.ts` | `LONGTERM_HEADER`, `projectAIDirectory`, `ensureProjectMemoryFile`, `parseMemoryChunks`, `readMemoryFileChunks`, `readProjectMemory`, `retrieveMemoryFile`, `retrieveProjectMemory`, `queueMemoryWrite`, `appendMemoryFacts`, `appendProjectMemoryFacts`, `captureProjectMemory`, `scheduleProjectMemoryCapture`, `MEMORY_DURABILITY_CATEGORIES`, `MEMORY_DURABLE_MIN_SCORE`, `MEMORY_DURABLE_MIN_MARGIN`, `MEMORY_DURABLE_MAX_CANDIDATES`, `MEMORY_DURABLE_MAX_FACTS_PER_PASS`, `sessionBoundMemoryReason`, `projectMemoryCandidates`, `filterDurableProjectFacts`, `parseGuidanceUnits`, `findRedundantMemoryUnits`, `healProjectMemoryFile` | `.ai/LONGTERM.md` creation, chunking, retrieval, durable-fact capture through a lexical plus embedding durability gate, guidance-aware deduplicated writes, startup auto-heal and background capture; the generic file layer is shared with user memory |
| User memory | `provider.ts`, `decision.ts`, `embed.ts` | `USER_MEMORY_TOP_K`, `USER_MEMORY_MIN_SCORE`, `EmbeddingsConfig.userMemory*`, `USER_REFLEX_HEADER`, `USER_REFLEX_FILENAME`, `USER_MEMORY_PRECEDENCE_NOTE`, `memoryFileOfPath`, `defaultUserMemoryFile`, `resolveUserMemoryFile`, `ensureUserMemoryFile`, `retrieveUserMemory`, `appendUserMemoryFacts`, `captureUserPreferences`, `scheduleUserMemoryCapture`, `forgetUserMemoryFact`, `userPreferenceJunkReason`, `userPreferenceCandidates`, `USER_PREFERENCE_CATEGORIES`, `USER_PREFERENCE_MIN_SCORE`, `USER_PREFERENCE_MIN_MARGIN`, `USER_PREFERENCE_MAX_CANDIDATES`, `filterUserPreferenceFacts`, `userPreferenceEmbeddingTexts`, `DIGEST_BUCKET_PREFIXES`, `MEMORY_SECRET_CANDIDATE_RE`, `USER_MEMORY_CAPTURE_*`, `findRedundantUserMemoryUnits`, `healUserMemoryFile` | Cross-project `USER_REFLEX.md` preference memory: default Documents location, creation, durable-preference capture from the user's own turns through a shape filter plus embedding category gate, retrieval without any project/.ai gate, startup auto-heal and removal |
| Memory maintenance | `embed.ts` | `MemoryUnit`, `parseMemoryUnits`, `removeMemoryUnits`, `closestMemoryUnits`, `forgetProjectMemoryFact`, `forgetUserMemoryFact`, `pruneSupersededMemoryFacts`, `MEMORY_SUPERSEDE_*`, `MemoryWriteContext`, `MemoryWriteResult`, `MemoryForgetOutcome` | Line-preserving fact removal, the `reflex_forget` / `reflex_forget_user` paths with semantic candidates, and embedding-plus-language supersession on explicit writes |
| Semantic search | `embed.ts` | `SEARCH_*`, `SEARCH_CODE_SCORE_BOOST`, `SEARCH_INDEX_MAX_CHUNKS_PER_REFRESH`, `isSearchableFile`, `isCodeSearchPath`, `walkSearchableProject`, `chunkSearchText`, `refreshSearchIndex`, `semanticSearchProject` | Incremental in-memory index over project text with credential/vendor filtering, 1,800-character chunks and a code-file score prior; each refresh indexes a bounded number of new chunks and resumes on the next search |
| Embeddings client | `embed.ts` | `hashText`, `normalizeVector`, `cosineSimilarity`, `embeddingInput`, `nomicTaskPrefix`, `EmbeddingTask`, `EmbeddingRole`, `createEmbeddingClient`, `prefetch`, `EMBEDDINGS_PREFETCH_MAX_TEXTS`, `EMBEDDINGS_STABLE_CACHE_MAX`, `EMBEDDINGS_BATCH_SENTINEL` | OpenAI-compatible `POST <baseURL>/embeddings` client with model discovery (cheapest Go model on `opencode-go`, first `/models` entry elsewhere), task-aware Nomic prefixes, capped request-level prefetch, local-safe batching, batch-mode consistency for one-text requests, adaptive oversized-input retry, in-flight text coalescing, the shared inference gate, async account-credential headers, stable/transient cache tiers and cooldown |
| Semantic cache | `embed.ts` | `SEMANTIC_CACHE_*`, `SemanticCacheEntry`, `cachedRequestInfo`, `syntheticGenerateResult`, `syntheticTextStream`, `wrapLanguageModelWithSemanticCache` | Opening-turn near-duplicate answer reuse through the AISDK language-model wrapper |
| Tool exposure | `decision.ts`, `embed.ts` | `TOOL_CORE`, `ToolExposurePlan`, `planToolExposure`, `restoreToolExposure`, `SemanticToolSelection`, `selectToolsSemantically`, `applySemanticToolExposure` | Keeps the core, judges long-tail tools by embedding top-k, and restores the captured snapshot on demand |
| `reflex_run` dispatch | `decision.ts`, `index.ts` | `ToolCandidate`, `fitTools`, `inferPropsFromDescription`, `buildArgsFromSchema`, `renderToolOutput`, `truncateOutput`, `isDangerousCommandGuarded` | Schema-fit selection, embedding tie-break, guardrail, dispatch and output rendering; `index.ts` registers the tool |
| Loop detection | `decision.ts`, `embed.ts` | `LOOP_*`, `LOOP_LEXICAL_*`, `LoopCall`, `LoopCandidate`, `canonicalJson`, `loopCallKey`, `findExactLoop`, `findLoopCandidate`, `loopOutputLexicalSimilarity`, `loopOutputSimilarity`, `buildLoopWarning` | Deterministic repeated-call detection, a local lexical prefilter, and output-embedding similarity only for the ambiguous middle band |
| Edit checks | `decision.ts` | `EDIT_TOOLS`, `TS_EXTENSIONS`, `COMMAND_PARSERS`, `runParser`, `findSyntaxErrors` | Parser checks after edits (no semantic classifier check) |
| Tiny enhancer | `enhancer.ts` | `TinyTaskKind`, `TINY_TASK_EXEMPLARS`, `classifyTinyTaskSemantically`, `classifyTinyTaskLexically`, `classifyTinyTaskWithDecision`, `resolveTinyTask`, `resolveTinyModelTarget`, `noteTinyModelEndpoint`, `buildTinyEnhancerBlock`, `buildTinyReminder`, `tinyCompactionPlan`, `TINY_EFFECTIVE_CONTEXT_MAX`, `compressTinyToolOutput`, `enhanceTinyToolResult`, `isTinyCompressionTarget`, `replaceTinyToolResultText` | Local-only gate, task-specific contracts with a final output rule, a 16k effective compaction cap, extractive tool-output compression and result replacement |
| Plugin setup | `index.ts` | `Plugin.define`, `setup` | Wires configuration, embedding client, all hooks, all tools and per-session state |

## 5. Hook and tool surface

| Hook | When it runs | What this plugin does | Mutations |
|---|---|---|---|
| `ctx.session.hook("context")` | Before every model call | Computes request decisions, injects warnings/notes, compacts history, applies dynamic maxTokens and tool exposure | `event.messages`, `event.options.maxTokens`, `event.system`, `event.tools` |
| `ctx.session.hook("http.request")` | Before every primary provider request | Parses the body, detects the model dialect, rewrites effort fields, optionally appends the debug log | Replaces `event.request` with a rewritten body |
| `ctx.aisdk.hook("language")` | When OpenCode resolves a language model | Wraps the model with the semantic answer cache when enabled | `event.language` |
| `ctx.tool.transform` | Plugin setup | Registers the plugin's tools (below) | Tool registry |
| `ctx.permission.hook("evaluate")` | Before a permission action executes | Scores shell commands and denies dangerous ones | `event.effect`, `event.message` |
| `ctx.tool.hook("execute.after")` | After every completed tool call | Feeds the loop guard; runs syntax parser checks after `edit`/`write`; for an active tiny session compresses long web/search/shell output | Appends notes to `event.result.content`; replaces only the text portion of a compressed tool result; arms loop warnings |

The plugin registers up to eight tools:

| Tool | Registered when | Purpose |
|---|---|---|
| `systemone_check_confidence` | Always | Scores whether the model's current plan is circular or stuck, grounded in the user's request; returns `CONTINUE` or `RESTART` at a 75% confidence threshold. At most two actual checks run per user request; repeated thoughts reuse the cached verdict |
| `systemone_reveal_tools` | Always | Lists the request's captured tool pool and restores every schema removed by automatic exposure |
| `semantic_search` | `embeddings.search` | Semantic code/docs search with file paths and line ranges |
| `reflex_remember` | `embeddings.memory` | Appends an explicit durable fact to `.ai/LONGTERM.md`; with `memoryPrune` on, related facts that the new one supersedes (confirmed by embedding plus update/negation language) are removed |
| `reflex_forget` | `embeddings.memory` | Removes a stored fact by its text (exact or unique substring); when the wording differs, returns the closest stored facts so the model can retry with the exact text |
| `reflex_remember_user` | `embeddings.userMemory` | Appends an explicit standing user preference to the cross-project `USER_REFLEX.md`; with `memoryPrune` on, superseded preferences are removed |
| `reflex_forget_user` | `embeddings.userMemory` | Removes a stored user preference by its text; when the wording differs, returns the closest stored preferences |
| `reflex_run` | Always | Fallback dispatcher: chooses and runs the real underlying tool, then returns its output |

## 6. System One client (safety and confidence only)

The decision model no longer answers complexity, tool, history, skill or loop questions. It is asked typed questions for the safety-critical paths:

- the shell guardrail (`>` 0.70 denies the action) — a local analyzer classifies the command as `safe` (no model request), `dangerous` (a concrete destructive/exfiltration shape) or `review` (unknown). A `dangerous` command asks the `noul` block question and, unless that answer is already decisive, the `choice` risk question; a combined score at or above `SHELL_GUARD_CONFIRM_THRESHOLD` is promoted above the block threshold, so the classifier remains the authority that confirms the block. A `review` command is escalated only when `hasShellRiskMarker` finds a concrete structural risk signal; without one it is allowed. Search patterns and ordinary argument text are data, never file operands or risk markers, so grepping for `token`/`secret` does not look like a credential read,
- the command check before `reflex_run` dispatches a shell-like tool (the same staged check),
- the `systemone_check_confidence` tool — one `noul` circularity question grounded in the user's request.

All classifier traffic uses the same wire shape:

```json
{
  "model": "<classifier model>",
  "state": "<context>",
  "questions": {
    "id": { "type": "noul | choice | score", "instructions": "...", "criteria": "..." }
  }
}
```

- `noul` answers are read from `answers.<id>.noul`; `choice` answers carry `choice` and `probabilities`; `score` answers carry `score` and `probabilities`. Probabilities and `noul` values are clamped to `[0, 1]`.
- `askSystemOneQuestions` is the typed core: it fits the serialized request to the context budget, splits sets by the 4-question cap and by the serialized request size, and returns parsed answers by id. `askSystemOne`, `askSystemOneMany` and `askSystemOneManyChunked` are noul-only wrappers over it.
- A missing answer for an id is returned as absent, never as a false verdict; callers fail open.
- `askSystemOne` and `askSystemOneMany` retry once with `decision.fallbackModel` when the primary model gives no usable answer. A `null` or an omitted id is the fail-open signal; callers never treat silence as "no".
- `withModelFallback` opens a 60-second per-model circuit after a primary failure. Further checks skip the failed model and go straight to the fallback; after the cooldown the primary is probed again. A successful call closes that model's circuit. Both models being open makes later checks return `null` immediately instead of repeating timeouts. A `400`/`422` answer means the endpoint is alive but the question shape is unsupported (for example a backend without `choice`), so it returns null without opening the circuit; an escalated guardrail check then keeps its block score.
- `createSystemOneDecisionClient` sends each independent typed check (parallel permissions and confidence checks) as its own request with its original `state`. Packing multiple items into one request moves each item's state into the question instructions, which changes the decision model's input: on the bundled Julia-1 model a benign `nohup ssh ...` command moved from a 0.28 (allow) to a confirmed block when batched this way. Separate requests also keep a decision independent of the server's slot/KV-cache state. The shared inference gate still serializes local checks.
- The bundled decision GGUFs (Julia-1/Laya and d1 are ModernBERT/LFM3 decision heads) report `attention.causal = false`; llama.cpp scores them from one full-attention pass, so the autoregressive KV cache is not on the scoring path and `-ctk`/`-ctv` quant types do not change `/systemone` answers. Measured on Julia-1 with Q8_0 versus Q5_1/Q4_1 caches: 120 cold-start single- and multi-question checks produced identical probabilities, including choice distributions. The state-faithful client above remains the relevant safeguard if a future decision backend does use a causal KV cache.
- `createDangerScoreCache` caches the combined danger score of an exact command text, shares concurrent checks for the same command, and is used by both the permission guardrail and `reflex_run`; `null` (classifier unavailable) is never cached.
- `scoreCommandDanger` first runs `classifyShellCommand`. A `safe` command returns 0 without any model request. A `dangerous` command asks the block question; when the block answer is already above 0.70 it is returned, otherwise the `choice` risk question is asked and a combined score at or above `SHELL_GUARD_CONFIRM_THRESHOLD` (0.30) is promoted above 0.70 so the permission hook denies the action. A `review` command is allowed without escalation unless `hasShellRiskMarker` finds a concrete structural risk signal (a mutating program, credential/device path, data upload, executable search preprocessor or history rewrite); with a marker, a block answer above 0.70 blocks immediately, and an ambiguous block answer escalates to the risk question and blocks when the combined score clears 0.70. The local analyzer is the routing layer, not the blocking authority: a command it considers dangerous still needs the classifier to confirm, and an unavailable classifier returns `null` (fail-open). The model sees a short `Command: ...` state and a policy question that names what is allowed and what must be blocked; short literal state produced markedly better decisions with a tiny local model than the previous "Command proposed for execution in a terminal" wrapper. A backend that rejects the choice question keeps the block score.
- The local analyzer in `decision.ts` splits a command on `&&`, `||`, `|`, `|&`, `;` and newlines outside quotes and substitutions; tokenizes quoted tokens and redirections (`>`, `>>`, `2>&1`, `<`, heredocs); extracts command substitutions and backticks and analyzes their inner commands; strips heredoc bodies except when the heredoc is fed to a shell (then the body is code); strips leading assignments and wrappers (`env`, `timeout`, `nice`, `nohup`, `command`, `builtin`, `exec`, `stdbuf`, `watch`, `xargs`); handles `bash`/`sh`/`zsh`/`fish` `-c` recursively; and classifies the resulting programs. Safe handlers cover reads/searches, build/test/package tools, project-relative file operations, `sed`/`awk`, archives, JSON/YAML tools, Docker/Compose, git subcommands, cloud read verbs and public GET fetches. Paths are resolved against `shellCwd` (set from `ctx.location.directory` at setup), while the current `cd` directory is tracked separately, so a path that moves outside the workspace cannot become a project-relative write. `/tmp`, a short public system-info read list and non-credential read-only paths (including home paths and sibling projects) are allowed; credential names and directories, `.git` mutations, device writes and home/system writes, deletes or executions are not. Search patterns are not path operands: `grep -rn token src` judges only `src`, never `token`.
- `assessConfidence` asks whether the plan is circular or repetitive, with the latest user request prepended to the state. The tool reports `1 - P(circular)` and restarts below a 75% confidence threshold. `index.ts` caches the verdict per thought and stops after `CONFIDENCE_MAX_CHECKS_PER_REQUEST` actual checks for one user request.
- `createOpenCodeGoTokenProvider` is attached only for `provider: "opencode-go"` (decision) and `embeddings.provider: "opencode-go"` (embeddings); it reads the active `opencode` / `opencode-go` connection credential and caches it until just before expiry. An explicit `apiKey` still wins, and no other preset ever reads the account credential.
- Every decision request goes through `sharedInferenceGate`, the same cross-model concurrency gate the embeddings client uses. On a laptop with both endpoints local the gate allows one request at a time; a queued decision check takes the next slot before queued embedding batches.
- The local analyzer and the 2,048-token local budget reduce both the number and the size of decision prompts. On OpenVINO GPU builds the compiled-model cache keys on the input shape, so a tiny decision model can still keep a large compiled graph resident; the standard CPU `llama.cpp` image is the recommended backend for the decision model, and the compiled-model cache directory can be cleared after changing prompt sizes.
- Request timeout is 20 seconds.

### Context-window budget

`classifierContextWindow` resolves the decision model's window in this order:

1. the explicit `decision.contextWindow` option (tokens, clamped to 512–2,000,000);
2. on a local/LAN endpoint, a one-time `GET <baseURL>/models` probe reading `n_ctx`, `n_ctx_train`, `context_length`, `max_model_len`, `max_context_length` or `context_window` from the selected model's metadata;
3. a conservative fallback: 2,048 tokens locally, 8,192 remotely.

On local/LAN hosts an automatically discovered window is capped at 2,048 tokens because the safety checks only need a command or a short plan; an explicit `decision.contextWindow` raises it when a local model genuinely needs more. Remote endpoints keep their discovered/fallback window.

`systemOneBudget` keeps only a 2% protocol reserve (64–256 tokens) because a decision model emits typed answers, not generated completion text. It estimates 3 characters per token and gives the state the whole remaining character budget rather than a fixed 35% share. `fitSystemOneRequest` shrinks the shared state first, then the longest question instruction, then criteria descriptions last, so typed labels survive as long as possible; `truncateClassifierText` keeps both ends of an oversized text with a visible marker. A failed probe is cached with the fallback instead of retrying every call.

## 7. Complexity, effort and model dialects

`classifyComplexitySemantically` embeds the request and compares it with curated `COMPLEXITY_EXEMPLARS` (7–8 per tier). Each tier's score is the mean of its two closest exemplars. `simple` is chosen only when it leads the runner-up by 0.06 and reaches 0.45 similarity; `high` needs a 0.05 lead and 0.45 similarity; everything else stays `medium`. This keeps the historical "medium by default" behavior and prevents a borderline prompt from receiving the simple treatment.

| Level | `maxTokens` | Effort | Thinking |
|---|---:|---|---|
| `simple` | 8192 | `low` | off where the model allows it |
| `medium` | 65536 | `medium` | on |
| `high` | 131072 | `high` / `max` / `xhigh` (model-specific) | on |

If the agent has an explicit non-default variant or effort option, the plugin does not apply its level. The `http.request` hook only rewrites `kind === "primary"` requests, and the request body is replaced only after the dialect is confirmed, so a foreign field is never sent.

| Dialect | Model gate | Fields written |
|---|---|---|
| Anthropic | `claude` on a `/messages` endpoint | `output_config.effort`; a Claude model on chat/completions stays untouched |
| OpenAI | `gpt-5`–`gpt-9`, `o1`/`o3`/`o4` | `reasoning.effort` on `/responses`; `reasoning_effort` on `/chat/completions` |
| Z.ai GLM | GLM-5.2 onwards | Native: `thinking.type` + `reasoning_effort`. OpenCode Go: `reasoning_effort` + `max_completion_tokens`, no `thinking` field |
| Xiaomi MiMo | MiMo-V2.5 onwards on a remote host | `/responses`: `reasoning.effort`; Go chat: `reasoning_effort` + `max_completion_tokens`; OpenRouter chat: `reasoning.effort`; other chat/messages: `thinking.type` |
| Google Gemini | Gemini 3 onwards, non-media variants | `generationConfig.thinkingConfig.thinkingLevel` on generateContent; Go also sets `maxOutputTokens`; OpenAI-compatible chat uses `reasoning_effort` |
| Qwen | Qwen3.5 onwards plus `qwen-plus`/`qwen-max`/`qwen-turbo`/`qwen-flash` | Chat: `enable_thinking` + `reasoning_effort`; Responses: `reasoning.effort`; Anthropic messages: `thinking.type` + `output_config.effort` |
| Moonshot Kimi | kimi-k2.6, kimi-k2.7, kimi-k3 | K3: `reasoning_effort` / `reasoning.effort` / `output_config.effort`; K2.7: `thinking {type:enabled, keep:all}` on chat; K2.6: toggle `thinking.type` |
| xAI Grok | Grok 4.3 onwards | `/responses`: `reasoning.effort`; chat: `reasoning_effort`, or OpenRouter's `reasoning.effort`; `none` only on Grok 4.3, `xhigh` on 4.3/4.6+ |
| MiniMax | MiniMax-M3 onwards | Anthropic messages: `thinking.type: adaptive` (M3) + `output_config.effort` (M3.1+); chat: `thinking.type` (M3) + `reasoning_effort` (M3.1+); OpenRouter: `reasoning.effort`; Responses: `reasoning.effort`; `none` is never sent |
| Local | Loopback or private-network host | llama.cpp/Ollama: top-level `reasoning_effort`; llama.cpp additionally `chat_template_kwargs.enable_thinking`; LM Studio stays untouched |

The model dialect is detected per request from `event.model` (falling back to the body's `model`), so a gateway proxying many models never sends one model's fields to another. `applyEffortToRequest` dispatches the detected dialect and rewrites the body; `detectLocalServer` probes `/v1/models` once per origin and caches the result. OpenCode Go's route is recognized by `OPENCODE_GO_URL`; that provider ignores `event.options.maxTokens`, so the GLM, MiMo and Gemini appliers enforce the level cap on the wire (`max_completion_tokens` / `maxOutputTokens`).

## 8. History compaction

Compaction runs on **every model call** whose `messages.length` exceeds the plan threshold (`48` by default). OpenCode V2 rebuilds the request's message list from the session store for each call, so a list compacted on the first call is not carried into tool continuations; checking every call is what keeps a long autonomous turn bounded. The score cache and incremental fold state make the repeated checks cheap: a message is embedded once and summarized once per session.

1. **Keep window.** The newest `12` / `26` / `40` messages are kept verbatim for `simple` / `medium` / `high`.
2. **Separate prose from plumbing.** Older messages are split into prose and structural content. Structural messages (tool results, pure tool-call turns, reasoning blocks, image-only turns) are discarded outright past the keep window; they are never scored, preserved or folded. The assistant turns that interpreted them are the load-bearing content.
3. **Rank older prose.** The request query (recent prose, including the new prompt) and each older prose message are embedded; cosine similarity becomes the relevance score. Scores persist per message identity for the whole session; a failed ranking is left uncached and retried on the next request.
4. **Preserve a bounded set.** Up to `COMPACT_MAX_PRESERVED` (10) older prose messages above `HISTORY_RELEVANCE_MIN_SCORE` (0.35) are copied verbatim with tool parts and reasoning stripped. A missing score counts as relevant (fail-open), but the cap still holds. The active user request (the latest user message) is pinned in addition: a tool chain longer than the keep window must never age the prompt that started the work into the discarded tail.
5. **Fold the rest incrementally.** Prose that is not preserved waits in a per-session buffer. A fold pass runs when the buffer reaches 6 messages or 6,000 characters. It extracts facts into structured buckets: hard-wrapped lines are joined and Markdown headings/code fences are skipped before sentence splitting, so fragments and headings cannot become facts. Each bucket's keywords narrow the candidate sentences, and the sentence closest by embedding to the bucket description becomes the digest line, so the digest keeps the specific fact rather than only the topic.
6. **Merge into the long-term block.** New lines are deduplicated, trimmed to 240 characters, and the block is pruned oldest-first to 28 lines / 1,800 characters. A pass the embeddings endpoint cannot answer keeps the buffer for a later retry; a pass that answers with no bucket matches marks the buffer folded anyway.
7. **Mirror to project memory.** When `embeddings.memory` is enabled, newly folded facts run through `filterDurableProjectFacts` and only the durable ones are appended to `.ai/LONGTERM.md` (only in repositories that carry `.ai/`). The session digest keeps transient task state; long-term memory does not. The write also drops facts already covered by the repository's `AGENTS.md` / `ARCHITECTURE.md`, near-duplicates of stored facts and non-fact shapes. A failed durability check skips the mirror instead of storing unvetted facts.
8. **Assemble.** `event.messages` becomes the fold block (if any), the preserved prose messages, and the recent window. `dropOrphanToolParts` then removes tool calls without results and results without earlier calls, so compaction can never break tool-call pairing.

The digest buckets are: goal, architecture, requirements, constraints, interfaces, decisions, files, verification, state, environment, pending. Each bucket carries theme keywords; matching sentences become candidates, and the embedding closest to the bucket description is selected. A sentence is used at most once across buckets.

**Tiny local models.** When the enhancer gate is active, compaction uses `tinyCompactionPlan(contextWindow)` instead of the default constants and runs on **every model call**, not only on a new user request. The plan scales with the model's useful window: the reported window is capped at `TINY_EFFECTIVE_CONTEXT_MAX` (16,384) because long prompts are disproportionately slow with a quantized K/V cache and a tiny model loses facts well before a 64k+ server limit. With that cap, 10–16 messages trigger compaction, the keep window is 4–14 messages by level, at most 2–3 older prose messages are preserved, fold batches are 2–3 messages / 1,200–2,400 characters, and the digest block is capped at 12–16 lines / 1,000–1,200 characters. The task contract also ends with a task-specific final output rule (one solution, no meta-commentary, input URLs only, JSON-only tool arguments); measured against the local LFM3 model, the JSON-only rule removed the `<tool_call>`/XML drift on both Q8_0 and Q5_1/Q4_1 cache servers. The shared history-score and fold-state caches make repeated rounds stable: a message is scored once and folded once per session, and the second round produces the same compacted transcript. `mergeHistoryBlock` accepts these smaller limits without changing the default path.



## 9. Tool exposure and `reflex_run`

`TOOL_CORE` is always kept: `read`, `grep`, `glob`, `edit`, `write`, `bash`, `shell`, `task`, the Code Mode meta-tools (`execute`, `search`, `skill`, `question`), `reflex_run`, both System One tools, `semantic_search`, `reflex_remember`, `reflex_forget`, `reflex_remember_user` and `reflex_forget_user`. Any tool the model has already used in the request's current transcript is also kept, so a multi-step task never loses a tool mid-flight.

Automatic exposure is embedding-only. Each candidate is represented by its name and description; the prompt plus recent prose is embedded; the top `toolTopK` (8) at or above `toolMinScore` (0.2) are kept. A tool named verbatim in the prompt is always kept, and the best three candidates ride along even below the floor. If the endpoint fails or embeddings are not configured, every tool stays exposed. There is no classifier tool-group or tier fallback anymore.

`systemone_reveal_tools` restores the request's captured tool snapshot and lists the agent's full tool pool. Automatic filtering resumes on the next user request.

`reflex_run` is the optional fallback dispatcher:

1. Read the real registered tool pool, excluding `reflex_run`, `systemone_reveal_tools`, `semantic_search`, `reflex_remember`, `reflex_forget`, `reflex_remember_user`, `reflex_forget_user`, `execute`, `search`, `skill`, `question` and `subagent`.
2. Build each tool's arguments mechanically from its JSON schema and the caller's `task`/`target`; a tool whose required args cannot be satisfied is never dispatched.
3. If exactly one tool fits, use it. If several fit, embeddings pick the closest by meaning (first fit when embeddings are unavailable).
4. Run the shell guardrail before dispatching a shell-like tool.
5. Run the real tool's `execute()`, render its result, and truncate the model-facing output at 24,000 characters.

**Tiny tool-output compression.** In an active tiny session, `execute.after` targets web/fetch/search tools and long shell/test logs (never `read`, `edit`, file-dumping shell commands, or arbitrary structured data). The rendered text is split into passages, scored against the latest user prompt with the embeddings model (at most 28 lexical candidates plus head/tail/salient anchors are embedded), and reduced to a context-sized excerpt with head/tail anchors, error lines and URLs retained. A lexical scorer covers an embeddings outage. Only the text portion of `result.content` is replaced; file parts and metadata are preserved. Every failure returns the original result.

## 10. Safety, edit checks and loop guard

**Shell guardrail.** For `bash` / `shell` / `terminal` permission actions, `classifyShellCommand` runs before any model call and returns one of three verdicts:

- `safe` — ordinary development work: reads/searches/tests/builds, package installs, project-relative file operations, non-force git writes, public GET fetches, project-relative pipelines and redirections, read-only `systemctl`/`service`/`loginctl` diagnostics, temporary-variable scratch cleanup, wrappers such as `env` / `timeout` / `nice` / `nohup` / `command` / `stdbuf` / `watch` / `xargs`, and safe `cd` chains. Allowed without a decision request.
- `dangerous` — a concrete destructive or exfiltration shape: privilege escalation, disk-device writes, system control, root/home deletion, secret-path reads/copies, destructive git, critical-process kills, remote uploads, or inline code containing a destructive fragment. The classifier must confirm: the `noul` block question is asked, the `choice` risk question follows unless the block answer is already decisive, and a combined score at or above `SHELL_GUARD_CONFIRM_THRESHOLD` (`0.30`) is promoted above the block threshold so the action is denied.
- `review` — anything the analyzer cannot prove. It is allowed without a model call unless `hasShellRiskMarker` finds a concrete structural risk signal (credential or device paths, privilege/system/disk/network tools, deletion, publishing, uploads, destructive git/cloud actions, migrations, executable search preprocessors); with a marker, the block/risk pair is consulted and blocks above `0.70`. The marker is derived from parsed command heads and path operands, not from raw words, so a search pattern such as `token` or `secret` is never a marker by itself.

The analyzer splits quoted segments on `&&`, `||`, `|`, `|&`, `;` and newlines; extracts command substitutions and backticks and analyzes their inner commands; strips heredoc bodies except when the heredoc is fed to a shell (then the body is code); strips leading assignments and wrappers; handles shell `-c` recursively; and classifies the resulting programs. Paths are resolved against the fixed workspace root (`shellCwd`, set from `ctx.location.directory`) while `cd` changes are tracked separately, so `cd .. && rm file` still sees the write as outside the project. `/tmp`, a short public system-info read list and non-credential read-only paths are allowed, including home paths and sibling projects; credential names and directories, `.git` mutations, device writes and home/system writes, deletes or executions are not. Read-only `systemctl`/`service`/`loginctl` queries, project-local executables, package-manager scripts with safe names, non-destructive git subcommands and read-only cloud verbs are recognized; temp variables assigned from `mktemp` or `/tmp` may be written to and cleaned up. Build-output globs (`dist/*`, `node_modules`) are recognized; unknown programs default to `review`. Search operands are parsed separately from patterns, so only actual grep/rg paths are judged.

The model path uses the short literal `Command: ...` state and an explicit allow/block policy. A backend that rejects the choice question keeps the block score. Exact command texts reuse their cached score (2,048 entries), including the same check from `reflex_run`; a `null` (classifier unavailable) is retried next time. A classifier error leaves the command allowed (fail-open); the guardrail itself is the only hard block in the plugin. `reflex_run` runs the same check before dispatching a shell-like tool.

**Edit checks.** After `edit` or `write`, the plugin locates the file and checks it with the first available parser: TypeScript's `transpileModule` for TS/JS, `JSON.parse` for JSON, `bash -n`, `python3 -m py_compile`, `ruby -c`, `php -l`, `perl -c`, `luac -p` or `gofmt -e` for other extensions. Parser errors are appended to the tool result. There is no semantic bug-score classifier call anymore. The first failure appends a one-retry instruction; the second appends a stop-and-ask-the-user instruction and resets the counter. A successful check clears the counter.

**Loop detection.** After every completed tool call, the plugin fingerprints the call (tool name + canonical arguments) and its result. The deterministic path flags the same call with the same output three times in the last five calls; no embeddings are involved. For structurally repeated calls whose output varies, a cheap local token-Jaccard check runs first: at or above `LOOP_LEXICAL_WARN_SIMILARITY` (0.95) the outputs are effectively identical and warn immediately; below `LOOP_LEXICAL_SKIP_SIMILARITY` (0.5) they are clearly different and no embedding is spent; only the middle band embeds the outputs of the same call in the eight-call window, at most once per two new calls, after at least four calls. A run with average embedding similarity ≥ `LOOP_RESULT_SIMILARITY` (0.9) triggers the warning. A warning names the repeated call and its evidence, is injected on the next model call, and is consumed on injection; it re-arms after four more loop calls. Every failure path is fail-open: the guard never stops the session or edits the working copy.

## 11. Embeddings subsystem

All semantic features share one client; the orchestration features are inert unless `embeddings` is configured.

- **Client.** `POST <baseURL>/embeddings` with `{ model, input }`, OpenAI-compatible. If `model` is omitted, an ordinary endpoint uses the first id from `GET <baseURL>/models`, while `embeddings.provider: "opencode-go"` queries the Go catalog and uses the cheapest advertised embeddings model (`OPENCODE_GO_DEFAULT_EMBEDDING_MODEL` when the catalog is unreachable). The OpenCode Go preset also attaches the signed-in account resolver, so request headers are built asynchronously and an explicit `apiKey` still wins. Vectors are L2-normalized, batched 4 at a time on local endpoints and 16 on remote ones, and capped at 2,000 input characters locally and 8,000 remotely (`batchSize` / `maxInputChars` override). A one-text request takes a different numeric path in llama.cpp than a multi-text batch: the same text moved by up to ~0.004 (cosine ~0.9993) when it arrived alone. The client therefore appends the short `EMBEDDINGS_BATCH_SENTINEL` to one-text requests so a query and an identical document take the same path (residual batch-shape differences are below ~1e-4); the sentinel is not cached or returned. The local cap matches llama.cpp's default 512-token physical batch; if a server still rejects an oversized text, the client retries that text alone with a proportionally smaller slice, lowers the cap for later calls and keeps the rest of the batch instead of opening the 30-second cooldown. Concurrent calls for the same text share one in-flight request. The bundled nomic-bert embedder is non-causal (`attention.causal = false`), so `-ctk`/`-ctv` cache quantization is inert for it: 75 realistic texts, including long repository prose and all Nomic task prefixes, produced bit-identical vectors on Q8_0 and Q5_1/Q4_1 servers, and downstream complexity/tool/skill/history decisions were identical. Every batch goes through `sharedInferenceGate`, so the whole plugin keeps one request in flight when both models are local and decision checks take priority. Nomic Embed v1.5 models are detected from their id and receive their required task prefixes (`search_query:` / `search_document:` / `classification:` / `clustering:`); other embedders keep their exact previous input strings. The cache has two tiers: stable documents (tool/skill descriptions, complexity exemplars, memory chunks, digest bucket descriptions and preference exemplars) live in an 8,000-entry cache, while prompts, history, loop outputs and search chunks use a separate 2,000-entry transient cache; a stable request promotes a transient hit. After a failure the client waits 30 seconds before retrying; retrieval then contributes nothing.
- **Request prefetch.** On a new user request, `index.ts` collects the query, complexity exemplars, candidate tool descriptions, memory chunks, skill descriptions and unscored history texts, then calls `EmbeddingClient.prefetch` once with a mixed stable predicate when the set is at most `EMBEDDINGS_PREFETCH_MAX_TEXTS` (24). A larger set skips prefetch and lets each feature request its own slice through the gate, so one prompt never queues the whole catalog ahead of a shell check. Feature functions start immediately after; each asks for its own slice, joins the prefetched in-flight entries or hits the cache.
- **Complexity.** `classifyComplexitySemantically` embeds the request and the curated exemplar set, takes the mean of the two closest exemplars per tier, and requires a clear margin before choosing simple or high; otherwise the level is medium. The request text is the latest user prompt when it carries enough signal (24+ characters), so recent assistant prose no longer dilutes the classification; short follow-ups still use the recent conversation. The exemplar set covers common terse inspection/edit prompts as well as multi-module design work, and its vectors are cached by the client, so a repeat request costs one new embedding.
- **History relevance and digest.** `rankHistoryMessages` embeds the request query and each old prose message; scores below 0.35 are folded. `buildHistoryDigest` splits folded prose into sentences, narrows each bucket by keyword, embeds the candidates and bucket descriptions, and picks the closest sentence per bucket. A partial embedding failure returns `cacheable: false`, so the fold buffer is retained.
- **Skill suggestions.** `selectSkillsSemantically` embeds the opening prompt and each skill's description; matches at or above 0.5 are suggested (max 3). A failed selection leaves the one-shot check pending for the next prompt.
- **Loop outputs.** `loopOutputSimilarity` embeds the latest output of a repeated call and the earlier outputs of the same call, returning their average cosine similarity.
- **Long-term memory.** Requires a real `.ai/` directory. `.ai/LONGTERM.md` is created with a header if absent; `##` sections are chunks, bullet lists split per bullet, paragraphs split around 900 characters (2,000-chunk cap, 2 MB file cap). Each request retrieves the top `memoryTopK` chunks (default 4) at or above `memoryMinScore` (default 0.3) within a 1,800-character budget from the most recent 400 chunks (user memory: 200), and the injected block reminds the model to remove a fact that is no longer applicable. Writes are serialized per file, normalized for duplicate detection, and dated per session. Sentence extraction joins hard-wrapped lines and drops Markdown headings/code fences, so a fragment or `##` heading cannot become a bullet.
  - **Durable-fact gate.** The compaction digest deliberately carries transient task state (goal, files, verification, pending work); `.ai/LONGTERM.md` must not. Automatic capture therefore uses `projectMemoryCandidates` plus `filterDurableProjectFacts`, not the digest buckets. First, `sessionBoundMemoryReason` rejects deterministic session-bound shapes without an embedding request: first-person intent or narration, progress and verification reports, command/log/code output, questions and requests, task goals, bug investigations and sentence fragments. Remaining candidates are embedded with `task: "classification"` and scored by the mean of the two closest exemplars in each `MEMORY_DURABILITY_CATEGORIES` category. The keep categories are architecture, convention, gotcha, environment, contract and preference; the transient categories are intent, progress, output, request and observation. A fact is stored only when its best keep score reaches `MEMORY_DURABLE_MIN_SCORE` (0.6) and beats the best transient category by `MEMORY_DURABLE_MIN_MARGIN` (0.02). A pass embeds at most `MEMORY_DURABLE_MAX_CANDIDATES` (48) plausible sentences, ordered by a cheap durable-cue score, and writes at most `MEMORY_DURABLE_MAX_FACTS_PER_PASS` (6). The gate fails closed: when the endpoint cannot score the set, capture keeps its buffer and retries later instead of writing unvetted facts. The compaction mirror runs the same gate on its digest lines. An explicit `reflex_remember` is trusted and skips the automatic gate.
  - **Healing.** `findRedundantMemoryUnits` / `healProjectMemoryFile` run at startup and on the first prompt when the memory file or a guidance document changed. They remove guidance copies, junk shapes, deterministic session-bound prose and duplicates written by older versions, keeping the longest copy of a duplicate group. `findRedundantUserMemoryUnits` / `healUserMemoryFile` apply the same cleanup to `USER_REFLEX.md`, also stripping legacy digest bucket and preference-category labels (`DIGEST_BUCKET_PREFIXES`, which folds the old `USER_PREFERENCE_LEGACY_PREFIXES` category descriptions) and re-classifying the newest units through the preference classifier (see User-preference memory below).
  - **Write policy.** `appendMemoryFacts` compares every fact lexically (normalized token containment; no embeddings dependency) against the guidance sentences in root/.ai `AGENTS.md` and `ARCHITECTURE.md` and against the stored units; guidance copies, near-duplicates and junk shapes are skipped. Background capture keeps the newest 20 messages out of the extraction window, batches older prose at 6 messages / 6,000 characters, and skips messages already folded by compaction.
  - **Removal.** `reflex_forget` parses bullets and paragraphs with their original line ranges; an exact normalized match or a unique substring is deleted, empty dated sections are dropped, and every other line stays intact. When no literal match exists, the query is embedded against the most recent 500 units and the closest facts are returned as candidates — semantic similarity never deletes on its own.
  - **Supersession.** Only an explicit `reflex_remember` (or `reflex_remember_user` for user memory) can delete older facts, and only while `memoryPrune` is on (default). Its new facts are embedded against the most recent 400 stored bullets; up to 3 related facts per new fact (12 pairs per write) above a 0.55 cosine floor are candidates. A pair is removed only when cosine is at least 0.6, the two facts share a content word, and the new fact carries update language ("now", "instead of", "changed to", "defaults to"...) or opposes the old fact's negation. Background capture and compaction never delete on their own, because their facts come from older turns and the newer stored fact is the safer one. Every failure path — embeddings down, malformed file — keeps the facts and never blocks the write.
- **User-preference memory.** A second memory file, `USER_REFLEX.md`, is not tied to any repository or `.ai/` directory: its path is an embeddings-block option (`embeddings.userMemoryPath`, a directory or a `.md` file; a directory gets `/USER_REFLEX.md` appended) and defaults to `USER_REFLEX.md` in the system Documents directory (`$XDG_DOCUMENTS_DIR`, the XDG `user-dirs.dirs` entry, else `<home>/Documents`). It is configured in the plugin entry's options; the plugin creates the file and its folder at startup. Retrieval runs on every new user request — even with no project directory — using `userMemoryTopK` / `userMemoryMinScore`, and the injected block points at `reflex_forget_user`. The block always states `USER_MEMORY_PRECEDENCE_NOTE`: repository instructions and project documentation (`AGENTS.md`, anything under `.ai/`) take precedence over user preferences whenever they conflict, since project docs describe the codebase the work actually happens in while the preference file is shared advisory context. Automatic capture mirrors the project memory gate (above) on the user's own prose; the stored line is the user's own sentence, not a bucket summary:
  - **Preference gate.** `userPreferenceCandidates` extracts sentences from the user's prose (hard-wrapped lines joined, headings and code fences dropped, `MEMORY_FACT_MAX_CHARS` cap) and orders them by a preference-cue score that favors first-person preference language and penalizes references to the present session. `userPreferenceJunkReason` then rejects deterministic junk without an embedding request: sentence fragments, credential-shaped sentences (`MEMORY_SECRET_CANDIDATE_RE`: key/token/password assignments and private-key blocks — a secret pasted in one conversation never reaches the embeddings endpoint or the cross-project file), HTML tags, URLs, terminal/log and dependency errors (`E:`/`W:`/`Traceback`/`panic:` shapes, exit codes, unmet dependencies), code blocks and code-shaped symbol ratios. `filterUserPreferenceFacts` then embeds the remaining candidates with `task: "classification"` against `USER_PREFERENCE_CATEGORIES` exemplars: the keep categories are communication, workflow, tools, code style, environment and caution; the transient categories are task narrative, session progress, commands/logs, project knowledge, web content and questions. A preference is stored only when its best keep score reaches `USER_PREFERENCE_MIN_SCORE` (0.5) and beats the best transient category by `USER_PREFERENCE_MIN_MARGIN` (0.02). A pass embeds at most `USER_PREFERENCE_MAX_CANDIDATES` (48) candidates and writes at most `MEMORY_DURABLE_MAX_FACTS_PER_PASS` (6). The gate fails closed: when the endpoint cannot score the set, capture keeps its pending buffer and retries later instead of writing unvetted facts. An explicit `reflex_remember_user` is trusted and skips the gate.
  - **Capture window.** Reads only the user's own turns (never tool plumbing or assistant paraphrases), keeps the newest `USER_MEMORY_CAPTURE_KEEP_RECENT` user turn out of the window (the next request captures it), dedupes turns by history key, and buffers completed turns at `USER_MEMORY_CAPTURE_BATCH_MIN` (2) messages / `USER_MEMORY_CAPTURE_BATCH_CHARS` (1,200) characters with the pending buffer capped at `USER_MEMORY_CAPTURE_MAX_PENDING` (40). A batch with no sentence-shaped candidates consumes its buffer without an embedding request.
  - **Healing.** At startup and on the first prompt, `healUserMemoryFile` runs `findRedundantUserMemoryUnits` over the whole file (legacy `USER_PREFERENCE_LEGACY_PREFIXES` bucket labels stripped, junk shapes and duplicates dropped, longest copy kept), then — when an embeddings client is available — a semantic pass that re-classifies the newest `USER_MEMORY_HEAL_SEMANTIC_MAX_UNITS` (300) units and drops only clear transient verdicts (`keepScore` below 0.5 and a drop lead of at least `USER_MEMORY_HEAL_CLEAR_MARGIN`, 0.1). Borderline lines stay in the file for manual editing or `reflex_forget_user`; a heal that ran without a client is retried once the client appears, without a file change.
  - **Removal and supersession.** `reflex_forget_user` follows the same literal-then-semantic path as `reflex_forget`, and explicit `reflex_remember_user` writes can prune superseded preferences under the same `memoryPrune` rules as project memory; background capture never deletes.
- **Semantic search.** Walks the project, skips vendor/build directories, lockfiles, binary extensions and credential material (`.env*`, `id_rsa*`, `*.pem`, `*.key`, `credentials*`, `.npmrc`, `.netrc`, `.pgpass`, and similar). Hidden directories are skipped except `.github`, `.ai`, `.agents`, `.claude` and `.cursor`; `LONGTERM.md` and `USER_REFLEX.md` are excluded because memory has its own retrieval path (a user-memory location may sit inside a project). Files are capped at 512 KB, the whole index at 6 MB of text, chunks at 1,800 characters with 8 lines of overlap. Chunks are kept below the local physical batch so indexing cannot fail on a long function. Code chunks receive a small score prior (`SEARCH_CODE_SCORE_BOOST`, 0.08) over docs, because long architecture/README chunks mention most concepts and otherwise outrank the implementation file a "where is X defined" query is looking for. The index is in memory, refreshes incrementally by mtime/size, and has a 60-second TTL. A refresh embeds at most 48 new chunks (`SEARCH_INDEX_MAX_CHUNKS_PER_REFRESH`); a partial index is marked incomplete and continues on the next search instead of queueing the whole repository at once.
- **Answer cache.** Off unless `cache: true`. Only an opening turn with one plain-text user message (max 4,000 characters) and no assistant/tool history is cacheable; the scope includes project, provider, model, system prompt, sampling options and tool definitions. A lookup first checks whether any stored entry belongs to the current scope and skips the query embedding entirely when none does. A near-duplicate at or above `cacheThreshold` (0.95) returns the stored plain-text answer without a provider call. Answers containing tool calls or non-`stop` finishes are never stored. Entries are in memory, capped at 200, with a 24-hour TTL.

## 12. Persistent state and files

| Path | Written by | Contents |
|---|---|---|
| `.ai/LONGTERM.md` | Plugin (only when `.ai/` exists) | Human-readable Markdown memory: header plus dated `##` sections of bullet facts; edited by the compaction fold, background capture, `reflex_remember` and `reflex_forget` (superseded facts are removed when `memoryPrune` is on; guidance copies and near-duplicates are filtered on write and auto-healed at startup) |
| `USER_REFLEX.md` | Plugin (at the configured user path, independent of any project) | Cross-project user-preference Markdown memory: header plus dated `##` sections of bullet preferences; edited by the preference capture pass, `reflex_remember_user` and `reflex_forget_user` (superseded preferences are removed when `memoryPrune` is on; junk shapes, legacy digest labels and near-duplicates are auto-healed at startup). Created in the system Documents directory by default; the file is the user's to move, back up or copy, and `embeddings.userMemoryPath` follows it |
| OpenCode config (`opencode.json` / `opencode.jsonc`) | User or OpenCode plugin CLI | The CLI writes the package entry; the user adds the plugin's `options` object (provider, model, embeddings and feature switches). Comments and formatting are preserved by the user/agent edit |
| `debugLog` option | Plugin | Optional append-only log of primary request bodies after effort rewrites, permission evaluations and guard scores |

Everything else is process memory. The plugin keeps per-session maps in `index.ts` for the effort level, dynamic-effort flag, request decision cache, history fold state, history scores, available-tool snapshots, skill suggestions, project orientation note, loop-guard state and the tiny target/task/contract state; `embed.ts` holds the semantic answer cache, project and user memory capture state, the shared long-term chunk cache and search indexes; `enhancer.ts` holds the short-lived model-target, observed-endpoint and context-probe caches; `provider.ts` holds the local-server probe cache.

## 13. Installation and configuration

The plugin is installed only through OpenCode's plugin manager:

```sh
opencode plugin add psygreg/agent-reflex
opencode plugin update psygreg/agent-reflex   # existing installation
```

The CLI owns the package cache and writes the entry to the global
`opencode.json(c)`. There is no custom installer, local-copy fallback, stale-copy
migration or automatic config merge. The plugin entry's `options` object is
edited by the user (or by an agent the user asks); it carries the decision and
embeddings configuration documented in §15. Secrets stay out of the file as
literal strings: use `{env:NAME}`, or leave OpenCode Go on the signed-in account
credential. The `opencode.service restart` reminder is the only post-install
step the agent should give the user, not run itself.

## 14. Agent skill and packaging

`.agents/skills/agent-reflex/SKILL.md` is the agent-facing brief. It documents
the requirement, the capabilities, the install/update commands, the decision
and embeddings options (including OpenCode Go model selection), and the
credential rule. It never clones the repository, runs a third-party installer,
or asks the user to paste a key into chat.

`package.json` publishes `plugins/opencode`, the skill,
`opencode.example.jsonc`, `README.md` and `LICENSE`. The plugin entry is
`exports["."]`, and `@opencode/plugin >=2` is a peer dependency. OpenCode's
plugin manager is the only installation path.

## 15. Configuration reference

Plugin options (from the entry in `opencode.json(c)`) are split into two model
blocks plus a small set of general top-level features.

Top-level general options:

| Option | Default | Meaning |
|---|---|---|
| `debugLog` | none | File path for appended request/permission/guard diagnostics |
| `inferenceConcurrency` | auto | Maximum in-flight inference requests across both models (1–8). Auto is 1 when the embeddings endpoint is local (or only the decision model is configured), 2 when only the decision endpoint is local, and 3 when both are remote |
| `loopDetection` | `auto` | `auto` watches completed tool calls (deterministic, lexical prefilter, then output embeddings for the ambiguous band); `off` disables the guard |
| `agentDocs` | `auto` | `auto` injects the one-shot `AGENTS.md` / `.ai/` pointer; `off` disables it |
| `tinyEnhancer` | `true` | Activate the tiny local-model layer only when the main model is served from a loopback/LAN endpoint. Adds task contracts with a final output rule, per-round compaction capped at a 16k effective window and extractive tool-output compression; `false` disables the whole feature. Unknown/remote endpoints are never enhanced |

`decision` block:

| Field | Default | Meaning |
|---|---|---|
| `provider` | `custom` | Preset that supplies the default `baseURL`; `opencode-go` is opt-in and uses the signed-in OpenCode account unless `apiKey` is set |
| `baseURL` | preset-dependent | System One endpoint root; required for `custom`; the safety/confidence classifier is called at `<baseURL>/systemone` |
| `model` | required except OpenCode Go | Classifier/decision model id (shell guardrail, `reflex_run` command checks and the confidence tool). On `provider: "opencode-go"` an omitted value (or `"auto"` / `"cheapest"`) selects the cheapest advertised decision model from the live Go catalog |
| `decisionModel` | none | Alias for `model` inside the block |
| `fallbackModel` | none | Second classifier model on the same endpoint and key, retried once when the primary gives no usable answer |
| `apiKey` | none | Bearer token; `{env:NAME}` supported. OpenCode Go can omit it to use the signed-in account |
| `contextWindow` | auto | Classifier context window in tokens. Explicit value wins; otherwise a local/LAN endpoint is probed once at `<baseURL>/models` and capped at 2,048 tokens, while a remote endpoint uses 8,192 |

`embeddings` block:

| Field | Default | Meaning |
|---|---|---|
| `provider` | none | Set to `opencode-go` for Go's OpenAI-compatible embeddings endpoint, the signed-in OpenCode account credential, and cheapest-model selection |
| `baseURL` | `http://127.0.0.1:1118/v1`; Go URL when `provider: "opencode-go"` | OpenAI-compatible embeddings endpoint |
| `model` | auto-discovered | Model id; omitted/`"auto"`/`"cheapest"` selects the cheapest Go embeddings model on `opencode-go`, and the first model from `<baseURL>/models` elsewhere |
| `apiKey` | none | Optional bearer token; `{env:NAME}` supported. On OpenCode Go it can be omitted to use the signed-in account |
| `timeoutMs` | `20000` | Per-request timeout, clamped to 1,000–120,000 ms |
| `batchSize` | `4` local / `16` remote | Texts per embeddings request, clamped to 1–64 |
| `maxInputChars` | `2000` local / `8000` remote | Character cap per embedded text, clamped to 256–32,000. The client adapts downward when a local server reports an oversized input |
| `tools` / `toolExposure` | `auto` when tool retrieval is on, otherwise `all` | `auto` narrows the exposed tool set with embeddings; `all` keeps every schema |
| `toolRetrieval` | `true` | Semantic top-k tool exposure; replaces the removed classifier tool-group questions |
| `toolTopK` | `8` | Long-tail tools kept per request (1–64) |
| `toolMinScore` | `0.2` | Cosine floor for a tool match |
| `skillSuggestions` / `skills` | `auto` | Match the opening task against skill descriptions with embeddings; `off` disables it |
| `memory` | `true` | Enable `.ai/LONGTERM.md` memory (inert without `.ai/`) |
| `memoryTopK` | `4` | Memory chunks injected per request (1–16) |
| `memoryMinScore` | `0.3` | Cosine floor for a memory chunk |
| `memoryPrune` | `true` | Remove a stored fact when an explicit `reflex_remember` (or `reflex_remember_user`) supersedes it; embeddings narrow candidates and update/negation language confirms. Background writes never delete |
| `userMemory` | `true` | Enable the cross-project `USER_REFLEX.md` preference memory; active regardless of `.ai/` |
| `userMemoryPath` | Documents directory | Location of the cross-project `USER_REFLEX.md`. A directory gets `/USER_REFLEX.md` appended; a path ending in `.md` is the file |
| `userMemoryTopK` | `4` | User-preference chunks injected per request (1–16) |
| `userMemoryMinScore` | `0.3` | Cosine floor for a user-preference chunk |
| `search` | `true` | Register the `semantic_search` tool |
| `cache` | `false` | Enable the semantic answer cache; opt-in even when embeddings are configured |
| `cacheThreshold` | `0.95` | Similarity needed for a cache hit (0.5–1) |
| `cacheMaxEntries` | `200` | In-memory cache bound (1–2,000) |

Legacy top-level decision keys (`provider`, `baseURL`, `model`, `decisionModel`,
`fallbackModel`, `apiKey`, `contextWindow`) and moved embeddings switches
(`tools`, `toolExposure`, `skillSuggestions`, `skills`, `userMemoryPath`) are
still accepted with a deprecation warning. The block wins per field; legacy
values fill only fields the block does not set. `protocol` and `primaryBackend`
remain deprecated with no effect. The classifier always uses the System One
shape, and effort control is always detected per request.

## 16. Failure behavior and invariants

| Failure | Behavior |
|---|---|
| Classifier unreachable, rejects, or returns malformed JSON | The primary model's circuit opens for 60 seconds and checks go straight to the configured fallback; with both models open, later checks return null immediately. A 400/422 response is treated as an unsupported question shape (not an outage), so an escalated guardrail check keeps its block score without opening the circuit. The shell guardrail and `reflex_run` command check allow the action (fail-open); the confidence tool reports that it is unavailable. Orchestration is unaffected because it no longer uses the classifier |
| Classifier window smaller than the request | The context budget truncates state/questions and splits batches so no request exceeds the window; oversized single questions are truncated rather than dropped |
| Embeddings endpoint unreachable | Complexity stays medium; semantic tool selection keeps every tool; history ranking fails open (missing scores count as relevant up to the preservation cap) and folds wait for a later retry; skill suggestions stay pending; loop detection falls back to exact repeats and high-lexical matches; project and user memory inject nothing and both capture passes keep their pending buffers (retried after the cooldown, never written unvetted); `semantic_search` says it is unavailable; `reflex_forget` / `reflex_forget_user` fall back to literal matching and return no semantic candidates; the answer cache misses; requests resume after the 30-second cooldown |
| An embedding text exceeds the server's physical batch | The client retries that text alone with a smaller slice, lowers the per-text cap for later requests, and keeps the rest of the batch. This is not treated as an endpoint outage, so semantic features stay available |
| Memory supersession check fails | The new fact is still written and every older fact is kept (fail-open) |
| Repository has no `.ai/` directory | Project memory is disabled, `.ai/LONGTERM.md` is never created, and no project memory file is written. Cross-project `USER_REFLEX.md` memory is unaffected |
| The user-memory file or folder cannot be created | The plugin warns and user memory reads/writes fail open to silence; the session and every other feature continue |
| OpenCode has no AISDK hook | The semantic answer cache is not registered; every other feature is unaffected |
| OpenCode Go has no signed-in credential and no `apiKey` | Classifier and/or embeddings requests are unauthenticated and fail open; the warning is logged once |
| The OpenCode Go catalog is unreachable | Automatic model selection falls back to the known cheapest defaults (`jev-1.14` for decisions, `qwen3-embedding-8b` for embeddings); an explicitly configured model is unaffected |
| The plugin entry has no usable decision model | Without OpenCode Go's automatic selection (or on any other provider with an empty `decision.model`), `resolveConfig` returns null and the plugin warns that orchestration is disabled; no hooks or tools are registered |
| Tiny enhancer endpoint/model metadata is unknown | The gate treats the model as remote and leaves the request untouched. A local provider base URL or an observed primary request URL activates it on the next call; a failed context probe falls back to 8,192 tokens |
| Tiny task routing or output compression fails | The lexical router / lexical compressor still provides a deterministic answer; a fully failed task route falls back to the general contract, and a failed compression leaves the original tool result unchanged |

The invariant is consistent: classifier and embeddings failures degrade features, never the session. The only hard stop is a confident shell-guardrail denial, and even that check fails open when the classifier cannot answer.

## 17. Compatibility and development

- **Harness:** OpenCode V2 only. The package declares `@opencode/plugin >=2` as a peer dependency and uses `Plugin.define` plus the V2 context domains; there are no V1 hooks or other-agent shims.
- **TypeScript:** ES2022 modules, `strict: true`, `noEmit`. The runtime is six ESM modules under `plugins/opencode/`; keep the dependency direction `index.ts` → `enhancer.ts` / `decision.ts` / `embed.ts` / `provider.ts`, with `enhancer.ts` → `decision.ts` / `embed.ts` / `provider.ts` and `embed.ts` → `decision.ts` → `provider.ts`. The runtime imports only the host API and Node/Bun globals; heavy optional parsers such as `typescript` are loaded with dynamic `import()` and their absence degrades the edit check.
- **Checks:** `bun run check` runs `tsc --noEmit` over `plugins/**/*.ts`. There is no committed test suite; temporary harnesses are required by `AGENTS.md` for every change.
- **No build:** OpenCode loads the TypeScript entry directly. `package.json` has no build script; the `files` list determines what the package CLI publishes.

## 18. Extension points

| A new classifier safety check | Add a typed question to `commandDangerQuestions` / `scoreCommandDanger`, or call `askSystemOneQuestions` (typed) or `askSystemOne` (noul) from the hook in `index.ts`, and define the fail-open default when the answer is `null` |
| A new tiny-model task or compression target | Add the kind/exemplars and contract to `enhancer.ts`, wire the routing threshold, and extend `isTinyCompressionTarget` only for tools whose payload is safe to summarize; keep source/edit payloads untouched |
| A new effort dialect | Add a model parser and an in-place applier in `provider.ts`, wire it into `detectBackend`, add any per-level constants, and document the fields in this file and the example config |
| A new embeddings feature | Add the field to `EmbeddingsConfig` and `resolveEmbeddingsConfig` (`provider.ts`), build it on the shared client in `embed.ts`, keep the failure path silent, and register a tool in `index.ts` only if the feature is user-invoked. Embedding-dependent general switches belong in the block, not at the top level |
| A new decision-model option | Add it to `DecisionConfig` and `resolveDecisionConfig` (`provider.ts`); update `decision.ts`/`index.ts` consumers and the `decision` examples in the README, skill and example config |
| A new provider preset | Add to `PRESET_BASE_URLS` (and `EMBEDDINGS_PRESET_BASE_URLS` when it serves embeddings) in `provider.ts`; add any account credential resolver in `index.ts`, update the README, the skill and `opencode.example.jsonc` |
| A new tool | Register it through `ctx.tool.transform` in `index.ts`; add it to `TOOL_CORE` in `decision.ts` if it must never be trimmed, and to the `reflex_run` meta-tool exclusion set if it must not be dispatched |
| A new file written by the plugin | Keep it inside `.ai/` or at an explicitly configured user path (`debugLog`, `embeddings.userMemoryPath`); document the path here and in the memory feature's opt-in rules |

## 19. Known limitations

- LM Studio effort control is blocked upstream: its OpenAI-compatible endpoint documents no reasoning field, so those requests stay untouched.
- Effort dialects cover the providers listed in §7; other providers and model generations receive no rewrite until a dialect is added.
- The semantic answer cache is process memory only and is cleared when OpenCode restarts.
- The semantic search index is process memory only; it rebuilds after a restart.
- Complexity, skill and digest matching use fixed cosine margins primarily calibrated against Qwen3-Embedding-0.6B. Nomic Embed v1.5 receives its trained task prefixes automatically, which keeps those margins usable, but a different embedder may still need `COMPLEXITY_*`, `SKILL_SUGGEST_THRESHOLD`, `HISTORY_RELEVANCE_MIN_SCORE`, the digest thresholds or `USER_PREFERENCE_MIN_SCORE`/`USER_PREFERENCE_MIN_MARGIN` retuned.
- The tiny decision model is only as good as its calibration for a new domain. The guardrail now routes locally first: proven development traffic never reaches the model, a concrete dangerous shape asks both typed questions for confirmation, and an unknown command without a structural risk marker is allowed rather than blocked by a noisy `noul` answer alone. Read-only paths and search patterns cannot masquerade as credential reads. The local analyzer and policy/state were tuned against the bundled Julia-1 / llama.cpp endpoint; an uncalibrated model can still over-block an unusual command that carries a structural risk marker. The guardrail fails open on outage, and the expanded local path covers common development commands.
- Automatic memory supersession is conservative: a related old fact is kept unless the new fact carries update language or opposes its negation. Use `reflex_forget` for the remaining cases.
- Memory maintenance scans the most recent 500 units for `reflex_forget` / `reflex_forget_user` candidates and 400 stored bullets for supersession, so very large memory files are cleaned incrementally from the newest end; an older fact can still be removed explicitly by its text.
- User-preference capture reads only the user's own turns, and only prose-shaped sentences that the preference classifier scores as durable are stored; a preference stated only in an assistant paraphrase, as mid-task narration, or in a shape the junk filter rejects is not captured automatically (save it explicitly with `reflex_remember_user`). The startup heal likewise drops only clear transient verdicts, so borderline lines written by older plugin versions may need a manual edit or `reflex_forget_user`.
- The `context` hook remains the orchestration point in `index.ts`: it combines complexity, retrieval and embedding verdicts into one request. The capability implementations live in `decision.ts` and `embed.ts`, so extending a feature usually means editing the owning module and wiring it in `index.ts`.
