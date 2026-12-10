import type { APIRoute } from 'astro';
import { fetchSitemapIndex, getSiteUrl } from '@/lib/api';
import { CATEGORY_MAP } from '@/lib/constants';

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const NEWS_WINDOW_MS = 48 * 60 * 60 * 1000;

/**
 * Google News Sitemap (official 48-hour breaking-news spec) so Google News & Top Stories
 * index newly published viral stories within minutes of release.
 */
export const GET: APIRoute = async () => {
  const siteUrl = getSiteUrl();
  const index = await fetchSitemapIndex();
  const cutoffMs = Date.now() - NEWS_WINDOW_MS;

  const recentEvents = (index?.events ?? [])
    .filter((ev) => {
      const ts = Date.parse(ev.published_at || ev.updated_at);
      return Number.isFinite(ts) && ts >= cutoffMs;
    })
    .slice(0, 1000);

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">
${recentEvents
  .map((ev) => {
    const pubDate = ev.published_at || ev.updated_at;
    const catLabel = CATEGORY_MAP[ev.category]?.label ?? ev.category;
    const keywords = Array.from(new Set([...ev.entity_names, catLabel, 'Twitter', 'X'])).join(', ');
    return `  <url>
    <loc>${escapeXml(`${siteUrl}/event/${ev.slug}`)}</loc>
    <news:news>
      <news:publication>
        <news:name>XHappening</news:name>
        <news:language>en</news:language>
      </news:publication>
      <news:publication_date>${escapeXml(pubDate)}</news:publication_date>
      <news:title>${escapeXml(ev.headline)}</news:title>
      <news:keywords>${escapeXml(keywords)}</news:keywords>
    </news:news>
  </url>`;
  })
  .join('\n')}
</urlset>`;

  return new Response(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, s-maxage=180, stale-while-revalidate=600',
    },
  });
};
