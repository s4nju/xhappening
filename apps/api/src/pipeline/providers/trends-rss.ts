import type { Category } from '../../lib/slug.js';
import {
  extractTweetUrls,
  type RawSignal,
  type SignalProvider,
  type SweepProviderContext,
} from './types.js';

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ParsedFeedItem {
  title: string;
  link: string;
  description: string;
  publishedAt?: string;
  /** Parsed Google Trends <ht:approx_traffic> numeric volume (e.g. "200K+" -> 200000) */
  approxTraffic?: number;
  /** First news article URL embedded in Google Trends <ht:news_item_url> */
  newsItemUrl?: string;
  /** First news article title embedded in Google Trends <ht:news_item_title> */
  newsItemTitle?: string;
}

/**
 * Parses Google Trends approx_traffic strings like "200K+", "2M+", "50,000+" into numbers.
 */
export function parseApproxTraffic(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().toUpperCase().replace(/[,+\s]/g, '');
  const match = cleaned.match(/^(\d+(?:\.\d+)?)([KMB])?$/);
  if (!match?.[1]) return undefined;
  const base = Number.parseFloat(match[1]);
  if (!Number.isFinite(base)) return undefined;
  const mult =
    match[2] === 'B' ? 1_000_000_000 : match[2] === 'M' ? 1_000_000 : match[2] === 'K' ? 1_000 : 1;
  return Math.round(base * mult);
}

/**
 * Parses both RSS 2.0 (<item>) and Atom (<entry>) XML feeds cleanly,
 * including Google Trends <ht:approx_traffic> and <ht:news_item_*> metadata.
 */
export function parseFeedItems(xml: string): ParsedFeedItem[] {
  const items: ParsedFeedItem[] = [];

  // 1. RSS 2.0 <item> blocks
  for (const m of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const block = m[1] ?? '';
    const title = decodeXmlEntities(block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
    const link = decodeXmlEntities(block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? '');
    const description = decodeXmlEntities(
      block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i)?.[1] ?? '',
    );
    const pubDate = decodeXmlEntities(
      block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1] ?? '',
    );
    const approxTrafficRaw = decodeXmlEntities(
      block.match(/<ht:approx_traffic\b[^>]*>([\s\S]*?)<\/ht:approx_traffic>/i)?.[1] ?? '',
    );
    const newsItemTitle = decodeXmlEntities(
      block.match(/<ht:news_item_title\b[^>]*>([\s\S]*?)<\/ht:news_item_title>/i)?.[1] ?? '',
    );
    const newsItemUrl = decodeXmlEntities(
      block.match(/<ht:news_item_url\b[^>]*>([\s\S]*?)<\/ht:news_item_url>/i)?.[1] ?? '',
    );
    if (title) {
      const approxTraffic = parseApproxTraffic(approxTrafficRaw);
      items.push({
        title,
        link,
        description,
        publishedAt: pubDate || undefined,
        ...(approxTraffic !== undefined ? { approxTraffic } : {}),
        ...(newsItemUrl ? { newsItemUrl } : {}),
        ...(newsItemTitle ? { newsItemTitle } : {}),
      });
    }
  }

  if (items.length > 0) return items;

  // 2. Atom <entry> blocks (e.g., The Verge, GitHub, many modern outlets)
  for (const m of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const block = m[1] ?? '';
    const title = decodeXmlEntities(block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
    const linkHref =
      block.match(/<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i)?.[1] ??
      block.match(/<link\b[^>]*href=["']([^"']+)["']/i)?.[1] ??
      decodeXmlEntities(block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? '');
    const description = decodeXmlEntities(
      block.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i)?.[1] ??
        block.match(/<content\b[^>]*>([\s\S]*?)<\/content>/i)?.[1] ??
        '',
    );
    const publishedAt = decodeXmlEntities(
      block.match(/<published\b[^>]*>([\s\S]*?)<\/published>/i)?.[1] ??
        block.match(/<updated\b[^>]*>([\s\S]*?)<\/updated>/i)?.[1] ??
        '',
    );
    if (title) {
      items.push({
        title,
        link: decodeXmlEntities(linkHref),
        description,
        publishedAt: publishedAt || undefined,
      });
    }
  }

  return items;
}

const MIN_GOOGLE_TRENDS_TRAFFIC = 20_000;
const MIN_HN_VIRAL_POINTS = 280;

const CURATED_RSS_FEEDS: Array<{
  id: string;
  label: string;
  url: string;
  category: Category;
  limit: number;
  /** Mainstream wire feeds corroborate viral stories rather than triggering routine world news standalone */
  corroborationOnly: boolean;
}> = [
  {
    id: 'gnews-us',
    label: 'Google News US',
    url: 'https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en',
    category: 'news_politics',
    limit: 6,
    corroborationOnly: true,
  },
  {
    id: 'verge',
    label: 'The Verge',
    url: 'https://www.theverge.com/rss/index.xml',
    category: 'tech_ai',
    limit: 4,
    corroborationOnly: true,
  },
  {
    id: '404media',
    label: '404 Media',
    url: 'https://www.404media.co/rss/',
    category: 'tech_ai',
    limit: 4,
    corroborationOnly: true,
  },
  {
    id: 'arstechnica',
    label: 'Ars Technica',
    url: 'https://feeds.arstechnica.com/arstechnica/index',
    category: 'tech_ai',
    limit: 3,
    corroborationOnly: true,
  },
  {
    id: 'espn',
    label: 'ESPN',
    url: 'https://www.espn.com/espn/rss/news',
    category: 'sports',
    limit: 3,
    corroborationOnly: true,
  },
];

function isRecentEnough(rawDate: string | undefined, sinceMs: number): boolean {
  if (!rawDate) return true;
  const parsed = Date.parse(rawDate);
  if (Number.isNaN(parsed)) return true;
  return parsed >= sinceMs;
}

export class TrendsAndRssProvider implements SignalProvider {
  public readonly name = 'google_trends' as const;

  async fetchSignals(ctx: SweepProviderContext): Promise<RawSignal[]> {
    const signals: RawSignal[] = [];
    const recentCutoffMs = ctx.since.getTime() - 6 * 60 * 60 * 1000; // 6h grace window for RSS

    const tasks = await Promise.allSettled([
      // 1. Google Trends US RSS (High Search Volume breakout detector)
      (async () => {
        const res = await fetch('https://trends.google.com/trending/rss?geo=US', {
          headers: { 'User-Agent': 'xhappening-wire-bot/2.0 (+https://xhappening.com)' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return [];
        const xml = await res.text();
        return parseFeedItems(xml)
          .filter((item) => item.approxTraffic === undefined || item.approxTraffic >= MIN_GOOGLE_TRENDS_TRAFFIC)
          .sort((a, b) => (b.approxTraffic ?? 0) - (a.approxTraffic ?? 0))
          .slice(0, 12)
          .map((item, idx): RawSignal => {
            const traffic = item.approxTraffic ?? 25_000;
            const trafficTag = traffic >= 1_000_000
              ? `${(traffic / 1_000_000).toFixed(1)}M+`
              : `${Math.round(traffic / 1_000)}K+`;
            const summaryText = item.newsItemTitle
              ? `[Search spike ${trafficTag}] ${item.newsItemTitle}${item.description ? ` — ${item.description}` : ''}`
              : `[Search spike ${trafficTag}] ${item.description || item.title}`;
            return {
              provider: 'google_trends',
              platformFamily: 'google_trends',
              externalId: `gtrends-us-${idx}-${item.title.slice(0, 24)}`,
              title: `Google Trends US (${trafficTag}): ${item.title}`,
              summary: summaryText.slice(0, 280),
              url: item.newsItemUrl || item.link || 'https://trends.google.com/trending?geo=US',
              candidateTweetUrls: extractTweetUrls(`${item.title} ${item.description} ${item.newsItemTitle ?? ''}`),
              engagementMetric: traffic,
              searchTrafficVolume: traffic,
              detectedAt: item.publishedAt
                ? (() => {
                    const ts = Date.parse(item.publishedAt);
                    return Number.isNaN(ts) ? new Date().toISOString() : new Date(ts).toISOString();
                  })()
                : new Date().toISOString(),
            };
          });
      })(),

      // 2. Google Trends UK RSS (Secondary high-volume English search breakout detector)
      (async () => {
        const res = await fetch('https://trends.google.com/trending/rss?geo=GB', {
          headers: { 'User-Agent': 'xhappening-wire-bot/2.0 (+https://xhappening.com)' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return [];
        const xml = await res.text();
        return parseFeedItems(xml)
          .filter((item) => item.approxTraffic === undefined || item.approxTraffic >= MIN_GOOGLE_TRENDS_TRAFFIC)
          .sort((a, b) => (b.approxTraffic ?? 0) - (a.approxTraffic ?? 0))
          .slice(0, 6)
          .map((item, idx): RawSignal => {
            const traffic = item.approxTraffic ?? 20_000;
            const trafficTag = traffic >= 1_000_000
              ? `${(traffic / 1_000_000).toFixed(1)}M+`
              : `${Math.round(traffic / 1_000)}K+`;
            const summaryText = item.newsItemTitle
              ? `[UK search spike ${trafficTag}] ${item.newsItemTitle}${item.description ? ` — ${item.description}` : ''}`
              : `[UK search spike ${trafficTag}] ${item.description || item.title}`;
            return {
              provider: 'google_trends',
              platformFamily: 'google_trends',
              externalId: `gtrends-gb-${idx}-${item.title.slice(0, 24)}`,
              title: `Google Trends UK (${trafficTag}): ${item.title}`,
              summary: summaryText.slice(0, 280),
              url: item.newsItemUrl || item.link || 'https://trends.google.com/trending?geo=GB',
              candidateTweetUrls: extractTweetUrls(`${item.title} ${item.description} ${item.newsItemTitle ?? ''}`),
              engagementMetric: traffic,
              searchTrafficVolume: traffic,
              detectedAt: item.publishedAt
                ? (() => {
                    const ts = Date.parse(item.publishedAt);
                    return Number.isNaN(ts) ? new Date().toISOString() : new Date(ts).toISOString();
                  })()
                : new Date().toISOString(),
            };
          });
      })(),

      // 3. Hacker News Front Page (High-velocity Tech & AI controversies only)
      (async () => {
        const res = await fetch(
          'https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=10',
          { signal: AbortSignal.timeout(10_000) },
        );
        if (!res.ok) return [];
        const json = (await res.json()) as {
          hits?: Array<{
            objectID?: string;
            title?: string;
            url?: string;
            points?: number;
            num_comments?: number;
            created_at?: string;
          }>;
        };
        return (json.hits ?? [])
          .filter(
            (h) =>
              h.title &&
              ((h.points ?? 0) >= MIN_HN_VIRAL_POINTS || (h.num_comments ?? 0) >= 220),
          )
          .map((h): RawSignal => {
            const url = h.url || `https://news.ycombinator.com/item?id=${h.objectID}`;
            const points = h.points ?? 0;
            const comments = h.num_comments ?? 0;
            return {
              provider: 'rss',
              platformFamily: 'rss',
              externalId: `hn-${h.objectID}`,
              categoryHint: 'tech_ai',
              title: h.title!,
              summary: `Trending on Hacker News (${points} points, ${comments} comments): ${h.title}`,
              url,
              candidateTweetUrls: extractTweetUrls(url),
              engagementMetric: points + comments * 2,
              commentCount: comments,
              replyToLikeRatio: Number((comments / Math.max(points, 1)).toFixed(3)),
              isCorroborationOnly: false,
              detectedAt: h.created_at ?? new Date().toISOString(),
            };
          });
      })(),

      // 4. Curated RSS 2.0 + Atom feeds (corroboration-only so routine world wire doesn't crowd out viral X stories)
      ...CURATED_RSS_FEEDS.map(async (feed) => {
        const res = await fetch(feed.url, {
          headers: {
            'User-Agent': 'xhappening-wire-bot/2.0 (+https://xhappening.com)',
            Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml',
          },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return [];
        const xml = await res.text();
        return parseFeedItems(xml)
          .filter((item) => isRecentEnough(item.publishedAt, recentCutoffMs))
          .slice(0, feed.limit)
          .map((item, idx): RawSignal => ({
            provider: 'rss',
            platformFamily: 'rss',
            externalId: `rss-${feed.id}-${idx}-${item.title.slice(0, 20)}`,
            categoryHint: feed.category,
            title: item.title.slice(0, 200),
            summary: `[${feed.label}] ${(item.description || item.title).slice(0, 260)}`,
            url: item.link || feed.url,
            candidateTweetUrls: extractTweetUrls(`${item.title} ${item.description} ${item.link}`),
            isCorroborationOnly: feed.corroborationOnly,
            detectedAt: item.publishedAt
              ? (() => {
                  const ts = Date.parse(item.publishedAt);
                  return Number.isNaN(ts) ? new Date().toISOString() : new Date(ts).toISOString();
                })()
              : new Date().toISOString(),
          }));
      }),
    ]);

    for (const t of tasks) {
      if (t.status === 'fulfilled') {
        signals.push(...t.value);
      }
    }

    return signals;
  }
}
