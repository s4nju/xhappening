import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { config, logPipelineKeyDiagnostics } from './config.js';
import { pool } from './db/index.js';
import { validateEditorialModelsOnBoot } from './pipeline/editorial/llm-client.js';
import {
  abortActiveSweepsAndCleanup,
  reconcileStaleSweepsOnStartup,
} from './pipeline/orchestrator.js';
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
    void validateEditorialModelsOnBoot();
    void reconcileStaleSweepsOnStartup();
    startPipelineScheduler();
  },
);

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[xhappening-api] Received ${signal}, shutting down gracefully...`);
  stopPipelineScheduler();
  server.close(async () => {
    await abortActiveSweepsAndCleanup({ timeoutMs: 5_000 });
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
