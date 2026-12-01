import crypto from 'node:crypto';
import { desc, eq, gte, inArray } from 'drizzle-orm';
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
} from '../db/schema.js';
import { normalizeHandle, toSlug, type Category, type VerificationStatus } from '../lib/slug.js';
import { shiftDate, todayET } from '../lib/time.js';
import { purgeCloudflareCache } from '../services/cache-purge.js';
import { generateEditionOgCard, generateEventOgCard } from '../services/og.js';
import {
  buildDailyEditionPayload,
  ensureDailyEditionExists,
  getAutopilotSetting,
} from '../services/queries.js';
import { clusterAndDraftSignals, type DraftedCluster } from './drafter.js';
import { collectAllSignals, createDefaultProviders, type SignalProvider } from './providers/index.js';
import { archiveEventReceipts } from './wayback.js';
import { hydrateCandidateTweets } from './x-hydrator.js';

const AUTOPILOT_SAFE_CATEGORIES = new Set<Category>(['sports', 'tech_ai', 'memes_viral']);

/**
 * Strict Autopilot Safety Gate (TECH_SPEC.md Section 4):
 * Auto-publishes ONLY when ALL gates pass:
 *  - sourceCount >= 2
 *  - hasPersonalAllegation === false
 *  - confidenceScore >= 0.85
 *  - verificationStatus === 'confirmed_news' OR category in ['sports', 'tech_ai', 'memes_viral']
 */
export function passesAutopilotSafetyGates(candidate: {
  sourceCount: number;
  hasPersonalAllegation: boolean;
  confidenceScore: number;
  verificationStatus: VerificationStatus;
  category: Category;
}): boolean {
  if (candidate.sourceCount < 2) return false;
  if (candidate.hasPersonalAllegation) return false;
  if (candidate.confidenceScore < 0.85) return false;
  return (
    candidate.verificationStatus === 'confirmed_news' ||
    AUTOPILOT_SAFE_CATEGORIES.has(candidate.category)
  );
}

export interface SweepResult {
  status: 'completed';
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
    for (const [idx, rec] of hydrated.entries()) {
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

  for (const [idx, rec] of hydrated.entries()) {
    await db.insert(receipts).values({
      eventId: ev.id,
      platform: rec.platform ?? 'x',
      externalPostId: rec.external_post_id ?? null,
      authorHandle: normalizeHandle(rec.author_handle) ?? rec.author_handle,
      authorName: rec.author_name,
      contentSnapshot: rec.content_snapshot,
      quotedHandle: normalizeHandle(rec.quoted_handle),
      quotedSnapshot: rec.quoted_snapshot ?? null,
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
    heatTier: ev.heatTier,
    verificationStatus: ev.verificationStatus,
    receiptCount: hydrated.length,
  });
  if (og) {
    await db.update(events).set({ ogImageR2Key: og.key }).where(eq(events.id, ev.id));
  }

  const edition = await buildDailyEditionPayload(editionDate);
  const edOg = await generateEditionOgCard({
    editionDate,
    storyCount: edition.story_count,
    mainCharacterName: edition.main_character?.entity.name ?? null,
    mainCharacterHandle: edition.main_character?.entity.x_handle ?? null,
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
  providers?: SignalProvider[];
  lookbackHours?: number;
}): Promise<SweepResult> {
  const editionDate = todayET();
  const since = new Date(Date.now() - (options?.lookbackHours ?? 4) * 60 * 60 * 1000);
  const providers = options?.providers ?? createDefaultProviders();

  console.log(`[pipeline:sweep] Starting Option B3 sweep for ${editionDate} (ET)...`);

  // 1. Collect raw signals in parallel
  const rawSignals = await collectAllSignals(providers, since);

  // 2. Load today's events & active story arcs from last 14 days for escalation/saga matching
  const fourteenDaysAgo = shiftDate(editionDate, -14);
  const [todayEvents, recentArcs, autopilotEnabled] = await Promise.all([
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
  ]);

  // 3. Cluster & draft with OpenRouter (or dev mock fallback)
  const draftedClusters = await clusterAndDraftSignals({
    editionDate,
    signals: rawSignals,
    todayEvents,
    activeStoryArcs: recentArcs,
  });

  // Deduplicate against already stored/dismissed cluster_hashes
  const hashes = draftedClusters.map((c) => c.clusterHash);
  const existingRows =
    hashes.length > 0
      ? await db
          .select({ clusterHash: ingestionCandidates.clusterHash })
          .from(ingestionCandidates)
          .where(inArray(ingestionCandidates.clusterHash, hashes))
      : [];
  const existingHashes = new Set(existingRows.map((r) => r.clusterHash));
  const novelClusters = draftedClusters.filter((c) => !existingHashes.has(c.clusterHash));

  // 4. Hydrate candidate tweet URLs strictly capped by MAX_X_READS_PER_SWEEP
  const allTweetUrls = novelClusters.flatMap((c) => c.draft.candidate_tweet_urls);
  const hydration = await hydrateCandidateTweets(allTweetUrls);

  // 5. Persist candidates & evaluate Autopilot safety gates
  let candidatesCreated = 0;
  let autoPublished = 0;

  for (const cluster of novelClusters) {
    const clusterReceipts = cluster.draft.candidate_tweet_urls
      .map((u) => hydration.byUrl.get(u))
      .filter((r): r is HydratedReceiptDraft => Boolean(r));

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
        llmDraft: cluster.draft,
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
        hasPersonalAllegation: cluster.hasPersonalAllegation,
        confidenceScore: cluster.confidenceScore,
        verificationStatus: cluster.draft.verification_status,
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

  const note = `Collected ${rawSignals.length} raw signal(s), created ${candidatesCreated} new triage candidate(s), hydrated ${hydration.byUrl.size} receipt(s) (X API reads=${hydration.readsUsed}${hydration.mocked ? ', mock' : ''}), auto-published=${autoPublished}.`;
  console.log(`[pipeline:sweep] ${note}`);

  return {
    status: 'completed',
    swept_at: sweptAt,
    signals_collected: rawSignals.length,
    candidates_created: candidatesCreated,
    x_reads_used: hydration.readsUsed,
    auto_published: autoPublished,
    note,
  };
}
