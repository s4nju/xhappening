export type SitemapRolloutStage = 'wave1' | 'wave2' | 'all';

export interface SitemapUrlEntry {
  loc: string;
  lastmod?: string;
  image?: { loc: string; title: string };
}

export interface SitemapIndexEntry {
  loc: string;
  lastmod?: string;
}

export const MIN_ENTITY_INDEX_APPEARANCES = 2;
export const MIN_ENTITY_MC_BIO_LENGTH = 40;
export const MIN_STORY_INDEX_EVENTS = 2;

export function isEntityIndexable(params: {
  appearanceCount: number;
  mainCharacterCount: number;
  shortBio?: string | null;
}): boolean {
  const hasSubstantialBio = (params.shortBio?.trim().length ?? 0) >= MIN_ENTITY_MC_BIO_LENGTH;
  return (
    params.appearanceCount >= MIN_ENTITY_INDEX_APPEARANCES ||
    (params.appearanceCount >= 1 && params.mainCharacterCount >= 1 && hasSubstantialBio)
  );
}

export function isStoryIndexable(eventCount: number): boolean {
  return eventCount >= MIN_STORY_INDEX_EVENTS;
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Controls which child sitemaps are advertised in /sitemap.xml so a new domain can
 * roll out to Google Search Console in waves without changing code:
 * - wave1 (default): sitemap-core.xml + sitemap-events.xml (plus /news-sitemap.xml in robots.txt)
 * - wave2: adds sitemap-stories.xml + sitemap-days.xml
 * - all (or wave3): adds sitemap-entities.xml
 *
 * All child sitemap endpoints remain directly accessible at any stage so you can
 * manually submit them in GSC on your own schedule.
 */
export function getSitemapRolloutStage(locals?: unknown): SitemapRolloutStage {
  const runtimeEnv = (locals as { runtime?: { env?: Record<string, unknown> } } | undefined)
    ?.runtime?.env;
  const raw =
    (typeof runtimeEnv?.SITEMAP_ROLLOUT_STAGE === 'string'
      ? runtimeEnv.SITEMAP_ROLLOUT_STAGE
      : undefined) ??
    import.meta.env.PUBLIC_SITEMAP_ROLLOUT_STAGE ??
    'wave1';

  const normalized = raw.trim().toLowerCase();
  if (normalized === 'all' || normalized === 'wave3') return 'all';
  if (normalized === 'wave2') return 'wave2';
  return 'wave1';
}

export function renderUrlsetXml(
  entries: SitemapUrlEntry[],
  options?: { includeImages?: boolean },
): string {
  const hasImages = options?.includeImages ?? entries.some((e) => Boolean(e.image));
  const imageNs = hasImages
    ? ' xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"'
    : '';

  const body = entries
    .map((e) => {
      const parts = [
        `    <loc>${escapeXml(e.loc)}</loc>`,
        e.lastmod ? `    <lastmod>${escapeXml(e.lastmod)}</lastmod>` : null,
        e.image
          ? `    <image:image>\n      <image:loc>${escapeXml(e.image.loc)}</image:loc>\n      <image:title>${escapeXml(e.image.title)}</image:title>\n    </image:image>`
          : null,
      ].filter(Boolean);
      return `  <url>\n${parts.join('\n')}\n  </url>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"${imageNs}>${body ? `\n${body}\n` : ''}</urlset>`;
}

export function renderSitemapIndexXml(entries: SitemapIndexEntry[]): string {
  const body = entries
    .map((e) => {
      const parts = [
        `    <loc>${escapeXml(e.loc)}</loc>`,
        e.lastmod ? `    <lastmod>${escapeXml(e.lastmod)}</lastmod>` : null,
      ].filter(Boolean);
      return `  <sitemap>\n${parts.join('\n')}\n  </sitemap>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${body ? `\n${body}\n` : ''}</sitemapindex>`;
}

export function xmlResponse(
  xml: string,
  cacheControl = 'public, s-maxage=300, stale-while-revalidate=900',
): Response {
  return new Response(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': cacheControl,
    },
  });
}
