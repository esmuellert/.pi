# context-prune

Non-destructively clears oversized, old `toolResult` payloads from the outgoing
LLM context **only after an idle gap where the prompt cache has expired**,
combining Claude Code's time-based `microcompact` rule with OpenCode DCP's
`Set<toolCallId>` tracking:

- **Time-anchored to the last assistant reply**: checks `now - latestAssistantTimestamp(messages)`
  against 10 min (models without idle cache warming, e.g. Gemini) or 35 min
  (models with `promptCache`, e.g. Claude Opus 5.5).
- **Exact `Set<toolCallId>` tracking**: keeps the 5 most recent eligible tool
  results (and `edit`/`write` results) intact, appends newly pruned `toolCallId`s
  to a persisted `context-prune` branch entry, and reports **only the incremental
  delta** in `ctx.ui.notify`.
- **Compaction summary slimming**: replaces the unbounded `<read-files>` and
  `<modified-files>` lists on `compactionSummary` with an LRU list from the
  latest 3 compactions (excluding `/tmp`, `node_modules`, etc.).
- **Non-destructive**: rewrites only the in-memory `context` copy; session
  `.jsonl` history remains untouched.

Override the idle threshold with `PI_CONTEXT_PRUNE_IDLE_MS` (milliseconds).
