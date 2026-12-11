import type { APIRoute } from 'astro';
import { fetchSitemapIndex, getSiteUrl } from '@/lib/api';
import { CATEGORIES } from '@/lib/constants';
import { renderUrlsetXml, xmlResponse, type SitemapUrlEntry } from '@/lib/sitemap';

export const GET: APIRoute = async () => {
  const siteUrl = getSiteUrl();
  const index = await fetchSitemapIndex();
  const latestUpdate = index?.events[0]?.updated_at;

  // Per-category lastmod based on latest published event in that beat
  const latestByCategory = new Map<string, string>();
  for (const ev of index?.events ?? []) {
    if (!latestByCategory.has(ev.category)) {
      latestByCategory.set(ev.category, ev.updated_at);
    }
  }

  const entries: SitemapUrlEntry[] = [
    {
      loc: `${siteUrl}/`,
      lastmod: latestUpdate,
    },
    {
      loc: `${siteUrl}/archive`,
      lastmod: latestUpdate,
    },
    {
      loc: `${siteUrl}/about`,
    },
    ...CATEGORIES.map((c) => ({
      loc: `${siteUrl}/category/${c.urlSlug}`,
      lastmod: latestByCategory.get(c.slug) ?? latestUpdate,
    })),
  ];

  return xmlResponse(renderUrlsetXml(entries));
};
