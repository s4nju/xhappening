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
}

/**
 * Parses both RSS 2.0 (<item>) and Atom (<entry>) XML feeds cleanly.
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
    if (title) {
      items.push({ title, link, description, publishedAt: pubDate || undefined });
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

const CURATED_RSS_FEEDS: Array<{
  id: string;
  label: string;
  url: string;
  category: Category;
  limit: number;
}> = [
  {
    id: 'gnews-us',
    label: 'Google News US',
    url: 'https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en',
    category: 'news_politics',
    limit: 8,
  },
  {
    id: 'verge',
    label: 'The Verge',
    url: 'https://www.theverge.com/rss/index.xml',
    category: 'tech_ai',
    limit: 5,
  },
  {
    id: '404media',
    label: '404 Media',
    url: 'https://www.404media.co/rss/',
    category: 'tech_ai',
    limit: 4,
  },
  {
    id: 'arstechnica',
    label: 'Ars Technica',
    url: 'https://feeds.arstechnica.com/arstechnica/index',
    category: 'tech_ai',
    limit: 4,
  },
  {
    id: 'bbc-world',
    label: 'BBC News',
    url: 'https://feeds.bbci.co.uk/news/world/rss.xml',
    category: 'news_politics',
    limit: 5,
  },
  {
    id: 'espn',
    label: 'ESPN',
    url: 'https://www.espn.com/espn/rss/news',
    category: 'sports',
    limit: 5,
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
      // 1. Google Trends US RSS
      (async () => {
        const res = await fetch('https://trends.google.com/trending/rss?geo=US', {
          headers: { 'User-Agent': 'xhappening-wire-bot/2.0 (+https://xhappening.com)' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return [];
        const xml = await res.text();
        return parseFeedItems(xml)
          .slice(0, 10)
          .map((item, idx): RawSignal => ({
            provider: 'google_trends',
            platformFamily: 'google_trends',
            externalId: `gtrends-us-${idx}-${item.title.slice(0, 24)}`,
            title: `Google Trends US: ${item.title}`,
            summary: (item.description || item.title).slice(0, 280),
            url: item.link || 'https://trends.google.com/trending?geo=US',
            candidateTweetUrls: extractTweetUrls(`${item.title} ${item.description}`),
            detectedAt: new Date().toISOString(),
          }));
      })(),

      // 2. Google Trends UK RSS
      (async () => {
        const res = await fetch('https://trends.google.com/trending/rss?geo=GB', {
          headers: { 'User-Agent': 'xhappening-wire-bot/2.0 (+https://xhappening.com)' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return [];
        const xml = await res.text();
        return parseFeedItems(xml)
          .slice(0, 6)
          .map((item, idx): RawSignal => ({
            provider: 'google_trends',
            platformFamily: 'google_trends',
            externalId: `gtrends-gb-${idx}-${item.title.slice(0, 24)}`,
            title: `Google Trends UK: ${item.title}`,
            summary: (item.description || item.title).slice(0, 280),
            url: item.link || 'https://trends.google.com/trending?geo=GB',
            candidateTweetUrls: extractTweetUrls(`${item.title} ${item.description}`),
            detectedAt: new Date().toISOString(),
          }));
      })(),

      // 3. Hacker News Front Page (Tech & AI ripple feed)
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
            created_at?: string;
          }>;
        };
        return (json.hits ?? [])
          .filter((h) => (h.points ?? 0) >= 120 && h.title)
          .map((h): RawSignal => {
            const url = h.url || `https://news.ycombinator.com/item?id=${h.objectID}`;
            return {
              provider: 'rss',
              platformFamily: 'rss',
              externalId: `hn-${h.objectID}`,
              categoryHint: 'tech_ai',
              title: h.title!,
              summary: `Trending on Hacker News (${h.points ?? 0} points): ${h.title}`,
              url,
              candidateTweetUrls: extractTweetUrls(url),
              engagementMetric: h.points ?? 0,
              detectedAt: h.created_at ?? new Date().toISOString(),
            };
          });
      })(),

      // 4. Curated RSS 2.0 + Atom feeds (non-Cloudflare-walled)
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
