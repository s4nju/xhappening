import type { APIRoute } from 'astro';
import { fetchArchiveDates, fetchStories, getSiteUrl } from '@/lib/api';
import { CATEGORIES } from '@/lib/constants';

export const GET: APIRoute = async () => {
  const siteUrl = getSiteUrl();
  const [dates, stories] = await Promise.all([fetchArchiveDates(), fetchStories()]);

  const urls: string[] = [
    `${siteUrl}/`,
    `${siteUrl}/archive`,
    `${siteUrl}/about`,
    ...CATEGORIES.map((c) => `${siteUrl}/category/${c.slug}`),
    ...dates.filter((d) => d.story_count > 0).map((d) => `${siteUrl}/day/${d.edition_date}`),
    ...stories.map((s) => `${siteUrl}/story/${s.slug}`),
  ];

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${u}</loc></url>`).join('\n')}
</urlset>`;

  return new Response(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, s-maxage=600, stale-while-revalidate=1200',
    },
  });
};
