import type { APIRoute } from 'astro';
import { fetchSitemapIndex, getSiteUrl } from '@/lib/api';
import {
  getSitemapRolloutStage,
  renderSitemapIndexXml,
  xmlResponse,
  type SitemapIndexEntry,
} from '@/lib/sitemap';

export const GET: APIRoute = async ({ locals }) => {
  const siteUrl = getSiteUrl();
  const stage = getSitemapRolloutStage(locals);
  const index = await fetchSitemapIndex();

  const latestEventUpdate = index?.events[0]?.updated_at;
  const latestStoryUpdate = index?.stories[0]?.last_updated_at;
  const latestDayUpdate = index?.dates[0]?.updated_at;
  const latestEntityUpdate = index?.entities[0]?.updated_at;

  const sitemaps: SitemapIndexEntry[] = [
    {
      loc: `${siteUrl}/sitemap-core.xml`,
      lastmod: latestEventUpdate,
    },
  ];

  if (!index || index.events.length > 0) {
    sitemaps.push({
      loc: `${siteUrl}/sitemap-events.xml`,
      lastmod: latestEventUpdate,
    });
  }

  if (stage === 'wave2' || stage === 'all') {
    if (!index || index.stories.length > 0) {
      sitemaps.push({
        loc: `${siteUrl}/sitemap-stories.xml`,
        lastmod: latestStoryUpdate,
      });
    }
    if (!index || index.dates.length > 0) {
      sitemaps.push({
        loc: `${siteUrl}/sitemap-days.xml`,
        lastmod: latestDayUpdate,
      });
    }
  }

  if (stage === 'all' && (!index || index.entities.length > 0)) {
    sitemaps.push({
      loc: `${siteUrl}/sitemap-entities.xml`,
      lastmod: latestEntityUpdate,
    });
  }

  return xmlResponse(renderSitemapIndexXml(sitemaps));
};
