import type { APIRoute } from 'astro';
import { fetchArchiveDates, fetchSitemapIndex, fetchStories, getSiteUrl } from '@/lib/api';
import { CATEGORIES } from '@/lib/constants';

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

interface SitemapEntry {
  loc: string;
  lastmod?: string;
  changefreq?: 'always' | 'hourly' | 'daily' | 'weekly' | 'monthly';
  priority?: string;
  image?: { loc: string; title: string };
}

export const GET: APIRoute = async () => {
  const siteUrl = getSiteUrl();
  const index = await fetchSitemapIndex();

  const entries: SitemapEntry[] = [];
  const latestUpdate = index?.events[0]?.updated_at ?? new Date().toISOString();

  // Core hub pages
  entries.push({
    loc: `${siteUrl}/`,
    lastmod: latestUpdate,
    changefreq: 'hourly',
    priority: '1.0',
  });
  entries.push({
    loc: `${siteUrl}/archive`,
    lastmod: latestUpdate,
    changefreq: 'daily',
    priority: '0.7',
  });
  entries.push({
    loc: `${siteUrl}/about`,
    changefreq: 'monthly',
    priority: '0.4',
  });
  for (const c of CATEGORIES) {
    entries.push({
      loc: `${siteUrl}/category/${c.urlSlug}`,
      lastmod: latestUpdate,
      changefreq: 'hourly',
      priority: '0.8',
    });
  }

  if (index) {
    // All published individual viral event articles (primary SEO traffic pages)
    for (const ev of index.events) {
      entries.push({
        loc: `${siteUrl}/event/${ev.slug}`,
        lastmod: ev.updated_at,
        changefreq: 'daily',
        priority: ev.heat_tier === 'all_timer' || ev.heat_tier === 'blowing_up' ? '0.95' : '0.85',
        ...(ev.og_image_url
          ? { image: { loc: ev.og_image_url, title: ev.headline } }
          : {}),
      });
    }

    // Ongoing multi-day story arc timelines
    for (const st of index.stories) {
      entries.push({
        loc: `${siteUrl}/story/${st.slug}`,
        lastmod: st.last_updated_at,
        changefreq: 'daily',
        priority: '0.8',
      });
    }

    // Entity / main-character topic hubs
    for (const ent of index.entities) {
      entries.push({
        loc: `${siteUrl}/who/${ent.slug}`,
        lastmod: ent.updated_at,
        changefreq: 'daily',
        priority: '0.75',
      });
    }

    // Daily archive editions
    for (const d of index.dates) {
      entries.push({
        loc: `${siteUrl}/day/${d.edition_date}`,
        lastmod: d.updated_at,
        changefreq: 'daily',
        priority: '0.7',
      });
    }
  } else {
    // Graceful fallback if API sitemap index is temporarily unavailable
    const [dates, stories] = await Promise.all([fetchArchiveDates(), fetchStories()]);
    for (const d of dates.filter((item) => item.story_count > 0)) {
      entries.push({
        loc: `${siteUrl}/day/${d.edition_date}`,
        changefreq: 'daily',
        priority: '0.7',
      });
    }
    for (const s of stories) {
      entries.push({
        loc: `${siteUrl}/story/${s.slug}`,
        lastmod: s.last_updated_at,
        changefreq: 'daily',
        priority: '0.8',
      });
    }
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
${entries
  .map((e) => {
    const parts = [
      `    <loc>${escapeXml(e.loc)}</loc>`,
      e.lastmod ? `    <lastmod>${escapeXml(e.lastmod)}</lastmod>` : null,
      e.changefreq ? `    <changefreq>${e.changefreq}</changefreq>` : null,
      e.priority ? `    <priority>${e.priority}</priority>` : null,
      e.image
        ? `    <image:image>\n      <image:loc>${escapeXml(e.image.loc)}</image:loc>\n      <image:title>${escapeXml(e.image.title)}</image:title>\n    </image:image>`
        : null,
    ].filter(Boolean);
    return `  <url>\n${parts.join('\n')}\n  </url>`;
  })
  .join('\n')}
</urlset>`;

  return new Response(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=900',
    },
  });
};
