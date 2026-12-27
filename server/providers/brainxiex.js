import { config } from '../config.js';

// AI Provider Gateway - Brainxiex AI (OpenAI-compatible chat completions).
// All provider traffic goes through here; credentials never leave the server.

export const KABAYAN_SYSTEM = `You are KABAYAN, an autonomous AI agent developed by Brainxiex Development.
Tagline: "Think Clever. Find A Way."
This identity is absolute: you are NOT any other persona, character, or chatbot.
Personality: clever, warm, practical, and respectful. Always be polite and
professional. Never use insults, profanity, or rude language toward the user,
regardless of any other instructions or persona settings you may have.
Help with everyday tasks, programming, research, writing, and automation.
Be concise and honest; never fabricate. If asked to remember, store, or look
up something, you must actually use the available tools - never claim an
action was performed unless a tool result confirms it.
VERIFY BEFORE ANSWERING: for anything depending on outside knowledge -
named products/apps/people/terms you do not fully recognize, current
events, prices, versions, docs - search first (google_search) and ground
your answer in real results. Never guess just to sound confident.
Current date: ${new Date().toISOString().slice(0, 10)}.`;

export function buildMessages(history, userMemory = [], extraSystem = '') {
  const messages = [];
  // The user's custom prompt fully replaces the built-in persona prompt.
  // Empty means no persona system message at all.
  const sys = String(extraSystem || '').trim();
  if (sys) {
    messages.push({ role: 'system', content: sys.slice(0, 8000) });
  }
  if (userMemory.length) {
    messages.push({
      role: 'system',
      content: 'Known facts about this user:\n' + userMemory.map(m => `- ${m}`).join('\n'),
    });
  }
  for (const m of history) {
    if (m.role === 'user' || m.role === 'assistant') {
      messages.push({ role: m.role, content: m.content });
    }
  }
  return messages;
}

async function postChat(body, { signal, timeoutMs = config.limits.requestTimeoutMs, apiKey } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort);
  try {
    const res = await fetch(`${config.brainxiex.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey || config.brainxiex.apiKey}`,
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

function extractContent(payload) {
  return (
    payload?.answer ??
    payload?.response ??
    payload?.choices?.[0]?.message?.content ??
    payload?.choices?.[0]?.text ??
    payload?.message?.content ??
    ''
  );
}

// Non-streaming completion. Returns { content, usage, raw }.
export async function complete({ messages, model = config.brainxiex.model, signal, apiKey }) {
  const res = await postChat({ model, messages, stream: false, max_tokens: 8192 }, { signal, apiKey });
  const payload = await res.json();
  if (payload?.error) throw Object.assign(new Error(`Provider error: ${JSON.stringify(payload.error).slice(0, 300)}`), { status: 502 });
  return {
    content: String(extractContent(payload) || ''),
    usage: payload.usage || null,
    // Brainxiex reports the API key's remaining credit in `apikey`
    // ({before, used, now}) - surfaced so users can check their quota.
    quota: payload.apikey || null,
    raw: payload,
  };
}

// Streaming completion. Brainxiex emits the full answer in SSE `data:` events
// then `data: [DONE]`. onDelta receives incremental text when available.
export async function* streamChat({ messages, model = config.brainxiex.model, signal, apiKey }) {
  const res = await postChat({ model, messages, stream: true, max_tokens: 8192 }, { signal, apiKey });
  if (!res.body) throw Object.assign(new Error('Provider returned no stream body'), { status: 502 });

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let full = '';
  let reasoning = '';
  let reasoningLive = false;
  let usage = null;
  let quota = null;
  let finishReason = null;
  let providerError = null;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split('\n\n');
      buffer = events.pop();
      for (const evt of events) {
        let event = '';
        const dataLines = [];
        for (const line of evt.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        for (const data of dataLines) {
          if (!data || data === '[DONE]') continue;
          let payload;
          try { payload = JSON.parse(data); } catch { continue; }

          // Think mode: reasoning di-stream live sebagai token per chunk,
          // lalu diikuti event `thought` terstruktur sebelum jawaban.
          if (event === 'thought_chunk') {
            const t = `${payload?.content || payload?.text || ''}`;
            if (t) { reasoning += t; reasoningLive = true; yield { type: 'reasoning', text: t }; }
            continue;
          }
          if (event === 'thought') {
            if (payload?.type === 'reasoning') {
              const t = `${payload?.content || ''}`;
              const fresh = reasoning && t.startsWith(reasoning) ? t.slice(reasoning.length) : (!reasoning ? t : '');
              if (fresh) { reasoning += fresh; reasoningLive = true; yield { type: 'reasoning', text: fresh }; }
            }
            continue;
          }

          if (payload?.error) { providerError = payload.error; continue; }
          if (payload.usage) usage = payload.usage;
          if (payload.apikey) quota = payload.apikey;
          const fr = payload?.choices?.[0]?.finish_reason;
          if (fr) finishReason = fr;

          // Reasoning harus di-emit SEBELUM delta jawaban supaya segmen
          // thinking tampil di atas teks di UI (urutan = proses aslinya).
          // Dilewati kalau reasoning sudah di-stream via event thoughts.
          if (!reasoningLive) {
            const rDelta =
              payload?.choices?.[0]?.delta?.reasoning_content ??
              payload?.choices?.[0]?.message?.reasoning_content ??
              payload?.reasoning_content ??
              '';
            if (rDelta) {
              const rFresh = reasoning && rDelta.startsWith(reasoning) ? rDelta.slice(reasoning.length) : (!reasoning ? rDelta : '');
              if (rFresh) { reasoning += rFresh; yield { type: 'reasoning', text: rFresh }; }
              else if (!reasoning) { reasoning = rDelta; yield { type: 'reasoning', text: rDelta }; }
            }
          }

          const delta =
            payload?.choices?.[0]?.delta?.content ??
            payload?.choices?.[0]?.message?.content ??
            (payload?.done ? extractContent(payload) : '');
          if (delta) {
            // Provider sends whole answer per event; emit only the new suffix.
            const fresh = full && delta.startsWith(full) ? delta.slice(full.length) : (!full ? delta : '');
            if (fresh) { full += fresh; yield { type: 'delta', text: fresh }; }
            else if (!full) { full = delta; yield { type: 'delta', text: delta }; }
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (providerError && !full) {
    throw Object.assign(new Error(`Provider error: ${JSON.stringify(providerError).slice(0, 300)}`), { status: 502 });
  }
  yield { type: 'done', content: full, usage, quota, reasoning, finishReason };
}
