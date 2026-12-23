import { config } from '../config.js';

// Generic OpenAI-compatible provider (OpenAI, OpenRouter, Groq, Together,
// LM Studio, custom endpoints, etc.).
// Env-configured default:
//   OPENAI_BASE_URL, OPENAI_API_KEY, OPENAI_MODEL
// User-defined custom providers are built with createCompat() and addressed
// as "custom:<providerId>:<model>".

function envSettings() {
  return {
    baseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
    apiKey: process.env.OPENAI_API_KEY || '',
    defaultModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
  };
}

// Factory for any OpenAI-compatible endpoint. apiKey is optional - local
// servers (LM Studio, Ollama, llama.cpp) don't require one.
export function createCompat({ baseUrl, apiKey = '', defaultModel = 'gpt-4o-mini' }) {
  const s = {
    baseUrl: String(baseUrl || '').replace(/\/+$/, ''),
    apiKey: String(apiKey || ''),
    defaultModel: String(defaultModel || 'gpt-4o-mini'),
  };

  async function postChat(body, { signal, timeoutMs = config.limits.requestTimeoutMs } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort);
    try {
      const res = await fetch(`${s.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(s.apiKey ? { Authorization: `Bearer ${s.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw Object.assign(new Error(`Provider HTTP ${res.status}: ${text.slice(0, 300)}`), { status: 502 });
      }
      return res;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async function complete({ messages, model, signal }) {
    const res = await postChat({ model: model || s.defaultModel, messages, stream: false, max_tokens: 8192 }, { signal });
    const payload = await res.json();
    const content = payload?.choices?.[0]?.message?.content ?? '';
    return { content: String(content || ''), usage: payload.usage || null, raw: payload };
  }

  async function* streamChat({ messages, model, signal }) {
    const res = await postChat({ model: model || s.defaultModel, messages, stream: true, max_tokens: 8192 }, { signal });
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
          const reasoning = p?.choices?.[0]?.delta?.reasoning_content || '';
          if (reasoning) yield { type: 'reasoning', text: reasoning };
          const delta = p?.choices?.[0]?.delta?.content || '';
          if (delta) { full += delta; yield { type: 'delta', text: delta }; }
        }
      }
    } finally {
      reader.releaseLock();
    }
    yield { type: 'done', content: full, usage, finishReason };
  }

  // OpenAI-compatible GET /models - returns model ids, [] when unsupported.
  async function listModels({ signal } = {}) {
    try {
      const res = await fetch(`${s.baseUrl}/models`, {
        headers: { ...(s.apiKey ? { Authorization: `Bearer ${s.apiKey}` } : {}) },
        signal: signal || AbortSignal.timeout(10000),
      });
      if (!res.ok) return [];
      const d = await res.json();
      return (d.data || d.models || []).map(m => String(m.id || m.name || '')).filter(Boolean);
    } catch { return []; }
  }

  return {
    complete,
    streamChat,
    listModels,
    configured: () => !!s.baseUrl,
    baseUrl: s.baseUrl,
  };
}

// Env-configured default provider (OPENAI_*).
const envProvider = () => createCompat(envSettings());

export function configured() {
  return !!envSettings().apiKey;
}

export function complete(args) {
  return envProvider().complete(args);
}

export async function* streamChat(args) {
  yield* envProvider().streamChat(args);
}

export function listModels(args) {
  return envProvider().listModels(args);
}
