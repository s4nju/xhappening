import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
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

export async function hydrateStoryArcSummaries(arcIds?: string[]) {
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
          .orderBy(desc(storyArcs.lastUpdatedAt))
          .limit(12);

  if (arcRows.length === 0) return [];

  const ids = arcRows.map((a) => a.id);
  const counts = await db
    .select({
      storyArcId: events.storyArcId,
      eventCount: sql<number>`count(*)::int`,
      dayCount: sql<number>`count(distinct ${events.editionDate})::int`,
    })
    .from(events)
    .where(and(inArray(events.storyArcId, ids), eq(events.editorialState, 'published')))
    .groupBy(events.storyArcId);

  const countMap = new Map(
    counts.map((c) => [c.storyArcId, { eventCount: c.eventCount, dayCount: c.dayCount }]),
  );

  return arcRows.map((a) => {
    const stats = countMap.get(a.id) ?? { eventCount: 0, dayCount: 0 };
    return {
      id: a.id,
      slug: a.slug,
      title: a.title,
      current_summary: a.currentSummary,
      status: a.status,
      first_seen_date: a.firstSeenDate,
      last_updated_at: a.lastUpdatedAt.toISOString(),
      event_count: stats.eventCount,
      day_count: Math.max(stats.dayCount, stats.eventCount > 0 ? 1 : 0),
    };
  });
}

export function sortEventsForWire<
  T extends { pinOrder: number | null; heatTier: HeatTier; publishedAt: Date | null; createdAt: Date },
>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    // 1. Pinned items first (1..N ascending)
    if (a.pinOrder !== null && b.pinOrder !== null && a.pinOrder !== b.pinOrder) {
      return a.pinOrder - b.pinOrder;
    }
    if (a.pinOrder !== null && b.pinOrder === null) return -1;
    if (a.pinOrder === null && b.pinOrder !== null) return 1;

    // 2. Heat tier descending (all_timer > blowing_up > trending > simmering)
    const heatDiff = HEAT_TIER_RANK[b.heatTier] - HEAT_TIER_RANK[a.heatTier];
    if (heatDiff !== 0) return heatDiff;

    // 3. Published timestamp descending
    const timeA = (a.publishedAt ?? a.createdAt).getTime();
    const timeB = (b.publishedAt ?? b.createdAt).getTime();
    return timeB - timeA;
  });
}

export async function hydrateEventListItems(eventRows: Array<typeof events.$inferSelect>) {
  if (eventRows.length === 0) return [];

  const eventIds = eventRows.map((e) => e.id);
  const storyArcIds = Array.from(
    new Set(eventRows.map((e) => e.storyArcId).filter((id): id is string => Boolean(id))),
  );

  const [receiptRows, updateStats, entityLinks, storySummaries] = await Promise.all([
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
    storyArcIds.length > 0 ? hydrateStoryArcSummaries(storyArcIds) : Promise.resolve([]),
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
  const storyMap = new Map(storySummaries.map((s) => [s.id, s]));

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
      story_arc: row.storyArcId ? (storyMap.get(row.storyArcId) ?? null) : null,
      headline: row.headline,
      category: row.category as Category,
      verification_status: row.verificationStatus as VerificationStatus,
      heat_tier: row.heatTier as HeatTier,
      pin_order: row.pinOrder,
      tldr_bullets: Array.isArray(row.tldrBullets) ? row.tldrBullets : [],
      origin_summary: row.originSummary,
      discourse_summary: row.discourseSummary,
      editorial_state: row.editorialState,
      is_autopilot: row.isAutopilot,
      og_image_url: resolveCdnUrl(row.ogImageR2Key),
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

export async function buildDailyEditionPayload(editionDate: string) {
  const [editionRow, publishedEventRows, allPublishedDates, activeArcs, lastSweepAt] =
    await Promise.all([
      db.query.dailyEditions.findFirst({
        where: eq(dailyEditions.editionDate, editionDate),
      }),
      db
        .select()
        .from(events)
        .where(and(eq(events.editionDate, editionDate), eq(events.editorialState, 'published'))),
      db
        .selectDistinct({ editionDate: events.editionDate })
        .from(events)
        .where(eq(events.editorialState, 'published'))
        .orderBy(asc(events.editionDate)),
      hydrateStoryArcSummaries(),
      getLastSweepAt(),
    ]);

  const sortedEvents = sortEventsForWire(publishedEventRows);
  const hydratedEvents = await hydrateEventListItems(sortedEvents);

  // Main character spotlight
  let mainCharacter = null;
  if (editionRow?.mainCharacterEntityId) {
    const mcEntity = await db.query.entities.findFirst({
      where: eq(entities.id, editionRow.mainCharacterEntityId),
    });
    if (mcEntity) {
      const mcEvent = editionRow.mainCharacterEventId
        ? hydratedEvents.find((e) => e.id === editionRow.mainCharacterEventId) ?? null
        : hydratedEvents[0] ?? null;

      mainCharacter = {
        entity: serializeEntity(mcEntity),
        event_id: mcEvent?.id ?? editionRow.mainCharacterEventId ?? null,
        event_slug: mcEvent?.slug ?? null,
        event_headline: mcEvent?.headline ?? null,
        event_heat_tier: mcEvent?.heat_tier ?? null,
        event_verification_status: mcEvent?.verification_status ?? null,
        event_receipt_count: mcEvent?.receipt_count ?? null,
        blurb: editionRow.mainCharacterBlurb,
      };
    }
  }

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
    story_count: hydratedEvents.length,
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
