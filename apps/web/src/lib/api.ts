import createClient from 'openapi-fetch';
import type { components, paths } from '@xhappening/api-types';

export type DailyEditionPayload = components['schemas']['DailyEditionPayload'];
export type TodayEditionResponse = components['schemas']['TodayEditionResponse'];
export type ArchiveDateItem = components['schemas']['ArchiveDateItem'];
export type EventListItem = components['schemas']['EventListItem'];
export type EventDetail = components['schemas']['EventDetail'];
export type EventUpdate = components['schemas']['EventUpdate'];
export type Receipt = components['schemas']['Receipt'];
export type StoryArcSummary = components['schemas']['StoryArcSummary'];
export type StoryArcDetail = components['schemas']['StoryArcDetail'];
export type EntitySummary = components['schemas']['EntitySummary'];
export type EntityDetail = components['schemas']['EntityDetail'];
export type SearchResponse = components['schemas']['SearchResponse'];
export type Category = components['schemas']['Category'];
export type HeatTier = components['schemas']['HeatTier'];
export type VerificationStatus = components['schemas']['VerificationStatus'];

export function getApiBaseUrl(): string {
  const envUrl = import.meta.env.PUBLIC_API_URL || 'http://localhost:8787';
  return envUrl.replace(/\/+$/, '');
}

export function getSiteUrl(): string {
  const envUrl = import.meta.env.PUBLIC_SITE_URL || 'http://localhost:4321';
  return envUrl.replace(/\/+$/, '');
}

export function getTurnstileSiteKey(): string {
  return import.meta.env.PUBLIC_TURNSTILE_SITE_KEY || '';
}

export function createApiClient(baseUrl = getApiBaseUrl()) {
  return createClient<paths>({
    baseUrl,
    headers: {
      Accept: 'application/json',
    },
  });
}

export async function fetchTodayEdition(category?: Category): Promise<TodayEditionResponse | null> {
  try {
    const client = createApiClient();
    const { data, error } = await client.GET('/v1/editions/today', {
      params: { query: { category } },
    });
    if (error || !data) return null;
    return data;
  } catch (err) {
    console.error('[api] fetchTodayEdition failed:', err);
    return null;
  }
}

export async function fetchEditionByDate(
  date: string,
  category?: Category,
): Promise<DailyEditionPayload | null> {
  try {
    const client = createApiClient();
    const { data, error } = await client.GET('/v1/editions/{date}', {
      params: { path: { date }, query: { category } },
    });
    if (error || !data) return null;
    return data;
  } catch (err) {
    console.error('[api] fetchEditionByDate failed:', err);
    return null;
  }
}

export async function fetchArchiveDates(): Promise<ArchiveDateItem[]> {
  try {
    const client = createApiClient();
    const { data, error } = await client.GET('/v1/archive/dates');
    if (error || !data) return [];
    return data.dates;
  } catch (err) {
    console.error('[api] fetchArchiveDates failed:', err);
    return [];
  }
}

export async function fetchEventBySlug(slug: string): Promise<EventDetail | null> {
  try {
    const client = createApiClient();
    const { data, error } = await client.GET('/v1/events/{slug}', {
      params: { path: { slug } },
    });
    if (error || !data) return null;
    return data;
  } catch (err) {
    console.error('[api] fetchEventBySlug failed:', err);
    return null;
  }
}

export async function fetchStories(): Promise<Array<NonNullable<StoryArcSummary>>> {
  try {
    const client = createApiClient();
    const { data, error } = await client.GET('/v1/stories');
    if (error || !data) return [];
    return data.stories.filter((s): s is NonNullable<StoryArcSummary> => Boolean(s));
  } catch (err) {
    console.error('[api] fetchStories failed:', err);
    return [];
  }
}

export async function fetchStoryBySlug(slug: string): Promise<StoryArcDetail | null> {
  try {
    const client = createApiClient();
    const { data, error } = await client.GET('/v1/stories/{slug}', {
      params: { path: { slug } },
    });
    if (error || !data) return null;
    return data;
  } catch (err) {
    console.error('[api] fetchStoryBySlug failed:', err);
    return null;
  }
}

export async function fetchEntityBySlug(slug: string): Promise<EntityDetail | null> {
  try {
    const client = createApiClient();
    const { data, error } = await client.GET('/v1/entities/{slug}', {
      params: { path: { slug } },
    });
    if (error || !data) return null;
    return data;
  } catch (err) {
    console.error('[api] fetchEntityBySlug failed:', err);
    return null;
  }
}

export async function fetchCategoryFeed(
  category: Category,
  limit = 20,
  offset = 0,
): Promise<{ total: number; limit: number; offset: number; events: EventListItem[] } | null> {
  try {
    const client = createApiClient();
    const { data, error } = await client.GET('/v1/categories/{category}', {
      params: {
        path: { category },
        query: { limit, offset },
      },
    });
    if (error || !data) return null;
    return {
      total: data.total,
      limit: data.limit,
      offset: data.offset,
      events: data.events,
    };
  } catch (err) {
    console.error('[api] fetchCategoryFeed failed:', err);
    return null;
  }
}

export type SitemapIndexResponse =
  paths['/v1/sitemap/index']['get']['responses']['200']['content']['application/json'];

export async function fetchSitemapIndex(): Promise<SitemapIndexResponse | null> {
  try {
    const client = createApiClient();
    const { data, error } = await client.GET('/v1/sitemap/index');
    if (error || !data) return null;
    return data;
  } catch (err) {
    console.error('[api] fetchSitemapIndex failed:', err);
    return null;
  }
}
