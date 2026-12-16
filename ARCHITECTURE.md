# ARCHITECTURE - KABAYAN

## Overview

```
React SPA (Vite)  ──HTTPS/SSE──▶  Node.js server  ──▶  Brainxiex AI
      │                              │
      │                              ├─▶ JSON file storage (./storage)
      │                              └─▶ Tool registry ─▶ handlers
      └── static build served by Node in production
```

All AI traffic goes through the backend. Provider credentials never reach
the client. Persistence is plain JSON files - no database server.

## Components

### AI Provider Gateway - `server/providers/`

Registry (`index.js`) routes `provider:model` strings to providers:
`brainxiex` (default; `brainxiex.js`) and `openai` - a generic
OpenAI-compatible provider (`openai.js`) covering OpenAI, OpenRouter,
Groq, LM Studio, etc. via `OPENAI_BASE_URL`/`OPENAI_API_KEY`/`OPENAI_MODEL`.

- OpenAI-compatible `POST {base}/chat/completions`, Bearer auth.
- `complete()` and `streamChat()` entry points; `buildMessages()` assembles
  system prompt + user memory + history.
- Provider quirks handled here: SSE `data:` events, `[DONE]` sentinel,
  `answer`/`response`/`choices[0].message.content` fallback extraction.
- Default model `cecep` - verified to follow the tool-call protocol and
  maintain a polite persona (Sundanese, on-brand for Si Kabayan).
  `brainxiex`/`brainxiex-think` models have an aggressive built-in persona
  that cannot be overridden; `gpt`/`lite` are polite but ignore tool calls.

### Agent Runtime - `server/agent/runtime.js`

Controlled loop: max 6 iterations, 10-minute cap, cancellation via
`AbortSignal` (client disconnect). Each iteration sends messages + tool
protocol to the provider, parses a fenced ` ```tool_call ` block, executes
via the registry, persists results, and loops until a final answer.

Every run is recorded under `storage/tasks/`; every tool call appended to
`storage/system/audit.jsonl`.

### Tool Registry - `server/tools/registry.js` + `builtin.js`

Tools declare `name`, `description`, JSON-schema `parameters`, `permission`,
`timeoutMs`, `handler`. Args validated before execution; per-tool timeouts.
Built-ins: `current_time`, `calculator`, `fetch_url`, `remember`,
`forget_memory`, `web_search` (DuckDuckGo HTML), `google_search` +
`google`/`google_ai` (Brainxiex-hosted Google endpoints, per-user apikey),
`imageGenerator` (Brainxiex `/api/ai/images/generations`, per-user apikey),
`deep_research` (Brainxiex Deep Research endpoint, cited multi-query
reports), `get_usage`, `load_skill`,
workspace file tools (`list_files`, `read_file`, `write_file`, `edit_file`,
`search_files`, `run_command`) sandboxed to `workspaces/{userId}/` - writes
stream a `file` SSE event carrying a unified line diff (`server/diff.js`,
LCS-based) rendered VS Code-style, reads emit file/line activity, and
`run_command` streams `command` events (running → output/exit/duration)
rendered as terminal cards - plus remote tools bridged from MCP servers
(`server/mcp/index.js`, Streamable-HTTP JSON-RPC, configured via
`MCP_SERVERS` or `storage/system/mcp.json`).

### Skills - `server/skills/`

Markdown instruction packs (`coding.md`, `research.md`) with frontmatter.
Advertised to the model in the system prompt; loaded on demand via the
`load_skill` tool.

### Terminal - `server/terminal.js`

Interactive PTY sessions via util-linux `script` (`bash -i` in
`workspaces/{userId}/`, `TERM=xterm-256color`). Output streams over SSE
(`/api/terminal/:id/stream`), stdin via POST `/input`, max 3 sessions/user,
15-min idle reap. Client renders with xterm.js - full TUI support (htop,
vim, etc.).

### Storage - `server/storage/`

- `store.js`: atomic writes (tmp+rename), per-path write serialization,
  corrupt-file quarantine, 5 MB write cap, JSONL append/read, safe path
  segments.
- `service.js`: the only storage API app code uses - users, sessions,
  conversations (meta.json + messages.jsonl), memories, usage, agent runs,
  audit. See STORAGE.md for layout and guarantees.

### Memory

`users/{id}/memory.json` - per-user facts/preferences, top 20 injected into
the system prompt. Users review/add/delete via REST + sidebar. No
cross-user reads exist.

## Data flow: chat request

1. `POST /api/chat` (Bearer session) → auth, rate limit, conversation
   create-or-load (JSON meta + append message).
2. SSE opens; `meta` event carries `conversationId`.
3. `runAgent` loop executes; `tool` events stream to client in real time.
4. Final assistant text appended to `messages.jsonl`, `done` ends stream.

## Security model

- Session tokens: 32-byte random hex in `system/sessions.json`, expiring.
- Passwords: scrypt (N=16384), timing-safe compare; hashes only in
  `profile.json`.
- Storage paths derived solely from server-generated ids; `safeSegment`
  rejects traversal; files written `0600`.
- Ownership enforced in the service layer (userId on every record).
- Tool args schema-validated; no shell tool exists; `fetch_url` is
  http(s)-only, 20 KB cap, 20 s timeout.
- Rate limits: auth per-IP, chat per-user. Secrets only in `.env`.

## Extension points

- New provider: implement `complete`/`streamChat` in `server/providers/`
  and register it in `providers/index.js`.
- New tool: `registerTool({...})`; builtins live in `tools/builtin.js`,
  MCP tools register automatically at startup.
- New agent specialization: reuse the loop with a different system prompt.
- Database migration later: swap `storage/service.js` internals; routes,
  runtime, and tools stay unchanged.
- Tauri/PWA: `client/` is a standard Vite build served statically.
