# agent-reflex — Architecture

> Companion to `AGENTS.md` (rules) — this document describes *how the project is structured*, not *how to work in it*.

## 1. What agent-reflex is

agent-reflex is an **OpenCode V2 plugin** that puts a small **System One decision model** in the agent loop as a classifier. It is not a model provider: it asks a separate decision model typed questions at `<baseURL>/systemone` (`noul` probabilities and `choice` selections), then uses those answers to shape what the main model sees. Most capabilities consume those verdicts (the agent-docs nudge is a plain filesystem stat); every classifier or embeddings feature fails open.

The runtime plugin is a small set of ESM modules loaded directly by OpenCode through `plugins/opencode/index.ts` — there is no build step. `index.ts` wires the hooks and tools; `provider.ts` holds provider configuration and effort dialects; `decision.ts` holds the System One client and classifier-driven primitives; `embed.ts` holds the embeddings client and semantic features. The repository also ships a Bash installer, an annotated configuration reference, and an agent skill that briefs other agents and drives the installer.

| Capability | Trigger | Decision input | Effect |
|---|---|---|---|
| Complexity and effort | First model call of each user request | One `noul` question | Selects `simple` / `medium` / `high`, sets `maxTokens` and the model's own effort fields, and recommends the confidence tool on medium/high |
| History compaction | First model call of a request when history exceeds 48 messages | `noul` per old prose message, `choice` per digest bucket | Keeps a recent window, preserves bounded high-relevance prose, folds the rest into a compact structured digest |
| Tool exposure | Each user request | `noul` per tool purpose group, or embeddings top-k | Removes tool schemas the task cannot use while keeping the core toolset |
| Skill suggestions | Initial prompt of a conversation | One `noul` per available skill | Injects the top matching skills for the model to load through the `skill` tool |
| Project orientation note | Initial prompt of a conversation | Filesystem stat + configured features | Points the model at `AGENTS.md` / `.ai/` and advises `semantic_search` for concept-level lookups, once before work starts |
| Long-term project memory | Requests in a repository with `.ai/` | Embeddings retrieval | Injects the closest `.ai/LONGTERM.md` chunks, captures durable facts in the background, and removes facts superseded by an explicit `reflex_remember` |
| Memory forget | `reflex_forget` tool call | Exact/substring match, then embeddings candidates | Deletes a stored fact that is no longer applicable; semantic similarity only points at the exact text, it never deletes by itself |
| Cross-project user memory | Every request, with or without a repository/`.ai/` | Embeddings retrieval | Injects the closest `USER_REFLEX.md` preference chunks, captures standing preferences from the user's own turns in the background, and removes preferences superseded by an explicit `reflex_remember_user`; repository instructions (`AGENTS.md`, `.ai/`) always win a conflict |
| User memory forget | `reflex_forget_user` tool call | Exact/substring match, then embeddings candidates | Deletes a stored user preference that is no longer applicable; semantic similarity only points at the exact text, it never deletes by itself |
| Semantic search | `semantic_search` tool call | Embeddings top-k | Returns the closest code/docs chunks with file paths and line ranges |
| Semantic answer cache | Opening turn of a conversation | Embeddings near-duplicate check | Returns a stored plain-text answer without contacting the provider; off by default |
| `reflex_run` dispatch | Model calls the fallback tool | Deterministic schema fit, then optional `choice` | Runs the real underlying tool and feeds its output back |
| Shell guardrail | Permission evaluation for shell actions | One `noul` danger score | Denies a command above the danger threshold |
| Edit checks | After `edit` / `write` | Parser output, plus one `noul` bug score on medium/high | Appends syntax and correctness notes to the tool result |
| Loop detection | After every completed tool call | Deterministic exact-repeat check, plus `noul` when output varies | Injects a warning that tells the model to change approach |

## 2. Repository tree (annotated)

```
agent-reflex/
├── package.json              # npm package identity; exports["."] → plugins/opencode/index.ts
├── tsconfig.json             # ES2022, strict, noEmit; includes plugins/**/*.ts
├── plugins/opencode/
│   ├── index.ts              # Entry: Plugin.define, hook/tool wiring, agent-docs nudge
│   ├── provider.ts           # Presets, options, credentials, effort dialects
│   ├── decision.ts           # System One client and classifier-driven primitives
│   └── embed.ts              # Embeddings client and semantic features
├── install.sh                # Interactive installer/updater and JSONC config merger
├── opencode.example.jsonc    # Annotated configuration reference for every provider preset
├── README.md                 # User-facing capabilities, requirements and install instructions
├── .agents/
│   └── skills/agent-reflex/
│       └── SKILL.md          # Agent skill: capability brief + installer driver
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
        ├─> createEmbeddingClient(...)                            # embed.ts; only when embeddings is configured
        ├─> ensureProjectMemoryFile(...)                          # embed.ts; only when memory + .ai/ exist
        ├─> ensureUserMemoryFile(...)                             # embed.ts; only when user memory is enabled
        └─> register hooks and tools:
              ctx.session.hook("context")        # per model call
              ctx.aisdk.hook("language")         # optional answer-cache wrapper
              ctx.session.hook("http.request")   # effort rewrite (provider.ts) + optional debug log
              ctx.tool.transform(...)            # confidence, reveal, search, memory, reflex_run
              ctx.permission.hook("evaluate")    # shell guardrail
              ctx.tool.hook("execute.after")     # loop guard + edit checks
```

### Per-request pipeline

```
First model call of a user request (context hook):
  1. Derive promptKey from the latest user message; create a new RequestDecisionCache
  2. Inject any armed loop warning
  3. Snapshot the unfiltered tool map
  4. Build one batched System One request:
       complexity + tool-group relevance + history scoring + per-skill questions
  5. Start embeddings work in parallel:
       semantic tool selection + project memory + user-preference memory retrieval
  6. Await the classifier batch, write verdicts into the request cache
  7. Compact history when it exceeds COMPACT_MIN_MESSAGES
  8. Apply the level's maxTokens; add the confidence note on medium/high
  9. Inject skill suggestions, retrieved project and user-preference memory, and the one-shot project orientation note (agent-docs pointer plus semantic-search advice)
 10. Apply tool exposure last, so it has the final word on event.tools

Tool continuations of the same request:
  reuse the cached complexity/tool/history verdicts; no compaction, no new batch
```

Per-session decisions live in module-level maps for the lifetime of the plugin process (session orchestration state in `index.ts`; semantic caches in `embed.ts`). A restarted server or a resumed session in a new process starts with empty caches and re-derives them on the next request.

## 4. Module map — `plugins/opencode/`

The runtime is split by responsibility. `index.ts` is the only entry point and the orchestration layer; capability dependencies flow one way: `index.ts` → `provider.ts` / `decision.ts` / `embed.ts`, with `embed.ts` → `decision.ts` → `provider.ts`. No capability module imports `index.ts`.

| File | Role |
|---|---|
| `index.ts` | `Plugin.define` and `setup`: reads configuration, creates the shared semantic client, registers every hook and tool, owns per-session state, and keeps the stat-only agent-docs / semantic-search orientation note |
| `provider.ts` | Provider presets, plugin-option resolution, bearer-token resolution (including the OpenCode Go account resolver), complexity levels, and the per-request effort dialect of the primary model |
| `decision.ts` | System One client and the primitives every classifier feature shares: transcript utilities, batched `noul`/`choice` calls, history digest, skill questions, tool exposure, loop fingerprints, edit-check parser helpers and `reflex_run` dispatch helpers |
| `embed.ts` | OpenAI-compatible embeddings client and every feature built on it: semantic answer cache, `.ai/LONGTERM.md` project memory, cross-project `USER_REFLEX.md` user memory, semantic search and semantic tool retrieval |

| Area | Module | Key symbols | Role |
|---|---|---|---|
| Provider presets | `provider.ts` | `ProviderPreset`, `PRESET_BASE_URLS` | Maps the named presets (`llamacpp`, `ollama`, `lmstudio`, `typesafe`, `openrouter`, `vercel`, `opencode`, `opencode-go`) to default System One base URLs; `custom` requires an explicit `baseURL` |
| Configuration | `provider.ts` | `SystemOneConfig`, `EmbeddingsConfig`, `resolveConfig`, `resolveEmbeddingsConfig`, `resolveEnv`, `clampNumber` | Parses plugin options, resolves `{env:NAME}`, normalizes bounds, and derives feature defaults |
| Credentials | `provider.ts` | `systemOneApiKey`, `systemOneHeaders`, `createOpenCodeGoTokenProvider` | Configured key first, then the opt-in OpenCode account resolver; an unavailable credential leaves the request unauthenticated |
| Complexity / levels | `provider.ts` | `LEVEL_REQUEST`, `EffortLevel`, `classifyComplexity`, `hasUserEffortOverride`, `hasExplicitEffortOptions` | Maps a complexity score to `simple`/`medium`/`high` and detects user-selected variants or effort settings that must win |
| Effort dialects | `provider.ts` | `parseGlmModel`, `parseMimoModel`, `parseGeminiModel`, `parseQwenModel`, `parseKimiModel`, `parseGrokModel`, `parseMiniMaxModel`, `applyZaiLevel`, `applyOpenAiLevel`, `applyMimoLevel`, `applyGeminiLevel`, `applyQwenLevel`, `applyKimiLevel`, `applyGrokLevel`, `applyMiniMaxLevel`, `applyEffortToRequest`, `isAnthropicMessagesEndpoint`, `isOpenRouterUrl`, `OPENCODE_GO_URL`, `detectBackend`, `detectLocalServer`, `LOCAL_EFFORT` | Detects the requested model's dialect and rewrites each primary request in the fields that model actually accepts |
| Message utilities | `decision.ts` | `contentToText`, `proseOfMessage`, `isStructuralMessage`, `latestUserMessage`, `latestUserPromptKey`, `historyMessageKey`, `isFoldBlock`, `recentProseContext` | Normalizes transcript shapes and separates prose from tool/reasoning plumbing |
| System One client | `decision.ts` | `askSystemOne`, `askSystemOneMany`, `askSystemOneManyChunked`, `createSystemOneDecisionBatcher`, `askSystemOneChoice`, `askSystemOneChoiceMany` | Typed decision calls, fallback model retry, 12 ms coalescing of parallel checks, batched `choice` extraction |
| History compaction | `decision.ts` | `COMPACT_*`, `DIGEST_BUCKETS`, `buildHistoryDigest`, `mergeHistoryBlock`, `HistoryFoldState`, `preservedVerbatimCopy`, `withoutToolParts`, `dropOrphanToolParts` | Incremental fold of old prose into a bounded digest and safe tool-call/result pairing |
| Skill suggestions | `decision.ts` | `SkillCandidate`, `SkillSuggestion`, `skillSuggestQuestion`, `skillSuggestionLine`, `buildSkillSuggestionBlock`, `loadedSkillIds`, `skillToolArgs` | Judges the skill catalog on the opening prompt when the `skill` tool is exposed, and nudges only matches the model has not loaded |
| Agent-docs / orientation note | `index.ts` | `AgentDocsFound`, `detectAgentDocs`, `buildAgentDocsNote`, `buildSemanticSearchNote`, `buildProjectNote` | Stat-only detection of root `AGENTS.md` / `.ai/`, the one-shot pointer note, and the semantic-search advice; skipped for subagent sessions |
| Long-term memory | `embed.ts` | `LONGTERM_HEADER`, `projectAIDirectory`, `ensureProjectMemoryFile`, `parseMemoryChunks`, `readMemoryFileChunks`, `readProjectMemory`, `retrieveMemoryFile`, `retrieveProjectMemory`, `queueMemoryWrite`, `appendMemoryFacts`, `appendProjectMemoryFacts`, `captureProjectMemory`, `scheduleProjectMemoryCapture` | `.ai/LONGTERM.md` creation, chunking, retrieval, deduplicated writes and background capture; the generic file layer is shared with user memory |
| User memory | `provider.ts`, `decision.ts`, `embed.ts` | `USER_MEMORY_TOP_K`, `USER_MEMORY_MIN_SCORE`, `EmbeddingsConfig.userMemory*`, `USER_PREFERENCE_BUCKETS`, `buildUserPreferenceDigest`, `USER_REFLEX_HEADER`, `USER_REFLEX_FILENAME`, `USER_MEMORY_PRECEDENCE_NOTE`, `memoryFileOfPath`, `defaultUserMemoryFile`, `resolveUserMemoryFile`, `ensureUserMemoryFile`, `retrieveUserMemory`, `appendUserMemoryFacts`, `captureUserPreferences`, `scheduleUserMemoryCapture`, `forgetUserMemoryFact` | Cross-project `USER_REFLEX.md` preference memory: default Documents location, creation, preference-only digest from the user's own turns, retrieval without any project/.ai gate, and removal |
| Memory maintenance | `embed.ts` | `MemoryUnit`, `parseMemoryUnits`, `removeMemoryUnits`, `closestMemoryUnits`, `forgetProjectMemoryFact`, `forgetUserMemoryFact`, `pruneSupersededMemoryFacts`, `MemoryWriteContext`, `MemoryWriteResult`, `MemoryForgetOutcome` | Line-preserving fact removal, the `reflex_forget` / `reflex_forget_user` paths with semantic candidates, and classifier-confirmed supersession on explicit writes |
| Semantic search | `embed.ts` | `SEARCH_*`, `isSearchableFile`, `walkSearchableProject`, `chunkSearchText`, `refreshSearchIndex`, `semanticSearchProject` | Incremental in-memory index over project text with credential/vendor filtering |
| Embeddings client | `embed.ts` | `hashText`, `normalizeVector`, `cosineSimilarity`, `embeddingInput`, `createEmbeddingClient` | OpenAI-compatible `POST <baseURL>/embeddings` client with model discovery, batching, caching and cooldown |
| Semantic cache | `embed.ts` | `SEMANTIC_CACHE_*`, `SemanticCacheEntry`, `cachedRequestInfo`, `syntheticGenerateResult`, `syntheticTextStream`, `wrapLanguageModelWithSemanticCache` | Opening-turn near-duplicate answer reuse through the AISDK language-model wrapper |
| Tool exposure | `decision.ts` | `TOOL_CORE`, `TOOL_GROUPS`, `ToolGroup`, `planToolExposure`, `applyToolExposure`, `groupCandidates`, `TOOL_TIERS`, `tierForScore` | Keeps the core, judges long-tail tools by purpose group, and falls back to a complexity tier |
| Semantic tool retrieval | `embed.ts` | `SemanticToolSelection`, `selectToolsSemantically`, `applySemanticToolExposure` | Replaces group questions with embedding top-k when an embeddings model is configured |
| `reflex_run` dispatch | `decision.ts` | `ToolCandidate`, `fitTools`, `describeToolSchema`, `inferPropsFromDescription`, `buildArgsFromSchema`, `renderToolOutput`, `truncateOutput`, `isDangerousCommandGuarded` | Schema-fit selection, argument construction, guardrail, dispatch and output rendering; `index.ts` registers the tool |
| Loop detection | `decision.ts` | `LOOP_*`, `LoopCall`, `LoopCandidate`, `canonicalJson`, `loopCallKey`, `findExactLoop`, `findLoopCandidate`, `checkLoopAndBuildWarning`, `buildLoopWarning` | Deterministic repeated-call detection plus classifier judgement for varying output |
| Edit checks | `decision.ts` | `EDIT_TOOLS`, `TS_EXTENSIONS`, `COMMAND_PARSERS`, `runParser`, `findSyntaxErrors`, `excerptAroundEdit` | Parser checks after edits and a bounded classifier bug check on medium/high |
| Plugin setup | `index.ts` | `Plugin.define`, `setup` | Wires configuration, semantic clients, all hooks, all tools and per-session state |

## 5. Hook and tool surface

| Hook | When it runs | What this plugin does | Mutations |
|---|---|---|---|
| `ctx.session.hook("context")` | Before every model call | Computes request decisions, injects warnings/notes, compacts history, applies dynamic maxTokens and tool exposure | `event.messages`, `event.options.maxTokens`, `event.system`, `event.tools` |
| `ctx.session.hook("http.request")` | Before every primary provider request | Parses the body, detects the model dialect, rewrites effort fields, optionally appends the debug log | Replaces `event.request` with a rewritten body |
| `ctx.aisdk.hook("language")` | When OpenCode resolves a language model | Wraps the model with the semantic answer cache when enabled | `event.language` |
| `ctx.tool.transform` | Plugin setup | Registers the plugin's tools (below) | Tool registry |
| `ctx.permission.hook("evaluate")` | Before a permission action executes | Scores shell commands and denies dangerous ones | `event.effect`, `event.message` |
| `ctx.tool.hook("execute.after")` | After every completed tool call | Feeds the loop guard; runs syntax and semantic checks after `edit`/`write` | Appends notes to `event.result.content`; arms loop warnings |

The plugin registers up to eight tools:

| Tool | Registered when | Purpose |
|---|---|---|
| `systemone_check_confidence` | Always | Scores the model's current reasoning; returns `CONTINUE` or `RESTART` (threshold 0.75 simple, 0.85 medium/high) |
| `systemone_reveal_tools` | Always | Lists the request's captured tool pool and restores every schema removed by automatic exposure |
| `semantic_search` | `embeddings.search` | Semantic code/docs search with file paths and line ranges |
| `reflex_remember` | `embeddings.memory` | Appends an explicit durable fact to `.ai/LONGTERM.md`; with `memoryPrune` on, classifier-confirmed facts that the new one supersedes are removed |
| `reflex_forget` | `embeddings.memory` | Removes a stored fact by its text (exact or unique substring); when the wording differs, returns the closest stored facts so the model can retry with the exact text |
| `reflex_remember_user` | `embeddings.userMemory` | Appends an explicit standing user preference to the cross-project `USER_REFLEX.md`; with `memoryPrune` on, superseded preferences are removed |
| `reflex_forget_user` | `embeddings.userMemory` | Removes a stored user preference by its text; when the wording differs, returns the closest stored preferences |
| `reflex_run` | Always | Fallback dispatcher: chooses and runs the real underlying tool, then returns its output |

## 6. System One client

All classifier traffic uses the same wire shape:

```json
{
  "model": "<classifier model>",
  "state": "<context>",
  "questions": {
    "q": { "type": "noul", "instructions": "..." },
    "choice_id": { "type": "choice", "instructions": "...", "criteria": { "option": "description" } }
  }
}
```

- `noul` answers are read from `answers.<id>.noul` and clamped to `[0, 1]`; `choice` answers read `choice`, `probabilities` and `confidence`.
- `askSystemOne` and `askSystemOneMany` retry once with `fallbackModel` when the primary model gives no usable answer. A `null` or an omitted id is the fail-open signal; callers never treat silence as "no".
- `askSystemOneManyChunked` caps each request at 32 questions.
- `createSystemOneDecisionBatcher` coalesces independent checks that arrive within 12 ms (parallel permissions, confidence checks, post-edit checks) into one question set. Sequential checks still run separately because their inputs only exist after each action.
- `createOpenCodeGoTokenProvider` is attached only for `provider: "opencode-go"`; it reads the active `opencode` / `opencode-go` connection credential and caches it until just before expiry. An explicit `apiKey` still wins.
- Request timeout is 20 seconds.

## 7. Complexity, effort and model dialects

`classifyComplexity` uses deliberately low cut-offs: `score > 0.70` is `high`, `score < 0.40` is `simple`, and everything between (cut-offs included) is `medium`.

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

Compaction runs only on the **first model call of a user request** and only when `messages.length > 48`. Tool continuations receive the already-compacted list and pass it through untouched.

1. **Keep window.** The newest `12` / `26` / `40` messages are kept verbatim for `simple` / `medium` / `high`.
2. **Separate prose from plumbing.** Older messages are split into prose and structural content. Structural messages (tool results, pure tool-call turns, reasoning blocks, image-only turns) are discarded outright past the keep window; they are never scored, preserved or folded. The assistant turns that interpreted them are the load-bearing content.
3. **Score older prose.** Each older prose message is one `noul` question ("is this load-bearing context the model still needs?"). Verdicts persist per message identity for the whole session; a `null` (classifier unavailable) is left uncached and retried on the next request.
4. **Preserve a bounded set.** Up to `COMPACT_MAX_PRESERVED` (10) older prose messages above the `0.65` relevance floor are copied verbatim with tool parts and reasoning stripped. A null score counts as relevant (fail-open), but the cap still holds.
5. **Fold the rest incrementally.** Prose that is not preserved waits in a per-session buffer. A fold pass runs when the buffer reaches 6 messages or 6,000 characters. It extracts facts into structured buckets through batched `choice` questions, so the digest keeps the specific fact rather than only the topic.
6. **Merge into the long-term block.** New lines are deduplicated, trimmed to 240 characters, and the block is pruned oldest-first to 28 lines / 1,800 characters. A pass the classifier cannot answer keeps the buffer for a later retry; a pass that answers with no bucket matches marks the buffer folded anyway.
7. **Mirror to project memory.** When `embeddings.memory` is enabled, newly folded facts are also appended to `.ai/LONGTERM.md` (only in repositories that carry `.ai/`).
8. **Assemble.** `event.messages` becomes the fold block (if any), the preserved prose messages, and the recent window. `dropOrphanToolParts` then removes tool calls without results and results without earlier calls, so compaction can never break tool-call pairing.

The digest buckets are: goal, architecture, requirements, constraints, interfaces, decisions, files, verification, state, environment, pending. Each bucket carries theme keywords; matching sentences become `choice` candidates and the classifier picks the most representative one (or `none`).

## 9. Tool exposure and `reflex_run`

`TOOL_CORE` is always kept: `read`, `grep`, `glob`, `edit`, `write`, `bash`, `shell`, `task`, the Code Mode meta-tools (`execute`, `search`, `skill`, `question`), `reflex_run`, both System One tools, `semantic_search`, `reflex_remember`, `reflex_forget`, `reflex_remember_user` and `reflex_forget_user`. Any tool the model has already used in the request's current transcript is also kept, so a multi-step task never loses a tool mid-flight.

When automatic exposure is on without embeddings, the classifier judges **purpose groups**, not individual tools:

| Group | Purpose |
|---|---|
| `web` | Fetching URLs and web search |
| `shell` | Running commands or external processes |
| `edit` | Creating or modifying files |
| `read` | Reading, listing and searching files |
| `agents` | Delegating to subagents, skills or prompts |
| `other` | The unclassified long tail |

A group below `0.35` is dropped with its whole family; a group the backend did not answer is kept (per-group fail-open). If the backend answers none of the group questions, the context hook asks one scalar tier question: `simple` keeps only `read`, `medium` keeps `read` + `edit`, `high` keeps everything. If that also fails, every tool stays exposed.

With `embeddings.toolRetrieval` and `tools: "auto"`, semantic top-k replaces the group questions. Each candidate is represented by its name and description; the prompt plus recent prose is embedded; the top `toolTopK` (8) at or above `toolMinScore` (0.2) are kept. A tool named verbatim in the prompt is always kept, and the best three candidates ride along even below the floor. If the endpoint fails, every tool stays exposed.

`systemone_reveal_tools` restores the request's captured tool snapshot and lists the agent's full tool pool. Automatic filtering resumes on the next user request.

`reflex_run` is the optional fallback dispatcher:

1. Read the real registered tool pool, excluding `reflex_run`, `systemone_reveal_tools`, `semantic_search`, `reflex_remember`, `reflex_forget`, `reflex_remember_user`, `reflex_forget_user`, `execute`, `search`, `skill`, `question` and `subagent`.
2. Build each tool's arguments mechanically from its JSON schema and the caller's `task`/`target`; a tool whose required args cannot be satisfied is never dispatched.
3. If exactly one tool fits, use it with no classifier. If several fit, embeddings pick a clear margin winner, otherwise a `choice` decision breaks the tie.
4. Run the shell guardrail before dispatching a shell-like tool.
5. Run the real tool's `execute()`, render its result, and truncate the model-facing output at 24,000 characters.

## 10. Safety, edit checks and loop guard

**Shell guardrail.** For `bash` / `shell` / `terminal` permission actions, the plugin asks one `noul` danger question and denies the action when the score is above `0.75`. A classifier error leaves the command allowed (fail-open); the guardrail itself is the only hard block in the plugin. `reflex_run` runs the same check before dispatching a shell-like tool.

**Edit checks.** After `edit` or `write`, the plugin locates the file and checks it with the first available parser: TypeScript's `transpileModule` for TS/JS, `JSON.parse` for JSON, `bash -n`, `python3 -m py_compile`, `ruby -c`, `php -l`, `perl -c`, `luac -p` or `gofmt -e` for other extensions. Parser errors are appended to the tool result. If the parser finds nothing and the session level is `medium` or `high`, one `noul` bug check scores the edited excerpt (40 lines of context each side, 8,000-character cap); under 75% confidence is reported as a review note. The first failure appends a one-retry instruction; the second appends a stop-and-ask-the-user instruction and resets the counter. A successful check clears the counter.

**Loop detection.** After every completed tool call, the plugin fingerprints the call (tool name + canonical arguments) and its result. The deterministic path flags the same call with the same output three times in the last five calls; no classifier is involved. For structurally repeated calls whose output varies, the classifier judges whether the repetition is productive at most once per two new calls, after at least four calls, using an eight-call window. The intervention threshold is `0.82`, or `0.6` once the same call appears three times. A warning names the repeated call and its evidence, is injected on the next model call, and is consumed on injection; it re-arms after four more loop calls. Every failure path is fail-open: the guard never stops the session or edits the working copy.

## 11. Embeddings subsystem

All semantic features share one client; the whole group is inert unless `embeddings` is configured.

- **Client.** `POST <baseURL>/embeddings` with `{ model, input }`, OpenAI-compatible. If `model` is omitted, the first id from `GET <baseURL>/models` is used. Vectors are L2-normalized, cached by text hash (up to 8,000 entries), batched 16 at a time with up to four requests in flight, and capped at 8,000 input characters. After a failure the client waits 30 seconds before retrying; retrieval then contributes nothing.
- **Long-term memory.** Requires a real `.ai/` directory. `.ai/LONGTERM.md` is created with a header if absent; `##` sections are chunks, bullet lists split per bullet, paragraphs split around 900 characters (2,000-chunk cap, 2 MB file cap). Each request retrieves the top `memoryTopK` chunks (default 4) at or above `memoryMinScore` (default 0.3) within a 1,800-character budget, and the injected block reminds the model to remove a fact that is no longer applicable. Writes are serialized per file, normalized for duplicate detection, and dated per session. Background capture keeps the newest 20 messages out of the extraction window, batches older prose at 6 messages / 6,000 characters, and skips messages already folded by compaction.
  - **Removal.** `reflex_forget` parses bullets and paragraphs with their original line ranges; an exact normalized match or a unique substring is deleted, empty dated sections are dropped, and every other line stays intact. When no literal match exists, the query is embedded against the most recent 500 units and the closest facts are returned as candidates — semantic similarity never deletes on its own.
  - **Supersession.** Only an explicit `reflex_remember` (or `reflex_remember_user` for user memory) can delete older facts, and only while `memoryPrune` is on (default). Its new facts are embedded against the most recent 400 stored bullets; up to 3 related facts per new fact (12 pairs per write) above a 0.55 cosine floor are each sent as one `noul` question ("does the new fact make the old one obsolete?"). A pair is removed only at a score of 0.85 or higher. Background capture and compaction never delete on their own, because their facts come from older turns and the newer stored fact is the safer one. Every failure path — embeddings down, classifier unanswered, malformed file — keeps the facts and never blocks the write.
- **User-preference memory.** A second memory file, `USER_REFLEX.md`, is not tied to any repository or `.ai/` directory: its path is a plugin option (`userMemoryPath`, a directory or a `.md` file; a directory gets `/USER_REFLEX.md` appended) and defaults to `USER_REFLEX.md` in the system Documents directory (`$XDG_DOCUMENTS_DIR`, the XDG `user-dirs.dirs` entry, else `<home>/Documents`). The installer asks for the folder on a fresh install and records it as a top-level option, telling the user to keep it findable because the file can be moved, backed up or copied. The plugin creates the file and its folder at startup. Retrieval runs on every new user request — even with no project directory — using `userMemoryTopK` / `userMemoryMinScore`, and the injected block points at `reflex_forget_user`. The block always states `USER_MEMORY_PRECEDENCE_NOTE`: repository instructions and project documentation (`AGENTS.md`, anything under `.ai/`) take precedence over user preferences whenever they conflict, since project docs describe the codebase the work actually happens in while the preference file is shared advisory context. Automatic capture reads only the user's own prose (never tool plumbing or assistant paraphrases), keeps the current user turn out of the window (the next request captures it), and buffers completed user turns at 2 messages / 1,200 characters before running `buildUserPreferenceDigest`. The digest uses `USER_PREFERENCE_BUCKETS` (communication, workflow, tools, code style, environment, personal, boundaries): the user's matching sentences become `choice` candidates and the classifier picks the most representative one per bucket (or `none`). Credential-shaped sentences (key/token/password assignments and private-key blocks) are rejected before they reach the classifier, so a secret pasted in one conversation is never carried into the cross-project file. Explicit `reflex_remember_user` writes can prune superseded preferences under the same `memoryPrune` rules and thresholds as project memory; background capture never deletes.
- **Semantic search.** Walks the project, skips vendor/build directories, lockfiles, binary extensions and credential material (`.env*`, `id_rsa*`, `*.pem`, `*.key`, `credentials*`, `.npmrc`, `.netrc`, `.pgpass`, and similar). Hidden directories are skipped except `.github`, `.ai`, `.agents`, `.claude` and `.cursor`; `LONGTERM.md` and `USER_REFLEX.md` are excluded because memory has its own retrieval path (a user-memory location may sit inside a project). Files are capped at 512 KB, the whole index at 6 MB of text, chunks at 2,400 characters with 8 lines of overlap. The index is in memory, refreshes incrementally by mtime/size, and has a 60-second TTL.
- **Answer cache.** Off unless `cache: true`. Only an opening turn with one plain-text user message (max 4,000 characters) and no assistant/tool history is cacheable; the scope includes project, provider, model, system prompt, sampling options and tool definitions. A near-duplicate at or above `cacheThreshold` (0.95) returns the stored plain-text answer without a provider call. Answers containing tool calls or non-`stop` finishes are never stored. Entries are in memory, capped at 200, with a 24-hour TTL.

## 12. Persistent state and files

| Path | Written by | Contents |
|---|---|---|
| `.ai/LONGTERM.md` | Plugin (only when `.ai/` exists) | Human-readable Markdown memory: header plus dated `##` sections of bullet facts; edited by the compaction fold, background capture, `reflex_remember` and `reflex_forget` (superseded facts are removed when `memoryPrune` is on) |
| `USER_REFLEX.md` | Plugin (at the configured user path, independent of any project) | Cross-project user-preference Markdown memory: header plus dated `##` sections of bullet preferences; edited by the preference capture pass, `reflex_remember_user` and `reflex_forget_user`. Created in the system Documents directory by default; the file is the user's to move, back up or copy, and `userMemoryPath` follows it |
| OpenCode config (`opencode.json` / `opencode.jsonc`) | `install.sh` | Adds or merges the plugin entry; comments and formatting are preserved; a `<config>.agent-reflex.bak` backup is kept |
| `debugLog` option | Plugin | Optional append-only log of primary request bodies after effort rewrites, permission evaluations and guard scores |
| Legacy `plugins/reflex/index.ts` | `install.sh` (fallback only) | Local copy of the plugin used only when the standard package install is unavailable |

Everything else is process memory. The plugin keeps per-session maps in `index.ts` for the effort level, dynamic-effort flag, request decision cache, history fold state, history scores, available-tool snapshots, skill suggestions, project orientation note and loop-guard state; `embed.ts` holds the semantic answer cache, project and user memory capture state, the shared long-term chunk cache and search indexes; `provider.ts` holds the local-server probe cache.

## 13. Installer (`install.sh`)

`install.sh` is a Bash 4.0+ script (`set -euo pipefail`, `#!/usr/bin/env bash`) that installs or updates the plugin, the OpenCode config entry and the agent skill.

**Discovery.** It looks for `opencode.json` or `opencode.jsonc` under `${XDG_CONFIG_HOME:-$HOME/.config}/opencode` and `~/.opencode`; the first existing file decides the config directory. The legacy plugin copy would live at `<config-dir>/plugins/reflex`. A JS runtime for the config merge and endpoint probe is selected in order: `bun`, `node`, `deno`.

**Fresh install.**

1. Stop before prompting when the `opencode` CLI is not on `PATH`.
2. Ask for the provider (`llamacpp`, `ollama`, `lmstudio`, `typesafe`, `openrouter`, `vercel`, `opencode`, `opencode-go`, `custom`), the base URL for remote/custom servers, the model, an optional API key (`{env:NAME}` supported), an optional fallback model, an optional debug log, and the folder for the cross-project `USER_REFLEX.md`. The memory folder prompt defaults to the system Documents directory and tells the user to store the file somewhere easy to find and remember, since it can be moved, backed up or copied later. The answer is recorded as the top-level `userMemoryPath` option (a directory gets `/USER_REFLEX.md` appended; a `.md` answer is the file), so it never opts the installation into the embeddings group on its own.
3. Run `verify_systemone` unless `AGENT_REFLEX_SKIP_VERIFY=1`: field-shuffle checks first, then a real `POST <baseURL>/systemone` probe with one `noul` question. The endpoint must answer `answers.probe.noul` as a finite number (the expected confidence range is `[0, 1]`); HTTP 404, 401/403, non-System-One JSON and connection failures each name the likely fix. The probe times out after 10 seconds.
4. Install the agent skill through the skills CLI (`bunx skills` or `npx --yes skills`) when available.
5. Install the plugin as a standard package with `opencode plugin add github:psygreg/agent-reflex` (v2 CLI) or `opencode plugin github:psygreg/agent-reflex -g` (v1 CLI), then merge the classifier options into the entry the CLI wrote.
6. If the package CLI is unavailable or fails, fall back to the legacy local copy (`plugins/reflex` + a `./plugins/reflex` entry) and print a manual entry when no JS runtime can merge it.

**Update mode.** An existing standard entry or legacy copy is detected before any prompt. A standard install is left alone: unpinned package plugins refresh on server startup, and the configured options are never touched. A legacy local copy is migrated to the standard package when the OpenCode CLI can install it; the legacy options are carried into the new entry and the stale copy is removed. If migration fails, the local copy is updated in place. The skill is installed if missing, and the script exits without asking questions.

**Config merge.** Both `merge_entry` (standard) and `make_entry` (legacy) are JSONC-aware: they scan strings and comments, insert only the plugin's own entry into the root `plugins` array, preserve formatting, write the file, validate a comment-stripped parse, and restore the backup on failure. Optional keys are omitted when empty. `PLUGIN_USER_MEMORY_PATH` is written as the top-level `userMemoryPath` option. The standard merge also supports `PLUGIN_MIGRATE=1` to lift options from a legacy entry and remove it.

**Exit behavior.** A missing `plugins/opencode` source stops a fresh install. A missing OpenCode CLI stops a fresh install before prompts. A failed verification stops the install before anything is written. `AGENT_REFLEX_SKIP_VERIFY=1` is an explicit escape hatch for environments that cannot reach the endpoint: it skips the probe together with the field-shuffle checks, so only use it when the answers have already been checked by hand.

## 14. Agent skill and packaging

`.agents/skills/agent-reflex/SKILL.md` is the agent-facing brief. It documents the requirement, the capabilities, the embeddings configuration, the update command (`bash install.sh </dev/null`), the fresh-install question order, the endpoint-verification behavior, and the instruction to report the installer's messages and ask the user to restart OpenCode rather than restarting it from inside the session. When the skill is installed standalone, it clones the repository to `/tmp/agent-reflex` and uses the clone's installer.

`package.json` publishes `plugins/opencode`, the skill, `install.sh`, `opencode.example.jsonc`, `README.md` and `LICENSE`. The plugin entry is `exports["."]`, and `@opencode/plugin >=2` is a peer dependency. The installer prefers the CLI-managed standard package so there is only one installation path; the local-copy layout exists only as a fallback for older CLIs, offline machines or missing JS runtimes.

## 15. Configuration reference

Plugin options (from the entry in `opencode.json(c)`):

| Option | Default | Meaning |
|---|---|---|
| `provider` | `custom` | Preset that supplies the default `baseURL`; `opencode-go` is opt-in and uses the signed-in OpenCode account unless `apiKey` is set |
| `baseURL` | preset-dependent | System One endpoint root; required for `custom`; the classifier is called at `<baseURL>/systemone` |
| `model` | required | Classifier model id |
| `fallbackModel` | none | Second classifier model on the same endpoint and key, retried once when the primary gives no usable answer |
| `apiKey` | none | Bearer token; `{env:NAME}` supported |
| `debugLog` | none | File path for appended request/permission/guard diagnostics |
| `tools` / `toolExposure` | `all`, or `auto` when embeddings tool retrieval is configured and the key is unset | `auto` narrows the exposed tool set; `all` keeps every schema |
| `loopDetection` | `auto` | `auto` watches completed tool calls; `off` disables the guard |
| `skillSuggestions` | `auto` | `auto` judges the skill catalog on the opening prompt; `off` disables it (`skills` is an alias) |
| `agentDocs` | `auto` | `auto` injects the one-shot `AGENTS.md` / `.ai/` pointer; `off` disables it |
| `userMemoryPath` | Documents directory | Location of the cross-project `USER_REFLEX.md` (also accepted inside `embeddings`). A directory gets `/USER_REFLEX.md` appended; a path ending in `.md` is the file. Takes effect only while embeddings are configured; the installer writes it here |
| `embeddings` | absent | Enables the semantic group; accepts an object, a base-URL string, or `true` for defaults |

Embeddings object:

| Field | Default | Meaning |
|---|---|---|
| `baseURL` | `http://127.0.0.1:1118/v1` | OpenAI-compatible embeddings endpoint |
| `model` | auto-discovered | Model id; when omitted, the first model from `<baseURL>/models` is used |
| `apiKey` | none | Optional bearer token; `{env:NAME}` supported |
| `timeoutMs` | `20000` | Per-request timeout, clamped to 1,000–120,000 ms |
| `toolRetrieval` | `true` | Replace classifier tool-group questions with semantic top-k |
| `toolTopK` | `8` | Long-tail tools kept per request (1–64) |
| `toolMinScore` | `0.2` | Cosine floor for a tool match |
| `memory` | `true` | Enable `.ai/LONGTERM.md` memory (inert without `.ai/`) |
| `memoryTopK` | `4` | Memory chunks injected per request (1–16) |
| `memoryMinScore` | `0.3` | Cosine floor for a memory chunk |
| `memoryPrune` | `true` | Remove a stored fact when an explicit `reflex_remember` (or `reflex_remember_user` for user memory) supersedes it; background writes never delete |
| `userMemory` | `true` | Enable the cross-project `USER_REFLEX.md` preference memory; active regardless of `.ai/` |
| `userMemoryPath` | Documents directory | Accepted alias for the top-level option, for hand-written configs |
| `userMemoryTopK` | `4` | User-preference chunks injected per request (1–16) |
| `userMemoryMinScore` | `0.3` | Cosine floor for a user-preference chunk |
| `search` | `true` | Register the `semantic_search` tool |
| `cache` | `false` | Enable the semantic answer cache; opt-in even when embeddings are configured |
| `cacheThreshold` | `0.95` | Similarity needed for a cache hit (0.5–1) |
| `cacheMaxEntries` | `200` | In-memory cache bound (1–2,000) |

`protocol` and `primaryBackend` are deprecated: they are accepted for compatibility, warn, and have no effect. The classifier always uses the System One shape, and effort control is always detected per request.

## 16. Failure behavior and invariants

| Failure | Behavior |
|---|---|
| Classifier unreachable, rejects, or returns malformed JSON | `ask*` returns `null`/`{}`; complexity and effort are not applied; history scoring fails open (null counts as relevant), so prose is retained up to the preservation cap and the fold waits for a later retry; tool groups fall back to the tier question and then to keeping every tool; no classifier verdict for skills, loops or edit confidence is produced; the shell guardrail allows the action (fail-open) |
| Embeddings endpoint unreachable | Semantic tool selection keeps every tool; project and user memory inject nothing; `semantic_search` says it is unavailable; `reflex_forget` / `reflex_forget_user` fall back to literal matching and return no semantic candidates; the answer cache misses; requests resume after the 30-second cooldown |
| Memory supersession check fails | The new fact is still written; every older fact is kept (fail-open), and the classifier/embeddings failure is logged once per write |
| Repository has no `.ai/` directory | Project memory is disabled, `.ai/LONGTERM.md` is never created, and no project memory file is written. Cross-project `USER_REFLEX.md` memory is unaffected |
| The user-memory file or folder cannot be created | The plugin warns and user memory reads/writes fail open to silence; the session and every other feature continue |
| OpenCode has no AISDK hook | The semantic answer cache is not registered; every other feature is unaffected |
| OpenCode Go has no signed-in credential and no `apiKey` | Classifier requests are unauthenticated and fail open; the warning is logged once |
| A fresh install has no JS runtime | The endpoint probe and config merge are skipped with a warning; the plugin falls back to a local copy and a printed manual entry |
| The installer has no OpenCode CLI | A fresh install stops before prompting; an update still installs the skill and refreshes an existing legacy copy |
| Config merge fails validation | The original config is restored from `.agent-reflex.bak` and the install reports the failure |

The invariant is consistent: classifier and embeddings failures degrade features, never the session. The only hard stop is a confident shell-guardrail denial, and even that check fails open when the classifier cannot answer.

## 17. Compatibility and development

- **Harness:** OpenCode V2 only. The package declares `@opencode/plugin >=2` as a peer dependency and uses `Plugin.define` plus the V2 context domains; there are no V1 hooks or other-agent shims.
- **TypeScript:** ES2022 modules, `strict: true`, `noEmit`. The runtime is four ESM modules under `plugins/opencode/`; keep the dependency direction `index.ts` → `decision.ts` / `embed.ts` / `provider.ts`, with `embed.ts` → `decision.ts` → `provider.ts`. The runtime imports only the host API and Node/Bun globals; heavy optional parsers such as `typescript` are loaded with dynamic `import()` and their absence degrades the edit check.
- **Bash:** `install.sh` requires Bash 4.0+ for associative arrays (macOS's system Bash 3.2 is too old) and targets Unix-like environments with `read -r -p`; it disables color when stdout is not a TTY or `NO_COLOR` is set.
- **Checks:** `bun run check` runs `tsc --noEmit` over `plugins/**/*.ts`. There is no committed test suite; temporary harnesses are required by `AGENTS.md` for every change.
- **No build:** OpenCode loads the TypeScript entry directly. `package.json` has no build script; the `files` list determines what the package CLI publishes.

## 18. Extension points

| To add… | Change |
|---|---|
| A new classifier question | Add it to the batched request in the `context` hook (`index.ts`), add the cache field to `RequestDecisionCache` (`decision.ts`), and define the fail-open default when the answer is `null` |
| A new effort dialect | Add a model parser and an in-place applier in `provider.ts`, wire it into `detectBackend`, add any per-level constants, and document the fields in this file and the example config |
| A new embeddings feature | Add the config field in `resolveEmbeddingsConfig` (`provider.ts`), build it on the shared client in `embed.ts`, keep the failure path silent, and register a tool in `index.ts` only if the feature is user-invoked |
| A new provider preset | Add to `PRESET_BASE_URLS` (`provider.ts`), then to `install.sh` `PRESET_URL` / `PRESET_MODEL` / `PRESET_HINT` and the provider prompt case; update the README and `opencode.example.jsonc` |
| A new tool | Register it through `ctx.tool.transform` in `index.ts`; add it to `TOOL_CORE` in `decision.ts` if it must never be trimmed, and to the `reflex_run` meta-tool exclusion set if it must not be dispatched |
| A new file written by the plugin | Keep it inside `.ai/` or at an explicitly configured user path (`debugLog`, `userMemoryPath`); document the path here and in the memory feature's opt-in rules |

## 19. Known limitations

- LM Studio effort control is blocked upstream: its OpenAI-compatible endpoint documents no reasoning field, so those requests stay untouched.
- Effort dialects cover the providers listed in §7; other providers and model generations receive no rewrite until a dialect is added.
- The semantic answer cache is process memory only and is cleared when OpenCode restarts.
- The semantic search index is process memory only; it rebuilds after a restart.
- Memory maintenance scans the most recent 500 units for `reflex_forget` / `reflex_forget_user` candidates and 400 stored bullets for supersession, so very large memory files are cleaned incrementally from the newest end; an older fact can still be removed explicitly by its text.
- User-preference capture reads only the user's own turns, and only sentences carrying a preference-bucket signal become candidates; a preference stated only in an assistant paraphrase, or with none of those signals, is not captured automatically (save it explicitly with `reflex_remember_user`).
- The `context` hook remains the orchestration point in `index.ts`: it combines the decision and embedding verdicts into one request. The capability implementations live in `decision.ts` and `embed.ts`, so extending a feature usually means editing the owning module and wiring it in `index.ts`.
