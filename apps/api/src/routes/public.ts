import crypto from 'node:crypto';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { and, asc, desc, eq, ilike, inArray, ne, or, sql } from 'drizzle-orm';
import { config } from '../config.js';
import { db } from '../db/index.js';
import {
  dailyEditions,
  entities,
  eventEntities,
  eventRelations,
  events,
  eventUpdates,
  receipts,
  storyArcs,
  submissions,
  subscribers,
} from '../db/schema.js';
import { isValidIsoDate, todayET } from '../lib/time.js';
import {
  ArchiveDateItemSchema,
  CategorySchema,
  DailyEditionPayloadSchema,
  EntityDetailSchema,
  ErrorResponseSchema,
  EventDetailSchema,
  EventListItemSchema,
  HeatTierSchema,
  SearchResponseSchema,
  StoryArcDetailSchema,
  StoryArcSummarySchema,
  TodayEditionResponseSchema,
} from '../schemas/api.js';
import { resolveCdnUrl } from '../services/r2.js';
import {
  buildDailyEditionPayload,
  getStoryArcLink,
  hydrateEventListItems,
  hydrateStoryArcSummaries,
  serializeEntity,
  serializeEventUpdate,
  serializeReceipt,
  serializeStoryArc,
} from '../services/queries.js';
import { getStoryCover } from '../services/story-cover.js';
import { sendResendEmail } from '../services/resend.js';
import { verifyTurnstileToken } from '../services/turnstile.js';

export const publicRoutes = new OpenAPIHono();

publicRoutes.get('/story-covers/:eventId', async (c) => {
  const id = z.string().uuid().safeParse(c.req.param('eventId'));
  if (!id.success) return c.notFound();
  const cover = await getStoryCover(id.data).catch((error) => {
    console.warn('[story-cover] Unable to render thumbnail', id.data, error);
    return null;
  });
  if (!cover) return c.notFound();
  return new Response(new Uint8Array(cover), {
    headers: { 'Content-Type': 'image/webp', 'Cache-Control': 'public, max-age=300, s-maxage=3600' },
  });
});

// 1. GET /v1/editions/today
const getTodayEditionRoute = createRoute({
  method: 'get',
  path: '/editions/today',
  tags: ['Public'],
  summary: 'Get current US-ET edition with early-day fallback',
  request: { query: z.object({ category: CategorySchema.optional() }) },
  responses: {
    200: {
      description: 'Today edition payload with optional fallback edition when < 3 stories published',
      content: { 'application/json': { schema: TodayEditionResponseSchema } },
    },
  },
});

publicRoutes.openapi(getTodayEditionRoute, async (c) => {
  const { category } = c.req.valid('query');
  const todayDate = todayET();
  const todayPayload = await buildDailyEditionPayload(todayDate, category);
  const isEarlyEdition = todayPayload.events.length < 3;

  let fallbackEdition = null;
  if (isEarlyEdition && todayPayload.prev_date) {
    const candidateFallback = await buildDailyEditionPayload(todayPayload.prev_date, category);
    if (candidateFallback.events.length > 0) {
      fallbackEdition = candidateFallback;
    }
  }

  return c.json(
    {
      today_date_et: todayDate,
      is_early_edition: isEarlyEdition,
      edition: todayPayload,
      fallback_edition: fallbackEdition,
    },
    200,
  );
});

// 2. GET /v1/editions/:date
const getEditionByDateRoute = createRoute({
  method: 'get',
  path: '/editions/{date}',
  tags: ['Public'],
  summary: 'Get specific YYYY-MM-DD US-ET edition',
  request: {
    params: z.object({
      date: z.string().openapi({ param: { name: 'date', in: 'path' }, example: '2026-12-01' }),
    }),
    query: z.object({ category: CategorySchema.optional() }),
  },
  responses: {
    200: {
      description: 'Daily edition payload',
      content: { 'application/json': { schema: DailyEditionPayloadSchema } },
    },
    400: {
      description: 'Invalid date format',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

publicRoutes.openapi(getEditionByDateRoute, async (c) => {
  const { date } = c.req.valid('param');
  const { category } = c.req.valid('query');
  if (!isValidIsoDate(date)) {
    return c.json({ error: 'Invalid date format; expected YYYY-MM-DD' }, 400);
  }
  const payload = await buildDailyEditionPayload(date, category);
  return c.json(payload, 200);
});

// 3. GET /v1/archive/dates
const getArchiveDatesRoute = createRoute({
  method: 'get',
  path: '/archive/dates',
  tags: ['Public'],
  summary: 'List all archived edition dates with story counts for Calendar Picker',
  responses: {
    200: {
      description: 'List of archived edition dates',
      content: {
        'application/json': {
          schema: z.object({
            dates: z.array(ArchiveDateItemSchema),
          }),
        },
      },
    },
  },
});

publicRoutes.openapi(getArchiveDatesRoute, async (c) => {
  const rows = await db
    .select({
      editionDate: dailyEditions.editionDate,
      headlineSummary: dailyEditions.headlineSummary,
      isAutopilotEdition: dailyEditions.isAutopilotEdition,
      mainCharacterName: entities.name,
      mainCharacterHandle: entities.xHandle,
      storyCount: sql<number>`count(${events.id}) filter (where ${events.editorialState} = 'published')::int`,
    })
    .from(dailyEditions)
    .leftJoin(entities, eq(dailyEditions.mainCharacterEntityId, entities.id))
    .leftJoin(events, eq(dailyEditions.editionDate, events.editionDate))
    .groupBy(
      dailyEditions.editionDate,
      dailyEditions.headlineSummary,
      dailyEditions.isAutopilotEdition,
      entities.name,
      entities.xHandle,
    )
    .orderBy(desc(dailyEditions.editionDate));

  return c.json(
    {
      dates: rows.map((r) => ({
        edition_date: r.editionDate,
        story_count: r.storyCount,
        headline_summary: r.headlineSummary,
        is_autopilot_edition: r.isAutopilotEdition,
        main_character_name: r.mainCharacterName,
        main_character_handle: r.mainCharacterHandle,
      })),
    },
    200,
  );
});

// 4. GET /v1/events/:slug
const getEventBySlugRoute = createRoute({
  method: 'get',
  path: '/events/{slug}',
  tags: ['Public'],
  summary: 'Get full published Event brief with Same-Day Updates, Receipts, Entities, and Story Arc',
  request: {
    params: z.object({
      slug: z.string().openapi({ param: { name: 'slug', in: 'path' } }),
    }),
  },
  responses: {
    200: {
      description: 'Full event detail',
      content: { 'application/json': { schema: EventDetailSchema } },
    },
    404: {
      description: 'Event not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

publicRoutes.openapi(getEventBySlugRoute, async (c) => {
  const { slug } = c.req.valid('param');
  const eventRow = await db.query.events.findFirst({
    where: and(eq(events.slug, slug), eq(events.editorialState, 'published')),
  });
  if (!eventRow) {
    return c.json({ error: 'Event not found' }, 404);
  }

  const [hydratedList, storyArc, updateRows, receiptRows, explicitRelRows, fallbackRelRows] =
    await Promise.all([
      hydrateEventListItems([eventRow]),
      getStoryArcLink(eventRow.storyArcId),
      db
        .select()
        .from(eventUpdates)
        .where(eq(eventUpdates.eventId, eventRow.id))
        .orderBy(asc(eventUpdates.occurredAt)),
      db
        .select()
        .from(receipts)
        .where(eq(receipts.eventId, eventRow.id))
        .orderBy(asc(receipts.sortOrder), asc(receipts.createdAt)),
      // Bidirectional explicit event_relations lookup (Day 1 <-> Day 2), published only
      db
        .select({
          eventId: eventRelations.eventId,
          relatedEventId: eventRelations.relatedEventId,
        })
        .from(eventRelations)
        .where(
          or(
            eq(eventRelations.eventId, eventRow.id),
            eq(eventRelations.relatedEventId, eventRow.id),
          ),
        )
        .limit(8),
      db
        .select({
          id: events.id,
          slug: events.slug,
          editionDate: events.editionDate,
          headline: events.headline,
          category: events.category,
          heatTier: events.heatTier,
        })
        .from(events)
        .where(
          and(
            eq(events.editorialState, 'published'),
            ne(events.id, eventRow.id),
            eventRow.storyArcId
              ? or(eq(events.storyArcId, eventRow.storyArcId), eq(events.category, eventRow.category))
              : eq(events.category, eventRow.category),
          ),
        )
        .orderBy(desc(events.editionDate), desc(events.publishedAt))
        .limit(4),
    ]);

  const explicitTargetIds = Array.from(
    new Set(
      explicitRelRows.map((r) => (r.eventId === eventRow.id ? r.relatedEventId : r.eventId)),
    ),
  );
  const explicitEvents =
    explicitTargetIds.length > 0
      ? await db
          .select({
            id: events.id,
            slug: events.slug,
            editionDate: events.editionDate,
            headline: events.headline,
            category: events.category,
            heatTier: events.heatTier,
          })
          .from(events)
          .where(and(inArray(events.id, explicitTargetIds), eq(events.editorialState, 'published')))
          .orderBy(desc(events.editionDate), desc(events.publishedAt))
          .limit(4)
      : [];

  const mergedRelated = [...explicitEvents];
  const seenRelIds = new Set(mergedRelated.map((r) => r.id));
  for (const fb of fallbackRelRows) {
    if (mergedRelated.length >= 4) break;
    if (seenRelIds.has(fb.id)) continue;
    seenRelIds.add(fb.id);
    mergedRelated.push(fb);
  }

  const base = hydratedList[0]!;
  return c.json(
    {
      ...base,
      story_arc: storyArc,
      updates: updateRows.map(serializeEventUpdate),
      receipts: receiptRows.map(serializeReceipt),
      related_events: mergedRelated.map((r) => ({
        id: r.id,
        slug: r.slug,
        edition_date: r.editionDate,
        headline: r.headline,
        category: r.category,
        heat_tier: r.heatTier,
      })),
    },
    200,
  );
});

// 5. GET /v1/stories & GET /v1/stories/:slug
const listStoriesRoute = createRoute({
  method: 'get',
  path: '/stories',
  tags: ['Public'],
  summary: 'List recent multi-day Story Arcs',
  responses: {
    200: {
      description: 'Story arcs list',
      content: {
        'application/json': {
          schema: z.object({ stories: z.array(StoryArcSummarySchema) }),
        },
      },
    },
  },
});

publicRoutes.openapi(listStoriesRoute, async (c) => {
  const summaries = await hydrateStoryArcSummaries();
  return c.json({ stories: summaries }, 200);
});

const getStoryBySlugRoute = createRoute({
  method: 'get',
  path: '/stories/{slug}',
  tags: ['Public'],
  summary: 'Get multi-day Story Arc summary and chronological Event timeline',
  request: {
    params: z.object({
      slug: z.string().openapi({ param: { name: 'slug', in: 'path' } }),
    }),
  },
  responses: {
    200: {
      description: 'Story arc detail with chronological events',
      content: { 'application/json': { schema: StoryArcDetailSchema } },
    },
    404: {
      description: 'Story arc not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

publicRoutes.openapi(getStoryBySlugRoute, async (c) => {
  const { slug } = c.req.valid('param');
  const arcRow = await db.query.storyArcs.findFirst({
    where: eq(storyArcs.slug, slug),
  });
  if (!arcRow) {
    return c.json({ error: 'Story arc not found' }, 404);
  }

  const arcEventRows = await db
    .select()
    .from(events)
    .where(and(eq(events.storyArcId, arcRow.id), eq(events.editorialState, 'published')))
    .orderBy(desc(events.editionDate), desc(events.publishedAt));

  const hydratedEvents = await hydrateEventListItems(arcEventRows);

  return c.json(
    {
      ...serializeStoryArc(arcRow),
      events: hydratedEvents.map(({ receipt_count: _receiptCount, ...event }) => event),
    },
    200,
  );
});

// 6. GET /v1/entities/:slug
const getEntityBySlugRoute = createRoute({
  method: 'get',
  path: '/entities/{slug}',
  tags: ['Public'],
  summary: 'Get Entity / Main Character profile and chronological Event appearances',
  request: {
    params: z.object({
      slug: z.string().openapi({ param: { name: 'slug', in: 'path' } }),
    }),
  },
  responses: {
    200: {
      description: 'Entity detail and appearance history',
      content: { 'application/json': { schema: EntityDetailSchema } },
    },
    404: {
      description: 'Entity not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

publicRoutes.openapi(getEntityBySlugRoute, async (c) => {
  const { slug } = c.req.valid('param');
  const entityRow = await db.query.entities.findFirst({
    where: eq(entities.slug, slug),
  });
  if (!entityRow) {
    return c.json({ error: 'Entity not found' }, 404);
  }

  const [linkedRows, mcEditionRows] = await Promise.all([
    db
      .select({
        role: eventEntities.role,
        event: events,
      })
      .from(eventEntities)
      .innerJoin(events, eq(eventEntities.eventId, events.id))
      .where(
        and(eq(eventEntities.entityId, entityRow.id), eq(events.editorialState, 'published')),
      )
      .orderBy(desc(events.editionDate), desc(events.publishedAt)),
    db
      .select({ editionDate: dailyEditions.editionDate })
      .from(dailyEditions)
      .where(eq(dailyEditions.mainCharacterEntityId, entityRow.id)),
  ]);

  const mcDates = new Set(mcEditionRows.map((m) => m.editionDate));
  const roleByEventId = new Map(linkedRows.map((l) => [l.event.id, l.role]));
  const hydratedEvents = await hydrateEventListItems(linkedRows.map((l) => l.event));

  return c.json(
    {
      ...serializeEntity(entityRow),
      appearances: hydratedEvents.map((ev) => ({
        ...ev,
        entity_role: roleByEventId.get(ev.id) ?? 'mentioned',
        was_main_character: mcDates.has(ev.edition_date),
      })),
    },
    200,
  );
});

// 7. GET /v1/categories/:category
const getCategoryFeedRoute = createRoute({
  method: 'get',
  path: '/categories/{category}',
  tags: ['Public'],
  summary: 'Get paginated published events filtered by category beat',
  request: {
    params: z.object({
      category: CategorySchema.openapi({ param: { name: 'category', in: 'path' } }),
    }),
    query: z.object({
      limit: z.coerce.number().int().min(1).max(50).optional().default(20),
      offset: z.coerce.number().int().min(0).optional().default(0),
    }),
  },
  responses: {
    200: {
      description: 'Paginated category feed',
      content: {
        'application/json': {
          schema: z.object({
            category: CategorySchema,
            total: z.number().int(),
            limit: z.number().int(),
            offset: z.number().int(),
            events: z.array(EventListItemSchema),
          }),
        },
      },
    },
  },
});

publicRoutes.openapi(getCategoryFeedRoute, async (c) => {
  const { category } = c.req.valid('param');
  const { limit, offset } = c.req.valid('query');

  const [countResult, rows] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(events)
      .where(and(eq(events.category, category), eq(events.editorialState, 'published'))),
    db
      .select()
      .from(events)
      .where(and(eq(events.category, category), eq(events.editorialState, 'published')))
      .orderBy(desc(events.editionDate), desc(events.publishedAt))
      .limit(limit)
      .offset(offset),
  ]);

  const hydrated = await hydrateEventListItems(rows);
  return c.json(
    {
      category,
      total: countResult[0]?.count ?? 0,
      limit,
      offset,
      events: hydrated,
    },
    200,
  );
});

// 8. GET /v1/search?q=...
const searchRoute = createRoute({
  method: 'get',
  path: '/search',
  tags: ['Public'],
  summary: 'Unified Postgres FTS + pg_trgm search across Events, Story Arcs, Entities, and Receipts',
  request: {
    query: z.object({
      q: z.string().trim().min(1).max(120),
    }),
  },
  responses: {
    200: {
      description: 'Unified search results',
      content: { 'application/json': { schema: SearchResponseSchema } },
    },
  },
});

publicRoutes.openapi(searchRoute, async (c) => {
  const { q } = c.req.valid('query');
  const likePattern = `%${q}%`;

  const [eventHits, entityHits, storyHits, receiptHits] = await Promise.all([
    db
      .select({
        id: events.id,
        slug: events.slug,
        editionDate: events.editionDate,
        headline: events.headline,
        category: events.category,
        heatTier: events.heatTier,
        verificationStatus: events.verificationStatus,
        tldrBullets: events.tldrBullets,
        rank: sql<number>`ts_rank_cd(${events.searchVector}, websearch_to_tsquery('english', ${q}))`,
      })
      .from(events)
      .where(
        and(
          eq(events.editorialState, 'published'),
          or(
            sql`${events.searchVector} @@ websearch_to_tsquery('english', ${q})`,
            ilike(events.headline, likePattern),
            ilike(events.originSummary, likePattern),
          ),
        ),
      )
      .orderBy(
        desc(sql`ts_rank_cd(${events.searchVector}, websearch_to_tsquery('english', ${q}))`),
        desc(events.editionDate),
      )
      .limit(10),

    db
      .select()
      .from(entities)
      .where(
        or(
          ilike(entities.name, likePattern),
          ilike(entities.xHandle, likePattern),
          sql`similarity(${entities.name}, ${q}) > 0.25`,
          sql`similarity(coalesce(${entities.xHandle}, ''), ${q}) > 0.25`,
        ),
      )
      .orderBy(
        desc(
          sql`greatest(similarity(${entities.name}, ${q}), similarity(coalesce(${entities.xHandle}, ''), ${q}))`,
        ),
        desc(entities.mainCharacterCount),
      )
      .limit(8),

    db
      .select({ id: storyArcs.id })
      .from(storyArcs)
      .where(
        or(
          ilike(storyArcs.title, likePattern),
          ilike(storyArcs.currentSummary, likePattern),
          sql`similarity(${storyArcs.title}, ${q}) > 0.22`,
        ),
      )
      .orderBy(desc(sql`similarity(${storyArcs.title}, ${q})`), desc(storyArcs.lastUpdatedAt))
      .limit(6),

    db
      .select({
        id: receipts.id,
        eventSlug: events.slug,
        eventHeadline: events.headline,
        editionDate: events.editionDate,
        authorHandle: receipts.authorHandle,
        authorName: receipts.authorName,
        contentSnapshot: receipts.contentSnapshot,
        isDeleted: receipts.isDeleted,
      })
      .from(receipts)
      .innerJoin(events, eq(receipts.eventId, events.id))
      .where(
        and(
          eq(events.editorialState, 'published'),
          or(
            sql`to_tsvector('english', coalesce(${receipts.contentSnapshot}, '') || ' ' || coalesce(${receipts.quotedSnapshot}, '')) @@ websearch_to_tsquery('english', ${q})`,
            ilike(receipts.authorHandle, likePattern),
            ilike(receipts.contentSnapshot, likePattern),
          ),
        ),
      )
      .orderBy(desc(events.editionDate))
      .limit(6),
  ]);

  const storyIds = storyHits.map((s) => s.id);
  const hydratedStories =
    storyIds.length > 0 ? await hydrateStoryArcSummaries(storyIds) : [];

  return c.json(
    {
      query: q,
      events: eventHits.map((e) => ({
        id: e.id,
        slug: e.slug,
        edition_date: e.editionDate,
        headline: e.headline,
        category: e.category,
        heat_tier: e.heatTier,
        verification_status: e.verificationStatus,
        tldr_bullets: Array.isArray(e.tldrBullets) ? e.tldrBullets : [],
      })),
      stories: hydratedStories,
      entities: entityHits.map((ent) => serializeEntity(ent)),
      receipts: receiptHits.map((r) => ({
        id: r.id,
        event_slug: r.eventSlug,
        event_headline: r.eventHeadline,
        edition_date: r.editionDate,
        author_handle: r.authorHandle,
        author_name: r.authorName,
        content_snapshot: r.contentSnapshot,
        is_deleted: r.isDeleted,
      })),
    },
    200,
  );
});

// 9. POST /v1/submissions (Turnstile-verified Tweet/Thread Submission, Tip, or Error Report)
const createSubmissionRoute = createRoute({
  method: 'post',
  path: '/submissions',
  tags: ['Public'],
  summary: 'Submit a tweet/thread, reader tip, or error report (Cloudflare Turnstile verified)',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            kind: z.enum(['tweet_submission', 'tip', 'error_report']),
            event_id: z.string().uuid().optional().nullable(),
            story_arc_id: z.string().uuid().optional().nullable(),
            source_url: z.string().url().max(500).optional().nullable(),
            thread_urls: z.array(z.string().url().max(500)).max(10).optional(),
            is_thread: z.boolean().optional(),
            message: z.string().trim().max(2000).optional().default(''),
            reporter_email: z.string().email().max(200).optional().nullable(),
            turnstile_token: z.string().optional(),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: 'Submission logged for editorial review',
      content: {
        'application/json': {
          schema: z.object({
            id: z.string().uuid(),
            status: z.string(),
            message: z.string(),
          }),
        },
      },
    },
    400: {
      description: 'Validation or Turnstile verification failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

publicRoutes.openapi(createSubmissionRoute, async (c) => {
  const body = c.req.valid('json');
  const remoteIp =
    c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim();

  if (body.kind === 'tweet_submission' && !body.source_url) {
    return c.json({ error: 'Please paste a tweet or thread link.' }, 400);
  }
  if (body.kind !== 'tweet_submission' && body.message.length < 5) {
    return c.json({ error: 'Please include a brief note (at least 5 characters).' }, 400);
  }

  const verification = await verifyTurnstileToken(body.turnstile_token, remoteIp);
  if (!verification.success) {
    return c.json(
      {
        error: 'Verification failed. Please retry the challenge.',
        details: verification.errorCodes,
      },
      400,
    );
  }

  if (body.story_arc_id && !(await getStoryArcLink(body.story_arc_id))) {
    return c.json({ error: 'The related story could not be found.' }, 400);
  }

  const extraUrls = (body.thread_urls ?? []).filter((u) => u && u !== body.source_url);
  const parts: string[] = [];
  if (body.kind === 'tweet_submission') {
    const label = body.is_thread || extraUrls.length > 0 ? 'Thread submission' : 'Tweet submission';
    parts.push(body.message ? `${label}: ${body.message}` : label);
    if (extraUrls.length > 0) {
      parts.push(`Additional thread links:\n${extraUrls.map((u, i) => `${i + 2}. ${u}`).join('\n')}`);
    }
  } else {
    parts.push(body.message);
  }

  const inserted = await db
    .insert(submissions)
    .values({
      kind: body.kind,
      eventId: body.event_id ?? null,
      storyArcId: body.story_arc_id ?? null,
      sourceUrl: body.source_url ?? null,
      message: parts.join('\n\n'),
      reporterEmail: body.reporter_email ?? null,
    })
    .returning({ id: submissions.id, status: submissions.status });

  const row = inserted[0]!;
  return c.json(
    {
      id: row.id,
      status: row.status,
      message:
        body.kind === 'tweet_submission'
          ? 'Thanks! Your tweet has been submitted for review.'
          : 'Thanks! We received your submission.',
    },
    201,
  );
});

// 10. Newsletter Subscribers (POST /v1/subscribers, GET /v1/subscribers/confirm, GET /v1/subscribers/unsubscribe)
const createSubscriberRoute = createRoute({
  method: 'post',
  path: '/subscribers',
  tags: ['Public'],
  summary: 'Subscribe to the 8:30 PM ET daily digest (double opt-in)',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.strictObject({
            email: z.string().trim().toLowerCase().email().max(255),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: 'Pending confirmation created',
      content: {
        'application/json': {
          schema: z.object({
            status: z.string(),
            message: z.string(),
          }),
        },
      },
    },
  },
});

publicRoutes.openapi(createSubscriberRoute, async (c) => {
  const { email } = c.req.valid('json');
  const confirmToken = crypto.randomBytes(24).toString('hex');
  const [pending] = await db
    .insert(subscribers)
    .values({
      email,
      confirmToken,
      unsubscribeToken: crypto.randomBytes(24).toString('hex'),
    })
    .onConflictDoUpdate({
      target: subscribers.email,
      set: {
        status: 'pending',
        confirmToken: sql<string>`case when ${subscribers.status} = 'pending'
          then coalesce(${subscribers.confirmToken}, ${confirmToken}) else ${confirmToken} end`,
      },
      setWhere: ne(subscribers.status, 'active'),
    })
    .returning({ confirmToken: subscribers.confirmToken });

  if (!pending) {
    return c.json(
      {
        status: 'active',
        message: 'You’re already subscribed to the daily recap.',
      },
      201,
    );
  }

  const apiHost = c.req.header('host') ? `${c.req.url.startsWith('https') ? 'https' : 'http'}://${c.req.header('host')}` : `http://localhost:${config.port}`;
  const confirmUrl = `${apiHost}/v1/subscribers/confirm?token=${pending.confirmToken}`;

  await sendResendEmail({
    to: email,
    subject: 'Confirm your What Happened on Twitter Today? digest subscription',
    html: `<div style="background:#0a0a0b;color:#f4f4f5;padding:28px;font-family:sans-serif;border:1px solid #26262c;">
      <p style="font-family:monospace;color:#ff3b1d;font-size:12px;">● XHAPPENING.COM WIRE DESK</p>
      <h2 style="margin:8px 0 12px;">Confirm your daily digest subscription</h2>
      <p style="color:#a1a1aa;line-height:1.6;">Click below to start receiving the 8:30 PM ET rundown of what actually happened on Twitter today.</p>
      <p style="margin:24px 0;"><a href="${confirmUrl}" style="background:#ff3b1d;color:#ffffff;padding:12px 20px;text-decoration:none;font-family:monospace;">CONFIRM SUBSCRIPTION -></a></p>
    </div>`,
    text: `Confirm your daily What Happened on Twitter Today? subscription: ${confirmUrl}`,
  });

  return c.json(
    {
      status: 'pending',
      message: 'Check your inbox to confirm your digest subscription.',
    },
    201,
  );
});

const confirmSubscriberRoute = createRoute({
  method: 'get',
  path: '/subscribers/confirm',
  tags: ['Public'],
  summary: 'Confirm double opt-in newsletter subscription',
  request: {
    query: z.object({
      token: z.string().min(8),
    }),
  },
  responses: {
    200: {
      description: 'Subscription confirmed',
      content: {
        'application/json': {
          schema: z.object({ status: z.string(), message: z.string() }),
        },
      },
    },
    404: {
      description: 'Invalid token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

publicRoutes.openapi(confirmSubscriberRoute, async (c) => {
  const { token } = c.req.valid('query');
  c.header('Cache-Control', 'no-store');

  const updated = await db
    .update(subscribers)
    .set({
      status: 'active',
      confirmedAt: new Date(),
      confirmToken: null,
    })
    .where(eq(subscribers.confirmToken, token))
    .returning({ id: subscribers.id });

  if (updated.length === 0) {
    return c.json({ error: 'Invalid or already used confirmation token' }, 404);
  }

  return c.json(
    {
      status: 'active',
      message: 'Subscription confirmed. Welcome to the 8:30 PM ET wire.',
    },
    200,
  );
});

const unsubscribeRoute = createRoute({
  method: 'get',
  path: '/subscribers/unsubscribe',
  tags: ['Public'],
  summary: 'Unsubscribe from the daily newsletter digest',
  request: {
    query: z.object({
      token: z.string().min(8),
    }),
  },
  responses: {
    200: {
      description: 'Unsubscribed',
      content: {
        'application/json': {
          schema: z.object({ status: z.string(), message: z.string() }),
        },
      },
    },
    404: {
      description: 'Invalid token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

publicRoutes.openapi(unsubscribeRoute, async (c) => {
  const { token } = c.req.valid('query');
  c.header('Cache-Control', 'no-store');

  const updated = await db
    .update(subscribers)
    .set({ status: 'unsubscribed' })
    .where(eq(subscribers.unsubscribeToken, token))
    .returning({ id: subscribers.id });

  if (updated.length === 0) {
    return c.json({ error: 'Invalid unsubscribe token' }, 404);
  }

  return c.json(
    {
      status: 'unsubscribed',
      message: 'You have been unsubscribed from xhappening.com digests.',
    },
    200,
  );
});

// 11. GET /v1/sitemap/index — Full SEO index for sitemap.xml, news-sitemap.xml, and rss.xml
const getSitemapIndexRoute = createRoute({
  method: 'get',
  path: '/sitemap/index',
  tags: ['Public'],
  summary: 'Published events, entities, story arcs, and edition dates for XML sitemaps and RSS feeds',
  responses: {
    200: {
      description: 'SEO sitemap and RSS index payload',
      content: {
        'application/json': {
          schema: z.object({
            events: z.array(
              z.object({
                slug: z.string(),
                headline: z.string(),
                edition_date: z.string(),
                category: CategorySchema,
                heat_tier: HeatTierSchema,
                summary: z.string(),
                og_image_url: z.string().nullable(),
                published_at: z.string().nullable(),
                updated_at: z.string(),
                entity_names: z.array(z.string()),
              }),
            ),
            entities: z.array(
              z.object({
                slug: z.string(),
                updated_at: z.string(),
              }),
            ),
            stories: z.array(
              z.object({
                slug: z.string(),
                last_updated_at: z.string(),
              }),
            ),
            dates: z.array(
              z.object({
                edition_date: z.string(),
                updated_at: z.string(),
              }),
            ),
          }),
        },
      },
    },
  },
});

const MIN_ENTITY_INDEX_APPEARANCES = 2;
const MIN_ENTITY_MC_BIO_LENGTH = 40;
const MIN_STORY_INDEX_EVENTS = 2;

publicRoutes.openapi(getSitemapIndexRoute, async (c) => {
  const [eventRows, storyRows, dateRows] = await Promise.all([
    db
      .select({
        id: events.id,
        slug: events.slug,
        headline: events.headline,
        editionDate: events.editionDate,
        category: events.category,
        heatTier: events.heatTier,
        tldrBullets: events.tldrBullets,
        originSummary: events.originSummary,
        ogImageR2Key: events.ogImageR2Key,
        publishedAt: events.publishedAt,
        updatedAt: events.updatedAt,
      })
      .from(events)
      .where(eq(events.editorialState, 'published'))
      .orderBy(desc(events.publishedAt), desc(events.updatedAt))
      .limit(2000),

    // Only include multi-event story arcs (matches /story/[slug] indexability gate)
    db
      .select({
        slug: storyArcs.slug,
        lastUpdatedAt: storyArcs.lastUpdatedAt,
        latestEventUpdatedAt: sql<Date>`max(${events.updatedAt})`,
      })
      .from(storyArcs)
      .innerJoin(events, eq(events.storyArcId, storyArcs.id))
      .where(eq(events.editorialState, 'published'))
      .groupBy(storyArcs.id, storyArcs.slug, storyArcs.lastUpdatedAt)
      .having(sql`count(${events.id}) >= ${MIN_STORY_INDEX_EVENTS}`)
      .orderBy(desc(storyArcs.lastUpdatedAt))
      .limit(500),

    db
      .select({
        editionDate: events.editionDate,
        updatedAt: sql<Date>`max(${events.updatedAt})`,
      })
      .from(events)
      .where(eq(events.editorialState, 'published'))
      .groupBy(events.editionDate)
      .orderBy(desc(events.editionDate))
      .limit(1000),
  ]);

  const eventIds = eventRows.map((e) => e.id);
  const eventUpdatedAtById = new Map(eventRows.map((e) => [e.id, e.updatedAt.getTime()]));
  const entityLinkRows =
    eventIds.length > 0
      ? await db
          .select({
            eventId: eventEntities.eventId,
            entitySlug: entities.slug,
            entityName: entities.name,
            entityShortBio: entities.shortBio,
            entityMainCharacterCount: entities.mainCharacterCount,
            entityUpdatedAt: entities.updatedAt,
          })
          .from(eventEntities)
          .innerJoin(entities, eq(eventEntities.entityId, entities.id))
          .where(inArray(eventEntities.eventId, eventIds))
      : [];

  const entityNamesByEvent = new Map<string, string[]>();
  const entityStats = new Map<
    string,
    {
      eventIds: Set<string>;
      updatedAtMs: number;
      mainCharacterCount: number;
      shortBio: string | null;
    }
  >();

  for (const row of entityLinkRows) {
    const names = entityNamesByEvent.get(row.eventId) ?? [];
    if (!names.includes(row.entityName)) names.push(row.entityName);
    entityNamesByEvent.set(row.eventId, names);

    const candidateUpdatedAtMs = Math.max(
      row.entityUpdatedAt.getTime(),
      eventUpdatedAtById.get(row.eventId) ?? 0,
    );
    const existing = entityStats.get(row.entitySlug);
    if (existing) {
      existing.eventIds.add(row.eventId);
      if (candidateUpdatedAtMs > existing.updatedAtMs) {
        existing.updatedAtMs = candidateUpdatedAtMs;
      }
    } else {
      entityStats.set(row.entitySlug, {
        eventIds: new Set([row.eventId]),
        updatedAtMs: candidateUpdatedAtMs,
        mainCharacterCount: row.entityMainCharacterCount,
        shortBio: row.entityShortBio,
      });
    }
  }

  // Only include entities that pass the /who/[slug] indexability gate (avoids thin 1-mention stubs)
  const indexableEntities = Array.from(entityStats.entries())
    .filter(([, stats]) => {
      const appearanceCount = stats.eventIds.size;
      const hasSubstantialBio = (stats.shortBio?.trim().length ?? 0) >= MIN_ENTITY_MC_BIO_LENGTH;
      return (
        appearanceCount >= MIN_ENTITY_INDEX_APPEARANCES ||
        (appearanceCount >= 1 && stats.mainCharacterCount >= 1 && hasSubstantialBio)
      );
    })
    .sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs)
    .map(([slug, stats]) => ({
      slug,
      updated_at: new Date(stats.updatedAtMs).toISOString(),
    }));

  c.header('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
  return c.json(
    {
      events: eventRows.map((e) => {
        const bullets = Array.isArray(e.tldrBullets) ? e.tldrBullets : [];
        return {
          slug: e.slug,
          headline: e.headline,
          edition_date: e.editionDate,
          category: e.category,
          heat_tier: e.heatTier,
          summary: (bullets[0] || e.originSummary || e.headline).slice(0, 320),
          og_image_url: resolveCdnUrl(e.ogImageR2Key),
          published_at: e.publishedAt ? e.publishedAt.toISOString() : null,
          updated_at: e.updatedAt.toISOString(),
          entity_names: (entityNamesByEvent.get(e.id) ?? []).slice(0, 5),
        };
      }),
      entities: indexableEntities,
      stories: storyRows.map((s) => {
        const latestMs = Math.max(
          s.lastUpdatedAt.getTime(),
          s.latestEventUpdatedAt ? new Date(s.latestEventUpdatedAt).getTime() : 0,
        );
        return {
          slug: s.slug,
          last_updated_at: new Date(latestMs).toISOString(),
        };
      }),
      dates: dateRows.map((d) => ({
        edition_date: d.editionDate,
        updated_at: new Date(d.updatedAt).toISOString(),
      })),
    },
    200,
  );
});

// Keep unused import check clean
void inArray;
