# KABAYAN

**Autonomous AI Agent by Brainxiex Development** - Think Clever. Find A Way.

KABAYAN is a self-hosted AI agent that actually *does things*: it browses the web, runs shell commands, edits files, manages long-term memory, loads skills, connects to MCP servers - and inside its Android app it can control the device itself.

[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](package.json)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

## What it can do

- **Agent loop** - plans, calls tools, iterates until the task is done; streams progress live in the chat UI
- **Workspace tools** - read/write/edit files, search code, run shell commands, persistent PTY terminal
- **Web & research** - `web_search`, `google_search`, `google` (Google AI), `imageGenerator`, `fetch_url`, and `deep_research` (multi-query cited reports)
- **Memory** - remembers facts and preferences across conversations
- **Skills** - built-in and custom markdown skills; auto-discovers `AGENTS.md`, `CLAUDE.md`, `.devin/skills/`, `.claude/skills/` and more in your project
- **MCP + custom tools** - plug in any Streamable-HTTP MCP server or plain HTTP API as agent tools; toggle any tool on/off per user
- **Multi-provider** - Brainxiex (default), Google Gemini, or any OpenAI-compatible endpoint
- **Multi-user** - accounts, per-user settings, API keys, project folders
- **Runs everywhere** - web app, installable PWA (Android/desktop), and a native Android APK where the agent controls the phone (battery, flashlight, notifications, clipboard, more)

## Quickstart (self-host)

```bash
git clone https://github.com/Barqah-Xiex/kabayan.git
cd kabayan
npm install
cd client && npm install && npm run build && cd ..
cp .env.example .env   # set BRAINXIEX_API_KEY (optional: GEMINI_API_KEY, OPENAI_API_KEY)
node server/index.js
```

Open **http://localhost:8787**, register, and chat. Zero runtime dependencies - plain Node.js.

## Install like an app

- **Android / desktop browser** - open your KABAYAN URL → browser menu → *Install app / Add to Home Screen*. Works offline for the shell; chat needs the server.
- **Desktop apps** - Windows installer, Linux AppImage/.deb, macOS dmg (CI). Build them yourself:

  ```bash
  cd build/desktop && npm install && npx electron-builder
  ```

  See [build/desktop/README.md](build/desktop/README.md).

- **Android APK** - full agent inside the app, no PC or Termux needed. Build it yourself:

  ```bash
  ./build/android/scripts/package.sh   # bundles server + client + Node.js runtime
  cd build/android && ./gradlew assembleDebug
  ```

  See [build/android/README.md](build/android/README.md).

## Project layout

```
server/     agent runtime, tools, providers, storage, MCP client  (zero-dep Node.js)
client/     React + Vite UI, built to client/dist and served by the server
build/android/ native APK: Kotlin WebView + foreground Node.js service + device API
storage/    users, sessions, memories, skills        (runtime data, gitignored)
workspaces/ per-user sandbox when no project is mounted
```

## Documentation

| Doc | Contents |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | agent loop, tool protocol, provider registry |
| [API.md](API.md) | HTTP API reference |
| [DEPLOYMENT.md](DEPLOYMENT.md) | production setup, reverse proxy, env vars |
| [DEVELOPMENT.md](DEVELOPMENT.md) | contributing / hacking guide |
| [SECURITY.md](SECURITY.md) | auth, secrets, permission model |
| [STORAGE.md](STORAGE.md) · [DATABASE.md](DATABASE.md) | data layout |
| [build/android/README.md](build/android/README.md) | building the APK |

## Links

- Website & docs: [brainxiex.com](https://brainxiex.com) · [docs](https://brainxiex.com/docs)
- Get a Brainxiex API key: [brainxiex.com dashboard](https://brainxiex.com)

---

Made with care by **Brainxiex Development**.
