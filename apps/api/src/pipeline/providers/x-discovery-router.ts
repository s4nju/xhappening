import { config, getPipelineKeyDiagnostics } from '../../config.js';
import {
  getGrokFailoverCooldownRemainingSeconds,
  markGrokFailoverRun,
  PipelineConfigError,
} from '../state.js';
import { GrokXSearchProvider } from './grok-x-search.js';
import { SocialDataProvider } from './socialdata.js';
import { TwitterApiIoProvider } from './twitterapi-io.js';
import type { RawSignal, SignalProvider, SweepProviderContext } from './types.js';

/**
 * Resilient 3-Tier X Discovery Router:
 *  - Mode 'grok_audit': Runs GrokXSearchProvider only (throws if XAI_API_KEY unset or cap hit).
 *  - Mode 'fast' / 'full':
 *      1. Primary: TwitterAPI.io ($0.15 / 1k items)
 *      2. Failover #1: SocialData.tools ($0.20 / 1k tweets)
 *      3. Emergency Failover #2: GrokXSearchProvider with 4-hour step-down throttle
 *         (never burns daily budget on 2-hour cadence during correlated scraper outage).
 *  - In production with ZERO X keys configured, throws PipelineConfigError.
 *  - In local development with ZERO X keys configured, returns deterministic dev mock signal.
 */
export class XDiscoveryRouterProvider implements SignalProvider {
  public readonly name = 'twitterapi_io' as const;

  private readonly twitterApiIo = new TwitterApiIoProvider();
  private readonly socialData = new SocialDataProvider();
  private readonly grok = new GrokXSearchProvider();

  async fetchSignals(ctx: SweepProviderContext): Promise<RawSignal[]> {
    if (ctx.mode === 'grok_audit') {
      return this.grok.fetchSignals(ctx, {
        emergencyFailover: false,
        throwOnBudgetCap: true,
      });
    }

    const diag = getPipelineKeyDiagnostics();
    if (!diag.hasAnyXDiscovery) {
      if (config.isProd) {
        throw new PipelineConfigError(
          'No X discovery API key configured (set TWITTERAPI_IO_KEY, SOCIALDATA_API_KEY, or XAI_API_KEY) — required for the pipeline to run in production.',
        );
      }
      console.log(
        '[pipeline:x-router] No X discovery keys set in dev; returning mock X-native signal.',
      );
      return [
        {
          provider: 'twitterapi_io',
          platformFamily: 'x',
          externalId: `mock-x-${ctx.since.toISOString().slice(0, 13)}`,
          categoryHint: 'tech_ai',
          title: 'Open-Source Browser Engine Benchmarks Spark Developer Debate on X',
          summary:
            'Developers on X shared side-by-side memory benchmarks showing a newly released Rust browser engine using 60% less RAM on tab-heavy workloads.',
          url: 'https://x.com/perf_wire/status/1863301001234',
          candidateTweetUrls: ['https://x.com/perf_wire/status/1863301001234'],
          engagementMetric: 14500,
          detectedAt: new Date().toISOString(),
        },
      ];
    }

    const collected: RawSignal[] = [];
    let primaryOrSecondarySucceeded = false;

    // Tier 1: TwitterAPI.io
    if (diag.hasTwitterApiIo) {
      try {
        const res = await this.twitterApiIo.fetchSignals(ctx);
        collected.push(...res);
        primaryOrSecondarySucceeded = true;
      } catch (err) {
        console.warn(
          '[pipeline:x-router] TwitterAPI.io failed; attempting Failover #1 (SocialData):',
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    // Tier 2: SocialData.tools (automatic failover if Tier 1 unavailable/failed)
    if (!primaryOrSecondarySucceeded && diag.hasSocialData) {
      try {
        const res = await this.socialData.fetchSignals(ctx);
        collected.push(...res);
        primaryOrSecondarySucceeded = true;
      } catch (err) {
        console.warn(
          '[pipeline:x-router] SocialData failover failed:',
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    // Tier 3: Emergency Grok Failover (4-hour step-down throttle if both scrapers failed/unconfigured)
    if (!primaryOrSecondarySucceeded && diag.hasXai) {
      const cooldownSec = await getGrokFailoverCooldownRemainingSeconds();
      if (cooldownSec > 0) {
        console.warn(
          `[pipeline:x-router] Both X scrapers unavailable; Grok emergency failover throttled (${Math.ceil(cooldownSec / 60)}m remaining).`,
        );
      } else {
        console.warn(
          '[pipeline:x-router] Both X scrapers unavailable; invoking step-down Grok emergency failover.',
        );
        const grokSignals = await this.grok.fetchSignals(ctx, { emergencyFailover: true });
        await markGrokFailoverRun();
        collected.push(...grokSignals);
      }
    }

    // Full mode: also append Grok Blind-Spot Audit (if configured & not already called above)
    if (ctx.mode === 'full' && primaryOrSecondarySucceeded && diag.hasXai) {
      const auditSignals = await this.grok.fetchSignals(ctx, { emergencyFailover: false });
      collected.push(...auditSignals);
    }

    return collected;
  }
}
