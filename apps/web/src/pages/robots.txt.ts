import type { APIRoute } from 'astro';
import { getSiteUrl } from '@/lib/api';

export const GET: APIRoute = async () => {
  const siteUrl = getSiteUrl();
  const body = `User-agent: *
Allow: /
Disallow: /partials/

Sitemap: ${siteUrl}/sitemap.xml
Sitemap: ${siteUrl}/news-sitemap.xml
`;
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, s-maxage=3600',
    },
  });
};
