# chat

Starts an isolated general-purpose chat session with `pi --chat`:

- Creates a per-session working directory at `~/.pi/agent/chat/<session-id>`
- Stores all chat transcripts together under `~/.pi/agent/sessions/chat/` with matching session IDs so `/resume` lists every chat in one place
- Leaves the `.pi` config repository untouched (`~/.pi/agent/chat` is gitignored)
- Pairs with `responsive-footer` to hide the path and git branch segments in chat mode
