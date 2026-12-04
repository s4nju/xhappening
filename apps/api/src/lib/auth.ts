import crypto from 'node:crypto';
import { config } from '../config.js';

export const SESSION_COOKIE_NAME = 'xh_admin_session';
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7; // 7 days

const PBKDF2_ITERATIONS = 150_000;
const PBKDF2_KEYLEN = 32;
const PBKDF2_DIGEST = 'sha256';

let cachedDevDefaultHash: string | null = null;
let warnedDevPassword = false;

export interface AdminSessionPayload {
  sub: 'admin';
  iat: number;
  exp: number;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto
    .pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, PBKDF2_DIGEST)
    .toString('hex');
  return `pbkdf2:${PBKDF2_DIGEST}:${PBKDF2_ITERATIONS}:${salt}:${derived}`;
}

export function verifyPasswordHash(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 5 || parts[0] !== 'pbkdf2') {
    return false;
  }
  const digest = parts[1];
  const iterations = Number.parseInt(parts[2] ?? '', 10);
  const salt = parts[3];
  const expectedHex = parts[4];

  if (!digest || !Number.isFinite(iterations) || iterations < 10_000 || !salt || !expectedHex) {
    return false;
  }

  try {
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const derivedBuf = crypto.pbkdf2Sync(password, salt, iterations, expectedBuf.length, digest);
    if (derivedBuf.length !== expectedBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(derivedBuf, expectedBuf);
  } catch {
    return false;
  }
}

export function verifyAdminPassword(password: string): boolean {
  let effectiveHash = config.adminPasswordHash;
  if (!effectiveHash) {
    if (config.isProd) {
      return false;
    }
    if (!cachedDevDefaultHash) {
      cachedDevDefaultHash = hashPassword('admin1234');
    }
    if (!warnedDevPassword) {
      warnedDevPassword = true;
      console.warn(
        '[auth] ADMIN_PASSWORD_HASH is unset in development; using default dev password "admin1234". Set ADMIN_PASSWORD_HASH in .env.',
      );
    }
    effectiveHash = cachedDevDefaultHash;
  }
  return verifyPasswordHash(password, effectiveHash);
}

function signPayload(encodedPayload: string): string {
  if (!config.sessionSecret) {
    throw new Error('SESSION_SECRET must be configured');
  }
  return crypto
    .createHmac('sha256', config.sessionSecret)
    .update(encodedPayload)
    .digest('base64url');
}

export function createAdminSessionToken(): { token: string; payload: AdminSessionPayload } {
  const now = Math.floor(Date.now() / 1000);
  const payload: AdminSessionPayload = {
    sub: 'admin',
    iat: now,
    exp: now + SESSION_MAX_AGE_SECONDS,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = signPayload(encodedPayload);
  return {
    token: `${encodedPayload}.${signature}`,
    payload,
  };
}

export function verifyAdminSessionToken(token: string | undefined): AdminSessionPayload | null {
  if (!token || !config.sessionSecret) return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;

  const encodedPayload = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  if (!encodedPayload || !providedSig) return null;

  const expectedSig = signPayload(encodedPayload);
  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) return null;

  try {
    const raw = Buffer.from(encodedPayload, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as Partial<AdminSessionPayload>;
    if (
      parsed.sub !== 'admin' ||
      typeof parsed.iat !== 'number' ||
      typeof parsed.exp !== 'number'
    ) {
      return null;
    }
    const now = Math.floor(Date.now() / 1000);
    if (parsed.exp <= now) {
      return null;
    }
    return parsed as AdminSessionPayload;
  } catch {
    return null;
  }
}

export function buildSessionCookieHeader(token: string, clear = false): string {
  const domain = config.cookieDomain.trim();
  const isCrossSite = config.isProd && !domain;
  const sameSite = isCrossSite ? 'SameSite=None' : 'SameSite=Lax';
  const parts = [
    `${SESSION_COOKIE_NAME}=${clear ? '' : token}`,
    'HttpOnly',
    sameSite,
    'Path=/',
    `Max-Age=${clear ? 0 : SESSION_MAX_AGE_SECONDS}`,
  ];
  if (config.isProd) {
    parts.push('Secure');
  }
  if (isCrossSite) {
    parts.push('Partitioned');
  }
  if (domain) {
    parts.push(`Domain=${domain}`);
  }
  return parts.join('; ');
}

// --- Simple In-Memory IP Rate Limiter (5 failed login attempts / 15 min) ---
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;

interface RateLimitBucket {
  attempts: number[];
}

const loginAttemptsByIp = new Map<string, RateLimitBucket>();

export function checkLoginRateLimit(ip: string): { allowed: boolean; retryAfterSeconds: number } {
  const now = Date.now();
  const bucket = loginAttemptsByIp.get(ip);
  if (!bucket) return { allowed: true, retryAfterSeconds: 0 };

  bucket.attempts = bucket.attempts.filter((ts) => now - ts < LOGIN_WINDOW_MS);
  if (bucket.attempts.length >= LOGIN_MAX_ATTEMPTS) {
    const oldest = bucket.attempts[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((LOGIN_WINDOW_MS - (now - oldest)) / 1000));
    return { allowed: false, retryAfterSeconds };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

export function recordFailedLoginAttempt(ip: string): void {
  const now = Date.now();
  const bucket = loginAttemptsByIp.get(ip) ?? { attempts: [] };
  bucket.attempts = bucket.attempts.filter((ts) => now - ts < LOGIN_WINDOW_MS);
  bucket.attempts.push(now);
  loginAttemptsByIp.set(ip, bucket);
}

export function clearLoginAttempts(ip: string): void {
  loginAttemptsByIp.delete(ip);
}
