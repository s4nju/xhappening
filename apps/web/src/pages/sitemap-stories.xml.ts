import type { APIRoute } from 'astro';
import { fetchSitemapIndex, fetchStories, getSiteUrl } from '@/lib/api';
import {
  isStoryIndexable,
  renderUrlsetXml,
  xmlResponse,
  type SitemapUrlEntry,
} from '@/lib/sitemap';

export const GET: APIRoute = async () => {
  const siteUrl = getSiteUrl();
  const index = await fetchSitemapIndex();

  let entries: SitemapUrlEntry[];
  if (index) {
    entries = index.stories.map((st) => ({
      loc: `${siteUrl}/story/${st.slug}`,
      lastmod: st.last_updated_at,
    }));
  } else {
    const stories = await fetchStories();
    entries = stories
      .filter((s) => isStoryIndexable(s.event_count))
      .map((s) => ({
        loc: `${siteUrl}/story/${s.slug}`,
        lastmod: s.last_updated_at,
      }));
  }

  return xmlResponse(renderUrlsetXml(entries));
};
