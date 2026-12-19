# API - KABAYAN

Base: `http://localhost:8787` - all routes under `/api`.
Auth: `Authorization: Bearer <session_token>` except where noted.
IDs are opaque strings (`u_*`, `c_*`, `m_*`, `run_*`).

## Auth

| Method | Path | Body | Response |
|--------|------|------|----------|
| POST | `/api/auth/register` | `{email, password, displayName}` | `{token, user}` |
| POST | `/api/auth/login` | `{email, password}` | `{token, user}` |
| POST | `/api/auth/logout` | - | `{ok}` |
| GET | `/api/auth/me` | - | `{user}` |
| GET | `/api/auth/apikey-status` | - | `{hasKey, source}` - never returns the key |
| POST | `/api/auth/apikey` | `{key}` | Validates against Brainxiex, then stores per-user |
| DELETE | `/api/auth/apikey` | - | Clear stored key (falls back to server key) |
| GET | `/api/auth/oauth-status` | - | `{brainxiex: bool}` - public |
| GET | `/api/auth/brainxiex/start` | - | 302 → Brainxiex OAuth authorize, code flow (public) |
| GET | `/api/auth/brainxiex/callback` | `?code&state` | 302 → `/?token=…` (public) |
| GET | `/api/auth/brainxiex/token-url` | - | `{url}` - `response_type=token` authorize URL (public) |
| POST | `/api/auth/brainxiex/token` | `{access_token, refresh_token?}` | Validates via userinfo → `{token, user}` (public) |
| POST | `/api/auth/device/start` | - | Proxy Brainxiex device flow → `{device_code, verification_uri_complete, interval, expires_in}` (public) |
| POST | `/api/auth/device/poll` | `{device_code}` | `{status}` or `{status:"approved", token, user}` (public) |

Brainxiex login uses the Brainxiex OAuth2 authorization-code flow
(`brainxiex.com/oauth2/authorize` → `/api/oauth2/token` →
`/api/oauth2/userinfo`). Requires `BRAINXIEX_OAUTH_CLIENT_ID`,
`BRAINXIEX_OAUTH_CLIENT_SECRET`, and `BRAINXIEX_OAUTH_REDIRECT_URI` in
`.env` - create an app at brainxiex.com/dashboard → OAuth2 Apps.
OAuth users are created/linked automatically; local email login remains
as fallback.

Errors: `400` validation, `401` bad credentials, `409` email taken,
`429` rate limited.

## Conversations

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/conversations` | List own conversations (max 100, recent first, with `message_count`) |
| POST | `/api/conversations` | `{title?, model?}` → `{id, title, model}` |
| GET | `/api/conversations/:id` | Single conversation (owner only) |
| PATCH | `/api/conversations/:id` | `{title?, model?}` |
| DELETE | `/api/conversations/:id` | Delete conversation + messages |
| GET | `/api/conversations/:id/messages` | Message history (max 500) |

## Chat - `POST /api/chat`

Body: `{message: string, conversationId?: string, model?: string}`
Omit `conversationId` to auto-create a conversation. `model` accepts a bare
Brainxiex model id (`cecep`) or `provider:model` (`brainxiex:gpt`,
`openai:gpt-4o-mini`) and is persisted on the conversation.

Response: `text/event-stream`:

- `meta` → `{conversationId}`
- `tool` → `{type, name, args?, status: running|done|error, error?}`
- `file` → `{type:'file', path, action: create|write|edit|read, diff?, lines?}`
  emitted by workspace file tools; write/edit carry
  `diff:{added, removed, hunks}` where `hunks[].lines[]` are
  `{t:' '|'-'|'+', text, oldNo?, newNo?}`
- `command` → `{type:'command', command, status: running|done|error,
  output?, exitCode?, durationMs?, timedOut?}` emitted by `run_command`
- `delta` → `{text}` (final assistant text, emitted once complete)
- `done` → `{conversationId}`
- `error` → `{error}`

Note: the provider does not stream token deltas; `delta` carries the
complete reply. Tool steps stream in real time.

## Memories

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/memories` | List own memories (max 200, recent first) |
| POST | `/api/memories` | `{content, kind?: fact|preference|note}` → `{id}` |
| DELETE | `/api/memories/:id` | Delete own memory |

## Misc

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/tools` | `{tools, skills, providers}` - tool specs, skill list, provider registry |
| GET | `/api/models` | `{models: [{id, name, provider}], default}` - selectable models |
| GET | `/api/settings` | Own settings `{customPrompt?, ...}` |
| PUT | `/api/settings` | Merge settings patch `{customPrompt?, projectPath?, ssh?}` (≤8000 chars; projectPath must be an existing dir or null; ssh = `{host,user?,port?,remotePath,identityFile?}` or null - when set, all workspace file/command tools and the terminal run on that SSH host via key auth) |
| GET | `/api/fs/browse?path=` | List subdirectories of a server path (project picker) |
| GET | `/api/integrations` | `{mcp, customTools, tools}` - MCP servers w/ status, custom tools, full registry |
| POST | `/api/mcp/servers` | `{name, url, headers?}` → connect + register `mcp_*` tools |
| DELETE | `/api/mcp/servers/:name` | Remove file-managed server + its tools |
| POST | `/api/mcp/servers/:name/reconnect` | Re-run initialize + tools/list |
| POST | `/api/custom-tools` | `{name, description?, url, method?, headers?, parameters?}` → HTTP tool |
| DELETE | `/api/custom-tools/:name` | Remove custom tool |
| POST | `/api/custom-tools/:name/test` | Connectivity check → `{status, ok, sample}` |
| GET | `/api/usage` | Own token usage `{requests, totalTokens, lastUsedAt}` |
| POST | `/api/terminal` | Create PTY session in own workspace → `{id, cwd}` (max 3/user) |
| GET | `/api/terminal/:id/stream` | SSE stream: `output`/`exit` events (raw PTY bytes, ANSI-safe) |
| POST | `/api/terminal/:id/input` | `{data}` → stdin (keystrokes, escape sequences) |
| DELETE | `/api/terminal/:id` | Kill session |
| GET | `/api/health` | `{ok, service, time}` - no auth |

## Agent tools (model-callable)

`current_time`, `calculator`, `fetch_url`, `remember`, `forget_memory`,
`web_search` (DuckDuckGo HTML), `google_search` + `google`/`google_ai`
(Brainxiex `/api/tools/google` + `/api/ai/googleAI`, caller's apikey),
`imageGenerator` (Brainxiex `/api/ai/images/generations`, caller's apikey),
`deep_research`
(Brainxiex `/api/ai/deep-research`, multi-query cited report, ~1-3 min,
higher quota cost), `get_usage`, `load_skill`,
`list_files`, `read_file`, `write_file`, `edit_file`, `search_files`,
`run_command` (shell exec in `workspaces/{userId}/`, timeout + output caps),
exposed by configured MCP servers (named `mcp_<server>_<tool>`).
Schemas in `server/tools/builtin.js`, `server/skills/index.js`, `server/mcp/index.js`.

## Skills & MCP

- Skills: markdown files in `server/skills/*.md` (frontmatter `name`,
  `description`). Listed to the model; loaded on demand via `load_skill`.
- MCP: configure servers via `MCP_SERVERS` env JSON array or
  `storage/system/mcp.json` → `[{name, url, headers}]`. Tools are discovered
  via `tools/list` at startup and proxied through `tools/call`.
