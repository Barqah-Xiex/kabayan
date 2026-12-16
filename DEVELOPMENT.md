# DEVELOPMENT - KABAYAN

Living document. Updated as implementation progresses.

## Phase 0 - Repository investigation ✅

- `/root/kabayan` was empty - greenfield build.
- Found Brainxiex infrastructure on this host (`/root/web` production panel,
  `/root/ai-agent`). Treated as **protected**: not modified.
- Brainxiex AI docs reviewed (`brainxiex.com/docs/ai.html`):
  - Base URL `https://brainxiex.com/api/ai`, OpenAI-compatible
    `POST /chat/completions`, Bearer auth.
  - `GET /models` verified: `brainxiex`, `lite`, `cecep`, `gpt`, `miaw`,
    `konita`, `catgpt` + `-think` variants.
  - Streaming (`stream: true`) emits SSE `data:` events then `[DONE]`; the
    provider sends the complete answer in a single chunk (no token deltas).
  - **No native function/tool calling** → tool use via a structured
    `tool_call` fenced-block protocol in the agent runtime.
  - Response includes `answer`, `usage` (estimated tokens), `apikey` quota.
  - **Model personas tested directly:**
    - `brainxiex` / `brainxiex-think`: aggressive built-in persona, mocks and
      overrides system-prompt identity instructions. Follows tool protocol.
    - `gpt` / `lite` / `konita` / `miaw` / `catgpt`: polite but do NOT
      reliably emit `tool_call` blocks (answer from parametric knowledge).
    - `cecep`: polite Sundanese persona, DOES emit `tool_call` correctly.
    - **Default model: `cecep`** - tool-capable and on-brand (Sundanese,
      like Si Kabayan). Configurable per conversation via `model` field.

## Storage architecture ✅ (per spec: JSON files, no database)

- MySQL was used for the first MVP iteration, then **fully replaced** with
  JSON file storage per project requirements. `mysql2` dependency removed;
  the `kabayan` MySQL database and user were dropped.
- `server/storage/store.js`: atomic writes (tmp+rename), per-path write
  serialization, corrupt-file quarantine, size caps, JSONL append.
- `server/storage/service.js`: sole storage API - users, sessions,
  conversations, memories, usage, agent runs, audit.
- Layout in STORAGE.md. All user data under `storage/users/{userId}/`.

## Phase 1 - Functional MVP ✅ (verified)

- [x] KABAYAN branding (name, tagline, "By Brainxiex Development")
- [x] Register / login / logout (scrypt, JSON session store, 30-day TTL)
- [x] Conversation list, create, history, delete (JSON files)
- [x] Message persistence (append-only `messages.jsonl`)
- [x] Brainxiex AI integration, server-side only
- [x] SSE streaming endpoint `/api/chat`
- [x] Responsive chat UI (React + Vite + Tailwind + daisyUI, mobile drawer)
- [x] Markdown + GFM rendering
- [x] Rate limiting on auth and chat

## Phase 2 - Agent runtime ✅ (core verified)

- [x] Agent loop: max 6 iterations, 10-min timeout, cancellation,
      run records in `storage/tasks/`
- [x] Tool registry: schema validation, timeouts, permissions
- [x] Tools: `current_time`, `calculator`, `fetch_url`, `remember`,
      `forget_memory` - all verified executing for real
- [x] Memory: per-user `memory.json`, injected into system prompt,
      sidebar management
- [x] Audit log (`system/audit.jsonl`) + per-user `usage.json`
- [ ] Explicit planning engine (decomposition is currently model-driven)
- [ ] Multi-agent specialization (not started)

## UI restyle ✅ (2026-12-14, user feedback)

- Theme `kabayan` replicates the official `brainxiex.com/css/app.css`
  dark palette: base-100/200/300 dark navy, primary=accent=neutral=info
  (dark navy), secondary = bright blue accent.
- **All `.btn` usage removed** - daisyUI buttons were buggy. Custom
  `.kx-btn` classes (plain CSS) + `.kx-field` inputs instead.
- Login screen: "Login with Brainxiex" OAuth2 button (shows when
  configured), email/password kept as fallback.
- Brainxiex OAuth2 implemented: `/api/auth/brainxiex/start|callback`,
  state validation, code→token→userinfo exchange, auto user create/link.
  **Requires OAuth app credentials** (`BRAINXIEX_OAUTH_CLIENT_ID/SECRET`)
  created in the Brainxiex dashboard - flow implemented but not yet
  verified end-to-end without them.
- **Per-user API keys:** login is Brainxiex-OAuth-only in the UI (local
  email form removed). Brainxiex `userinfo` now supports an `apikey`
  scope (added to `/root/web/client/api/oauth2/userinfo.bxjs` - client
  area, permitted) returning `pApikey`; KABAYAN stores it in the user's
  `profile.json` and the provider gateway uses it for that user's AI
  calls (own quota). Manual key paste also supported via
  `POST /api/auth/apikey` (verified against a real completion before
  saving). Server key remains the fallback.
- OAuth scope requested: `profile email apikey`.
- **Mode Token (`response_type=token`) implemented** per updated docs:
  `GET /api/auth/brainxiex/token-url` builds the authorize URL; user
  authorizes on Brainxiex, copies the shown access token, pastes it into
  KABAYAN → `POST /api/auth/brainxiex/token` validates via userinfo,
  creates/links the user (with apikey + refresh token stored), issues a
  KABAYAN session. Verified: token-url output correct, bogus token → 401.
  Redirect/code flow kept working as an alternative.
- **Device Flow implemented** (docs update, RFC 8628-style):
  `POST /api/auth/device/start` → Brainxiex `device_code` +
  `verification_uri_complete`; `POST /api/auth/device/poll` proxies the
  poll and on `approved` creates the user (with `apikey` + refresh
  token) and issues a KABAYAN session. UI: "Login with Brainxiex"
  opens the verification page and auto-polls; token-paste kept as a
  manual fallback under a details toggle. Verified live: start returns
  a real device_code + verify URL; poll returns pending/expired states.

## Phase 3 - Research & productivity ⏳ partial

- [x] `fetch_url` tool (real HTTP retrieval)
- [ ] Web search tool (needs a search provider/key)
- [ ] Document upload/analysis, file processing, structured reports

## Phase 4 - Coding agent ⏳ not started

Workspace isolation, sandboxed execution, repo/git/diff tools, test runner.
Nothing implemented - do not assume coding capability.

## Upgrade round: providers, models, skills, MCP, tools ✅ (2026-12-14)

- **Provider registry** (`server/providers/index.js`): `brainxiex` +
  generic OpenAI-compatible (`openai`, env `OPENAI_BASE_URL/API_KEY/MODEL`).
  Model strings may be `provider:model`; bare ids default to brainxiex.
- **Model switching**: `GET /api/models` lists all Brainxiex models +
  configured alternates; `POST /api/chat` accepts `model` and persists it
  on the conversation; UI header has a model `<select>`.
- **Skills system** (`server/skills/`): markdown packs with frontmatter
  (`coding.md`, `research.md`); advertised in the system prompt; loaded
  on demand via `load_skill` tool.
- **MCP client** (`server/mcp/index.js`): Streamable-HTTP JSON-RPC -
  `initialize` → `tools/list` → registers remote tools as
  `mcp_<server>_<tool>` → `tools/call` proxy. Config via `MCP_SERVERS`
  env JSON or `storage/system/mcp.json`.
- **New tools**: `web_search` (DuckDuckGo HTML, browser-like headers -
  bare requests get a 202 challenge), `get_usage`, `load_skill`.
- **Calculator fix**: parser returned `{value,pos}` object - handler now
  returns `result.value`. Verified `18*7 → 126` through the agent.
- **UI**: model selector in header, TOOLS & SKILLS collapsible section
  in sidebar.
- **Workspace file tools + diff view** (user request): `list_files`,
  `read_file`, `write_file`, `edit_file`, `search_files` sandboxed to
  `workspaces/{userId}/`; writes emit a `file` SSE event with a unified
  diff (`server/diff.js` LCS) rendered in chat as a VS Code-style diff
  card (line numbers, +/− counts, red/green). Verified: cecep created
  `hello.txt` then edited it - both diffs streamed live.
- **Agent activity feed** (user request, Copilot-style): `run_command`
  tool (shell exec in workspace, 30s default/120s max timeout, 256KB
  buffer, emits `command` SSE events running→done/error with output +
  exit code + duration); `read_file` emits a `file` read event (path +
  line count); tool badges now show arg details (path/query/url/expression);
  UI renders terminal-style command cards with live output and exit codes.
  Also: `inferToolName` fallback in the registry - models that emit
  `tool_call` JSON without a `name` field get matched by required-arg
  signature (fixes observed cecep malformed calls).
- **Interactive terminal** (user request): `server/terminal.js` spawns
  `script -qefc 'bash -i'` (real PTY) per session in the user's workspace;
  SSE `/api/terminal/:id/stream` for output, POST `/input` for stdin,
  DELETE to kill; max 3 sessions/user, 15-min idle reap, keepalive comments.
  Client: xterm.js + FitAddon in a slide-over panel ("term" button in
  header). Verified: bash prompt, command echo, `top` output, exit events.
  htop/vim/nano available on host.
- **Custom system prompt / persona** (user request): per-user
  `customPrompt` in `settings.json` via `GET/PUT /api/settings`, injected
  as an extra system message in `buildMessages`. UI: gear "persona" button
  → modal with textarea (8000 char cap, clear-to-reset). Verified: prompt
  "answer in Indonesian, call user Boss" changed model behavior live.
- **Open project folder** (user request): `settings.projectPath` points
  all workspace tools (`list/read/write/edit/search_files`, `run_command`)
  and terminal sessions at a real project dir; falls back to the sandbox
  when unset/invalid. `GET /api/fs/browse` powers a directory-picker modal
  (header "project" button). `node_modules`/`.git` excluded from listings.
  Verified: browse `/`, set `/root/kabayan`, bad path rejected, list_files
  shows repo files.
- **Integrations panel** (user request): sidebar "Integrations" → modal
  with 3 tabs. MCP: runtime CRUD (`POST/DELETE /api/mcp/servers`,
  `/reconnect`) persisted to `storage/system/mcp.json`, live status
  (connected/connecting/failed + tool count), env servers read-only.
  Custom tools: user-defined HTTP tools (`storage/system/custom-tools.json`)
  - args pass through as JSON body (POST/PUT/PATCH) or query (GET/DELETE);
  optional headers + JSON-schema parameters; test endpoint pings the URL.
  Registry gained `removeTool` + `source` field (builtin/mcp/custom/skill).
  Verified: custom tool created → registered → test HTTP 200; failed MCP
  server shows `failed` state and survives restart.
- Verified: `/api/models` (14 brainxiex models), `/api/tools` (8 builtin
  + skills + providers), `web_search` returns real DDG results,
  `cecep` + calculator tool-call round trip, `lite` answers without
  tool calls (expected - model limitation).

## Phase 5 - Cross-platform ⏳ not started

Web app works in browsers. Tauri 2 / Android / iOS not attempted.
PWA manifest not yet added.

## Phase 6 - Production readiness ⏳ partial

- [x] Secrets server-side only; storage files `0600`
- [x] Per-user isolation by path derivation + service-layer checks
- [x] Usage recording (tokens per user)
- [ ] HTTPS, deployment, monitoring, quota enforcement

## Known limitations

- Provider streams whole answer in one SSE chunk → tool steps stream live,
  final text arrives at once (no token-level streaming).
- Tool calling is prompt-protocol-based; model compliance varies by model.
  `cecep` currently most reliable + polite; `brainxiex` reliable but rude.
- `fetch_url` can't reach sites blocking non-browser agents.
- `cecep` sometimes replies in Sundanese with roleplay flourishes -
  on-brand but may surprise users; model is user-switchable.
- Single-process server; JSON storage suits small/medium deployments.
  Concurrent-write safety is per-file serialized, not multi-process.

## Test log

| Date | Test | Result |
|------|------|--------|
| 2026-12-14 | MySQL migrate (first iteration) | ✅ later removed per spec |
| 2026-12-14 | register/login/logout | ✅ |
| 2026-12-14 | chat → `current_time` tool → answer | ✅ |
| 2026-12-14 | chat → `remember` tool → memory.json | ✅ |
| 2026-12-14 | persistence across server restart | ✅ JSON files on disk |
| 2026-12-14 | unauthenticated /api/* | ✅ 401 |
| 2026-12-14 | model persona/tool matrix (7 models tested) | ✅ `cecep` chosen |
| 2026-12-14 | MySQL removal + JSON storage E2E | ✅ |
| 2026-12-14 | Vite production build | ✅ |
| 2026-12-14 | UI in real browser | ⬜ not yet manually verified |
| 2026-12-14 | `/api/models` + `/api/tools` (skills/providers) | ✅ |
| 2026-12-14 | `web_search` tool (DDG) | ✅ 8 real results |
| 2026-12-14 | `calculator` tool via cecep | ✅ 18*7=126 |
| 2026-12-14 | model override `brainxiex:lite` chat | ✅ |
| 2026-12-14 | MCP client | ⬜ implemented, no server configured to test |
| 2026-12-14 | workspace write_file/edit_file + diff SSE | ✅ diffs streamed |
| 2026-12-14 | diff card UI in browser | ⬜ not yet manually verified |
| 2026-12-14 | run_command + command/file events E2E | ✅ output+exit streamed |
| 2026-12-14 | inferToolName malformed tool_call fallback | ✅ verified |
