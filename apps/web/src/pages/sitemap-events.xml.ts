import type { APIRoute } from 'astro';
import { fetchSitemapIndex, getSiteUrl } from '@/lib/api';
import { renderUrlsetXml, xmlResponse, type SitemapUrlEntry } from '@/lib/sitemap';

export const GET: APIRoute = async () => {
  const siteUrl = getSiteUrl();
  const index = await fetchSitemapIndex();

  const entries: SitemapUrlEntry[] = (index?.events ?? []).map((ev) => ({
    loc: `${siteUrl}/event/${ev.slug}`,
    lastmod: ev.updated_at,
    ...(ev.og_image_url ? { image: { loc: ev.og_image_url, title: ev.headline } } : {}),
  }));

  return xmlResponse(renderUrlsetXml(entries));
};
