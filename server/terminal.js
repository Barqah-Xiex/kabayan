import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { projectBackend, sshSpawn, ensureSshDir, SSH_NOISE_RE } from './tools/workspace.js';
import { httpError } from './auth.js';

// Interactive terminal sessions - real PTY via util-linux `script`.
// Each session runs `bash -i` inside the user's project directory.
// Output streams over SSE; stdin arrives via POST /input.

const MAX_PER_USER = 3;
const IDLE_MS = 15 * 60 * 1000;

const sessions = new Map(); // id -> session

// `script` (util-linux) provides the PTY. Android ships it inside the APK as
// libkabayan-script.so (path in KABAYAN_SCRIPT); elsewhere it may be on PATH.
// Without either, fall back to a plain interactive sh over pipes (no echo).
let ptyProbe = null;
function ptyCommand() {
  if (!ptyProbe) {
    ptyProbe = (async () => {
      const candidates = [process.env.KABAYAN_SCRIPT, 'script'].filter(Boolean);
      for (const bin of candidates) {
        // Don't trust the exit code - `script` may exit non-zero when its own
        // stdin isn't a tty even though the child ran fine under the PTY.
        // Look for the marker the child prints instead.
        const ok = await new Promise(resolve => {
          let settled = false;
          let out = '', err = '';
          const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
          const p = spawn(bin, ['-qefc', 'echo KABAYAN_PTY_OK', '/dev/null'],
            { stdio: ['ignore', 'pipe', 'pipe'] });
          const timer = setTimeout(() => { try { p.kill(); } catch {} done(false); }, 5000);
          timer.unref?.();
          p.stdout.on('data', d => { out += d; if (out.includes('KABAYAN_PTY_OK')) done(true); });
          p.stderr.on('data', d => { err += String(d).slice(0, 500); });
          p.on('error', (e) => {
            console.log(`[terminal] pty probe spawn error (${bin}): ${e.message}`);
            done(false);
          });
          p.on('close', (c) => {
            if (!out.includes('KABAYAN_PTY_OK')) {
              console.log(`[terminal] pty probe failed (${bin}) exit=${c} stderr=${err || '-'}`);
            }
            done(out.includes('KABAYAN_PTY_OK'));
          });
        });
        if (ok) return bin;
      }
      console.log('[terminal] no PTY helper available - shell will run without echo/job control');
      return null;
    })();
  }
  return ptyProbe;
}

function alive(s) {
  return s && s.proc.exitCode === null && !s.proc.killed;
}

function emit(s, event, data) {
  s.lastActive = Date.now();
  for (const [res, decoder] of s.listeners) {
    try {
      const payload = event === 'output' ? decoder.write(data) : data;
      res.write(`event: ${event}\ndata: ${JSON.stringify({ data: payload })}\n\n`);
    } catch { /* listener gone */ }
  }
}

export async function createSession(userId) {
  for (const [id, s] of sessions) if (!alive(s)) sessions.delete(id);
  const mine = [...sessions.values()].filter(s => s.userId === userId);
  // Auto-evict oldest sessions instead of erroring - leaked sessions from
  // closed tabs/crashes shouldn't block new ones.
  mine.sort((a, b) => a.lastActive - b.lastActive);
  while (mine.length >= MAX_PER_USER) {
    const old = mine.shift();
    try { old.proc.kill('SIGTERM'); } catch {}
    sessions.delete(old.id);
  }

  const backend = await projectBackend(userId);
  const env = {
    ...process.env,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  };
  let dir;
  let proc;
  let pty = false;
  if (backend.kind === 'ssh') {
    // Remote workspace: interactive login shell over ssh -tt (remote PTY gives
    // echo, job control and readline; stdin/stdout stream through the pipes).
    const who = `${backend.profile.user ? `${backend.profile.user}@` : ''}${backend.profile.host}`;
    dir = `${who}:${backend.root}`;
    const remote = `cd ${shellQuote(backend.root)} && ` +
      'if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh -l; fi';
    ensureSshDir();
    const c = sshSpawn(backend.profile, remote, { pty: true, env });
    proc = spawn(c.file, c.args, {
      env: c.env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    pty = true;
  } else {
    dir = backend.root;
    await fs.mkdir(dir, { recursive: true });
    const scriptBin = await ptyCommand();
    if (scriptBin) {
      // Real interactive shell under a PTY: reads rc files like an SSH session
      // (aliases, prompt, PATH), and the tty line discipline echoes input.
      // bash on desktop/Linux, sh (mksh) on Android where bash doesn't exist.
      const shell = process.env.KABAYAN_SCRIPT ? 'sh' : 'bash';
      proc = spawn(scriptBin, ['-qefc', `exec ${shell} -i`, '/dev/null'], {
        cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'],
      });
      pty = true;
    } else {
      // No PTY (Android): plain interactive shell over pipes. No job control
      // or readline editing, but commands still run.
      proc = spawn('sh', ['-i'], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    }
  }

  const s = {
    id: crypto.randomBytes(8).toString('hex'),
    userId,
    proc,
    listeners: new Map(), // res -> StringDecoder
    createdAt: Date.now(),
    lastActive: Date.now(),
  };

  const onData = (d) => emit(s, 'output', d);
  proc.stdout.on('data', onData);
  if (pty) {
    // ssh -tt prints the post-quantum WARNING on stderr once per connect -
    // line-buffer stderr and drop those noise lines before they reach the UI.
    let errBuf = '';
    proc.stderr.on('data', (d) => {
      errBuf += String(d);
      let idx;
      while ((idx = errBuf.indexOf('\n')) >= 0) {
        const line = errBuf.slice(0, idx + 1);
        errBuf = errBuf.slice(idx + 1);
        if (!SSH_NOISE_RE.test(line)) emit(s, 'output', Buffer.from(line));
      }
    });
    proc.on('exit', () => {
      if (errBuf && !SSH_NOISE_RE.test(errBuf)) emit(s, 'output', Buffer.from(errBuf));
      errBuf = '';
    });
  } else {
    proc.stderr.on('data', onData);
  }
  proc.on('exit', (code) => {
    emit(s, 'exit', String(code ?? 0));
    for (const [res] of s.listeners) { try { res.end(); } catch {} }
    s.listeners.clear();
    sessions.delete(s.id);
  });
  proc.on('error', (e) => {
    emit(s, 'exit', `spawn error: ${e.message}`);
    sessions.delete(s.id);
  });

  console.log(`[terminal] session ${s.id} cwd=${dir} backend=${backend.kind} pty=${pty}`);
  sessions.set(s.id, s);
  return { id: s.id, cwd: dir, pty };
}

export function getSession(userId, id) {
  const s = sessions.get(String(id));
  if (!s || s.userId !== userId) throw httpError(404, 'Terminal session not found');
  if (!alive(s)) { sessions.delete(s.id); throw httpError(410, 'Terminal session has exited'); }
  return s;
}

export function attach(userId, id, res) {
  const s = getSession(userId, id);
  const decoder = new StringDecoder('utf8');
  s.listeners.set(res, decoder);
  res.on('close', () => s.listeners.delete(res));
  return s;
}

export function sendInput(userId, id, data) {
  const s = getSession(userId, id);
  if (typeof data !== 'string' || data.length > 64 * 1024) throw httpError(400, 'Invalid input');
  if (!s.proc.stdin.writable) throw httpError(410, 'Terminal input closed');
  s.proc.stdin.write(data);
  return { ok: true };
}

export function killUserSessions(userId) {
  let n = 0;
  for (const [id, s] of sessions) {
    if (s.userId === userId) {
      try { s.proc.kill('SIGTERM'); } catch {}
      sessions.delete(id);
      n++;
    }
  }
  return n;
}

export function killSession(userId, id) {
  const s = sessions.get(String(id));
  if (s && s.userId === userId) {
    try { s.proc.kill('SIGTERM'); } catch {}
    sessions.delete(s.id);
    return { ok: true };
  }
  return { ok: false };
}

// Reap idle sessions
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (!alive(s) || now - s.lastActive > IDLE_MS) {
      try { s.proc.kill('SIGKILL'); } catch {}
      sessions.delete(id);
    }
  }
}, 60000).unref();
