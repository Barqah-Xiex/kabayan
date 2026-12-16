import fs from 'node:fs';
import path from 'node:path';

// Minimal .env loader (no dependency)
export function loadEnv(root = process.cwd()) {
  const file = path.join(root, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}
loadEnv();

export const config = {
  port: Number(process.env.PORT || 8787),
  storageDir: process.env.STORAGE_DIR || path.resolve(process.cwd(), 'storage'),
  brainxiex: {
    apiKey: process.env.BRAINXIEX_API_KEY || '',
    baseUrl: (process.env.BRAINXIEX_BASE_URL || 'https://brainxiex.com/api/ai').replace(/\/$/, ''),
    model: process.env.BRAINXIEX_MODEL || 'cecep',
    modelFast: process.env.BRAINXIEX_MODEL_FAST || 'lite',
    // OAuth2 login ("Login with Brainxiex")
    oauthBase: (process.env.BRAINXIEX_OAUTH_BASE || 'https://brainxiex.com').replace(/\/$/, ''),
    oauthClientId: process.env.BRAINXIEX_OAUTH_CLIENT_ID || '',
    oauthClientSecret: process.env.BRAINXIEX_OAUTH_CLIENT_SECRET || '',
    oauthRedirectUri: process.env.BRAINXIEX_OAUTH_REDIRECT_URI || '',
  },
  limits: {
    requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS || 120000),
    maxBodyBytes: 2 * 1024 * 1024,
    sessionTtlMs: 30 * 24 * 3600 * 1000,
  },
};
