import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { getCookie } from 'hono/cookie';
import {
  buildSessionCookieHeader,
  checkLoginRateLimit,
  clearLoginAttempts,
  createAdminSessionToken,
  recordFailedLoginAttempt,
  SESSION_COOKIE_NAME,
  verifyAdminPassword,
  verifyAdminSessionToken,
} from '../lib/auth.js';
import { ErrorResponseSchema } from '../schemas/api.js';

export const adminAuthRoutes = new OpenAPIHono();

const loginRoute = createRoute({
  method: 'post',
  path: '/auth/login',
  tags: ['Admin Auth'],
  summary: 'Authenticate solo editor and set HMAC-signed HttpOnly session cookie',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            password: z.string().min(1),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Authenticated',
      content: {
        'application/json': {
          schema: z.object({
            authenticated: z.boolean(),
            issued_at: z.string(),
            expires_at: z.string(),
          }),
        },
      },
    },
    401: {
      description: 'Invalid credentials',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Rate limited',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminAuthRoutes.openapi(loginRoute, async (c) => {
  const { password } = c.req.valid('json');
  const clientIp =
    c.req.header('cf-connecting-ip') ??
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
    'local';

  const rate = checkLoginRateLimit(clientIp);
  if (!rate.allowed) {
    c.header('Retry-After', String(rate.retryAfterSeconds));
    return c.json(
      {
        error: `Too many login attempts. Retry in ${rate.retryAfterSeconds} seconds.`,
      },
      429,
    );
  }

  const valid = verifyAdminPassword(password);
  if (!valid) {
    recordFailedLoginAttempt(clientIp);
    return c.json({ error: 'Invalid admin password' }, 401);
  }

  clearLoginAttempts(clientIp);
  const { token, payload } = createAdminSessionToken();
  c.header('Set-Cookie', buildSessionCookieHeader(token, false));

  return c.json(
    {
      authenticated: true,
      issued_at: new Date(payload.iat * 1000).toISOString(),
      expires_at: new Date(payload.exp * 1000).toISOString(),
    },
    200,
  );
});

const logoutRoute = createRoute({
  method: 'post',
  path: '/auth/logout',
  tags: ['Admin Auth'],
  summary: 'Clear admin session cookie',
  responses: {
    200: {
      description: 'Logged out',
      content: {
        'application/json': {
          schema: z.object({ authenticated: z.boolean() }),
        },
      },
    },
  },
});

adminAuthRoutes.openapi(logoutRoute, (c) => {
  c.header('Set-Cookie', buildSessionCookieHeader('', true));
  return c.json({ authenticated: false }, 200);
});

const meRoute = createRoute({
  method: 'get',
  path: '/auth/me',
  tags: ['Admin Auth'],
  summary: 'Check current admin session cookie status',
  responses: {
    200: {
      description: 'Active session details',
      content: {
        'application/json': {
          schema: z.object({
            authenticated: z.boolean(),
            issued_at: z.string(),
            expires_at: z.string(),
          }),
        },
      },
    },
    401: {
      description: 'Not authenticated',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminAuthRoutes.openapi(meRoute, (c) => {
  const token = getCookie(c, SESSION_COOKIE_NAME);
  const session = verifyAdminSessionToken(token);
  if (!session) {
    return c.json({ error: 'Not authenticated' }, 401);
  }
  return c.json(
    {
      authenticated: true,
      issued_at: new Date(session.iat * 1000).toISOString(),
      expires_at: new Date(session.exp * 1000).toISOString(),
    },
    200,
  );
});
