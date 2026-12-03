import { and, asc, desc, eq, gte, inArray, lt, or, sql } from 'drizzle-orm';
import pLimit from 'p-limit';
import { db } from '../../db/index.js';
import {
  entities,
  eventEntities,
  events,
  eventUpdates,
  receipts,
  storyArcs,
} from '../../db/schema.js';
import { shiftDate } from '../../lib/time.js';
import { fetchSocialDataEnrichedTweetsByIds, searchSocialDataPosts } from '../providers/socialdata.js';
import {
  fetchTwitterApiIoEnrichedTweetsByIds,
  fetchTwitterApiIoThreadContext,
  fetchTwitterApiIoUserLastTweets,
  searchTwitterApiIoPosts,
} from '../providers/twitterapi-io.js';
import { parseTweetUrl } from '../providers/types.js';
import { hydrateTweetsWaterfall, isAllowedTweetMediaUrl } from '../x-hydrator.js';
import { editorialConfig } from './editorial-config.js';
import { sanitizeXHandleForLookup, wrapReceiptAsEnriched } from './enrichment-utils.js';
import { callEditorialVisionOcr } from './llm-client.js';
import { safeFetchArticle } from './safe-fetch.js';
import type {
  EditorialToolProvider,
  EnrichedTweetEvidence,
  HistoricalArchiveEvidence,
} from './types.js';
import { searchWebNewsWithFallback } from './web-search.js';

export function createLiveEditorialToolProvider(): EditorialToolProvider {
  const articleCache = new Map<
    string,
    { title: string; excerpt: string; publishedAt: string | null } | null
  >();

  return {
    async hydrateTweetsByUrls(urls, preHydratedById, editionDate) {
      const result = new Map<string, EnrichedTweetEvidence>();
      const missingIds: string[] = [];
      const missingUrls: string[] = [];

      for (const u of urls) {
        const parsed = parseTweetUrl(u);
        if (!parsed?.id || result.has(parsed.id)) continue;
        const pre = preHydratedById.get(parsed.id);
        if (pre) {
          result.set(parsed.id, pre);
        } else {
          missingIds.push(parsed.id);
          missingUrls.push(u);
        }
      }

      if (missingIds.length === 0) return result;

      // Tier 1: TwitterAPI.io enriched batch
      const tio = await fetchTwitterApiIoEnrichedTweetsByIds(missingIds, editionDate);
      for (const [id, item] of tio) result.set(id, item);

      // Tier 2: SocialData enriched fallback
      const stillMissingIds = missingIds.filter((id) => !result.has(id));
      if (stillMissingIds.length > 0) {
        const sd = await fetchSocialDataEnrichedTweetsByIds(stillMissingIds, editionDate);
        for (const [id, item] of sd) result.set(id, item);
      }

      // Tier 3: FxTwitter free fallback via existing waterfall (never Official X in auto sweep)
      const finalMissingUrls = missingUrls.filter((u) => {
        const id = parseTweetUrl(u)?.id;
        return Boolean(id && !result.has(id));
      });
      if (finalMissingUrls.length > 0) {
        const wf = await hydrateTweetsWaterfall(finalMissingUrls, {
          allowOfficialX: false,
          usageDate: editionDate,
          maxExternalReads: 12,
        });
        for (const [id, rec] of wf.byId) {
          if (!result.has(id)) {
            result.set(id, wrapReceiptAsEnriched(rec));
          }
        }
      }

      return result;
    },

    async fetchThreadContext(tweetId, editionDate) {
      return fetchTwitterApiIoThreadContext(tweetId, editionDate);
    },

    async searchXPosts(query, editionDate) {
      const primary = await searchTwitterApiIoPosts(query, editionDate);
      if (primary.length > 0) return primary;
      return searchSocialDataPosts(query, editionDate);
    },

    async lookupXUserRecent(handle, editionDate) {
      const clean = sanitizeXHandleForLookup(handle);
      if (!clean) return [];
      const primary = await fetchTwitterApiIoUserLastTweets(clean, editionDate);
      if (primary.length > 0) return primary;
      return searchSocialDataPosts(`from:${clean}`, editionDate);
    },

    async searchWebNews(rawQuery, editionDate) {
      return searchWebNewsWithFallback(rawQuery, editionDate);
    },

    async fetchArticleExcerpt(url) {
      return safeFetchArticle(url, articleCache);
    },

    async inspectTweetImage(imageUrl, editionDate) {
      if (!isAllowedTweetMediaUrl(imageUrl)) return null;
      try {
        const res = await fetch(imageUrl, {
          method: 'GET',
          redirect: 'error',
          headers: { 'User-Agent': 'xhappening-wire-bot/2.0 (+https://xhappening.com)' },
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) return null;
        const mime = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
        if (!mime.startsWith('image/')) return null;

        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength === 0 || buf.byteLength > 2 * 1024 * 1024) return null;

        const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
        const ocr = await callEditorialVisionOcr({ imageDataUrl: dataUrl, editionDate });
        return ocr.text.trim().slice(0, 900) || null;
      } catch {
        return null;
      }
    },

    async retrieveHistoricalCandidates(params) {
      // Bound DB queries to max 2 concurrent per story to protect Pool(max=15)
      const dbLimit = pLimit(editorialConfig.limits.maxParallelDbQueriesPerStory);
      const ninetyDaysAgo = shiftDate(params.editionDate, -90);
      const oneEightyDaysAgo = shiftDate(params.editionDate, -180);

      const lowerHandles = Array.from(
        new Set(
          params.entityHandles
            .map((h) => h.trim().toLowerCase())
            .filter((h) => h.length >= 2)
            .map((h) => (h.startsWith('@') ? h : `@${h}`)),
        ),
      );
      const cleanNames = Array.from(
        new Set(params.entityNames.map((n) => n.trim()).filter((n) => n.length >= 3)),
      ).slice(0, 5);
      const ftsQuery = [...cleanNames, ...params.keywords]
        .join(' ')
        .replace(/[^\w\s-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);

      const [todayPublished, recentArcs, entityEvents, ftsEvents] = await Promise.all([
        // Channel 1: Today's Published Events (full summaries + updates)
        dbLimit(async () => {
          const rows = await db
            .select({
              id: events.id,
              slug: events.slug,
              editionDate: events.editionDate,
              storyArcId: events.storyArcId,
              headline: events.headline,
              category: events.category,
              originSummary: events.originSummary,
            })
            .from(events)
            .where(
              and(eq(events.editionDate, params.editionDate), eq(events.editorialState, 'published')),
            )
            .orderBy(desc(events.publishedAt))
            .limit(20);
          return rows;
        }),

        // Channel 2: Active/Developing + Recent 90d + Trigram-Matched 180d Story Arcs
        dbLimit(async () => {
          const rows = await db
            .select({
              id: storyArcs.id,
              slug: storyArcs.slug,
              title: storyArcs.title,
              currentSummary: storyArcs.currentSummary,
              status: storyArcs.status,
              firstSeenDate: storyArcs.firstSeenDate,
              lastUpdatedAt: storyArcs.lastUpdatedAt,
            })
            .from(storyArcs)
            .where(
              or(
                inArray(storyArcs.status, ['developing', 'ongoing']),
                gte(storyArcs.firstSeenDate, oneEightyDaysAgo),
              ),
            )
            .orderBy(desc(storyArcs.lastUpdatedAt))
            .limit(25);
          return rows;
        }),

        // Channel 3: Case-Insensitive Entity-Graph Overlap across Past Published Events (90d)
        dbLimit(async () => {
          if (lowerHandles.length === 0 && cleanNames.length === 0) return [];
          const entConds = [];
          if (lowerHandles.length > 0) {
            entConds.push(
              sql`LOWER(${entities.xHandle}) IN (${sql.join(
                lowerHandles.map((h) => sql`${h}`),
                sql`, `,
              )})`,
            );
          }
          for (const name of cleanNames.slice(0, 3)) {
            entConds.push(sql`similarity(${entities.name}, ${name}) > 0.45`);
          }
          const matchedEnts = await db
            .select({ id: entities.id, xHandle: entities.xHandle })
            .from(entities)
            .where(or(...entConds))
            .limit(12);

          if (matchedEnts.length === 0) return [];
          const entIds = matchedEnts.map((e) => e.id);

          return db
            .select({
              id: events.id,
              slug: events.slug,
              editionDate: events.editionDate,
              storyArcId: events.storyArcId,
              headline: events.headline,
              category: events.category,
              originSummary: events.originSummary,
            })
            .from(eventEntities)
            .innerJoin(events, eq(eventEntities.eventId, events.id))
            .where(
              and(
                inArray(eventEntities.entityId, entIds),
                eq(events.editorialState, 'published'),
                lt(events.editionDate, params.editionDate),
                gte(events.editionDate, ninetyDaysAgo),
              ),
            )
            .orderBy(desc(events.editionDate), desc(events.publishedAt))
            .limit(10);
        }),

        // Channel 4: Postgres FTS across Past Published Events (180d)
        dbLimit(async () => {
          if (ftsQuery.length < 3) return [];
          return db
            .select({
              id: events.id,
              slug: events.slug,
              editionDate: events.editionDate,
              storyArcId: events.storyArcId,
              headline: events.headline,
              category: events.category,
              originSummary: events.originSummary,
            })
            .from(events)
            .where(
              and(
                eq(events.editorialState, 'published'),
                lt(events.editionDate, params.editionDate),
                gte(events.editionDate, oneEightyDaysAgo),
                sql`${events.searchVector} @@ websearch_to_tsquery('english', ${ftsQuery})`,
              ),
            )
            .orderBy(
              desc(sql`ts_rank(${events.searchVector}, websearch_to_tsquery('english', ${ftsQuery}))`),
              desc(events.editionDate),
            )
            .limit(8);
        }),
      ]);

      const merged: HistoricalArchiveEvidence[] = [];
      const seenKeys = new Set<string>();
      let idx = 1;

      const pushItem = (item: Omit<HistoricalArchiveEvidence, 'id'>, dedupKey: string) => {
        if (seenKeys.has(dedupKey) || merged.length >= 16) return;
        seenKeys.add(dedupKey);
        merged.push({ id: `H${idx++}`, ...item });
      };

      for (const ev of todayPublished) {
        pushItem(
          {
            kind: 'today_event',
            eventId: ev.id,
            storyArcId: ev.storyArcId,
            slug: ev.slug,
            editionDate: ev.editionDate,
            titleOrHeadline: ev.headline,
            summary: ev.originSummary.slice(0, 320),
            category: ev.category,
            entityHandles: [],
            matchReason: 'same_day_published_event',
          },
          `ev:${ev.id}`,
        );
      }

      for (const arc of recentArcs.slice(0, 8)) {
        pushItem(
          {
            kind: 'story_arc',
            storyArcId: arc.id,
            slug: arc.slug,
            editionDate: arc.firstSeenDate,
            titleOrHeadline: arc.title,
            summary: arc.currentSummary.slice(0, 340),
            status: arc.status,
            lastUpdatedAt: arc.lastUpdatedAt.toISOString(),
            entityHandles: [],
            matchReason: 'active_or_recent_story_arc',
          },
          `arc:${arc.id}`,
        );
      }

      for (const ev of entityEvents) {
        pushItem(
          {
            kind: 'past_event',
            eventId: ev.id,
            storyArcId: ev.storyArcId,
            slug: ev.slug,
            editionDate: ev.editionDate,
            titleOrHeadline: ev.headline,
            summary: ev.originSummary.slice(0, 320),
            category: ev.category,
            entityHandles: lowerHandles,
            matchReason: 'entity_graph_overlap',
          },
          `ev:${ev.id}`,
        );
      }

      for (const ev of ftsEvents) {
        pushItem(
          {
            kind: 'past_event',
            eventId: ev.id,
            storyArcId: ev.storyArcId,
            slug: ev.slug,
            editionDate: ev.editionDate,
            titleOrHeadline: ev.headline,
            summary: ev.originSummary.slice(0, 320),
            category: ev.category,
            entityHandles: [],
            matchReason: 'full_text_search_match',
          },
          `ev:${ev.id}`,
        );
      }

      return merged;
    },

    async lookupArchiveEventDetails(eventId) {
      const ev = await db.query.events.findFirst({
        where: and(eq(events.id, eventId), eq(events.editorialState, 'published')),
      });
      if (!ev) return null;

      const [recs, upds] = await Promise.all([
        db
          .select({ authorHandle: receipts.authorHandle, contentSnapshot: receipts.contentSnapshot })
          .from(receipts)
          .where(eq(receipts.eventId, eventId))
          .orderBy(asc(receipts.sortOrder))
          .limit(3),
        db
          .select({ summary: eventUpdates.summary, occurredAt: eventUpdates.occurredAt })
          .from(eventUpdates)
          .where(eq(eventUpdates.eventId, eventId))
          .orderBy(asc(eventUpdates.occurredAt))
          .limit(3),
      ]);

      const parts = [
        `[${ev.editionDate}] ${ev.headline}`,
        `Origin: ${ev.originSummary}`,
        `Responses: ${ev.discourseSummary}`,
        ...upds.map((u) => `Update (${u.occurredAt.toISOString()}): ${u.summary}`),
        ...recs.map((r) => `Prior Receipt (${r.authorHandle}): ${r.contentSnapshot.slice(0, 220)}`),
      ];
      return parts.join('\n').slice(0, 1_800);
    },
  };
}
