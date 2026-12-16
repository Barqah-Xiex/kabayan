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
  try {
    const res = await fetch(`${UPDATE_BASE}/${updateDir()}/release/version.json`, {
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return fail();
    const info = await res.json();
    if (!info.version || !info.url || !semverGt(info.version, app.getVersion())) {
      if (manual) await dialog.showMessageBox({
        type: 'info', title: 'KABAYAN Update',
        message: `KABAYAN v${app.getVersion()} sudah versi terbaru.`,
      });
      emit({ stage: 'idle' });
      return 'latest';
    }

    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: 'KABAYAN Update',
      message: `Versi ${info.version} tersedia (kamu pakai ${app.getVersion()}).`,
      detail: info.notes || 'Download dan install sekarang?',
      buttons: ['Update', 'Nanti'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) { emit({ stage: 'idle' }); return 'cancelled'; }

    // deb install: download .deb then install via pkexec (polkit GUI auth)
    if (process.platform === 'linux' && !process.env.APPIMAGE && info.deb) {
      const debDest = path.join(app.getPath('temp'), path.basename(new URL(info.deb).pathname) || 'kabayan-update.deb');
      emit({ stage: 'download', received: 0, total: 0, percent: -1 });
      await downloadFile(info.deb, debDest, progressSender());
      emit({ stage: 'install' });
      const installCmd = `dpkg -i '${debDest}' && apt-get install -f -y`;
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
        const r = await dialog.showMessageBox({
          type: 'info', title: 'KABAYAN Update',
          message: `Update ${info.version} berhasil diinstall.`,
          detail: 'Restart KABAYAN untuk memakai versi baru.',
          buttons: ['Restart', 'Nanti'], defaultId: 0, cancelId: 1,
        });
        if (r.response === 0) { app.relaunch(); app.quit(); }
      } else {
        const r = await dialog.showMessageBox({
          type: 'warning', title: 'KABAYAN Update',
          message: `Update ${info.version} sudah didownload.`,
          detail: `Install manual: sudo dpkg -i ${debDest}`,
          buttons: ['Salin Perintah', 'Nanti'], defaultId: 0, cancelId: 1,
        });
        if (r.response === 0) clipboard.writeText(`sudo dpkg -i ${debDest}`);
      }
      emit({ stage: 'done' });
      return 'done';
    }

    const dest = path.join(app.getPath('temp'), path.basename(new URL(info.url).pathname) || 'kabayan-update.bin');
    emit({ stage: 'download', received: 0, total: 0, percent: -1 });
    await downloadFile(info.url, dest, progressSender());
    emit({ stage: 'install' });

    if (process.platform === 'win32') {
      // NSIS installer - silent install, then quit so it can replace files
      spawn(dest, ['/S'], { detached: true, stdio: 'ignore' }).unref();
      app.quit();
    } else if (process.platform === 'linux' && process.env.APPIMAGE) {
      // AppImage is a single file - swap it and relaunch
      const target = process.env.APPIMAGE;
      const staged = `${target}.new`;
      fs.copyFileSync(dest, staged);
      fs.chmodSync(staged, 0o755);
      fs.renameSync(staged, target);
      spawn(target, [], { detached: true, stdio: 'ignore' }).unref();
      app.quit();
    } else {
      // deb / unpacked / macOS - can't self-replace, hand off to the user
      await dialog.showMessageBox({
        type: 'info', title: 'KABAYAN Update',
        message: `Update ${info.version} sudah didownload.`,
        detail: `Install manual: ${dest}`,
      });
    }
    emit({ stage: 'done' });
    return 'done';
  } catch { return fail(); }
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
