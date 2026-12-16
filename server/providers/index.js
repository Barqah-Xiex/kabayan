import * as brainxiex from './brainxiex.js';
import * as openai from './openai.js';
import * as google from './google.js';
import { config } from '../config.js';

// Provider registry. Model strings may be "provider:model" to force a
// provider (e.g. "openai:gpt-4o"); otherwise the default (brainxiex) is used.

const PROVIDERS = {
  brainxiex: { name: 'Brainxiex AI', complete: brainxiex.complete, streamChat: brainxiex.streamChat, configured: () => !!config.brainxiex.apiKey },
  openai: { name: 'OpenAI-compatible', complete: openai.complete, streamChat: openai.streamChat, configured: openai.configured },
  google: { name: 'Google AI (Gemini)', complete: google.complete, streamChat: google.streamChat, configured: google.configured },
};

export function resolveModel(model) {
  const m = String(model || '');
  const idx = m.indexOf(':');
  if (idx > 0) {
    const p = m.slice(0, idx);
    if (PROVIDERS[p]) return { provider: PROVIDERS[p], name: p, model: m.slice(idx + 1) };
  }
  return { provider: PROVIDERS.brainxiex, name: 'brainxiex', model: m || config.brainxiex.model };
}

export function listProviders() {
  return Object.entries(PROVIDERS).map(([id, p]) => ({ id, name: p.name, configured: p.configured() }));
}
