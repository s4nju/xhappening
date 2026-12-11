import type { APIRoute } from 'astro';
import { fetchSitemapIndex, getSiteUrl } from '@/lib/api';
import { escapeXml, xmlResponse } from '@/lib/sitemap';

const NEWS_WINDOW_MS = 48 * 60 * 60 * 1000;

/**
 * Google News Sitemap (official 48-hour breaking-news spec) so Google News & Top Stories
 * discover newly published viral stories within minutes of release.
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

  const itemsXml = recentEvents
    .map((ev) => {
      const pubDate = ev.published_at || ev.updated_at;
      return `  <url>
    <loc>${escapeXml(`${siteUrl}/event/${ev.slug}`)}</loc>
    <news:news>
      <news:publication>
        <news:name>XHappening</news:name>
        <news:language>en</news:language>
      </news:publication>
      <news:publication_date>${escapeXml(pubDate)}</news:publication_date>
      <news:title>${escapeXml(ev.headline)}</news:title>
    </news:news>
  </url>`;
    })
    .join('\n');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">${itemsXml ? `\n${itemsXml}\n` : ''}</urlset>`;

  return xmlResponse(xml, 'public, s-maxage=180, stale-while-revalidate=600');
};
