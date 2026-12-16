import path from 'node:path';
import * as store from '../storage/service.js';
import { registerTool, removeTool, listTools } from './registry.js';
import { httpError } from '../auth.js';

// Custom tools - user-defined HTTP tools. Each tool calls a configured URL
// with the model's arguments (JSON body for POST/PUT/PATCH, query for GET).
// Persisted in storage/system/custom-tools.json, registered at startup.

const FILE = () => path.join(store.STORAGE_ROOT, 'system', 'custom-tools.json');
const NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{1,40}$/;

async function loadAll() {
  const data = await store.readJSON(FILE(), { tools: [] });
  return data.tools || [];
}

async function saveAll(tools) {
  await store.writeJSON(FILE(), { tools });
}

function makeHandler(def) {
  return async (args, { signal }) => {
    const u = new URL(def.url);
    const method = (def.method || 'POST').toUpperCase();
    const headers = { 'Content-Type': 'application/json', ...(def.headers || {}) };
    let target = u;
    let body;
    if (method === 'GET' || method === 'DELETE') {
      for (const [k, v] of Object.entries(args || {})) {
        if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
      }
      target = u;
    } else {
      body = JSON.stringify(args || {});
    }
    const res = await fetch(target, {
      method,
      headers,
      body,
      signal: signal || AbortSignal.timeout(30000),
    });
    const text = await res.text();
    return {
      status: res.status,
      ok: res.ok,
      content: text.slice(0, 20_000),
    };
  };
}

function register(def) {
  if (listTools().some(t => t.name === def.name)) return false;
  registerTool({
    name: def.name,
    description: `[custom] ${def.description || def.name}`.slice(0, 500),
    permission: 'network',
    source: 'custom',
    timeoutMs: 45000,
    parameters: def.parameters || { type: 'object' },
    handler: makeHandler(def),
  });
  return true;
}

export async function initCustomTools() {
  for (const def of await loadAll()) {
    try { register(def); } catch {}
  }
}

export async function listCustomTools() {
  return loadAll();
}

export async function addCustomTool({ name, description, url, method, headers, parameters }) {
  name = String(name || '').trim();
  url = String(url || '').trim();
  if (!NAME_RE.test(name)) throw httpError(400, 'name: start with a letter, then letters/digits/_/- (max 42)');
  try { const u = new URL(url); if (!['http:', 'https:'].includes(u.protocol)) throw 0; }
  catch { throw httpError(400, 'url must be a valid http(s) URL'); }
  const m = String(method || 'POST').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(m)) throw httpError(400, 'invalid method');
  if (listTools().some(t => t.name === name)) throw httpError(409, `Tool "${name}" already exists`);

  const cleanHeaders = {};
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v === 'string' && k.length < 100 && v.length < 2000) cleanHeaders[k] = v;
    }
  }
  let params = null;
  if (parameters !== undefined) {
    if (typeof parameters !== 'string' || parameters.length > 4000) throw httpError(400, 'parameters must be a JSON schema string');
    try { params = JSON.parse(parameters); } catch { throw httpError(400, 'parameters is not valid JSON'); }
    if (!params || params.type !== 'object') throw httpError(400, 'parameters must be a JSON schema object');
  }

  const def = {
    name,
    description: String(description || '').slice(0, 500),
    url, method: m, headers: cleanHeaders,
    parameters: params || undefined,
    createdAt: new Date().toISOString(),
  };
  const tools = await loadAll();
  tools.push(def);
  await saveAll(tools);
  register(def);
  return def;
}

export async function removeCustomTool(name) {
  const tools = await loadAll();
  const idx = tools.findIndex(t => t.name === name);
  if (idx < 0) throw httpError(404, 'Custom tool not found');
  tools.splice(idx, 1);
  await saveAll(tools);
  removeTool(name);
  return { ok: true };
}

export async function testCustomTool(name) {
  const tools = await loadAll();
  const def = tools.find(t => t.name === name);
  if (!def) throw httpError(404, 'Custom tool not found');
  const u = new URL(def.url);
  const res = await fetch(u, {
    method: def.method === 'GET' || def.method === 'DELETE' ? def.method : 'GET',
    headers: def.headers || {},
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, sample: text.slice(0, 2000) };
}
