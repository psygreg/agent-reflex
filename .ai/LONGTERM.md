# LONGTERM

<!-- Project long-term memory read by Cardinal. Facts are appended automatically and can be edited by hand. -->

## 2026-12-01 20:59 — session ses_dcca
- The split I'm aiming for is: `provider.ts` (presets, config/auth), `decision.ts` (System One client plus classifier-driven primitives), `embed.ts` (embedding client and every semantic feature), and `index.ts` (setup/hooks/tools plus the agent-docs nudge).

## 2026-12-06 19:35 — session ses_db34
- Restarting either endpoint reproduced the same shifts regardless of which cache type it used.

## 2026-12-06 21:54 — session ses_db2b
- The shell guardrail blocked the direct database path.
- The DB confirms all prior sessions and their part structure.

## 2026-12-09 20:44 — session ses_da39
- Tool-shape hardening pattern for System One tools: declare every plausible argument alias in the tool schema (e.g. summary+thought, kind+thought) with NONE required, so the OpenCode host can never hard-reject with 'Missing key'; execute() normalizes aliases (thought→summary, out-of-order kind) and prepends a <tool-repair> note teaching the correct key, while empty input returns a friendly correction. Verified live against localhost:1123.
