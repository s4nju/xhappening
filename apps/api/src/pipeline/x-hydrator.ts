import { config } from '../config.js';
import type { HydratedReceiptDraft } from '../db/schema.js';

const STATUS_ID_REGEX =
  /https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/([A-Za-z0-9_]{1,30})\/status\/(\d{8,22})/i;

export function parseTweetUrl(url: string): { handle: string; id: string } | null {
  const match = url.match(STATUS_ID_REGEX);
  if (!match?.[1] || !match?.[2]) return null;
  return { handle: `@${match[1]}`, id: match[2] };
}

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

/**
 * Hydrates candidate tweet URLs using Official X API v2 Pay-Per-Use.
 * Strictly capped by MAX_X_READS_PER_SWEEP (default 20 tweets per 4-hour sweep).
 */
export async function hydrateCandidateTweets(
  urls: string[],
  maxReads = config.maxXReadsPerSweep,
): Promise<{
  byUrl: Map<string, HydratedReceiptDraft>;
  readsUsed: number;
  mocked: boolean;
}> {
  const uniqueById = new Map<string, { url: string; handle: string; id: string }>();
  for (const url of urls) {
    const parsed = parseTweetUrl(url);
    if (!parsed) continue;
    if (!uniqueById.has(parsed.id) && uniqueById.size < maxReads) {
      uniqueById.set(parsed.id, { url, ...parsed });
    }
  }

  const byUrl = new Map<string, HydratedReceiptDraft>();
  if (uniqueById.size === 0) {
    return { byUrl, readsUsed: 0, mocked: !config.xApiBearerToken };
  }

  if (!config.xApiBearerToken) {
    console.log(
      `[pipeline:x-hydrator] X_API_BEARER_TOKEN unset; returning mock receipt metadata for ${uniqueById.size} tweet URL(s) (cap=${maxReads}).`,
    );
    for (const item of uniqueById.values()) {
      byUrl.set(item.url, {
        platform: 'x',
        external_post_id: item.id,
        author_handle: item.handle,
        author_name: item.handle.replace(/^@/, ''),
        content_snapshot: `[Dev Mock Receipt Snapshot] Set X_API_BEARER_TOKEN to hydrate exact text & metrics for ${item.url}.`,
        source_url: item.url,
        engagement_snapshot: { likes: 0, reposts: 0, replies: 0, views: 0 },
        is_deleted: false,
        posted_at: new Date().toISOString(),
      });
    }
    return { byUrl, readsUsed: 0, mocked: true };
  }

  const ids = Array.from(uniqueById.keys());
  const params = new URLSearchParams({
    ids: ids.join(','),
    'tweet.fields': 'created_at,public_metrics,referenced_tweets,author_id',
    expansions: 'author_id,referenced_tweets.id,referenced_tweets.id.author_id',
    'user.fields': 'name,username',
  });

  try {
    const res = await fetch(`https://api.x.com/2/tweets?${params.toString()}`, {
      headers: {
        Authorization: `Bearer ${config.xApiBearerToken}`,
      },
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      console.error(`[pipeline:x-hydrator] X API v2 failed (${res.status}): ${await res.text()}`);
      return { byUrl, readsUsed: 0, mocked: false };
    }

    const body = (await res.json()) as XApiResponse;
    const usersById = new Map((body.includes?.users ?? []).map((u) => [u.id, u]));
    const refTweetsById = new Map((body.includes?.tweets ?? []).map((t) => [t.id, t]));

    for (const tweet of body.data ?? []) {
      const original = uniqueById.get(tweet.id);
      if (!original) continue;
      const author = tweet.author_id ? usersById.get(tweet.author_id) : undefined;
      const quotedRef = tweet.referenced_tweets?.find((r) => r.type === 'quoted');
      const quotedTweet = quotedRef ? refTweetsById.get(quotedRef.id) : undefined;
      const quotedAuthor = quotedTweet?.author_id
        ? usersById.get(quotedTweet.author_id)
        : undefined;

      byUrl.set(original.url, {
        platform: 'x',
        external_post_id: tweet.id,
        author_handle: author ? `@${author.username}` : original.handle,
        author_name: author?.name ?? original.handle.replace(/^@/, ''),
        content_snapshot: tweet.text,
        quoted_handle: quotedAuthor ? `@${quotedAuthor.username}` : null,
        quoted_snapshot: quotedTweet?.text ?? null,
        source_url: original.url,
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

    return { byUrl, readsUsed: (body.data ?? []).length, mocked: false };
  } catch (err) {
    console.error('[pipeline:x-hydrator] Request error:', err);
    return { byUrl, readsUsed: 0, mocked: false };
  }
}
