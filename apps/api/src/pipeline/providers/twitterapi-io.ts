import { config } from '../../config.js';
import type { HydratedReceiptDraft } from '../../db/schema.js';
import { normalizeHandle, type Category } from '../../lib/slug.js';
import {
  detectParodyOrSatire,
  expandTcoLinksInText,
  sanitizeXHandleForLookup,
  sanitizeXSearchQuery,
} from '../editorial/enrichment-utils.js';
import type { EnrichedTweetEvidence } from '../editorial/types.js';
import {
  canSpendProviderBudget,
  canSpendTwitterInvestigationBudget,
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
  lang?: string;
  createdAt?: string;
  inReplyToId?: string | null;
  conversationId?: string | null;
  likeCount?: number;
  retweetCount?: number;
  replyCount?: number;
  viewCount?: number;
  bookmarkCount?: number;
  author?: {
    userName?: string;
    name?: string;
    description?: string;
    followers?: number;
    isBlueVerified?: boolean;
    verifiedType?: string;
    createdAt?: string;
  };
  entities?: {
    urls?: Array<{ url?: string; expanded_url?: string; unwound_url?: string }>;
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
      '(from:PopBase OR from:CultureCrave OR from:DiscussingFilm OR from:Dexerto OR from:DramaAlert OR from:ShamsCharania OR from:FabrizioRomano) min_faves:2500 -is:retweet within_time:3h',
  },
  {
    name: 'breaking-tech-markets',
    categoryHint: 'news_politics',
    query:
      '(from:BNOFeed OR from:unusual_whales OR from:WatcherGuru OR from:DiscloseTV OR from:KobeissiLetter OR from:techcrunch) (min_faves:2500 OR min_replies:350) -is:retweet within_time:3h',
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

export function normalizeTwitterApiIoEnrichedTweet(
  tweet: TwitterApiIoTweet,
): EnrichedTweetEvidence | null {
  if (!tweet.id || !tweet.text) return null;
  const username = tweet.author?.userName?.replace(/^@/, '') || 'i';
  const handle = normalizeHandle(username) ?? `@${username}`;
  const sourceUrl = tweet.url || `https://x.com/${username}/status/${tweet.id}`;

  const expandedMain = expandTcoLinksInText(tweet.text, tweet.entities?.urls);
  const quotedExpanded = tweet.quoted_tweet?.text
    ? expandTcoLinksInText(tweet.quoted_tweet.text, tweet.quoted_tweet.entities?.urls)
    : null;

  const quotedAuthor = tweet.quoted_tweet?.author?.userName
    ? normalizeHandle(tweet.quoted_tweet.author.userName)
    : null;

  const media = tweet.extendedEntities?.media ?? [];
  const mediaTypes: Array<'photo' | 'video' | 'animated_gif'> = [];
  const photoUrls: string[] = [];
  let hasVideo = false;
  for (const m of media) {
    if (m.type === 'video') {
      hasVideo = true;
      mediaTypes.push('video');
    } else if (m.type === 'animated_gif') {
      mediaTypes.push('animated_gif');
    } else if (m.media_url_https) {
      mediaTypes.push('photo');
      photoUrls.push(m.media_url_https);
    }
  }

  const conversationId = tweet.conversationId ? String(tweet.conversationId) : null;
  const inReplyToStatusId = tweet.inReplyToId ? String(tweet.inReplyToId) : null;

  const receipt: HydratedReceiptDraft = {
    platform: 'x',
    external_post_id: String(tweet.id),
    conversation_id: conversationId,
    author_handle: handle,
    author_name: tweet.author?.name || username,
    content_snapshot: expandedMain.text,
    quoted_handle: quotedAuthor,
    quoted_snapshot: quotedExpanded?.text ?? null,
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

  const authorBio = tweet.author?.description ?? null;
  const parody = detectParodyOrSatire(handle, authorBio);

  return {
    receipt,
    inReplyToStatusId,
    conversationId,
    expandedUrls: Array.from(
      new Set([...expandedMain.expandedUrls, ...(quotedExpanded?.expandedUrls ?? [])]),
    ),
    mediaTypes,
    photoUrls,
    hasVideo,
    lang: tweet.lang ?? null,
    authorBio,
    authorFollowers: typeof tweet.author?.followers === 'number' ? tweet.author.followers : null,
    authorVerifiedType:
      tweet.author?.verifiedType ?? (tweet.author?.isBlueVerified ? 'blue' : null),
    authorCreatedAt: parseIsoDateOrNull(tweet.author?.createdAt),
    parodyOrSatire: parody.parodyOrSatire,
    parodyReason: parody.reason,
  };
}

export function normalizeTwitterApiIoTweet(tweet: TwitterApiIoTweet): HydratedReceiptDraft | null {
  return normalizeTwitterApiIoEnrichedTweet(tweet)?.receipt ?? null;
}

function tweetToRawSignal(
  tweet: TwitterApiIoTweet,
  categoryHint?: Category,
): RawSignal | null {
  const enriched = normalizeTwitterApiIoEnrichedTweet(tweet);
  if (!enriched || !enriched.receipt.external_post_id) return null;
  const receipt = enriched.receipt;

  const likes = receipt.engagement_snapshot?.likes ?? 0;
  const reposts = receipt.engagement_snapshot?.reposts ?? 0;
  const replies = receipt.engagement_snapshot?.replies ?? 0;
  const bookmarks = receipt.engagement_snapshot?.bookmarks ?? 0;
  const views = receipt.engagement_snapshot?.views ?? 0;
  const engagementMetric =
    likes + reposts * 3 + replies * 5 + bookmarks * 2 + Math.floor(views / 1000);
  const replyToLikeRatio = Number((replies / Math.max(likes, 1)).toFixed(3));
  const postedMs = receipt.posted_at ? Date.parse(receipt.posted_at) : Number.NaN;
  const ageHours = Number.isNaN(postedMs)
    ? 2
    : Math.max(0.5, (Date.now() - postedMs) / (60 * 60 * 1000));
  const engagementVelocity = Math.round(engagementMetric / ageHours);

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
    summary: `${cleanText.slice(0, 260)}${quotedPart} (likes=${likes}, reposts=${reposts}, replies=${replies}, ratio=${replyToLikeRatio}, vel=${engagementVelocity}/h)`,
    url: receipt.source_url,
    candidateTweetUrls: candidateUrls,
    preHydratedReceipts: [receipt],
    preEnrichedTweets: [enriched],
    engagementMetric,
    replyToLikeRatio,
    engagementVelocity,
    commentCount: replies,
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

      // 2. High-Velocity Organic Viral Posts (1 page = 20 tweets)
      const viralLikes = await runAdvancedSearch(
        'lang:en min_faves:4000 -is:retweet within_time:3h',
        ctx.editionDate,
      );
      addTweets(viralLikes.tweets);

      // 3. Ratios, Controversies & Heated Backlash (1 page = 20 tweets)
      const ratiosBreaking = await runAdvancedSearch(
        'lang:en (min_replies:500 OR min_retweets:1000) -is:retweet within_time:3h',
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
          ? `${safeTrend} lang:en (min_faves:1500 OR min_replies:250) -is:retweet`
          : `"${safeTrend}" lang:en (min_faves:1500 OR min_replies:250) -is:retweet`;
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
export async function fetchTwitterApiIoEnrichedTweetsByIds(
  ids: string[],
  usageDate?: string,
): Promise<Map<string, EnrichedTweetEvidence>> {
  const result = new Map<string, EnrichedTweetEvidence>();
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
        const normalized = normalizeTwitterApiIoEnrichedTweet(tweet);
        if (normalized?.receipt.external_post_id) {
          result.set(normalized.receipt.external_post_id, normalized);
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

export async function fetchTwitterApiIoTweetsByIds(
  ids: string[],
  usageDate?: string,
): Promise<Map<string, HydratedReceiptDraft>> {
  const enriched = await fetchTwitterApiIoEnrichedTweetsByIds(ids, usageDate);
  const result = new Map<string, HydratedReceiptDraft>();
  for (const [id, item] of enriched) {
    result.set(id, item.receipt);
  }
  return result;
}

/**
 * Investigative X Search (Stage 2C) — strictly gated by the 50% TwitterAPI.io
 * investigation sub-budget lock so Stage 0 discovery is never blinded.
 */
export async function searchTwitterApiIoPosts(
  rawQuery: string,
  editionDate: string,
): Promise<EnrichedTweetEvidence[]> {
  if (!config.twitterApiIoKey) return [];
  if (await isProviderCircuitOpen('twitterapi_io')) return [];

  const subBudget = await canSpendTwitterInvestigationBudget(editionDate);
  if (!subBudget.allowed) {
    console.warn(
      `[pipeline:twitterapi_io] Investigation 50% sub-budget reached ($${subBudget.spentUsd.toFixed(4)} / $${subBudget.subCapUsd.toFixed(2)}); skipping search.`,
    );
    return [];
  }

  const safeQuery = sanitizeXSearchQuery(rawQuery);
  if (!safeQuery) return [];

  try {
    const res = await runAdvancedSearch(safeQuery, editionDate);
    return res.tweets
      .map((t) => normalizeTwitterApiIoEnrichedTweet(t))
      .filter((item): item is EnrichedTweetEvidence => Boolean(item));
  } catch (err) {
    await recordProviderFailure(
      'twitterapi_io',
      err instanceof Error ? err.message : String(err),
    );
    return [];
  }
}

/**
 * Thread Context Expansion (Stage 2A) — fetches parent/thread continuation tweets.
 */
export async function fetchTwitterApiIoThreadContext(
  tweetId: string,
  editionDate: string,
): Promise<EnrichedTweetEvidence[]> {
  if (!config.twitterApiIoKey || !/^\d{8,22}$/.test(tweetId)) return [];
  if (await isProviderCircuitOpen('twitterapi_io')) return [];

  const subBudget = await canSpendTwitterInvestigationBudget(editionDate);
  if (!subBudget.allowed) return [];

  try {
    const params = new URLSearchParams({ tweetId });
    const res = await fetch(`${TWITTERAPI_IO_BASE}/twitter/tweet/thread_context?${params.toString()}`, {
      headers: {
        'X-API-Key': config.twitterApiIoKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return [];

    const data = (await res.json()) as TwitterApiIoSearchResponse;
    const tweets = Array.isArray(data.tweets) ? data.tweets : [];
    const billedItems = Math.max(1, tweets.length);

    await recordProviderUsage({
      provider: 'twitterapi_io',
      usageDate: editionDate,
      requests: 1,
      itemsBilled: billedItems,
      estimatedCostUsd: billedItems * COST_PER_ITEM_USD,
    });
    await recordProviderSuccess('twitterapi_io');

    return tweets
      .map((t) => normalizeTwitterApiIoEnrichedTweet(t))
      .filter((item): item is EnrichedTweetEvidence => Boolean(item));
  } catch {
    return [];
  }
}

/**
 * Recent User Timeline Lookup (Stage 2C) — validates handle strictly against
 * `/^@?[A-Za-z0-9_]{1,15}$/` to block operator injection.
 */
export async function fetchTwitterApiIoUserLastTweets(
  rawHandle: string,
  editionDate: string,
): Promise<EnrichedTweetEvidence[]> {
  if (!config.twitterApiIoKey) return [];
  if (await isProviderCircuitOpen('twitterapi_io')) return [];

  const cleanHandle = sanitizeXHandleForLookup(rawHandle);
  if (!cleanHandle) return [];

  const subBudget = await canSpendTwitterInvestigationBudget(editionDate);
  if (!subBudget.allowed) return [];

  try {
    const params = new URLSearchParams({ userName: cleanHandle });
    const res = await fetch(`${TWITTERAPI_IO_BASE}/twitter/user/last_tweets?${params.toString()}`, {
      headers: {
        'X-API-Key': config.twitterApiIoKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return [];

    const data = (await res.json()) as {
      data?: { tweets?: TwitterApiIoTweet[] };
      tweets?: TwitterApiIoTweet[];
    };
    const tweets = Array.isArray(data.tweets)
      ? data.tweets
      : Array.isArray(data.data?.tweets)
        ? data.data.tweets
        : [];
    const billedItems = Math.max(1, tweets.length);

    await recordProviderUsage({
      provider: 'twitterapi_io',
      usageDate: editionDate,
      requests: 1,
      itemsBilled: billedItems,
      estimatedCostUsd: billedItems * COST_PER_ITEM_USD,
    });
    await recordProviderSuccess('twitterapi_io');

    return tweets
      .slice(0, 8)
      .map((t) => normalizeTwitterApiIoEnrichedTweet(t))
      .filter((item): item is EnrichedTweetEvidence => Boolean(item));
  } catch {
    return [];
  }
}
