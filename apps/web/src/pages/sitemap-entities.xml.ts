import type { APIRoute } from 'astro';
import { fetchSitemapIndex, getSiteUrl } from '@/lib/api';
import { renderUrlsetXml, xmlResponse, type SitemapUrlEntry } from '@/lib/sitemap';

export const GET: APIRoute = async () => {
  const siteUrl = getSiteUrl();
  const index = await fetchSitemapIndex();

  const entries: SitemapUrlEntry[] = (index?.entities ?? []).map((ent) => ({
    loc: `${siteUrl}/who/${ent.slug}`,
    lastmod: ent.updated_at,
  }));

  return xmlResponse(renderUrlsetXml(entries));
};
