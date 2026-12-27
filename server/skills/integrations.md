---
name: integrations
description: Managing KABAYAN integrations - adding/removing MCP servers, wrapping HTTP APIs as custom tools, and connecting remote SSH workspaces. Use when the user asks to "tambahkan MCP", "konekin SSH", "buatkan tool untuk API X", or similar setup requests.
---
# Integrations Skill

KABAYAN can extend itself at runtime. Three agent tools cover it:

- `mcp_manage` - MCP servers (external tool providers)
- `custom_tool_manage` - wrap any HTTP API as a callable tool
- `ssh_connect` - move the whole workspace to a remote SSH host

(Also available but separate: `app_settings` for project folder/persona/tool
toggles, `skill_manage` for skills.)

## Workflow for every integration request

1. **Clarify missing required info first.** Do not guess credentials.
   - MCP HTTP: need `name` + `url` (+ `headers` if auth).
   - MCP stdio: need `name` + `command` + `args` (+ `env` for API keys).
   - SSH: need `host` + `user` (+ `password` OR `identityFile`).
   - Custom tool: need `name` + `url` + `method`.
   If the user gave a URL/command but no name, propose a short kebab/snake
   name and confirm. If credentials are missing, ASK - never invent them.
2. **Act with the matching tool** (`action: "add"` / `"connect"`).
3. **Verify it actually works** before claiming success:
   - MCP add/reconnect returns the tool count - if 0 or `error`, report the
     failure honestly and suggest `mcp_manage action:"reconnect"`.
   - SSH: run `run_command` with `hostname` or `pwd` to prove the remote
     session works, then tell the user the remote path is active.
   - Custom tool: call `action:"test"` and report the HTTP status.
4. **Tell the user what changed** - server/tool name, transport, and how to
   undo it (`remove` / `disconnect`).

## Rules

- Never store or echo secrets back to the user; env/headers are saved
  server-side only.
- One integration per request unless the user asks for several.
- If an add fails, read the error, fix the obvious cause (bad URL, missing
  command), and retry ONCE - then report and stop.
- After a successful MCP connect, mention the new `mcp_*` tools are now
  available in later messages.
