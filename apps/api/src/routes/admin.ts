import crypto from 'node:crypto';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  appSettings,
  dailyEditions,
  entities,
  eventEntities,
  events,
  eventUpdates,
  ingestionCandidates,
  receipts,
  storyArcs,
  submissions,
  subscribers,
  type HydratedReceiptDraft,
  type LlmCandidateDraft,
} from '../db/schema.js';
import { normalizeHandle, toSlug } from '../lib/slug.js';
import { isValidIsoDate, todayET } from '../lib/time.js';
import type { AppEnv } from '../middleware/security.js';
import {
  CategorySchema,
  DailyEditionPayloadSchema,
  EditorialStateSchema,
  EngagementSnapshotSchema,
  EntitySummarySchema,
  EntityTypeSchema,
  ErrorResponseSchema,
  EventDetailSchema,
  EventListItemSchema,
  EventUpdateSchema,
  HeatTierSchema,
  IngestionCandidateSchema,
  ReceiptSchema,
  StoryArcStatusSchema,
  StoryArcSummarySchema,
  SubmissionSchema,
  VerificationStatusSchema,
} from '../schemas/api.js';
import { purgeCloudflareCache } from '../services/cache-purge.js';
import { buildDailyDigest } from '../services/digest.js';
import {
  generateEditionOgCard,
  generateEventOgCard,
} from '../services/og.js';
import {
  buildDailyEditionPayload,
  ensureDailyEditionExists,
  getAutopilotSetting,
  getLastSweepAt,
  getStoryArcLink,
  hydrateEventListItems,
  hydrateStoryArcSummaries,
  recalculateEntityMainCharacterCount,
  serializeEntity,
  serializeEventUpdate,
  serializeReceipt,
  sortEventsForWire,
} from '../services/queries.js';
import { resolveCdnUrl, uploadBufferToR2 } from '../services/r2.js';
import { sendResendEmail } from '../services/resend.js';
import { runIngestionSweep } from '../pipeline/orchestrator.js';
import { reloadGrokAuditSchedule } from '../pipeline/scheduler.js';
import {
  getPipelineDashboardTelemetry,
  PipelineBudgetCapError,
  PipelineConfigError,
  PipelineCooldownError,
  updateGrokAuditScheduleSetting,
} from '../pipeline/state.js';
import { archiveEventReceipts } from '../pipeline/wayback.js';
import {
  hydrateTweetsWaterfall,
  mirrorReceiptMediaToR2,
  parseTweetUrl,
} from '../pipeline/x-hydrator.js';

export const adminRoutes = new OpenAPIHono<AppEnv>();

// Helper to collect cache purge paths for an event and refresh its edition OG card
async function purgeEventAndEditionPaths(eventId: string, editionDate: string, eventSlug: string) {
  const [linkedEntities, eventRow] = await Promise.all([
    db
      .select({ slug: entities.slug })
      .from(eventEntities)
      .innerJoin(entities, eq(eventEntities.entityId, entities.id))
      .where(eq(eventEntities.eventId, eventId)),
    db.query.events.findFirst({ where: eq(events.id, eventId) }),
  ]);

  const paths = ['/', '/archive', `/day/${editionDate}`, `/event/${eventSlug}`];
  for (const ent of linkedEntities) {
    paths.push(`/who/${ent.slug}`);
  }
  if (eventRow?.storyArcId) {
    const arc = await db.query.storyArcs.findFirst({
      where: eq(storyArcs.id, eventRow.storyArcId),
    });
    if (arc) paths.push(`/story/${arc.slug}`);
  }
  if (eventRow) {
    paths.push(`/category/${eventRow.category}`);
  }

  return purgeCloudflareCache(paths);
}

async function refreshEditionOgCard(editionDate: string) {
  const edition = await buildDailyEditionPayload(editionDate);
  const og = await generateEditionOgCard({
    editionDate,
    storyCount: edition.events.length,
    topHeadlines: edition.events.slice(0, 3).map((e) => e.headline),
  });
  if (og) {
    await db
      .update(dailyEditions)
      .set({ ogImageR2Key: og.key, updatedAt: new Date() })
      .where(eq(dailyEditions.editionDate, editionDate));
  }
  return og;
}

// ============================================================================
// 1. Triage Queue & Pipeline
// ============================================================================
const listCandidatesRoute = createRoute({
  method: 'get',
  path: '/candidates',
  tags: ['Admin Triage'],
  summary: 'List ingestion candidates for editorial triage',
  request: {
    query: z.object({
      status: z.enum(['pending', 'approved', 'dismissed', 'auto_published', 'all']).optional().default('pending'),
      edition_date: z.string().optional(),
    }),
  },
  responses: {
    200: {
      description: 'Candidates list',
      content: {
        'application/json': {
          schema: z.object({
            candidates: z.array(IngestionCandidateSchema),
          }),
        },
      },
    },
  },
});

adminRoutes.openapi(listCandidatesRoute, async (c) => {
  const { status, edition_date } = c.req.valid('query');
  const conditions = [];
  if (status !== 'all') {
    conditions.push(eq(ingestionCandidates.triageStatus, status));
  }
  if (edition_date && isValidIsoDate(edition_date)) {
    conditions.push(eq(ingestionCandidates.editionDate, edition_date));
  }

  const rows = await db
    .select()
    .from(ingestionCandidates)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(ingestionCandidates.createdAt))
    .limit(100);

  return c.json(
    {
      candidates: rows.map((r) => ({
        id: r.id,
        cluster_hash: r.clusterHash,
        edition_date: r.editionDate,
        signal_sources: r.signalSources ?? [],
        source_count: r.sourceCount,
        suggested_action: r.suggestedAction,
        matched_event_id: r.matchedEventId,
        matched_story_arc_id: r.matchedStoryArcId,
        llm_draft: r.llmDraft as unknown as Record<string, unknown>,
        hydrated_receipts: (r.hydratedReceipts ?? []) as unknown as Array<Record<string, unknown>>,
        has_personal_allegation: r.hasPersonalAllegation,
        confidence_score: r.confidenceScore,
        triage_status: r.triageStatus,
        created_at: r.createdAt.toISOString(),
        reviewed_at: r.reviewedAt ? r.reviewedAt.toISOString() : null,
      })),
    },
    200,
  );
});

const triggerSweepRoute = createRoute({
  method: 'post',
  path: '/pipeline/sweep',
  tags: ['Admin Triage'],
  summary: 'Trigger an on-demand Option B4-R2 ingestion pipeline sweep (fast, grok_audit, or full)',
  request: {
    body: {
      required: false,
      content: {
        'application/json': {
          schema: z
            .object({
              mode: z.enum(['fast', 'grok_audit', 'full']).optional().default('fast'),
            })
            .optional(),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Sweep execution summary',
      content: {
        'application/json': {
          schema: z.object({
            status: z.string(),
            mode: z.enum(['fast', 'grok_audit', 'full']),
            swept_at: z.string(),
            signals_collected: z.number().int(),
            candidates_created: z.number().int(),
            x_reads_used: z.number().int(),
            auto_published: z.number().int(),
            note: z.string(),
          }),
        },
      },
    },
    400: {
      description: 'Missing required API key or configuration error',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Cooldown active or daily budget cap reached',
      content: {
        'application/json': {
          schema: z.object({
            error: z.string(),
            retry_after_seconds: z.number().int().optional(),
            cooldown_until: z.string().optional(),
          }),
        },
      },
    },
  },
});

adminRoutes.openapi(triggerSweepRoute, async (c) => {
  let mode: 'fast' | 'grok_audit' | 'full' = 'fast';
  try {
    const rawBody = await c.req.json().catch(() => undefined);
    if (
      rawBody &&
      typeof rawBody === 'object' &&
      'mode' in rawBody &&
      (rawBody.mode === 'fast' || rawBody.mode === 'grok_audit' || rawBody.mode === 'full')
    ) {
      mode = rawBody.mode;
    }
  } catch {
    mode = 'fast';
  }

  try {
    const result = await runIngestionSweep({
      mode,
      manualGrokTrigger: mode === 'grok_audit',
    });
    return c.json(result, 200);
  } catch (err) {
    if (err instanceof PipelineConfigError) {
      return c.json({ error: err.message }, 400);
    }
    if (err instanceof PipelineCooldownError) {
      return c.json(
        {
          error: err.message,
          retry_after_seconds: err.retryAfterSeconds,
          cooldown_until: err.cooldownUntil,
        },
        429,
      );
    }
    if (err instanceof PipelineBudgetCapError) {
      return c.json({ error: err.message }, 429);
    }
    throw err;
  }
});

const hydrateReceiptUrlRoute = createRoute({
  method: 'post',
  path: '/receipts/hydrate',
  tags: ['Admin Triage'],
  summary: 'Hydrate a tweet URL via Tier 1->4 waterfall (includes optional Official X API v2 fallback)',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            url: z.string().url(),
            allow_official_x: z.boolean().optional().default(true),
            mirror_media: z.boolean().optional().default(false),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Hydrated tweet receipt draft',
      content: {
        'application/json': {
          schema: z.object({
            receipt: z.record(z.any()),
            official_x_reads_used: z.number().int(),
            mocked: z.boolean(),
          }),
        },
      },
    },
    400: {
      description: 'Invalid X/Twitter status URL',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Could not hydrate tweet from any configured provider',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Official X API v2 daily cap reached',
      content: {
        'application/json': {
          schema: z.object({
            error: z.string(),
            skipped_reason: z.string(),
          }),
        },
      },
    },
  },
});

adminRoutes.openapi(hydrateReceiptUrlRoute, async (c) => {
  const { url, allow_official_x, mirror_media } = c.req.valid('json');
  const parsed = parseTweetUrl(url);
  if (!parsed) {
    return c.json({ error: 'URL must be a valid x.com or twitter.com status link.' }, 400);
  }

  const res = await hydrateTweetsWaterfall([url], {
    allowOfficialX: allow_official_x,
    maxExternalReads: 1,
  });

  const rec = res.byId.get(parsed.id);
  if (!rec) {
    if (res.officialXCapReached) {
      return c.json(
        {
          error: 'Official X API v2 daily cap reached and lower-tier hydrators did not return the tweet.',
          skipped_reason: 'daily_cap_reached',
        },
        429,
      );
    }
    return c.json({ error: 'Unable to hydrate tweet from any available provider.' }, 404);
  }

  let mediaR2Key = rec.media_r2_key ?? null;
  if (mirror_media && !mediaR2Key && rec.media_url) {
    mediaR2Key = await mirrorReceiptMediaToR2(rec.external_post_id, rec.media_url);
  }

  return c.json(
    {
      receipt: {
        ...rec,
        media_r2_key: mediaR2Key,
      } as unknown as Record<string, unknown>,
      official_x_reads_used: res.officialXReadsUsed,
      mocked: res.mocked,
    },
    200,
  );
});

const approveCandidateRoute = createRoute({
  method: 'post',
  path: '/candidates/{id}/approve',
  tags: ['Admin Triage'],
  summary: 'Approve candidate as a new Event or Same-Day Update',
  request: {
    params: z.object({ id: z.string().uuid() }),
    body: {
      content: {
        'application/json': {
          schema: z
            .object({
              publish_immediately: z.boolean().optional().default(true),
              action_override: z.enum(['new_event', 'append_update']).optional(),
              matched_event_id: z.string().uuid().optional().nullable(),
              story_arc_id: z.string().uuid().optional().nullable(),
              headline: z.string().min(5).max(180).optional(),
              category: CategorySchema.optional(),
              heat_tier: HeatTierSchema.optional(),
              verification_status: VerificationStatusSchema.optional(),
              tldr_bullets: z.array(z.string()).optional(),
              origin_summary: z.string().optional(),
              discourse_summary: z.string().optional(),
              update_summary: z.string().optional(),
            })
            .default({}),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Candidate approved',
      content: {
        'application/json': {
          schema: z.object({
            candidate_id: z.string().uuid(),
            action: z.enum(['new_event', 'append_update']),
            event_id: z.string().uuid(),
            event_slug: z.string(),
            update_id: z.string().uuid().nullable(),
          }),
        },
      },
    },
    404: {
      description: 'Candidate not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

async function prepareApprovedReceipts(
  existingHydrated: HydratedReceiptDraft[],
  candidateTweetUrls: string[],
  editionDate: string,
): Promise<HydratedReceiptDraft[]> {
  let list = existingHydrated;
  // Optional Tier 4 Official X API v2 fallback ONLY on human approval when receipts are missing
  if (list.length === 0 && candidateTweetUrls.length > 0) {
    const res = await hydrateTweetsWaterfall(candidateTweetUrls, {
      allowOfficialX: true,
      maxExternalReads: Math.min(5, candidateTweetUrls.length),
      usageDate: editionDate,
    });
    list = Array.from(res.byId.values());
  }

  return Promise.all(
    list.map(async (rec) => {
      const mirroredKey =
        rec.media_r2_key ??
        (rec.media_url ? await mirrorReceiptMediaToR2(rec.external_post_id, rec.media_url) : null);
      return { ...rec, media_r2_key: mirroredKey };
    }),
  );
}

adminRoutes.openapi(approveCandidateRoute, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');

  const candidate = await db.query.ingestionCandidates.findFirst({
    where: eq(ingestionCandidates.id, id),
  });
  if (!candidate) {
    return c.json({ error: 'Candidate not found' }, 404);
  }

  const draft = candidate.llmDraft as LlmCandidateDraft;
  const action =
    body.action_override ??
    (candidate.suggestedAction === 'append_update' ? 'append_update' : 'new_event');

  const targetEventId = body.matched_event_id ?? candidate.matchedEventId;

  if (action === 'append_update' && targetEventId) {
    const existingEvent = await db.query.events.findFirst({
      where: eq(events.id, targetEventId),
    });
    if (!existingEvent) {
      return c.json({ error: 'Matched event for update no longer exists' }, 404);
    }

    const insertedUpdate = await db
      .insert(eventUpdates)
      .values({
        eventId: existingEvent.id,
        summary: body.update_summary || draft.update_summary || draft.origin_summary,
        occurredAt: new Date(),
      })
      .returning();

    const updateRow = insertedUpdate[0]!;
    const hydrated = await prepareApprovedReceipts(
      (candidate.hydratedReceipts ?? []) as HydratedReceiptDraft[],
      draft.candidate_tweet_urls ?? [],
      existingEvent.editionDate,
    );
    for (const [idx, rec] of hydrated.entries()) {
      await db.insert(receipts).values({
        eventId: existingEvent.id,
        eventUpdateId: updateRow.id,
        platform: rec.platform ?? 'x',
        externalPostId: rec.external_post_id ?? null,
        authorHandle: normalizeHandle(rec.author_handle) ?? rec.author_handle,
        authorName: rec.author_name,
        contentSnapshot: rec.content_snapshot,
        quotedHandle: normalizeHandle(rec.quoted_handle),
        quotedSnapshot: rec.quoted_snapshot ?? null,
        mediaR2Key: rec.media_r2_key ?? null,
        sourceUrl: rec.source_url,
        engagementSnapshot: rec.engagement_snapshot ?? {},
        isDeleted: Boolean(rec.is_deleted),
        postedAt: rec.posted_at ? new Date(rec.posted_at) : null,
        sortOrder: 50 + idx,
      });
    }

    await db
      .update(ingestionCandidates)
      .set({ triageStatus: 'approved', reviewedAt: new Date() })
      .where(eq(ingestionCandidates.id, id));

    await db
      .update(events)
      .set({ updatedAt: new Date() })
      .where(eq(events.id, existingEvent.id));

    await purgeEventAndEditionPaths(existingEvent.id, existingEvent.editionDate, existingEvent.slug);

    return c.json(
      {
        candidate_id: id,
        action: 'append_update' as const,
        event_id: existingEvent.id,
        event_slug: existingEvent.slug,
        update_id: updateRow.id,
      },
      200,
    );
  }

  // Create new event
  const editionDate = candidate.editionDate || todayET();
  await ensureDailyEditionExists(editionDate);

  const headline = body.headline || draft.headline;
  const baseSlug = `${editionDate}-${toSlug(draft.slug_suggestion || headline, 56)}`;
  const existingSlug = await db.query.events.findFirst({ where: eq(events.slug, baseSlug) });
  const slug = existingSlug ? `${baseSlug}-${crypto.randomBytes(2).toString('hex')}` : baseSlug;

  const publishNow = body.publish_immediately ?? true;
  const insertedEvents = await db
    .insert(events)
    .values({
      slug,
      editionDate,
      storyArcId: body.story_arc_id ?? candidate.matchedStoryArcId ?? null,
      headline,
      category: body.category ?? draft.category,
      verificationStatus: body.verification_status ?? draft.verification_status,
      heatTier: body.heat_tier ?? draft.heat_tier,
      tldrBullets: body.tldr_bullets ?? draft.tldr_bullets ?? [],
      originSummary: body.origin_summary ?? draft.origin_summary,
      discourseSummary: body.discourse_summary ?? draft.discourse_summary,
      editorialState: publishNow ? 'published' : 'draft',
      publishedAt: publishNow ? new Date() : null,
    })
    .returning();

  const createdEvent = insertedEvents[0]!;

  // Insert hydrated receipts (with SSRF-safe R2 media mirroring & missing-receipt Tier 4 fallback)
  const hydrated = await prepareApprovedReceipts(
    (candidate.hydratedReceipts ?? []) as HydratedReceiptDraft[],
    draft.candidate_tweet_urls ?? [],
    editionDate,
  );
  for (const [idx, rec] of hydrated.entries()) {
    await db.insert(receipts).values({
      eventId: createdEvent.id,
      platform: rec.platform ?? 'x',
      externalPostId: rec.external_post_id ?? null,
      authorHandle: normalizeHandle(rec.author_handle) ?? rec.author_handle,
      authorName: rec.author_name,
      contentSnapshot: rec.content_snapshot,
      quotedHandle: normalizeHandle(rec.quoted_handle),
      quotedSnapshot: rec.quoted_snapshot ?? null,
      mediaR2Key: rec.media_r2_key ?? null,
      sourceUrl: rec.source_url,
      engagementSnapshot: rec.engagement_snapshot ?? {},
      isDeleted: Boolean(rec.is_deleted),
      postedAt: rec.posted_at ? new Date(rec.posted_at) : null,
      sortOrder: idx,
    });
  }

  // Upsert & attach draft entities
  for (const ent of draft.entities ?? []) {
    const entSlug = toSlug(ent.name, 60);
    let entRow = await db.query.entities.findFirst({ where: eq(entities.slug, entSlug) });
    if (!entRow) {
      const createdEnt = await db
        .insert(entities)
        .values({
          slug: entSlug,
          name: ent.name,
          xHandle: normalizeHandle(ent.x_handle),
          entityType: ent.entity_type,
        })
        .returning();
      entRow = createdEnt[0]!;
    }
    await db
      .insert(eventEntities)
      .values({
        eventId: createdEvent.id,
        entityId: entRow.id,
        role: ent.role === 'primary' ? 'primary' : 'mentioned',
      })
      .onConflictDoNothing();
  }

  await db
    .update(ingestionCandidates)
    .set({ triageStatus: 'approved', reviewedAt: new Date() })
    .where(eq(ingestionCandidates.id, id));

  if (publishNow) {
    const og = await generateEventOgCard({
      slug: createdEvent.slug,
      editionDate: createdEvent.editionDate,
      headline: createdEvent.headline,
      category: createdEvent.category,
      receiptCount: hydrated.length,
    });
    if (og) {
      await db
        .update(events)
        .set({ ogImageR2Key: og.key })
        .where(eq(events.id, createdEvent.id));
    }
    await refreshEditionOgCard(editionDate);
    await archiveEventReceipts(createdEvent.id);
    await purgeEventAndEditionPaths(createdEvent.id, editionDate, createdEvent.slug);
  }

  return c.json(
    {
      candidate_id: id,
      action: 'new_event' as const,
      event_id: createdEvent.id,
      event_slug: createdEvent.slug,
      update_id: null,
    },
    200,
  );
});

const dismissCandidateRoute = createRoute({
  method: 'post',
  path: '/candidates/{id}/dismiss',
  tags: ['Admin Triage'],
  summary: 'Dismiss candidate so its cluster_hash is suppressed',
  request: {
    params: z.object({ id: z.string().uuid() }),
  },
  responses: {
    200: {
      description: 'Candidate dismissed',
      content: {
        'application/json': {
          schema: z.object({ id: z.string().uuid(), triage_status: z.string() }),
        },
      },
    },
    404: {
      description: 'Candidate not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(dismissCandidateRoute, async (c) => {
  const { id } = c.req.valid('param');
  const updated = await db
    .update(ingestionCandidates)
    .set({ triageStatus: 'dismissed', reviewedAt: new Date() })
    .where(eq(ingestionCandidates.id, id))
    .returning({ id: ingestionCandidates.id, triageStatus: ingestionCandidates.triageStatus });

  if (updated.length === 0) {
    return c.json({ error: 'Candidate not found' }, 404);
  }
  return c.json({ id: updated[0]!.id, triage_status: updated[0]!.triageStatus }, 200);
});

// ============================================================================
// 2. Events CRUD + Publish + Updates + Receipts
// ============================================================================
const listAdminEventsRoute = createRoute({
  method: 'get',
  path: '/events',
  tags: ['Admin Events'],
  summary: 'List all events (draft, published, archived) with filters',
  request: {
    query: z.object({
      edition_date: z.string().optional(),
      editorial_state: EditorialStateSchema.optional(),
      category: CategorySchema.optional(),
      limit: z.coerce.number().int().min(1).max(100).optional().default(50),
    }),
  },
  responses: {
    200: {
      description: 'Admin event list',
      content: {
        'application/json': {
          schema: z.object({ events: z.array(EventListItemSchema) }),
        },
      },
    },
  },
});

adminRoutes.openapi(listAdminEventsRoute, async (c) => {
  const { edition_date, editorial_state, category, limit } = c.req.valid('query');
  const conds = [];
  if (edition_date && isValidIsoDate(edition_date)) {
    conds.push(eq(events.editionDate, edition_date));
  }
  if (editorial_state) conds.push(eq(events.editorialState, editorial_state));
  if (category) conds.push(eq(events.category, category));

  const rows = await db
    .select()
    .from(events)
    .where(conds.length > 0 ? and(...conds) : undefined)
    .orderBy(desc(events.editionDate), desc(events.createdAt))
    .limit(limit);

  const hydrated = await hydrateEventListItems(rows);
  return c.json({ events: hydrated }, 200);
});

const getAdminEventByIdRoute = createRoute({
  method: 'get',
  path: '/events/{id}',
  tags: ['Admin Events'],
  summary: 'Get full event detail by UUID (including drafts)',
  request: {
    params: z.object({ id: z.string().uuid() }),
  },
  responses: {
    200: {
      description: 'Event detail',
      content: { 'application/json': { schema: EventDetailSchema } },
    },
    404: {
      description: 'Not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(getAdminEventByIdRoute, async (c) => {
  const { id } = c.req.valid('param');
  const eventRow = await db.query.events.findFirst({ where: eq(events.id, id) });
  if (!eventRow) {
    return c.json({ error: 'Event not found' }, 404);
  }

  const [hydrated, storyArc, updatesList, receiptsList] = await Promise.all([
    hydrateEventListItems([eventRow]),
    getStoryArcLink(eventRow.storyArcId),
    db
      .select()
      .from(eventUpdates)
      .where(eq(eventUpdates.eventId, id))
      .orderBy(asc(eventUpdates.occurredAt)),
    db
      .select()
      .from(receipts)
      .where(eq(receipts.eventId, id))
      .orderBy(asc(receipts.sortOrder), asc(receipts.createdAt)),
  ]);

  return c.json(
    {
      ...hydrated[0]!,
      story_arc: storyArc,
      updates: updatesList.map(serializeEventUpdate),
      receipts: receiptsList.map(serializeReceipt),
      related_events: [],
    },
    200,
  );
});

const CreateEventBodySchema = z.object({
  edition_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  slug: z.string().min(3).max(120).optional(),
  story_arc_id: z.string().uuid().optional().nullable(),
  headline: z.string().min(5).max(200),
  category: CategorySchema,
  verification_status: VerificationStatusSchema.optional().default('viral_discourse'),
  heat_tier: HeatTierSchema.optional().default('trending'),
  pin_order: z.number().int().min(1).max(99).optional().nullable(),
  tldr_bullets: z.array(z.string().min(1)).max(5).optional().default([]),
  origin_summary: z.string().min(10),
  discourse_summary: z.string().min(10),
  editorial_state: EditorialStateSchema.optional().default('draft'),
  entity_links: z
    .array(
      z.object({
        entity_id: z.string().uuid(),
        role: z.enum(['primary', 'mentioned']).default('mentioned'),
      }),
    )
    .optional(),
});

const createEventRoute = createRoute({
  method: 'post',
  path: '/events',
  tags: ['Admin Events'],
  summary: 'Create a new Event entry manually',
  request: {
    body: { content: { 'application/json': { schema: CreateEventBodySchema } } },
  },
  responses: {
    201: {
      description: 'Event created',
      content: { 'application/json': { schema: EventListItemSchema } },
    },
    400: {
      description: 'Invalid payload',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(createEventRoute, async (c) => {
  const body = c.req.valid('json');
  if (!isValidIsoDate(body.edition_date)) {
    return c.json({ error: 'Invalid edition_date' }, 400);
  }
  await ensureDailyEditionExists(body.edition_date);

  const baseSlug = body.slug ? toSlug(body.slug, 80) : `${body.edition_date}-${toSlug(body.headline, 56)}`;
  const clash = await db.query.events.findFirst({ where: eq(events.slug, baseSlug) });
  const slug = clash ? `${baseSlug}-${crypto.randomBytes(2).toString('hex')}` : baseSlug;

  const isPublished = body.editorial_state === 'published';
  const inserted = await db
    .insert(events)
    .values({
      slug,
      editionDate: body.edition_date,
      storyArcId: body.story_arc_id ?? null,
      headline: body.headline,
      category: body.category,
      verificationStatus: body.verification_status,
      heatTier: body.heat_tier,
      pinOrder: body.pin_order ?? null,
      tldrBullets: body.tldr_bullets,
      originSummary: body.origin_summary,
      discourseSummary: body.discourse_summary,
      editorialState: body.editorial_state,
      publishedAt: isPublished ? new Date() : null,
    })
    .returning();

  const row = inserted[0]!;
  if (body.entity_links && body.entity_links.length > 0) {
    await db
      .insert(eventEntities)
      .values(
        body.entity_links.map((l) => ({
          eventId: row.id,
          entityId: l.entity_id,
          role: l.role,
        })),
      )
      .onConflictDoNothing();
  }

  if (isPublished) {
    const og = await generateEventOgCard({
      slug: row.slug,
      editionDate: row.editionDate,
      headline: row.headline,
      category: row.category,
      receiptCount: 0,
    });
    if (og) {
      await db.update(events).set({ ogImageR2Key: og.key }).where(eq(events.id, row.id));
      row.ogImageR2Key = og.key;
    }
    await refreshEditionOgCard(row.editionDate);
    await purgeEventAndEditionPaths(row.id, row.editionDate, row.slug);
  }

  const hydrated = await hydrateEventListItems([row]);
  return c.json(hydrated[0]!, 201);
});

const updateEventRoute = createRoute({
  method: 'patch',
  path: '/events/{id}',
  tags: ['Admin Events'],
  summary: 'Update Event fields, pin order, entity links, or correction note',
  request: {
    params: z.object({ id: z.string().uuid() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            edition_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
            story_arc_id: z.string().uuid().optional().nullable(),
            headline: z.string().min(5).max(200).optional(),
            category: CategorySchema.optional(),
            verification_status: VerificationStatusSchema.optional(),
            heat_tier: HeatTierSchema.optional(),
            pin_order: z.number().int().min(1).max(99).optional().nullable(),
            tldr_bullets: z.array(z.string()).max(5).optional(),
            origin_summary: z.string().min(5).optional(),
            discourse_summary: z.string().min(5).optional(),
            editorial_state: EditorialStateSchema.optional(),
            correction_note: z.string().max(1000).optional().nullable(),
            entity_links: z
              .array(
                z.object({
                  entity_id: z.string().uuid(),
                  role: z.enum(['primary', 'mentioned']).default('mentioned'),
                }),
              )
              .optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Updated event',
      content: { 'application/json': { schema: EventListItemSchema } },
    },
    404: {
      description: 'Not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(updateEventRoute, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');

  const existing = await db.query.events.findFirst({ where: eq(events.id, id) });
  if (!existing) {
    return c.json({ error: 'Event not found' }, 404);
  }

  if (body.edition_date && body.edition_date !== existing.editionDate) {
    await ensureDailyEditionExists(body.edition_date);
  }

  const patch: Partial<typeof events.$inferInsert> = { updatedAt: new Date() };
  if (body.edition_date !== undefined) patch.editionDate = body.edition_date;
  if (body.story_arc_id !== undefined) patch.storyArcId = body.story_arc_id;
  if (body.headline !== undefined) patch.headline = body.headline;
  if (body.category !== undefined) patch.category = body.category;
  if (body.verification_status !== undefined) patch.verificationStatus = body.verification_status;
  if (body.heat_tier !== undefined) patch.heatTier = body.heat_tier;
  if (body.pin_order !== undefined) patch.pinOrder = body.pin_order;
  if (body.tldr_bullets !== undefined) patch.tldrBullets = body.tldr_bullets;
  if (body.origin_summary !== undefined) patch.originSummary = body.origin_summary;
  if (body.discourse_summary !== undefined) patch.discourseSummary = body.discourse_summary;
  if (body.editorial_state !== undefined) {
    patch.editorialState = body.editorial_state;
    if (body.editorial_state === 'published' && !existing.publishedAt) {
      patch.publishedAt = new Date();
    }
  }
  if (body.correction_note !== undefined) {
    patch.correctionNote = body.correction_note;
    patch.correctedAt = body.correction_note ? new Date() : null;
  }

  const updated = await db
    .update(events)
    .set(patch)
    .where(eq(events.id, id))
    .returning();

  const row = updated[0]!;

  if (body.entity_links !== undefined) {
    await db.delete(eventEntities).where(eq(eventEntities.eventId, id));
    if (body.entity_links.length > 0) {
      await db
        .insert(eventEntities)
        .values(
          body.entity_links.map((l) => ({
            eventId: id,
            entityId: l.entity_id,
            role: l.role,
          })),
        )
        .onConflictDoNothing();
    }
  }

  if (row.editorialState === 'published' || existing.editorialState === 'published') {
    await purgeEventAndEditionPaths(row.id, row.editionDate, row.slug);
  }

  const hydrated = await hydrateEventListItems([row]);
  return c.json(hydrated[0]!, 200);
});

const deleteEventRoute = createRoute({
  method: 'delete',
  path: '/events/{id}',
  tags: ['Admin Events'],
  summary: 'Delete an Event and purge affected public routes',
  request: {
    params: z.object({ id: z.string().uuid() }),
  },
  responses: {
    200: {
      description: 'Event deleted',
      content: { 'application/json': { schema: z.object({ deleted: z.boolean(), id: z.string().uuid() }) } },
    },
    404: {
      description: 'Not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(deleteEventRoute, async (c) => {
  const { id } = c.req.valid('param');
  const existing = await db.query.events.findFirst({ where: eq(events.id, id) });
  if (!existing) {
    return c.json({ error: 'Event not found' }, 404);
  }

  await db.delete(events).where(eq(events.id, id));
  await purgeCloudflareCache(['/', '/archive', `/day/${existing.editionDate}`, `/event/${existing.slug}`]);
  return c.json({ deleted: true, id }, 200);
});

// Publish Event + OG PNG generation + Cloudflare Cache Purge
const publishEventRoute = createRoute({
  method: 'post',
  path: '/events/{id}/publish',
  tags: ['Admin Events'],
  summary: 'Publish an Event, generate Satori/Resvg OG PNG to R2, and purge Cloudflare cache',
  request: {
    params: z.object({ id: z.string().uuid() }),
  },
  responses: {
    200: {
      description: 'Published event with OG and cache purge results',
      content: {
        'application/json': {
          schema: z.object({
            event: EventListItemSchema,
            og_image_url: z.string().nullable(),
            cache_purge: z.object({
              purged: z.boolean(),
              mocked: z.boolean(),
              urls: z.array(z.string()),
            }),
          }),
        },
      },
    },
    404: {
      description: 'Event not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(publishEventRoute, async (c) => {
  const { id } = c.req.valid('param');
  const existing = await db.query.events.findFirst({ where: eq(events.id, id) });
  if (!existing) {
    return c.json({ error: 'Event not found' }, 404);
  }

  const now = new Date();
  const receiptCountRows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(receipts)
    .where(eq(receipts.eventId, id));
  const receiptCount = receiptCountRows[0]?.count ?? 0;

  const og = await generateEventOgCard({
    slug: existing.slug,
    editionDate: existing.editionDate,
    headline: existing.headline,
    category: existing.category,
    receiptCount,
  });

  const updated = await db
    .update(events)
    .set({
      editorialState: 'published',
      publishedAt: existing.publishedAt ?? now,
      ogImageR2Key: og?.key ?? existing.ogImageR2Key,
      updatedAt: now,
    })
    .where(eq(events.id, id))
    .returning();

  const row = updated[0]!;

  if (row.storyArcId) {
    await db
      .update(storyArcs)
      .set({ lastUpdatedAt: now })
      .where(eq(storyArcs.id, row.storyArcId));
  }

  await refreshEditionOgCard(row.editionDate);
  await archiveEventReceipts(row.id);
  const purge = await purgeEventAndEditionPaths(row.id, row.editionDate, row.slug);
  const hydrated = await hydrateEventListItems([row]);

  return c.json(
    {
      event: hydrated[0]!,
      og_image_url: resolveCdnUrl(row.ogImageR2Key),
      cache_purge: {
        purged: purge.purged,
        mocked: purge.mocked,
        urls: purge.urls,
      },
    },
    200,
  );
});

// Same-Day Updates CRUD
const addEventUpdateRoute = createRoute({
  method: 'post',
  path: '/events/{id}/updates',
  tags: ['Admin Events'],
  summary: 'Append a timestamped Same-Day Update to an Event',
  request: {
    params: z.object({ id: z.string().uuid() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            summary: z.string().min(5).max(1500),
            occurred_at: z.string().datetime().optional(),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: 'Update created',
      content: { 'application/json': { schema: EventUpdateSchema } },
    },
    404: {
      description: 'Event not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(addEventUpdateRoute, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');
  const existing = await db.query.events.findFirst({ where: eq(events.id, id) });
  if (!existing) return c.json({ error: 'Event not found' }, 404);

  const inserted = await db
    .insert(eventUpdates)
    .values({
      eventId: id,
      summary: body.summary,
      occurredAt: body.occurred_at ? new Date(body.occurred_at) : new Date(),
    })
    .returning();

  await db.update(events).set({ updatedAt: new Date() }).where(eq(events.id, id));
  if (existing.editorialState === 'published') {
    await purgeEventAndEditionPaths(existing.id, existing.editionDate, existing.slug);
  }

  return c.json(serializeEventUpdate(inserted[0]!), 201);
});

const deleteEventUpdateRoute = createRoute({
  method: 'delete',
  path: '/events/{id}/updates/{updateId}',
  tags: ['Admin Events'],
  summary: 'Delete a Same-Day Update',
  request: {
    params: z.object({ id: z.string().uuid(), updateId: z.string().uuid() }),
  },
  responses: {
    200: {
      description: 'Update deleted',
      content: { 'application/json': { schema: z.object({ deleted: z.boolean() }) } },
    },
  },
});

adminRoutes.openapi(deleteEventUpdateRoute, async (c) => {
  const { id, updateId } = c.req.valid('param');
  await db
    .delete(eventUpdates)
    .where(and(eq(eventUpdates.id, updateId), eq(eventUpdates.eventId, id)));
  return c.json({ deleted: true }, 200);
});

// Receipts CRUD
const addReceiptRoute = createRoute({
  method: 'post',
  path: '/events/{id}/receipts',
  tags: ['Admin Events'],
  summary: 'Attach a custom deletion-proof Receipt to an Event',
  request: {
    params: z.object({ id: z.string().uuid() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            event_update_id: z.string().uuid().optional().nullable(),
            platform: z.enum(['x', 'article', 'reddit', 'bluesky']).optional().default('x'),
            external_post_id: z.string().optional().nullable(),
            author_handle: z.string().min(1).max(120),
            author_name: z.string().min(1).max(160),
            content_snapshot: z.string().min(1).max(5000),
            quoted_handle: z.string().max(120).optional().nullable(),
            quoted_snapshot: z.string().max(3000).optional().nullable(),
            media_r2_key: z.string().optional().nullable(),
            source_url: z.string().url(),
            archive_url: z.string().url().optional().nullable(),
            engagement_snapshot: EngagementSnapshotSchema.optional(),
            is_deleted: z.boolean().optional().default(false),
            posted_at: z.string().datetime().optional().nullable(),
            sort_order: z.number().int().optional().default(0),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: 'Receipt created',
      content: { 'application/json': { schema: ReceiptSchema } },
    },
    404: {
      description: 'Event not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(addReceiptRoute, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');
  const existing = await db.query.events.findFirst({ where: eq(events.id, id) });
  if (!existing) return c.json({ error: 'Event not found' }, 404);

  const inserted = await db
    .insert(receipts)
    .values({
      eventId: id,
      eventUpdateId: body.event_update_id ?? null,
      platform: body.platform,
      externalPostId: body.external_post_id ?? null,
      authorHandle:
        body.platform === 'x'
          ? (normalizeHandle(body.author_handle) ?? body.author_handle)
          : body.author_handle,
      authorName: body.author_name,
      contentSnapshot: body.content_snapshot,
      quotedHandle: normalizeHandle(body.quoted_handle),
      quotedSnapshot: body.quoted_snapshot ?? null,
      mediaR2Key: body.media_r2_key ?? null,
      sourceUrl: body.source_url,
      archiveUrl: body.archive_url ?? null,
      engagementSnapshot: body.engagement_snapshot ?? {},
      isDeleted: body.is_deleted,
      postedAt: body.posted_at ? new Date(body.posted_at) : null,
      sortOrder: body.sort_order,
    })
    .returning();

  if (existing.editorialState === 'published') {
    await purgeEventAndEditionPaths(existing.id, existing.editionDate, existing.slug);
  }

  return c.json(serializeReceipt(inserted[0]!), 201);
});

const updateReceiptRoute = createRoute({
  method: 'patch',
  path: '/events/{id}/receipts/{receiptId}',
  tags: ['Admin Events'],
  summary: 'Update Receipt metadata (e.g. mark is_deleted, add archive_url or media_r2_key)',
  request: {
    params: z.object({ id: z.string().uuid(), receiptId: z.string().uuid() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            content_snapshot: z.string().min(1).max(5000).optional(),
            quoted_handle: z.string().max(120).optional().nullable(),
            quoted_snapshot: z.string().max(3000).optional().nullable(),
            media_r2_key: z.string().optional().nullable(),
            archive_url: z.string().url().optional().nullable(),
            engagement_snapshot: EngagementSnapshotSchema.optional(),
            is_deleted: z.boolean().optional(),
            sort_order: z.number().int().optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Receipt updated',
      content: { 'application/json': { schema: ReceiptSchema } },
    },
    404: {
      description: 'Receipt not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(updateReceiptRoute, async (c) => {
  const { id, receiptId } = c.req.valid('param');
  const body = c.req.valid('json');
  const patch: Partial<typeof receipts.$inferInsert> = {};
  if (body.content_snapshot !== undefined) patch.contentSnapshot = body.content_snapshot;
  if (body.quoted_handle !== undefined) patch.quotedHandle = normalizeHandle(body.quoted_handle);
  if (body.quoted_snapshot !== undefined) patch.quotedSnapshot = body.quoted_snapshot;
  if (body.media_r2_key !== undefined) patch.mediaR2Key = body.media_r2_key;
  if (body.archive_url !== undefined) patch.archiveUrl = body.archive_url;
  if (body.engagement_snapshot !== undefined) patch.engagementSnapshot = body.engagement_snapshot;
  if (body.is_deleted !== undefined) patch.isDeleted = body.is_deleted;
  if (body.sort_order !== undefined) patch.sortOrder = body.sort_order;

  const updated = await db
    .update(receipts)
    .set(patch)
    .where(and(eq(receipts.id, receiptId), eq(receipts.eventId, id)))
    .returning();

  if (updated.length === 0) return c.json({ error: 'Receipt not found' }, 404);
  return c.json(serializeReceipt(updated[0]!), 200);
});

const deleteReceiptRoute = createRoute({
  method: 'delete',
  path: '/events/{id}/receipts/{receiptId}',
  tags: ['Admin Events'],
  summary: 'Delete a Receipt from an Event',
  request: {
    params: z.object({ id: z.string().uuid(), receiptId: z.string().uuid() }),
  },
  responses: {
    200: {
      description: 'Receipt deleted',
      content: { 'application/json': { schema: z.object({ deleted: z.boolean() }) } },
    },
  },
});

adminRoutes.openapi(deleteReceiptRoute, async (c) => {
  const { id, receiptId } = c.req.valid('param');
  await db.delete(receipts).where(and(eq(receipts.id, receiptId), eq(receipts.eventId, id)));
  return c.json({ deleted: true }, 200);
});

// ============================================================================
// 3. Story Arcs CRUD
// ============================================================================
const listAdminStoriesRoute = createRoute({
  method: 'get',
  path: '/stories',
  tags: ['Admin Stories'],
  summary: 'List all Story Arcs',
  responses: {
    200: {
      description: 'Story arcs',
      content: { 'application/json': { schema: z.object({ stories: z.array(StoryArcSummarySchema) }) } },
    },
  },
});

adminRoutes.openapi(listAdminStoriesRoute, async (c) => {
  const rows = await db.select({ id: storyArcs.id }).from(storyArcs).orderBy(desc(storyArcs.lastUpdatedAt));
  const stories = rows.length > 0 ? await hydrateStoryArcSummaries(rows.map((r) => r.id)) : [];
  return c.json({ stories }, 200);
});

const createStoryRoute = createRoute({
  method: 'post',
  path: '/stories',
  tags: ['Admin Stories'],
  summary: 'Create a multi-day Story Arc',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            title: z.string().min(3).max(160),
            slug: z.string().min(3).max(100).optional(),
            current_summary: z.string().min(10),
            status: StoryArcStatusSchema.optional().default('ongoing'),
            first_seen_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: 'Story arc created',
      content: { 'application/json': { schema: StoryArcSummarySchema } },
    },
  },
});

adminRoutes.openapi(createStoryRoute, async (c) => {
  const body = c.req.valid('json');
  const baseSlug = toSlug(body.slug || body.title, 70);
  const clash = await db.query.storyArcs.findFirst({ where: eq(storyArcs.slug, baseSlug) });
  const slug = clash ? `${baseSlug}-${crypto.randomBytes(2).toString('hex')}` : baseSlug;

  const inserted = await db
    .insert(storyArcs)
    .values({
      slug,
      title: body.title,
      currentSummary: body.current_summary,
      status: body.status,
      firstSeenDate: body.first_seen_date ?? todayET(),
    })
    .returning();

  const hydrated = await hydrateStoryArcSummaries([inserted[0]!.id]);
  return c.json(hydrated[0]!, 201);
});

const updateStoryRoute = createRoute({
  method: 'patch',
  path: '/stories/{id}',
  tags: ['Admin Stories'],
  summary: 'Update Story Arc title, summary, or status',
  request: {
    params: z.object({ id: z.string().uuid() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            title: z.string().min(3).max(160).optional(),
            current_summary: z.string().min(10).optional(),
            status: StoryArcStatusSchema.optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Updated story arc',
      content: { 'application/json': { schema: StoryArcSummarySchema } },
    },
    404: {
      description: 'Not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(updateStoryRoute, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');
  const patch: Partial<typeof storyArcs.$inferInsert> = { lastUpdatedAt: new Date() };
  if (body.title !== undefined) patch.title = body.title;
  if (body.current_summary !== undefined) patch.currentSummary = body.current_summary;
  if (body.status !== undefined) patch.status = body.status;

  const updated = await db
    .update(storyArcs)
    .set(patch)
    .where(eq(storyArcs.id, id))
    .returning();
  if (updated.length === 0) return c.json({ error: 'Story arc not found' }, 404);

  await purgeCloudflareCache(['/', `/story/${updated[0]!.slug}`]);
  const hydrated = await hydrateStoryArcSummaries([id]);
  return c.json(hydrated[0]!, 200);
});

const deleteStoryRoute = createRoute({
  method: 'delete',
  path: '/stories/{id}',
  tags: ['Admin Stories'],
  summary: 'Delete a Story Arc (unlinks associated events)',
  request: {
    params: z.object({ id: z.string().uuid() }),
  },
  responses: {
    200: {
      description: 'Deleted',
      content: { 'application/json': { schema: z.object({ deleted: z.boolean() }) } },
    },
  },
});

adminRoutes.openapi(deleteStoryRoute, async (c) => {
  const { id } = c.req.valid('param');
  await db.delete(storyArcs).where(eq(storyArcs.id, id));
  return c.json({ deleted: true }, 200);
});

// ============================================================================
// 4. Entities CRUD
// ============================================================================
const listAdminEntitiesRoute = createRoute({
  method: 'get',
  path: '/entities',
  tags: ['Admin Entities'],
  summary: 'List all Entities (people, brands, groups, memes)',
  responses: {
    200: {
      description: 'Entities list',
      content: { 'application/json': { schema: z.object({ entities: z.array(EntitySummarySchema) }) } },
    },
  },
});

adminRoutes.openapi(listAdminEntitiesRoute, async (c) => {
  const rows = await db
    .select()
    .from(entities)
    .orderBy(desc(entities.mainCharacterCount), asc(entities.name));
  return c.json({ entities: rows.map((r) => serializeEntity(r)) }, 200);
});

const createEntityRoute = createRoute({
  method: 'post',
  path: '/entities',
  tags: ['Admin Entities'],
  summary: 'Create a new Entity',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            name: z.string().min(1).max(120),
            slug: z.string().min(1).max(80).optional(),
            x_handle: z.string().max(80).optional().nullable(),
            entity_type: EntityTypeSchema.optional().default('person'),
            short_bio: z.string().max(400).optional().nullable(),
            avatar_r2_key: z.string().optional().nullable(),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: 'Entity created',
      content: { 'application/json': { schema: EntitySummarySchema } },
    },
  },
});

adminRoutes.openapi(createEntityRoute, async (c) => {
  const body = c.req.valid('json');
  const baseSlug = toSlug(body.slug || body.name, 64);
  const clash = await db.query.entities.findFirst({ where: eq(entities.slug, baseSlug) });
  const slug = clash ? `${baseSlug}-${crypto.randomBytes(2).toString('hex')}` : baseSlug;

  const inserted = await db
    .insert(entities)
    .values({
      slug,
      name: body.name,
      xHandle: normalizeHandle(body.x_handle),
      entityType: body.entity_type,
      shortBio: body.short_bio ?? null,
      avatarR2Key: body.avatar_r2_key ?? null,
    })
    .returning();

  return c.json(serializeEntity(inserted[0]!), 201);
});

const updateEntityRoute = createRoute({
  method: 'patch',
  path: '/entities/{id}',
  tags: ['Admin Entities'],
  summary: 'Update Entity profile',
  request: {
    params: z.object({ id: z.string().uuid() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            name: z.string().min(1).max(120).optional(),
            x_handle: z.string().max(80).optional().nullable(),
            entity_type: EntityTypeSchema.optional(),
            short_bio: z.string().max(400).optional().nullable(),
            avatar_r2_key: z.string().optional().nullable(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Updated entity',
      content: { 'application/json': { schema: EntitySummarySchema } },
    },
    404: {
      description: 'Not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(updateEntityRoute, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');
  const patch: Partial<typeof entities.$inferInsert> = { updatedAt: new Date() };
  if (body.name !== undefined) patch.name = body.name;
  if (body.x_handle !== undefined) patch.xHandle = normalizeHandle(body.x_handle);
  if (body.entity_type !== undefined) patch.entityType = body.entity_type;
  if (body.short_bio !== undefined) patch.shortBio = body.short_bio;
  if (body.avatar_r2_key !== undefined) patch.avatarR2Key = body.avatar_r2_key;

  const updated = await db
    .update(entities)
    .set(patch)
    .where(eq(entities.id, id))
    .returning();
  if (updated.length === 0) return c.json({ error: 'Entity not found' }, 404);

  await purgeCloudflareCache(['/', `/who/${updated[0]!.slug}`]);
  return c.json(serializeEntity(updated[0]!), 200);
});

const deleteEntityRoute = createRoute({
  method: 'delete',
  path: '/entities/{id}',
  tags: ['Admin Entities'],
  summary: 'Delete an Entity',
  request: {
    params: z.object({ id: z.string().uuid() }),
  },
  responses: {
    200: {
      description: 'Deleted',
      content: { 'application/json': { schema: z.object({ deleted: z.boolean() }) } },
    },
  },
});

adminRoutes.openapi(deleteEntityRoute, async (c) => {
  const { id } = c.req.valid('param');
  await db.delete(entities).where(eq(entities.id, id));
  return c.json({ deleted: true }, 200);
});

// ============================================================================
// 5. Daily Edition & Main Character Crowning
// ============================================================================
const getAdminEditionRoute = createRoute({
  method: 'get',
  path: '/editions/{date}',
  tags: ['Admin Editions'],
  summary: 'Get Daily Edition details for editor',
  request: {
    params: z.object({ date: z.string() }),
  },
  responses: {
    200: {
      description: 'Daily edition',
      content: { 'application/json': { schema: DailyEditionPayloadSchema } },
    },
    400: {
      description: 'Invalid date',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(getAdminEditionRoute, async (c) => {
  const { date } = c.req.valid('param');
  if (!isValidIsoDate(date)) return c.json({ error: 'Invalid date format' }, 400);
  const payload = await buildDailyEditionPayload(date);
  return c.json(payload, 200);
});

const setMainCharacterRoute = createRoute({
  method: 'patch',
  path: '/editions/{date}/main-character',
  tags: ['Admin Editions'],
  summary: 'Crown or update Main Character of the Day, regenerate OG cards, and purge cache',
  request: {
    params: z.object({ date: z.string() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            headline_summary: z.string().max(400).optional().nullable(),
            main_character_entity_id: z.string().uuid().nullable(),
            main_character_event_id: z.string().uuid().optional().nullable(),
            main_character_blurb: z.string().max(400).optional().nullable(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Updated edition',
      content: { 'application/json': { schema: DailyEditionPayloadSchema } },
    },
    400: {
      description: 'Invalid date',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(setMainCharacterRoute, async (c) => {
  const { date } = c.req.valid('param');
  if (!isValidIsoDate(date)) return c.json({ error: 'Invalid date format' }, 400);
  const body = c.req.valid('json');

  await ensureDailyEditionExists(date);
  const prev = await db.query.dailyEditions.findFirst({
    where: eq(dailyEditions.editionDate, date),
  });

  await db
    .update(dailyEditions)
    .set({
      ...(body.headline_summary !== undefined ? { headlineSummary: body.headline_summary } : {}),
      mainCharacterEntityId: body.main_character_entity_id,
      mainCharacterEventId: body.main_character_event_id ?? null,
      mainCharacterBlurb: body.main_character_blurb ?? null,
      updatedAt: new Date(),
    })
    .where(eq(dailyEditions.editionDate, date));

  const purgePaths = ['/', '/archive', `/day/${date}`];
  if (prev?.mainCharacterEntityId && prev.mainCharacterEntityId !== body.main_character_entity_id) {
    await recalculateEntityMainCharacterCount(prev.mainCharacterEntityId);
    const oldEnt = await db.query.entities.findFirst({
      where: eq(entities.id, prev.mainCharacterEntityId),
    });
    if (oldEnt) purgePaths.push(`/who/${oldEnt.slug}`);
  }

  if (body.main_character_entity_id) {
    await recalculateEntityMainCharacterCount(body.main_character_entity_id);
    const ent = await db.query.entities.findFirst({
      where: eq(entities.id, body.main_character_entity_id),
    });
    if (ent) {
      purgePaths.push(`/who/${ent.slug}`);
    }
  }

  await refreshEditionOgCard(date);
  await purgeCloudflareCache(purgePaths);

  const payload = await buildDailyEditionPayload(date);
  return c.json(payload, 200);
});

// ============================================================================
// 6. Media Upload -> Cloudflare R2 (or local .dev-r2 mock)
// ============================================================================
const uploadReceiptImageRoute = createRoute({
  method: 'post',
  path: '/uploads/receipt-image',
  tags: ['Admin Media'],
  summary: 'Upload manual receipt screenshot or meme image to Cloudflare R2',
  request: {
    body: {
      content: {
        'multipart/form-data': {
          schema: z.object({
            file: z.any().openapi({ type: 'string', format: 'binary' }),
          }),
        },
        'application/json': {
          schema: z.object({
            filename: z.string().min(1).max(160),
            content_type: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
            data_base64: z.string().min(16),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: 'Uploaded image key and CDN URL',
      content: {
        'application/json': {
          schema: z.object({
            r2_key: z.string(),
            url: z.string(),
            bytes: z.number().int(),
            mocked: z.boolean(),
          }),
        },
      },
    },
    400: {
      description: 'Invalid file or unsupported type',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const ALLOWED_IMAGE_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024; // 8 MB

adminRoutes.openapi(uploadReceiptImageRoute, async (c) => {
  const contentTypeHeader = c.req.header('content-type') ?? '';
  let buffer: Buffer;
  let mimeType: string;

  if (contentTypeHeader.includes('multipart/form-data')) {
    const form = await c.req.formData();
    const file = form.get('file');
    if (!file || typeof file === 'string') {
      return c.json({ error: 'Missing multipart file field "file"' }, 400);
    }
    mimeType = file.type;
    const arrayBuffer = await file.arrayBuffer();
    buffer = Buffer.from(arrayBuffer);
  } else {
    const json = (await c.req.json()) as {
      filename?: string;
      content_type?: string;
      data_base64?: string;
    };
    if (!json.content_type || !json.data_base64) {
      return c.json({ error: 'Missing content_type or data_base64' }, 400);
    }
    mimeType = json.content_type;
    const stripped = json.data_base64.replace(/^data:[^;]+;base64,/, '');
    buffer = Buffer.from(stripped, 'base64');
  }

  const ext = ALLOWED_IMAGE_TYPES[mimeType];
  if (!ext) {
    return c.json({ error: `Unsupported image type: ${mimeType}` }, 400);
  }
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_UPLOAD_BYTES) {
    return c.json({ error: 'Image must be between 1 byte and 8 MB' }, 400);
  }

  const key = `receipts/${todayET()}/${crypto.randomUUID()}.${ext}`;
  const uploaded = await uploadBufferToR2({
    key,
    body: buffer,
    contentType: mimeType,
  });

  return c.json(
    {
      r2_key: uploaded.key,
      url: uploaded.url,
      bytes: uploaded.bytes,
      mocked: uploaded.mocked,
    },
    201,
  );
});

// ============================================================================
// 7. 8:30 PM ET Digest Studio (Preview + Resend Broadcast)
// ============================================================================
async function loadDigestForDate(date: string) {
  const edition = await buildDailyEditionPayload(date);
  let ogUrl = edition.og_image_url;
  if (!ogUrl && edition.events.length > 0) {
    const generated = await refreshEditionOgCard(date);
    ogUrl = generated?.url ?? null;
  }

  return buildDailyDigest({
    editionDate: date,
    headlineSummary: edition.headline_summary,
    ogImageUrl: ogUrl,
    events: edition.events.map((e) => ({
      slug: e.slug,
      headline: e.headline,
      category: e.category,
      tldrBullets: e.tldr_bullets,
      receiptCount: e.receipt_count,
    })),
  });
}

const previewDigestRoute = createRoute({
  method: 'get',
  path: '/digest/{date}/preview',
  tags: ['Admin Digest'],
  summary: 'Preview 8:30 PM ET HTML email, copy-ready social thread, and OG card',
  request: {
    params: z.object({ date: z.string() }),
  },
  responses: {
    200: {
      description: 'Digest preview payload',
      content: {
        'application/json': {
          schema: z.object({
            edition_date: z.string(),
            subject: z.string(),
            html: z.string(),
            text: z.string(),
            social_thread: z.array(z.string()),
            og_image_url: z.string().nullable(),
            active_daily_subscribers: z.number().int(),
            digest_sent_at: z.string().nullable(),
          }),
        },
      },
    },
    400: {
      description: 'Invalid date',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(previewDigestRoute, async (c) => {
  const { date } = c.req.valid('param');
  if (!isValidIsoDate(date)) return c.json({ error: 'Invalid date format' }, 400);

  const [digest, subCountRows, editionRow] = await Promise.all([
    loadDigestForDate(date),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(subscribers)
      .where(eq(subscribers.status, 'active')),
    db.query.dailyEditions.findFirst({ where: eq(dailyEditions.editionDate, date) }),
  ]);

  return c.json(
    {
      ...digest,
      active_daily_subscribers: subCountRows[0]?.count ?? 0,
      digest_sent_at: editionRow?.digestSentAt ? editionRow.digestSentAt.toISOString() : null,
    },
    200,
  );
});

const sendDigestRoute = createRoute({
  method: 'post',
  path: '/digest/{date}/send',
  tags: ['Admin Digest'],
  summary: 'Broadcast daily digest to active daily subscribers via Resend',
  request: {
    params: z.object({ date: z.string() }),
    body: {
      content: {
        'application/json': {
          schema: z
            .object({
              test_email: z.string().email().optional(),
            })
            .default({}),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Digest send result',
      content: {
        'application/json': {
          schema: z.object({
            edition_date: z.string(),
            recipients_count: z.number().int(),
            mocked: z.boolean(),
            digest_sent_at: z.string().nullable(),
          }),
        },
      },
    },
    400: {
      description: 'Invalid date',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(sendDigestRoute, async (c) => {
  const { date } = c.req.valid('param');
  if (!isValidIsoDate(date)) return c.json({ error: 'Invalid date format' }, 400);
  const body = c.req.valid('json');

  const digest = await loadDigestForDate(date);
  let targetEmails: string[];

  if (body.test_email) {
    targetEmails = [body.test_email];
  } else {
    const activeSubs = await db
      .select({ email: subscribers.email })
      .from(subscribers)
      .where(eq(subscribers.status, 'active'));
    targetEmails = activeSubs.map((s) => s.email);
  }

  let mocked = true;
  if (targetEmails.length > 0) {
    const res = await sendResendEmail({
      to: targetEmails,
      subject: digest.subject,
      html: digest.html,
      text: digest.text,
    });
    mocked = res.mocked;
  }

  let sentAt: string | null = null;
  if (!body.test_email) {
    const now = new Date();
    sentAt = now.toISOString();
    await ensureDailyEditionExists(date);
    await db
      .update(dailyEditions)
      .set({ digestSentAt: now, updatedAt: now })
      .where(eq(dailyEditions.editionDate, date));
  }

  return c.json(
    {
      edition_date: date,
      recipients_count: targetEmails.length,
      mocked,
      digest_sent_at: sentAt,
    },
    200,
  );
});

// ============================================================================
// 8. Reader Submissions Inbox (Tips & Error Reports)
// ============================================================================
const listSubmissionsRoute = createRoute({
  method: 'get',
  path: '/submissions',
  tags: ['Admin Submissions'],
  summary: 'List reader tips and error reports',
  request: {
    query: z.object({
      status: z.enum(['open', 'resolved', 'ignored', 'all']).optional().default('open'),
    }),
  },
  responses: {
    200: {
      description: 'Submissions list',
      content: {
        'application/json': {
          schema: z.object({ submissions: z.array(SubmissionSchema) }),
        },
      },
    },
  },
});

adminRoutes.openapi(listSubmissionsRoute, async (c) => {
  const { status } = c.req.valid('query');
  const rows = await db
    .select({
      submission: submissions,
      eventSlug: events.slug,
      eventHeadline: events.headline,
      storyArcSlug: storyArcs.slug,
      storyArcTitle: storyArcs.title,
    })
    .from(submissions)
    .leftJoin(events, eq(submissions.eventId, events.id))
    .leftJoin(storyArcs, eq(submissions.storyArcId, storyArcs.id))
    .where(status === 'all' ? undefined : eq(submissions.status, status))
    .orderBy(desc(submissions.createdAt))
    .limit(100);

  return c.json(
    {
      submissions: rows.map((r) => ({
        id: r.submission.id,
        kind: r.submission.kind as 'tip' | 'error_report' | 'tweet_submission',
        event_id: r.submission.eventId,
        event_slug: r.eventSlug,
        event_headline: r.eventHeadline,
        story_arc_id: r.submission.storyArcId,
        story_arc_slug: r.storyArcSlug,
        story_arc_title: r.storyArcTitle,
        source_url: r.submission.sourceUrl,
        message: r.submission.message,
        reporter_email: r.submission.reporterEmail,
        status: r.submission.status as 'open' | 'resolved' | 'ignored',
        created_at: r.submission.createdAt.toISOString(),
      })),
    },
    200,
  );
});

const updateSubmissionRoute = createRoute({
  method: 'patch',
  path: '/submissions/{id}',
  tags: ['Admin Submissions'],
  summary: 'Resolve or ignore a reader submission',
  request: {
    params: z.object({ id: z.string().uuid() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            status: z.enum(['open', 'resolved', 'ignored']),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Updated submission',
      content: { 'application/json': { schema: SubmissionSchema } },
    },
    404: {
      description: 'Not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

adminRoutes.openapi(updateSubmissionRoute, async (c) => {
  const { id } = c.req.valid('param');
  const { status } = c.req.valid('json');
  const updated = await db
    .update(submissions)
    .set({ status })
    .where(eq(submissions.id, id))
    .returning();
  if (updated.length === 0) return c.json({ error: 'Submission not found' }, 404);
  const s = updated[0]!;
  return c.json(
    {
      id: s.id,
      kind: s.kind as 'tip' | 'error_report' | 'tweet_submission',
      event_id: s.eventId,
      story_arc_id: s.storyArcId,
      source_url: s.sourceUrl,
      message: s.message,
      reporter_email: s.reporterEmail,
      status: s.status as 'open' | 'resolved' | 'ignored',
      created_at: s.createdAt.toISOString(),
    },
    200,
  );
});

// ============================================================================
// 9. Runtime Settings (Autopilot Toggle & Last Sweep Status)
// ============================================================================
const PipelineProviderTelemetrySchema = z.object({
  provider: z.string(),
  label: z.string(),
  configured: z.boolean(),
  status: z.enum(['healthy', 'disabled', 'circuit_open', 'cap_reached']),
  requests_today: z.number().int(),
  items_billed_today: z.number().int(),
  estimated_cost_usd_today: z.number(),
  daily_cap_usd: z.number(),
  consecutive_failures: z.number().int(),
  circuit_open_until: z.string().nullable(),
  last_success_at: z.string().nullable(),
  last_error: z.string().nullable(),
});

const GrokAuditTelemetrySchema = z.object({
  configured: z.boolean(),
  auto_enabled: z.boolean(),
  run_time_et: z.string(),
  last_manual_run_at: z.string().nullable(),
  cooldown_until: z.string().nullable(),
  cooldown_remaining_seconds: z.number().int(),
  can_run_now: z.boolean(),
  estimated_cost_min_usd: z.number(),
  estimated_cost_avg_usd: z.number(),
  estimated_cost_max_usd: z.number(),
  spent_today_usd: z.number(),
  daily_cap_usd: z.number(),
  cooldown_minutes: z.number().int(),
});

const getSettingsRoute = createRoute({
  method: 'get',
  path: '/settings',
  tags: ['Admin Settings'],
  summary: 'Get runtime settings, Grok audit schedule/cooldown, and daily pipeline spend telemetry',
  responses: {
    200: {
      description: 'Current runtime settings and pipeline telemetry',
      content: {
        'application/json': {
          schema: z.object({
            autopilot_enabled: z.boolean(),
            last_sweep_at: z.string().nullable(),
            pipeline: z.object({
              usage_date: z.string(),
              total_spent_usd_today: z.number(),
              critical_missing_keys: z.array(z.string()),
              grok_audit: GrokAuditTelemetrySchema,
              providers: z.array(PipelineProviderTelemetrySchema),
            }),
          }),
        },
      },
    },
  },
});

adminRoutes.openapi(getSettingsRoute, async (c) => {
  const [autopilotEnabled, lastSweepAt, pipeline] = await Promise.all([
    getAutopilotSetting(),
    getLastSweepAt(),
    getPipelineDashboardTelemetry(),
  ]);
  return c.json(
    {
      autopilot_enabled: autopilotEnabled,
      last_sweep_at: lastSweepAt,
      pipeline,
    },
    200,
  );
});

const updateGrokAuditSettingsRoute = createRoute({
  method: 'patch',
  path: '/settings/grok-audit',
  tags: ['Admin Settings'],
  summary: 'Enable/disable scheduled daily Grok Blind-Spot Audit and configure its ET run time',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            auto_enabled: z.boolean().optional(),
            run_time_et: z
              .string()
              .regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Time must be HH:MM (24-hour ET)')
              .optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Updated Grok Audit schedule settings',
      content: {
        'application/json': {
          schema: z.object({
            auto_enabled: z.boolean(),
            run_time_et: z.string(),
            updated_at: z.string(),
          }),
        },
      },
    },
  },
});

adminRoutes.openapi(updateGrokAuditSettingsRoute, async (c) => {
  const body = c.req.valid('json');
  const next = await updateGrokAuditScheduleSetting(body);
  await reloadGrokAuditSchedule();
  return c.json(
    {
      auto_enabled: next.auto_enabled,
      run_time_et: next.run_time_et,
      updated_at: new Date().toISOString(),
    },
    200,
  );
});

const toggleAutopilotRoute = createRoute({
  method: 'patch',
  path: '/settings/autopilot',
  tags: ['Admin Settings'],
  summary: 'Toggle Autopilot Mode for days off',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            enabled: z.boolean(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Updated Autopilot state',
      content: {
        'application/json': {
          schema: z.object({
            autopilot_enabled: z.boolean(),
            updated_at: z.string(),
          }),
        },
      },
    },
  },
});

adminRoutes.openapi(toggleAutopilotRoute, async (c) => {
  const { enabled } = c.req.valid('json');
  const now = new Date();
  await db
    .insert(appSettings)
    .values({ key: 'autopilot_enabled', value: { enabled }, updatedAt: now })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { value: { enabled }, updatedAt: now },
    });

  return c.json(
    {
      autopilot_enabled: enabled,
      updated_at: now.toISOString(),
    },
    200,
  );
});

// Keep imports clean
void inArray;
void sortEventsForWire;
