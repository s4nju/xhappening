import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { config, logPipelineKeyDiagnostics } from './config.js';
import { pool } from './db/index.js';
import { startPipelineScheduler, stopPipelineScheduler } from './pipeline/scheduler.js';

const app = createApp();

const server = serve(
  {
    fetch: app.fetch,
    port: config.port,
  },
  (info) => {
    console.log(
      `[xhappening-api] Listening on http://localhost:${info.port} (env=${config.nodeEnv}, openapi=${config.exposeOpenApi})`,
    );
    logPipelineKeyDiagnostics();
    startPipelineScheduler();
  },
);

function shutdown(signal: string) {
  console.log(`[xhappening-api] Received ${signal}, shutting down gracefully...`);
  stopPipelineScheduler();
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
