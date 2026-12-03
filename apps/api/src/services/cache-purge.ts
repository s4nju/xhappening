import { config } from '../config.js';

export interface CachePurgeResult {
  purged: boolean;
  mocked: boolean;
  urls: string[];
  error?: string;
}

export function buildPublicUrlsFromPaths(paths: string[]): string[] {
  const base = config.webOrigin.split(',')[0]?.trim().replace(/\/+$/, '') || 'https://xhappening.com';
  const unique = new Set<string>();
  for (const p of paths) {
    const clean = p.startsWith('/') ? p : `/${p}`;
    unique.add(`${base}${clean}`);
  }
  return Array.from(unique);
}

export async function purgeCloudflareCache(paths: string[]): Promise<CachePurgeResult> {
  const urls = buildPublicUrlsFromPaths(paths);
  if (urls.length === 0) {
    return { purged: false, mocked: true, urls: [] };
  }

  if (!config.cfZoneId || !config.cfCachePurgeToken) {
    console.log(`[cache-purge:mock] Would purge ${urls.length} URL(s):`, urls);
    return { purged: false, mocked: true, urls };
  }

  const CLOUDFLARE_MAX_FILES_PER_PURGE = 30;
  try {
    for (let i = 0; i < urls.length; i += CLOUDFLARE_MAX_FILES_PER_PURGE) {
      const batch = urls.slice(i, i + CLOUDFLARE_MAX_FILES_PER_PURGE);
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/zones/${config.cfZoneId}/purge_cache`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.cfCachePurgeToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ files: batch }),
          signal: AbortSignal.timeout(10_000),
        },
      );

      if (!response.ok) {
        const text = await response.text();
        console.error(`[cache-purge] Cloudflare purge failed (${response.status}): ${text}`);
        return { purged: false, mocked: false, urls, error: text };
      }
    }

    return { purged: true, mocked: false, urls };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[cache-purge] Request failed:', message);
    return { purged: false, mocked: false, urls, error: message };
  }
}
