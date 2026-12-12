# context-prune

Non-destructively prunes large, old `toolResult` payloads from the outgoing LLM
context **only after an idle gap where the prompt cache has already expired**.

- **Cache-safe**: does nothing during active back-and-forth turns; once an idle
  gap exceeds the threshold (default 10 min for models without idle cache
  warming such as Gemini, or 35 min for models with `promptCache` such as
  Claude Opus 5.5), it advances a frozen watermark, posts a one-time UI notice,
  and applies the exact same deterministic pruning on subsequent turns so the
  new prefix stays cache-hot.
- **Protocol-safe**: never deletes messages or breaks `tool_use` / `tool_result`
  pairing; only replaces oversized text blocks inside old `toolResult` messages
  with a single-line placeholder.
- **Non-destructive**: modifies only the in-memory `context` copy; session
  `.jsonl` files and terminal history remain untouched.

Override the idle threshold with `PI_CONTEXT_PRUNE_IDLE_MS` (milliseconds).
