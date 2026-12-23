import fs from 'node:fs/promises';
import { writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { exec, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { registerTool } from './registry.js';
import { unifiedDiff } from '../diff.js';
import * as store from '../storage/service.js';

// Workspace tools - file operations sandboxed to workspaces/{userId}/.
// The agent can only touch files inside the caller's own workspace;
// all paths are resolved and checked against traversal.
//
// Two backends exist: "local" (the filesystem under projectDir) and "ssh"
// (a remote host reached through the system `ssh` binary - key auth, or
// password auth via SSH_ASKPASS when ssh.password is set). Chat
// "@uploads/..." attachments always stay on the local backend.

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKSPACES = process.env.KABAYAN_WORKSPACES || path.join(PROJECT_ROOT, 'workspaces');
const MAX_FILE_BYTES = 256 * 1024;
// Keep listings small - a huge file list wastes the model's context window.
const MAX_LIST = 250;
const MAX_LIST_CHARS = 20 * 1024;

function workspaceDir(userId) {
  return path.join(WORKSPACES, String(userId).replace(/[^a-zA-Z0-9_-]/g, '_'));
}

// ---------- SSH plumbing ----------

export function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// Validate/normalize a user-supplied ssh config. Returns null when empty.
export function normalizeSsh(input) {
  if (input == null || input === '') return null;
  const host = String(input.host || '').trim().slice(0, 253);
  // remotePath is optional - '~' (remote $HOME) until the user picks one.
  const remotePath = String(input.remotePath || '~').trim().slice(0, 500) || '~';
  if (!host) throw new Error('ssh.host is required');
  if (/[\s\x00-\x1f]/.test(host)) throw new Error('ssh.host must be a hostname or IP');
  if (!remotePath.startsWith('/') && !remotePath.startsWith('~')) {
    throw new Error('ssh.remotePath must be absolute (or start with ~)');
  }
  const port = Number(input.port) || 22;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('ssh.port must be 1-65535');
  const user = String(input.user || '').trim().slice(0, 64);
  if (/[\s\x00-\x1f]/.test(user)) throw new Error('ssh.user must not contain spaces');
  const identityFile = String(input.identityFile || '').trim().slice(0, 300);
  const password = String(input.password || '').replace(/[\r\n\x00]/g, '').slice(0, 200);
  return {
    host,
    user: user || null,
    port,
    remotePath: remotePath.startsWith('/') ? path.posix.normalize(remotePath) : remotePath,
    identityFile: identityFile || null,
    password: password || null,
  };
}

async function sshProfile(userId) {
  try {
    const s = await store.getUserSettings(userId);
    const ssh = s?.ssh;
    if (!ssh || typeof ssh !== 'object' || !ssh.host || !ssh.remotePath) return null;
    return normalizeSsh(ssh);
  } catch { return null; }
}

// Askpass helper for password auth: a tiny script that prints the password.
// Cached per password hash; written 0700 under the OS temp dir.
const askpassCache = new Map();
function askpassScript(password) {
  const key = crypto.createHash('sha256').update(password).digest('hex').slice(0, 16);
  if (askpassCache.has(key)) return askpassCache.get(key);
  const p = path.join(os.tmpdir(), `kabayan-askpass-${key}.sh`);
  const body = `#!/bin/sh\nprintf '%s\\n' ${shellQuote(password)}\n`;
  try {
    writeFileSync(p, body, { mode: 0o700 });
  } catch { /* fall through - ssh will just fail auth */ }
  askpassCache.set(key, p);
  return p;
}

// Env for spawning ssh. With a password configured, BatchMode is dropped and
// SSH_ASKPASS_REQUIRE=force makes ssh read the password non-interactively.
export function sshEnv(profile, base = process.env) {
  if (!profile?.password) return base;
  return {
    ...base,
    DISPLAY: base.DISPLAY || ':0',
    SSH_ASKPASS: askpassScript(profile.password),
    SSH_ASKPASS_REQUIRE: 'force',
  };
}

// ssh binary: system ssh normally; on Android the Termux openssh build is
// shipped inside the APK as libkabayan-ssh.so and pointed to by KABAYAN_SSH.
export const SSH_BIN = process.env.KABAYAN_SSH || 'ssh';
// sshpass feeds the password prompt itself - a real binary, so it works on
// Android where app storage refuses to exec the askpass script.
export const SSHPASS_BIN = process.env.KABAYAN_SSHPASS || 'sshpass';
let sshpassOk = null;
function haveSshpass() {
  if (sshpassOk == null) {
    try {
      const r = spawnSync(SSHPASS_BIN, ['-V'], { stdio: 'ignore', timeout: 5000 });
      sshpassOk = !r.error && r.status != null;
    } catch { sshpassOk = false; }
  }
  return sshpassOk;
}

// Command spec for one ssh invocation. Password auth prefers sshpass; the
// SSH_ASKPASS script stays as fallback for hosts without sshpass.
export function sshSpawn(profile, remoteCmd, { pty = false, env } = {}) {
  const base = env || process.env;
  const args = sshArgv(profile, remoteCmd, { pty });
  if (profile?.password && haveSshpass()) {
    return {
      file: SSHPASS_BIN,
      args: ['-e', SSH_BIN, ...args],
      env: { ...base, SSHPASS: profile.password },
    };
  }
  return { file: SSH_BIN, args, env: sshEnv(profile, base) };
}

// ssh does not create the parent dir of UserKnownHostsFile - on Android
// $HOME/.ssh doesn't exist yet, so host key storage fails outright.
let sshDirReady = false;
export function ensureSshDir() {
  if (sshDirReady) return;
  try {
    mkdirSync(path.join(process.env.HOME || os.homedir(), '.ssh'), { recursive: true, mode: 0o700 });
    sshDirReady = true;
  } catch {}
}

// argv for the system ssh client: options, destination, optional remote cmd.
export function sshArgv(profile, remoteCmd, { pty = false } = {}) {
  const args = [
    // BatchMode only for key auth - it disables password prompts entirely.
    ...(profile.password ? ['-o', 'NumberOfPasswordPrompts=1'] : ['-o', 'BatchMode=yes']),
    '-o', 'StrictHostKeyChecking=accept-new',
    // Termux ssh resolves ~ to its compiled-in /data/data/com.termux/files/home
    // which doesn't exist in the app - pin known_hosts to our writable HOME.
    '-o', `UserKnownHostsFile=${path.posix.join((process.env.HOME || os.homedir()).replace(/\\/g, '/'), '.ssh', 'known_hosts')}`,
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=2',
    '-p', String(profile.port || 22),
  ];
  if (pty) args.push('-tt');
  if (profile.identityFile) args.push('-i', profile.identityFile);
  args.push(profile.user ? `${profile.user}@${profile.host}` : profile.host);
  if (remoteCmd != null) args.push(remoteCmd);
  return args;
}

// OpenSSH 10 prints a post-quantum WARNING on every connection to servers
// without PQ KEX - pure noise, safe to drop everywhere.
export const SSH_NOISE_RE = /post-quantum|store now, decrypt|may be vulnerable|server may need to be upgraded|openssh\.com/i;
function stripSshNoise(stderr) {
  return String(stderr || '').split('\n').filter(l => !SSH_NOISE_RE.test(l)).join('\n');
}

// Keep the tail of ssh stderr, where the actual failure reason lives.
export function cleanSshError(stderr) {
  const s = stripSshNoise(stderr).split('\n')
    .map(l => l.trim()).filter(Boolean).join('\n');
  return s.length > 400 ? `…${s.slice(-400)}` : s;
}

// Run one remote command string through ssh. Resolves (never rejects) with
// {code, stdout, stderr, timedOut, durationMs}; local kill sets timedOut.
function sshRun(profile, remoteCmd, { input, timeoutMs = 30000, maxBytes = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let p;
    try {
      ensureSshDir();
      const c = sshSpawn(profile, remoteCmd);
      p = spawn(c.file, c.args, { stdio: ['pipe', 'pipe', 'pipe'], env: c.env });
    } catch (e) {
      return resolve({ code: 127, stdout: '', stderr: `ssh spawn failed: ${e.message}`, timedOut: false, durationMs: 0 });
    }
    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let settled = false;
    const finish = (code, timedOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        timedOut: !!timedOut,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: stripSshNoise(Buffer.concat(errChunks).toString('utf8')),
        durationMs: Date.now() - started,
      });
    };
    const timer = setTimeout(() => {
      try { p.kill('SIGKILL'); } catch {}
      finish(-1, true);
    }, timeoutMs);
    timer.unref?.();
    p.stdout.on('data', d => { outLen += d.length; if (outLen <= maxBytes) outChunks.push(d); });
    p.stderr.on('data', d => { if (Buffer.concat(errChunks).length < 256 * 1024) errChunks.push(d); });
    p.on('error', e => { errChunks.push(Buffer.from(String(e.message || e))); finish(127, false); });
    p.on('close', code => finish(code ?? -1, false));
    if (input != null) p.stdin.write(input);
    p.stdin.end();
  });
}

// Remote capability probe, cached per connection profile.
const sshCaps = new Map();
async function remoteCaps(profile) {
  const key = `${profile.user || ''}@${profile.host}:${profile.port}|${profile.identityFile || ''}`;
  if (!sshCaps.has(key)) {
    const r = await sshRun(profile,
      'command -v timeout >/dev/null 2>&1 && echo KX_TO; command -v bash >/dev/null 2>&1 && echo KX_BASH',
      { timeoutMs: 20000 });
    sshCaps.set(key, {
      timeout: r.stdout.includes('KX_TO'),
      bash: r.stdout.includes('KX_BASH'),
    });
  }
  return sshCaps.get(key);
}

// Expand a leading ~ in remotePath via the remote $HOME (cached).
const sshRootCache = new Map();
async function resolveSshRoot(profile) {
  const key = `${profile.user || ''}@${profile.host}:${profile.port}|${profile.remotePath}`;
  if (sshRootCache.has(key)) return sshRootCache.get(key);
  let root = profile.remotePath;
  if (root === '~' || root.startsWith('~/')) {
    const r = await sshRun(profile, 'printf %s "$HOME"', { timeoutMs: 15000 });
    const home = r.stdout.trim();
    if (r.code === 0 && home.startsWith('/')) root = home + root.slice(1);
  }
  root = path.posix.normalize(root.startsWith('/') ? root : `/${root}`);
  sshRootCache.set(key, root);
  return root;
}

// ---------- Backends ----------
// Each backend exposes: kind, root, stat, readFile, writeFile, mkdir,
// readdir, listTree, search, exec. Paths are POSIX-style absolute strings.

function localBackend(root) {
  return {
    kind: 'local',
    root,
    async stat(abs) {
      try {
        const st = await fs.stat(abs);
        return { file: st.isFile(), dir: st.isDirectory(), size: st.size };
      } catch { return null; }
    },
    async readFile(abs) {
      try {
        const st = await fs.stat(abs);
        if (!st.isFile()) return null;
        if (st.size > MAX_FILE_BYTES) throw new Error(`File too large (>${MAX_FILE_BYTES / 1024}KB)`);
        return await fs.readFile(abs, 'utf8');
      } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw e;
      }
    },
    async writeFile(abs, content) {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, 'utf8');
    },
    async mkdir(abs) {
      await fs.mkdir(abs, { recursive: true }).catch(() => {});
    },
    async readdir(abs) {
      try {
        return (await fs.readdir(abs, { withFileTypes: true }))
          .map(e => ({ name: e.name, dir: e.isDirectory() }));
      } catch { return []; }
    },
    async listTree(abs, prefix) {
      const out = [];
      // List all siblings of a directory BEFORE descending into subdirs, so a
      // huge subdir (e.g. client/) can't exhaust MAX_LIST and hide root files.
      async function walk(d, pfx, depth) {
        if (depth > 4 || out.length >= MAX_LIST) return;
        let ents;
        try { ents = await fs.readdir(d, { withFileTypes: true }); } catch { return; }
        const subs = [];
        for (const e of ents.sort((x, y) => x.name.localeCompare(y.name))) {
          if (out.length >= MAX_LIST) break;
          if (e.name === 'node_modules' || e.name === '.git') continue;
          if (e.name.startsWith('.') && e.name !== '.env.example' && e.name !== '.env') continue;
          const a = path.join(d, e.name);
          const rp = pfx ? `${pfx}/${e.name}` : e.name;
          if (e.isDirectory()) {
            out.push({ path: rp + '/', type: 'dir' });
            subs.push([a, rp]);
          } else {
            const st = await fs.stat(a).catch(() => null);
            out.push({ path: rp, type: 'file', size: st?.size ?? 0 });
          }
        }
        for (const [a, rp] of subs) {
          if (out.length >= MAX_LIST) break;
          await walk(a, rp, depth + 1);
        }
      }
      await walk(abs, prefix, 0);
      return out;
    },
    async search(abs, query, regex) {
      let re = null;
      if (regex) {
        try { re = new RegExp(query, 'i'); } catch { throw new Error('Invalid regex'); }
      }
      const q = String(query).toLowerCase();
      const matches = [];
      async function walk(d) {
        if (matches.length >= 50) return;
        let ents;
        try { ents = await fs.readdir(d, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          if (matches.length >= 50) break;
          const a = path.join(d, e.name);
          if (e.isDirectory()) {
            if (e.name !== 'node_modules' && !e.name.startsWith('.')) await walk(a);
          } else {
            const st = await fs.stat(a).catch(() => null);
            if (!st || st.size > MAX_FILE_BYTES) continue;
            const content = await fs.readFile(a, 'utf8').catch(() => null);
            if (content === null) continue;
            const relPath = path.relative(root, a).split(path.sep).join('/');
            const lines = content.split('\n');
            for (let i = 0; i < lines.length && matches.length < 50; i++) {
              const hit = re ? re.test(lines[i]) : lines[i].toLowerCase().includes(q);
              if (hit) matches.push({ path: relPath, line: i + 1, text: lines[i].slice(0, 300) });
            }
          }
        }
      }
      await walk(abs);
      return { matches, truncated: matches.length >= 50 };
    },
    exec(command, cwd, timeoutMs) {
      const timeout = Math.min(Math.max(timeoutMs || 30000, 1000), 120000);
      const started = Date.now();
      return new Promise((resolve) => {
        exec(command, {
          cwd,
          timeout,
          maxBuffer: 256 * 1024,
          env: { ...process.env, HOME: process.env.HOME || os.homedir(), USER: process.env.USER || os.userInfo().username, WORKSPACE: cwd },
        }, (err, stdout, stderr) => {
          const durationMs = Date.now() - started;
          const timedOut = !!(err && err.killed);
          const exitCode = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
          const output = [stdout, stderr].filter(Boolean).join('\n').slice(0, 100_000) || '(no output)';
          resolve({ exitCode, timedOut, durationMs, output: output.slice(0, 30_000) });
        });
      });
    },
  };
}

function sshBackend(profile, root) {
  const R = (cmd, opts) => sshRun(profile, cmd, opts);
  return {
    kind: 'ssh',
    root,
    profile,
    async stat(abs) {
      const r = await R(
        `f=${shellQuote(abs)}; if [ -f "$f" ]; then echo "F $(wc -c <"$f" 2>/dev/null || echo 0)"; ` +
        `elif [ -d "$f" ]; then echo D; elif [ -e "$f" ]; then echo O; else echo M; fi`,
        { timeoutMs: 20000 });
      const line = r.stdout.trim();
      if (line.startsWith('F ')) return { file: true, dir: false, size: parseInt(line.slice(2), 10) || 0 };
      if (line === 'D') return { file: false, dir: true, size: 0 };
      if (line === 'O') return { file: false, dir: false, size: 0 };
      return null;
    },
    async readFile(abs) {
      const r = await R(
        `f=${shellQuote(abs)}; [ -f "$f" ] || exit 44; ` +
        `s=$(wc -c <"$f" 2>/dev/null || echo 0); [ "$s" -le ${MAX_FILE_BYTES} ] || exit 45; cat -- "$f"`,
        { timeoutMs: 60000 });
      if (r.code === 44) return null;
      if (r.code === 45) throw new Error(`File too large (>${MAX_FILE_BYTES / 1024}KB)`);
      if (r.code !== 0) {
        if (/no such file|not found|does not exist/i.test(r.stderr)) return null;
        throw new Error(`ssh read failed: ${cleanSshError(r.stderr) || `exit ${r.code}`}`);
      }
      return r.stdout;
    },
    async writeFile(abs, content) {
      const d = path.posix.dirname(abs);
      // sshpass replaces ssh's stdin with its own pty for password detection,
      // so content can't be piped - send it base64-encoded inside the command
      // args instead, chunked under the kernel's per-argument size limit.
      const b64 = Buffer.from(content, 'utf8').toString('base64');
      const CHUNK = 90 * 1024;
      let r;
      if (!b64) {
        r = await R(`mkdir -p ${shellQuote(d)} && : > ${shellQuote(abs)}`, { timeoutMs: 30000 });
      } else {
        for (let i = 0; i < b64.length; i += CHUNK) {
          const part = shellQuote(b64.slice(i, i + CHUNK));
          const op = i === 0
            ? `mkdir -p ${shellQuote(d)} && : > ${shellQuote(abs)} && printf %s ${part} | base64 -d >> ${shellQuote(abs)}`
            : `printf %s ${part} | base64 -d >> ${shellQuote(abs)}`;
          r = await R(op, { timeoutMs: 120000 });
          if (r.code !== 0) break;
        }
      }
      if (r.code !== 0) throw new Error(`ssh write failed: ${cleanSshError(r.stderr) || `exit ${r.code}`}`);
    },
    async mkdir(abs) {
      await R(`mkdir -p ${shellQuote(abs)}`, { timeoutMs: 30000 });
    },
    async readdir(abs) {
      // GNU find first (single roundtrip, typed output); fall back to ls -1Ap
      // (trailing '/' marks directories) for non-GNU systems.
      const r = await R(
        `cd ${shellQuote(abs)} && find . -mindepth 1 -maxdepth 1 -printf '%y\\t%f\\n' 2>/dev/null`,
        { timeoutMs: 20000 });
      const out = [];
      if (r.code === 0) {
        for (const line of r.stdout.split('\n')) {
          if (!line) continue;
          const tab = line.indexOf('\t');
          if (tab < 0) continue;
          const type = line[0];
          const name = line.slice(tab + 1);
          if (!name || name === '.' || name === '..') continue;
          out.push({ name, dir: type === 'd' });
        }
        return out;
      }
      const r2 = await R(`cd ${shellQuote(abs)} && ls -1Ap 2>/dev/null`, { timeoutMs: 20000 });
      if (r2.code !== 0) return [];
      for (const line of r2.stdout.split('\n')) {
        if (!line || line === '.' || line === '..') continue;
        if (line.endsWith('/')) out.push({ name: line.slice(0, -1), dir: true });
        else out.push({ name: line, dir: false });
      }
      return out;
    },
    async listTree(abs, prefix) {
      const caps = await remoteCaps(profile);
      const t = caps.timeout ? 'timeout 30 ' : '';
      // find -printf is GNU; on systems without it the command fails and we
      // degrade to an empty listing rather than a wrong one.
      const r = await R(
        `${t}find ${shellQuote(abs)} -mindepth 1 -maxdepth 6 ` +
        `\\( -name node_modules -o -name .git -o -name '.*' ! -name '.env.example' ! -name '.env' \\) -prune ` +
        `-o -printf '%y\\t%s\\t%P\\n' 2>/dev/null | head -3000`,
        { timeoutMs: 45000 });
      let lines = r.stdout.split('\n');
      if (r.code !== 0 && r.stdout.trim() === '') {
        // find -printf is GNU-only; on BusyBox/BSD remotes it fails outright.
        // Fall back to a POSIX -exec loop that emits the same type/size/path
        // columns. Paths come back "./relative" so strip that prefix later.
        const r2 = await R(
          `cd ${shellQuote(abs)} && find . -mindepth 1 -maxdepth 6 ` +
          `\\( -name node_modules -o -name .git -o -name '.*' ! -name '.env.example' ! -name '.env' \\) -prune ` +
          `-o -exec sh -c 'for f; do if [ -d "$f" ]; then printf "d\\t0\\t%s\\n" "\${f#./}"; ` +
          `else printf "f\\t%s\\t%s\\n" "$(wc -c <"$f" 2>/dev/null || echo 0)" "\${f#./}"; fi; done' _ {} + ` +
          `2>/dev/null | head -3000`,
          { timeoutMs: 60000 });
        if (r2.code !== 0 && r2.stdout.trim() === '') return [];
        lines = r2.stdout.split('\n');
      }
      const out = [];
      for (const line of lines) {
        if (!line) continue;
        const p1 = line.indexOf('\t');
        const p2 = line.indexOf('\t', p1 + 1);
        if (p1 < 0 || p2 < 0) continue;
        const type = line[0];
        const rel = line.slice(p2 + 1);
        if (!rel || rel === '.') continue;
        const rp = prefix ? `${prefix}/${rel}` : rel;
        out.push(type === 'd'
          ? { path: rp + '/', type: 'dir' }
          : { path: rp, type: 'file', size: parseInt(line.slice(p1 + 1, p2), 10) || 0 });
      }
      // Shallow entries first (approximation of the local sibling-first walk).
      out.sort((a, b) => {
        const da = a.path.split('/').length, db = b.path.split('/').length;
        return da - db || a.path.localeCompare(b.path);
      });
      return out;
    },
    async search(abs, query, regex) {
      if (regex) {
        try { new RegExp(query, 'i'); } catch { throw new Error('Invalid regex'); }
      }
      const caps = await remoteCaps(profile);
      const flag = regex ? 'rInE' : 'rInF';
      const t = caps.timeout ? 'timeout 25 ' : '';
      const baseRel = path.posix.relative(root, abs);
      // grep "$PWD" instead of "." - exclude-dir '.*' would otherwise match the
      // "." start dir itself and skip the whole tree. Output paths come back
      // absolute, so strip the abs prefix to get repo-relative paths.
      const r = await R(
        `cd ${shellQuote(abs)} && ${t}grep -${flag} --exclude-dir=node_modules --exclude-dir=.git ` +
        `--exclude-dir='.*' -e ${shellQuote(query)} "$PWD" 2>/dev/null | head -60`,
        { timeoutMs: 40000 });
      const prefix = abs.endsWith('/') ? abs : `${abs}/`;
      const matches = [];
      for (const line of r.stdout.split('\n')) {
        if (matches.length >= 50) break;
        if (!line.startsWith(prefix)) continue;
        const m = line.slice(prefix.length).match(/^(.+?):(\d+):([\s\S]*)$/);
        if (!m) continue;
        const rel = baseRel && baseRel !== '.' ? `${baseRel}/${m[1]}` : m[1];
        matches.push({ path: rel, line: parseInt(m[2], 10) || 0, text: m[3].slice(0, 300) });
      }
      return { matches, truncated: matches.length >= 50 };
    },
    async exec(command, cwd, timeoutMs) {
      const caps = await remoteCaps(profile);
      const timeout = Math.min(Math.max(timeoutMs || 30000, 1000), 120000);
      const sec = Math.max(1, Math.ceil(timeout / 1000));
      const shell = caps.bash ? 'bash -c' : 'sh -c';
      const inner = caps.timeout ? `timeout ${sec} ${shell} ${shellQuote(command)}` : `${shell} ${shellQuote(command)}`;
      const r = await R(`cd ${shellQuote(cwd)} && ${inner}`, { timeoutMs: timeout + 15000, maxBytes: 1024 * 1024 });
      const timedOut = r.timedOut || r.code === 124;
      const exitCode = timedOut ? 124 : (r.code ?? 1);
      const output = (r.stdout + (r.stderr ? `\n${r.stderr}` : '')).slice(0, 100_000) || '(no output)';
      return { exitCode, timedOut, durationMs: r.durationMs, output: output.slice(0, 30_000) };
    },
  };
}

// The user's project backend: SSH when settings.ssh is configured, otherwise
// the local filesystem under projectDir().
// Browse directories on the remote host (project picker's remote mode).
// Returns {path, parent, dirs} like /api/fs/browse but over ssh.
export async function remoteBrowse(userId, dir) {
  const profile = await sshProfile(userId);
  if (!profile) throw new Error('SSH workspace is not configured');
  const target = String(dir || profile.remotePath || '~').slice(0, 500);
  // '~' must reach the remote shell unquoted-ish so it expands to $HOME.
  const dirExpr = target === '~' ? '"$HOME"'
    : target.startsWith('~/') ? `"$HOME"${shellQuote(target.slice(1))}`
    : shellQuote(target);
  const r = await sshRun(profile,
    `cd ${dirExpr} 2>/dev/null && printf 'KXPATH:%s\\n' "$PWD" && ` +
    `find . -maxdepth 1 -mindepth 1 -type d ! -name '.*' 2>/dev/null | sed 's|^\\./||' | sort | head -300`,
    { timeoutMs: 25000 });
  const m = r.stdout.match(/^KXPATH:(.*)$/m);
  if (r.code !== 0 || !m) {
    const err = cleanSshError(r.stderr);
    throw new Error(`Cannot access ${target} over SSH${err ? `: ${err}` : ''}`);
  }
  const resolved = m[1].trim() || target;
  const rest = r.stdout.slice(r.stdout.indexOf('\n', m.index) + 1);
  const dirs = rest.split('\n').map(s => s.trim()).filter(Boolean);
  return {
    path: resolved,
    parent: resolved === '/' ? null : path.posix.dirname(resolved),
    dirs,
  };
}

export async function projectBackend(userId) {
  const ssh = await sshProfile(userId);
  if (ssh) return sshBackend(ssh, await resolveSshRoot(ssh));
  return localBackend(await projectDir(userId));
}

// The user's project root: settings.projectPath if it points at a real
// directory, otherwise the per-user sandbox workspace. For SSH workspaces
// this returns a display label ("user@host:/remote/path") - use
// projectBackend() for actual file/command operations.
export async function projectDir(userId) {
  const ssh = await sshProfile(userId);
  if (ssh) {
    const root = await resolveSshRoot(ssh).catch(() => ssh.remotePath);
    return `${ssh.user ? `${ssh.user}@` : ''}${ssh.host}:${root}`;
  }
  try {
    const s = await store.getUserSettings(userId);
    const p = s?.projectPath;
    if (p && typeof p === 'string') {
      const abs = path.resolve(p);
      const st = await fs.stat(abs);
      if (st.isDirectory()) return abs;
    }
  } catch { /* fall through to sandbox */ }
  return workspaceDir(userId);
}

// Chat attachments live outside the project tree so they never pollute the
// user's workspace. Agents reach them via the "@uploads/<file>" path prefix.
export function uploadDir(userId) {
  return path.join(store.STORAGE_ROOT, 'uploads', String(userId).replace(/[^a-zA-Z0-9_-]/g, '_'));
}

// Resolve a user-supplied relative path inside the project root.
async function safePath(userId, rel) {
  const clean = String(rel || '.').replace(/\\/g, '/');
  if (clean.includes('..') || clean.startsWith('/') || clean.includes('\0')) {
    throw new Error('Path must stay inside the project');
  }
  if (clean.startsWith('@uploads/')) {
    const root = uploadDir(userId);
    const abs = path.resolve(root, clean.slice('@uploads/'.length));
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('Path escapes the uploads dir');
    const backend = localBackend(root);
    await backend.mkdir(root);
    return { abs, root, backend };
  }
  const backend = await projectBackend(userId);
  const abs = path.posix.normalize(path.posix.join(backend.root, clean));
  if (abs !== backend.root && !abs.startsWith(backend.root === '/' ? '/' : backend.root + '/')) {
    throw new Error('Path escapes the project');
  }
  await backend.mkdir(backend.root);
  return { abs, root: backend.root, backend };
}

// Tracks which files were actually read via read_file, per user, so write_file
// can refuse to clobber an existing file the model never looked at.
const readLog = new Map();
function markRead(userId, abs) {
  let s = readLog.get(userId);
  if (!s) {
    if (readLog.size >= 200) readLog.delete(readLog.keys().next().value);
    s = new Set();
    readLog.set(userId, s);
  }
  s.add(abs);
}
function wasRead(userId, abs) {
  return readLog.get(userId)?.has(abs) === true;
}

function emitFile(ctx, root, abs, action, oldText, newText) {
  const rel = path.posix.relative(root, abs);
  const diff = unifiedDiff(oldText ?? '', newText ?? '');
  ctx.emit?.({ type: 'file', path: rel, action, diff });
  return { path: rel, action, added: diff.added, removed: diff.removed };
}

registerTool({
  name: 'list_files',
  description: 'List files and directories in the workspace (optionally under a subdirectory). Returns paths, types, sizes.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' } },
  },
  handler: async ({ path: rel = '.' }, { userId }) => {
    const { abs: dir, root, backend } = await safePath(userId, rel);
    const prefix = rel === '.' ? '' : String(rel).replace(/\/+$/, '');
    const found = await backend.listTree(dir, prefix);
    const entries = found.slice(0, MAX_LIST);
    const truncated = found.length > MAX_LIST;
    let outJson = '';
    try { outJson = JSON.stringify({ root: rel, entries, truncated }); } catch {}
    if (outJson.length > MAX_LIST_CHARS) {
      // Serialized listing too big for the model's context - cut entries and
      // tell it to narrow the path instead of dumping everything.
      const kept = [];
      let size = 80;
      for (const e of entries) {
        const s = JSON.stringify(e).length + 1;
        if (size + s > MAX_LIST_CHARS) break;
        kept.push(e); size += s;
      }
      return {
        root: rel,
        entries: kept,
        truncated: true,
        note: `Listing truncated to ${kept.length} entries (~${MAX_LIST_CHARS / 1024}KB limit). Use a narrower path or search_files instead of listing everything.`,
      };
    }
    return { root: rel, entries, truncated };
  },
});

registerTool({
  name: 'read_file',
  description: 'Read a text file from the workspace. Returns content and line count. For large files use offset/limit to page through instead of reading everything at once.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', required: true, maxLength: 500 },
      offset: { type: 'integer', description: '1-based start line (default 1)' },
      limit: { type: 'integer', description: 'max lines to return (default 800, max 2000)' },
    },
  },
  handler: async ({ path: rel, offset, limit }, ctx) => {
    const { userId } = ctx;
    const { abs, backend } = await safePath(userId, rel);
    let content = await backend.readFile(abs);
    let readAbs = abs;
    // Models sometimes drop the "@" from "@uploads/..." paths - retry inside
    // the uploads dir before declaring the file missing.
    if (content === null && !String(rel).startsWith('@uploads/')) {
      const stripped = String(rel).replace(/^uploads\//, '');
      const up = await safePath(userId, `@uploads/${stripped}`);
      content = await up.backend.readFile(up.abs);
      if (content !== null) readAbs = up.abs;
    }
    if (content === null) throw new Error(`File not found: ${rel}`);
    markRead(userId, readAbs);
    const allLines = content.split('\n');
    const totalLines = allLines.length;
    const start = Math.max(1, Math.floor(Number(offset) || 1));
    const maxLines = Math.min(Math.max(1, Math.floor(Number(limit) || 800)), 2000);
    const slice = allLines.slice(start - 1, start - 1 + maxLines);
    const shown = slice.join('\n');
    const endLine = start - 1 + slice.length;
    const hasMore = endLine < totalLines;
    ctx.emit?.({ type: 'file', path: rel, action: 'read', lines: slice.length });
    return {
      path: rel,
      content: shown,
      lines: slice.length,
      totalLines,
      offset: start,
      hasMore,
      ...(hasMore ? { nextOffset: endLine + 1, note: `Showing lines ${start}-${endLine} of ${totalLines}. Call read_file again with offset=${endLine + 1} to continue.` } : {}),
      truncated: content.length >= MAX_FILE_BYTES,
    };
  },
});

registerTool({
  name: 'write_file',
  description: 'Create a new file, or fully rewrite an existing one. If the file already exists you MUST read_file it first. For small changes prefer edit_file. For large files, write the first chunk then call again with append=true for the rest - never emit a huge single content. Creates parent directories.',
  permission: 'sensitive',
  timeoutMs: 20000,
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', required: true, maxLength: 500 },
      content: { type: 'string', required: true, maxLength: 500_000 },
      append: { type: 'boolean' },
    },
  },
  handler: async ({ path: rel, content, append }, ctx) => {
    const { userId } = ctx;
    const { abs, root, backend } = await safePath(userId, rel);
    const oldText = await backend.readFile(abs);
    if (!append && oldText !== null && !wasRead(userId, abs)) {
      throw new Error(`Refusing to overwrite existing file "${rel}" - it has not been read yet. Call read_file on it first, or use edit_file for a targeted change.`);
    }
    const finalContent = append ? (oldText ?? '') + content : content;
    await backend.writeFile(abs, finalContent);
    const info = emitFile(ctx, root, abs, oldText === null ? 'create' : 'write', oldText ?? '', finalContent);
    return { ...info, bytes: Buffer.byteLength(finalContent), appended: !!append };
  },
});

registerTool({
  name: 'edit_file',
  description: 'Edit a workspace file by replacing an exact string. old_string must occur exactly once unless replace_all is true. Read the file first to get exact content.',
  permission: 'sensitive',
  timeoutMs: 20000,
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', required: true, maxLength: 500 },
      old_string: { type: 'string', required: true, maxLength: 100_000 },
      new_string: { type: 'string', required: true, maxLength: 100_000 },
      replace_all: { type: 'boolean' },
    },
  },
  handler: async ({ path: rel, old_string, new_string, replace_all }, ctx) => {
    const { userId } = ctx;
    const { abs, root, backend } = await safePath(userId, rel);
    const oldText = await backend.readFile(abs);
    if (oldText === null) throw new Error(`File not found: ${rel}`);
    const count = oldText.split(old_string).length - 1;
    if (count === 0) throw new Error('old_string not found in file');
    if (count > 1 && !replace_all) throw new Error(`old_string occurs ${count} times; use replace_all or a more specific string`);
    const newText = replace_all
      ? oldText.split(old_string).join(new_string)
      : oldText.replace(old_string, new_string);
    await backend.writeFile(abs, newText);
    const info = emitFile(ctx, root, abs, 'edit', oldText, newText);
    return { ...info, replacements: replace_all ? count : 1 };
  },
});

registerTool({
  name: 'search_files',
  description: 'Search file contents in the workspace. Substring match by default; set regex=true for a regular expression. Returns matching lines with path and line number.',
  timeoutMs: 30000,
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', required: true, maxLength: 500 },
      regex: { type: 'boolean' },
      path: { type: 'string' },
    },
  },
  handler: async ({ query, regex, path: rel = '.' }, { userId }) => {
    const { abs: base, backend } = await safePath(userId, rel);
    const { matches, truncated } = await backend.search(base, query, regex);
    return { query, matches, truncated };
  },
});

// --- run_command: shell execution inside the user's workspace ---
registerTool({
  name: 'run_command',
  description: 'Run a shell command in the workspace directory (npm test, git status, python script.py, ls, etc). Returns stdout+stderr, exit code, duration. Commands CAN access paths outside the workspace - use responsibly.',
  permission: 'sensitive',
  timeoutMs: 130000,
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', required: true, maxLength: 4000 },
      timeout_ms: { type: 'integer' },
    },
  },
  handler: async ({ command, timeout_ms }, ctx) => {
    const { userId } = ctx;
    const { abs: dir, backend } = await safePath(userId, '.');
    const timeout = Math.min(Math.max(timeout_ms || 30000, 1000), 120000);
    ctx.emit?.({ type: 'command', command, status: 'running' });
    const result = await backend.exec(command, dir, timeout);
    ctx.emit?.({
      type: 'command', command,
      status: result.timedOut ? 'error' : result.exitCode === 0 ? 'done' : 'error',
      output: result.output, exitCode: result.exitCode, durationMs: result.durationMs, timedOut: result.timedOut,
    });
    return { command, ...result };
  },
});
