import type { HydratedReceiptDraft, SignalProviderName } from '../../db/schema.js';
import type { Category } from '../../lib/slug.js';
import type { EnrichedTweetEvidence } from '../editorial/types.js';

export type PlatformFamily = 'x' | 'reddit' | 'google_trends' | 'rss';
export type SweepMode = 'fast' | 'grok_audit' | 'full';

export function providerToPlatformFamily(provider: SignalProviderName): PlatformFamily {
  switch (provider) {
    case 'twitterapi_io':
    case 'socialdata':
    case 'grok_x_search':
      return 'x';
    case 'reddit':
      return 'reddit';
    case 'google_trends':
      return 'google_trends';
    case 'rss':
      return 'rss';
  }
}

export interface SweepProviderContext {
  since: Date;
  editionDate: string;
  mode: SweepMode;
  todayHeadlines: string[];
  seenTrendsToday: Set<string>;
}

export interface RawSignal {
  provider: SignalProviderName;
  platformFamily: PlatformFamily;
  externalId: string;
  categoryHint?: Category;
  title: string;
  summary: string;
  url: string;
  candidateTweetUrls: string[];
  preHydratedReceipts?: HydratedReceiptDraft[];
  preEnrichedTweets?: EnrichedTweetEvidence[];
  engagementMetric?: number;
  /** Controversy/ratio indicator: replies / max(likes, 1) on X or comments / max(score, 1) on Reddit */
  replyToLikeRatio?: number;
  /** Engagement velocity per hour since posted (measures breakout speed) */
  engagementVelocity?: number;
  /** Parsed search volume traffic (e.g. Google Trends <ht:approx_traffic>) */
  searchTrafficVolume?: number;
  /** Discussion volume (X replies or Reddit comment count) */
  commentCount?: number;
  /** Mainstream wire feeds used to corroborate hot X/Trends stories without triggering standalone routine wire posts */
  isCorroborationOnly?: boolean;
  detectedAt: string;
}

export interface SignalProvider {
  name: SignalProviderName;
  fetchSignals(ctx: SweepProviderContext): Promise<RawSignal[]>;
}

/**
 * Matches standard https://x.com/<handle>/status/<id>, https://twitter.com/<handle>/status/<id>,
 * https://x.com/i/status/<id>, and https://x.com/i/web/status/<id>.
 */
export const STATUS_ID_REGEX =
  /https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/(?:([A-Za-z0-9_]{1,30})|i\/web)\/status\/(\d{8,22})/i;

const TWEET_URL_GLOBAL_REGEX =
  /https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/(?:([A-Za-z0-9_]{1,30})|i\/web)\/status\/(\d{8,22})/gi;

export function parseTweetUrl(url: string): { handle: string | null; id: string } | null {
  const match = url.match(STATUS_ID_REGEX);
  const id = match?.[2];
  if (!id) return null;
  const rawHandle = match[1];
  const handle =
    rawHandle && rawHandle.toLowerCase() !== 'i' ? `@${rawHandle}` : null;
  return { handle, id };
}

export function extractTweetUrls(text: string): string[] {
  const seenIds = new Set<string>();
  const found: string[] = [];
  for (const match of text.matchAll(TWEET_URL_GLOBAL_REGEX)) {
    const rawHandle = match[1];
    const id = match[2];
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const segment = rawHandle && rawHandle.toLowerCase() !== 'i' ? rawHandle : 'i';
    found.push(`https://x.com/${segment}/status/${id}`);
  }
  return found;
}
