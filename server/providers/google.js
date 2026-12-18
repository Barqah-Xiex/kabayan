import { config } from '../config.js';

// Google AI (Gemini) provider via the OpenAI-compatible endpoint.
// Configure with env:
//   GEMINI_API_KEY or GOOGLE_API_KEY   (required)
//   GOOGLE_MODEL                       (default model when "google:" has no suffix)
//   GOOGLE_BASE_URL                    (default https://generativelanguage.googleapis.com/v1beta/openai)
// Model strings: "google:<gemini-model>" e.g. "google:gemini-2.5-flash".
// Tool calling works through the agent's fenced tool_call protocol like any
// other text model; Gemini also has native function calling but the runtime
// uses the shared protocol for consistency.

const FALLBACK_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite',
  'gemini-1.5-flash',
];

function settings() {
  return {
    baseUrl: (process.env.GOOGLE_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/$/, ''),
    apiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '',
    defaultModel: process.env.GOOGLE_MODEL || 'gemini-2.5-flash',
  };
}

export function configured() {
  return !!settings().apiKey;
}

async function postChat(body, { signal, apiKey } = {}) {
  const s = settings();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), config.limits.requestTimeoutMs);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort);
  try {
    const res = await fetch(`${s.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey || s.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw Object.assign(new Error(`Google provider HTTP ${res.status}: ${text.slice(0, 300)}`), { status: 502 });
    }
    return res;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function complete({ messages, model, signal, apiKey }) {
  const s = settings();
  const res = await postChat({ model: model || s.defaultModel, messages, stream: false }, { signal, apiKey });
  const payload = await res.json();
  const content = payload?.choices?.[0]?.message?.content ?? '';
  return { content: String(content || ''), usage: payload.usage || null, raw: payload };
}

export async function* streamChat({ messages, model, signal, apiKey }) {
  const s = settings();
  const res = await postChat({ model: model || s.defaultModel, messages, stream: true }, { signal, apiKey });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let full = '';
  let usage = null;
  let finishReason = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let p; try { p = JSON.parse(data); } catch { continue; }
        if (p.usage) usage = p.usage;
        const fr = p?.choices?.[0]?.finish_reason;
        if (fr) finishReason = fr;
        const delta = p?.choices?.[0]?.delta?.content || '';
        if (delta) { full += delta; yield { type: 'delta', text: delta }; }
        const reasoning = p?.choices?.[0]?.delta?.reasoning_content || '';
        if (reasoning) yield { type: 'reasoning', text: reasoning };
      }
    }
  } finally {
    reader.releaseLock();
  }
  yield { type: 'done', content: full, usage, finishReason };
}

// Model list for the picker: live fetch when keyed, else static fallback.
export async function listModels() {
  const s = settings();
  if (!s.apiKey) return FALLBACK_MODELS;
  try {
    const res = await fetch(`${s.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${s.apiKey}` },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const d = await res.json();
      const ids = (d.data || d.models || []).map(m => String(m.id || m.name || '')).filter(Boolean);
      if (ids.length) return ids;
    }
  } catch {}
  return FALLBACK_MODELS;
}
