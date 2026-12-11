import type { APIRoute } from 'astro';
import { fetchArchiveDates, fetchSitemapIndex, getSiteUrl } from '@/lib/api';
import { renderUrlsetXml, xmlResponse, type SitemapUrlEntry } from '@/lib/sitemap';

export const GET: APIRoute = async () => {
  const siteUrl = getSiteUrl();
  const index = await fetchSitemapIndex();

  let entries: SitemapUrlEntry[];
  if (index) {
    entries = index.dates.map((d) => ({
      loc: `${siteUrl}/day/${d.edition_date}`,
      lastmod: d.updated_at,
    }));
  } else {
    const dates = await fetchArchiveDates();
    entries = dates
      .filter((d) => d.story_count > 0)
      .map((d) => ({
        loc: `${siteUrl}/day/${d.edition_date}`,
      }));
  }

  return xmlResponse(renderUrlsetXml(entries));
};
