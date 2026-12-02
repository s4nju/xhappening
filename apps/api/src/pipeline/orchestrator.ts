import crypto from 'node:crypto';
import { desc, eq, gte, inArray } from 'drizzle-orm';
import { config } from '../config.js';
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
  type HydratedReceiptDraft,
  type LlmCandidateDraft,
} from '../db/schema.js';
import { normalizeHandle, toSlug, type Category } from '../lib/slug.js';
import { shiftDate, todayET } from '../lib/time.js';
import { purgeCloudflareCache } from '../services/cache-purge.js';
import { generateEditionOgCard, generateEventOgCard } from '../services/og.js';
import {
  buildDailyEditionPayload,
  ensureDailyEditionExists,
  getAutopilotSetting,
} from '../services/queries.js';
import { clusterAndDraftSignals, type DraftedCluster } from './drafter.js';
import {
  collectAllSignals,
  createDefaultProviders,
  type SignalProvider,
  type SweepMode,
} from './providers/index.js';
import { parseTweetUrl, providerToPlatformFamily } from './providers/types.js';
import {
  acquirePipelineLease,
  canSpendProviderBudget,
  getGrokManualCooldownStatus,
  getSeenTrendsToday,
  markGrokManualRun,
  PipelineBudgetCapError,
  PipelineConfigError,
  PipelineCooldownError,
  releasePipelineLease,
} from './state.js';
import { archiveEventReceipts } from './wayback.js';
import { hydrateTweetsWaterfall, mirrorReceiptMediaToR2 } from './x-hydrator.js';

const AUTOPILOT_SAFE_CATEGORIES = new Set<Category>(['sports', 'tech_ai', 'memes_viral']);

/**
 * Strict Autopilot Safety Gate:
 * Auto-publishes ONLY when ALL objective gates pass:
 *  - Independent platform families >= 2 (e.g. X + Reddit/Trends/RSS; two X providers count as 1)
 *  - hasPersonalAllegation === false
 *  - confidenceScore >= 0.85
 *  - category in ['sports', 'tech_ai', 'memes_viral']
 */
export function passesAutopilotSafetyGates(candidate: {
  sourceCount: number;
  signalProviders?: Array<'twitterapi_io' | 'socialdata' | 'grok_x_search' | 'reddit' | 'google_trends' | 'rss'>;
  hasPersonalAllegation: boolean;
  confidenceScore: number;
  category: Category;
}): boolean {
  const effectiveFamilyCount = candidate.signalProviders
    ? new Set(candidate.signalProviders.map((p) => providerToPlatformFamily(p))).size
    : candidate.sourceCount;

  if (effectiveFamilyCount < 2) return false;
  if (candidate.hasPersonalAllegation) return false;
  if (candidate.confidenceScore < 0.85) return false;
  return AUTOPILOT_SAFE_CATEGORIES.has(candidate.category);
}

// ============================================================================
// Deterministic Post-LLM Deduplication Helpers (Exported for Unit Tests)
// ============================================================================
const HEADLINE_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'after',
  'over',
  'into',
  'that',
  'this',
  'says',
  'said',
  'twitter',
  'post',
  'users',
]);

export function headlineWordSet(headline: string): Set<string> {
  return new Set(
    headline
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !HEADLINE_STOP_WORDS.has(w)),
  );
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function isDuplicateCluster(params: {
  clusterHash: string;
  suggestedAction: 'new_event' | 'append_update';
  headline: string;
  tweetIds: string[];
  existingHashes: Set<string>;
  existingTweetIds: Set<string>;
  existingHeadlines: string[];
}): { duplicate: boolean; reason?: string } {
  if (params.existingHashes.has(params.clusterHash)) {
    return { duplicate: true, reason: 'cluster_hash' };
  }

  // Same-day escalation updates intentionally reference an existing event
  if (params.suggestedAction === 'append_update') {
    return { duplicate: false };
  }

  // Reject if >=50% of canonical tweet IDs already appeared in today's pending/dismissed/published items
  if (params.tweetIds.length > 0) {
    const overlapCount = params.tweetIds.filter((id) => params.existingTweetIds.has(id)).length;
    if (overlapCount / params.tweetIds.length >= 0.5) {
      return { duplicate: true, reason: 'tweet_id_overlap' };
    }
  }

  // Reject if normalized headline Jaccard similarity > 0.65 against today's items
  const candWords = headlineWordSet(params.headline);
  for (const existing of params.existingHeadlines) {
    const sim = jaccardSimilarity(candWords, headlineWordSet(existing));
    if (sim > 0.65) {
      return { duplicate: true, reason: 'headline_similarity' };
    }
  }

  return { duplicate: false };
}

export interface SweepResult {
  status: 'completed' | 'skipped_locked';
  mode: SweepMode;
  swept_at: string;
  signals_collected: number;
  candidates_created: number;
  x_reads_used: number;
  auto_published: number;
  note: string;
}

async function autoPublishCandidate(
  candidateId: string,
  editionDate: string,
  cluster: DraftedCluster,
  hydrated: HydratedReceiptDraft[],
): Promise<boolean> {
  // Mirror primary images to R2 safely only upon auto-publishing (never for dismissed candidates)
  const hydratedWithMedia = await Promise.all(
    hydrated.map(async (rec) => {
      const mirroredKey =
        rec.media_r2_key ??
        (rec.media_url ? await mirrorReceiptMediaToR2(rec.external_post_id, rec.media_url) : null);
      return { ...rec, media_r2_key: mirroredKey };
    }),
  );

  if (cluster.suggestedAction === 'append_update' && cluster.matchedEventId) {
    const existing = await db.query.events.findFirst({
      where: eq(events.id, cluster.matchedEventId),
    });
    if (!existing) return false;

    const insertedUpdate = await db
      .insert(eventUpdates)
      .values({
        eventId: existing.id,
        summary: cluster.draft.update_summary || cluster.draft.origin_summary,
        occurredAt: new Date(),
      })
      .returning();

    const updRow = insertedUpdate[0]!;
    for (const [idx, rec] of hydratedWithMedia.entries()) {
      await db.insert(receipts).values({
        eventId: existing.id,
        eventUpdateId: updRow.id,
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
      .set({ triageStatus: 'auto_published', reviewedAt: new Date() })
      .where(eq(ingestionCandidates.id, candidateId));

    await archiveEventReceipts(existing.id);
    await purgeCloudflareCache(['/', `/day/${existing.editionDate}`, `/event/${existing.slug}`]);
    return true;
  }

  await ensureDailyEditionExists(editionDate);
  await db
    .update(dailyEditions)
    .set({ isAutopilotEdition: true, updatedAt: new Date() })
    .where(eq(dailyEditions.editionDate, editionDate));

  const baseSlug = `${editionDate}-${toSlug(cluster.draft.slug_suggestion || cluster.draft.headline, 56)}`;
  const clash = await db.query.events.findFirst({ where: eq(events.slug, baseSlug) });
  const slug = clash ? `${baseSlug}-${crypto.randomBytes(2).toString('hex')}` : baseSlug;

  const inserted = await db
    .insert(events)
    .values({
      slug,
      editionDate,
      storyArcId: cluster.matchedStoryArcId,
      headline: cluster.draft.headline,
      category: cluster.draft.category,
      verificationStatus: cluster.draft.verification_status,
      heatTier: cluster.draft.heat_tier,
      tldrBullets: cluster.draft.tldr_bullets,
      originSummary: cluster.draft.origin_summary,
      discourseSummary: cluster.draft.discourse_summary,
      editorialState: 'published',
      isAutopilot: true,
      publishedAt: new Date(),
    })
    .returning();

  const ev = inserted[0]!;

  for (const [idx, rec] of hydratedWithMedia.entries()) {
    await db.insert(receipts).values({
      eventId: ev.id,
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

  for (const ent of cluster.draft.entities ?? []) {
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
        eventId: ev.id,
        entityId: entRow.id,
        role: ent.role === 'primary' ? 'primary' : 'mentioned',
      })
      .onConflictDoNothing();
  }

  await db
    .update(ingestionCandidates)
    .set({ triageStatus: 'auto_published', reviewedAt: new Date() })
    .where(eq(ingestionCandidates.id, candidateId));

  const og = await generateEventOgCard({
    slug: ev.slug,
    editionDate: ev.editionDate,
    headline: ev.headline,
    category: ev.category,
    receiptCount: hydratedWithMedia.length,
  });
  if (og) {
    await db.update(events).set({ ogImageR2Key: og.key }).where(eq(events.id, ev.id));
  }

  const edition = await buildDailyEditionPayload(editionDate);
  const edOg = await generateEditionOgCard({
    editionDate,
    storyCount: edition.events.length,
    topHeadlines: edition.events.slice(0, 3).map((e) => e.headline),
  });
  if (edOg) {
    await db
      .update(dailyEditions)
      .set({ ogImageR2Key: edOg.key, updatedAt: new Date() })
      .where(eq(dailyEditions.editionDate, editionDate));
  }

  await archiveEventReceipts(ev.id);
  await purgeCloudflareCache(['/', '/archive', `/day/${editionDate}`, `/event/${ev.slug}`]);
  return true;
}

export async function runIngestionSweep(options?: {
  mode?: SweepMode;
  providers?: SignalProvider[];
  lookbackHours?: number;
  manualGrokTrigger?: boolean;
}): Promise<SweepResult> {
  const mode: SweepMode = options?.mode ?? 'fast';
  const editionDate = todayET();

  // Pre-flight checks for manual Grok Audit trigger (before acquiring sweep lock)
  if (mode === 'grok_audit') {
    if (!config.xaiApiKey) {
      throw new PipelineConfigError(
        'XAI_API_KEY is not configured — Grok Blind-Spot Audit is disabled.',
      );
    }
    const budget = await canSpendProviderBudget('grok_x_search', { usageDate: editionDate });
    if (!budget.allowed) {
      throw new PipelineBudgetCapError('grok_x_search', budget.spentUsd, budget.capUsd);
    }
    if (options?.manualGrokTrigger) {
      const cooldown = await getGrokManualCooldownStatus();
      if (!cooldown.allowed && cooldown.cooldownUntil) {
        const mins = Math.ceil(cooldown.remainingSeconds / 60);
        throw new PipelineCooldownError(
          `Grok Blind-Spot Audit was run recently. Cooldown active (${mins}m remaining).`,
          cooldown.remainingSeconds,
          cooldown.cooldownUntil,
        );
      }
    }
  }

  // Acquire Neon/PgBouncer-safe distributed TTL lease lock
  const lease = await acquirePipelineLease('ingestion_sweep', 300);
  if (!lease.acquired) {
    const nowIso = new Date().toISOString();
    console.warn(`[pipeline:sweep] Another sweep holds the lease lock; skipping (${mode}).`);
    return {
      status: 'skipped_locked',
      mode,
      swept_at: nowIso,
      signals_collected: 0,
      candidates_created: 0,
      x_reads_used: 0,
      auto_published: 0,
      note: 'Skipped: another ingestion sweep is currently in progress.',
    };
  }

  try {
    const defaultLookback = mode === 'grok_audit' ? 12 : 3;
    const since = new Date(
      Date.now() - (options?.lookbackHours ?? defaultLookback) * 60 * 60 * 1000,
    );
    const providers = options?.providers ?? createDefaultProviders(mode);

    console.log(
      `[pipeline:sweep] Starting Option B4-R2 sweep (mode=${mode}) for ${editionDate} (ET)...`,
    );

    // 1. Load today's events, today's candidates (all statuses), recent story arcs, seen trends
    const fourteenDaysAgo = shiftDate(editionDate, -14);
    const [todayEvents, todayCandidates, recentArcs, autopilotEnabled, seenTrendsToday] =
      await Promise.all([
        db
          .select({
            id: events.id,
            slug: events.slug,
            headline: events.headline,
            category: events.category,
          })
          .from(events)
          .where(eq(events.editionDate, editionDate)),
        db
          .select({
            clusterHash: ingestionCandidates.clusterHash,
            triageStatus: ingestionCandidates.triageStatus,
            llmDraft: ingestionCandidates.llmDraft,
            hydratedReceipts: ingestionCandidates.hydratedReceipts,
          })
          .from(ingestionCandidates)
          .where(eq(ingestionCandidates.editionDate, editionDate)),
        db
          .select({
            id: storyArcs.id,
            slug: storyArcs.slug,
            title: storyArcs.title,
            currentSummary: storyArcs.currentSummary,
          })
          .from(storyArcs)
          .where(gte(storyArcs.firstSeenDate, fourteenDaysAgo))
          .orderBy(desc(storyArcs.lastUpdatedAt))
          .limit(20),
        getAutopilotSetting(),
        getSeenTrendsToday(editionDate),
      ]);

    // Load canonical tweet IDs already persisted on today's events for dedup
    const todayEventIds = todayEvents.map((e) => e.id);
    const todayEventReceiptRows =
      todayEventIds.length > 0
        ? await db
            .select({ externalPostId: receipts.externalPostId, sourceUrl: receipts.sourceUrl })
            .from(receipts)
            .where(inArray(receipts.eventId, todayEventIds))
        : [];

    const existingHashes = new Set<string>(todayCandidates.map((c) => c.clusterHash));
    const existingTweetIds = new Set<string>();
    const existingHeadlines: string[] = todayEvents.map((e) => e.headline);
    const todayExistingCandidates: Array<{ headline: string; status: string }> = [];

    for (const row of todayEventReceiptRows) {
      if (row.externalPostId) existingTweetIds.add(row.externalPostId);
      const parsed = parseTweetUrl(row.sourceUrl);
      if (parsed?.id) existingTweetIds.add(parsed.id);
    }

    for (const c of todayCandidates) {
      const draft = c.llmDraft as LlmCandidateDraft | null;
      if (draft?.headline) {
        existingHeadlines.push(draft.headline);
        todayExistingCandidates.push({ headline: draft.headline, status: c.triageStatus });
      }
      for (const u of draft?.candidate_tweet_urls ?? []) {
        const parsed = parseTweetUrl(u);
        if (parsed?.id) existingTweetIds.add(parsed.id);
      }
      for (const r of (c.hydratedReceipts ?? []) as HydratedReceiptDraft[]) {
        if (r.external_post_id) existingTweetIds.add(r.external_post_id);
      }
    }

    // 2. Collect raw signals (passing today's headlines & seen trends for Tier B & trend dedup)
    const rawSignals = await collectAllSignals(providers, {
      since,
      editionDate,
      mode,
      todayHeadlines: existingHeadlines,
      seenTrendsToday,
    });

    if (mode === 'grok_audit' && options?.manualGrokTrigger) {
      await markGrokManualRun();
    }

    // Gather pre-hydrated receipts keyed by canonical numeric tweetId (Tier 0)
    const preHydratedById = new Map<string, HydratedReceiptDraft>();
    for (const sig of rawSignals) {
      for (const rec of sig.preHydratedReceipts ?? []) {
        const id = rec.external_post_id ?? parseTweetUrl(rec.source_url)?.id;
        if (id && !preHydratedById.has(id)) {
          preHydratedById.set(id, { ...rec, external_post_id: id });
        }
      }
    }

    // 3. Cluster & draft via OpenRouter
    const draftedClusters = await clusterAndDraftSignals({
      editionDate,
      signals: rawSignals,
      todayEvents,
      todayExistingCandidates,
      activeStoryArcs: recentArcs,
    });

    // 4. Deterministic Post-LLM Deduplication (clusterHash + tweetId overlap + headline Jaccard)
    const novelClusters: DraftedCluster[] = [];
    for (const cluster of draftedClusters) {
      const clusterTweetIds = Array.from(
        new Set(
          cluster.draft.candidate_tweet_urls
            .map((u) => parseTweetUrl(u)?.id)
            .filter((id): id is string => Boolean(id)),
        ),
      );

      const dedup = isDuplicateCluster({
        clusterHash: cluster.clusterHash,
        suggestedAction: cluster.suggestedAction,
        headline: cluster.draft.headline,
        tweetIds: clusterTweetIds,
        existingHashes,
        existingTweetIds,
        existingHeadlines,
      });

      if (dedup.duplicate) {
        console.log(
          `[pipeline:dedup] Suppressed duplicate cluster "${cluster.draft.headline.slice(0, 60)}" (reason=${dedup.reason}).`,
        );
        continue;
      }

      novelClusters.push(cluster);
      existingHashes.add(cluster.clusterHash);
      existingHeadlines.push(cluster.draft.headline);
      for (const tid of clusterTweetIds) existingTweetIds.add(tid);
    }

    // 5. Hydrate missing non-X-origin tweet URLs via Tier 0->3 waterfall (never Official X in auto sweep)
    const allTweetUrls = novelClusters.flatMap((c) => c.draft.candidate_tweet_urls);
    const hydration = await hydrateTweetsWaterfall(allTweetUrls, {
      preHydratedById,
      allowOfficialX: false,
      usageDate: editionDate,
    });

    // 6. Persist candidates & evaluate Platform-Family Autopilot safety gates
    let candidatesCreated = 0;
    let autoPublished = 0;

    for (const cluster of novelClusters) {
      // Match hydrated receipts strictly by canonical numeric tweetId (never raw URL string)
      const seenIds = new Set<string>();
      const clusterReceipts: HydratedReceiptDraft[] = [];
      for (const u of cluster.draft.candidate_tweet_urls) {
        const parsed = parseTweetUrl(u);
        if (!parsed?.id || seenIds.has(parsed.id)) continue;
        seenIds.add(parsed.id);
        const rec = hydration.byId.get(parsed.id);
        if (rec) clusterReceipts.push(rec);
      }

      const inserted = await db
        .insert(ingestionCandidates)
        .values({
          clusterHash: cluster.clusterHash,
          editionDate,
          signalSources: cluster.signalSources,
          sourceCount: cluster.sourceCount,
          suggestedAction: cluster.suggestedAction,
          matchedEventId: cluster.matchedEventId,
          matchedStoryArcId: cluster.matchedStoryArcId,
          llmDraft: {
            ...cluster.draft,
            missing_receipts: clusterReceipts.length === 0,
          },
          hydratedReceipts: clusterReceipts,
          hasPersonalAllegation: cluster.hasPersonalAllegation,
          confidenceScore: cluster.confidenceScore,
          triageStatus: 'pending',
        })
        .onConflictDoNothing({ target: ingestionCandidates.clusterHash })
        .returning({ id: ingestionCandidates.id });

      const created = inserted[0];
      if (!created) continue;
      candidatesCreated += 1;

      if (
        autopilotEnabled &&
        passesAutopilotSafetyGates({
          sourceCount: cluster.sourceCount,
          signalProviders: cluster.signalSources.map((s) => s.provider),
          hasPersonalAllegation: cluster.hasPersonalAllegation,
          confidenceScore: cluster.confidenceScore,
          category: cluster.draft.category,
        })
      ) {
        const ok = await autoPublishCandidate(created.id, editionDate, cluster, clusterReceipts);
        if (ok) autoPublished += 1;
      }
    }

    const sweptAt = new Date().toISOString();
    await db
      .insert(appSettings)
      .values({ key: 'last_sweep_at', value: { timestamp: sweptAt } })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value: { timestamp: sweptAt }, updatedAt: new Date() },
      });

    const t = hydration.tierCounts;
    const note = `Mode=${mode}: collected ${rawSignals.length} signal(s), created ${candidatesCreated} new candidate(s), receipts=${hydration.byId.size} (pre=${t.preHydrated}, tio=${t.twitterApiIo}, sd=${t.socialData}, fx=${t.fxTwitter}${hydration.mocked ? ', mock' : ''}), auto-published=${autoPublished}.`;
    console.log(`[pipeline:sweep] ${note}`);

    return {
      status: 'completed',
      mode,
      swept_at: sweptAt,
      signals_collected: rawSignals.length,
      candidates_created: candidatesCreated,
      x_reads_used: hydration.officialXReadsUsed,
      auto_published: autoPublished,
      note,
    };
  } finally {
    await releasePipelineLease('ingestion_sweep', lease.ownerId);
  }
}
