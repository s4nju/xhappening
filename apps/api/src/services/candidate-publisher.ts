import crypto from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  dailyEditions,
  entities,
  eventEntities,
  eventRelations,
  events,
  eventUpdates,
  ingestionCandidates,
  receipts,
  storyArcs,
  type ContinuityProposal,
  type HumanEditMetrics,
  type HydratedReceiptDraft,
  type LlmCandidateDraft,
} from '../db/schema.js';
import { normalizeHandle, toSlug, type Category, type HeatTier, type VerificationStatus } from '../lib/slug.js';
import { todayET } from '../lib/time.js';
import { isEligibleAttachedReceipt } from '../pipeline/editorial/editorial-config.js';
import { archiveEventReceipts } from '../pipeline/wayback.js';
import { mirrorReceiptMediaToR2 } from '../pipeline/x-hydrator.js';
import { purgeCloudflareCache } from './cache-purge.js';
import { generateEditionOgCard, generateEventOgCard } from './og.js';
import { buildDailyEditionPayload, ensureDailyEditionExists } from './queries.js';

export class CandidateConflictError extends Error {
  public readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'CandidateConflictError';
  }
}

export class CandidateNotFoundError extends Error {
  public readonly statusCode = 404;
  constructor(message: string) {
    super(message);
    this.name = 'CandidateNotFoundError';
  }
}

export interface PublishCandidateOptions {
  candidateId: string;
  mode: 'admin_approve' | 'autopilot';
  publishImmediately?: boolean;
  actionOverride?: 'new_event' | 'append_update';
  matchedEventId?: string | null;
  storyArcId?: string | null;
  headline?: string;
  category?: Category;
  heatTier?: HeatTier;
  verificationStatus?: VerificationStatus;
  tldrBullets?: string[];
  backgroundContext?: string | null;
  originSummary?: string;
  discourseSummary?: string;
  updateSummary?: string;
  relatedEventIds?: string[];
  createNewStoryArc?: boolean;
  newStoryArcTitle?: string;
  newStoryArcSummary?: string;
  backlinkPriorEventIds?: string[];
  updateArcSummary?: boolean;
  arcSummaryOverride?: string;
  posterR2Key?: string | null;
}

export interface PublishCandidateResult {
  candidateId: string;
  action: 'new_event' | 'append_update';
  eventId: string;
  eventSlug: string;
  updateId: string | null;
  storyArcId: string | null;
  storyArcCreated: boolean;
  priorEventsLinked: number;
  arcSummaryStaleSkipped: boolean;
}

function computeNormalizedEditRatio(original: string, edited: string): number {
  const a = original.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const b = edited.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (a.length === 0 && b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let overlap = 0;
  for (const tok of setA) {
    if (setB.has(tok)) overlap += 1;
  }
  const union = setA.size + setB.size - overlap;
  return union === 0 ? 0 : Number((1 - overlap / union).toFixed(3));
}

function computeHumanEditMetrics(
  draft: LlmCandidateDraft,
  opts: PublishCandidateOptions,
): HumanEditMetrics {
  const editedFields: string[] = [];
  if (opts.headline !== undefined && opts.headline.trim() !== draft.headline.trim()) {
    editedFields.push('headline');
  }
  if (opts.category !== undefined && opts.category !== draft.category) {
    editedFields.push('category');
  }
  if (
    opts.tldrBullets !== undefined &&
    opts.tldrBullets.join('\n').trim() !== (draft.tldr_bullets ?? []).join('\n').trim()
  ) {
    editedFields.push('tldr_bullets');
  }
  if (
    opts.backgroundContext !== undefined &&
    (opts.backgroundContext ?? '').trim() !== (draft.background_context ?? '').trim()
  ) {
    editedFields.push('background_context');
  }
  if (opts.originSummary !== undefined && opts.originSummary.trim() !== draft.origin_summary.trim()) {
    editedFields.push('origin_summary');
  }
  if (
    opts.discourseSummary !== undefined &&
    opts.discourseSummary.trim() !== draft.discourse_summary.trim()
  ) {
    editedFields.push('discourse_summary');
  }
  if (
    opts.updateSummary !== undefined &&
    opts.updateSummary.trim() !== (draft.update_summary ?? '').trim()
  ) {
    editedFields.push('update_summary');
  }

  const origConcat = [
    draft.headline,
    ...(draft.tldr_bullets ?? []),
    draft.background_context ?? '',
    draft.origin_summary,
    draft.discourse_summary,
  ].join(' ');
  const editedConcat = [
    opts.headline ?? draft.headline,
    ...(opts.tldrBullets ?? draft.tldr_bullets ?? []),
    opts.backgroundContext !== undefined ? (opts.backgroundContext ?? '') : (draft.background_context ?? ''),
    opts.originSummary ?? draft.origin_summary,
    opts.discourseSummary ?? draft.discourse_summary,
  ].join(' ');

  return {
    edited_fields: editedFields,
    headline_changed: editedFields.includes('headline'),
    normalized_edit_ratio: computeNormalizedEditRatio(origConcat, editedConcat),
  };
}

/**
 * Single shared transactional publisher used by BOTH:
 *  - POST /admin/candidates/:id/approve
 *  - autoPublishCandidate() in orchestrator.ts
 *
 * Guarantees:
 *  - Pre-transaction R2 media mirroring (no network I/O inside DB locks)
 *  - Atomic CAS (`triage_status === 'pending'` locked `FOR UPDATE`)
 *  - Story-arc duplicate prevention via `FOR UPDATE` on `prior_event_ids`
 *  - Deterministic `first_seen_date = MIN(edition_date)` across linked events
 *  - Optimistic concurrency guard on `story_arcs.current_summary`
 *  - Case-insensitive `LOWER(x_handle)` entity deduplication
 *  - Full post-tx Cloudflare cache purge including back-linked & related events
 */
export async function publishCandidateTransaction(
  opts: PublishCandidateOptions,
): Promise<PublishCandidateResult> {
  const preRow = await db.query.ingestionCandidates.findFirst({
    where: eq(ingestionCandidates.id, opts.candidateId),
  });
  if (!preRow) {
    throw new CandidateNotFoundError('Candidate not found');
  }
  if (preRow.triageStatus !== 'pending') {
    throw new CandidateConflictError(
      `Candidate is already ${preRow.triageStatus} and cannot be approved again.`,
    );
  }

  // 1. Pre-transaction R2 media mirroring (never hold DB row locks during network fetch)
  // Enforce attached X tweet threshold (>=100k views, or >=10k views with >=5% likes:views) even for older pending candidates
  const rawHydrated = ((preRow.hydratedReceipts ?? []) as HydratedReceiptDraft[]).filter(
    (rec) => isEligibleAttachedReceipt(rec),
  );
  const hydratedWithMedia = await Promise.all(
    rawHydrated.map(async (rec) => {
      const mirroredKey =
        rec.media_r2_key ??
        (rec.media_url ? await mirrorReceiptMediaToR2(rec.external_post_id, rec.media_url) : null);
      return { ...rec, media_r2_key: mirroredKey };
    }),
  );

  const isAutopilot = opts.mode === 'autopilot';
  const publishNow = isAutopilot ? true : (opts.publishImmediately ?? true);
  const editionDate = preRow.editionDate || todayET();
  await ensureDailyEditionExists(editionDate);

  // 2. Atomic DB Transaction
  const txResult = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '15s'`);

    // CAS lock on candidate row
    const lockedRes = await tx.execute(sql`
      SELECT id, triage_status FROM ingestion_candidates
      WHERE id = ${opts.candidateId}::uuid
      FOR UPDATE
    `);
    const lockedRow = lockedRes.rows?.[0] as { id: string; triage_status: string } | undefined;
    if (!lockedRow) {
      throw new CandidateNotFoundError('Candidate not found');
    }
    if (lockedRow.triage_status !== 'pending') {
      throw new CandidateConflictError(
        `Candidate is already ${lockedRow.triage_status} and cannot be approved again.`,
      );
    }

    const candidate = (await tx.query.ingestionCandidates.findFirst({
      where: eq(ingestionCandidates.id, opts.candidateId),
    }))!;
    const draft = candidate.llmDraft as LlmCandidateDraft;
    const proposal = (candidate.continuityProposal ?? null) as ContinuityProposal | null;
    const action =
      opts.actionOverride ??
      (candidate.suggestedAction === 'append_update' ? 'append_update' : 'new_event');
    const targetEventId = opts.matchedEventId ?? candidate.matchedEventId;
    const humanMetrics = isAutopilot ? null : computeHumanEditMetrics(draft, opts);
    const copyChanged = humanMetrics?.edited_fields.some((field) => field !== 'category' && field !== 'update_summary')
      || (opts.verificationStatus !== undefined && opts.verificationStatus !== draft.verification_status);
    const nextTriageStatus = isAutopilot ? 'auto_published' : 'approved';

    // --- Branch A: Append Same-Day Update ---
    if (action === 'append_update' && targetEventId) {
      const existingEvent = await tx.query.events.findFirst({
        where: eq(events.id, targetEventId),
      });
      if (!existingEvent) {
        throw new CandidateNotFoundError('Matched event for update no longer exists');
      }

      const [updateRow] = await tx
        .insert(eventUpdates)
        .values({
          eventId: existingEvent.id,
          summary: opts.updateSummary || draft.update_summary || draft.origin_summary,
          occurredAt: new Date(),
        })
        .returning();

      for (const [idx, rec] of hydratedWithMedia.entries()) {
        await tx.insert(receipts).values({
          eventId: existingEvent.id,
          eventUpdateId: updateRow!.id,
          platform: rec.platform ?? 'x',
          externalPostId: rec.external_post_id ?? null,
          conversationId: rec.conversation_id ?? null,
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

      await tx
        .update(events)
        .set({ updatedAt: new Date() })
        .where(eq(events.id, existingEvent.id));

      await tx
        .update(ingestionCandidates)
        .set({
          triageStatus: nextTriageStatus,
          reviewedAt: new Date(),
          humanEditMetrics: humanMetrics,
        })
        .where(eq(ingestionCandidates.id, opts.candidateId));

      return {
        action: 'append_update' as const,
        eventId: existingEvent.id,
        eventSlug: existingEvent.slug,
        eventEditionDate: existingEvent.editionDate,
        eventHeadline: existingEvent.headline,
        eventCategory: existingEvent.category,
        updateId: updateRow!.id,
        storyArcId: existingEvent.storyArcId,
        storyArcSlug: null as string | null,
        storyArcCreated: false,
        priorEventsLinked: 0,
        arcSummaryStaleSkipped: false,
        purgeSlugs: [existingEvent.slug],
        entitySlugs: [] as string[],
      };
    }

    // --- Branch B: Create New Event + Story Arc Lifecycle ---
    if (isAutopilot) {
      await tx
        .update(dailyEditions)
        .set({ isAutopilotEdition: true, updatedAt: new Date() })
        .where(eq(dailyEditions.editionDate, editionDate));
    }

    let resolvedArcId: string | null =
      opts.storyArcId !== undefined ? opts.storyArcId : (candidate.matchedStoryArcId ?? null);
    let resolvedArcSlug: string | null = null;
    let storyArcCreated = false;
    let priorEventsLinked = 0;
    let arcSummaryStaleSkipped = false;
    const extraPurgePaths: string[] = [];

    // B1: Standalone-to-Arc Promotion with FOR UPDATE race protection
    const wantCreateArc = Boolean(
      opts.createNewStoryArc &&
        !resolvedArcId &&
        (opts.newStoryArcTitle || proposal?.proposed_new_story_arc?.title),
    );
    const priorEventIds = Array.from(
      new Set(
        (opts.backlinkPriorEventIds ?? proposal?.related_prior_event_ids ?? []).filter(Boolean),
      ),
    );

    if (wantCreateArc) {
      let lockedPriors: Array<{
        id: string;
        story_arc_id: string | null;
        slug: string;
        edition_date: string;
      }> = [];

      if (priorEventIds.length > 0) {
        const res = await tx.execute(sql`
          SELECT id, story_arc_id, slug, edition_date::text AS edition_date
          FROM events
          WHERE id IN (${sql.join(
            priorEventIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})
          FOR UPDATE
        `);
        lockedPriors = (res.rows ?? []) as typeof lockedPriors;
      }

      // Check if a concurrent approval/sweep already attached one of these prior events to a Story Arc
      const alreadyAttachedArcId = lockedPriors.find((p) => p.story_arc_id)?.story_arc_id ?? null;
      if (alreadyAttachedArcId) {
        resolvedArcId = alreadyAttachedArcId;
        const existingArc = await tx.query.storyArcs.findFirst({
          where: eq(storyArcs.id, alreadyAttachedArcId),
        });
        resolvedArcSlug = existingArc?.slug ?? null;
      } else {
        const arcTitle = (
          opts.newStoryArcTitle ||
          proposal?.proposed_new_story_arc?.title ||
          opts.headline ||
          draft.headline
        ).slice(0, 140);
        const arcSummary =
          opts.newStoryArcSummary ||
          proposal?.proposed_new_story_arc?.current_summary ||
          opts.originSummary ||
          draft.origin_summary;

        // Deterministic first_seen_date = MIN(edition_date) across linked prior events + today
        const allDates = [editionDate, ...lockedPriors.map((p) => p.edition_date)].sort();
        const firstSeenDate = allDates[0] ?? editionDate;

        const baseArcSlug = toSlug(
          proposal?.proposed_new_story_arc?.slug_suggestion || arcTitle,
          64,
        );
        const slugClash = await tx.query.storyArcs.findFirst({
          where: eq(storyArcs.slug, baseArcSlug),
        });
        const finalArcSlug = slugClash
          ? `${baseArcSlug}-${crypto.randomBytes(2).toString('hex')}`
          : baseArcSlug;

        const [createdArc] = await tx
          .insert(storyArcs)
          .values({
            slug: finalArcSlug,
            title: arcTitle,
            currentSummary: arcSummary,
            status: proposal?.proposed_new_story_arc?.status ?? 'ongoing',
            firstSeenDate,
            lastUpdatedAt: new Date(),
          })
          .returning();

        resolvedArcId = createdArc!.id;
        resolvedArcSlug = createdArc!.slug;
        storyArcCreated = true;
      }

      // Back-link any unlinked prior standalone events atomically
      const unlinkedPriors = lockedPriors.filter((p) => !p.story_arc_id);
      if (unlinkedPriors.length > 0 && resolvedArcId) {
        await tx
          .update(events)
          .set({ storyArcId: resolvedArcId, updatedAt: new Date() })
          .where(
            inArray(
              events.id,
              unlinkedPriors.map((p) => p.id),
            ),
          );
        priorEventsLinked = unlinkedPriors.length;
        for (const p of unlinkedPriors) {
          extraPurgePaths.push(`/event/${p.slug}`, `/day/${p.edition_date}`);
        }
      }
    }

    // B2: Optimistic-Locked Existing Story Arc Summary Refresh
    if (resolvedArcId && !storyArcCreated) {
      const arcLockRes = await tx.execute(sql`
        SELECT id, slug, last_updated_at FROM story_arcs
        WHERE id = ${resolvedArcId}::uuid
        FOR UPDATE
      `);
      const lockedArc = arcLockRes.rows?.[0] as
        | { id: string; slug: string; last_updated_at: Date }
        | undefined;
      if (lockedArc) {
        resolvedArcSlug = lockedArc.slug;
        const proposedSummary = opts.arcSummaryOverride ?? proposal?.proposed_arc_summary_update;
        const shouldTryUpdate = Boolean(
          proposedSummary && (opts.updateArcSummary !== false || Boolean(opts.arcSummaryOverride)),
        );
        if (shouldTryUpdate && proposedSummary) {
          const baseTs = proposal?.arc_summary_base_updated_at
            ? Date.parse(proposal.arc_summary_base_updated_at)
            : null;
          const currentTs = new Date(lockedArc.last_updated_at).getTime();
          const isStale = !opts.arcSummaryOverride && baseTs !== null && currentTs > baseTs + 1000;

          if (isStale) {
            arcSummaryStaleSkipped = true;
            await tx
              .update(storyArcs)
              .set({ lastUpdatedAt: new Date() })
              .where(eq(storyArcs.id, resolvedArcId));
          } else {
            await tx
              .update(storyArcs)
              .set({
                currentSummary: proposedSummary,
                status: proposal?.arc_status_suggestion ?? undefined,
                lastUpdatedAt: new Date(),
              })
              .where(eq(storyArcs.id, resolvedArcId));
          }
        } else {
          await tx
            .update(storyArcs)
            .set({ lastUpdatedAt: new Date() })
            .where(eq(storyArcs.id, resolvedArcId));
        }
      }
    }

    // B3: Insert Event
    const headline = opts.headline || draft.headline;
    const baseSlug = `${editionDate}-${toSlug(draft.slug_suggestion || headline, 56)}`;
    const existingSlug = await tx.query.events.findFirst({ where: eq(events.slug, baseSlug) });
    const slug = existingSlug ? `${baseSlug}-${crypto.randomBytes(2).toString('hex')}` : baseSlug;
    const category = opts.category ?? draft.category;

    const [createdEvent] = await tx
      .insert(events)
      .values({
        slug,
        editionDate,
        storyArcId: resolvedArcId,
        headline,
        category,
        verificationStatus: opts.verificationStatus ?? draft.verification_status,
        heatTier: opts.heatTier ?? draft.heat_tier,
        tldrBullets: opts.tldrBullets ?? draft.tldr_bullets ?? [],
        backgroundContext:
          opts.backgroundContext !== undefined
            ? opts.backgroundContext
            : (draft.background_context ?? null),
        originSummary: opts.originSummary ?? draft.origin_summary,
        discourseSummary: opts.discourseSummary ?? draft.discourse_summary,
        // After a rewrite the admin builds a fresh announcement from the saved article.
        announcementTweet: copyChanged ? null : draft.announcement_tweet,
        editorialState: publishNow ? 'published' : 'draft',
        isAutopilot,
        posterR2Key: opts.posterR2Key ?? null,
        publishedAt: publishNow ? new Date() : null,
      })
      .returning();

    const ev = createdEvent!;

    // B4: Insert Curated Receipts (including conversation_id)
    for (const [idx, rec] of hydratedWithMedia.entries()) {
      await tx.insert(receipts).values({
        eventId: ev.id,
        platform: rec.platform ?? 'x',
        externalPostId: rec.external_post_id ?? null,
        conversationId: rec.conversation_id ?? null,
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

    // B5: Insert Normalized Bidirectional event_relations (only published targets)
    const relatedIds = Array.from(
      new Set((opts.relatedEventIds ?? proposal?.related_event_ids ?? []).filter((id) => id !== ev.id)),
    );
    if (relatedIds.length > 0) {
      const validRelated = await tx
        .select({ id: events.id, slug: events.slug })
        .from(events)
        .where(inArray(events.id, relatedIds));

      for (const rel of validRelated) {
        await tx
          .insert(eventRelations)
          .values({
            eventId: ev.id,
            relatedEventId: rel.id,
            relationType:
              proposal?.action === 'promote_prior_events_to_new_arc' ||
              proposal?.action === 'continue_existing_arc'
                ? 'continuation'
                : 'background',
          })
          .onConflictDoNothing();
        extraPurgePaths.push(`/event/${rel.slug}`);
      }
    }

    // B6: Case-Insensitive Handle-First Entity Deduplication & Upsert
    const entitySlugs: string[] = [];
    for (const ent of draft.entities ?? []) {
      const normalizedHandle = normalizeHandle(ent.x_handle);
      const entSlug = toSlug(ent.name, 60);

      let entRow: typeof entities.$inferSelect | undefined;
      if (normalizedHandle) {
        const byHandle = await tx
          .select()
          .from(entities)
          .where(sql`LOWER(${entities.xHandle}) = LOWER(${normalizedHandle})`)
          .limit(1);
        entRow = byHandle[0];
      }
      if (!entRow) {
        entRow = await tx.query.entities.findFirst({ where: eq(entities.slug, entSlug) });
      }
      if (!entRow) {
        const [createdEnt] = await tx
          .insert(entities)
          .values({
            slug: entSlug,
            name: ent.name,
            xHandle: normalizedHandle,
            entityType: ent.entity_type,
            shortBio: ent.short_bio_suggestion ?? null,
          })
          .returning();
        entRow = createdEnt!;
      } else if (!entRow.shortBio && ent.short_bio_suggestion) {
        await tx
          .update(entities)
          .set({ shortBio: ent.short_bio_suggestion, updatedAt: new Date() })
          .where(eq(entities.id, entRow.id));
      }

      entitySlugs.push(entRow.slug);
      await tx
        .insert(eventEntities)
        .values({
          eventId: ev.id,
          entityId: entRow.id,
          role: ent.role === 'primary' ? 'primary' : 'mentioned',
        })
        .onConflictDoNothing();
    }

    await tx
      .update(ingestionCandidates)
      .set({
        triageStatus: nextTriageStatus,
        reviewedAt: new Date(),
        humanEditMetrics: humanMetrics,
      })
      .where(eq(ingestionCandidates.id, opts.candidateId));

    return {
      action: 'new_event' as const,
      eventId: ev.id,
      eventSlug: ev.slug,
      eventEditionDate: ev.editionDate,
      eventHeadline: ev.headline,
      eventCategory: ev.category,
      eventHeatTier: ev.heatTier as HeatTier,
      eventSummary: Array.isArray(ev.tldrBullets) ? (ev.tldrBullets[0] ?? ev.originSummary) : ev.originSummary,
      updateId: null,
      storyArcId: resolvedArcId,
      storyArcSlug: resolvedArcSlug,
      storyArcCreated,
      priorEventsLinked,
      arcSummaryStaleSkipped,
      purgeSlugs: extraPurgePaths,
      entitySlugs,
    };
  });

  // 3. Post-Transaction Side Effects (OG Cards, Wayback Archival, Chunked Cloudflare Cache Purge)
  if (publishNow) {
    if (txResult.action === 'new_event') {
      const og = await generateEventOgCard({
        slug: txResult.eventSlug,
        editionDate: txResult.eventEditionDate,
        headline: txResult.eventHeadline,
        category: txResult.eventCategory,
        receiptCount: hydratedWithMedia.length,
        heatTier: txResult.eventHeatTier,
        leadHandle: hydratedWithMedia[0]?.author_handle ?? null,
        summary: txResult.eventSummary,
      });
      if (og) {
        await db.update(events).set({ ogImageR2Key: og.key }).where(eq(events.id, txResult.eventId));
      }

      const edition = await buildDailyEditionPayload(txResult.eventEditionDate);
      const edOg = await generateEditionOgCard({
        editionDate: txResult.eventEditionDate,
        storyCount: edition.events.length,
        topHeadlines: edition.events.slice(0, 3).map((e) => e.headline),
      });
      if (edOg) {
        await db
          .update(dailyEditions)
          .set({ ogImageR2Key: edOg.key, updatedAt: new Date() })
          .where(eq(dailyEditions.editionDate, txResult.eventEditionDate));
      }
    }

    await archiveEventReceipts(txResult.eventId);

    const purgePaths = [
      '/',
      '/archive',
      '/sitemap.xml',
      '/sitemap-core.xml',
      '/sitemap-events.xml',
      '/sitemap-stories.xml',
      '/sitemap-days.xml',
      '/sitemap-entities.xml',
      '/news-sitemap.xml',
      '/rss.xml',
      `/day/${txResult.eventEditionDate}`,
      `/event/${txResult.eventSlug}`,
      `/category/${txResult.eventCategory.replace(/_/g, '-')}`,
      ...txResult.entitySlugs.map((s) => `/who/${s}`),
      ...(txResult.storyArcSlug ? [`/story/${txResult.storyArcSlug}`] : []),
      ...txResult.purgeSlugs,
    ];
    await purgeCloudflareCache(purgePaths);
  }

  return {
    candidateId: opts.candidateId,
    action: txResult.action,
    eventId: txResult.eventId,
    eventSlug: txResult.eventSlug,
    updateId: txResult.updateId,
    storyArcId: txResult.storyArcId,
    storyArcCreated: txResult.storyArcCreated,
    priorEventsLinked: txResult.priorEventsLinked,
    arcSummaryStaleSkipped: txResult.arcSummaryStaleSkipped,
  };
}
