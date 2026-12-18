import * as brainxiex from './brainxiex.js';
import * as openai from './openai.js';
import * as google from './google.js';
import * as store from '../storage/service.js';
import { config } from '../config.js';

// Provider registry. Model strings may be "provider:model" to force a
// provider (e.g. "openai:gpt-4o"); otherwise the default (brainxiex) is used.
// User-defined OpenAI-compatible providers live in settings.customProviders
// and are addressed as "custom:<providerId>:<model>".

const PROVIDERS = {
  brainxiex: { name: 'Brainxiex AI', complete: brainxiex.complete, streamChat: brainxiex.streamChat, configured: () => !!config.brainxiex.apiKey },
  openai: { name: 'OpenAI-compatible', complete: openai.complete, streamChat: openai.streamChat, configured: openai.configured },
  google: { name: 'Google AI (Gemini)', complete: google.complete, streamChat: google.streamChat, configured: google.configured },
};

export const CUSTOM_PREFIX = 'custom:';
export const RESERVED_PROVIDER_IDS = new Set(Object.keys(PROVIDERS));

export function validProviderId(id) {
  return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(id) && !RESERVED_PROVIDER_IDS.has(id);
}

export async function getCustomProviders(userId) {
  if (!userId) return [];
  const s = await store.getUserSettings(userId).catch(() => ({}));
  return Array.isArray(s?.customProviders) ? s.customProviders : [];
}

function compatFor(p) {
  return openai.createCompat({
    baseUrl: p.baseUrl,
    apiKey: p.apiKey || '',
    defaultModel: (p.models || [])[0] || '',
  });
}

export async function resolveModel(model, userId) {
  const m = String(model || '');
  if (m.startsWith(CUSTOM_PREFIX)) {
    const rest = m.slice(CUSTOM_PREFIX.length);
    const idx = rest.indexOf(':');
    const pid = idx > 0 ? rest.slice(0, idx) : rest;
    const modelId = idx > 0 ? rest.slice(idx + 1) : '';
    const p = (await getCustomProviders(userId)).find(x => x.id === pid);
    if (p?.baseUrl) {
      return { provider: compatFor(p), name: `custom:${pid}`, model: modelId || (p.models || [])[0] || '', custom: p };
    }
    // Provider was deleted - fall back to the default model.
    return { provider: PROVIDERS.brainxiex, name: 'brainxiex', model: config.brainxiex.model };
  }
  const idx = m.indexOf(':');
  if (idx > 0) {
    const p = m.slice(0, idx);
    if (PROVIDERS[p]) return { provider: PROVIDERS[p], name: p, model: m.slice(idx + 1) };
  }
  return { provider: PROVIDERS.brainxiex, name: 'brainxiex', model: m || config.brainxiex.model };
}

export async function listProviders(userId) {
  const customs = await getCustomProviders(userId);
  return [
    ...Object.entries(PROVIDERS).map(([id, p]) => ({ id, name: p.name, configured: p.configured() })),
    ...customs.map(p => ({ id: `custom:${p.id}`, name: p.name || p.id, configured: !!p.baseUrl, custom: true })),
  ];
}
