import crypto from 'node:crypto';
import * as store from './storage/service.js';
import { config } from './config.js';

const SCRYPT_N = 16384, SCRYPT_R = 8, SCRYPT_P = 1, KEYLEN = 64;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }).toString('hex');
  return `scrypt$${SCRYPT_N}$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  try {
    const [algo, n, salt, hash] = String(stored || '').split('$');
    if (algo !== 'scrypt') return false;
    const calc = crypto.scryptSync(password, salt, KEYLEN, { N: Number(n), r: SCRYPT_R, p: SCRYPT_P });
    const expected = Buffer.from(hash, 'hex');
    return calc.length === expected.length && crypto.timingSafeEqual(calc, expected);
  } catch {
    return false;
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function register({ email, password, displayName }) {
  email = String(email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw httpError(400, 'Invalid email address');
  if (typeof password !== 'string' || password.length < 8) throw httpError(400, 'Password must be at least 8 characters');
  if (await store.findUserByEmail(email)) throw httpError(409, 'Email already registered');
  const user = await store.createUser({ email, passwordHash: hashPassword(password), displayName });
  return createSessionResult(user.id);
}

export async function login({ email, password }) {
  email = String(email || '').trim().toLowerCase();
  const profile = await store.findUserByEmail(email);
  if (!profile || !verifyPassword(String(password || ''), profile.passwordHash)) {
    throw httpError(401, 'Invalid email or password');
  }
  return createSessionResult(profile.id);
}

async function createSessionResult(userId) {
  const token = await store.createSession(userId, config.limits.sessionTtlMs);
  const user = store.publicUser(await store.getUser(userId));
  return { token, user };
}

export async function logout(token) {
  if (token) await store.deleteSession(token);
}

export async function userForToken(token) {
  return store.userForToken(token);
}

export function bearerToken(req) {
  const h = req.headers.authorization || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

export function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
