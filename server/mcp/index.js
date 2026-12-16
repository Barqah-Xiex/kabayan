import path from 'node:path';
import { spawn } from 'node:child_process';
import * as store from '../storage/service.js';
import { registerTool, removeTool, listTools } from '../tools/registry.js';
import { httpError } from '../auth.js';

// Minimal MCP (Model Context Protocol) client.
// Transports:
//   - Streamable HTTP (srv.url)
//   - stdio (srv.command + args/env/cwd) - newline-delimited JSON-RPC
// Servers come from two sources:
//   - env MCP_SERVERS (JSON array) - read-only, cannot be removed via API
//   - storage/system/mcp.json {servers:[...]} - managed via API
// Each remote tool is registered as `mcp_<server>_<tool>`.

const PROTOCOL_VERSION = '2025-03-26';
const sessions = new Map();   // server name -> http session or stdio session
const serverTools = new Map(); // server name -> [registered tool names]
const status = new Map();     // server name -> {state, tools, error, managed}

function serverConfigFile() {
  return path.join(store.STORAGE_ROOT, 'system', 'mcp.json');
}

async function fileServers() {
  const data = await store.readJSON(serverConfigFile(), { servers: [] });
  return data.servers || [];
}

async function envServers() {
  if (!process.env.MCP_SERVERS) return [];
  try { return JSON.parse(process.env.MCP_SERVERS); } catch { return []; }
}

async function allServers() {
  const env = await envServers();
  const file = await fileServers();
  const managed = new Set(file.map(s => s.name));
  return [
    ...env.map(s => ({ ...s, managed: 'env' })),
    ...file.map(s => ({ ...s, managed: 'file' })),
  ].filter(s => s?.name && (s?.url || s?.command));
}

// ---------- Streamable HTTP ----------

async function rpcPost(srv, method, params, { sessionId, notify = false } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(srv.headers || {}),
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const body = notify
    ? { jsonrpc: '2.0', method, params }
    : { jsonrpc: '2.0', id: Math.floor(Math.random() * 1e9), method, params };

  const res = await fetch(srv.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const sid = res.headers.get('mcp-session-id');
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}`);

  const ct = res.headers.get('content-type') || '';
  let payload = null;
  if (ct.includes('text/event-stream')) {
    const text = await res.text();
    for (const line of text.split('\n')) {
      if (line.startsWith('data:')) {
        try { payload = JSON.parse(line.slice(5).trim()); } catch {}
      }
    }
  } else {
    payload = await res.json().catch(() => null);
  }
  return { payload, sessionId: sid };
}

// ---------- stdio ----------

function failPending(sess, err) {
  for (const p of sess.pending.values()) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  sess.pending.clear();
}

function stdioWrite(sess, msg) {
  sess.proc.stdin.write(`${JSON.stringify(msg)}\n`);
}

function stdioRequest(sess, method, params, { notify = false, timeoutMs = 60000 } = {}) {
  if (notify) {
    try { stdioWrite(sess, { jsonrpc: '2.0', method, params }); } catch {}
    return Promise.resolve(null);
  }
  if (sess.closed || sess.proc.killed || sess.proc.exitCode !== null) {
    return Promise.reject(new Error(`MCP stdio server ${sess.name} is not running`));
  }
  return new Promise((resolve, reject) => {
    const id = ++sess.nextId;
    const timer = setTimeout(() => {
      sess.pending.delete(id);
      reject(new Error('MCP stdio request timed out'));
    }, timeoutMs);
    sess.pending.set(id, { resolve, reject, timer });
    try {
      stdioWrite(sess, { jsonrpc: '2.0', id, method, params });
    } catch (e) {
      clearTimeout(timer);
      sess.pending.delete(id);
      reject(e);
    }
  });
}

function handleStdioLine(sess, line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && sess.pending.has(msg.id)) {
    const p = sess.pending.get(msg.id);
    sess.pending.delete(msg.id);
    clearTimeout(p.timer);
    p.resolve(msg);
    return;
  }
  // Server-initiated request: we only act as a client for tools.
  if (msg.method && msg.id !== undefined) {
    try { stdioWrite(sess, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not supported by KABAYAN MCP client' } }); } catch {}
  }
}

function spawnStdio(srv) {
  const sess = {
    name: srv.name,
    managed: srv.managed,
    proc: spawn(String(srv.command), Array.isArray(srv.args) ? srv.args.map(String) : [], {
      cwd: srv.cwd || undefined,
      env: { ...process.env, ...(srv.env && typeof srv.env === 'object' ? srv.env : {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
    pending: new Map(),
    nextId: 0,
    buf: '',
    stderr: '',
    closed: false,
  };
  sess.proc.stdout.on('data', (d) => {
    sess.buf += d.toString('utf8');
    let i;
    while ((i = sess.buf.indexOf('\n')) >= 0) {
      const line = sess.buf.slice(0, i).trim();
      sess.buf = sess.buf.slice(i + 1);
      if (line) handleStdioLine(sess, line);
    }
  });
  sess.proc.stderr.on('data', (d) => {
    sess.stderr = (sess.stderr + d.toString('utf8')).slice(-4000);
  });
  const onDead = (err) => {
    if (sess.closed) return;
    sess.closed = true;
    failPending(sess, err);
    if (sessions.get(sess.name) === sess) {
      sessions.delete(sess.name);
      unregisterServerTools(sess.name);
      status.set(sess.name, { state: 'failed', tools: 0, error: err.message, managed: sess.managed });
    }
  };
  sess.proc.on('error', (e) => onDead(e));
  sess.proc.on('exit', (code) => {
    if (sess.closed) return;
    const tail = sess.stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 500);
    onDead(new Error(`MCP stdio exited ${code}${tail ? `: ${tail}` : ''}`));
  });
  return sess;
}

function closeSession(name) {
  const s = sessions.get(name);
  if (!s) return;
  if (s.proc) {
    s.closed = true;
    failPending(s, new Error('MCP server closed'));
    try { s.proc.kill(); } catch {}
  }
  sessions.delete(name);
}

// ---------- shared ----------

function resultText(payload) {
  const content = payload?.result?.content;
  if (Array.isArray(content)) {
    return content.map(c => c.text ?? JSON.stringify(c)).join('\n');
  }
  if (payload?.result?.structuredContent) return JSON.stringify(payload.result.structuredContent);
  if (payload?.error) throw new Error(`MCP error: ${payload.error.message || JSON.stringify(payload.error)}`);
  return JSON.stringify(payload?.result ?? payload ?? {});
}

const sanitize = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);

function unregisterServerTools(name) {
  for (const t of serverTools.get(name) || []) removeTool(t);
  serverTools.delete(name);
}

async function callTool(serverName, toolName, args) {
  const sess = sessions.get(serverName);
  if (!sess) throw new Error(`MCP server ${serverName} not connected`);
  if (sess.proc) {
    const r = await stdioRequest(sess, 'tools/call', { name: toolName, arguments: args }, { timeoutMs: 120000 });
    return resultText(r);
  }
  const r = await rpcPost(sess, 'tools/call', { name: toolName, arguments: args }, { sessionId: sess.sessionId });
  return resultText(r.payload);
}

async function connect(srv) {
  closeSession(srv.name);
  unregisterServerTools(srv.name);
  status.set(srv.name, { state: 'connecting', tools: 0, error: null, managed: srv.managed });
  try {
    let tools = [];
    if (srv.command) {
      const sess = spawnStdio(srv);
      sessions.set(srv.name, sess);
      const init = await stdioRequest(sess, 'initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'kabayan', version: '0.2.0' },
      });
      if (init?.error) throw new Error(`MCP init error: ${init.error.message || JSON.stringify(init.error)}`);
      await stdioRequest(sess, 'notifications/initialized', {}, { notify: true }).catch(() => {});
      const list = await stdioRequest(sess, 'tools/list', {});
      if (list?.error) throw new Error(`MCP tools/list error: ${list.error.message || JSON.stringify(list.error)}`);
      tools = list?.result?.tools || [];
    } else {
      const init = await rpcPost(srv, 'initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'kabayan', version: '0.2.0' },
      });
      if (init.payload?.error) throw new Error(`MCP init error: ${init.payload.error.message}`);
      const sessionId = init.sessionId || init.payload?.result?.sessionId || null;
      sessions.set(srv.name, { ...srv, sessionId });
      await rpcPost(srv, 'notifications/initialized', {}, { sessionId, notify: true }).catch(() => {});
      const list = await rpcPost(srv, 'tools/list', {}, { sessionId });
      tools = list.payload?.result?.tools || [];
    }

    const names = [];
    for (const t of tools) {
      const name = `mcp_${sanitize(srv.name)}_${sanitize(t.name)}`;
      if (listTools().some(x => x.name === name)) continue;
      registerTool({
        name,
        description: `[MCP:${srv.name}] ${t.description || t.name}`.slice(0, 500),
        permission: 'network',
        source: 'mcp',
        timeoutMs: 60000,
        parameters: t.inputSchema || { type: 'object', properties: {} },
        handler: async (args) => callTool(srv.name, t.name, args || {}),
      });
      names.push(name);
    }
    serverTools.set(srv.name, names);
    status.set(srv.name, { state: 'connected', tools: names.length, error: null, managed: srv.managed });
    return names.length;
  } catch (e) {
    closeSession(srv.name);
    unregisterServerTools(srv.name);
    status.set(srv.name, { state: 'failed', tools: 0, error: e.message, managed: srv.managed });
    throw e;
  }
}

export async function initMcp() {
  for (const srv of await allServers()) {
    try {
      const n = await connect(srv);
      console.log(`[mcp] ${srv.name}: ${n} tools registered`);
    } catch (e) {
      console.error(`[mcp] ${srv.name}: connect failed - ${e.message}`);
    }
  }
}

// ---------- management API ----------

export async function listMcpServers() {
  const servers = await allServers();
  return servers.map(s => ({
    name: s.name,
    transport: s.command ? 'stdio' : 'http',
    url: s.url,
    command: s.command,
    args: Array.isArray(s.args) ? s.args : [],
    cwd: s.cwd,
    managed: s.managed,
    ...(status.get(s.name) || { state: 'unknown', tools: 0, error: null }),
  }));
}

function cleanEnv(env) {
  const out = {};
  if (env && typeof env === 'object') {
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === 'string' && k.length < 100 && v.length < 4000) out[k] = v;
    }
  }
  return out;
}

function cleanArgs(args) {
  if (Array.isArray(args)) return args.filter(a => typeof a === 'string' || typeof a === 'number').map(String).slice(0, 50);
  if (typeof args === 'string') return args.trim().split(/\s+/).filter(Boolean).slice(0, 50);
  return [];
}

export async function addMcpServer(body = {}) {
  const { name, url, headers, command, args, env, cwd } = body;
  const cleanName = String(name || '').trim();
  if (!/^[a-zA-Z0-9_-]{1,40}$/.test(cleanName)) throw httpError(400, 'name: letters, digits, _ and - only (max 40)');
  const servers = await fileServers();
  if (servers.some(s => s.name === cleanName) || (await envServers()).some(s => s.name === cleanName)) {
    throw httpError(409, `Server "${cleanName}" already exists`);
  }

  let srv;
  if (command) {
    const cmd = String(command).trim();
    if (!cmd || cmd.length > 500) throw httpError(400, 'command is required (max 500 chars)');
    srv = {
      name: cleanName,
      transport: 'stdio',
      command: cmd,
      args: cleanArgs(args),
      env: cleanEnv(env),
      ...(cwd ? { cwd: String(cwd).slice(0, 1000) } : {}),
    };
  } else {
    const u = String(url || '').trim();
    try { const p = new URL(u); if (!['http:', 'https:'].includes(p.protocol)) throw 0; }
    catch { throw httpError(400, 'url must be a valid http(s) URL'); }
    const cleanHeaders = {};
    if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) {
        if (typeof v === 'string' && k.length < 100 && v.length < 2000) cleanHeaders[k] = v;
      }
    }
    srv = { name: cleanName, transport: 'http', url: u, headers: cleanHeaders };
  }

  servers.push(srv);
  await store.writeJSON(serverConfigFile(), { servers });
  try {
    const n = await connect({ ...srv, managed: 'file' });
    return { name: cleanName, tools: n };
  } catch (e) {
    // Server is saved; it will show as "failed" and can be reconnected later.
    return { name: cleanName, tools: 0, error: e.message };
  }
}

export async function removeMcpServer(name) {
  const servers = await fileServers();
  const idx = servers.findIndex(s => s.name === name);
  if (idx < 0) throw httpError(404, 'Server not found (env-configured servers cannot be removed)');
  servers.splice(idx, 1);
  await store.writeJSON(serverConfigFile(), { servers });
  closeSession(name);
  unregisterServerTools(name);
  status.delete(name);
  return { ok: true };
}

export async function reconnectMcpServer(name) {
  const srv = (await allServers()).find(s => s.name === name);
  if (!srv) throw httpError(404, 'Server not found');
  const n = await connect(srv);
  return { name, tools: n };
}
