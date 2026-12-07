# Cardinal
Cardinal is an OpenCode plugin for coding agent workflow optimization and safeguarding. Most orchestration runs on an OpenAI-compatible embeddings model; a System One decision model is kept for the safety-critical checks and one advisory workflow classification: command risk, the confidence tool and the conversation's task type.

### Goals
- Safeguard against potentially dangerous shell commands
- Improve token efficiency
- Deliver more reliable solutions to tasks

### Requirements
Most capabilities need an OpenAI-compatible text embeddings endpoint (`POST <embeddings.baseURL>/embeddings`, `{ model, input }`): llama.cpp, Ollama, LM Studio and OpenCode Go all serve that shape. The embeddings model drives tool retrieval, history compaction, skill suggestions, memory, semantic search, loop detection and dispatch.

The System One decision model at `<baseURL>/systemone` is still required, but it is only asked narrow questions: the shell guardrail, command checks before `cardinal_run` dispatches a shell-like tool, the on-demand confidence tool, and one workflow classification per conversation. The guardrail first runs a local command analyzer: provably safe development traffic never reaches the model, a command with a concrete dangerous shape is confirmed by the `noul` block question plus the typed `choice` risk question, and an unknown command is escalated only when it carries a concrete structural risk marker (credential/device paths, uploads, privilege, system control, deletion, history rewrites). Read-only traversal and searches are allowed outside the workspace unless they name credentials or devices, and words inside search patterns or ordinary arguments are never treated as risk markers. The confidence check grounds a `noul` circularity question in the user's current request. The workflow check asks one `choice` question over a one-sentence summary of the opening request and returns the Information, Work or Multi-step job instruction set for the rest of the conversation. Every classifier request is fitted to the model's context window before it is sent (see `decision.contextWindow` below), so a small local model is never sent a prompt larger than it can hold.

OpenCode Go is opt-in for both models. Select `decision.provider: "opencode-go"` for the decision model and/or `embeddings.provider: "opencode-go"` for embeddings. Leave the model unset (or use `"auto"` / `"cheapest"`) and the plugin reads the live Go catalog and picks the cheapest advertised model of that kind; an explicit model ID always wins. Current Go IDs include `jev-1.14`, `gemini-decision-1` and `gpt-6-luna-decision` for decisions, and `qwen3-embedding-8b`, `text-embedding-3-small` and `gemini-embedding-2` for embeddings. Go needs no separate API key — the plugin reads the credential of the account signed in through the OpenCode integration, and usage is billed to that account's Go subscription. A configured `apiKey` still takes precedence. The preset is never selected automatically, so existing configurations are unaffected.

To run decision and embeddings models locally, the plugin was tuned for [nomic-embed-text-v1.5](https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF) for embeddings and [Julia-1](https://huggingface.co/ggml-org/Julia-1-GGUF) for decisions, so it's easily viable on modest hardware. We recommend you use these models, or similar ones.

### Features
- **Embedding-driven history compaction**: when history grows long, the plugin compacts on **every model call**, not only on the first call of a request — the V2 host rebuilds each request's message list from the session store, so this is what keeps long tool continuations bounded. The most recent 40 messages stay verbatim (local tiny models use a keep window sized to their context), the active user request is always pinned even when a long tool chain pushes it past that window, the older prose closest to the current request is preserved (bounded), and the rest is folded into a compact structured digest. Folding is incremental: each compaction only summarizes the messages that aged out of the keep window since the last fold — batched so short turns stay cheap, folded once per session — and appends their facts to a persistent per-session long-term block, so per-request compaction cost stays roughly flat as the session grows. Tool outputs, tool-call plumbing and thinking/reasoning blocks past the keep window are not scored: they are discarded outright, since the assistant turns that interpreted them are the load-bearing content
- **Confidence tool**: on the first model call of a request the plugin suggests `systemone_check_confidence`, which asks the decision model whether the current plan is circular or stuck, with the user's request as context, and returns CONTINUE or RESTART at a 75% confidence threshold. Repeated thoughts reuse the cached verdict and at most two actual checks run per user request, so a model cannot turn the tool into a polling loop. Together with the shell guardrail (and its `cardinal_run` command check), it is the only remaining classifier path for safety
- **Workflow task type**: on a conversation's opening prompt the plugin asks the model to summarize the request in one sentence and call `systemone_task_type`. One typed `choice` question classifies it as Information (gather and present, no further action), Work (direct few-step tasks) or Multi-step job (planning, verification and careful execution). The matching instruction payload is then injected on every model call of that conversation, and later prompts stay on the first classification because a conversation keeps one task type. Subagents do not classify, and a classifier failure simply leaves the conversation without a note (`workflowTask` option)
- **Tiny local-model enhancer** (default on, `tinyEnhancer`): when the main model is served from a loopback/LAN endpoint, the plugin adds a compact task contract for code/terminal work, document writing, web research or tool use, leaves a short reminder on tool continuations, compacts history on **every model call** with a keep window sized to the model's real context, and extractively compresses long web/search/shell outputs with the embeddings model. Task routing uses embeddings first, then a lexical signal, with the typed decision model only as a guarded fallback. Remote models are never touched; `tinyEnhancer: false` disables the whole feature
- **Embedding-driven tool exposure**: with `embeddings.tools: "auto"` (implied when embeddings + tool retrieval are configured and `embeddings.tools` is unset), each tool is represented by its name and description, the prompt is embedded, and only the top-k closest long-tail tools are kept. The common core (read/search/edit/shell/task, plus the `execute`/`search`/`skill`/`question` meta-tools where the harness routes everything through them) and any tool already used in the session are never removed, so a multi-step task never loses a tool mid-flight. If a needed tool was trimmed, `systemone_reveal_tools` lists the agent's tool pool and restores all schemas for the current user request. Automatic exposure requires embeddings; without them every tool stays exposed
- **Embedding-driven skill suggestions**: on a conversation's initial prompt, the task and each available skill's description are embedded and every candidate above the similarity threshold is suggested for the model to load through the `skill` tool. Follow-up prompts are not re-checked, and a skill drops out of the nudge once the model has loaded it. Suggestions always use the full policy; a suggestion is optional help and stays silent when the catalog or embeddings endpoint is unavailable
- **Project agent-docs nudge**: on a conversation's initial prompt the plugin checks the project root for `AGENTS.md` and a non-empty `.ai/` directory, and, when found, injects a one-line note telling the model to read them before starting. The note is only sent on the opening prompt; the check is a filesystem stat, not a model call (`agentDocs` option)
- **Long-term project memory** (with embeddings): in a repository carrying a `.ai/` directory, `.ai/LONGTERM.md` is created automatically and durable facts — preferences, conventions, decisions, gotchas, environment details — are stored there as embedded chunks. Compaction mirrors only the durable lines from its digest, and a background capture pass extracts durable facts from older turns through a lexical plus embedding durability gate: session-bound narration, progress reports, command output, questions and task state are rejected, so the file does not fill with transient work notes. The `cardinal_remember` tool appends an explicit fact. Facts already covered by `AGENTS.md` / `ARCHITECTURE.md`, near-duplicates of stored facts and non-fact fragments are not written, and existing duplicates or session-bound prose are auto-healed at startup. On each new user request the prompt is embedded against the most recent 400 chunks and only the closest are injected, so the whole file never rides in context. A stored fact that an explicit remember contradicts is removed when `memoryPrune` is on (embeddings narrow the candidates, and update/negation language confirms the deletion), and `cardinal_forget` removes any fact that is no longer applicable — by its stored text, or by showing the closest matches when the wording differs. The feature is inert without a `.ai/` directory, and the file is plain Markdown that can be edited by hand (`memory` option; retrieval bounds `memoryTopK` / `memoryMinScore`; maintenance `memoryPrune`)
- **Cross-project user-preference memory** (with embeddings): a `USER_CARDINAL.md` file at a location you choose — `USER_CARDINAL.md` in your Documents directory by default — keeps standing preferences (communication style, workflow, tools and conventions, environment, personal context, boundaries) and is always active, with or without a `.ai/` directory and even outside a repository. A background pass reads only your own turns and distills them into preference facts; `cardinal_remember_user` and `cardinal_forget_user` save and remove one explicitly. Only the chunks closest to the current request are injected, considering the most recent 200 preferences. Repository instructions and project documentation (`AGENTS.md`, anything under `.ai/`) always take precedence over user preferences when they conflict. The file is plain Markdown that can be edited, moved, backed up or copied to another machine — update `embeddings.userMemoryPath` if you move it (`embeddings.userMemory`, `embeddings.userMemoryPath`, `embeddings.userMemoryTopK` / `embeddings.userMemoryMinScore`)
- **Semantic code/docs search** (with embeddings): the `semantic_search` tool indexes the project's text files by meaning, with file paths and line ranges, so the model can find the place that handles a concept without a sequence of grep/list/read round-trips. Files are chunked with overlap, the index refreshes incrementally by mtime/size, and generated/vendor directories, lockfiles and credential files are skipped (`search` option). On a conversation's initial prompt the plugin advises the model to reach for it on concept-level lookups
- **Semantic answer cache** (with embeddings, off by default): the opening turn of a conversation is embedded and compared against previously answered opening questions. A lookup skips the embedding entirely when no stored entry belongs to the current scope. A near-duplicate above `cacheThreshold` (default 0.95) returns the stored plain-text answer without contacting the provider. The model, system prompt, tool set and sampling options must match, and answers containing tool calls are never cached (`cache` option)
- **Embedding-driven tool dispatch** (`cardinal_run`): an optional fallback for when the model cannot decide which underlying tool a task needs. It narrows the pool by schema fit, picks the closest tool by meaning, runs it and returns its real output. The shell guardrail still runs before dispatching a shell-like tool
- **Embedding-driven stuck-loop detection**: after each completed tool call the plugin fingerprints the call and its result. Identical arguments with identical output are flagged deterministically; a repeated call whose output varies is first checked with a cheap local token comparison, and only ambiguous outputs are compared by embedding. Near-identical outputs trigger the same "change approach" warning. Detection is conservative, delivered once per loop and repeated only if the loop persists
- **Syntax checks**: after `edit` / `write`, language parsers check the file (TypeScript/JavaScript, JSON, Bash, Python, Ruby, PHP, Perl, Lua, Go), with one retry and then an ask-the-user stop. No classifier call is involved
- **Shell guardrail**: blocks commands that may damage a repository, remove files without backup or leak secrets. A local command analyzer first recognizes ordinary development work — reads/searches/tests/builds, package installs, project-relative file operations, non-force git writes, public GET fetches, project-relative pipelines/redirections, read-only `systemctl`/`service`/`loginctl` diagnostics, wrappers such as `env`/`timeout`/`nice`, and safe `cd` chains — so those commands never spend a decision request. Read-only exploration (searching, listing, reading logs or sibling projects) is allowed outside the workspace too, unless it names a credential path or a device. Commands with a concrete dangerous shape (root/home deletion, disk writes, privilege escalation, credential reads, remote uploads, destructive git, critical-process kills) are confirmed by the `noul` block question and the typed `choice` risk question; an unknown command is escalated only when it carries a concrete structural risk marker. Search patterns and ordinary argument text are data, not file paths or risk markers, so grepping for a word such as `token` or `secret` is not treated as reading a credential. The guardrail blocks when the confirmed danger score clears 0.70. The same check runs before `cardinal_run` dispatches a shell-like tool. Exact command scores are cached (2,048 entries), so repeated test/build/status commands skip the classifier; a failed classifier trips a 60-second circuit and uses the configured fallback, if any. This is the only hard block in the plugin, and it fails open when no classifier can answer
- **Classifier context-window safety**: every System One request (state plus questions) is fitted to the decision model's context window. The window is read from `decision.contextWindow` when set, otherwise discovered once from `<baseURL>/models` on local/LAN endpoints, with a conservative fallback. Decision models generate no completion text, so only a small protocol margin is reserved and the state gets all the room the questions do not need; sets are split by the 4-question cap and by serialized request size, and an oversized state or question is truncated instead of overflowing the model

### Running both models on one machine

The decision and embeddings endpoints often share one laptop's memory. The plugin keeps a single cross-model inference budget instead of letting every feature open its own requests:

- **One shared gate.** Both clients go through `sharedInferenceGate`. The automatic concurrency is 1 when the embeddings endpoint is local (or only the decision model is configured), 2 when only the decision endpoint is local, and 3 when both are remote. Set the top-level `inferenceConcurrency` option (1–8) to override it. Decision checks take the next free slot before queued embedding batches, so a shell guardrail check is not stuck behind semantic indexing.
- **Small local batches.** Local embeddings default to 4 texts per request and 2,000 characters per text (`embeddings.batchSize` / `embeddings.maxInputChars` override). Remote endpoints keep 16 / 8,000. If a local server still rejects an oversized input (llama.cpp's default physical batch is 512 tokens), the client retries that text with a smaller slice and keeps the rest of the batch, so one long file cannot disable every semantic feature.
- **Batch-mode consistency.** A one-text request and a multi-text batch take slightly different numeric paths in llama.cpp (the same text moved by up to ~0.004, cosine ~0.9993). The client appends a one-token sentinel to one-text requests so a query and an identical document take the same path (residual batch-shape differences are below ~1e-4); the sentinel is never cached or returned. This matters for semantic search, where the query is embedded alone and the indexed chunks in batches.
- **K/V cache quantization is inert for the bundled embedder.** nomic-bert is non-causal, so `-ctk`/`-ctv` do not enter the embedding computation. On Q8_0 and Q5_1/Q4_1 servers, 75 realistic texts produced identical vectors, and tool, skill and history decisions were identical. Choose the cache type for memory use, not expected embedding accuracy.
- **Bounded prefetch and indexing.** A request prefetch is skipped above 24 texts, so one prompt never queues the whole tool/memory catalog. A first `semantic_search` indexes at most 48 new chunks per call and continues on the next search; it does not queue the whole repository at once.
- **Smaller local decision window.** An automatically discovered local decision window is capped at 2,048 tokens; `decision.contextWindow` raises it explicitly. This keeps the encoder sequence short for commands and plans.
- **Server flags still matter.** The plugin can only limit requests it sends. Start each local server with one slot and a modest context, for example `llama-server ... --parallel 1 -c 2048` (or `-np 1`), and keep `--sleep-idle-seconds` so an idle model releases memory. Two servers each started with four slots and a large context can exhaust a laptop even when the plugin sends one request at a time. If an OpenVINO GPU build reports `Compute error` on a MoE embedding model, use the standard CPU `llama.cpp` image (or a model that builds on your GPU) for the embedding server.
- **OpenVINO compiled-model cache.** The OpenVINO backend compiles a graph per input shape and stores it under `GGML_OPENVINO_COMPILED_MODEL_CACHE_DIR`. A decision model that receives many different prompt lengths can grow that cache to many gigabytes and keep a large compiled model resident even though the GGUF itself is small. For the small decision model, the standard CPU `llama.cpp` image avoids that cache; if you keep OpenVINO, clear the decision model's cache directory after changing prompt sizes.

### Tiny local models

The top-level `tinyEnhancer` option (default `true`) activates an enhancement layer only when the **main session model** is served from `localhost`, a loopback address or a private LAN host. The gate reads the provider's configured base URL, falls back to the URL observed on the first primary request, and treats an unknown endpoint as remote — a cloud model can never receive it by accident. Set `"tinyEnhancer": false` to disable the layer entirely.

For an active local session the enhancer:

- **Routes the request** to one of four task shapes — code/terminal, documents, web research or tool use — using the embeddings model's nearest exemplars. A lexical router handles a low-confidence or unavailable embeddings answer, and the typed System One `choice` question is consulted only when both leave the task unclear. The decision model is deliberately not the primary router: a tiny decision model calibrated for narrow safety policies is not a reliable general intent classifier.
- **Injects a compact contract** for that task on the first model call of each user prompt, and a one-line reminder on tool continuations. The contract states only the rules tiny models lose first: exact paths/tool arguments, no invented facts, read-before-edit and verify-after-edit, format/length for documents, citations for web results, and one tool call at a time. It ends with a task-specific final output rule (one solution, no meta-commentary, input URLs only, JSON-only tool arguments) because the last instruction carries the most weight with a tiny model and counters format drift from a quantized cache.
- **Compacts history on every model call** once the transcript exceeds a window-sized trigger (10–16 messages instead of the default 48). The keep window, preservation cap, fold batch and digest block are all smaller and scale with the model's useful context, capped at 16k even when the server advertises 64k or more. Long prompts are disproportionately slow with a quantized K/V cache and a tiny model loses facts before the advertised limit, so the cap keeps the working transcript in the reliable range. The per-session fold state makes repeated rounds stable, and tool-call/result pairing is still repaired after each pass.
- **Compresses long tool outputs** before they enter the transcript. Web/fetch/search results and long shell/test logs are split into passages, scored against the user's request by the embeddings model, and reduced to the most relevant passages plus head/tail anchors, error lines and URLs. `read`, `edit` and file-dumping shell commands are never compressed, so exact source text remains available for editing. If embeddings are down, a lexical scorer provides the same extractive pass; every failure leaves the original output untouched.

All three paths fail open. The enhancer never blocks a tool, changes a remote model's request, or breaks a session when the embeddings or decision endpoint is unavailable.

### Decision model

The safety-critical decision model is configured in the `decision` block:

```jsonc
{
  "package": "psygreg/cardinal",
  "options": {
    "decision": {
      "provider": "llamacpp",
      "baseURL": "http://127.0.0.1:1123/v1",
      "model": "liquid-d1"
    }
  }
}
```

- `provider` selects the default endpoint (`llamacpp`, `ollama`, `lmstudio`,
  `typesafe`, `openrouter`, `vercel`, `opencode`, `opencode-go`, or `custom`).
  `custom` requires `baseURL`.
- `model` is the decision-model ID. On OpenCode Go it may be omitted (or set to
  `"auto"` / `"cheapest"`) to use the cheapest advertised decision model.
- `baseURL`, `fallbackModel`, `apiKey` and `contextWindow` live in the same
  block. `apiKey` supports `{env:NAME}`; OpenCode Go can omit it to use the
  signed-in account.
- `contextWindow` is fitted before every request. When omitted, a local/LAN
  endpoint is probed once at `<baseURL>/models` and capped at 2,048 tokens; a
  remote endpoint defaults to 8,192.
- `workflowTask` (default `true`) classifies the conversation's opening request
  as Information, Work or Multi-step job and injects the matching workflow
  instructions on every model call. A conversation keeps its first
  classification; classifier failure leaves it uninjected.

### Embeddings

The workflow features above are enabled by adding an `embeddings` object
pointing at any OpenAI-compatible embeddings endpoint (`POST <baseURL>/embeddings`
with `{ model, input }`; llama.cpp, Ollama and LM Studio all serve that shape):

```jsonc
{
  "package": "psygreg/cardinal",
  "options": {
    "decision": {
      "provider": "llamacpp",
      "baseURL": "http://127.0.0.1:1123/v1",
      "model": "liquid-d1"
    },
    "embeddings": {
      "baseURL": "http://127.0.0.1:1118/v1",
      "model": "/models/Qwen3-Embedding-0.6B-Q8_0.gguf",
      "userMemoryPath": "/home/you/Documents/USER_CARDINAL.md",
      "toolRetrieval": true,
      "memory": true,
      "search": true,
      "cache": false
    }
  }
}
```

For OpenCode Go, point both model blocks at the Go surfaces and let the plugin
choose the cheapest advertised models from the live catalog:

```jsonc
{
  "package": "psygreg/cardinal",
  "options": {
    "decision": {
      "provider": "opencode-go"
    },
    "embeddings": {
      "provider": "opencode-go"
    }
  }
}
```

`embeddings.baseURL` defaults to `http://127.0.0.1:1118/v1`. With
`embeddings.provider: "opencode-go"` it defaults to
`https://opencode.ai/inference/go/openai/v1` and falls back to the signed-in
OpenCode account when `embeddings.apiKey` is absent. For any other endpoint,
`model` may be omitted to auto-discover the first model served at
`<baseURL>/models` (llama.cpp reports the loaded GGUF path there); on OpenCode
Go, omitting `model` (or using `"auto"` / `"cheapest"`) picks the cheapest
advertised embeddings model instead. An explicit model ID always wins.
`apiKey` is optional and supports `{env:NAME}`. The endpoint sees every text it
is asked to embed — prompts, tool descriptions, memory chunks and code chunks —
so keep it on the local machine when the source must not leave it.

The only top-level options are general features that do not depend on either
model endpoint: `debugLog`, `inferenceConcurrency`, `loopDetection`, `agentDocs`
and `tinyEnhancer`. Everything that configures or depends on a model lives in
the `decision` or `embeddings` block. Legacy top-level decision/embedding options
are still accepted with a deprecation warning, but new configurations should use
the blocks.

Feature switches and tuning (defaults in parentheses):

| Option | Default | Meaning |
| --- | --- | --- |
| `provider` | none (generic endpoint) | Set to `opencode-go` to use Go's embeddings surface, the signed-in OpenCode account, and automatic cheapest-model selection. Any other endpoint keeps `baseURL` / `apiKey` as written |
| `model` | auto | Explicit embeddings model ID. When omitted (or `"auto"` / `"cheapest"`), OpenCode Go resolves the cheapest advertised embeddings model from the live catalog; other endpoints use the first model from `<baseURL>/models` |
| `tools` / `toolExposure` | `auto` when tool retrieval is on, otherwise `all` | `auto` narrows the exposed tool set with embeddings; `all` keeps every schema. Lives in the embeddings block because automatic exposure depends on the embeddings endpoint |
| `toolRetrieval` | `true` | Semantic top-k tool exposure. When `tools` is unset, configuring embeddings also opts into automatic tool exposure; an explicit `"tools": "all"` still wins |
| `toolTopK` / `toolMinScore` | `8` / `0.2` | Long-tail tools kept per request, and the cosine floor for a match |
| `memory` | `true` | Read/write `.ai/LONGTERM.md`; inert when the repository has no `.ai/` directory. Automatic writes keep only durable facts (a lexical plus embedding gate rejects session-bound narration, progress, commands and task state), skip guidance copies and near-duplicates, and startup auto-heals existing duplicates and transient prose |
| `memoryTopK` / `memoryMinScore` | `4` / `0.3` | Memory chunks injected per request, and the cosine floor |
| `memoryPrune` | `true` | Remove a stored fact when an explicitly remembered fact supersedes it. Background capture and compaction never delete facts on their own; `cardinal_forget` is always available for an explicit removal |
| `userMemory` | `true` | Cross-project `USER_CARDINAL.md` preference memory. Active in every project and task, independent of `.ai/`; repository agent documentation (`AGENTS.md`, `.ai/`) takes precedence on conflicts |
| `userMemoryPath` | Documents directory | Location of `USER_CARDINAL.md` (inside the embeddings block). A directory gets `/USER_CARDINAL.md` appended; a path ending in `.md` is used as the file. The plugin creates the file and its folder on first use |
| `userMemoryTopK` / `userMemoryMinScore` | `4` / `0.3` | User-preference chunks injected per request, and the cosine floor |
| `search` | `true` | Register the `semantic_search` tool |
| `cache` | `false` | Semantic answer cache. Opt-in because replaying an answer is a stronger intervention than retrieval |
| `cacheThreshold` / `cacheMaxEntries` | `0.95` / `200` | Similarity needed for a cache hit, and the in-memory entry bound |
| `timeoutMs` | `20000` | Per-request timeout for the embeddings endpoint |

The semantic path fails open: if the endpoint is down, tool exposure keeps
every tool, history is preserved within the cap, memory injects nothing,
`semantic_search` says so, and the answer cache simply misses. On a new user
request, the query and its stable documents are prefetched in one shared batch;
the individual features then join that in-flight work or the cache instead of
opening competing requests. In a repository with a `.ai/` directory, `.ai/LONGTERM.md` is created
automatically; the cross-project `USER_CARDINAL.md` is created at its configured
location even outside a repository. The semantic answer cache lives in plugin
memory and is cleared when OpenCode restarts.

### Decision context window

The decision model no longer receives history excerpts or skill catalogs, so
its prompts are small: a command, a thought, or one independent safety check.
Each check keeps its own top-level `state` in a dedicated request (packing
independent states into question instructions changes the model's input and can
flip a verdict), and they are still fitted to the model's window before every
request:

- `decision.contextWindow` (tokens) sets the window explicitly.
- `decision.workflowTask` (default `true`) sends one choice question per
  conversation: the opening request summarized in a sentence and classified as
  Information, Work or Multi-step job. Later prompts reuse the first answer.
- When omitted, a local/LAN endpoint is probed once at `<baseURL>/models` for
  `n_ctx`, `context_length`, `max_model_len` or similar metadata, then capped
  at 2048 tokens. A remote endpoint defaults to 8192.
- Decision models emit typed answers, not generated text, so the budget keeps
  only a small protocol margin instead of a 15% output reserve. The state gets
  the room the questions do not need (no fixed 35/65 split), the request is
  estimated at 3 characters per token, sets are split by the 4-question cap and
  by serialized request size, and any single oversized state or question is
  truncated while keeping both ends of the text.

Current decision GGUFs (Julia-1/Laya and d1) are non-causal decision heads.
llama.cpp scores them from one full-attention pass, so there is no
autoregressive K/V cache in the answer path and `-ctk`/`-ctv` cache quantization
does not change `/systemone` answers. The plugin still isolates each decision in
its own request, so a future causal decision backend cannot leak cached state
between independent checks.

### OpenCode support

Cardinal is built for OpenCode and supports it as the only harness. The
shell guardrail is a hard block, post-edit parser checks run inline, compaction
is embedding-driven, and tool exposure can remove schemas from the request.

## Usage

Install or update the plugin only through OpenCode's plugin manager:

```sh
opencode plugin add psygreg/cardinal
opencode plugin update psygreg/cardinal   # update an existing install
```

The CLI owns the package install and writes the entry to the global
`opencode.json(c)` (normally `~/.config/opencode/opencode.jsonc`). Add the
plugin options there, in the object form shown above. If the CLI wrote a bare
package string, replace it with `{ "package": "psygreg/cardinal",
"options": { ... } }` or add the options to that entry; preserve unrelated
entries and comments.

The optional agent skill (`npx skills add psygreg/cardinal` or
`bun x skills add psygreg/cardinal`) briefs an agent on the capabilities and
helps it configure the plugin. It does not run an installer, clone the
repository, or collect secrets in chat: for OpenCode Go it uses the signed-in
account, and for other providers it references keys as `{env:NAME}` or leaves
the config edit to the user.

After installing or updating, restart OpenCode (`opencode service restart`) to
load the plugin. For development, add a `"debugLog":` key to the plugin's
options pointing to a file to write the logs into. Configuration reference
examples live in `opencode.example.jsonc`.
