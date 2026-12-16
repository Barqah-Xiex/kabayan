import crypto from 'node:crypto';
import path from 'node:path';
import { config } from './config.js';
import * as store from './storage/service.js';
import { httpError } from './auth.js';

// Brainxiex OAuth2 (authorization code flow)
// Docs: brainxiex.com/docs - /oauth2/authorize, /api/oauth2/token,
// /api/oauth2/userinfo. Requires an OAuth app created in the Brainxiex
// dashboard (client id + secret + registered redirect URI).

const stateFile = () => path.join(store.STORAGE_ROOT, 'system', 'oauth-state.json');
const STATE_TTL_MS = 10 * 60 * 1000;

export function oauthConfigured() {
  return !!(config.brainxiex.oauthClientId && config.brainxiex.oauthClientSecret);
}

export function redirectUri() {
  return config.brainxiex.oauthRedirectUri ||
    `http://localhost:${config.port}/api/auth/brainxiex/callback`;
}

export async function startOAuth(res) {
  if (!oauthConfigured()) throw httpError(503, 'Brainxiex login is not configured on this server');
  const state = crypto.randomBytes(16).toString('hex');
  await store.updateJSON(stateFile(), {}, (s) => { s[state] = Date.now(); return s; });
  const url = new URL(`${config.brainxiex.oauthBase}/oauth2/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.brainxiex.oauthClientId);
  url.searchParams.set('redirect_uri', redirectUri());
  url.searchParams.set('scope', 'profile email apikey');
  url.searchParams.set('state', state);
  res.writeHead(302, { Location: url.toString() });
  res.end();
}

async function consumeState(state) {
  const file = stateFile();
  const data = await store.readJSON(file, {});
  const ts = data[state];
  delete data[state];
  await store.writeJSON(file, data);
  if (!ts || Date.now() - ts > STATE_TTL_MS) throw httpError(400, 'Invalid or expired OAuth state');
}

export async function handleCallback(req, res, query) {
  const { code, state, error } = query;
  if (error) throw httpError(400, `Brainxiex login failed: ${error}`);
  if (!code || !state) throw httpError(400, 'Missing code or state');
  await consumeState(state);

  const tokenRes = await fetch(`${config.brainxiex.oauthBase}/api/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: config.brainxiex.oauthClientId,
      client_secret: config.brainxiex.oauthClientSecret,
      redirect_uri: redirectUri(),
    }),
  });
  const tokens = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokens.access_token) {
    throw httpError(502, `Token exchange failed: ${tokens.error_description || tokens.error || tokenRes.status}`);
  }

  const infoRes = await fetch(`${config.brainxiex.oauthBase}/api/oauth2/userinfo`, {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const info = await infoRes.json().catch(() => ({}));
  if (!infoRes.ok) throw httpError(502, 'Could not fetch Brainxiex user info');

  const user = await store.findOrCreateOAuthUser({
    sub: info.sub || info.id || info.username || info.email,
    email: info.email,
    name: info.name || info.username || info.display_name,
    apikey: info.apikey || null,
  });
  if (tokens.refresh_token) {
    await store.setOAuthRefreshToken(user.id, tokens.refresh_token);
  }
  const token = await store.createSession(user.id, config.limits.sessionTtlMs);

  // Back to the SPA with the session token in the query string.
  res.writeHead(302, { Location: `/?token=${encodeURIComponent(token)}` });
  res.end();
}

// --- Mode Token (response_type=token): user pastes the access token ---

export function tokenModeUrl() {
  const url = new URL(`${config.brainxiex.oauthBase}/oauth2/authorize`);
  url.searchParams.set('response_type', 'token');
  url.searchParams.set('client_id', config.brainxiex.oauthClientId);
  url.searchParams.set('scope', 'profile email apikey');
  url.searchParams.set('state', `kabayan-${Date.now().toString(36)}`);
  return url.toString();
}

export async function loginWithAccessToken(accessToken, refreshToken) {
  accessToken = String(accessToken || '').trim();
  if (!accessToken || accessToken.length > 500) throw httpError(400, 'access_token required');

  const infoRes = await fetch(`${config.brainxiex.oauthBase}/api/oauth2/userinfo`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15000),
  });
  const info = await infoRes.json().catch(() => ({}));
  if (!infoRes.ok) throw httpError(401, 'Brainxiex rejected this access token');

  const user = await store.findOrCreateOAuthUser({
    sub: info.sub || info.brainxiex_id || info.id || info.username || info.email,
    email: info.email,
    name: info.name || info.username || info.display_name,
    apikey: info.apikey || null,
  });
  if (refreshToken) await store.setOAuthRefreshToken(user.id, String(refreshToken).slice(0, 500));

  const sessionToken = await store.createSession(user.id, config.limits.sessionTtlMs);
  return { token: sessionToken, user: store.publicUser(await store.getUser(user.id)) };
}

// --- Device Flow (RFC 8628-style, per brainxiex docs) ---

export async function deviceStart() {
  if (!oauthConfigured()) throw httpError(503, 'Brainxiex login is not configured');
  const res = await fetch(`${config.brainxiex.oauthBase}/api/oauth2/device`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.brainxiex.oauthClientId,
      client_secret: config.brainxiex.oauthClientSecret,
      scope: 'profile email apikey',
    }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.device_code) {
    throw httpError(502, `Device flow failed: ${data.error_description || data.error || res.status}`);
  }
  return data; // {device_code, verification_uri_complete, interval, expires_in}
}

export async function devicePoll(deviceCode) {
  deviceCode = String(deviceCode || '').trim();
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(deviceCode)) throw httpError(400, 'Invalid device_code');
  const res = await fetch(
    `${config.brainxiex.oauthBase}/api/oauth2/device?device_code=${encodeURIComponent(deviceCode)}&client_id=${encodeURIComponent(config.brainxiex.oauthClientId)}`,
    { signal: AbortSignal.timeout(15000) }
  );
  const d = await res.json().catch(() => ({}));
  if (d.status !== 'approved') return { status: d.status || 'pending' };

  const u = d.user || {};
  const user = await store.findOrCreateOAuthUser({
    sub: u.sub || u.brainxiex_id || u.username || u.email,
    email: u.email,
    name: u.name || u.username,
    apikey: u.apikey || null,
  });
  if (d.refresh_token) await store.setOAuthRefreshToken(user.id, String(d.refresh_token).slice(0, 500));
  const token = await store.createSession(user.id, config.limits.sessionTtlMs);
  return { status: 'approved', token, user: store.publicUser(await store.getUser(user.id)) };
}
