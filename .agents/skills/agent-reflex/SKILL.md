---
name: agent-reflex
description: Brief on the agent-reflex plugin's capabilities, and install or update the plugin by running its install script (update mode needs no answers)
---

# agent-reflex plugin

An OpenCode plugin that puts an embeddings model in the agent loop for
orchestration (complexity, tool exposure, compaction, skills, memory, search,
loop detection) and keeps a small System One decision model (Jev, nimble, d1,
liquid-d1...) for command-risk guarantees and confidence checks. This skill
briefs the user on its capabilities and installs or updates it.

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

The plugin uses two local or remote models:

- An OpenAI-compatible **embeddings endpoint** (`POST <baseURL>/embeddings`,
  `{ model, input }`) drives orchestration: complexity, tool retrieval, history
  compaction, skill suggestions, loop detection, memory, semantic search and
  the answer cache.
- A small **System One decision model** at `<baseURL>/systemone` is kept for the
  safety-critical checks only: the shell guardrail, command checks before
  `reflex_run` dispatches a shell-like tool, and the confidence tool. Local
  llama.cpp (0.6+)/Ollama (0.35+)/LM Studio (0.4.26+), or TypeSafe's Jev through
  the TypeSafe API, OpenRouter, the Vercel AI Gateway, OpenCode Zen or OpenCode
  Go all serve that shape. A `fallbackModel` option retries the classifier when
  the primary model rejects requests, and a failed primary is skipped for a
  60-second circuit so safety checks go straight to the fallback instead of
  repeating timeouts.

Every classifier request is fitted to the decision model's context window
(`contextWindow` option, `/models` discovery on local endpoints, capped at 2k
tokens, or a conservative fallback), so a small local model is never sent an
oversized prompt.

Both clients share one inference gate. When the embeddings endpoint is local it allows one
request at a time, and decision checks go before embedding batches; a top-level
`inferenceConcurrency` (1-8) overrides it. Local embeddings default to
4-text batches and 2,000-character inputs (`embeddings.batchSize`,
`embeddings.maxInputChars`), request prefetch is skipped above 24 texts, and a
first semantic search indexes at most 48 new chunks per call. This keeps a
laptop that runs both models from queueing a large burst. The plugin can only
limit its own requests: start each local server with one slot and a modest
context, e.g. `llama-server ... --parallel 1 -c 2048`, so the server itself
does not reserve several slots' worth of memory.

OpenCode Go's Jev (`provider: "opencode-go"`, model `jev-1.14`) is opt-in and
uses the OpenCode account signed in through the OpenCode integration — no
separate API key is required, and usage is billed to the Go subscription. An
explicit `apiKey` still wins. The preset is never selected automatically, and
no other provider reads the account credential.

## Capabilities (brief the user with this)

- **Embedding-driven complexity**: the request is compared with simple/medium/
  high coding-request exemplars; a tier must win by a clear margin or the
  request stays medium. The level sets `maxTokens` and (when the agent has no
  explicit variant/effort setting) writes reasoning effort in the dialect the
  requested model actually speaks. Medium/high prompts get a system note
  suggesting a confidence check before committing to a solution.
- **Confidence tool** (decision model): on the first model call of a medium/high request the plugin suggests `systemone_check_confidence`, which asks whether the current plan is circular or stuck, using the user's request as context, and returns CONTINUE or RESTART at a 75% confidence threshold. At most two actual checks run per user request and repeated thoughts reuse the cached verdict.
- **Embedding-driven history compaction**: recent messages are kept verbatim
  (a keep-window that widens with complexity), the older prose closest to the
  current request is preserved (bounded), and the rest is folded into a compact
  structured digest. Structural messages (tool calls/results, reasoning) past
  the keep window are discarded instead of scored. Folding is incremental so
  per-request cost stays roughly flat as the session grows.
- **Embedding-driven tool exposure**: tools are ranked by embedding their name
  and description against the prompt (top-k long-tail tools kept). The common
  core (read/search/edit/shell/task, plus `execute`/`search`/`skill`/`question`)
  and any tool already used this session are never removed. `systemone_reveal_tools`
  restores the full pool for the current request. Auto exposure requires
  embeddings; without them every tool stays exposed.
- **Embedding-driven skill suggestions**: on the opening prompt, the task is
  compared with each skill description and the closest matches are suggested.
  Follow-up prompts are not re-checked; a skill drops out once loaded.
- **Long-term project memory** (with embeddings): in a repository with a
  `.ai/` directory, `.ai/LONGTERM.md` is created automatically and durable
  facts are stored there as embedded Markdown chunks. A background pass extracts
  durable facts from older turns through a lexical plus embedding durability
  gate (session-bound narration, progress reports, command output, questions and
  task state are rejected), the compaction mirror keeps only the durable digest
  lines, and `reflex_remember` appends an explicit fact. Existing duplicates and
  session-bound prose are auto-healed at startup. A stored fact that an explicit
  remember contradicts is removed when `memoryPrune` is on (embeddings narrow
  the candidates, update/negation language confirms), and `reflex_forget`
  removes any fact that is no longer applicable (by stored text, or by listing
  the closest matches). Each new prompt retrieves only the closest chunks.
  Without `.ai/` the feature does nothing and creates nothing.
- **Cross-project user-preference memory** (with embeddings): a
  `USER_REFLEX.md` at a user-chosen location — the system Documents directory
  by default — records standing preferences (communication style, workflow,
  tools and conventions, environment, personal context, boundaries) and is
  always active, with or without a `.ai/` directory and even outside a
  repository. A background pass reads the user's own turns and distills them
  into preference facts; `reflex_remember_user` saves one explicitly and
  `reflex_forget_user` removes outdated ones. Repository instructions and
  project documentation (`AGENTS.md`, anything under `.ai/`) always take
  precedence over these preferences.
- **Semantic search** (with embeddings): `semantic_search` returns the closest
  code/docs chunks with file paths and line ranges. It indexes text files
  incrementally and skips vendor/generated directories, lockfiles and
  credential files. The opening prompt advises the model to use it for
  concept-level lookups.
- **Semantic answer cache** (with embeddings, off by default): a near-duplicate
  opening question above the threshold returns a stored plain-text answer
  without a provider call. A lookup with no stored entry in the current scope
  skips the query embedding entirely. Answers containing tool calls are never
  cached. Enable it with `"cache": true` inside the `embeddings` option.
- **Embedding-driven tool dispatch** (`reflex_run`): an optional fallback for
  when the model cannot decide which underlying tool a task needs. It narrows
  the pool by schema fit, picks the closest tool by meaning, runs it and returns
  its real output. The shell guardrail runs before dispatch.
- **Shell guardrail** (decision model): a local command analyzer recognizes
  ordinary development traffic — reads, tests, builds, installs, project-relative
  edits/moves/cleanup, non-force git writes, public GET fetches, project-relative
  pipelines/redirections and safe `cd` chains — and allows it without a model
  call. A command with a concrete dangerous shape (root/home deletion, disk
  writes, privilege escalation, credential reads, remote uploads, destructive
  git, critical-process kills) is confirmed with a `noul` policy question plus a
  one-question `choice` risk check; an unknown command is escalated only when it
  carries a concrete risk marker. The confirmed danger score blocks above 0.70.
  Exact command texts reuse their cached score, so repeated test/build/status
  commands skip the classifier. This is the only hard block and fails open when
  the classifier cannot answer.
- **Embedding-driven loop detection**: identical calls with identical output
  are flagged deterministically; repeated calls whose output varies go through
  a cheap local token comparison first, and only ambiguous outputs are compared
  by embedding. Near-identical outputs trigger a change-approach warning.
- **Syntax checks**: after `edit`/`write` the file is checked with language
  parsers, with one retry and then an ask-the-user stop. No classifier call.
- **Project agent-docs nudge**: on a conversation's initial prompt the plugin
  checks the repository root for agent guidance (`AGENTS.md` or a `.ai/`
  directory) and, when one exists, injects a one-line note telling the model
  to read it before starting the task — once per conversation.

## OpenCode support

agent-reflex is an OpenCode plugin; OpenCode is the only supported harness.
Every capability above works there: the guardrail is a hard block, post-edit
parser checks run inline, compaction is embedding-driven, dynamic effort speaks
each model's own dialect, tool exposure can remove schemas from the request, and
`reflex_run` dispatches tools using embeddings.

## Embeddings configuration

The installer asks only where the cross-project `USER_REFLEX.md` should live
(a top-level `userMemoryPath` option); it does not ask for the embeddings
endpoint itself. Add an `embeddings` object to the plugin's existing options to
enable the orchestration features (the entry is preserved by updates):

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
`reflex_remember` (or `reflex_remember_user`) supersedes, with embeddings
narrowing the candidates and update/negation language confirming the deletion.
`userMemoryPath` is normally set at the options level by the installer; a
directory gets `/USER_REFLEX.md` appended and a path ending in `.md` is used as
the file. It defaults to `USER_REFLEX.md` in the system Documents directory.
The endpoint must be OpenAI-compatible (`POST <baseURL>/embeddings` with
`{ model, input }`). All semantic features fail open when it is unavailable.
Repositories with a `.ai/` directory get `.ai/LONGTERM.md` created
automatically; only durable facts are captured automatically, and the
user-preference file is created at its configured location, outside the project,
and no other project files are written.

If the decision model runs locally and reports a small context window, the
plugin discovers it from `<baseURL>/models`; set the top-level `contextWindow`
option (tokens) when the server does not report it.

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
