# KABAYAN Android

Native APK: the full KABAYAN agent (Node.js server + React client) runs **inside the app** on the phone. No Termux, no separate server, no PC needed.

## Architecture

```
APK
├── WebView          → loads http://127.0.0.1:8787 (the UI)
├── NodeService      → foreground service, spawns bundled `node server/index.js`
├── runtime/         → Node.js binary (Termux build, aarch64)
├── server/          → KABAYAN server code (zero-dep)
└── client/dist/     → built React UI
```

The agent's `run_command` executes on the phone itself, and the `device` tool controls hardware via a local JSON API (`127.0.0.1:8790`) implemented in Kotlin.

## Device tool (agent-facing)

The agent can call the `device` tool:

| action | params | effect |
|---|---|---|
| `info` | - | model, Android version, brand |
| `battery` | - | percent + charging state |
| `vibrate` | `ms` | vibrate (max 5s) |
| `toast` | `text` | on-screen toast |
| `notify` | `title`, `text` | system notification |
| `flashlight` | `on` | torch on/off |
| `volume` | `level` 0-100 | media volume |
| `clipboard` | `text` | set clipboard |
| `open` | `url` | open URL in browser |

On desktop/server the tool returns a connection error - it only works inside the APK.

## Build the APK

Requirements: Android Studio (or JDK 17 + Android SDK), ~2 GB disk for the bundled Node runtime.

```bash
# 1. package server + client + node binary into assets (run from repo root)
./build/android/scripts/package.sh

# 2. build
cd build/android
./gradlew assembleDebug        # or open in Android Studio → Build APK
```

On the Brainxiex server the toolchain is already installed (JDK 17 + Android SDK at `/opt/android-sdk`), so step 2 works directly.

Output: `build/android/app/build/outputs/apk/debug/app-debug.apk` (~50 MB, mostly the Node runtime).

For release signing, configure a keystore in `app/build.gradle.kts` and run `assembleRelease`.

## Notes

- First launch extracts ~50 MB to app storage, then starts the server (a few seconds). The UI polls `/api/health` and loads automatically.
- The server binds `127.0.0.1` only - not reachable from other devices. To use the phone as a server for other devices, that's a separate feature (LAN bind + auth).
- `storage/` (users, chats, API keys) lives in the app's private dir - survives app updates, removed on uninstall.
- If the node process dies, `NodeService` restarts it automatically (5s watchdog).
