import { extractTweetUrls, type RawSignal, type SignalProvider } from './types.js';

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function parseRssItems(xml: string): Array<{ title: string; link: string; description: string }> {
  const items: Array<{ title: string; link: string; description: string }> = [];
  const itemMatches = xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi);
  for (const m of itemMatches) {
    const block = m[1] ?? '';
    const title = decodeXmlEntities(block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
    const link = decodeXmlEntities(block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? '');
    const description = decodeXmlEntities(
      block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i)?.[1] ?? '',
    );
    if (title) {
      items.push({ title, link, description });
    }
  }
  return items;
}

export class TrendsAndRssProvider implements SignalProvider {
  public readonly name = 'google_trends' as const;

  async fetchSignals(_since: Date): Promise<RawSignal[]> {
    const signals: RawSignal[] = [];

    const tasks = await Promise.allSettled([
      // 1. US Google Trends daily RSS
      (async () => {
        const res = await fetch('https://trends.google.com/trending/rss?geo=US', {
          headers: { 'User-Agent': 'xhappening-wire-bot/1.0' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return [];
        const xml = await res.text();
        return parseRssItems(xml)
          .slice(0, 10)
          .map((item, idx): RawSignal => ({
            provider: 'google_trends',
            externalId: `gtrends-us-${idx}-${item.title.slice(0, 24)}`,
            title: `Google Trends US: ${item.title}`,
            summary: item.description || item.title,
            url: item.link || 'https://trends.google.com/trending?geo=US',
            candidateTweetUrls: extractTweetUrls(`${item.title} ${item.description}`),
            detectedAt: new Date().toISOString(),
          }));
      })(),

      // 2. Hacker News Front Page (Tech & AI ripple feed)
      (async () => {
        const res = await fetch('https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=10', {
          signal: AbortSignal.timeout(10_000),
        });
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
    ]);

    for (const t of tasks) {
      if (t.status === 'fulfilled') {
        signals.push(...t.value);
      }
    }

    return signals;
  }
}
