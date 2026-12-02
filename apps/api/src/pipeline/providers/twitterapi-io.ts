import { config } from '../../config.js';
import type { HydratedReceiptDraft } from '../../db/schema.js';
import { normalizeHandle, type Category } from '../../lib/slug.js';
import {
  canSpendProviderBudget,
  isProviderCircuitOpen,
  recordProviderFailure,
  recordProviderSuccess,
  recordProviderUsage,
  recordSeenTrendsToday,
} from '../state.js';
import {
  extractTweetUrls,
  type RawSignal,
  type SignalProvider,
  type SweepProviderContext,
} from './types.js';

const TWITTERAPI_IO_BASE = 'https://api.twitterapi.io';
const COST_PER_ITEM_USD = 0.00015; // $0.15 per 1,000 items (15 credits/item)

interface TwitterApiIoTweet {
  id?: string;
  url?: string;
  text?: string;
  createdAt?: string;
  likeCount?: number;
  retweetCount?: number;
  replyCount?: number;
  viewCount?: number;
  bookmarkCount?: number;
  author?: {
    userName?: string;
    name?: string;
  };
  quoted_tweet?: TwitterApiIoTweet | null;
  extendedEntities?: {
    media?: Array<{
      type?: string;
      media_url_https?: string;
    }>;
  };
}

interface TwitterApiIoSearchResponse {
  tweets?: TwitterApiIoTweet[];
}

interface TwitterApiIoTrendsResponse {
  trends?: Array<{
    name?: string;
    target?: { query?: string };
    meta_description?: string;
  }>;
}

const BEAT_ANCHOR_BATCHES: Array<{
  name: string;
  categoryHint: Category;
  query: string;
}> = [
  {
    name: 'culture-creators-sports',
    categoryHint: 'pop_culture',
    query:
      '(from:PopBase OR from:CultureCrave OR from:DiscussingFilm OR from:Dexerto OR from:ShamsCharania OR from:FabrizioRomano) min_faves:1000 -is:retweet within_time:3h',
  },
  {
    name: 'news-tech-business',
    categoryHint: 'news_politics',
    query:
      '(from:AP OR from:Reuters OR from:BNOFeed OR from:unusual_whales OR from:WatcherGuru) min_faves:1000 -is:retweet within_time:3h',
  },
];

function extractPrimaryMediaUrl(tweet: TwitterApiIoTweet): string | null {
  const media = tweet.extendedEntities?.media ?? [];
  for (const m of media) {
    if (
      m.media_url_https &&
      (m.type === 'photo' || m.type === 'video' || m.type === 'animated_gif' || !m.type)
    ) {
      return m.media_url_https;
    }
  }
  return null;
}

function parseIsoDateOrNull(raw: string | undefined): string | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

export function normalizeTwitterApiIoTweet(tweet: TwitterApiIoTweet): HydratedReceiptDraft | null {
  if (!tweet.id || !tweet.text) return null;
  const username = tweet.author?.userName?.replace(/^@/, '') || 'i';
  const handle = normalizeHandle(username) ?? `@${username}`;
  const sourceUrl = tweet.url || `https://x.com/${username}/status/${tweet.id}`;

  const quotedAuthor = tweet.quoted_tweet?.author?.userName
    ? normalizeHandle(tweet.quoted_tweet.author.userName)
    : null;

  return {
    platform: 'x',
    external_post_id: String(tweet.id),
    author_handle: handle,
    author_name: tweet.author?.name || username,
    content_snapshot: tweet.text,
    quoted_handle: quotedAuthor,
    quoted_snapshot: tweet.quoted_tweet?.text ?? null,
    media_url: extractPrimaryMediaUrl(tweet),
    source_url: sourceUrl,
    engagement_snapshot: {
      likes: typeof tweet.likeCount === 'number' ? tweet.likeCount : undefined,
      reposts: typeof tweet.retweetCount === 'number' ? tweet.retweetCount : undefined,
      replies: typeof tweet.replyCount === 'number' ? tweet.replyCount : undefined,
      views: typeof tweet.viewCount === 'number' ? tweet.viewCount : undefined,
      bookmarks: typeof tweet.bookmarkCount === 'number' ? tweet.bookmarkCount : undefined,
    },
    is_deleted: false,
    posted_at: parseIsoDateOrNull(tweet.createdAt),
  };
}

function tweetToRawSignal(
  tweet: TwitterApiIoTweet,
  categoryHint?: Category,
): RawSignal | null {
  const receipt = normalizeTwitterApiIoTweet(tweet);
  if (!receipt || !receipt.external_post_id) return null;

  const likes = receipt.engagement_snapshot?.likes ?? 0;
  const reposts = receipt.engagement_snapshot?.reposts ?? 0;
  const replies = receipt.engagement_snapshot?.replies ?? 0;
  const engagementMetric = likes + reposts * 3 + replies * 4;

  const cleanText = receipt.content_snapshot.replace(/\s+/g, ' ').trim();
  const quotedPart = receipt.quoted_snapshot
    ? ` [Quoting ${receipt.quoted_handle ?? 'post'}: ${receipt.quoted_snapshot.replace(/\s+/g, ' ').slice(0, 180)}]`
    : '';

  const extraUrls = extractTweetUrls(receipt.content_snapshot);
  const candidateUrls = Array.from(new Set([receipt.source_url, ...extraUrls]));

  return {
    provider: 'twitterapi_io',
    platformFamily: 'x',
    externalId: `tio-${receipt.external_post_id}`,
    categoryHint,
    title: `${receipt.author_handle}: ${cleanText.slice(0, 140)}`,
    summary: `${cleanText.slice(0, 260)}${quotedPart} (likes=${likes}, reposts=${reposts}, replies=${replies})`,
    url: receipt.source_url,
    candidateTweetUrls: candidateUrls,
    preHydratedReceipts: [receipt],
    engagementMetric,
    detectedAt: receipt.posted_at ?? new Date().toISOString(),
  };
}

async function runAdvancedSearch(
  query: string,
  editionDate: string,
): Promise<{ tweets: TwitterApiIoTweet[]; ok: boolean }> {
  const budget = await canSpendProviderBudget('twitterapi_io', { usageDate: editionDate });
  if (!budget.allowed) {
    console.warn(
      `[pipeline:twitterapi_io] Daily cap reached ($${budget.spentUsd.toFixed(4)} / $${budget.capUsd.toFixed(2)}); skipping query.`,
    );
    return { tweets: [], ok: true };
  }

  const params = new URLSearchParams({
    query,
    queryType: 'Top',
  });

  const res = await fetch(`${TWITTERAPI_IO_BASE}/twitter/tweet/advanced_search?${params.toString()}`, {
    headers: {
      'X-API-Key': config.twitterApiIoKey,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    const errText = (await res.text()).slice(0, 240);
    throw new Error(`TwitterAPI.io search HTTP ${res.status}: ${errText}`);
  }

  const data = (await res.json()) as TwitterApiIoSearchResponse;
  const tweets = Array.isArray(data.tweets) ? data.tweets : [];
  // Minimum 15 credits ($0.00015) even when 0 tweets returned
  const billedItems = Math.max(1, tweets.length);
  await recordProviderUsage({
    provider: 'twitterapi_io',
    usageDate: editionDate,
    requests: 1,
    itemsBilled: billedItems,
    estimatedCostUsd: billedItems * COST_PER_ITEM_USD,
  });

  return { tweets, ok: true };
}

async function fetchUsTrends(editionDate: string): Promise<string[]> {
  const budget = await canSpendProviderBudget('twitterapi_io', { usageDate: editionDate });
  if (!budget.allowed) return [];

  const params = new URLSearchParams({
    woeid: '23424977', // United States
    count: '15', // Clamped to avoid default 30-item billing
  });

  const res = await fetch(`${TWITTERAPI_IO_BASE}/twitter/trends?${params.toString()}`, {
    headers: {
      'X-API-Key': config.twitterApiIoKey,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(12_000),
  });

  if (!res.ok) {
    const errText = (await res.text()).slice(0, 240);
    throw new Error(`TwitterAPI.io trends HTTP ${res.status}: ${errText}`);
  }

  const data = (await res.json()) as TwitterApiIoTrendsResponse;
  const rawTrends = Array.isArray(data.trends) ? data.trends.slice(0, 15) : [];
  const billedItems = Math.max(1, rawTrends.length);
  await recordProviderUsage({
    provider: 'twitterapi_io',
    usageDate: editionDate,
    requests: 1,
    itemsBilled: billedItems,
    estimatedCostUsd: billedItems * COST_PER_ITEM_USD,
  });

  return rawTrends
    .map((t) => (t.name ?? t.target?.query ?? '').trim())
    .filter((name) => name.length >= 3 && name.length <= 60);
}

function isTrendAlreadyCovered(trend: string, todayHeadlines: string[]): boolean {
  const norm = trend.toLowerCase().replace(/^#/, '').trim();
  if (norm.length < 3) return true;
  return todayHeadlines.some((h) => h.toLowerCase().includes(norm));
}

export class TwitterApiIoProvider implements SignalProvider {
  public readonly name = 'twitterapi_io' as const;

  async fetchSignals(ctx: SweepProviderContext): Promise<RawSignal[]> {
    if (!config.twitterApiIoKey) {
      return [];
    }

    if (await isProviderCircuitOpen('twitterapi_io')) {
      console.warn('[pipeline:twitterapi_io] Circuit breaker OPEN; skipping discovery.');
      throw new Error('TwitterAPI.io circuit breaker open');
    }

    const budget = await canSpendProviderBudget('twitterapi_io', { usageDate: ctx.editionDate });
    if (!budget.allowed) {
      console.warn(
        `[pipeline:twitterapi_io] Daily cap reached ($${budget.spentUsd.toFixed(4)}/$${budget.capUsd.toFixed(2)}).`,
      );
      return [];
    }

    const byTweetId = new Map<string, RawSignal>();
    const addTweets = (tweets: TwitterApiIoTweet[], categoryHint?: Category) => {
      for (const t of tweets) {
        const sig = tweetToRawSignal(t, categoryHint);
        if (!sig) continue;
        const id = sig.preHydratedReceipts?.[0]?.external_post_id ?? sig.externalId;
        if (!byTweetId.has(id)) {
          byTweetId.set(id, sig);
        }
      }
    };

    try {
      // 1. US Top 15 Trends (clamped)
      const trends = await fetchUsTrends(ctx.editionDate);

      // 2. Organic Viral Likes (1 page = 20 tweets)
      const viralLikes = await runAdvancedSearch(
        'lang:en min_faves:2500 -is:retweet within_time:3h',
        ctx.editionDate,
      );
      addTweets(viralLikes.tweets);

      // 3. Ratios & Early Breaking News (1 page = 20 tweets)
      const ratiosBreaking = await runAdvancedSearch(
        'lang:en (min_replies:400 OR min_retweets:600) -is:retweet within_time:3h',
        ctx.editionDate,
      );
      addTweets(ratiosBreaking.tweets);

      // 4. Beat Anchor Batches (2 pages max = 40 tweets)
      for (const batch of BEAT_ANCHOR_BATCHES) {
        const res = await runAdvancedSearch(batch.query, ctx.editionDate);
        addTweets(res.tweets, batch.categoryHint);
      }

      // 5. Novel Trend Deepening (max 2 newly emerging trends/sweep = 40 tweets max)
      const novelTrends: string[] = [];
      for (const trend of trends) {
        const norm = trend.toLowerCase();
        if (ctx.seenTrendsToday.has(norm)) continue;
        if (isTrendAlreadyCovered(trend, ctx.todayHeadlines)) continue;
        novelTrends.push(trend);
        if (novelTrends.length >= 2) break;
      }

      const queriedTrends: string[] = [];
      for (const trend of novelTrends) {
        const safeTrend = trend.replace(/"/g, '').trim();
        if (!safeTrend) continue;
        const trendQuery = safeTrend.startsWith('#')
          ? `${safeTrend} lang:en min_faves:500 -is:retweet`
          : `"${safeTrend}" lang:en min_faves:500 -is:retweet`;
        const res = await runAdvancedSearch(trendQuery, ctx.editionDate);
        addTweets(res.tweets);
        queriedTrends.push(safeTrend);
      }

      if (queriedTrends.length > 0) {
        await recordSeenTrendsToday(ctx.editionDate, queriedTrends);
      }

      await recordProviderSuccess('twitterapi_io');
      return Array.from(byTweetId.values());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await recordProviderFailure('twitterapi_io', msg);
      throw err;
    }
  }
}

/**
 * Tier 1 Batch Hydration via TwitterAPI.io (up to 50 tweet IDs in a single request).
 */
export async function fetchTwitterApiIoTweetsByIds(
  ids: string[],
  usageDate?: string,
): Promise<Map<string, HydratedReceiptDraft>> {
  const result = new Map<string, HydratedReceiptDraft>();
  if (!config.twitterApiIoKey || ids.length === 0) return result;
  if (await isProviderCircuitOpen('twitterapi_io')) return result;

  const budget = await canSpendProviderBudget('twitterapi_io', { usageDate });
  if (!budget.allowed) return result;

  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 50) {
    chunks.push(ids.slice(i, i + 50));
  }

  for (const chunk of chunks) {
    try {
      const params = new URLSearchParams({ tweet_ids: chunk.join(',') });
      const res = await fetch(`${TWITTERAPI_IO_BASE}/twitter/tweets?${params.toString()}`, {
        headers: {
          'X-API-Key': config.twitterApiIoKey,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
      });

      if (!res.ok) {
        const errText = (await res.text()).slice(0, 200);
        await recordProviderFailure('twitterapi_io', `Batch hydrate HTTP ${res.status}: ${errText}`);
        break;
      }

      const data = (await res.json()) as TwitterApiIoSearchResponse;
      const tweets = Array.isArray(data.tweets) ? data.tweets : [];
      const billedItems = Math.max(1, tweets.length);

      await recordProviderUsage({
        provider: 'twitterapi_io',
        usageDate,
        requests: 1,
        itemsBilled: billedItems,
        estimatedCostUsd: billedItems * COST_PER_ITEM_USD,
      });

      for (const tweet of tweets) {
        const normalized = normalizeTwitterApiIoTweet(tweet);
        if (normalized?.external_post_id) {
          result.set(normalized.external_post_id, normalized);
        }
      }
      await recordProviderSuccess('twitterapi_io');
    } catch (err) {
      await recordProviderFailure(
        'twitterapi_io',
        err instanceof Error ? err.message : String(err),
      );
      break;
    }
  }

  return result;
}
