import { config } from '../../config.js';
import type { Category } from '../../lib/slug.js';
import {
  isProviderCircuitOpen,
  recordProviderFailure,
  recordProviderSuccess,
} from '../state.js';
import {
  extractTweetUrls,
  type RawSignal,
  type SignalProvider,
  type SweepProviderContext,
} from './types.js';

const SUBREDDIT_FEEDS: Array<{ sub: string; category: Category }> = [
  { sub: 'OutOfTheLoop', category: 'memes_viral' },
  { sub: 'PopCultureChat', category: 'pop_culture' },
  { sub: 'Fauxmoi', category: 'pop_culture' },
  { sub: 'LivestreamFail', category: 'creators_drama' },
  { sub: 'SubredditDrama', category: 'creators_drama' },
  { sub: 'news', category: 'news_politics' },
  { sub: 'technology', category: 'tech_ai' },
  { sub: 'nba', category: 'sports' },
];

const USER_AGENT = 'web:xhappening-wire-bot:v2.0 (by /u/xhappening_wire)';

interface RedditListing {
  data?: {
    children?: Array<{
      data?: {
        id?: string;
        title?: string;
        selftext?: string;
        url?: string;
        permalink?: string;
        score?: number;
        num_comments?: number;
        created_utc?: number;
        stickied?: boolean;
      };
    }>;
  };
}

let cachedToken: { accessToken: string; expiresAtMs: number } | null = null;

async function getRedditOAuthToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAtMs > Date.now() + 60_000) {
    return cachedToken.accessToken;
  }

  const basicAuth = Buffer.from(
    `${config.redditClientId}:${config.redditClientSecret}`,
    'utf8',
  ).toString('base64');

  const res = await fetch('https://www.reddit.com/api/v1/access_token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basicAuth}`,
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ grant_type: 'client_credentials' }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    throw new Error(`Reddit OAuth2 token HTTP ${res.status}: ${(await res.text()).slice(0, 180)}`);
  }

  const json = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!json.access_token) {
    throw new Error('Reddit OAuth2 response missing access_token');
  }

  const ttlSec = typeof json.expires_in === 'number' ? json.expires_in : 3600;
  cachedToken = {
    accessToken: json.access_token,
    expiresAtMs: Date.now() + ttlSec * 1000,
  };
  return cachedToken.accessToken;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class RedditProvider implements SignalProvider {
  public readonly name = 'reddit' as const;

  async fetchSignals(ctx: SweepProviderContext): Promise<RawSignal[]> {
    if (!config.redditClientId || !config.redditClientSecret) {
      // Unauthenticated reddit.com/.json gets 403-blocked on cloud datacenter IPs (e.g. Railway).
      // Cleanly disabled until official OAuth2 credentials are configured.
      return [];
    }

    if (await isProviderCircuitOpen('reddit')) {
      console.warn('[pipeline:reddit] Circuit breaker OPEN; skipping.');
      return [];
    }

    const sinceEpoch = Math.floor(ctx.since.getTime() / 1000) - 60 * 60 * 6; // 6h grace window
    const signals: RawSignal[] = [];

    try {
      const token = await getRedditOAuthToken();

      for (const [idx, { sub, category }] of SUBREDDIT_FEEDS.entries()) {
        if (idx > 0) await sleep(250);

        const res = await fetch(`https://oauth.reddit.com/r/${sub}/hot?limit=8`, {
          headers: {
            Authorization: `Bearer ${token}`,
            'User-Agent': USER_AGENT,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(10_000),
        });

        if (res.status === 401) {
          cachedToken = null;
          throw new Error('Reddit OAuth2 bearer token rejected (401)');
        }
        if (res.status === 429 || res.status >= 500) {
          throw new Error(`Reddit OAuth2 HTTP ${res.status} on r/${sub}`);
        }
        if (!res.ok) continue;

        const json = (await res.json()) as RedditListing;
        const posts = json.data?.children ?? [];

        for (const child of posts) {
          const post = child.data;
          if (!post || post.stickied || !post.id || !post.title) continue;
          if ((post.created_utc ?? 0) < sinceEpoch) continue;
          const score = post.score ?? 0;
          const numComments = post.num_comments ?? 0;
          // Require genuine breakout heat: high upvotes OR high controversy comment volume
          if (score < 500 && numComments < 180) continue;

          const bodyText = `${post.title} ${post.selftext ?? ''} ${post.url ?? ''}`;
          const tweetUrls = extractTweetUrls(bodyText);
          const replyToLikeRatio = Number((numComments / Math.max(score, 1)).toFixed(3));
          const ageHours = post.created_utc
            ? Math.max(0.5, (Date.now() / 1000 - post.created_utc) / 3600)
            : 2;
          const engagementMetric = score + numComments * 3;
          signals.push({
            provider: 'reddit',
            platformFamily: 'reddit',
            externalId: `reddit-${post.id}`,
            categoryHint: category,
            title: post.title.slice(0, 220),
            summary: `${(post.selftext || post.title).slice(0, 260)} (score=${score}, comments=${numComments})`,
            url: post.permalink ? `https://www.reddit.com${post.permalink}` : (post.url ?? ''),
            candidateTweetUrls: tweetUrls,
            engagementMetric,
            commentCount: numComments,
            replyToLikeRatio,
            engagementVelocity: Math.round(engagementMetric / ageHours),
            detectedAt: post.created_utc
              ? new Date(post.created_utc * 1000).toISOString()
              : new Date().toISOString(),
          });
        }
      }

      await recordProviderSuccess('reddit');
      return signals;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await recordProviderFailure('reddit', msg);
      console.warn('[pipeline:reddit] Fetch failed:', msg);
      return signals;
    }
  }
}
