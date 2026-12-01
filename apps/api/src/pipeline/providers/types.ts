import type { Category } from '../../lib/slug.js';

export interface RawSignal {
  provider: 'grok_x_search' | 'reddit' | 'google_trends' | 'rss';
  externalId: string;
  categoryHint?: Category;
  title: string;
  summary: string;
  url: string;
  candidateTweetUrls: string[];
  engagementMetric?: number;
  detectedAt: string;
}

export interface SignalProvider {
  name: RawSignal['provider'];
  fetchSignals(since: Date): Promise<RawSignal[]>;
}

const TWEET_URL_REGEX =
  /https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/([A-Za-z0-9_]{1,30})\/status\/(\d{8,22})/gi;

export function extractTweetUrls(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(TWEET_URL_REGEX)) {
    const handle = match[1];
    const id = match[2];
    if (handle && id) {
      found.add(`https://x.com/${handle}/status/${id}`);
    }
  }
  return Array.from(found);
}
