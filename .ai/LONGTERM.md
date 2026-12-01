# LONGTERM

<!-- Project long-term memory read by agent-reflex. Facts are appended automatically and can be edited by hand. -->

## 2026-12-01 20:04 — session ses_dccc
- For a detailed map of modules, functions, and application structure, please refer to [ARCHITECTURE.md](ARCHITECTURE.md).
- The "Testing Requirement", "Workflow Policy", "Repository Information Upkeep" and "Documentation" sections of
- This document outlines the mandatory rules and workflow for all AI agents working within this repository.
- directory with the general instructions and repository architectural 'map' for AI agents.
- Before considering a task complete, the change must pass associated tests.

## 2026-12-01 20:52 — session ses_dcca
- # File outline for /run/media/hdd1/dev/github/agent-reflex/plugins/opencode/index.ts

## 2026-12-01 20:59 — session ses_dcca
- The split I'm aiming for is: `provider.ts` (presets, config/auth, model-dialect/effort tracking), `decision.ts` (System One client plus classifier-driven primitives), `embed.ts` (embedding client and every semantic feature), and `index.ts` (setup/hooks/tools plus the agent-docs nudge).
- - Keep the package entry point in [package.json](../package.json) (`exports["."]` → `plugins/opencode/index.ts`) and do not add runtime dependencies: OpenCode loads the plugin directly, with no build step, and optional parsers such as `typescript` must remain dynamic and degrade gracefully when absent.
- The plugin runs inside OpenCode's V2 plugin host, so use the public `@opencode/plugin` API and host/Node globals (`fetch`, `Request`, `Headers`, `AbortSignal.timeout`, `node:` imports) instead of adding runtime dependencies.
- - All changes must remain **uncommitted** in the working directory.
- `bun run check` (`tsc --noEmit`) must pass.
