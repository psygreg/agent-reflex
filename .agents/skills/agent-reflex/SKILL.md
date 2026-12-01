---
name: agent-reflex
description: Brief on the agent-reflex plugin's capabilities, and install or update the plugin by running its install script (update mode needs no answers)
---

# agent-reflex plugin

An OpenCode plugin that adds a small System One decision model (Jev, nimble, d1,
liquid-d1...) as a classifier to the agent loop. This skill briefs the user on
its capabilities and installs or updates it.

## Locate the installer

When this skill runs from the repository, the installer is at
`../../../install.sh` relative to this skill's directory, the README at
`../../../README.md`, example configs at `../../../opencode.example.jsonc`,
the source at `../../../plugins/opencode/index.ts`.

When this skill was installed standalone (e.g. via
`npx skills add psygreg/agent-reflex`), the repository is not present: clone
it first and use `<clone>/install.sh` instead:

```sh
git clone https://github.com/psygreg/agent-reflex /tmp/agent-reflex
```

## Requirement

The plugin needs a System One decision model as its classifier, served at
`<baseURL>/systemone`: local llama.cpp (0.6+)/Ollama (0.35+)/LM Studio
(0.4.26+), or TypeSafe's Jev through the TypeSafe API, OpenRouter, the Vercel
AI Gateway, OpenCode Zen or OpenCode Go. A `fallbackModel` option retries the
classifier when the primary model rejects requests (e.g. a free-model window
closing). Every capability below is driven by this classifier, except the
optional embedding features, which need an OpenAI-compatible text embeddings
endpoint and stay disabled until one is configured.

OpenCode Go's Jev (`provider: "opencode-go"`, model `jev-1.14`) is opt-in and
uses the OpenCode account signed in through the OpenCode integration — no
separate API key is required, and usage is billed to the Go subscription. An
explicit `apiKey` still wins. The preset is never selected automatically, and
no other provider reads the account credential.

## Capabilities (brief the user with this)

- **Decision-driven history compaction**: when the history grows long, the
  recent messages are kept verbatim (a keep-window that widens with the task's
  complexity), the most load-bearing older messages are kept too (bounded, so a
  long session cannot preserve its whole tail), and the rest are folded into a
  compact structured digest of the facts they established — so detail is
  compressed rather than discarded. Structural messages (tool calls/results,
  reasoning) past the keep window are discarded outright instead of scored:
  the assistant turns that interpreted them are the load-bearing content.
- **Complexity classification**: every prompt is scored *simple*, *medium* or
  *high*; `maxTokens` is set per level and medium/high prompts get a system
  note suggesting a confidence check before committing to a solution.
- **Automatic effort control**: when the agent has no non-default model variant
  or explicit effort setting, the classified level is written into each primary
  request in the dialect the requested model actually speaks, and sets the
  matching `maxTokens` cap. User-selected variants and effort settings take
  precedence. Wired dialects:
  Claude (`output_config.effort`), GPT reasoning models (`reasoning.effort` /
  `reasoning_effort`), GLM-5.2+ (`thinking.type` + `reasoning_effort`), Xiaomi
  MiMo V2.5+ (`thinking.type`, or `reasoning.effort` / `reasoning_effort` on
  the Responses API and gateway routes), Google Gemini 3+ (`thinkingLevel`, or
  `reasoning_effort` on OpenAI-compatible routes), Qwen 3.5+ / qwen-plus /
  qwen-max (`enable_thinking` + `reasoning_effort` on Chat Completions,
  `reasoning.effort` on Responses, `thinking.type` + `output_config.effort` on
  the Anthropic surface), Moonshot Kimi 2.7+/K3 (`reasoning_effort` on K3,
  `thinking.type` toggle on K2.7/K2.6), xAI Grok 4.3+ (`reasoning_effort`, or
  `reasoning.effort` on Responses; `none` disables on grok-4.3 only, `xhigh`
  tops out on grok-4.3/4.6+), MiniMax M3+ (`thinking.type: adaptive` stays on
  for MiniMax-M3 agent turns because disabling it can yield empty responses;
  `reasoning_effort` / `output_config.effort` tunes M3.1-Flash, and
  `reasoning.effort` is used on Responses; `none` is rejected), local
  llama.cpp/Ollama (`reasoning_effort`, plus `chat_template_kwargs` on llama.cpp). Dialects are
  detected per request, so multimodel setups never send a foreign field;
  models without a wired dialect stay untouched.
- **Confidence tool**: the `systemone_check_confidence` tool scores the
  model's current line of thought and returns CONTINUE or RESTART.
- **Tool exposure**: for each prompt the model is given only the tools it can
  use, so the request carries fewer schemas and saves input tokens. With an
  embeddings endpoint configured, tools are ranked by embedding their name and
  description against the prompt (top-k long-tail tools kept) and the
  classifier's tool-group questions are skipped. Without embeddings, the
  classifier judges purpose groups (web, shell, edit, read, agents, other) and
  keeps whole families. The always-keep set is the common core
  (read/search/edit/shell/task) plus `reflex_run`, `systemone_check_confidence`,
  `systemone_reveal_tools` and the configured `semantic_search` / memory tools,
  so the model can always follow the confidence
  guidance on complex tasks. Only the long tail (web, exec, subagents…) is
  trimmed to what the task clearly needs or the model already used this session.
  Everything is exposed if the classifier or embeddings endpoint is
  unavailable. If filtering hides a needed tool, `systemone_reveal_tools` lists
  the agent's tool pool and restores all its schemas for the current user
  request.
  OpenCode batches complexity, tool-relevance, and compaction-relevance decisions
  per user request and reuses them across tool continuations; history-relevance
  verdicts persist for the whole session, so each old message is judged by the
  classifier at most once. Parallel safety/edit checks share a batch when their
  hooks arrive together. Sequential safety and edit checks remain per action
  because their inputs are only available then.
- **Long-term project memory** (optional, with embeddings): in a repository
  with a `.ai/` directory, `.ai/LONGTERM.md` is created automatically and
  durable facts are stored there as embedded Markdown chunks. Compaction folds
  old turns into it, a background pass also summarizes long single-turn tool
  loops, and `reflex_remember` appends an explicit fact. A stored fact that an
  explicit remember contradicts is removed when `memoryPrune` is on, and
  `reflex_forget` removes any fact that is no longer applicable (by stored text,
  or by listing the closest matches when the wording differs). Each new prompt
  retrieves only the closest chunks. Without `.ai/` the feature does nothing
  and creates nothing.
- **Cross-project user-preference memory** (optional, with embeddings): a
  `USER_REFLEX.md` at a user-chosen location — the system Documents directory
  by default — records standing preferences (communication style, workflow,
  tools and conventions, environment, personal context, boundaries) and is
  always active, with or without a `.ai/` directory and even outside a
  repository. A background pass reads the user's own turns and distills them
  into preference facts; `reflex_remember_user` saves one explicitly and
  `reflex_forget_user` removes outdated ones (listing the closest matches when
  the wording differs). Only the closest chunks are injected per request.
  Repository instructions and project documentation (`AGENTS.md`, anything
  under `.ai/`) always take precedence over these preferences when they
  conflict. The file is plain Markdown the user can edit, move, back up or copy
  to another machine; update `userMemoryPath` if it is moved.
- **Semantic search** (optional, with embeddings): the `semantic_search` tool
  returns the closest code/docs chunks with file paths and line ranges, avoiding
  repeated grep/list/read round-trips. It indexes text files incrementally and
  skips vendor/generated directories, lockfiles and credential files. On a
  conversation's initial prompt the plugin advises the model to use it for
  concept-level lookups rather than guessing grep terms.
- **Semantic answer cache** (optional, with embeddings, off by default): the
  opening turn of a conversation is embedded and a near-duplicate above the
  threshold returns a stored plain-text answer without a provider call. Answers
  containing tool calls are never cached. Enable it with `"cache": true` inside
  the `embeddings` option.
- **Tool dispatch** (`reflex_run`): an optional fallback tool for when the model
  cannot decide which underlying tool a task needs. It asks the decision model
  which tool to use (a `choice` decision), runs it, and returns its real output.
  The model calls tools directly whenever it already knows which one fits and
  reaches for `reflex_run` only when the correct tool is unclear. The shell
  guardrail runs before dispatch. Tool dispatch uses the same configured
  classifier model as the rest of the plugin.
- **Shell guardrail**: shell commands are scored for damage potential;
  dangerous ones are denied.
- **Syntax checks**: after `edit`/`write` the file is checked with language
  parsers (plus a classifier bug check on medium/high), with one retry and
  then an ask-the-user stop.
- **Project agent-docs nudge**: on a conversation's initial prompt the plugin
  checks the repository root for agent guidance (`AGENTS.md` or a `.ai/`
  directory) and, when one exists, injects a one-line note telling the model
  to read it before starting the task — once per conversation, never re-fed
  on later prompts.

## OpenCode support

agent-reflex is an OpenCode plugin; OpenCode is the only supported harness.
Every capability above works there: the guardrail is a hard block, post-edit
checks run inline, compaction is decision-driven, dynamic effort speaks each
model's own dialect, tool exposure can remove schemas from the request, and
`reflex_run` dispatches tools through the decision model.

## Optional embeddings configuration

The installer asks only where the cross-project `USER_REFLEX.md` should live
(a top-level `userMemoryPath` option); it does not ask for the embeddings
endpoint itself. Add an `embeddings` object to the plugin's existing options to
enable the semantic features (the entry is preserved by updates):

```jsonc
"userMemoryPath": "~/Documents/USER_REFLEX.md",
"embeddings": {
  "baseURL": "http://127.0.0.1:1118/v1",
  "model": "/models/Qwen3-Embedding-0.6B-Q8_0.gguf",
  "toolRetrieval": true,
  "memory": true,
  "memoryPrune": true,
  "userMemory": true,
  "search": true,
  "cache": false
}
```

`baseURL` defaults to `http://127.0.0.1:1118/v1`; `model` may be omitted to
auto-discover the first model at `<baseURL>/models`. `cache` is opt-in;
`memoryPrune` defaults to `true` and removes only facts that an explicit
`reflex_remember` (or `reflex_remember_user`) supersedes. `userMemoryPath` is
normally set at the options level by the installer; a directory gets
`/USER_REFLEX.md` appended and a path ending in `.md` is used as the file. It
defaults to `USER_REFLEX.md` in the system Documents directory. The endpoint
must be OpenAI-compatible (`POST <baseURL>/embeddings` with
`{ model, input }`). All semantic features fail open when it is unavailable.
Repositories with a `.ai/` directory get `.ai/LONGTERM.md` created
automatically; the user-preference file is created at its configured location,
outside the project, and no other project files are written.

## Updating an existing installation

`install.sh` detects an existing installation (plugin copy or config entry)
**before asking anything**, so updating needs no answers. Run it with stdin
closed:

```sh
bash ../../../install.sh </dev/null
```

- The OpenCode plugin is NOT copied on updates: with the standard install the
  plugin lives in the opencode CLI's package install (`opencode plugin add
  github:psygreg/agent-reflex`), so the CLI tracks it (unpinned package
  plugins refresh on server startup; `opencode plugin update agent-reflex`
  forces it). A legacy local-copy install (`~/.config/opencode/plugins/reflex/`
  + a `"./plugins/reflex"` entry) IS migrated to the standard package, with
  its configured options carried over and the stale copy removed. In every
  case the configured classifier options are left untouched.
- If it instead prints the setup menu and ends with "No input available
  (stdin closed)", there is no installation yet — follow the fresh-install
  section below.
- After updating, **tell the user to restart OpenCode** (`opencode service
  restart`). Do not restart it yourself: it would terminate this session.

## Fresh install

The installer asks questions in a fixed order and reads the answers from
stdin, so collect them from the user in chat first, then pipe them in one
line each. The exact order:

1. Provider: `1` llamacpp, `2` ollama, `3` lmstudio, `4` typesafe,
   `5` openrouter, `6` vercel, `7` opencode (OpenCode Zen),
   `8` opencode-go (OpenCode Go, Jev), `9` custom.
2. Providers 1-3 only: "Server runs on this machine?" — `Y` or `n`. If `n`,
   the next answer is the remote base URL including `/v1`
   (e.g. `http://192.168.1.10:8080/v1`). Provider 9 (custom) takes the base
   URL here directly.
3. Classifier model. An empty answer takes the preset default (`nimble`,
   `jev-latest`, `~typesafe/jev-latest`, `typesafe-ai/jev`, `jev-1.13`,
   `jev-1.14`); required for llamacpp and lmstudio (their models are
   free-form ids).
4. API key, optional, `{env:NAME}` substitution supported and preferred over
   literal keys. For OpenCode Go, leave it blank to use the account signed in
   through the OpenCode integration; an explicit key still overrides it.
5. Fallback classifier model on the same endpoint, optional.
6. Debug log file path, optional.
7. Folder for the cross-project `USER_REFLEX.md` (the system Documents
   directory by default). Tell the user to choose somewhere they can easily
   find and remember, because they may move, back up or copy the file later.
   An empty answer takes the default; a path ending in `.md` is used as the
   file, any other path is treated as the folder. The answer is stored as the
   top-level `userMemoryPath` option and takes effect once embeddings are
   configured.

Example — Jev through the TypeSafe API with the key from the environment:

```sh
printf '4\n\n{env:TYPESAFE_API_KEY}\n\n\n\n' | bash ../../../install.sh
```

Example — Jev through OpenCode Go with the signed-in account:

```sh
printf '8\n\n\n\n\n\n' | bash ../../../install.sh
```

(Colors are automatic and turn off by themselves when output is not a
terminal, so nothing extra is needed when running it from an agent.)

Fresh installs verify the classifier before writing anything: after the
answers are collected the installer asks the endpoint one real System One
question at `<baseURL>/systemone` and refuses to continue when the endpoint
does not answer with the System One decision shape (`answers.<id>.noul`, a
number in [0, 1]). A plain chat/completion server on the same port, an
outdated local runtime, a model that is not a decision model, a wrong port,
or the classic field mix-ups (the model name in the apiKey field, a bare
port as the baseURL, an api key identical to the model id) stop the install
with the exact fix named. When that happens, correct the answers with the
user and re-run — do NOT bypass the check (`AGENT_REFLEX_SKIP_VERIFY=1`)
unless the user asks for it and no other environment can reach the endpoint.
For OpenCode Go the probe uses the token of the signed-in OpenCode account
when one is available; if there is no valid account credential (or the CLI
has no `auth export`), the installer skips verification with a note instead
of failing — the plugin resolves the credential at runtime.

The plugin installs through the OpenCode plugin CLI itself as a standard
package (`opencode plugin add github:psygreg/agent-reflex`; the installer
runs it and then merges the classifier options into the entry the CLI
wrote). Older CLIs without the plugin command fall back to the legacy
local-copy layout — that fallback needs the merge (bun, node bundled with
npm or deno) for `opencode.json(c)`; without any of them the script prints
the entry for a manual paste — in that case, show the printed entry to the
user instead of editing the config blindly.

Report the script's `[agent-reflex]` messages to the user, confirm the merged
entry looks right, and remind them to restart OpenCode — again, do not run
`opencode service restart` from inside the session.
