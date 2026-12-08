---
name: cardinal
description: Brief on the Cardinal plugin's capabilities and the options that configure its decision and embeddings models (OpenCode Go included)
---

# Cardinal plugin

An OpenCode plugin that puts an embeddings model in the agent loop for
orchestration (tool exposure, compaction, skills, memory, search,
loop detection) and keeps a System One decision model for command-risk
guarantees, confidence checks and one workflow classification per
conversation. This skill briefs the user on its capabilities and explains how
to configure it. It does not install anything itself.

## Install and update

Install or update the plugin only through OpenCode's plugin manager:

```sh
opencode plugin add psygreg/cardinal
```

To update an existing installation:

```sh
opencode plugin update psygreg/cardinal
```

Do not clone the repository, run a third-party installer, or copy plugin files
by hand. OpenCode owns the package install and the `opencode.json(c)` entry.
After an install or update, the user must restart OpenCode
(`opencode service restart`); do not restart it from inside the running session.

## Configuration

Plugin options live in the plugin entry inside the global
`opencode.json(c)` (normally `~/.config/opencode/opencode.jsonc`). The OpenCode
CLI may write a bare package string; the options belong in the object form:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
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
  ]
}
```

Only general features that do not depend on either endpoint stay at the top
level: `debugLog`, `inferenceConcurrency`, `loopDetection`, `agentDocs`, and
`tinyEnhancer`. Everything model-specific belongs in the `decision` or
`embeddings` block. Old top-level decision keys and the moved embeddings
switches are still accepted with a deprecation warning; new configurations
should use the blocks.

Ask the user before changing their config, preserve unrelated entries and
comments, and never put a literal secret in this file. Use an `{env:NAME}`
reference instead, or leave `opencode-go` on the account credential described
below. Never request, repeat or store a credential in the conversation.

### Decision model (System One)

- `decision.provider`: `llamacpp`, `ollama`, `lmstudio`, `typesafe`,
  `openrouter`, `vercel`, `opencode`, `opencode-go`, or `custom`. It selects the
  default endpoint; `custom` requires `decision.baseURL`.
- `decision.model`: the decision model ID. Required for every provider except
  OpenCode Go.
- On `decision.provider: "opencode-go"`, omit `decision.model` (or use `"auto"` /
  `"cheapest"`) to let the plugin query the Go catalog and use the cheapest
  advertised decision model. An explicit model ID always wins.
- `decision.baseURL`: overrides the preset. OpenCode Go's default is
  `https://opencode.ai/inference/go/systemone/v1`.
- `decision.fallbackModel`, `decision.contextWindow`, and `decision.apiKey` are
  optional and live in the same block.
- `decision.workflowTask` (default `true`) classifies the conversation's
  opening request as Information, Work or Multi-step job and injects the
  matching workflow instructions on every model call. A conversation keeps its
  first classification; classifier failure leaves it uninjected.
- OpenCode Go uses the account signed in through the OpenCode integration; no
  separate key is needed. An explicit `decision.apiKey` (prefer `{env:NAME}`)
  still wins.

At the time of writing, OpenCode Go advertises these decision models (input
price per 1M tokens): `jev-1.14` ($0.042, normally the cheapest),
`gemini-decision-1` ($0.10), and `gpt-6-luna-decision` ($0.10). Prices and
availability can change; the automatic selection reads the live catalog.

### Embeddings model

- `embeddings.provider`: set to `"opencode-go"` to use Go's OpenAI-compatible
  embeddings endpoint. It defaults to
  `https://opencode.ai/inference/go/openai/v1` and uses the signed-in OpenCode
  account when `embeddings.apiKey` is absent.
- `embeddings.model`: omit it (or use `"auto"` / `"cheapest"`) to query the Go
  catalog and use the cheapest advertised embeddings model. An explicit model
  ID always wins.
- For any other OpenAI-compatible endpoint, omit `embeddings.provider` and set
  `embeddings.baseURL` (default `http://127.0.0.1:1118/v1`) and optionally
  `embeddings.model` / `embeddings.apiKey`.
- At the time of writing, Go advertises `qwen3-embedding-8b` ($0.01, normally
  the cheapest), `text-embedding-3-small` ($0.02), and `gemini-embedding-2`
  ($0.20). Prices and availability can change.

Feature switches and defaults inside `embeddings`: `tools` / `toolExposure`
(`auto` when tool retrieval is on, otherwise `all`), `toolRetrieval` (`true`),
`toolTopK` (`8`), `toolMinScore` (`0.18`), `skillMinScore` (`0.2`, one global
floor for every embedder), skill suggestions always use the full
`suggest` policy (`skillSuggestions` / `skills` are accepted but ignored),
`memory` (`true`), `memoryTopK` (`4`), `memoryMinScore` (`0.3`),
`memoryPrune` (`true`), `userMemory` (`true`), `userMemoryPath` (defaults to
`USER_CARDINAL.md` in the system Documents directory), `userMemoryTopK` (`4`),
`userMemoryMinScore` (`0.3`), `search` (`true`), `cache` (`false`),
`cacheThreshold` (`0.95`), `cacheMaxEntries` (`200`), `timeoutMs` (`20000`),
`batchSize` (4 local / 16 remote), and `maxInputChars` (2,000 local / 8,000
remote).

## Requirement

The plugin uses two local or remote models:

- An OpenAI-compatible **embeddings endpoint** (`POST <baseURL>/embeddings`,
  `{ model, input }`) drives orchestration: tool retrieval, history
  compaction, skill suggestions, loop detection, memory, semantic search and
  the answer cache.
- A **System One decision model** at `<baseURL>/systemone` is kept for the
  safety-critical checks and one advisory workflow classification: the shell
  guardrail, the confidence tool, and the conversation's task type. Local llama.cpp
  (0.6+)/Ollama (0.35+)/LM Studio (0.4.26+), or TypeSafe's Jev through
  the TypeSafe API, OpenRouter, the Vercel AI Gateway, OpenCode Zen or OpenCode
  Go all serve that shape. A `decision.fallbackModel` retries the classifier when the
  primary model rejects requests, and a failed primary is skipped for a
  60-second circuit.

Every classifier request is fitted to the decision model's context window
(`decision.contextWindow` option, `/models` discovery on local endpoints, capped at 2k
tokens, or a conservative fallback), so a small local model is never sent an
oversized prompt.

Both clients share one inference gate. When the embeddings endpoint is local it
allows one request at a time, and decision checks go before embedding batches; a
top-level `inferenceConcurrency` (1-8) overrides it. Local embeddings default to
4-text batches and 2,000-character inputs, request prefetch is skipped above 24
texts, and a first semantic search indexes at most 48 new chunks per call.

## Capabilities (brief the user with this)

- **Confidence tool** (decision model): the plugin enforces a required
  `systemone_check_confidence` sequence and injects the pending stage on
  **every model call** of the request, not only the first: `kind="plan"`
  before starting work, `kind="draft"` on the partial result before
  finalizing, and `kind="final"` on the exact deliverable. Each stage runs at
  most one actual check; repeating an earlier stage returns its stored
  verdict, an out-of-order call is answered locally with the stage that must
  come first, and a successful stage advances the sequence, so the tool
  cannot become a polling loop. Typed `choice` questions grade coverage
  (complete/partial/missing) and quality (sound/weak/flawed for plans;
  strong/usable/weak for drafts and finals), while `noul` questions add
  concrete-detail, verification and circularity signals grounded in the
  user's request. The result separates completion from quality and returns
  CONTINUE, VERIFY, COMPLETE or RESTART; plans are held to the weaker axis so
  missing requirements are stopped, while drafts and finals use the mean so
  a strong result is not rejected for a legitimately partial summary. An
  unavailable classifier fails open and the model continues.
- **Workflow task type** (decision model): on a conversation's opening prompt
  the plugin asks the agent to summarize the request in one sentence and call
  `systemone_task_type`. One `choice` question classifies it as Information
  (gather and present only), Work (direct, few-step tasks) or Multi-step job
  (planning, deeper verification and careful execution). The matching
  instruction payload is returned immediately and injected on every later model
  call; the type stays fixed for the whole conversation. Subagents do not
  classify, and a classifier failure leaves the conversation without a note.
- **Embedding-driven history compaction**: every model call is checked, not
  only the first call of a user request, because the V2 host rebuilds the
  message list from the session store for each call. The most recent 40
  messages stay verbatim (a local tiny model sizes the window to its real
  context instead), the active user request
  is pinned even when a long tool chain pushes it past that window, the older
  prose closest to the current request is preserved (bounded), and the rest is
  folded into a compact structured digest. Structural messages (tool
  calls/results, reasoning) past the keep window are discarded instead of
  scored. Folding is incremental so per-request cost stays roughly flat as the
  session grows.
- **Tiny local-model enhancer** (top-level `tinyEnhancer`, default `true`):
  active only when the main model is served from a loopback/LAN endpoint.
  It routes each prompt to code/terminal, document, web or tool work with the
  embeddings model (lexical fallback, then a guarded typed decision fallback),
  injects a compact task contract on the prompt's first call and a reminder on
  tool continuations, compacts history on every model call with a keep window
  scaled to the model's real context, and extractively compresses long
  web/search/shell outputs against the user's request. `read`/`edit` payloads
  are never compressed. Remote main models are never touched; failures leave
  the session unchanged.
- **Embedding-driven tool exposure**: tools are ranked by embedding their name
  and description against the prompt (top-k long-tail tools kept). The common
  core (read/search/edit/shell/task, plus `execute`/`search`/`skill`/`question`)
  and any tool already used this session are never removed.
  `systemone_reveal_tools` restores the full pool for the current request.
  Auto exposure requires embeddings; without them every tool stays exposed.
- **Embedding-driven skill suggestions**: on the opening prompt, the task is
  compared with each skill description and the closest matches are suggested.
  Follow-up prompts are not re-checked; a skill drops out once loaded.
- **Long-term project memory** (with embeddings): in a repository with a
  `.ai/` directory, `.ai/LONGTERM.md` is created automatically and durable
  facts are stored there as embedded Markdown chunks. A background pass extracts
  durable facts through a lexical plus embedding durability gate; the
  compaction mirror keeps only durable digest lines, and `cardinal_remember`
  appends an explicit fact. `cardinal_forget` removes a fact that is no longer
  applicable, and `memoryPrune` removes facts explicitly superseded.
- **Cross-project user-preference memory** (with embeddings): a
  `USER_CARDINAL.md` at a user-chosen location (the system Documents directory by
  default) records standing preferences and is always active, with or without a
  `.ai/` directory. `cardinal_remember_user` saves one explicitly and
  `cardinal_forget_user` removes outdated ones. Repository instructions and
  project documentation (`AGENTS.md`, anything under `.ai/`) always take
  precedence over these preferences.
- **Semantic search** (with embeddings): `semantic_search` returns the closest
  code/docs chunks with file paths and line ranges. It indexes text files
  incrementally and skips vendor/generated directories, lockfiles and
  credential files.
- **Semantic answer cache** (with embeddings, off by default): a near-duplicate
  opening question above the threshold returns a stored plain-text answer
  without a provider call. Enable it with `"cache": true` inside the
  `embeddings` option.
- **Shell guardrail** (decision model): a local command analyzer recognizes
  ordinary development traffic and allows it without a model call. A command
  with a concrete dangerous shape is confirmed with a `noul` policy question
  plus a one-question `choice` risk check; an unknown command is escalated only
  when it carries a concrete structural risk marker (mutating program,
  credential/device path, upload, history rewrite or executable preprocessor).
  Read-only exploration outside the workspace is allowed unless it names
  credentials or devices, and search patterns are never treated as paths or
  risk words. The confirmed danger score blocks above 0.70. This is the only
  hard block and fails open when the classifier cannot answer.
- **Embedding-driven loop detection**: identical calls with identical output
  are flagged deterministically; repeated calls whose output varies go through
  a cheap local token comparison first, and only ambiguous outputs are compared
  by embedding. Near-identical outputs trigger a change-approach warning.
- **Syntax checks**: after `edit`/`write` the file is checked with language
  parsers, with one retry and then an ask-the-user stop. No classifier call.
- **Project agent-docs nudge**: on a conversation's initial prompt the plugin
  checks the repository root for agent guidance (`AGENTS.md` or a `.ai/`
  directory) and, when one exists, injects a one-line note telling the model
  to read it before starting the task, once per conversation.

## OpenCode support

Cardinal is an OpenCode plugin; OpenCode is the only supported harness.
Every capability above works there: the guardrail is a hard block, post-edit
parser checks run inline, compaction is embedding-driven, and tool exposure can
remove schemas from the request.

## Credentials

Never request, repeat or store a credential in the conversation. For OpenCode
Go, leave the key unset so the plugin uses the account signed in through the
OpenCode integration. For every other provider, tell the user to put
`{env:NAME}` in `apiKey` and export `NAME` in the environment that starts
OpenCode; if they prefer not to share the secret with the agent, let them edit
the config themselves.
