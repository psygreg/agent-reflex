# agent-reflex
OpenCode plugin for coding agent workflow optimization and safeguarding using any System One decision model, from Jev to self-hosted LM Studio, Ollama or llama.cpp.

### Goals
- Safeguard against potentially dangerous shell commands
- Improve token efficiency
- Deliver more reliable solutions to tasks

### Requirement
The plugin needs a System One decision model as its classifier, served at
`<baseURL>/systemone` — local llama.cpp (0.6 onwards), Ollama (0.35 onwards) or
LM Studio (0.4.26 onwards), or TypeSafe Jev and other System One models through
the TypeSafe API, OpenRouter, the Vercel AI Gateway, OpenCode Zen or OpenCode Go.
Every feature below is driven by this classifier, except the optional embedding
features, which additionally need an OpenAI-compatible text embeddings endpoint
(`POST <embeddings.baseURL>/embeddings`) and stay disabled until one is configured.

OpenCode Go's Jev is opt-in: select `provider: "opencode-go"` (model
`jev-1.14`) to use it. It needs no separate API key — the plugin reads the
credential of the account signed in through the OpenCode integration, and the
usage is billed to that account's Go subscription. A configured `apiKey` still
takes precedence when one is supplied. The preset is never selected
automatically, so existing configurations are unaffected.

### Features
- **Skill suggestions**: on a conversation's initial prompt the classifier scores which skills available to the agent fit the task (one `noul` question per skill, riding the same batched request as the other decisions) and injects a short suggestion naming the top matches to load via the `skill` tool (it reads OpenCode's skill registry). Follow-up prompts in the same conversation are not re-checked: the verdict settles on the task the conversation opens with, and the nudge stays visible only through that first request's turns, dropping a skill once the model has loaded it (a first turn the classifier could not answer leaves the check pending; the next prompt completes it). The suggestion stays silent when the catalog or the classifier is unavailable: it is optional help, never a blocker
- **Project agent-docs nudge**: repositories increasingly carry agent guidance at their root — an `AGENTS.md` file (the cross-agent convention, optionally also nested per subdirectory) or a `.ai/` directory. On a conversation's initial prompt the plugin checks the project directory for both and, when one exists, injects a one-line note telling the model to read it before starting the task (the files are pointed at, never inlined). The note rides the opening turn's model calls and is never fed again on later prompts of the same conversation, so the pointer is paid for once; the check is a filesystem stat, not a classifier decision (`agentDocs` option)
- **Decision-driven history compaction**: keeps the recent messages verbatim (keep-window widens with complexity), keeps a bounded set of load-bearing older messages, and folds the rest into a compact structured digest so its detail is compressed rather than discarded. Folding is incremental: each compaction only summarizes the messages that aged out of the keep window since the last fold — batched (short turns stay cheap), folded once per session — and appends their facts to a persistent per-session long-term block, so per-request compaction cost stays roughly flat as the session grows and older facts stay captured instead of being redrawn away by every fresh digest run. Tool outputs, tool-call plumbing and thinking/reasoning blocks past the keep window are not even scored: they are discarded outright, since the assistant turns that interpreted them are the load-bearing content and old file reads or command dumps would otherwise spend the preserved slots and the classifier budget
- **Dynamic thinking effort level**: qualifies each prompt as *low*, *medium* or *high* complexity, setting `maxTokens` and switching reasoning effort when the agent uses the default effort setting. A non-default model variant or explicit effort option takes precedence. The request dialect is detected per request from the model actually being requested, so multimodel setups — including one gateway proxying many models — never send a foreign field; models without a wired dialect stay untouched and can still use other features of the plugin. Wired dialects: Anthropic, llama.cpp, Ollama, OpenAI GPT reasoning models, Z.ai GLM (GLM-5.2 onwards), Xiaomi MiMo (MiMo-V2.5 onwards), Google Gemini (Gemini 3 onwards), Qwen (Qwen3.5 onwards and the qwen-plus/qwen-max aliases), Moonshot Kimi (kimi-k2.7+/kimi-k3), xAI Grok (grok-4.3 onwards) and MiniMax (MiniMax-M3 onwards)
- **Confidence level tool**: automatically suggested for *medium* and *high* complexity tasks, allows the LLM to check the confidence of its current line of thinking before finalizing a response and correct itself along the way if needed
- **Tool exposure**: with `tools: "auto"` (enabled automatically when embeddings + tool retrieval are configured and `tools` is left unset), each prompt is given only the tools the task can use, so the request carries fewer tool schemas and saves input tokens. With an embeddings model configured, each tool is represented by its name and description, the prompt is embedded, and only the top-k closest long-tail tools are kept — the classifier's tool-group questions are skipped entirely (`toolRetrieval` option). Without embeddings, the classifier decides which tool *groups* the task actually needs (tools are judged by purpose — web, shell, edit, read, agents, other — one question per group, not per tool) and a kept group keeps its whole family. An explicit `"tools": "all"` keeps every schema. In OpenCode, request complexity, tool-group relevance, and history relevance are batched and reused across tool continuations, and history verdicts persist across requests (each old prose message is judged by the classifier at most once per session; tool outputs and reasoning blocks are never judged), while folded history is summarized incrementally into a long-term block, keeping long-session compaction latency low; simultaneous safety/edit checks are batched too. Sequential safety and edit checks remain per action because their inputs arrive only then. The always-keep set is the common core (read/search/edit/shell/task, plus the `execute`/`search`/`skill`/`question` meta-tools where the harness routes everything through them) plus `reflex_run`, `systemone_check_confidence`, `systemone_reveal_tools` and the configured `semantic_search` / memory tools. If a needed tool was trimmed, `systemone_reveal_tools` lists the agent's tool pool and restores all tool schemas for the current user request. Falls back to exposing everything if the classifier or the embeddings endpoint is unavailable
- **Long-term project memory** (optional, with embeddings): in a repository carrying a `.ai/` directory, `.ai/LONGTERM.md` is created automatically and durable facts — user preferences, conventions, decisions, gotchas, environment details — are stored there as embedded chunks. Compaction folds old turns into that file, a background capture pass also summarizes long single-turn tool loops, and the `reflex_remember` tool appends an explicit fact. A stored fact that an explicit remember contradicts is removed when `memoryPrune` is on, and `reflex_forget` removes any fact that is no longer applicable — from its stored text, or by showing the closest matches when the wording differs — so outdated decisions do not keep being retrieved. On each new user request the prompt is embedded and only the closest chunks are injected, so the whole file never rides in context. The feature is inert without a `.ai/` directory, and the file is plain Markdown that can be edited by hand (`memory` option; retrieval bounds `memoryTopK` / `memoryMinScore`; maintenance `memoryPrune`)
- **Cross-project user-preference memory** (optional, with embeddings): a `USER_REFLEX.md` file at a location you choose — `USER_REFLEX.md` in your Documents directory by default — keeps standing preferences (communication style, workflow, tools and conventions, environment, personal context, boundaries) and is always active, with or without a `.ai/` directory and even outside a repository. A background pass reads only your own turns and distills them into preference facts; `reflex_remember_user` and `reflex_forget_user` save and remove one explicitly. Only the chunks closest to the current request are injected, and `reflex_forget_user` lists the closest stored preferences when the wording does not match. Repository instructions and project documentation (`AGENTS.md`, anything under `.ai/`) always take precedence over user preferences when they conflict. The file is plain Markdown that can be edited, moved, backed up or copied to another machine — update `userMemoryPath` if you move it (`userMemory`, `userMemoryPath`, `userMemoryTopK` / `userMemoryMinScore`)
- **Semantic code/docs search** (optional, with embeddings): the `semantic_search` tool indexes the project's text files by meaning, with file paths and line ranges, so the model can find the place that handles a concept without a sequence of grep/list/read round-trips. Files are chunked with overlap, the index refreshes incrementally by mtime/size, and generated/vendor directories, lockfiles and credential files are skipped (`search` option). On a conversation's initial prompt the plugin advises the model to reach for it on concept-level lookups instead of guessing grep terms (the note is shown once per conversation)
- **Semantic answer cache** (optional, with embeddings, off by default): the opening turn of a conversation is embedded and compared against previously answered opening questions. A near-duplicate above `cacheThreshold` (default 0.95) returns the stored plain-text answer without contacting the provider. The model, system prompt, tool set and sampling options must match, and answers containing tool calls are never cached, so the cache never replays a tool invocation (`cache` option)
- **Classification tools stay on**: the embeddings features add retrieval, they do not replace the classifier for safety, complexity, compaction, skill suggestions or loop detection — those still use the System One model. A configured embeddings endpoint only removes the classifier's tool-group questions, which the semantic top-k does better and cheaper
- **Decision-model tool dispatch** (`reflex_run`): an optional fallback tool for when the model cannot decide which underlying tool a task needs. It asks the decision model which tool to use (a `choice` decision), runs it, and returns its real output. The model calls tools directly whenever it already knows which one fits and reaches for `reflex_run` only when the correct tool is unclear. Tool dispatch uses the same configured classifier model as the rest of the plugin
- **Syntax checks**: up to two-step checks after `edit` and `write` tool calls using parsers and the decision model
- **Shell guardrail**: blocks commands that may damage a repository or remove files without backup; the check runs before dispatch through `reflex_run` as well

- **Stuck-loop detection**: watches completed tool calls and breaks repetitive cycles. When the *same call keeps producing the same result* — identical arguments and identical output, several times in the last few calls — it is flagged deterministically as a stuck loop, no classifier involved, and a warning naming the repeated call and its evidence is injected into the next model call telling the model to change approach; a repeated call whose output *varies* is judged by the System One classifier instead (with a lower bar once the repetition is structurally proven, and the verdict cached per repeating pattern but re-judged as the loop grows). Detection is conservative so legitimate iteration passes through untouched: the warning is a nudge, never a stop, it is delivered once per loop and repeated only if the loop persists

### Embeddings (optional)

The semantic features above are disabled by default. Enable them by adding an
`embeddings` object to the plugin options, pointing at any OpenAI-compatible
embeddings endpoint (`POST <baseURL>/embeddings` with `{ model, input }`;
llama.cpp, Ollama and LM Studio all serve that shape):

```jsonc
{
  "package": "github:psygreg/agent-reflex",
  "options": {
    "provider": "llamacpp",
    "baseURL": "http://127.0.0.1:1123/v1",
    "model": "liquid-d1",
    "userMemoryPath": "/home/you/Documents/USER_REFLEX.md",
    "embeddings": {
      "baseURL": "http://127.0.0.1:1118/v1",
      "model": "/models/Qwen3-Embedding-0.6B-Q8_0.gguf",
      "toolRetrieval": true,
      "memory": true,
      "search": true,
      "cache": false
    }
  }
}
```

`baseURL` defaults to `http://127.0.0.1:1118/v1`, and `model` may be omitted to
auto-discover the first model served at `<baseURL>/models` (llama.cpp reports
the loaded GGUF path there). `apiKey` is optional and supports `{env:NAME}`.
The whole group is disabled unless `embeddings` is present, so an existing
installation never contacts the endpoint. The endpoint sees every text it is
asked to embed — prompts, tool descriptions, memory chunks and code chunks —
so keep it on the local machine when the source must not leave it.

Feature switches and tuning (defaults in parentheses):

| Option | Default | Meaning |
| --- | --- | --- |
| `toolRetrieval` | `true` | Replace classifier tool-group scoring with semantic top-k. When `tools` is unset, configuring embeddings also opts into automatic tool exposure; an explicit `"tools": "all"` still wins |
| `toolTopK` / `toolMinScore` | `8` / `0.2` | Long-tail tools kept per request, and the cosine floor for a match |
| `memory` | `true` | Read/write `.ai/LONGTERM.md`; inert when the repository has no `.ai/` directory |
| `memoryTopK` / `memoryMinScore` | `4` / `0.3` | Memory chunks injected per request, and the cosine floor |
| `memoryPrune` | `true` | Remove a stored fact when an explicitly remembered fact contradicts or supersedes it. Background capture and compaction never delete facts on their own; `reflex_forget` is always available for an explicit removal |
| `userMemory` | `true` | Cross-project `USER_REFLEX.md` user-preference memory. Active in every project and task, independent of `.ai/`; repository agent documentation (`AGENTS.md`, `.ai/`) takes precedence on conflicts |
| `userMemoryPath` | Documents directory | Location of `USER_REFLEX.md` (top-level option; the installer records it there). A directory gets `/USER_REFLEX.md` appended; a path ending in `.md` is used as the file. The plugin creates the file and its folder on first use, and it can be moved or backed up freely |
| `userMemoryTopK` / `userMemoryMinScore` | `4` / `0.3` | User-preference chunks injected per request, and the cosine floor |
| `search` | `true` | Register the `semantic_search` tool |
| `cache` | `false` | Semantic answer cache. Opt-in because replaying an answer is a stronger intervention than retrieval |
| `cacheThreshold` / `cacheMaxEntries` | `0.95` / `200` | Similarity needed for a cache hit, and the in-memory entry bound |
| `timeoutMs` | `20000` | Per-request timeout for the embeddings endpoint |

The semantic path fails open: if the endpoint is down, tool exposure keeps
every tool, project and user memory inject nothing, `semantic_search` says so,
and the answer cache simply misses. In a repository with a `.ai/` directory, `.ai/LONGTERM.md`
is created automatically; the cross-project `USER_REFLEX.md` is created at its
configured location (the Documents directory by default) even outside a
repository. The semantic answer cache lives in plugin memory and is cleared
when OpenCode restarts.

### OpenCode support

agent-reflex is built for OpenCode and supports it as the only harness. Every
feature listed above works there: the shell guardrail is a hard block, post-edit
checks run inline, compaction is decision-driven, and dynamic effort speaks each
model's own dialect. OpenCode's hook API lets the plugin rewrite both the model
request and the message list, which is what makes the per-request effort control
and history compaction possible.

## Usage
Install the skill using `npx skills add psygreg/agent-reflex` or `bun x skills add psygreg/agent-reflex` then ask your agent to do it: the skill briefs the agent on the plugin's capabilities and installs or updates it — updates need no answers (`bash install.sh </dev/null`), fresh installs collect the answers in chat and pipe them in.

Or run the install script provided in this repository. It will also install the skill so future updates can be performed through the agent itself.

```sh
./install.sh
```

On a fresh install it asks for the classifier provider (llama.cpp, Ollama, LM Studio, TypeSafe, OpenRouter, Vercel AI Gateway, OpenCode Zen, OpenCode Go or a custom endpoint), whether a local server runs on the same machine or a remote one (with its base URL), the classifier model, an optional API key (`{env:NAME}` supported), an optional fallback classifier model, an optional debug log path and the folder for the cross-project `USER_REFLEX.md` (the system Documents directory by default; pick somewhere easy to find, since you may want to move or back up the file later). The user-memory answer is stored as a top-level `userMemoryPath` option and takes effect once embeddings are configured. For OpenCode Go, leave the API key blank to use the account already signed in through the OpenCode integration; the installer verifies the endpoint with that account when it can, and otherwise skips the probe with a note. Then it verifies the answers against the server itself before writing anything: the collected endpoint must answer a real System One question at `<baseURL>/systemone` with the configured model, and every field is checked against the mis-fills that leave the plugin broken silently (the model name in the apiKey field, a bare port as the baseURL, an api key identical to the model) — a plain chat or completion server on the same port is refused with the exact reason. `AGENT_REFLEX_SKIP_VERIFY=1` bypasses this probe for environments it cannot reach.

The OpenCode plugin installs through the OpenCode plugin CLI: `install.sh` runs `opencode plugin add github:psygreg/agent-reflex` (or `opencode plugin <spec> -g` on older CLIs), so the plugin lives in the CLI's own package install and the entry lands in the global config the standard way; the classifier options are merged into that entry (`{ "package": "github:psygreg/agent-reflex", "options": { ... } }`, keeping comments and formatting; a `.agent-reflex.bak` backup is kept next to the config and the merged file is validated before committing). Older CLIs without the standard plugin command, offline machines, or a missing JS runtime fall back to the legacy local-copy layout (`plugins/reflex` next to the config + a `./plugins/reflex` entry) — re-running the installer on such an installation migrates it to the standard package install. The skill installs through the skills CLI (`bunx`/`npx skills add`, into the CLI's own canonical path) when no copy exists yet; existing copies are detected and left untouched, so there is never a second installation path.

Re-running the installer only updates the plugin: an existing installation (standard package, legacy copy or config entry) is detected and the configured options are left untouched — except that a legacy local-copy install migrates to the standard package install, with its options carried over. The OpenCode plugin and its `opencode.json(c)` entry are written only when the `opencode` CLI is on `PATH`; without it, a fresh install stops before the classifier prompts and reports that there is nothing to install. After installing or updating, restart OpenCode (`opencode service restart`) to load the plugin.

For development, add a `"debugLog":` key to the plugin's options pointing to a file to write the logs into. Configuration reference examples live in `opencode.example.jsonc`.

## TO-DO
- Add automatic effort changing capabilities for local models running through LM Studio (blocked upstream: its OpenAI-compatible endpoint documents no reasoning field yet)
- Add automatic effort changing capabilities for other providers beyond the wired dialects (Anthropic, GPT, GLM, MiMo, Gemini, Qwen, Kimi, Grok, MiniMax)
