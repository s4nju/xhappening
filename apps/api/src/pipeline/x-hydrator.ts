import { config } from '../config.js';
import type { HydratedReceiptDraft } from '../db/schema.js';
import { normalizeHandle } from '../lib/slug.js';
import { uploadBufferToR2 } from '../services/r2.js';
import { fetchSocialDataTweetsByIds } from './providers/socialdata.js';
import { fetchTwitterApiIoTweetsByIds } from './providers/twitterapi-io.js';
import { parseTweetUrl } from './providers/types.js';
import {
  canSpendProviderBudget,
  recordProviderFailure,
  recordProviderSuccess,
  recordProviderUsage,
} from './state.js';

export { parseTweetUrl };

// ============================================================================
// Tier 3: Best-Effort FxTwitter Free Fallback (only when Tiers 1 & 2 miss)
// ============================================================================
interface FxTwitterResponse {
  code?: number;
  tweet?: {
    id?: string;
    url?: string;
    text?: string;
    created_at?: string;
    likes?: number;
    retweets?: number;
    replies?: number;
    views?: number;
    bookmarks?: number;
    author?: {
      name?: string;
      screen_name?: string;
    };
    quote?: {
      text?: string;
      author?: {
        screen_name?: string;
      };
    };
    media?: {
      photos?: Array<{ url?: string }>;
      videos?: Array<{ thumbnail_url?: string }>;
    };
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchFxTwitterTweetsByIds(
  items: Array<{ id: string; handle: string | null; url: string }>,
): Promise<Map<string, HydratedReceiptDraft>> {
  const result = new Map<string, HydratedReceiptDraft>();
  for (const [idx, item] of items.entries()) {
    if (idx > 0) await sleep(200);
    try {
      const userSeg = item.handle ? item.handle.replace(/^@/, '') : 'i';
      const res = await fetch(
        `https://api.fxtwitter.com/${encodeURIComponent(userSeg)}/status/${encodeURIComponent(item.id)}`,
        {
          headers: {
            'User-Agent': 'xhappening-wire-bot/2.0 (+https://xhappening.com)',
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(8_000),
        },
      );
      if (!res.ok) continue;
      const body = (await res.json()) as FxTwitterResponse;
      const t = body.tweet;
      if (!t?.text) continue;

      const screenName = t.author?.screen_name?.replace(/^@/, '') || userSeg;
      const handle = normalizeHandle(screenName) ?? `@${screenName}`;
      const quotedHandle = t.quote?.author?.screen_name
        ? normalizeHandle(t.quote.author.screen_name)
        : null;
      const mediaUrl =
        t.media?.photos?.[0]?.url ?? t.media?.videos?.[0]?.thumbnail_url ?? null;
      const postedTs = t.created_at ? Date.parse(t.created_at) : Number.NaN;

      result.set(item.id, {
        platform: 'x',
        external_post_id: item.id,
        author_handle: handle,
        author_name: t.author?.name || screenName,
        content_snapshot: t.text,
        quoted_handle: quotedHandle,
        quoted_snapshot: t.quote?.text ?? null,
        media_url: mediaUrl,
        source_url: t.url || item.url,
        engagement_snapshot: {
          likes: t.likes,
          reposts: t.retweets,
          replies: t.replies,
          views: t.views,
          bookmarks: t.bookmarks,
        },
        is_deleted: false,
        posted_at: Number.isNaN(postedTs) ? null : new Date(postedTs).toISOString(),
      });
    } catch {
      // Best-effort free fallback; ignore individual failures
    }
  }
  return result;
}

// ============================================================================
// Tier 4: Official X API v2 (Manual Admin / Explicit Missing-Receipt Fallback)
// ============================================================================
interface XApiTweet {
  id: string;
  text: string;
  author_id?: string;
  created_at?: string;
  public_metrics?: {
    like_count?: number;
    retweet_count?: number;
    reply_count?: number;
    impression_count?: number;
    bookmark_count?: number;
  };
  referenced_tweets?: Array<{
    type: 'quoted' | 'replied_to' | 'retweeted';
    id: string;
  }>;
}

interface XApiUser {
  id: string;
  name: string;
  username: string;
}

interface XApiResponse {
  data?: XApiTweet[];
  includes?: {
    users?: XApiUser[];
    tweets?: XApiTweet[];
  };
}

async function fetchOfficialXApiTweets(
  items: Array<{ id: string; handle: string | null; url: string }>,
  usageDate?: string,
): Promise<{
  byId: Map<string, HydratedReceiptDraft>;
  readsUsed: number;
  capReached: boolean;
}> {
  const byId = new Map<string, HydratedReceiptDraft>();
  if (!config.xApiBearerToken || items.length === 0) {
    return { byId, readsUsed: 0, capReached: false };
  }

  const budget = await canSpendProviderBudget('x_api_v2', { usageDate });
  if (!budget.allowed) {
    return { byId, readsUsed: 0, capReached: true };
  }

  // Split into known-handle IDs (omit author_id expansion to save $0.010/user)
  // vs unknown-handle IDs (/i/status/ or /i/web/status/, include author_id expansion)
  const knownHandleItems = items.filter((i) => i.handle !== null);
  const unknownHandleItems = items.filter((i) => i.handle === null);
  let totalReads = 0;

  const groups: Array<{
    list: Array<{ id: string; handle: string | null; url: string }>;
    includeAuthor: boolean;
  }> = [];
  if (knownHandleItems.length > 0) groups.push({ list: knownHandleItems, includeAuthor: false });
  if (unknownHandleItems.length > 0) groups.push({ list: unknownHandleItems, includeAuthor: true });

  for (const group of groups) {
    const params = new URLSearchParams({
      ids: group.list.map((i) => i.id).join(','),
      'tweet.fields': 'created_at,public_metrics,referenced_tweets,author_id',
      expansions: group.includeAuthor
        ? 'author_id,referenced_tweets.id'
        : 'referenced_tweets.id',
    });
    if (group.includeAuthor) {
      params.set('user.fields', 'name,username');
    }

    try {
      const res = await fetch(`https://api.x.com/2/tweets?${params.toString()}`, {
        headers: { Authorization: `Bearer ${config.xApiBearerToken}` },
        signal: AbortSignal.timeout(15_000),
      });

      if (!res.ok) {
        const errText = (await res.text()).slice(0, 200);
        await recordProviderFailure('x_api_v2', `HTTP ${res.status}: ${errText}`);
        continue;
      }

      const body = (await res.json()) as XApiResponse;
      const usersById = new Map((body.includes?.users ?? []).map((u) => [u.id, u]));
      const refTweetsById = new Map((body.includes?.tweets ?? []).map((t) => [t.id, t]));
      const itemMap = new Map(group.list.map((i) => [i.id, i]));

      const primaryCount = (body.data ?? []).length;
      const refCount = (body.includes?.tweets ?? []).length;
      const userCount = (body.includes?.users ?? []).length;
      const costUsd = (primaryCount + refCount) * 0.005 + userCount * 0.01;
      totalReads += primaryCount;

      if (primaryCount + refCount + userCount > 0) {
        await recordProviderUsage({
          provider: 'x_api_v2',
          usageDate,
          requests: 1,
          itemsBilled: primaryCount + refCount + userCount,
          estimatedCostUsd: costUsd,
        });
      }
      await recordProviderSuccess('x_api_v2');

      for (const tweet of body.data ?? []) {
        const orig = itemMap.get(tweet.id);
        if (!orig) continue;
        const author = tweet.author_id ? usersById.get(tweet.author_id) : undefined;
        const handle = author
          ? `@${author.username}`
          : orig.handle ?? '@unknown';
        const name = author?.name ?? handle.replace(/^@/, '');
        const quotedRef = tweet.referenced_tweets?.find((r) => r.type === 'quoted');
        const quotedTweet = quotedRef ? refTweetsById.get(quotedRef.id) : undefined;

        byId.set(tweet.id, {
          platform: 'x',
          external_post_id: tweet.id,
          author_handle: handle,
          author_name: name,
          content_snapshot: tweet.text,
          quoted_handle: null,
          quoted_snapshot: quotedTweet?.text ?? null,
          media_url: null,
          source_url: orig.url,
          engagement_snapshot: {
            likes: tweet.public_metrics?.like_count,
            reposts: tweet.public_metrics?.retweet_count,
            replies: tweet.public_metrics?.reply_count,
            views: tweet.public_metrics?.impression_count,
            bookmarks: tweet.public_metrics?.bookmark_count,
          },
          is_deleted: false,
          posted_at: tweet.created_at ?? null,
        });
      }
    } catch (err) {
      await recordProviderFailure('x_api_v2', err instanceof Error ? err.message : String(err));
    }
  }

  return { byId, readsUsed: totalReads, capReached: false };
}

// ============================================================================
// Public Waterfall Hydrator (Keyed by Canonical Numeric Tweet ID)
// ============================================================================
export interface HydrationWaterfallResult {
  byId: Map<string, HydratedReceiptDraft>;
  tierCounts: {
    preHydrated: number;
    twitterApiIo: number;
    socialData: number;
    fxTwitter: number;
    officialX: number;
    mocked: number;
  };
  officialXReadsUsed: number;
  officialXCapReached: boolean;
  mocked: boolean;
}

/**
 * 4-Tier Waterfall Tweet Hydrator keyed by canonical numeric tweetId:
 *   Tier 0: Pre-hydrated receipts captured at discovery time ($0)
 *   Tier 1: TwitterAPI.io batch lookup up to 50 IDs/request ($0.00015/tweet)
 *   Tier 2: SocialData.tools lookup ($0.0002/tweet)
 *   Tier 3: FxTwitter free polite sequential fallback ($0)
 *   Tier 4: Official X API v2 ($0.005/post) — ONLY when allowOfficialX === true
 */
export async function hydrateTweetsWaterfall(
  urls: string[],
  options?: {
    preHydratedById?: Map<string, HydratedReceiptDraft>;
    maxExternalReads?: number;
    allowOfficialX?: boolean;
    usageDate?: string;
  },
): Promise<HydrationWaterfallResult> {
  const maxReads = options?.maxExternalReads ?? config.maxXReadsPerSweep;
  const preHydratedById = options?.preHydratedById ?? new Map<string, HydratedReceiptDraft>();

  const uniqueItems = new Map<string, { id: string; handle: string | null; url: string }>();
  for (const url of urls) {
    const parsed = parseTweetUrl(url);
    if (!parsed) continue;
    if (!uniqueItems.has(parsed.id)) {
      uniqueItems.set(parsed.id, { url, handle: parsed.handle, id: parsed.id });
    }
  }

  const byId = new Map<string, HydratedReceiptDraft>();
  const tierCounts = {
    preHydrated: 0,
    twitterApiIo: 0,
    socialData: 0,
    fxTwitter: 0,
    officialX: 0,
    mocked: 0,
  };

  // Tier 0: Pass through pre-hydrated receipts immediately ($0)
  const missingItems: Array<{ id: string; handle: string | null; url: string }> = [];
  for (const item of uniqueItems.values()) {
    const pre = preHydratedById.get(item.id);
    if (pre) {
      byId.set(item.id, pre);
      tierCounts.preHydrated += 1;
    } else if (missingItems.length < maxReads) {
      missingItems.push(item);
    }
  }

  if (missingItems.length === 0) {
    return {
      byId,
      tierCounts,
      officialXReadsUsed: 0,
      officialXCapReached: false,
      mocked: false,
    };
  }

  // Dev mock fallback when NO live hydration credentials are configured at all
  const hasAnyPaidHydrator = Boolean(
    config.twitterApiIoKey ||
      config.socialDataApiKey ||
      (options?.allowOfficialX && config.xApiBearerToken),
  );
  if (!config.isProd && !hasAnyPaidHydrator && process.env.ENABLE_FXTWITTER_IN_DEV !== 'true') {
    for (const item of missingItems) {
      const handle = item.handle ?? '@unknown';
      byId.set(item.id, {
        platform: 'x',
        external_post_id: item.id,
        author_handle: handle,
        author_name: handle.replace(/^@/, ''),
        content_snapshot: `[Dev Mock Receipt Snapshot] Configure TWITTERAPI_IO_KEY or SOCIALDATA_API_KEY to hydrate ${item.url}.`,
        source_url: item.url,
        engagement_snapshot: { likes: 0, reposts: 0, replies: 0, views: 0 },
        is_deleted: false,
        posted_at: new Date().toISOString(),
      });
      tierCounts.mocked += 1;
    }
    return {
      byId,
      tierCounts,
      officialXReadsUsed: 0,
      officialXCapReached: false,
      mocked: true,
    };
  }

  let remaining = missingItems;

  // Tier 1: TwitterAPI.io batch lookup
  if (remaining.length > 0 && config.twitterApiIoKey) {
    const tioMap = await fetchTwitterApiIoTweetsByIds(
      remaining.map((i) => i.id),
      options?.usageDate,
    );
    for (const [id, rec] of tioMap) {
      byId.set(id, rec);
      tierCounts.twitterApiIo += 1;
    }
    remaining = remaining.filter((i) => !byId.has(i.id));
  }

  // Tier 2: SocialData.tools lookup
  if (remaining.length > 0 && config.socialDataApiKey) {
    const sdMap = await fetchSocialDataTweetsByIds(
      remaining.map((i) => i.id),
      options?.usageDate,
    );
    for (const [id, rec] of sdMap) {
      byId.set(id, rec);
      tierCounts.socialData += 1;
    }
    remaining = remaining.filter((i) => !byId.has(i.id));
  }

  // Tier 3: FxTwitter best-effort free fallback
  if (remaining.length > 0) {
    const fxMap = await fetchFxTwitterTweetsByIds(remaining);
    for (const [id, rec] of fxMap) {
      byId.set(id, rec);
      tierCounts.fxTwitter += 1;
    }
    remaining = remaining.filter((i) => !byId.has(i.id));
  }

  // Tier 4: Official X API v2 (ONLY on explicit admin action or missing-receipt approval)
  let officialXReadsUsed = 0;
  let officialXCapReached = false;
  if (remaining.length > 0 && options?.allowOfficialX && config.xApiBearerToken) {
    const official = await fetchOfficialXApiTweets(remaining, options.usageDate);
    officialXReadsUsed = official.readsUsed;
    officialXCapReached = official.capReached;
    for (const [id, rec] of official.byId) {
      byId.set(id, rec);
      tierCounts.officialX += 1;
    }
  }

  return {
    byId,
    tierCounts,
    officialXReadsUsed,
    officialXCapReached,
    mocked: false,
  };
}

// ============================================================================
// SSRF-Safe R2 Media Mirroring (Deletion-Proof Meme & Screenshot Receipts)
// ============================================================================
const ALLOWED_MEDIA_HOSTS = new Set(['pbs.twimg.com', 'ton.twimg.com']);
const ALLOWED_IMAGE_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};
const MAX_MEDIA_BYTES = 2 * 1024 * 1024; // 2 MB hard cap

export function isAllowedTweetMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return ALLOWED_MEDIA_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export async function mirrorReceiptMediaToR2(
  tweetId: string | null | undefined,
  mediaUrl: string | null | undefined,
): Promise<string | null> {
  if (!mediaUrl || !isAllowedTweetMediaUrl(mediaUrl)) {
    return null;
  }

  try {
    const res = await fetch(mediaUrl, {
      method: 'GET',
      redirect: 'error', // Prevent redirect-based SSRF
      headers: {
        'User-Agent': 'xhappening-wire-bot/2.0 (+https://xhappening.com)',
      },
      signal: AbortSignal.timeout(8_000),
    });

    if (!res.ok) return null;

    const rawMime = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    const ext = ALLOWED_IMAGE_MIME[rawMime];
    if (!ext) return null;

    const contentLengthHeader = res.headers.get('content-length');
    if (contentLengthHeader) {
      const declaredLen = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredLen) && declaredLen > MAX_MEDIA_BYTES) {
        return null;
      }
    }

    if (!res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_MEDIA_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }

    if (totalBytes === 0) return null;
    const buffer = Buffer.concat(chunks, totalBytes);
    const safeId = (tweetId || String(Date.now())).replace(/[^a-zA-Z0-9_-]/g, '');
    const uploaded = await uploadBufferToR2({
      key: `receipts/media/${safeId}.${ext}`,
      body: buffer,
      contentType: rawMime,
      cacheControl: 'public, max-age=31536000, immutable',
    });

    return uploaded.key;
  } catch (err) {
    console.warn(
      '[pipeline:media-mirror] Non-fatal media mirror error:',
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}
