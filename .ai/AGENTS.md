# Agent Guidelines (AGENTS.md)

This document outlines the mandatory rules and workflow for all AI agents working within this repository. Adherence to these guidelines is required for task completion and code quality.

## 📜 Code Development Standards
Agents must adhere to standard best practices for the languages used:
- **TypeScript:** The runtime plugin is a set of ESM modules under [plugins/opencode/](../plugins/opencode) whose entry point is [index.ts](../plugins/opencode/index.ts), type-checked for ES2022 with `strict` enabled. Keep the dependency direction `index.ts` → `enhancer.ts` / `decision.ts` / `embed.ts` / `provider.ts`, with `enhancer.ts` → `decision.ts` / `embed.ts` / `provider.ts`, `embed.ts` → `decision.ts` → `provider.ts`; `runtime.ts` is a leaf used by both `decision.ts` and `embed.ts` for the shared inference gate. Follow idiomatic TypeScript: explicit types at module boundaries, `any` only where a precise type is impractical, no unused code, and no missing imports. `bun run check` (`tsc --noEmit`) must pass. The plugin runs inside OpenCode's V2 plugin host, so use the public `@opencode/plugin` API and host/Node globals (`fetch`, `Request`, `Headers`, `AbortSignal.timeout`, `node:` imports) instead of adding runtime dependencies. Keep expensive or optional imports dynamic when loading them eagerly would slow plugin startup.
- **Configuration:** OpenCode configs are JSONC. Plugin options are grouped into `decision` and `embeddings` model blocks; only general features that do not depend on either endpoint stay at the top level (`debugLog`, `inferenceConcurrency`, `loopDetection`, `agentDocs`, `tinyEnhancer`). Documentation examples must preserve comments and formatting, touch only the plugin's own entry, and never contain literal secrets. Legacy top-level decision/embedding keys remain accepted with deprecation warnings, but new examples must use the blocks. The package is installed only through OpenCode's plugin manager (`opencode plugin add psygreg/agent-reflex`); do not reintroduce a custom installer or local-copy layout.

## 🔌 OpenCode and Classifier Contract
**OpenCode V2 is the only supported harness, and System One is the only classifier protocol.**
- Keep the package entry point in [package.json](../package.json) (`exports["."]` → `plugins/opencode/index.ts`) and do not add runtime dependencies: OpenCode loads the plugin directly, with no build step, and optional parsers such as `typescript` must remain dynamic and degrade gracefully when absent.
- Use the V2 plugin API (`Plugin.define`, `ctx.session.hook`, `ctx.tool.transform`, `ctx.tool.hook`, `ctx.permission.hook`, `ctx.aisdk.hook`, `ctx.skill`, `ctx.integration`). Do not reintroduce V1 hooks or support for other agent harnesses.
- Every classifier call goes to `<baseURL>/systemone` with `{ model, state, questions }`: `noul` questions return probabilities and `choice` questions return a named option. Never fall back to a chat/completions endpoint or free-text generation.
- Provider presets only supply a default `baseURL`; a custom or self-hosted endpoint must carry an explicit `baseURL`. `opencode-go` is strictly opt-in and resolves the signed-in OpenCode account credential — never read that credential for another provider.
- Infrastructure failures must fail open. A classifier or embeddings outage may disable a suggestion, retrieval or compaction decision, but it must never break the session or strand the model without its tools. The shell guardrail is the only feature allowed to block an action, and only when the classifier returns a confident danger score.

## 🧪 Testing Requirement
**All changes must be accompanied by temporary test harnesses.**
1.  Before considering a task complete, the change must pass associated tests.
2.  These temporary test harnesses can be discarded once all tests have successfully passed and verified the task completion and absence of regressions.
3.  Do not submit code without demonstrable proof of correctness via tests.

## 🚫 Workflow Policy
**Agents must never commit or push code themselves.**
- All changes must remain **uncommitted** in the working directory.
- Agents should stage changes (e.g., `git add .`) but *not* commit them.
- The agent's role is to prepare the changes; human review is required for committing and pushing.

## 🚫 Repository Information Upkeep
**The [ARCHITECTURE.md](ARCHITECTURE.md) file must always be kept up-to-date.**
- Any sufficiently relevant changes must be reflected in the file.

## 🗺️ Documentation
For a detailed map of modules, functions, and application structure, please refer to [ARCHITECTURE.md](ARCHITECTURE.md).
