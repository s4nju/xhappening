import { config } from '../../config.js';
import type { HydratedReceiptDraft } from '../../db/schema.js';
import { normalizeHandle, type Category } from '../../lib/slug.js';
import {
  detectParodyOrSatire,
  expandTcoLinksInText,
  sanitizeXSearchQuery,
} from '../editorial/enrichment-utils.js';
import type { EnrichedTweetEvidence } from '../editorial/types.js';
import {
  canSpendProviderBudget,
  isProviderCircuitOpen,
  recordProviderFailure,
  recordProviderSuccess,
  recordProviderUsage,
} from '../state.js';
import {
  extractTweetUrls,
  type RawSignal,
  type SignalProvider,
  type SweepProviderContext,
} from './types.js';

const SOCIALDATA_BASE = 'https://api.socialdata.tools';
const COST_PER_TWEET_USD = 0.0002; // $0.20 per 1,000 tweets

interface SocialDataTweet {
  id_str?: string;
  id?: string | number;
  full_text?: string;
  text?: string;
  lang?: string;
  tweet_created_at?: string;
  created_at?: string;
  in_reply_to_status_id_str?: string | null;
  conversation_id_str?: string | null;
  favorite_count?: number;
  retweet_count?: number;
  reply_count?: number;
  views_count?: number;
  bookmark_count?: number;
  user?: {
    screen_name?: string;
    name?: string;
    description?: string;
    followers_count?: number;
    verified?: boolean;
    created_at?: string;
  };
  quoted_status?: SocialDataTweet | null;
  entities?: {
    urls?: Array<{ url?: string; expanded_url?: string; unwound_url?: string }>;
    media?: Array<{ type?: string; media_url_https?: string }>;
  };
  extended_entities?: {
    media?: Array<{ type?: string; media_url_https?: string }>;
  };
}

interface SocialDataSearchResponse {
  tweets?: SocialDataTweet[];
}

const FAILOVER_QUERIES: Array<{ query: string; categoryHint?: Category }> = [
  { query: 'lang:en min_faves:4000 -is:retweet within_time:3h' },
  { query: 'lang:en (min_replies:500 OR min_retweets:1000) -is:retweet within_time:3h' },
  {
    categoryHint: 'pop_culture',
    query:
      '(from:PopBase OR from:CultureCrave OR from:DiscussingFilm OR from:Dexerto OR from:DramaAlert OR from:ShamsCharania OR from:FabrizioRomano) min_faves:2500 -is:retweet within_time:3h',
  },
  {
    categoryHint: 'news_politics',
    query:
      '(from:BNOFeed OR from:unusual_whales OR from:WatcherGuru OR from:DiscloseTV OR from:KobeissiLetter) (min_faves:2500 OR min_replies:350) -is:retweet within_time:3h',
  },
];

function parseIsoOrNull(raw?: string): string | null {
  if (!raw) return null;
  const ts = Date.parse(raw);
  return Number.isNaN(ts) ? null : new Date(ts).toISOString();
}

export function normalizeSocialDataEnrichedTweet(
  tweet: SocialDataTweet,
): EnrichedTweetEvidence | null {
  const id = tweet.id_str ?? (tweet.id !== undefined ? String(tweet.id) : null);
  const rawText = tweet.full_text ?? tweet.text;
  if (!id || !rawText) return null;

  const screenName = tweet.user?.screen_name?.replace(/^@/, '') || 'i';
  const handle = normalizeHandle(screenName) ?? `@${screenName}`;
  const expandedMain = expandTcoLinksInText(rawText, tweet.entities?.urls);
  const rawQuoted = tweet.quoted_status?.full_text ?? tweet.quoted_status?.text ?? null;
  const quotedExpanded = rawQuoted
    ? expandTcoLinksInText(rawQuoted, tweet.quoted_status?.entities?.urls)
    : null;

  const quotedHandle = tweet.quoted_status?.user?.screen_name
    ? normalizeHandle(tweet.quoted_status.user.screen_name)
    : null;

  const mediaList = tweet.extended_entities?.media ?? tweet.entities?.media ?? [];
  const mediaTypes: Array<'photo' | 'video' | 'animated_gif'> = [];
  const photoUrls: string[] = [];
  let hasVideo = false;
  for (const m of mediaList) {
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

  const mediaUrl = photoUrls[0] ?? mediaList[0]?.media_url_https ?? null;
  const conversationId = tweet.conversation_id_str ? String(tweet.conversation_id_str) : null;

  const receipt: HydratedReceiptDraft = {
    platform: 'x',
    external_post_id: id,
    conversation_id: conversationId,
    author_handle: handle,
    author_name: tweet.user?.name || screenName,
    content_snapshot: expandedMain.text,
    quoted_handle: quotedHandle,
    quoted_snapshot: quotedExpanded?.text ?? null,
    media_url: mediaUrl,
    source_url: `https://x.com/${screenName}/status/${id}`,
    engagement_snapshot: {
      likes: tweet.favorite_count,
      reposts: tweet.retweet_count,
      replies: tweet.reply_count,
      views: tweet.views_count,
      bookmarks: tweet.bookmark_count,
    },
    is_deleted: false,
    posted_at: parseIsoOrNull(tweet.tweet_created_at ?? tweet.created_at),
  };

  const authorBio = tweet.user?.description ?? null;
  const parody = detectParodyOrSatire(handle, authorBio);

  return {
    receipt,
    inReplyToStatusId: tweet.in_reply_to_status_id_str ? String(tweet.in_reply_to_status_id_str) : null,
    conversationId,
    expandedUrls: Array.from(
      new Set([...expandedMain.expandedUrls, ...(quotedExpanded?.expandedUrls ?? [])]),
    ),
    mediaTypes,
    photoUrls,
    hasVideo,
    lang: tweet.lang ?? null,
    authorBio,
    authorFollowers: typeof tweet.user?.followers_count === 'number' ? tweet.user.followers_count : null,
    authorVerifiedType: tweet.user?.verified ? 'verified' : null,
    authorCreatedAt: parseIsoOrNull(tweet.user?.created_at),
    parodyOrSatire: parody.parodyOrSatire,
    parodyReason: parody.reason,
  };
}

export function normalizeSocialDataTweet(tweet: SocialDataTweet): HydratedReceiptDraft | null {
  return normalizeSocialDataEnrichedTweet(tweet)?.receipt ?? null;
}

export class SocialDataProvider implements SignalProvider {
  public readonly name = 'socialdata' as const;

  async fetchSignals(ctx: SweepProviderContext): Promise<RawSignal[]> {
    if (!config.socialDataApiKey) return [];
    if (await isProviderCircuitOpen('socialdata')) {
      throw new Error('SocialData circuit breaker open');
    }

    const budget = await canSpendProviderBudget('socialdata', { usageDate: ctx.editionDate });
    if (!budget.allowed) {
      console.warn(
        `[pipeline:socialdata] Daily cap reached ($${budget.spentUsd.toFixed(4)}/$${budget.capUsd.toFixed(2)}).`,
      );
      return [];
    }

    const byTweetId = new Map<string, RawSignal>();

    try {
      for (const item of FAILOVER_QUERIES) {
        const check = await canSpendProviderBudget('socialdata', { usageDate: ctx.editionDate });
        if (!check.allowed) break;

        const params = new URLSearchParams({
          query: item.query,
          type: 'Top',
        });

        const res = await fetch(`${SOCIALDATA_BASE}/twitter/search?${params.toString()}`, {
          headers: {
            Authorization: `Bearer ${config.socialDataApiKey}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(15_000),
        });

        if (!res.ok) {
          const errText = (await res.text()).slice(0, 200);
          throw new Error(`SocialData HTTP ${res.status}: ${errText}`);
        }

        const data = (await res.json()) as SocialDataSearchResponse;
        const tweets = Array.isArray(data.tweets) ? data.tweets : [];
        if (tweets.length > 0) {
          await recordProviderUsage({
            provider: 'socialdata',
            usageDate: ctx.editionDate,
            requests: 1,
            itemsBilled: tweets.length,
            estimatedCostUsd: tweets.length * COST_PER_TWEET_USD,
          });
        }

        for (const t of tweets) {
          const enriched = normalizeSocialDataEnrichedTweet(t);
          if (!enriched?.receipt.external_post_id || byTweetId.has(enriched.receipt.external_post_id)) continue;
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

          byTweetId.set(receipt.external_post_id!, {
            provider: 'socialdata',
            platformFamily: 'x',
            externalId: `sd-${receipt.external_post_id}`,
            categoryHint: item.categoryHint,
            title: `${receipt.author_handle}: ${cleanText.slice(0, 140)}`,
            summary: `${cleanText.slice(0, 260)}${quotedPart} (likes=${likes}, reposts=${reposts}, replies=${replies}, ratio=${replyToLikeRatio}, vel=${engagementVelocity}/h)`,
            url: receipt.source_url,
            candidateTweetUrls: Array.from(
              new Set([receipt.source_url, ...extractTweetUrls(receipt.content_snapshot)]),
            ),
            preHydratedReceipts: [receipt],
            preEnrichedTweets: [enriched],
            engagementMetric,
            replyToLikeRatio,
            engagementVelocity,
            commentCount: replies,
            detectedAt: receipt.posted_at ?? new Date().toISOString(),
          });
        }
      }

      await recordProviderSuccess('socialdata');
      return Array.from(byTweetId.values());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await recordProviderFailure('socialdata', msg);
      throw err;
    }
  }
}

/**
 * Tier 2 Hydration via SocialData.tools ($0.0002/tweet, failed fetches cost $0).
 */
export async function fetchSocialDataEnrichedTweetsByIds(
  ids: string[],
  usageDate?: string,
): Promise<Map<string, EnrichedTweetEvidence>> {
  const result = new Map<string, EnrichedTweetEvidence>();
  if (!config.socialDataApiKey || ids.length === 0) return result;
  if (await isProviderCircuitOpen('socialdata')) return result;

  for (const id of ids) {
    const budget = await canSpendProviderBudget('socialdata', { usageDate });
    if (!budget.allowed) break;

    try {
      const res = await fetch(`${SOCIALDATA_BASE}/twitter/tweets/${encodeURIComponent(id)}`, {
        headers: {
          Authorization: `Bearer ${config.socialDataApiKey}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10_000),
      });

      if (!res.ok) {
        if (res.status >= 500 || res.status === 429) {
          await recordProviderFailure('socialdata', `Hydrate HTTP ${res.status}`);
          break;
        }
        continue;
      }

      const tweet = (await res.json()) as SocialDataTweet;
      const normalized = normalizeSocialDataEnrichedTweet(tweet);
      if (normalized?.receipt.external_post_id) {
        result.set(normalized.receipt.external_post_id, normalized);
        await recordProviderUsage({
          provider: 'socialdata',
          usageDate,
          requests: 1,
          itemsBilled: 1,
          estimatedCostUsd: COST_PER_TWEET_USD,
        });
        await recordProviderSuccess('socialdata');
      }
    } catch (err) {
      await recordProviderFailure('socialdata', err instanceof Error ? err.message : String(err));
      break;
    }
  }

  return result;
}

export async function fetchSocialDataTweetsByIds(
  ids: string[],
  usageDate?: string,
): Promise<Map<string, HydratedReceiptDraft>> {
  const enriched = await fetchSocialDataEnrichedTweetsByIds(ids, usageDate);
  const result = new Map<string, HydratedReceiptDraft>();
  for (const [id, item] of enriched) {
    result.set(id, item.receipt);
  }
  return result;
}

export async function searchSocialDataPosts(
  rawQuery: string,
  editionDate: string,
): Promise<EnrichedTweetEvidence[]> {
  if (!config.socialDataApiKey) return [];
  if (await isProviderCircuitOpen('socialdata')) return [];
  const budget = await canSpendProviderBudget('socialdata', { usageDate: editionDate });
  if (!budget.allowed) return [];

  const safeQuery = sanitizeXSearchQuery(rawQuery);
  if (!safeQuery) return [];

  try {
    const params = new URLSearchParams({ query: safeQuery, type: 'Top' });
    const res = await fetch(`${SOCIALDATA_BASE}/twitter/search?${params.toString()}`, {
      headers: {
        Authorization: `Bearer ${config.socialDataApiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as SocialDataSearchResponse;
    const tweets = Array.isArray(data.tweets) ? data.tweets : [];
    if (tweets.length > 0) {
      await recordProviderUsage({
        provider: 'socialdata',
        usageDate: editionDate,
        requests: 1,
        itemsBilled: tweets.length,
        estimatedCostUsd: tweets.length * COST_PER_TWEET_USD,
      });
    }
    await recordProviderSuccess('socialdata');
    return tweets
      .map((t) => normalizeSocialDataEnrichedTweet(t))
      .filter((item): item is EnrichedTweetEvidence => Boolean(item));
  } catch {
    return [];
  }
}
