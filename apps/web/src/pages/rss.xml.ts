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

function toRfc822(iso: string): string {
  const ts = Date.parse(iso);
  return Number.isNaN(ts) ? new Date().toUTCString() : new Date(ts).toUTCString();
}

/**
 * Full RSS 2.0 + Atom self-link feed for Google Publisher Center / Discover,
 * Flipboard, Feedly, and instant social/Discord syndication.
 */
export const GET: APIRoute = async () => {
  const siteUrl = getSiteUrl();
  const index = await fetchSitemapIndex();
  const latestEvents = (index?.events ?? []).slice(0, 50);
  const lastBuild = latestEvents[0]
    ? toRfc822(latestEvents[0].published_at || latestEvents[0].updated_at)
    : new Date().toUTCString();

  const itemsXml = latestEvents
    .map((ev) => {
      const link = `${siteUrl}/event/${ev.slug}`;
      const pubDate = toRfc822(ev.published_at || ev.updated_at);
      const catLabel = CATEGORY_MAP[ev.category]?.label ?? ev.category;
      const mediaTag = ev.og_image_url
        ? `\n      <media:content url="${escapeXml(ev.og_image_url)}" medium="image" type="image/png" width="1200" height="630" />`
        : '';
      return `    <item>
      <title>${escapeXml(ev.headline)}</title>
      <link>${escapeXml(link)}</link>
      <guid isPermaLink="true">${escapeXml(link)}</guid>
      <pubDate>${escapeXml(pubDate)}</pubDate>
      <category>${escapeXml(catLabel)}</category>
      <description>${escapeXml(ev.summary)}</description>${mediaTag}
    </item>`;
    })
    .join('\n');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>XHappening — What Happened on Twitter Today?</title>
    <link>${escapeXml(siteUrl)}</link>
    <description>The hottest controversies, breakout viral stories, and key X/Twitter posts explained clearly with verified receipts.</description>
    <language>en-us</language>
    <lastBuildDate>${escapeXml(lastBuild)}</lastBuildDate>
    <atom:link href="${escapeXml(`${siteUrl}/rss.xml`)}" rel="self" type="application/rss+xml" />
${itemsXml}
  </channel>
</rss>`;

  return new Response(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/rss+xml; charset=utf-8',
      'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=900',
    },
  });
};
