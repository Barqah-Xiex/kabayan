// KABAYAN desktop - Electron shell.
// The agent server runs as a child process using Electron's own Node
// runtime (ELECTRON_RUN_AS_NODE), so no separate Node.js install is needed.
const { app, BrowserWindow, dialog, ipcMain, clipboard } = require('electron');
const { spawn, execFile } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');

const PORT = 8787;

// Window/taskbar icon - packaged app gets it via extraResources, dev falls
// back to the client icon.
const ICON = app.isPackaged
  ? path.join(process.resourcesPath, 'kabayan/icon.png')
  : path.join(__dirname, '../../client/public/icons/icon-512.png');
const isDev = !app.isPackaged;
// dev: repo root (build/desktop/../..); packaged: resources/kabayan
const ROOT = isDev ? path.resolve(__dirname, '..', '..') : path.join(process.resourcesPath, 'kabayan');
const SERVER_ENTRY = path.join(ROOT, 'server', 'index.js');
const userData = () => app.getPath('userData');

let serverProc = null;
let quitting = false;

// The server reads .env from its cwd (userData). Seed it from the bundled
// copy on first run so OAuth/API config works out of the box; users can
// edit userData/.env afterwards without touching the install.
// --- self-update from brainxiex.com/kabayan/app/<platform>/release/ ---
const UPDATE_BASE = 'https://brainxiex.com/kabayan/app';

function updateDir() {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'mac';
  return 'linux';
}

function semverGt(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0;
  }
  return false;
}

function downloadFile(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const mod = url.startsWith('https') ? require('node:https') : require('node:http');
    let received = 0;
    let total = 0;
    const get = (u, redirects = 0) => {
      mod.get(u, { headers: { 'User-Agent': 'KABAYAN-Desktop' } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 5) {
          res.resume(); return get(new URL(res.headers.location, u).href, redirects + 1);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
        total = parseInt(res.headers['content-length'], 10) || 0;
        res.on('data', (chunk) => { received += chunk.length; onProgress?.({ received, total }); });
        res.pipe(file);
        file.on('finish', () => file.close(resolve));
      }).on('error', reject);
    };
    get(url);
  });
}

function sendUpdateProgress(evt) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('kabayan:update-progress', evt);
  }
}

// --- pending-update state -------------------------------------------------
// Downloaded installers live in userData/updates (persistent, unlike temp) so
// an update the user postponed survives restarts. update-state.json records
// {version, file, kind}; stale payloads are removed once installed or
// superseded by a newer download.
const UPDATE_DIR = () => path.join(userData(), 'updates');
const STATE_FILE = () => path.join(userData(), 'update-state.json');

function readUpdateState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8')); } catch { return null; }
}
function writeUpdateState(s) {
  try {
    fs.mkdirSync(UPDATE_DIR(), { recursive: true });
    fs.writeFileSync(STATE_FILE(), JSON.stringify(s));
  } catch {}
}
function clearUpdateState() { try { fs.rmSync(STATE_FILE(), { force: true }); } catch {} }

// Delete every downloaded payload except keepFile (pass null to wipe all).
function cleanupUpdateFiles(keepFile) {
  try {
    for (const f of fs.readdirSync(UPDATE_DIR())) {
      const p = path.join(UPDATE_DIR(), f);
      if (p !== keepFile) fs.rmSync(p, { force: true });
    }
  } catch {}
}

// The pending update worth notifying about: newer than the running version
// and its payload still on disk. Stale state is cleaned up here.
function pendingUpdate() {
  const s = readUpdateState();
  if (s?.version && semverGt(s.version, app.getVersion()) && s.file && fs.existsSync(s.file)) return s;
  if (s) { clearUpdateState(); cleanupUpdateFiles(null); }
  return null;
}

async function checkForUpdates(manual = false) {
  const emit = (e) => sendUpdateProgress(e);
  const progressSender = () => {
    let last = 0;
    return ({ received, total }) => {
      const now = Date.now();
      const percent = total ? Math.floor((received / total) * 100) : -1;
      if (now - last > 150 || percent === 100) {
        last = now;
        emit({ stage: 'download', received, total, percent });
      }
    };
  };
  const fail = async () => {
    emit({ stage: 'error' });
    if (manual) await dialog.showMessageBox({
      type: 'warning', title: 'KABAYAN Update',
      message: 'Gagal cek update.', detail: 'Periksa koneksi internet lalu coba lagi.',
    });
    return 'error';
  };
  // A previously downloaded update is still pending - re-notify, no re-download.
  const already = pendingUpdate();
  if (already) emit({ stage: 'ready', version: already.version });

  try {
    const res = await fetch(`${UPDATE_BASE}/${updateDir()}/release/version.json`, {
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return fail();
    const info = await res.json();
    if (!info.version || !info.url || !semverGt(info.version, app.getVersion())) {
      if (manual && !already) await dialog.showMessageBox({
        type: 'info', title: 'KABAYAN Update',
        message: `KABAYAN v${app.getVersion()} sudah versi terbaru.`,
      });
      if (!already) emit({ stage: 'idle' });
      return 'latest';
    }

    // Same version already downloaded -> just notify again.
    if (already && already.version === info.version) {
      emit({ stage: 'ready', version: info.version });
      return 'ready';
    }
    // A different (newer) release supersedes whatever was downloaded before.
    if (already) { clearUpdateState(); cleanupUpdateFiles(null); }

    // Pick payload + install kind per platform.
    let url = info.url;
    let kind = 'file';
    if (process.platform === 'win32') kind = 'nsis';
    else if (process.platform === 'linux' && process.env.APPIMAGE) kind = 'appimage';
    else if (process.platform === 'linux' && !process.env.APPIMAGE && info.deb) {
      url = info.deb; kind = 'deb';
    }

    // Silent background download into userData/updates.
    const fname = `${info.version}-${path.basename(new URL(url).pathname) || 'kabayan-update.bin'}`;
    const dest = path.join(UPDATE_DIR(), fname);
    fs.mkdirSync(UPDATE_DIR(), { recursive: true });
    emit({ stage: 'download', received: 0, total: 0, percent: -1 });
    await downloadFile(url, dest, progressSender());
    writeUpdateState({ version: info.version, file: dest, kind });
    cleanupUpdateFiles(dest);
    emit({ stage: 'ready', version: info.version });
    return 'ready';
  } catch { return fail(); }
}

// Install the pending downloaded update. Called from the renderer's toast.
async function installPendingUpdate() {
  const s = pendingUpdate();
  if (!s) return false;
  const emit = (e) => sendUpdateProgress(e);
  emit({ stage: 'install' });
  try {
    if (s.kind === 'nsis') {
      // NSIS installer - silent install, then quit so it can replace files
      spawn(s.file, ['/S'], { detached: true, stdio: 'ignore' }).unref();
      app.quit();
      return true;
    }
    if (s.kind === 'appimage') {
      // AppImage is a single file - swap it and relaunch
      const target = process.env.APPIMAGE;
      const staged = `${target}.new`;
      fs.copyFileSync(s.file, staged);
      fs.chmodSync(staged, 0o755);
      fs.renameSync(staged, target);
      spawn(target, [], { detached: true, stdio: 'ignore' }).unref();
      app.quit();
      return true;
    }
    if (s.kind === 'deb') {
      const installCmd = `dpkg -i '${s.file}' && apt-get install -f -y`;
      const runInstall = (cmd, args) => new Promise((resolve) => {
        const child = spawn(cmd, args, { stdio: 'ignore' });
        child.on('error', () => resolve(false));
        child.on('exit', (code) => resolve(code === 0));
      });
      // root installs directly; otherwise pkexec GUI auth, then passwordless sudo
      let ok = false;
      if (process.getuid?.() === 0) ok = await runInstall('sh', ['-c', installCmd]);
      if (!ok) ok = await runInstall('pkexec', ['sh', '-c', installCmd]);
      if (!ok) ok = await runInstall('sudo', ['-n', 'sh', '-c', installCmd]);
      if (ok) {
        clearUpdateState(); cleanupUpdateFiles(null);
        app.relaunch(); app.quit();
        return true;
      }
      const r = await dialog.showMessageBox({
        type: 'warning', title: 'KABAYAN Update',
        message: `Update ${s.version} sudah didownload.`,
        detail: `Install manual: sudo dpkg -i ${s.file}`,
        buttons: ['Salin Perintah', 'Nanti'], defaultId: 0, cancelId: 1,
      });
      if (r.response === 0) clipboard.writeText(`sudo dpkg -i ${s.file}`);
      emit({ stage: 'ready', version: s.version });
      return false;
    }
    // unpacked/macOS - can't self-replace, hand off to the user
    await dialog.showMessageBox({
      type: 'info', title: 'KABAYAN Update',
      message: `Update ${s.version} sudah didownload.`,
      detail: `Install manual: ${s.file}`,
    });
    emit({ stage: 'ready', version: s.version });
    return false;
  } catch {
    emit({ stage: 'error' });
    return false;
  }
}

function seedEnv() {
  const dst = path.join(userData(), '.env');
  const src = path.join(ROOT, '.env');
  if (!fs.existsSync(dst) && fs.existsSync(src)) fs.copyFileSync(src, dst);
}

function startServer() {
  if (serverProc) return;
  serverProc = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: userData(),
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(PORT),
      STORAGE_DIR: path.join(userData(), 'storage'),
      KABAYAN_WORKSPACES: path.join(userData(), 'workspaces'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tag = (d) => process.stderr.write(`[kabayan] ${d}`);
  serverProc.stdout.on('data', tag);
  serverProc.stderr.on('data', tag);
  serverProc.on('exit', (code) => {
    serverProc = null;
    if (!quitting) {
      console.error(`[kabayan] server exited (${code}), restarting in 2s`);
      setTimeout(startServer, 2000);
    }
  });
}

function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/health', timeout: 1000 }, (res) => {
        res.resume();
        res.statusCode === 200 ? resolve() : retry();
      });
      req.on('error', retry);
      req.on('timeout', () => { req.destroy(); retry(); });
    };
    const retry = () => (Date.now() > deadline ? reject(new Error('server timeout')) : setTimeout(tick, 400));
    tick();
  });
}

async function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 480,
    minHeight: 640,
    backgroundColor: '#050b1c',
    autoHideMenuBar: true,
    frame: false,
    title: 'KABAYAN',
    icon: ICON,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  win.removeMenu();
  const notifyMax = () => win.webContents.send('kabayan:win-maximize-changed', win.isMaximized());
  win.on('maximize', notifyMax);
  win.on('unmaximize', notifyMax);
  await waitForServer();
  win.loadURL(`http://127.0.0.1:${PORT}`);
  // Re-notify a postponed update as soon as the UI is up.
  const pending = pendingUpdate();
  if (pending) sendUpdateProgress({ stage: 'ready', version: pending.version });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });

  app.whenReady().then(() => {
    const winFrom = (e) => BrowserWindow.fromWebContents(e.sender);
    ipcMain.on('kabayan:win-minimize', (e) => winFrom(e)?.minimize());
    ipcMain.on('kabayan:win-toggle-maximize', (e) => {
      const w = winFrom(e);
      if (w) { if (w.isMaximized()) w.unmaximize(); else w.maximize(); }
    });
    ipcMain.on('kabayan:win-close', (e) => winFrom(e)?.close());
    ipcMain.handle('kabayan:win-is-maximized', (e) => winFrom(e)?.isMaximized() ?? false);
    ipcMain.handle('kabayan:check-update', () => checkForUpdates(true));
    ipcMain.handle('kabayan:install-update', () => installPendingUpdate());
    ipcMain.handle('kabayan:update-state', () => {
      const s = pendingUpdate();
      return s ? { version: s.version } : null;
    });
    ipcMain.handle('kabayan:clipboard-write', (_e, text) => {
      clipboard.writeText(String(text ?? ''));
      return true;
    });
    ipcMain.handle('kabayan:clipboard-read', () => clipboard.readText());

    seedEnv();
    startServer();
    setTimeout(checkForUpdates, 4000); // let the window come up first
    createWindow().catch((e) => console.error('[kabayan] window failed:', e));
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    quitting = true;
    if (serverProc) serverProc.kill();
  });
}
