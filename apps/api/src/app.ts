import { OpenAPIHono } from '@hono/zod-openapi';
import { sql } from 'drizzle-orm';
import { config } from './config.js';
import { db } from './db/index.js';
import {
  adminCorsMiddleware,
  adminOriginCheckMiddleware,
  publicCacheControlMiddleware,
  publicCorsMiddleware,
  requireAdminAuth,
  type AppEnv,
} from './middleware/security.js';
import { adminAuthRoutes } from './routes/admin-auth.js';
import { adminRoutes } from './routes/admin.js';
import { publicRoutes } from './routes/public.js';
import { readDevR2Object } from './services/r2.js';

export function createApp() {
  const app = new OpenAPIHono<AppEnv>();

  // Prevent search engines from indexing the API subdomain
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Robots-Tag', 'noindex, nofollow');
  });

  app.get('/robots.txt', (c) => {
    return c.text('User-agent: *\nDisallow: /\n', 200, {
      'Cache-Control': 'public, max-age=86400',
    });
  });

  // Global error handler
  app.onError((err, c) => {
    console.error('[api:error]', err);
    return c.json(
      {
        error: config.isProd ? 'Internal server error' : err.message || 'Internal server error',
      },
      500,
    );
  });

  // Health check
  app.get('/health', async (c) => {
    try {
      await db.execute(sql`SELECT 1`);
      return c.json({ status: 'ok', service: 'xhappening-api', db: 'connected' }, 200);
    } catch (err) {
      return c.json(
        {
          status: 'degraded',
          service: 'xhappening-api',
          db: 'error',
          detail: err instanceof Error ? err.message : String(err),
        },
        503,
      );
    }
  });

  // Local dev static fallback for R2 mock files (./.dev-r2)
  if (!config.isProd) {
    app.get('/dev-cdn/*', async (c) => {
      const key = c.req.path.replace(/^\/dev-cdn\//, '');
      const obj = await readDevR2Object(key);
      if (!obj) return c.json({ error: 'Not found' }, 404);
      return new Response(new Uint8Array(obj.data), {
        status: 200,
        headers: {
          'Content-Type': obj.contentType,
          'Cache-Control': 'public, max-age=300',
        },
      });
    });
  }

  // Public API (/v1/*)
  app.use('/v1/*', publicCorsMiddleware);
  app.use('/v1/*', publicCacheControlMiddleware);
  app.route('/v1', publicRoutes);

  // Admin API (/admin/*) — strict CORS + Origin checks + Cookie auth
  app.use('/admin/*', adminCorsMiddleware);
  app.use('/admin/*', adminOriginCheckMiddleware);
  app.route('/admin', adminAuthRoutes);

  // Protect all non-auth admin routes with signed HttpOnly cookie verification
  app.use('/admin/*', async (c, next) => {
    if (c.req.path.startsWith('/admin/auth/')) {
      return next();
    }
    return requireAdminAuth(c, next);
  });
  app.route('/admin', adminRoutes);

  // OpenAPI 3.1 document for cross-repo type sync (openapi-typescript)
  if (config.exposeOpenApi) {
    app.doc('/openapi.json', {
      openapi: '3.1.0',
      info: {
        title: 'xhappening-api — What Happened on Twitter Today?',
        version: '1.0.0',
        description:
          'Public wire directory and editorial triage API for xhappening.com (What Happened on Twitter Today?).',
      },
      servers: [
        { url: `http://localhost:${config.port}`, description: 'Local Development' },
        { url: 'https://api.xhappening.com', description: 'Production (Railway)' },
      ],
    });
  }

  return app;
}
