import { parseFeedItems } from '../providers/trends-rss.js';
import { canSpendProviderBudget, recordProviderUsage } from '../state.js';
import { editorialConfig, type WebSearchProviderName } from './editorial-config.js';

export interface WebNewsSearchResult {
  url: string;
  title: string;
  snippet: string;
  publishedAt: string | null;
  metadataOnly: boolean;
}

export interface WebSearchConfigOverride {
  provider: WebSearchProviderName;
  octenApiKey: string;
  tinyfishApiKey: string;
  octenCostPerQueryUsd: number;
  tinyfishCostPerQueryUsd: number;
}

export interface WebSearchDeps {
  fetchImpl?: typeof fetch;
  webSearchConfig?: WebSearchConfigOverride;
  canSpendBudget?: (editionDate: string) => Promise<{ allowed: boolean }>;
  recordUsage?: (params: {
    usageDate: string;
    requests: number;
    itemsBilled: number;
    estimatedCostUsd: number;
  }) => Promise<void>;
}

interface OctenNewsSearchResponse {
  code?: number;
  msg?: string;
  data?: {
    results?: Array<{
      url?: string;
      title?: string;
      highlight?: string;
      full_content?: string;
      time_published?: string;
      time_last_crawled?: string;
    }>;
  };
}

interface TinyFishSearchResponse {
  query?: string;
  results?: Array<{
    url?: string;
    title?: string;
    snippet?: string;
    date?: string;
    publisher?: string;
    site_name?: string;
  }>;
}

const OCTEN_NEWS_SEARCH_URL = 'https://api.octen.ai/news-search';
const TINYFISH_SEARCH_URL = 'https://api.search.tinyfish.ai';
const TINYFISH_NEWS_PURPOSE =
  'Corroborate breaking news and verify facts from authoritative reporting';
const SEVEN_DAYS_IN_MINUTES = '10080';

/**
 * Stage 2C / revision micro-research web news corroboration cascade:
 *   1. Primary:  Octen AI News Search (POST https://api.octen.ai/news-search)
 *   2. Fallback: TinyFish Search API  (GET  https://api.search.tinyfish.ai, domain_type=news)
 *   3. Last-resort degraded fallback: Google News RSS (STRICTLY metadataOnly=true)
 */
export async function searchWebNewsWithFallback(
  rawQuery: string,
  editionDate: string,
  deps?: WebSearchDeps,
): Promise<WebNewsSearchResult[]> {
  const cleanQuery = rawQuery
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  if (cleanQuery.length < 3) return [];

  const fetchFn = deps?.fetchImpl ?? fetch;
  const cfg = deps?.webSearchConfig ?? editorialConfig.webSearch;
  const checkBudget =
    deps?.canSpendBudget ??
    ((date: string) => canSpendProviderBudget('web_search', { usageDate: date }));
  const logUsage =
    deps?.recordUsage ??
    ((params: {
      usageDate: string;
      requests: number;
      itemsBilled: number;
      estimatedCostUsd: number;
    }) =>
      recordProviderUsage({
        provider: 'web_search',
        usageDate: params.usageDate,
        requests: params.requests,
        itemsBilled: params.itemsBilled,
        estimatedCostUsd: params.estimatedCostUsd,
      }));

  // Tier 1 (Primary): Octen AI News Search
  if (cfg.provider === 'octen' && cfg.octenApiKey) {
    const budget = await checkBudget(editionDate);
    if (budget.allowed) {
      try {
        const res = await fetchFn(OCTEN_NEWS_SEARCH_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': cfg.octenApiKey,
            Accept: 'application/json',
          },
          body: JSON.stringify({
            query: cleanQuery,
            count: 5,
            time_range: 'week',
            language: ['en'],
            highlight: { enable: true, max_tokens: 300 },
            full_content: { enable: false },
            subjects: { enable: false },
          }),
          signal: AbortSignal.timeout(8_000),
        });
        if (res.ok) {
          const data = (await res.json()) as OctenNewsSearchResponse;
          if (data.code === undefined || data.code === 0) {
            await logUsage({
              usageDate: editionDate,
              requests: 1,
              itemsBilled: 1,
              estimatedCostUsd: cfg.octenCostPerQueryUsd,
            });
            const mapped = (data.data?.results ?? [])
              .filter(
                (
                  r,
                ): r is {
                  url: string;
                  title: string;
                  highlight?: string;
                  full_content?: string;
                  time_published?: string;
                } => Boolean(r.url && r.title),
              )
              .slice(0, 5)
              .map((r) => ({
                url: r.url,
                title: r.title.slice(0, 220),
                snippet: (r.highlight || r.full_content || r.title).slice(0, 500),
                publishedAt: r.time_published ?? null,
                metadataOnly: false,
              }));
            if (mapped.length > 0) return mapped;
          }
        }
      } catch {
        // Fall through to TinyFish fallback
      }
    }
  }

  // Tier 2 (Fallback, or primary if WEB_SEARCH_PROVIDER=tinyfish): TinyFish Search API
  if (cfg.provider !== 'google_news_rss' && cfg.tinyfishApiKey) {
    const budgetAllowed =
      cfg.tinyfishCostPerQueryUsd <= 0 || (await checkBudget(editionDate)).allowed;
    if (budgetAllowed) {
      try {
        const params = new URLSearchParams({
          query: cleanQuery,
          purpose: TINYFISH_NEWS_PURPOSE,
          domain_type: 'news',
          recency_minutes: SEVEN_DAYS_IN_MINUTES,
          location: 'US',
          language: 'en',
        });
        const res = await fetchFn(`${TINYFISH_SEARCH_URL}?${params.toString()}`, {
          method: 'GET',
          headers: {
            'X-API-Key': cfg.tinyfishApiKey,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(8_000),
        });
        if (res.ok) {
          const data = (await res.json()) as TinyFishSearchResponse;
          await logUsage({
            usageDate: editionDate,
            requests: 1,
            itemsBilled: cfg.tinyfishCostPerQueryUsd > 0 ? 1 : 0,
            estimatedCostUsd: cfg.tinyfishCostPerQueryUsd,
          });
          const mapped = (data.results ?? [])
            .filter(
              (r): r is { url: string; title: string; snippet?: string; date?: string } =>
                Boolean(r.url && r.title),
            )
            .slice(0, 5)
            .map((r) => ({
              url: r.url,
              title: r.title.slice(0, 220),
              snippet: (r.snippet || r.title).slice(0, 500),
              publishedAt: r.date ?? null,
              metadataOnly: false,
            }));
          if (mapped.length > 0) return mapped;
        }
      } catch {
        // Fall through to Google News RSS metadata fallback
      }
    }
  }

  // Tier 3 (Last-resort zero-cost fallback): Google News RSS
  // STRICTLY metadataOnly=true; never passed to safeFetchArticle
  try {
    const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(cleanQuery)}&hl=en-US&gl=US&ceid=US:en`;
    const res = await fetchFn(rssUrl, {
      headers: { 'User-Agent': 'xhappening-wire-bot/2.0 (+https://xhappening.com)' },
      signal: AbortSignal.timeout(7_000),
    });
    if (!res.ok) return [];
    const xml = await res.text();
    return parseFeedItems(xml)
      .slice(0, 5)
      .map((item) => ({
        url: item.link || rssUrl,
        title: item.title.slice(0, 220),
        snippet: (item.description || item.title).slice(0, 350),
        publishedAt: item.publishedAt ?? null,
        metadataOnly: true,
      }));
  } catch {
    return [];
  }
}
