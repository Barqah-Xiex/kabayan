import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import * as store from './storage/service.js';
import { register, login, logout, userForToken, bearerToken, httpError } from './auth.js';
import { startOAuth, handleCallback, oauthConfigured, tokenModeUrl, loginWithAccessToken, deviceStart, devicePoll } from './oauth.js';
import { runAgent } from './agent/runtime.js';
import { listTools } from './tools/registry.js';
import { listProviders, getCustomProviders, validProviderId } from './providers/index.js';
import { KABAYAN_SYSTEM } from './providers/brainxiex.js';
import { createCompat } from './providers/openai.js';
import { listSkills, getSkill, saveSkill, deleteSkill } from './skills/index.js';
import './tools/builtin.js'; // register built-in tools
import './tools/app.js'; // register app-control tools (settings, skills)
import './tools/workspace.js'; // register workspace file tools
import './tools/docs.js'; // register document-generation tools (docx/xlsx/pdf)
import './tools/agents.js'; // register multi-agent delegation tools
import './tools/browser.js'; // register headless browser tools (lazy playwright)
import './tools/tasks.js'; // register scheduled-task control tool
import { projectDir, uploadDir, normalizeSsh, remoteBrowse } from './tools/workspace.js';
import { exportDir as docsExportDir } from './tools/docs.js';
import { loadSkills, registerSkillTools } from './skills/index.js';
import { discoverProjectContext, getProjectSkill } from './skills/project.js';
import { initMcp, listMcpServers, addMcpServer, removeMcpServer, reconnectMcpServer } from './mcp/index.js';
import { initCustomTools, listCustomTools, addCustomTool, removeCustomTool, testCustomTool } from './tools/custom.js';
import { createSession, attach, sendInput, killSession, killUserSessions } from './terminal.js';
import { initTasks, apiListTasks, apiCreateTask, apiUpdateTask, apiDeleteTask, apiRunTaskNow, describeSchedule } from './tasks/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_DIST = path.join(ROOT, 'client', 'dist');

// --- helpers ---
function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > config.limits.maxBodyBytes) { reject(httpError(413, 'Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch { reject(httpError(400, 'Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(httpError(413, 'File too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const UPLOAD_MAX = 15 * 1024 * 1024;
async function handleUpload(req, res, userId) {
  const rawName = decodeURIComponent(String(req.headers['x-file-name'] || 'file')).slice(0, 200) || 'file';
  const name = rawName.replace(/[^\w.\- ()\[\]]/g, '_') || 'file';
  const mime = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim();
  const buf = await readRawBody(req, UPLOAD_MAX);
  if (!buf.length) throw httpError(400, 'Empty file');
  const dir = uploadDir(userId);
  await fs.promises.mkdir(dir, { recursive: true });
  const fname = `${Date.now()}-${name}`;
  await fs.promises.writeFile(path.join(dir, fname), buf);
  // Also publish via the shared Brainxiex uploader so the file gets a
  // public URL the agent (and user) can reference or share.
  let url = null;
  if (buf.length <= 10 * 1024 * 1024) {
    try {
      const r = await fetch('https://upload.xiex.my.id/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: { data: buf.toString('base64'), name } }),
        signal: AbortSignal.timeout(30000),
      });
      if (r.ok) url = (await r.text()).trim() || null;
    } catch { /* public URL is best-effort */ }
  }
  sendJson(res, 200, { path: `@uploads/${fname}`, name, size: buf.length, mime, url });
}

function sseStart(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
}
function sseSend(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// Simple per-IP rate limit for auth endpoints
const buckets = new Map();
function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now - b.start > windowMs) { b = { start: now, count: 0 }; buckets.set(key, b); }
  return ++b.count <= limit;
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.start > 600000) buckets.delete(k); }, 60000).unref();

async function requireUser(req) {
  const user = await userForToken(bearerToken(req));
  if (!user) throw httpError(401, 'Authentication required');
  return { user, token: bearerToken(req) };
}

async function ownedConversation(userId, id) {
  const conv = await store.getConversation(userId, String(id));
  if (!conv) throw httpError(404, 'Conversation not found');
  return conv;
}

async function accessibleSkills(userId) {
  const base = listSkills();
  const ctx = await discoverProjectContext(userId).catch(() => ({ skills: [] }));
  const project = (ctx.skills || []).map(s => ({
    name: s.name,
    description: s.description,
    source: 'project',
    readonly: true,
    path: s.path,
  }));
  return [...base, ...project];
}

// --- routes ---
const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const rx = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, rx, keys, handler });
}

route('GET', '/api/auth/brainxiex/start', async (req, res) => {
  await startOAuth(res);
});
route('GET', '/api/auth/brainxiex/callback', async (req, res, body, params, auth, query) => {
  await handleCallback(req, res, query);
});
route('GET', '/api/auth/oauth-status', async (req, res) => {
  sendJson(res, 200, { brainxiex: oauthConfigured(), clientId: config.brainxiex.oauthClientId || null });
});
route('GET', '/api/auth/brainxiex/token-url', async (req, res) => {
  if (!oauthConfigured()) throw httpError(503, 'Brainxiex login is not configured');
  sendJson(res, 200, { url: tokenModeUrl() });
});
route('POST', '/api/auth/brainxiex/token', async (req, res, body) => {
  if (!rateLimit(`bxtoken:${req.socket.remoteAddress}`, 20, 600000)) throw httpError(429, 'Too many attempts');
  sendJson(res, 200, await loginWithAccessToken(body.access_token, body.refresh_token));
});
route('POST', '/api/auth/device/start', async (req, res, body) => {
  if (!rateLimit(`devstart:${req.socket.remoteAddress}`, 10, 600000)) throw httpError(429, 'Too many attempts');
  sendJson(res, 200, await deviceStart());
});
route('POST', '/api/auth/device/poll', async (req, res, body) => {
  sendJson(res, 200, await devicePoll(body.device_code));
});
route('POST', '/api/auth/register', async (req, res, body) => {
  if (!rateLimit(`reg:${req.socket.remoteAddress}`, 10, 600000)) throw httpError(429, 'Too many attempts');
  sendJson(res, 201, await register(body));
});
route('POST', '/api/auth/login', async (req, res, body) => {
  if (!rateLimit(`login:${req.socket.remoteAddress}`, 20, 600000)) throw httpError(429, 'Too many attempts');
  sendJson(res, 200, await login(body));
});
route('POST', '/api/auth/logout', async (req, res, body, params, auth) => {
  await logout(auth.token);
  sendJson(res, 200, { ok: true });
});
route('GET', '/api/auth/me', async (req, res, body, params, auth) => {
  sendJson(res, 200, { user: auth.user });
});

route('GET', '/api/conversations', async (req, res, body, params, auth) => {
  sendJson(res, 200, { conversations: await store.listConversations(auth.user.id) });
});
route('POST', '/api/conversations', async (req, res, body, params, auth) => {
  const conv = await store.createConversation(auth.user.id, { title: body.title, model: body.model });
  sendJson(res, 201, { id: conv.id, title: conv.title, model: conv.model });
});
route('GET', '/api/conversations/:id', async (req, res, body, params, auth) => {
  sendJson(res, 200, { conversation: await ownedConversation(auth.user.id, params.id) });
});
route('PATCH', '/api/conversations/:id', async (req, res, body, params, auth) => {
  await ownedConversation(auth.user.id, params.id);
  await store.updateConversation(auth.user.id, params.id, { title: body.title, model: body.model });
  sendJson(res, 200, { ok: true });
});
route('DELETE', '/api/conversations/:id', async (req, res, body, params, auth) => {
  await ownedConversation(auth.user.id, params.id);
  await store.deleteConversation(auth.user.id, params.id);
  sendJson(res, 200, { ok: true });
});
// Bulk-delete conversations idle longer than { seconds }
route('POST', '/api/conversations/purge', async (req, res, body, params, auth) => {
  const seconds = Number(body.seconds);
  if (!Number.isFinite(seconds) || seconds <= 0) throw httpError(400, 'seconds must be a positive number');
  const capped = Math.min(seconds, 100 * 365 * 86400);
  const cutoff = new Date(Date.now() - capped * 1000).toISOString();
  const deleted = await store.purgeConversations(auth.user.id, cutoff);
  sendJson(res, 200, { deleted, cutoff });
});
route('GET', '/api/conversations/:id/messages', async (req, res, body, params, auth) => {
  await ownedConversation(auth.user.id, params.id);
  sendJson(res, 200, { messages: await store.listMessages(auth.user.id, params.id) });
});

// Chat: POST /api/chat { conversationId?, message } -> SSE agent run
route('POST', '/api/chat', async (req, res, body, params, auth) => {
  let text = String(body.message || '').trim();
  const rawAttachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 10) : [];
  // Oversized messages are saved as a file in uploads/ and referenced as an
  // attachment instead of being rejected.
  if (text.length > 20000) {
    const dir = uploadDir(auth.user.id);
    await fs.promises.mkdir(dir, { recursive: true });
    const fname = `paste-${Date.now()}.txt`;
    await fs.promises.writeFile(path.join(dir, fname), text, 'utf8');
    rawAttachments.unshift({ path: `@uploads/${fname}`, name: fname, mime: 'text/plain', size: Buffer.byteLength(text) });
    text = 'Pesan panjang disimpan sebagai file terlampir.';
  }
  if (!text && !rawAttachments.length) throw httpError(400, 'Message is required');
  if (!rateLimit(`chat:${auth.user.id}`, 60, 60000)) throw httpError(429, 'Rate limit exceeded');

  // Validate attachments and resolve them inside the user's project dir.
  // Text files are referenced by path (agent reads them with tools); images
  // are additionally inlined as vision parts for this turn.
  const projectRoot = await projectDir(auth.user.id);
  const attachLines = [];
  const images = [];
  for (const a of rawAttachments) {
    const rel = String(a?.path || '');
    if (!rel || rel.length > 500 || rel.includes('..') || rel.includes('\\') || rel.startsWith('/')) {
      throw httpError(400, 'Invalid attachment path');
    }
    const abs = rel.startsWith('@uploads/')
      ? path.resolve(uploadDir(auth.user.id), rel.slice('@uploads/'.length))
      : path.resolve(projectRoot, rel);
    const base = rel.startsWith('@uploads/') ? uploadDir(auth.user.id) : projectRoot;
    if (!abs.startsWith(base + path.sep)) throw httpError(400, 'Invalid attachment path');
    const st = await fs.promises.stat(abs).catch(() => null);
    if (!st?.isFile()) throw httpError(400, `Attachment not found: ${rel}`);
    const name = String(a?.name || path.basename(rel)).slice(0, 200);
    const mime = String(a?.mime || 'application/octet-stream').slice(0, 100);
    const attUrl = typeof a?.url === 'string' && /^https?:\/\//.test(a.url) ? a.url.slice(0, 1000) : null;
    const kb = Math.max(1, Math.round(st.size / 1024));
    attachLines.push(`[Lampiran: ${rel} - ${name} (${mime}, ${kb}KB)${attUrl ? ` - ${attUrl}` : ''}]`);
    if (mime.startsWith('image/')) {
      if (attUrl) images.push(attUrl);
      else if (st.size <= 4 * 1024 * 1024) {
        const b64 = (await fs.promises.readFile(abs)).toString('base64');
        images.push(`data:${mime};base64,${b64}`);
      }
    }
  }
  const userText = text + (attachLines.length ? '\n\n' + attachLines.join('\n') : '');

  let convId = body.conversationId ? String(body.conversationId) : null;
  let conv = null;
  if (convId) {
    conv = await ownedConversation(auth.user.id, convId);
  } else {
    conv = await store.createConversation(auth.user.id, { title: (text || rawAttachments.map(a => a?.name).filter(Boolean).join(', ') || 'Lampiran').slice(0, 80) });
    convId = conv.id;
  }
  // Optional per-message model override ("provider:model" or bare model id)
  if (body.model && typeof body.model === 'string' && body.model.length < 80 && body.model !== conv.model) {
    conv = await store.updateConversation(auth.user.id, convId, { model: body.model });
  }
  const model = conv?.model || config.brainxiex.model;

  const ctrl = new AbortController();
  req.on('close', () => ctrl.abort());

  sseStart(res);
  sseSend(res, 'meta', { conversationId: convId });

  let streamedDelta = false;
  try {
    const finalText = await runAgent({
      userId: auth.user.id,
      conversationId: convId,
      userText,
      images,
      model,
      signal: ctrl.signal,
      onEvent: (e) => {
        if (e.type === 'delta') { streamedDelta = true; sseSend(res, 'delta', { text: e.text }); }
        else if (e.type === 'reasoning') sseSend(res, 'reasoning', { text: e.text });
        else if (e.type === 'tool') sseSend(res, 'tool', e);
        else if (e.type === 'file') sseSend(res, 'file', e);
        else if (e.type === 'command') sseSend(res, 'command', e);
        else if (e.type === 'download') sseSend(res, 'download', e);
        else if (e.type === 'context') sseSend(res, 'context', e);
        else if (e.type === 'done') sseSend(res, 'done', { text: e.text });
        else if (e.type === 'error') sseSend(res, 'error', e);
      },
    });
    // Deltas already streamed live; only send the full text as fallback
    // when the provider produced no incremental output.
    if (!streamedDelta) sseSend(res, 'delta', { text: finalText });
    sseSend(res, 'done', { conversationId: convId });
  } catch (err) {
    if (!err.cancelled) sseSend(res, 'error', { error: err.message });
  } finally {
    res.end();
  }
});

// User's own Brainxiex API key (never returned to the client)
route('GET', '/api/auth/apikey-status', async (req, res, body, params, auth) => {
  const profile = await store.getUser(auth.user.id);
  sendJson(res, 200, {
    hasKey: !!profile?.brainxiexApiKey,
    source: profile?.apikeySource || null,
  });
});
route('POST', '/api/auth/apikey', async (req, res, body, params, auth) => {
  const key = String(body.key || '').trim();
  if (key && (key.length < 8 || key.length > 200 || /\s/.test(key))) {
    throw httpError(400, 'Invalid API key format');
  }
  if (key) {
    // /models is public, so validate with a minimal completion instead
    const check = await fetch(`${config.brainxiex.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: config.brainxiex.modelFast,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      }),
      signal: AbortSignal.timeout(30000),
    }).catch(() => null);
    const payload = check ? await check.json().catch(() => ({})) : null;
    if (!check || !check.ok || payload?.error) {
      throw httpError(400, 'Brainxiex rejected this API key');
    }
  }
  await store.setUserApiKey(auth.user.id, key || null, 'manual');
  sendJson(res, 200, { ok: true, hasKey: !!key });
});
route('DELETE', '/api/auth/apikey', async (req, res, body, params, auth) => {
  await store.setUserApiKey(auth.user.id, null);
  sendJson(res, 200, { ok: true });
});

// Skills management (built-ins read-only, user skills CRUD)
route('GET', '/api/skills', async (req, res, body, params, auth) => {
  sendJson(res, 200, { skills: await accessibleSkills(auth.user.id) });
});
route('GET', '/api/skills/:name', async (req, res, body, params, auth) => {
  try {
    sendJson(res, 200, { skill: await getSkill(params.name) });
  } catch (e) {
    const project = await getProjectSkill(auth.user.id, params.name);
    if (!project) throw e;
    sendJson(res, 200, { skill: project });
  }
});
route('POST', '/api/skills', async (req, res, body, params, auth) => {
  sendJson(res, 201, await saveSkill(body));
});
route('PUT', '/api/skills/:name', async (req, res, body, params, auth) => {
  sendJson(res, 200, await saveSkill(body, params.name));
});
route('DELETE', '/api/skills/:name', async (req, res, body, params, auth) => {
  sendJson(res, 200, await deleteSkill(params.name));
});

// Integrations: MCP servers + custom tools + full registry view
route('GET', '/api/integrations', async (req, res, body, params, auth) => {
  const [mcp, customTools] = await Promise.all([listMcpServers(), listCustomTools()]);
  sendJson(res, 200, { mcp, customTools, tools: listTools() });
});
route('POST', '/api/mcp/servers', async (req, res, body, params, auth) => {
  sendJson(res, 201, await addMcpServer(body));
});
route('DELETE', '/api/mcp/servers/:name', async (req, res, body, params, auth) => {
  sendJson(res, 200, await removeMcpServer(params.name));
});
route('POST', '/api/mcp/servers/:name/reconnect', async (req, res, body, params, auth) => {
  sendJson(res, 200, await reconnectMcpServer(params.name));
});
route('POST', '/api/custom-tools', async (req, res, body, params, auth) => {
  sendJson(res, 201, await addCustomTool(body));
});
route('DELETE', '/api/custom-tools/:name', async (req, res, body, params, auth) => {
  sendJson(res, 200, await removeCustomTool(params.name));
});
route('POST', '/api/custom-tools/:name/test', async (req, res, body, params, auth) => {
  sendJson(res, 200, await testCustomTool(params.name));
});

// User settings (persona / custom system prompt, etc.)
route('GET', '/api/settings', async (req, res, body, params, auth) => {
  sendJson(res, 200, {
    settings: await store.getUserSettings(auth.user.id),
    cwd: await projectDir(auth.user.id),
    defaultSystemPrompt: KABAYAN_SYSTEM,
  });
});
route('PUT', '/api/settings', async (req, res, body, params, auth) => {
  const patch = {};
  if (body.customPrompt !== undefined) {
    const p = String(body.customPrompt || '').slice(0, 8000);
    patch.customPrompt = p;
  }
  if (body.projectPath !== undefined) {
    const p = String(body.projectPath || '').trim();
    if (p) {
      const abs = path.resolve(p);
      const st = await fs.promises.stat(abs).catch(() => null);
      if (!st?.isDirectory()) throw httpError(400, 'projectPath must be an existing directory');
      patch.projectPath = abs;
    } else {
      patch.projectPath = null;
    }
  }
  if (body.disabledTools !== undefined) {
    if (!Array.isArray(body.disabledTools)) throw httpError(400, 'disabledTools must be an array');
    patch.disabledTools = [...new Set(body.disabledTools.map(String))].slice(0, 200);
  }
  if (body.maxIterations !== undefined) {
    const n = Number(body.maxIterations);
    if (body.maxIterations === null || body.maxIterations === '' || !Number.isFinite(n) || n <= 0) {
      patch.maxIterations = null; // reset to default
    } else {
      patch.maxIterations = Math.min(Math.floor(n), 100);
    }
  }
  if (body.ssh !== undefined) {
    try {
      patch.ssh = normalizeSsh(body.ssh);
    } catch (e) {
      throw httpError(400, e.message);
    }
  }
  if (body.customProviders !== undefined) {
    if (!Array.isArray(body.customProviders)) throw httpError(400, 'customProviders must be an array');
    const seen = new Set();
    const out = [];
    for (const raw of body.customProviders.slice(0, 10)) {
      const id = String(raw?.id || '').trim().toLowerCase();
      if (!validProviderId(id) || seen.has(id)) continue;
      const baseUrl = String(raw?.baseUrl || '').trim().slice(0, 300);
      if (!/^https?:\/\//i.test(baseUrl)) throw httpError(400, `Provider "${id}" needs a valid http(s) baseUrl`);
      const models = Array.isArray(raw?.models)
        ? raw.models.map(m => String(m).trim()).filter(Boolean).slice(0, 100)
        : [];
      out.push({
        id,
        name: String(raw?.name || id).trim().slice(0, 60) || id,
        baseUrl: baseUrl.replace(/\/+$/, ''),
        apiKey: String(raw?.apiKey || '').trim().slice(0, 300), // optional
        models,
      });
      seen.add(id);
    }
    patch.customProviders = out;
  }
  const prev = await store.getUserSettings(auth.user.id);
  const projectChanged = body.projectPath !== undefined && (prev?.projectPath || null) !== (patch.projectPath ?? prev?.projectPath ?? null);
  const sshChanged = body.ssh !== undefined &&
    JSON.stringify(prev?.ssh || null) !== JSON.stringify(patch.ssh ?? null);
  const settings = await store.updateUserSettings(auth.user.id, patch);
  // Project root changed - existing PTY sessions still sit in the old cwd.
  if (projectChanged || sshChanged) killUserSessions(auth.user.id);
  sendJson(res, 200, { settings });
});

// Server .env editor - the file config.js loads at startup (API keys, PORT,
// feature flags). Changes only take effect after a service restart.
const ENV_FILE = path.join(ROOT, '.env');
route('GET', '/api/env', async (req, res) => {
  const text = await fs.promises.readFile(ENV_FILE, 'utf8').catch(() => null);
  sendJson(res, 200, { path: ENV_FILE, exists: text !== null, text: text ?? '' });
});
route('PUT', '/api/env', async (req, res, body) => {
  if (typeof body.text !== 'string') throw httpError(400, 'text must be a string');
  if (body.text.length > 64 * 1024) throw httpError(400, '.env too large (max 64KB)');
  // Reject NUL bytes; everything else is the user's own config file.
  if (body.text.includes('\0')) throw httpError(400, 'Invalid .env content');
  const tmp = `${ENV_FILE}.tmp-${process.pid}`;
  await fs.promises.writeFile(tmp, body.text, { mode: 0o600 });
  await fs.promises.rename(tmp, ENV_FILE);
  sendJson(res, 200, { ok: true, restartRequired: true });
});

// Storage shortcuts for the project picker - home dir plus mounted volumes
// (SD cards on Android, /media+/mnt on Linux, /Volumes on macOS).
async function storageRoots() {
  const roots = [];
  const seen = new Set();
  const push = async (p, label) => {
    const st = await fs.promises.stat(p).catch(() => null);
    if (!st?.isDirectory()) return;
    const real = await fs.promises.realpath(p).catch(() => p);
    if (seen.has(real)) return;
    seen.add(real);
    roots.push({ path: p, label });
  };
  // On Android "home" is shared storage (sdcard), not the app-private dir.
  const home = process.platform === 'android' ? '/sdcard' : os.homedir();
  await push(home, 'Home');

  // container dirs whose children are mount points / volumes
  const containers = {
    android: ['/storage', '/mnt/media_rw'],
    linux: ['/media', '/mnt', '/run/media'],
    darwin: ['/Volumes'],
  }[process.platform] || [];
  // direct entries (Android shared storage aliases)
  const direct = {
    android: [['/sdcard', 'Home'], ['/storage/emulated/0', 'Internal storage']],
  }[process.platform] || [];

  for (const [p, label] of direct) await push(p, label);
  for (const base of containers) {
    const subs = await fs.promises.readdir(base, { withFileTypes: true }).catch(() => []);
    for (const e of subs) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const p = path.join(base, e.name);
      if (process.platform === 'android') {
        if (e.name === 'emulated') {
          // /storage/emulated/0 is the real internal-storage path
          const users = await fs.promises.readdir(p, { withFileTypes: true }).catch(() => []);
          for (const u of users) {
            if (u.isDirectory() && /^\d+$/.test(u.name)) {
              await push(path.join(p, u.name), 'Internal storage');
            }
          }
        } else if (e.name !== 'self') {
          // physical SD card / adoptable storage mounts as XXXX-XXXX
          await push(p, `SD card ${e.name}`);
        }
      } else {
        await push(p, e.name);
      }
    }
  }
  return roots;
}

// Server filesystem browse (for the project picker - directories only)
route('GET', '/api/fs/browse', async (req, res, body, params, auth, query) => {
  const abs = path.resolve(String(query.path || '/'));
  const st = await fs.promises.stat(abs).catch(() => null);
  if (!st?.isDirectory()) throw httpError(400, 'Not a directory');
  const entries = await fs.promises.readdir(abs, { withFileTypes: true }).catch(() => []);
  const dirs = entries
    .filter(e => e.isDirectory() && !e.name.startsWith('.'))
    .map(e => e.name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 300);
  sendJson(res, 200, {
    path: abs,
    parent: abs === '/' ? null : path.dirname(abs),
    dirs,
    home: process.platform === 'android' ? '/sdcard' : os.homedir(),
    roots: await storageRoots(),
  });
});

// Create a directory (nested paths allowed, e.g. "project/DDOS") inside a
// browsed folder - used by the project picker.
route('POST', '/api/fs/mkdir', async (req, res, body, params, auth) => {
  const parent = path.resolve(String(body.path || ''));
  const rel = String(body.name || '').trim();
  const segments = rel.split('/').filter(Boolean);
  if (!rel || rel.length > 300 || rel.startsWith('/') || rel.includes('\\')
      || segments.some(s => s === '.' || s === '..')) {
    throw httpError(400, 'Invalid folder path');
  }
  const st = await fs.promises.stat(parent).catch(() => null);
  if (!st?.isDirectory()) throw httpError(400, 'Parent is not a directory');
  const target = path.join(parent, ...segments);
  const existing = await fs.promises.stat(target).catch(() => null);
  if (existing) throw httpError(400, existing.isDirectory() ? 'Folder already exists' : 'A file with that name exists');
  try {
    await fs.promises.mkdir(target, { recursive: true });
  } catch (e) {
    throw httpError(400, String(e.message));
  }
  sendJson(res, 200, { ok: true, path: target });
});

// Browse directories on the SSH remote host (project picker's remote mode).
route('GET', '/api/fs/browse-remote', async (req, res, body, params, auth, query) => {
  sendJson(res, 200, await remoteBrowse(auth.user.id, String(query.path || '')));
});

// Download a generated/user file. Supports "@exports/..." and "@uploads/..."
// (always local) plus plain paths inside the local project dir. SSH remote
// project files cannot be downloaded.
const DOWNLOAD_MIME = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv', '.md': 'text/markdown', '.txt': 'text/plain',
  '.html': 'text/html', '.json': 'application/json', '.zip': 'application/zip',
};
route('GET', '/api/files/download', async (req, res, body, params, auth, query) => {
  const rel = String(query.path || '');
  if (!rel || rel.length > 600 || rel.includes('..') || rel.includes('\\') || rel.includes('\0')) {
    throw httpError(400, 'Invalid file path');
  }
  let base = null, abs = null;
  if (rel.startsWith('@exports/')) {
    base = docsExportDir(auth.user.id);
    abs = path.resolve(base, rel.slice('@exports/'.length));
  } else if (rel.startsWith('@uploads/')) {
    base = uploadDir(auth.user.id);
    abs = path.resolve(base, rel.slice('@uploads/'.length));
  } else {
    const proj = await projectDir(auth.user.id);
    // SSH workspaces return a "user@host:/path" label, not an absolute path.
    if (!path.isAbsolute(proj)) throw httpError(400, 'Remote (SSH) files cannot be downloaded');
    base = proj;
    abs = path.resolve(proj, rel);
  }
  if (abs !== base && !abs.startsWith(base + path.sep)) throw httpError(400, 'Invalid file path');
  const st = await fs.promises.stat(abs).catch(() => null);
  if (!st?.isFile()) throw httpError(404, 'File not found');
  if (st.size > 200 * 1024 * 1024) throw httpError(413, 'File too large');
  const name = path.basename(abs);
  res.writeHead(200, {
    'Content-Type': DOWNLOAD_MIME[path.extname(name).toLowerCase()] || 'application/octet-stream',
    'Content-Length': st.size,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(abs).pipe(res);
});

// Memories
route('GET', '/api/memories', async (req, res, body, params, auth) => {
  sendJson(res, 200, { memories: await store.listMemories(auth.user.id) });
});
route('POST', '/api/memories', async (req, res, body, params, auth) => {
  const item = await store.addMemory(auth.user.id, { content: body.content, kind: body.kind });
  if (!item) throw httpError(400, 'content required');
  sendJson(res, 201, { id: item.id });
});
route('DELETE', '/api/memories/:id', async (req, res, body, params, auth) => {
  await store.deleteMemory(auth.user.id, params.id);
  sendJson(res, 200, { ok: true });
});

route('GET', '/api/tools', async (req, res, body, params, auth) => {
  sendJson(res, 200, { tools: listTools(), skills: await accessibleSkills(auth.user.id), providers: await listProviders(auth.user.id) });
});
route('GET', '/api/models', async (req, res, body, params, auth) => {
  // Brainxiex models (public endpoint) + configured alternates
  let models = [];
  try {
    const r = await fetch(`${config.brainxiex.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${config.brainxiex.apiKey}` },
      signal: AbortSignal.timeout(10000),
    });
    const d = await r.json();
    models = (d.data || []).map(m => ({ id: `brainxiex:${m.id}`, name: m.name || m.id, provider: 'brainxiex' }));
  } catch {}
  if (process.env.OPENAI_API_KEY) {
    models.push({ id: `openai:${process.env.OPENAI_MODEL || 'gpt-4o-mini'}`, name: process.env.OPENAI_MODEL || 'gpt-4o-mini', provider: 'openai' });
  }
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    const { listModels: googleModels } = await import('./providers/google.js');
    for (const m of await googleModels()) {
      models.push({ id: `google:${m}`, name: m, provider: 'google' });
    }
  }
  // User-defined custom providers (settings.customProviders)
  for (const p of await getCustomProviders(auth.user.id)) {
    let ids = Array.isArray(p.models) ? p.models.filter(Boolean) : [];
    if (!ids.length) ids = await createCompat({ baseUrl: p.baseUrl, apiKey: p.apiKey || '', defaultModel: '' }).listModels();
    for (const mid of ids.slice(0, 60)) {
      models.push({ id: `custom:${p.id}:${mid}`, name: `${mid} · ${p.name || p.id}`, provider: p.name || p.id });
    }
  }
  sendJson(res, 200, { models, default: config.brainxiex.model });
});
// Test a custom OpenAI-compatible provider endpoint before saving it.
route('POST', '/api/providers/test', async (req, res, body, params, auth) => {
  const baseUrl = String(body.baseUrl || '').trim();
  if (!/^https?:\/\//i.test(baseUrl)) throw httpError(400, 'baseUrl must start with http:// or https://');
  const apiKey = String(body.apiKey || '').trim().slice(0, 300);
  const models = await createCompat({ baseUrl, apiKey, defaultModel: '' }).listModels();
  sendJson(res, 200, { models });
});

route('GET', '/api/usage', async (req, res, body, params, auth) => {
  const usage = await store.getUsage(auth.user.id);
  // Live remaining-limit check via brainxiex ceklimit (same as get_usage tool)
  const apiKey = (await store.getUserApiKey(auth.user.id)) || config.brainxiex.apiKey;
  if (apiKey) {
    try {
      const origin = new URL(config.brainxiex.baseUrl).origin;
      const r = await fetch(`${origin}/api/ceklimit?apikey=${encodeURIComponent(apiKey)}`, {
        signal: AbortSignal.timeout(8000),
      });
      const d = await r.json().catch(() => ({}));
      if (d?.status === 200 && d.limit !== undefined) {
        usage.limit = { remaining: d.limit, checkedAt: new Date().toISOString() };
      }
    } catch { /* best-effort */ }
  }
  sendJson(res, 200, { usage });
});
route('GET', '/api/health', async (req, res) => {
  sendJson(res, 200, { ok: true, service: 'kabayan', time: new Date().toISOString() });
});

// Connectivity diagnostic - verifies the server can reach the outside world.
// Used by the Android app's log viewer to debug "fetch failed" reports.
route('GET', '/api/diag', async (req, res) => {
  const out = { platform: process.platform, arch: process.arch, node: process.version, checks: {} };
  const probe = async (name, url) => {
    const t0 = Date.now();
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'manual' });
      out.checks[name] = { ok: true, status: r.status, ms: Date.now() - t0 };
    } catch (e) {
      out.checks[name] = { ok: false, error: `${e.name}: ${e.message}`, cause: e.cause ? String(e.cause).slice(0, 200) : undefined, ms: Date.now() - t0 };
    }
  };
  await probe('brainxiex', `${config.brainxiex.oauthBase}/api/health`);
  await probe('internet', 'https://example.com/');
  sendJson(res, 200, out);
});

// Interactive terminal (PTY via `script`, SSE output + POST input)
route('POST', '/api/terminal', async (req, res, body, params, auth) => {
  if (!rateLimit(`term:${auth.user.id}`, 20, 600000)) throw httpError(429, 'Too many terminal sessions');
  sendJson(res, 201, await createSession(auth.user.id));
});
route('GET', '/api/terminal/:id/stream', async (req, res, body, params, auth) => {
  attach(auth.user.id, params.id, res);
  sseStart(res);
  const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch { clearInterval(ka); } }, 15000);
  ka.unref();
  res.on('close', () => clearInterval(ka));
});
route('POST', '/api/terminal/:id/input', async (req, res, body, params, auth) => {
  sendJson(res, 200, sendInput(auth.user.id, params.id, body.data));
});
route('DELETE', '/api/terminal/:id', async (req, res, body, params, auth) => {
  sendJson(res, 200, killSession(auth.user.id, params.id));
});

// Agent profiles (multi-agent orchestration)
route('GET', '/api/agents', async (req, res, body, params, auth) => {
  sendJson(res, 200, { agents: await store.listAgents(auth.user.id) });
});
route('POST', '/api/agents', async (req, res, body, params, auth) => {
  try {
    const agent = await store.saveAgentProfile(auth.user.id, body.agent || body);
    sendJson(res, 201, { agent });
  } catch (e) { throw httpError(400, e.message); }
});
route('PUT', '/api/agents/:id', async (req, res, body, params, auth) => {
  try {
    const agent = await store.saveAgentProfile(auth.user.id, { ...(body.agent || body), id: params.id });
    sendJson(res, 200, { agent });
  } catch (e) { throw httpError(400, e.message); }
});
route('DELETE', '/api/agents/:id', async (req, res, body, params, auth) => {
  await store.deleteAgentProfile(auth.user.id, params.id);
  sendJson(res, 200, { ok: true });
});

// Scheduled background tasks (agent runs on cron/interval/once schedules)
route('GET', '/api/tasks', async (req, res, body, params, auth) => {
  const tasks = await apiListTasks(auth.user.id);
  sendJson(res, 200, { tasks: tasks.map(t => ({ ...t, schedule_desc: describeSchedule(t.schedule) })) });
});
route('POST', '/api/tasks', async (req, res, body, params, auth) => {
  try {
    const task = await apiCreateTask(auth.user.id, body);
    sendJson(res, 201, { task: { ...task, schedule_desc: describeSchedule(task.schedule) } });
  } catch (e) { throw httpError(400, e.message); }
});
route('PATCH', '/api/tasks/:id', async (req, res, body, params, auth) => {
  try {
    const task = await apiUpdateTask(auth.user.id, params.id, body);
    if (!task) throw httpError(404, 'Task not found');
    sendJson(res, 200, { task: { ...task, schedule_desc: describeSchedule(task.schedule) } });
  } catch (e) { if (e.status) throw e; throw httpError(400, e.message); }
});
route('DELETE', '/api/tasks/:id', async (req, res, body, params, auth) => {
  const ok = await apiDeleteTask(auth.user.id, params.id);
  if (!ok) throw httpError(404, 'Task not found');
  sendJson(res, 200, { ok: true });
});
route('POST', '/api/tasks/:id/run', async (req, res, body, params, auth) => {
  if (!rateLimit(`taskrun:${auth.user.id}`, 10, 60000)) throw httpError(429, 'Too many manual runs');
  const r = await apiRunTaskNow(auth.user.id, params.id);
  if (!r) throw httpError(404, 'Task not found');
  sendJson(res, 200, r);
});

// --- static client ---
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
function serveStatic(req, res, pathname) {
  let fp = path.join(CLIENT_DIST, pathname === '/' ? 'index.html' : pathname);
  if (!fp.startsWith(CLIENT_DIST)) { res.writeHead(403); return res.end(); }
  if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) fp = path.join(CLIENT_DIST, 'index.html');
  if (!fs.existsSync(fp)) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
}

// --- server ---
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  try {
    if (pathname.startsWith('/api/')) {
      // File uploads use a raw binary body (larger than the JSON limit).
      if (pathname === '/api/upload' && req.method === 'POST') {
        const upAuth = await requireUser(req);
        await handleUpload(req, res, upAuth.user.id);
        return;
      }
      for (const r of routes) {
        const m = pathname.match(r.rx);
        if (m && r.method === req.method) {
          const params = {};
          r.keys.forEach((k, i) => params[k] = m[i + 1]);
          const body = ['GET', 'HEAD'].includes(req.method) ? {} : await readBody(req);
          const publicPaths = ['/api/health', '/api/diag', '/api/auth/register', '/api/auth/login', '/api/auth/oauth-status', '/api/auth/brainxiex/', '/api/auth/device/'];
          const needsAuth = !publicPaths.some(p => pathname === p || pathname.startsWith(p));
          const auth = needsAuth ? await requireUser(req) : null;
          await r.handler(req, res, body, params, auth, Object.fromEntries(url.searchParams));
          return;
        }
      }
      return sendJson(res, 404, { error: 'Not found' });
    }
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
    sendJson(res, 405, { error: 'Method not allowed' });
  } catch (err) {
    if (!res.headersSent) sendJson(res, err.status || 500, { error: err.message || 'Internal error' });
    else res.end();
  }
});

await store.ensureDir(store.STORAGE_ROOT);
await loadSkills();
registerSkillTools();
await initCustomTools();
initMcp().catch(e => console.error('[mcp] init failed:', e.message));
initTasks();
server.listen(config.port, () => {
  console.log(`KABAYAN server listening on http://localhost:${config.port}`);
  console.log(`Storage: ${store.STORAGE_ROOT}`);
});
