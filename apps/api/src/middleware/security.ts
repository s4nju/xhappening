import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { getAllowedAdminOrigins, getAllowedPublicOrigins } from '../config.js';
import {
  SESSION_COOKIE_NAME,
  verifyAdminSessionToken,
  type AdminSessionPayload,
} from '../lib/auth.js';

export type AppEnv = {
  Variables: {
    adminSession: AdminSessionPayload;
  };
};

const MUTATING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

export const adminCorsMiddleware: MiddlewareHandler = async (c, next) => {
  const origin = c.req.header('origin');
  const allowed = getAllowedAdminOrigins();

  c.header('Vary', 'Origin');

  if (origin && allowed.includes(origin)) {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Access-Control-Allow-Credentials', 'true');
    c.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    c.header('Access-Control-Max-Age', '86400');
  }

  if (c.req.method === 'OPTIONS') {
    if (!origin || !allowed.includes(origin)) {
      return c.json({ error: 'Origin not allowed' }, 403);
    }
    return c.body(null, 204);
  }

  await next();
};

export const publicCorsMiddleware: MiddlewareHandler = async (c, next) => {
  const origin = c.req.header('origin');
  const allowed = getAllowedPublicOrigins();

  c.header('Vary', 'Origin');

  if (origin && allowed.includes(origin)) {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Content-Type');
  } else if (c.req.method === 'GET' || c.req.method === 'HEAD') {
    c.header('Access-Control-Allow-Origin', '*');
  }

  if (c.req.method === 'OPTIONS') {
    return c.body(null, 204);
  }

  await next();
};

export const adminOriginCheckMiddleware: MiddlewareHandler = async (c, next) => {
  if (MUTATING_METHODS.has(c.req.method)) {
    const origin = c.req.header('origin');
    const allowed = getAllowedAdminOrigins();
    if (!origin || !allowed.includes(origin)) {
      return c.json(
        {
          error: 'Forbidden: missing or disallowed Origin header',
          allowed_origins: allowed,
        },
        403,
      );
    }
  }
  await next();
};

export const requireAdminAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = getCookie(c, SESSION_COOKIE_NAME);
  const session = verifyAdminSessionToken(token);
  if (!session) {
    return c.json({ error: 'Unauthorized: valid admin session cookie required' }, 401);
  }
  c.set('adminSession', session);
  await next();
};

export const publicCacheControlMiddleware: MiddlewareHandler = async (c, next) => {
  await next();
  if (c.req.method === 'GET' && c.res.status >= 200 && c.res.status < 300) {
    if (!c.res.headers.has('Cache-Control')) {
      c.header('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
    }
  }
};
