import cron, { type ScheduledTask } from 'node-cron';
import { config } from '../config.js';
import { runIngestionSweep } from './orchestrator.js';
import { getGrokAuditScheduleSetting } from './state.js';

let fastWireTask: ScheduledTask | null = null;
let grokAuditTask: ScheduledTask | null = null;

/**
 * Starts the adaptive Option B4-R2 scheduler when ENABLE_PIPELINE_CRON=true:
 *  - Tier A (Fast Wire): Hourly during peak US/EU breaking hours (8 AM–11 PM ET) + 3 AM & 6 AM ET
 *    so breakout controversies and Google Trends surges publish during the initial search spike.
 *  - Tier B (Grok Blind-Spot Audit): 1x/day at configurable ET time (default 18:30 ET),
 *    enabled/disabled dynamically via Admin dashboard toggle.
 */
export function startPipelineScheduler(): void {
  if (!config.enablePipelineCron) {
    console.log(
      '[pipeline:scheduler] ENABLE_PIPELINE_CRON is false; crons idle (manual Admin triggers always available).',
    );
    return;
  }

  if (!fastWireTask) {
    fastWireTask = cron.schedule(
      '0 3,6,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23 * * *',
      async () => {
        try {
          await runIngestionSweep({ mode: 'fast' });
        } catch (err) {
          console.error('[pipeline:scheduler:fast] Scheduled fast wire sweep failed:', err);
        }
      },
      { timezone: 'America/New_York' },
    );
    console.log(
      '[pipeline:scheduler] Started Tier A Fast Wire cron (hourly 8AM-11PM ET + 3AM & 6AM ET).',
    );
  }

  void reloadGrokAuditSchedule();
}

/**
 * Reloads the Tier B Grok Blind-Spot Audit cron from persisted app_settings.
 * Called on startup and immediately whenever Admin toggles auto-run or changes the ET time.
 */
export async function reloadGrokAuditSchedule(): Promise<void> {
  if (grokAuditTask) {
    grokAuditTask.stop();
    grokAuditTask = null;
  }

  if (!config.enablePipelineCron) return;

  try {
    const setting = await getGrokAuditScheduleSetting();
    if (!setting.auto_enabled) {
      console.log('[pipeline:scheduler] Tier B Grok Blind-Spot Audit auto-run is disabled.');
      return;
    }

    if (!config.xaiApiKey) {
      console.warn(
        '[pipeline:scheduler] Tier B Grok Audit auto-run is enabled in settings, but XAI_API_KEY is unset; skipping schedule.',
      );
      return;
    }

    const [hh, mm] = setting.run_time_et.split(':');
    const expr = `${Number.parseInt(mm ?? '30', 10)} ${Number.parseInt(hh ?? '18', 10)} * * *`;

    grokAuditTask = cron.schedule(
      expr,
      async () => {
        try {
          console.log(
            `[pipeline:scheduler:grok] Running scheduled daily Grok Blind-Spot Audit (${setting.run_time_et} ET)...`,
          );
          await runIngestionSweep({ mode: 'grok_audit', manualGrokTrigger: false });
        } catch (err) {
          console.error('[pipeline:scheduler:grok] Scheduled Grok Audit failed:', err);
        }
      },
      { timezone: 'America/New_York' },
    );

    console.log(
      `[pipeline:scheduler] Scheduled Tier B Grok Blind-Spot Audit daily at ${setting.run_time_et} ET (cron: "${expr}").`,
    );
  } catch (err) {
    console.error('[pipeline:scheduler] Failed to load Grok Audit schedule:', err);
  }
}

export function stopPipelineScheduler(): void {
  if (fastWireTask) {
    fastWireTask.stop();
    fastWireTask = null;
  }
  if (grokAuditTask) {
    grokAuditTask.stop();
    grokAuditTask = null;
  }
}
