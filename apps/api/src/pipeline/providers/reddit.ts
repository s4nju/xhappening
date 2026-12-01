import type { Category } from '../../lib/slug.js';
import { extractTweetUrls, type RawSignal, type SignalProvider } from './types.js';

const SUBREDDIT_FEEDS: Array<{ sub: string; category: Category }> = [
  { sub: 'OutOfTheLoop', category: 'memes_viral' },
  { sub: 'PopCultureChat', category: 'pop_culture' },
  { sub: 'Fauxmoi', category: 'pop_culture' },
  { sub: 'SubredditDrama', category: 'creators_drama' },
  { sub: 'LivestreamFail', category: 'creators_drama' },
  { sub: 'news', category: 'news_politics' },
  { sub: 'technology', category: 'tech_ai' },
  { sub: 'nba', category: 'sports' },
];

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
        created_utc?: number;
        stickied?: boolean;
      };
    }>;
  };
}

export class RedditProvider implements SignalProvider {
  public readonly name = 'reddit' as const;

  async fetchSignals(since: Date): Promise<RawSignal[]> {
    const sinceEpoch = Math.floor(since.getTime() / 1000) - 60 * 60 * 8; // 8h grace window
    const signals: RawSignal[] = [];

    const results = await Promise.allSettled(
      SUBREDDIT_FEEDS.map(async ({ sub, category }) => {
        const res = await fetch(`https://www.reddit.com/r/${sub}/hot.json?limit=8`, {
          headers: {
            'User-Agent': 'xhappening-wire-bot/1.0 (+https://xhappening.com)',
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return [];
        const json = (await res.json()) as RedditListing;
        const posts = json.data?.children ?? [];
        const matched: RawSignal[] = [];

        for (const child of posts) {
          const post = child.data;
          if (!post || post.stickied || !post.id || !post.title) continue;
          if ((post.created_utc ?? 0) < sinceEpoch) continue;
          if ((post.score ?? 0) < 150) continue;

          const bodyText = `${post.title} ${post.selftext ?? ''} ${post.url ?? ''}`;
          const tweetUrls = extractTweetUrls(bodyText);
          matched.push({
            provider: 'reddit',
            externalId: `reddit-${post.id}`,
            categoryHint: category,
            title: post.title.slice(0, 220),
            summary: (post.selftext || post.title).slice(0, 400),
            url: post.permalink ? `https://www.reddit.com${post.permalink}` : (post.url ?? ''),
            candidateTweetUrls: tweetUrls,
            engagementMetric: post.score ?? 0,
            detectedAt: post.created_utc
              ? new Date(post.created_utc * 1000).toISOString()
              : new Date().toISOString(),
          });
        }
        return matched;
      }),
    );

    for (const r of results) {
      if (r.status === 'fulfilled') {
        signals.push(...r.value);
      }
    }

    return signals;
  }
}
