import { GrokXSearchProvider } from './grok-x-search.js';
import { RedditProvider } from './reddit.js';
import { TrendsAndRssProvider } from './trends-rss.js';
import type { RawSignal, SignalProvider } from './types.js';

export type { RawSignal, SignalProvider };

export function createDefaultProviders(): SignalProvider[] {
  return [
    new GrokXSearchProvider(),
    new RedditProvider(),
    new TrendsAndRssProvider(),
  ];
}

export async function collectAllSignals(
  providers: SignalProvider[],
  since: Date,
): Promise<RawSignal[]> {
  const settled = await Promise.allSettled(providers.map((p) => p.fetchSignals(since)));
  const all: RawSignal[] = [];
  for (const res of settled) {
    if (res.status === 'fulfilled') {
      all.push(...res.value);
    } else {
      console.error('[pipeline:collect] Provider error:', res.reason);
    }
  }
  return all;
}
