# RULES.md — KABAYAN

> Permanent working rules for any AI agent or developer touching this repo.
> Read this BEFORE editing. Source code is the source of truth; keep this file updated when architecture or conventions change.

## 1. Project Identity

- **KABAYAN** — autonomous AI agent by Brainxiex Development. Tagline: "Think Clever. Find A Way."
- Self-hosted, **zero runtime dependencies** (`package.json` → `"dependencies": {}`). Plain Node.js ESM (`"type": "module"`). Do NOT add npm dependencies without strong justification — prefer Node built-ins.
- Stack: Node.js backend (`server/`), React + Vite frontend (`client/`), JSON file storage (`storage/`), optional Android APK (`build/android/`) and Electron desktop (`build/desktop/`).

## 2. Commands

```bash
npm run dev          # node server/index.js  (port 8787)
npm run build        # builds client/ (Vite) → client/dist, served by the server
npm run client:dev   # vite dev server for frontend work
./autocommit         # repo's own commit helper
./build.sh && ./autocommit   # RELEASE: bump version + full build (client+apk+desktop), then commit/push/publish
```

- There is **no test suite**. Verify with `node --check <file>` and manual runs.
- Android APK: `./build/android/scripts/package.sh` then gradle build — see `build/android/README.md`.
- Desktop: `cd build/desktop && npm install && npx electron-builder` — see `build/desktop/README.md`.

## 3. Architecture Map (read before editing)

| Path | Responsibility |
| --- | --- |
| `server/index.js` | HTTP server entry, route dispatch, serves `client/dist` |
| `server/config.js` | `.env` loader (minimal, no dep) + `config` object |
| `server/providers/` | AI provider gateway: `brainxiex.js` (default), `openai.js` (generic OpenAI-compatible), `google.js` (Gemini), `index.js` (registry/`resolveModel`) |
| `server/agent/runtime.js` | Agent loop: max iterations, tool-call parse/execute, SSE events |
| `server/tools/` | Tool registry (`registry.js`), builtins (`builtin.js`), workspace file/shell tools (`workspace.js`), custom HTTP tools (`custom.js`), Android device tools (`app.js`) |
| `server/mcp/` | MCP client (Streamable-HTTP JSON-RPC); tools register as `mcp_<server>_<tool>` |
| `server/skills/` | Markdown skill packs + project-context discovery (`AGENTS.md`, `CLAUDE.md`, `.devin/skills/`, etc.) |
| `server/storage/` | `store.js` (atomic JSON writes, JSONL, path safety) + `service.js` (ONLY storage API for app code) |
| `server/terminal.js` | PTY sessions via `script` util, SSE streaming |
| `client/` | React SPA source; build output `client/dist` is served in production |
| `workspaces/{userId}/` | Per-user sandbox root for workspace tools |
| `storage/` | Runtime data — NEVER edit files here by hand |

## 4. THE TOOL PROTOCOL — critical, do not break

KABAYAN does **NOT** use the OpenAI `tools`/`tool_calls` payload field. The agent loop works like this:

1. `runtime.js` appends `TOOL_PROTOCOL` + the available tool list to the **system prompt** (`messages[0].content`).
2. The model must emit **exactly one** fenced block per reply:

   ````
   ```tool_call
   {"name": "<tool_name>", "args": { ... }}
   ```
   ````

3. `parseToolCall()` extracts it, validates `name` against `toolNames()`, executes via `executeTool()`, and the loop continues (max `KABAYAN_MAX_ITERATIONS`, default 50; timeout `KABAYAN_RUN_TIMEOUT_MS`, default 10 min).
4. `createToolCallMask()` hides the fenced block from the SSE stream so users never see protocol text.
5. Malformed/unknown tool calls get a corrective "retry" user message instead of ending the run.

**Rules:**
- Keep the ```tool_call fenced format EXACTLY — the regex `/```tool_call\s*([\s\S]*?)```/` depends on it.
- One tool per reply. Never invent tool results; only claim an action after a tool result confirms it.
- New tools: `registerTool({ name, description, parameters (JSON schema), permission, timeoutMs, handler })` in the right `server/tools/` file. Names must be unique; `inferToolName` handles minor arg-shape variants.
- Per-user tool toggles live in `settings.disabledTools` — respect them (`executeTool` path already checks).

### Interaction with the Brainxiex server (IMPORTANT)

- KABAYAN calls `${BRAINXIEX_BASE_URL}/chat/completions` (`brainxiex.js` `postChat`). Default base URL is `https://brainxiex.com/api/openai` (OpenAI-compatible), model default `cecep`.
- KABAYAN intentionally sends **no `tools` field** — it relies on the text protocol above so it works across ALL providers (brainxiex, openai-compatible, gemini).
- Server-side note (fixed 2026-12-15 in the panel repo): when a client DOES send `tools`, the Brainxiex server advertises ONLY those tools. If we ever adopt native `tools` for the brainxiex provider only, keep the text protocol for other providers — do not remove it.
- Provider quirks (from ARCHITECTURE.md, verified): `cecep` follows the tool protocol and keeps a polite persona; `brainxiex`/`brainxiex-think` have an aggressive built-in persona that cannot be overridden; `gpt`/`lite` are polite but ignore tool calls. Default model is `cecep` for this reason — do not change the default casually.
- SSE parsing in `streamChat` handles `data:` events + `[DONE]`, `answer`/`response`/`choices[0].message.content` fallbacks, and `apikey` quota reporting (`{before, used, now}`).

## 5. Security Rules (non-negotiable)

- Provider credentials (`BRAINXIEX_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, MCP headers) live **only** in `.env` / `storage/system/mcp.json` server-side. NEVER send them to the client, never log them, never commit `.env`.
- Passwords: scrypt (N=16384), timing-safe compare. Session tokens: 32-byte random hex, expiring.
- Storage paths come only from server-generated ids; `safeSegment` rejects traversal; files written `0600`.
- Ownership (`userId`) is enforced in `storage/service.js` — every record is per-user. No cross-user reads.
- `fetch_url` tool: http(s) only, ~20 KB cap, ~20 s timeout. Keep it that way.
- There is intentionally **no unrestricted shell tool**; `run_command` is sandboxed to `workspaces/{userId}/`.
- Rate limits exist on auth (per-IP) and chat (per-user). Don't bypass them.

## 6. Storage Rules

- All persistence is JSON files under `storage/` (see `STORAGE.md` for layout).
- App code MUST go through `server/storage/service.js` — never read/write `storage/` files directly.
- `store.js` guarantees: atomic writes (tmp+rename), per-path write serialization, corrupt-file quarantine, 5 MB write cap, JSONL append.
- `storage/` and `workspaces/` are runtime data — do not commit user data; check `.gitignore` before `git add -A`.

## 7. Coding Conventions

- ESM only (`import`/`export`), 2-space indent, semicolons — match surrounding code.
- Comments: only where they explain non-obvious behavior (existing style). No filler comments.
- Keep the code compact; reuse `store.*`, `config.*`, provider helpers instead of duplicating.
- Frontend: React function components + hooks; match existing component/style patterns in `client/src`.
- SSE event types are a contract with the client (`delta`, `tool`, `file`, `command`, `meta`, `done`, `error`) — adding/changing events requires updating the client renderer too.

## 8. Git / Release Notes

- Repo: `github.com/Barqah-Xiex/kabayan` (main).
- **AI agent DILARANG menjalankan perintah `git` apapun secara langsung** — termasuk `git init`, `git remote`, `git add`, `git commit`, `git push`, `git reset`, `git checkout`, `rm -rf .git`, dan sejenisnya. Semua operasi git (init, remote, commit, push, rewrite history) dilakukan user secara manual.
- Satu-satunya pengecualian: menjalankan `./autocommit <pesan>` **hanya jika user memintanya secara eksplisit** — script itu yang handle stage, commit, push, dan rebuild/publish APK bila perlu. Agent dilarang commit dengan `git commit` langsung.
- Release artifacts (APK, installers) have **hardcoded versioned URLs** in `client/kabayan/install-app.*` on the panel side and in build scripts — bump versions in ALL places when releasing.
- `KABAYAN.apk`, `build/` outputs, `dist/`, `storage/`, `workspaces/`, `.env` must not be committed with secrets or user data.

## 9. When You Get It Wrong

- If the agent calls a tool that doesn't exist or emits raw ```tool_call text to the user → check `parseToolCall`, the mask, and that the system prompt still contains `TOOL_PROTOCOL` + tool list.
- If the model answers without using tools → check which model is selected (`cecep` is the reliable default) and that `messages[0].content` still has the protocol appended.
- If provider returns empty/errors → check `BRAINXIEX_API_KEY` validity/quota (`apikey` field in responses) and `REQUEST_TIMEOUT_MS`.
