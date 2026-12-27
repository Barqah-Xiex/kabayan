import { registerTool, listTools, executeTool } from './registry.js';
import * as store from '../storage/service.js';
import { config } from '../config.js';

// Brainxiex-hosted helper APIs (googleAI + Google search) use the caller's
// Brainxiex apikey, same as chat completions.
async function brainxiexApiKey(userId) {
  return (await store.getUserApiKey(userId)) || config.brainxiex.apiKey;
}

const BX_ORIGIN = new URL(config.brainxiex.baseUrl).origin;

// --- current_time ---
registerTool({
  name: 'current_time',
  description: 'Get the current date and time (UTC and local server time).',
  parameters: { type: 'object', properties: {} },
  handler: async () => ({
    utc: new Date().toISOString(),
    unix: Math.floor(Date.now() / 1000),
  }),
});

// --- calculator: safe arithmetic, no eval ---
function tokenize(expr) {
  const tokens = [];
  const re = /\s*(\d+\.?\d*|\.\d+|\+|-|\*|\/|%|\^|\(|\)|[a-zA-Z]+)/y;
  let i = 0;
  while (i < expr.length) {
    re.lastIndex = i;
    const m = re.exec(expr);
    if (!m) throw new Error('Invalid expression');
    tokens.push(m[1]);
    i = re.lastIndex;
  }
  return tokens;
}

function parseExpr(tokens, pos, minPrec = 0) {
  let left = parseUnary(tokens, pos);
  const prec = { '+': 1, '-': 1, '*': 2, '/': 2, '%': 2, '^': 4 };
  while (pos.i < tokens.length && prec[tokens[pos.i]] !== undefined && prec[tokens[pos.i]] >= minPrec) {
    const op = tokens[pos.i++];
    const right = parseExpr(tokens, pos, prec[op] + (op === '^' ? 0 : 1));
    left = { value: applyOp(op, left.value, right.value), pos: right.pos };
  }
  return left;
}

function applyOp(op, a, b) {
  switch (op) {
    case '+': return a + b;
    case '-': return a - b;
    case '*': return a * b;
    case '/': if (b === 0) throw new Error('Division by zero'); return a / b;
    case '%': return a % b;
    case '^': return Math.pow(a, b);
  }
  throw new Error(`Unknown operator ${op}`);
}

function parseUnary(tokens, pos) {
  if (tokens[pos.i] === '-') { pos.i++; const v = parseUnary(tokens, pos); return { value: -v.value, pos }; }
  if (tokens[pos.i] === '+') { pos.i++; return parseUnary(tokens, pos); }
  if (tokens[pos.i] === '(') {
    pos.i++;
    const v = parseExpr(tokens, pos);
    if (tokens[pos.i] !== ')') throw new Error('Missing closing parenthesis');
    pos.i++;
    return v;
  }
  const t = tokens[pos.i++];
  if (/^\d/.test(t)) return { value: Number(t), pos };
  throw new Error(`Unexpected token: ${t}`);
}

registerTool({
  name: 'calculator',
  description: 'Evaluate a basic arithmetic expression (+ - * / % ^ parentheses).',
  parameters: {
    type: 'object',
    properties: {
      expression: { type: 'string', required: true, maxLength: 500 },
    },
  },
  handler: async ({ expression }) => {
    const tokens = tokenize(expression);
    const pos = { i: 0 };
    const result = parseExpr(tokens, pos);
    if (pos.i !== tokens.length) throw new Error('Unexpected trailing input');
    return { expression, result: result.value };
  },
});

// --- fetch_url: read a public web page (text extraction, size-limited) ---
registerTool({
  name: 'fetch_url',
  description: 'Fetch a public http(s) URL and return its readable text content (max ~20KB).',
  permission: 'network',
  timeoutMs: 20000,
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', required: true, maxLength: 2000 },
    },
  },
  handler: async ({ url }, { signal }) => {
    const u = new URL(url);
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http/https URLs allowed');
    const res = await fetch(u, {
      signal,
      redirect: 'follow',
      headers: { 'User-Agent': 'KABAYAN/0.1 (+https://brainxiex.com)' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ct = res.headers.get('content-type') || '';
    let text;
    if (ct.includes('json')) {
      text = JSON.stringify(await res.json());
    } else {
      const html = (await res.text()).slice(0, 500_000);
      text = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ')
        .trim();
    }
    return { url: u.href, status: res.status, content: text.slice(0, 20_000) };
  },
});

// --- memory tools (scoped to user via ctx.userId) ---
registerTool({
  name: 'remember',
  description: 'Save a fact or preference about the user to long-term memory. Call PROACTIVELY as soon as the user shares stable facts about themselves (name, preferences, habits, job, location, tools) - do not wait until asked. Use kind "preference" for likes/dislikes, "fact" for identity/work, "note" otherwise.',
  parameters: {
    type: 'object',
    properties: {
      content: { type: 'string', required: true, maxLength: 1000 },
      kind: { type: 'string' },
    },
  },
  handler: async ({ content, kind }, { userId }) => {
    const item = await store.addMemory(userId, { content, kind });
    return item ? { saved: true, id: item.id } : { saved: false };
  },
});

registerTool({
  name: 'forget_memory',
  description: 'Delete a stored memory by its numeric id.',
  permission: 'sensitive',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string', required: true, maxLength: 64 } },
  },
  handler: async ({ id }, { userId }) => {
    await store.deleteMemory(userId, id);
    return { deleted: true };
  },
});

// --- web_search: DuckDuckGo HTML (no API key required) ---
registerTool({
  name: 'web_search',
  description: 'Search the web via DuckDuckGo. Returns titles, URLs, and snippets. Follow up with fetch_url to read pages.',
  permission: 'network',
  timeoutMs: 20000,
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', required: true, maxLength: 500 },
    },
  },
  handler: async ({ query }, { signal }) => {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await fetch(url, {
      signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    if (!res.ok) throw new Error(`Search HTTP ${res.status}`);
    const html = await res.text();
    const results = [];
    const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
    let m;
    while ((m = re.exec(html)) && results.length < 8) {
      const href = m[1].replace(/&amp;/g, '&');
      const title = m[2].replace(/<[^>]+>/g, '').trim();
      // DDG wraps URLs in redirect links; extract uddg param if present
      let finalUrl = href;
      const um = href.match(/uddg=([^&]+)/);
      if (um) finalUrl = decodeURIComponent(um[1]);
      results.push({ title, url: finalUrl });
    }
    if (!results.length) {
      const re2 = /<a[^>]+class="result-link"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
      while ((m = re2.exec(html)) && results.length < 8) {
        results.push({ title: m[2].replace(/<[^>]+>/g, '').trim(), url: m[1] });
      }
    }
    return { query, results };
  },
});

// Shared Brainxiex helpers so composed tools (deep_research) can reuse them.
async function bxGoogleSearch(apikey, query, signal) {
  const res = await fetch(`${BX_ORIGIN}/api/tools/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apikey, query }),
    signal,
  });
  if (!res.ok) throw new Error(`Google search HTTP ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data?.Barqah) ? data.Barqah : [];
  return list.slice(0, 8).map(r => ({
    title: String(r.title || ''),
    url: String(r.link || ''),
    snippet: String(r.snippet || ''),
  })).filter(r => r.url);
}

async function bxGoogleAI(apikey, prompt, signal) {
  const res = await fetch(`${config.brainxiex.baseUrl}/googleAI`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apikey, prompt, onlyText: true }),
    signal,
  });
  if (!res.ok) throw new Error(`Google AI HTTP ${res.status}`);
  const raw = await res.text();
  if (raw.trimStart().startsWith('{')) {
    try {
      const j = JSON.parse(raw);
      if (j?.error) throw new Error(`Google AI upstream: ${String(j.error).slice(0, 200)}`);
    } catch (e) {
      if (e.message.startsWith('Google AI upstream')) throw e;
    }
  }
  // Response is scraped Gemini UI text: strip header/footer chrome.
  let text = raw;
  const cut = text.indexOf('AI dapat membuat kesalahan');
  if (cut > 0) text = text.slice(0, cut);
  return text
    .split('\n')
    .filter(l => !l.trim().startsWith('###') && !l.includes('Disalin') && !l.includes('Bagikan') && !l.includes('Respons baik'))
    .join('\n')
    .replace(/\\\[Awal sorotan\\\]|\\\[Akhir sorotan\\\]/g, '')
    .replace(/\[Awal sorotan\]|\[Akhir sorotan\]/g, '')
    .replace(/\\\[/g, '[').replace(/\\\]/g, ']')
    .replace(/\n{3,}/g, '\n\n')
    .trim() || raw.slice(0, 5_000);
}

// --- google_search: real Google results via Brainxiex /api/tools/google ---
registerTool({
  name: 'google_search',
  description: 'Search Google for current information. Returns titles, links, and snippets. Better than web_search for news, prices, and recent facts. Follow up with fetch_url to read pages.',
  permission: 'network',
  timeoutMs: 30000,
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', required: true, maxLength: 500 },
    },
  },
  handler: async ({ query }, { userId, signal }) => {
    const apikey = await brainxiexApiKey(userId);
    if (!apikey) throw new Error('No Brainxiex API key configured');
    return { query, results: await bxGoogleSearch(apikey, query, signal) };
  },
});

// --- google: ask Google AI (Gemini) via Brainxiex /api/ai/googleAI ---
const google = {
  description: 'Ask Google AI (Gemini) a question and get a direct answer. Good for explanations, translations, and general knowledge. For factual lookups prefer google_search.',
  permission: 'network',
  timeoutMs: 45000,
  parameters: {
    type: 'object',
    properties: {
      prompt: { type: 'string', required: true, maxLength: 4000 },
    },
  },
  handler: async ({ prompt }, { userId, signal }) => {
    const apikey = await brainxiexApiKey(userId);
    if (!apikey) throw new Error('No Brainxiex API key configured');
    return { prompt, answer: (await bxGoogleAI(apikey, prompt, signal)).slice(0, 20_000) };
  },
};
registerTool({ name: 'google', ...google });
registerTool({ name: 'google_ai', ...google });

// --- imageGenerator: create images via Brainxiex /api/ai/images/generations ---
registerTool({
  name: 'imageGenerator',
  description: 'Generate an image from a text prompt using Brainxiex image generation. Returns the generated image URL.',
  permission: 'network',
  timeoutMs: 120000,
  parameters: {
    type: 'object',
    properties: {
      prompt: { type: 'string', required: true, maxLength: 2000 },
    },
  },
  handler: async ({ prompt }, { userId, signal }) => {
    const apikey = await brainxiexApiKey(userId);
    if (!apikey) throw new Error('No Brainxiex API key configured');
    const res = await fetch(`${config.brainxiex.baseUrl}/images/generations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apikey}`,
      },
      body: JSON.stringify({ apikey, prompt, n: 1, size: '1024x1024' }),
      signal,
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    if (body?.error) throw new Error(String(body.error?.message || body.error).slice(0, 300));
    if (!res.ok) throw new Error(`Image generation HTTP ${res.status}`);
    const url = body?.data?.[0]?.url || body?.url || body?.image || body?.result;
    if (typeof url !== 'string' || !url) throw new Error('Image generation returned no image URL');
    return { prompt, imageUrl: url, image: url, created: body?.created };
  },
});

// --- deep_research: Brainxiex /api/ai/deep-research (multi-query Google AI
// research + cited report synthesis; flat quota cost per call, ~1-3 min) ---
registerTool({
  name: 'deep_research',
  description: 'Deep research on a topic via Brainxiex Deep Research (Google AI multi-query + cited report). Returns a structured markdown report. Slow (1-3 min) and costs more quota - use for complex questions needing thorough, well-sourced answers, not simple lookups.',
  permission: 'network',
  timeoutMs: 240000,
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', required: true, maxLength: 500, description: 'The research question or topic' },
      instruction: { type: 'string', maxLength: 1000, description: 'Optional extra instructions for the research (language, focus areas, format)' },
    },
  },
  handler: async ({ query, instruction }, { userId, signal }) => {
    const apikey = await brainxiexApiKey(userId);
    if (!apikey) throw new Error('No Brainxiex API key configured');
    const res = await fetch(`${config.brainxiex.baseUrl}/deep-research`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apikey, query, instruction: instruction || '', onlyText: true }),
      signal,
    });
    if (!res.ok) throw new Error(`Deep research HTTP ${res.status}`);
    const raw = await res.text();
    let report = raw;
    try {
      const j = JSON.parse(raw);
      if (j?.error) throw new Error(`Deep research upstream: ${String(j.error).slice(0, 200)}`);
      report = j.result || j.answer || raw;
    } catch (e) {
      if (e.message.startsWith('Deep research upstream')) throw e;
    }
    return { query, report: String(report).slice(0, 40_000) };
  },
});

// --- device: control the Android device when running inside the KABAYAN APK ---
// The APK runs a local JSON API on 127.0.0.1:8790. On desktop/server this
// endpoint simply does not exist. Probe it (cached once up) so the tool can
// be hidden from the prompt and calls fail with a clear message.
let deviceApiState = null; // null = unknown, true = up, false = down
export async function deviceApiUp() {
  if (deviceApiState === true) return true;
  try {
    // Any HTTP response (even 404) means the local API server is alive;
    // only a connection error means the APK API is not running.
    await fetch('http://127.0.0.1:8790/', { signal: AbortSignal.timeout(800) });
    deviceApiState = true;
  } catch {
    deviceApiState = false;
  }
  return deviceApiState === true;
}
deviceApiUp(); // warm the probe at startup

registerTool({
  name: 'device',
  description: 'Control the Android device (only works inside the KABAYAN Android app). Actions: info, battery, vibrate {ms}, toast {text}, notify {title,text}, flashlight {on}, volume {level 0-100}, clipboard {text}, open {url}.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', required: true, description: 'info | battery | vibrate | toast | notify | flashlight | volume | clipboard | open' },
      ms: { type: 'number', description: 'vibrate duration ms' },
      text: { type: 'string', description: 'toast / clipboard / notify text' },
      title: { type: 'string', description: 'notify title' },
      on: { type: 'boolean', description: 'flashlight on/off' },
      level: { type: 'number', description: 'volume 0-100' },
      url: { type: 'string', description: 'open URL in browser' },
    },
  },
  handler: async (args, { signal }) => {
    if (!(await deviceApiUp())) {
      throw new Error('Device control hanya tersedia di dalam aplikasi Android KABAYAN (API lokal 127.0.0.1:8790 tidak merespons). Fitur ini tidak bisa dipakai dari browser atau server desktop.');
    }
    const { action, ...rest } = args;
    const method = ['info', 'battery'].includes(action) ? 'GET' : 'POST';
    const res = await fetch(`http://127.0.0.1:8790/device/${action}`, {
      method,
      headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
      body: method === 'POST' ? JSON.stringify(rest) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Device API HTTP ${res.status}`);
    return data;
  },
});

// --- get_usage: caller's own token usage ---
registerTool({
  name: 'get_usage',
  description: 'Get this user\'s API usage: requests and total tokens consumed, plus the remaining Brainxiex API-key limit (live check via ceklimit).',
  timeoutMs: 20000,
  parameters: { type: 'object', properties: {} },
  handler: async (_args, { userId }) => {
    const usage = await store.getUsage(userId);
    // Live quota check - brainxiex.com/api/ceklimit?apikey= returns the
    // remaining credit for the key that actually pays for requests.
    const apiKey = await brainxiexApiKey(userId);
    if (apiKey) {
      try {
        const r = await fetch(`${BX_ORIGIN}/api/ceklimit?apikey=${encodeURIComponent(apiKey)}`, {
          signal: AbortSignal.timeout(8000),
        });
        const d = await r.json().catch(() => ({}));
        if (d?.status === 200 && d.limit !== undefined) {
          usage.limit = { remaining: d.limit, checkedAt: new Date().toISOString() };
        }
      } catch { /* quota check is best-effort */ }
    }
    return usage;
  },
});

export { listTools, executeTool };
