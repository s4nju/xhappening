import cron, { type ScheduledTask } from 'node-cron';
import { config } from '../config.js';
import { runIngestionSweep } from './orchestrator.js';

let activeTask: ScheduledTask | null = null;
let sweepInFlight = false;

/**
 * Starts the 4-hour Option B3 ingestion scheduler (6 sweeps/day in America/New_York)
 * when ENABLE_PIPELINE_CRON=true.
 */
export function startPipelineScheduler(): ScheduledTask | null {
  if (!config.enablePipelineCron) {
    console.log(
      '[pipeline:scheduler] ENABLE_PIPELINE_CRON is false; 4-hour cron idle (manual POST /admin/pipeline/sweep always available).',
    );
    return null;
  }

  if (activeTask) return activeTask;

  activeTask = cron.schedule(
    '0 */4 * * *',
    async () => {
      if (sweepInFlight) {
        console.warn('[pipeline:scheduler] Previous sweep still running; skipping tick.');
        return;
      }
      sweepInFlight = true;
      try {
        await runIngestionSweep();
      } catch (err) {
        console.error('[pipeline:scheduler] Scheduled sweep failed:', err);
      } finally {
        sweepInFlight = false;
      }
    },
    {
      timezone: 'America/New_York',
    },
  );

  console.log('[pipeline:scheduler] Started 4-hour cron schedule (0 */4 * * * America/New_York).');
  return activeTask;
}

export function stopPipelineScheduler(): void {
  if (activeTask) {
    activeTask.stop();
    activeTask = null;
  }
}
