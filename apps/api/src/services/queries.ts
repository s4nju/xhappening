import { and, asc, desc, eq, exists, inArray, ne, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  appSettings,
  dailyEditions,
  entities,
  eventEntities,
  events,
  eventUpdates,
  receipts,
  storyArcs,
  type EngagementSnapshot,
} from '../db/schema.js';
import { HEAT_TIER_RANK, type Category, type HeatTier, type VerificationStatus } from '../lib/slug.js';
import { resolveCdnUrl } from './r2.js';

export function serializeEntity(
  row: typeof entities.$inferSelect,
  role?: 'primary' | 'mentioned',
) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    x_handle: row.xHandle,
    entity_type: row.entityType,
    short_bio: row.shortBio,
    avatar_url: resolveCdnUrl(row.avatarR2Key),
    main_character_count: row.mainCharacterCount,
    ...(role ? { role } : {}),
  };
}

export function serializeReceipt(row: typeof receipts.$inferSelect) {
  return {
    id: row.id,
    event_id: row.eventId,
    event_update_id: row.eventUpdateId,
    platform: row.platform,
    external_post_id: row.externalPostId,
    conversation_id: row.conversationId ?? null,
    author_handle: row.authorHandle,
    author_name: row.authorName,
    author_avatar_url: resolveCdnUrl(row.authorAvatarR2Key),
    content_snapshot: row.contentSnapshot,
    quoted_handle: row.quotedHandle,
    quoted_snapshot: row.quotedSnapshot,
    media_r2_key: row.mediaR2Key,
    media_url: resolveCdnUrl(row.mediaR2Key),
    source_url: row.sourceUrl,
    archive_url: row.archiveUrl,
    engagement_snapshot: (row.engagementSnapshot ?? {}) as EngagementSnapshot,
    is_deleted: row.isDeleted,
    posted_at: row.postedAt ? row.postedAt.toISOString() : null,
    sort_order: row.sortOrder,
    created_at: row.createdAt.toISOString(),
  };
}

export function serializeEventUpdate(row: typeof eventUpdates.$inferSelect) {
  return {
    id: row.id,
    event_id: row.eventId,
    summary: row.summary,
    occurred_at: row.occurredAt.toISOString(),
    created_at: row.createdAt.toISOString(),
  };
}

export async function getLastSweepAt(): Promise<string | null> {
  const row = await db.query.appSettings.findFirst({
    where: eq(appSettings.key, 'last_sweep_at'),
  });
  const ts = row?.value?.timestamp;
  return typeof ts === 'string' ? ts : null;
}

export async function getAutopilotSetting(): Promise<boolean> {
  const row = await db.query.appSettings.findFirst({
    where: eq(appSettings.key, 'autopilot_enabled'),
  });
  return Boolean(row?.value?.enabled);
}

export function serializeStoryArc(row: typeof storyArcs.$inferSelect) {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    current_summary: row.currentSummary,
    status: row.status,
    first_seen_date: row.firstSeenDate,
    last_updated_at: row.lastUpdatedAt.toISOString(),
  };
}

export async function hydrateStoryArcSummaries(arcIds?: string[], category?: Category) {
  // Match before limiting the rail, while keeping counts and covers for the full arc.
  const categoryFilter = category
    ? and(
        ne(storyArcs.status, 'resolved'),
        exists(
          db.select({ id: events.id }).from(events).where(and(
            eq(events.storyArcId, storyArcs.id),
            eq(events.editorialState, 'published'),
            eq(events.category, category),
          )),
        ),
      )
    : undefined;
  const arcRows =
    arcIds && arcIds.length > 0
      ? await db
          .select()
          .from(storyArcs)
          .where(inArray(storyArcs.id, arcIds))
          .orderBy(desc(storyArcs.lastUpdatedAt))
      : await db
          .select()
          .from(storyArcs)
          .where(categoryFilter)
          .orderBy(desc(storyArcs.lastUpdatedAt))
          .limit(12);

  if (arcRows.length === 0) return [];

  const ids = arcRows.map((a) => a.id);
  const counts = await db
    .select({
      storyArcId: events.storyArcId,
      eventCount: sql<number>`count(*)::int`,
      dayCount: sql<number>`count(distinct ${events.editionDate})::int`,
      coverEventId: sql<string | null>`(array_agg(${events.id}
        order by ${events.publishedAt} desc nulls last, ${events.id})
        filter (where ${events.posterR2Key} is not null))[1]`,
    })
    .from(events)
    .where(and(inArray(events.storyArcId, ids), eq(events.editorialState, 'published')))
    .groupBy(events.storyArcId);

  const countMap = new Map(
    counts.map((c) => [c.storyArcId, c]),
  );

  return arcRows.map((a) => {
    const stats = countMap.get(a.id) ?? { eventCount: 0, dayCount: 0, coverEventId: null };
    return {
      ...serializeStoryArc(a),
      cover_event_id: stats.coverEventId,
      event_count: stats.eventCount,
      day_count: Math.max(stats.dayCount, stats.eventCount > 0 ? 1 : 0),
    };
  });
}

export async function getStoryArcLink(storyArcId: string | null) {
  if (!storyArcId) return null;

  const storyArc = await db.query.storyArcs.findFirst({
    columns: { slug: true, title: true },
    where: eq(storyArcs.id, storyArcId),
  });
  return storyArc ?? null;
}

/**
 * Ranks stories for an edition wire:
 *  1. Manual `pinOrder` items always stay pinned at top (1..N ascending).
 *  2. Blended Heat + Recency score: each heat tier step (`all_timer` > `blowing_up` > `trending` > `simmering`)
 *     is worth ~3.5 hours of freshness so breakout viral stories lead the page over minor routine posts,
 *     while brand-new stories still surface cleanly.
 */
const HEAT_TIER_FRESHNESS_BONUS_MS = 3.5 * 60 * 60 * 1000;

export function sortEventsForWire<
  T extends {
    pinOrder: number | null;
    heatTier?: HeatTier | string | null;
    publishedAt: Date | null;
    createdAt: Date;
  },
>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    // 1. Pinned items first (1..N ascending)
    if (a.pinOrder !== null && b.pinOrder !== null && a.pinOrder !== b.pinOrder) {
      return a.pinOrder - b.pinOrder;
    }
    if (a.pinOrder !== null && b.pinOrder === null) return -1;
    if (a.pinOrder === null && b.pinOrder !== null) return 1;

    // 2. Heat-weighted recency score
    const heatA = HEAT_TIER_RANK[(a.heatTier as HeatTier) ?? 'trending'] ?? 2;
    const heatB = HEAT_TIER_RANK[(b.heatTier as HeatTier) ?? 'trending'] ?? 2;
    const scoreA = (a.publishedAt ?? a.createdAt).getTime() + heatA * HEAT_TIER_FRESHNESS_BONUS_MS;
    const scoreB = (b.publishedAt ?? b.createdAt).getTime() + heatB * HEAT_TIER_FRESHNESS_BONUS_MS;
    if (scoreB !== scoreA) return scoreB - scoreA;

    const timeA = (a.publishedAt ?? a.createdAt).getTime();
    const timeB = (b.publishedAt ?? b.createdAt).getTime();
    return timeB - timeA;
  });
}

export async function hydrateEventListItems(eventRows: Array<typeof events.$inferSelect>) {
  if (eventRows.length === 0) return [];

  const eventIds = eventRows.map((e) => e.id);

  const [receiptRows, updateStats, entityLinks] = await Promise.all([
    db
      .select()
      .from(receipts)
      .where(inArray(receipts.eventId, eventIds))
      .orderBy(asc(receipts.sortOrder), asc(receipts.createdAt)),
    db
      .select({
        eventId: eventUpdates.eventId,
        count: sql<number>`count(*)::int`,
        latestAt: sql<Date | null>`max(${eventUpdates.occurredAt})`,
      })
      .from(eventUpdates)
      .where(inArray(eventUpdates.eventId, eventIds))
      .groupBy(eventUpdates.eventId),
    db
      .select({
        eventId: eventEntities.eventId,
        role: eventEntities.role,
        entity: entities,
      })
      .from(eventEntities)
      .innerJoin(entities, eq(eventEntities.entityId, entities.id))
      .where(inArray(eventEntities.eventId, eventIds)),
  ]);

  const receiptCountMap = new Map<string, number>();
  const leadReceiptMap = new Map<string, ReturnType<typeof serializeReceipt>>();
  for (const r of receiptRows) {
    receiptCountMap.set(r.eventId, (receiptCountMap.get(r.eventId) ?? 0) + 1);
    if (!leadReceiptMap.has(r.eventId)) {
      leadReceiptMap.set(r.eventId, serializeReceipt(r));
    }
  }
  const updateStatMap = new Map(
    updateStats.map((u) => [
      u.eventId,
      {
        count: u.count,
        latestAt: u.latestAt ? new Date(u.latestAt).toISOString() : null,
      },
    ]),
  );

  const entityMap = new Map<string, Array<ReturnType<typeof serializeEntity>>>();
  for (const link of entityLinks) {
    const list = entityMap.get(link.eventId) ?? [];
    list.push(
      serializeEntity(
        link.entity,
        link.role === 'primary' ? 'primary' : 'mentioned',
      ),
    );
    entityMap.set(link.eventId, list);
  }
  for (const [, list] of entityMap) {
    list.sort((a, b) => (a.role === 'primary' ? -1 : 1) - (b.role === 'primary' ? -1 : 1));
  }

  return eventRows.map((row) => {
    const upd = updateStatMap.get(row.id);
    return {
      id: row.id,
      slug: row.slug,
      edition_date: row.editionDate,
      story_arc_id: row.storyArcId,
      headline: row.headline,
      category: row.category as Category,
      verification_status: row.verificationStatus as VerificationStatus,
      heat_tier: row.heatTier as HeatTier,
      pin_order: row.pinOrder,
      tldr_bullets: Array.isArray(row.tldrBullets) ? row.tldrBullets : [],
      background_context: row.backgroundContext ?? null,
      origin_summary: row.originSummary,
      discourse_summary: row.discourseSummary,
      editorial_state: row.editorialState,
      is_autopilot: row.isAutopilot,
      og_image_url: resolveCdnUrl(row.ogImageR2Key),
      poster_r2_key: row.posterR2Key ?? null,
      poster_url: resolveCdnUrl(row.posterR2Key),
      correction_note: row.correctionNote,
      corrected_at: row.correctedAt ? row.correctedAt.toISOString() : null,
      published_at: row.publishedAt ? row.publishedAt.toISOString() : null,
      updated_at: row.updatedAt.toISOString(),
      receipt_count: receiptCountMap.get(row.id) ?? 0,
      ...(leadReceiptMap.has(row.id) ? { lead_receipt: leadReceiptMap.get(row.id) } : {}),
      update_count: upd?.count ?? 0,
      latest_update_at: upd?.latestAt ?? null,
      entities: entityMap.get(row.id) ?? [],
    };
  });
}

export async function buildDailyEditionPayload(editionDate: string, category?: Category) {
  const publishedFilter = and(
    eq(events.editorialState, 'published'),
    category ? eq(events.category, category) : undefined,
  );
  const [editionRow, publishedEventRows, allPublishedDates, activeArcs, lastSweepAt] =
    await Promise.all([
      db.query.dailyEditions.findFirst({
        where: eq(dailyEditions.editionDate, editionDate),
      }),
      db
        .select()
        .from(events)
        .where(and(eq(events.editionDate, editionDate), publishedFilter)),
      db
        .selectDistinct({ editionDate: events.editionDate })
        .from(events)
        .where(publishedFilter)
        .orderBy(asc(events.editionDate)),
      hydrateStoryArcSummaries(undefined, category),
      getLastSweepAt(),
    ]);

  const sortedEvents = sortEventsForWire(publishedEventRows);
  const hydratedEvents = await hydrateEventListItems(sortedEvents);

  // Main character spotlight intentionally disabled for neutral editorial framing
  const mainCharacter = null;

  // Prev / next available edition dates
  const dateList = allPublishedDates.map((d) => d.editionDate);
  let prevDate: string | null = null;
  let nextDate: string | null = null;
  for (const d of dateList) {
    if (d < editionDate) prevDate = d;
    if (d > editionDate && !nextDate) nextDate = d;
  }

  const activeOnlyArcs = activeArcs
    .filter((a) => a.status !== 'resolved' && a.event_count > 0)
    .slice(0, 5);

  return {
    edition_date: editionDate,
    headline_summary: editionRow?.headlineSummary ?? null,
    is_autopilot_edition: editionRow?.isAutopilotEdition ?? false,
    og_image_url: resolveCdnUrl(editionRow?.ogImageR2Key),
    digest_sent_at: editionRow?.digestSentAt ? editionRow.digestSentAt.toISOString() : null,
    main_character: mainCharacter,
    events: hydratedEvents,
    prev_date: prevDate,
    next_date: nextDate,
    active_story_arcs: activeOnlyArcs,
    last_sweep_at: lastSweepAt,
  };
}

export async function ensureDailyEditionExists(editionDate: string) {
  await db
    .insert(dailyEditions)
    .values({ editionDate })
    .onConflictDoNothing({ target: dailyEditions.editionDate });
}

export async function recalculateEntityMainCharacterCount(entityId: string) {
  const result = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(dailyEditions)
    .where(eq(dailyEditions.mainCharacterEntityId, entityId));
  const count = result[0]?.count ?? 0;
  await db
    .update(entities)
    .set({ mainCharacterCount: count, updatedAt: new Date() })
    .where(eq(entities.id, entityId));
  return count;
}
