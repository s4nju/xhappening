import { PipelineBudgetCapError, PipelineConfigError } from '../state.js';
import { RedditProvider } from './reddit.js';
import { TrendsAndRssProvider } from './trends-rss.js';
import type { RawSignal, SignalProvider, SweepMode, SweepProviderContext } from './types.js';
import { XDiscoveryRouterProvider } from './x-discovery-router.js';

export type { RawSignal, SignalProvider, SweepMode, SweepProviderContext };

export function createDefaultProviders(mode: SweepMode = 'fast'): SignalProvider[] {
  if (mode === 'grok_audit') {
    return [new XDiscoveryRouterProvider()];
  }
  return [
    new XDiscoveryRouterProvider(),
    new RedditProvider(),
    new TrendsAndRssProvider(),
  ];
}

export async function collectAllSignals(
  providers: SignalProvider[],
  ctx: SweepProviderContext,
): Promise<RawSignal[]> {
  const settled = await Promise.allSettled(providers.map((p) => p.fetchSignals(ctx)));
  const all: RawSignal[] = [];

  for (const res of settled) {
    if (res.status === 'fulfilled') {
      all.push(...res.value);
    } else {
      // Critical configuration & budget cap errors should bubble up cleanly
      if (
        res.reason instanceof PipelineConfigError ||
        res.reason instanceof PipelineBudgetCapError
      ) {
        throw res.reason;
      }
      console.error('[pipeline:collect] Provider error:', res.reason);
    }
  }
  return all;
}
