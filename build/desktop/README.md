# KABAYAN Desktop

Electron wrapper: the KABAYAN agent server runs as a child process using Electron's own Node runtime (`ELECTRON_RUN_AS_NODE`), so the app is fully self-contained - no separate Node.js install needed.

## How it works

- `main.cjs` spawns `server/index.js` with `STORAGE_DIR`/`KABAYAN_WORKSPACES` pointed at the app's userData dir (writable on every OS, including inside the macOS .app bundle)
- Waits for `/api/health`, then loads `http://127.0.0.1:8787` in a BrowserWindow
- Server auto-restarts if it crashes; single-instance lock

## Build

```bash
# from repo root - build the client first
cd client && npm install && npm run build && cd ..

cd build/desktop
npm install
npx electron-builder            # all platforms possible on this machine
npx electron-builder --linux    # AppImage + deb
npx electron-builder --win      # NSIS installer (needs wine on Linux)
npx electron-builder --mac      # dmg + zip - macOS only
```

Outputs land in `build/desktop/dist/`. Copies for distribution are in `/root/kabayan/dist/`.

## macOS

`.dmg`/`.zip` can only be built on macOS. Use the GitHub Actions workflow (`.github/workflows/desktop.yml`) - push a `v*` tag or run it manually; it builds Windows, macOS, and Linux artifacts.

## Notes

- Server binds `127.0.0.1` only - the desktop app is single-user, data stays in the OS user profile
- Unsigned builds: Windows SmartScreen will warn on first run; macOS builds from CI are unsigned too (Gatekeeper bypass: right-click → Open)
