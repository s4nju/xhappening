import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { config } from '../config.js';
import { db } from '../db/index.js';
import {
  appSettings,
  editorialRuns,
  events,
  ingestionCandidates,
  pipelineSweeps,
  receipts,
  storyArcs,
  type HydratedReceiptDraft,
  type LlmCandidateDraft,
} from '../db/schema.js';
import type { Category } from '../lib/slug.js';
import { shiftDate, todayET } from '../lib/time.js';
import { initialSignals } from './publish-advice.js';
import {
  CandidateConflictError,
  CandidateNotFoundError,
  publishCandidateTransaction,
} from '../services/candidate-publisher.js';
import { getAutopilotSetting } from '../services/queries.js';
import { clusterAndDraftSignals, type DraftedCluster } from './drafter.js';
import {
  passesEditorialAutopilotLocks,
  pruneOldEditorialDossiers,
  runEditorialDeskBatch,
  runStoryDesk,
} from './editorial/desk-runner.js';
import { editorialConfig, isEligibleAttachedReceipt } from './editorial/editorial-config.js';
import { wrapReceiptAsEnriched } from './editorial/enrichment-utils.js';
import { createLiveEditorialToolProvider } from './editorial/live-tools.js';
import {
  triageAndClusterSignals,
  type ExistingPendingCandidateInfo,
} from './editorial/triage-clusterer.js';
import type { EnrichedTweetEvidence, StorySeed } from './editorial/types.js';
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
  renewPipelineLease,
} from './state.js';
import { hydrateTweetsWaterfall } from './x-hydrator.js';

const AUTOPILOT_SAFE_CATEGORIES = new Set<Category>(['sports', 'tech_ai', 'memes_viral']);

/**
 * Legacy Autopilot Safety Gate (used only in EDITORIAL_PIPELINE_MODE='legacy').
 * Agentic mode uses the stricter 8-Lock `passesEditorialAutopilotLocks()` gate.
 */
export function passesAutopilotSafetyGates(candidate: {
  sourceCount: number;
  signalProviders?: Array<
    'twitterapi_io' | 'socialdata' | 'grok_x_search' | 'reddit' | 'google_trends' | 'rss'
  >;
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

  if (params.suggestedAction === 'append_update') {
    return { duplicate: false };
  }

  if (params.tweetIds.length > 0) {
    const overlapCount = params.tweetIds.filter((id) => params.existingTweetIds.has(id)).length;
    if (overlapCount / params.tweetIds.length >= 0.5) {
      return { duplicate: true, reason: 'tweet_id_overlap' };
    }
  }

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
  sweep_id?: string;
  status: 'completed' | 'skipped_locked' | 'running';
  mode: SweepMode;
  swept_at: string;
  signals_collected: number;
  candidates_created: number;
  x_reads_used: number;
  auto_published: number;
  note: string;
}

// ============================================================================
// Active Sweep Registry & Railway SIGTERM / Startup Reconciliation
// ============================================================================
interface ActiveSweepHandle {
  sweepId: string;
  controller: AbortController;
  lockKey: string;
  lockOwnerId: string;
  donePromise: Promise<void>;
}

const activeSweeps = new Map<string, ActiveSweepHandle>();

export async function reconcileStaleSweepsOnStartup(): Promise<void> {
  try {
    const staleCutoff = new Date(
      Date.now() - editorialConfig.limits.staleSweepThresholdSeconds * 1000,
    );
    await db
      .update(pipelineSweeps)
      .set({
        status: 'failed',
        errorMessage: 'Interrupted by process restart (stale heartbeat)',
        completedAt: new Date(),
      })
      .where(and(eq(pipelineSweeps.status, 'running'), lt(pipelineSweeps.heartbeatAt, staleCutoff)));

    await db
      .update(editorialRuns)
      .set({
        status: 'failed',
        errorMessage: 'Interrupted by process restart',
        completedAt: new Date(),
      })
      .where(and(eq(editorialRuns.status, 'running'), lt(editorialRuns.createdAt, staleCutoff)));
  } catch (err) {
    console.warn('[pipeline:startup] Stale sweep reconciliation warning:', err);
  }
}

export async function abortActiveSweepsAndCleanup(options?: { timeoutMs?: number }): Promise<void> {
  if (activeSweeps.size === 0) return;
  const timeoutMs = options?.timeoutMs ?? 5_000;
  console.log(`[pipeline:shutdown] Aborting ${activeSweeps.size} active sweep(s)...`);

  const handles = Array.from(activeSweeps.values());
  for (const h of handles) {
    h.controller.abort(new Error('Process received SIGTERM/SIGINT'));
  }

  // Wait up to timeoutMs for graceful cleanup, then force-release locks & mark interrupted
  await Promise.race([
    Promise.allSettled(handles.map((h) => h.donePromise)),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);

  for (const h of handles) {
    await db
      .update(pipelineSweeps)
      .set({
        status: 'interrupted',
        errorMessage: 'Aborted cleanly on process SIGTERM/SIGINT',
        completedAt: new Date(),
      })
      .where(and(eq(pipelineSweeps.id, h.sweepId), eq(pipelineSweeps.status, 'running')))
      .catch(() => undefined);

    await releasePipelineLease(h.lockKey, h.lockOwnerId).catch(() => undefined);
  }
}

async function countTodayAutoPublishedEvents(editionDate: string): Promise<number> {
  const res = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(events)
    .where(and(eq(events.editionDate, editionDate), eq(events.isAutopilot, true)));
  return res[0]?.count ?? 0;
}

async function validatePreFlightGrok(mode: SweepMode, editionDate: string, manualGrokTrigger?: boolean) {
  if (mode !== 'grok_audit') return;
  if (!config.xaiApiKey) {
    throw new PipelineConfigError(
      'XAI_API_KEY is not configured — Grok Blind-Spot Audit is disabled.',
    );
  }
  const budget = await canSpendProviderBudget('grok_x_search', { usageDate: editionDate });
  if (!budget.allowed) {
    throw new PipelineBudgetCapError('grok_x_search', budget.spentUsd, budget.capUsd);
  }
  if (manualGrokTrigger) {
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

/**
 * Starts an async ingestion sweep (returns immediately with sweep_id for 202 Accepted)
 * while running pre-flight Grok config/cooldown/cap checks synchronously.
 */
export async function startAsyncIngestionSweep(options?: {
  mode?: SweepMode;
  manualGrokTrigger?: boolean;
  triggerSource?: 'cron' | 'manual_admin';
}): Promise<{ sweep_id: string; status: 'running' | 'skipped_locked'; mode: SweepMode; started_at: string }> {
  const mode: SweepMode = options?.mode ?? 'fast';
  const editionDate = todayET();
  await validatePreFlightGrok(mode, editionDate, options?.manualGrokTrigger);

  const [sweepRow] = await db
    .insert(pipelineSweeps)
    .values({
      mode,
      pipelineEngine: editorialConfig.mode,
      triggerSource: options?.triggerSource ?? 'manual_admin',
      editionDate,
      status: 'running',
      currentStage: 'queued',
    })
    .returning();

  const sweepId = sweepRow!.id;
  void runIngestionSweep({
    mode,
    manualGrokTrigger: options?.manualGrokTrigger,
    existingSweepId: sweepId,
    triggerSource: options?.triggerSource ?? 'manual_admin',
  }).catch((err) => {
    console.error(`[pipeline:async-sweep:${sweepId}] Fatal sweep error:`, err);
  });

  return {
    sweep_id: sweepId,
    status: 'running',
    mode,
    started_at: sweepRow!.startedAt.toISOString(),
  };
}

export async function runIngestionSweep(options?: {
  mode?: SweepMode;
  providers?: SignalProvider[];
  lookbackHours?: number;
  manualGrokTrigger?: boolean;
  existingSweepId?: string;
  triggerSource?: 'cron' | 'manual_admin';
}): Promise<SweepResult> {
  const mode: SweepMode = options?.mode ?? 'fast';
  const editionDate = todayET();

  await validatePreFlightGrok(mode, editionDate, options?.manualGrokTrigger);

  let sweepId = options?.existingSweepId;
  if (!sweepId) {
    const [createdSweep] = await db
      .insert(pipelineSweeps)
      .values({
        mode,
        pipelineEngine: editorialConfig.mode,
        triggerSource: options?.triggerSource ?? 'cron',
        editionDate,
        status: 'running',
        currentStage: 'acquire_lease',
      })
      .returning({ id: pipelineSweeps.id });
    sweepId = createdSweep!.id;
  }

  // Acquire distributed TTL lease lock (600s with 45s heartbeat + fencing abort)
  const lease = await acquirePipelineLease(
    'ingestion_sweep',
    editorialConfig.limits.sweepLeaseTtlSeconds,
  );
  if (!lease.acquired) {
    const nowIso = new Date().toISOString();
    console.warn(`[pipeline:sweep] Another sweep holds the lease lock; skipping (${mode}).`);
    await db
      .update(pipelineSweeps)
      .set({
        status: 'skipped_locked',
        currentStage: 'skipped_locked',
        errorMessage: 'Another ingestion sweep is currently in progress.',
        completedAt: new Date(),
      })
      .where(eq(pipelineSweeps.id, sweepId));

    return {
      sweep_id: sweepId,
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

  const sweepController = new AbortController();
  let resolveDone!: () => void;
  const donePromise = new Promise<void>((r) => {
    resolveDone = r;
  });

  activeSweeps.set(sweepId, {
    sweepId,
    controller: sweepController,
    lockKey: 'ingestion_sweep',
    lockOwnerId: lease.ownerId,
    donePromise,
  });

  // Periodic 45s lease heartbeat + fencing abort if lock was lost
  const heartbeatInterval = setInterval(() => {
    void (async () => {
      try {
        const renewed = await renewPipelineLease(
          'ingestion_sweep',
          lease.ownerId,
          editorialConfig.limits.sweepLeaseTtlSeconds,
        );
        if (!renewed) {
          console.error('[pipeline:sweep] Lease renewal returned false — triggering fencing abort!');
          sweepController.abort(new Error('Distributed lease lost (fencing abort)'));
          return;
        }
        await db
          .update(pipelineSweeps)
          .set({ heartbeatAt: new Date() })
          .where(eq(pipelineSweeps.id, sweepId!));
      } catch (err) {
        console.warn('[pipeline:sweep] Heartbeat error:', err);
      }
    })();
  }, editorialConfig.limits.sweepHeartbeatMs);

  const updateSweepStage = async (
    stage: string,
    patch?: Partial<typeof pipelineSweeps.$inferInsert>,
  ) => {
    await db
      .update(pipelineSweeps)
      .set({ currentStage: stage, heartbeatAt: new Date(), ...patch })
      .where(eq(pipelineSweeps.id, sweepId!));
  };

  try {
    const defaultLookback = mode === 'grok_audit' ? 12 : 3;
    const since = new Date(
      Date.now() - (options?.lookbackHours ?? defaultLookback) * 60 * 60 * 1000,
    );
    const providers = options?.providers ?? createDefaultProviders(mode);

    console.log(
      `[pipeline:sweep] Starting sweep ${sweepId} (mode=${mode}, engine=${editorialConfig.mode}) for ${editionDate} (ET)...`,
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
            id: ingestionCandidates.id,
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
    const pendingCandidatesInfo: ExistingPendingCandidateInfo[] = [];

    for (const row of todayEventReceiptRows) {
      if (row.externalPostId) existingTweetIds.add(row.externalPostId);
      const parsed = parseTweetUrl(row.sourceUrl);
      if (parsed?.id) existingTweetIds.add(parsed.id);
    }

    for (const c of todayCandidates) {
      const draft = c.llmDraft as LlmCandidateDraft | null;
      const candTweetIds = new Set<string>();
      if (draft?.headline) {
        existingHeadlines.push(draft.headline);
        todayExistingCandidates.push({ headline: draft.headline, status: c.triageStatus });
      }
      for (const u of draft?.candidate_tweet_urls ?? []) {
        const parsed = parseTweetUrl(u);
        if (parsed?.id) {
          existingTweetIds.add(parsed.id);
          candTweetIds.add(parsed.id);
        }
      }
      for (const r of (c.hydratedReceipts ?? []) as HydratedReceiptDraft[]) {
        if (r.external_post_id) {
          existingTweetIds.add(r.external_post_id);
          candTweetIds.add(r.external_post_id);
        }
      }
      if (c.triageStatus === 'pending') {
        pendingCandidatesInfo.push({
          id: c.id,
          clusterHash: c.clusterHash,
          headline: draft?.headline ?? '',
          tweetIds: candTweetIds,
        });
      }
    }

    // 2. Collect raw signals (Stage 0)
    await updateSweepStage('collect');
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

    // Build Tier-0 pre-hydrated receipt & enriched tweet maps ($0 extra hydration cost)
    const preHydratedById = new Map<string, HydratedReceiptDraft>();
    const preEnrichedById = new Map<string, EnrichedTweetEvidence>();
    for (const sig of rawSignals) {
      for (const en of sig.preEnrichedTweets ?? []) {
        const id = en.receipt.external_post_id ?? parseTweetUrl(en.receipt.source_url)?.id;
        if (id && !preEnrichedById.has(id)) {
          preEnrichedById.set(id, en);
        }
      }
      for (const rec of sig.preHydratedReceipts ?? []) {
        const id = rec.external_post_id ?? parseTweetUrl(rec.source_url)?.id;
        if (id && !preHydratedById.has(id)) {
          preHydratedById.set(id, { ...rec, external_post_id: id });
          if (!preEnrichedById.has(id)) {
            preEnrichedById.set(id, wrapReceiptAsEnriched({ ...rec, external_post_id: id }));
          }
        }
      }
    }

    await updateSweepStage('triage', { signalsCollected: rawSignals.length });

    let candidatesCreated = 0;
    let autoPublished = 0;
    let xReadsUsed = 0;
    let clustersSelected = 0;
    let totalEditorialCostUsd = 0;
    let note = '';

    // =========================================================================
    // ENGINE BRANCH A: LEGACY (or LEGACY-FIRST phase of SHADOW mode)
    // =========================================================================
    if (editorialConfig.mode === 'legacy' || editorialConfig.mode === 'shadow') {
      const draftedClusters: DraftedCluster[] = await clusterAndDraftSignals({
        editionDate,
        signals: rawSignals,
        todayEvents,
        todayExistingCandidates,
        activeStoryArcs: recentArcs,
      });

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
        if (dedup.duplicate) continue;

        novelClusters.push(cluster);
        existingHashes.add(cluster.clusterHash);
        existingHeadlines.push(cluster.draft.headline);
        for (const tid of clusterTweetIds) existingTweetIds.add(tid);
      }

      const allTweetUrls = novelClusters.flatMap((c) => c.draft.candidate_tweet_urls);
      const hydration = await hydrateTweetsWaterfall(allTweetUrls, {
        preHydratedById,
        allowOfficialX: false,
        usageDate: editionDate,
      });
      xReadsUsed = hydration.officialXReadsUsed;
      clustersSelected = novelClusters.length;

      for (const cluster of novelClusters) {
        const seenIds = new Set<string>();
        const clusterReceipts: HydratedReceiptDraft[] = [];
        for (const u of cluster.draft.candidate_tweet_urls) {
          const parsed = parseTweetUrl(u);
          if (!parsed?.id || seenIds.has(parsed.id)) continue;
          seenIds.add(parsed.id);
          const rec = hydration.byId.get(parsed.id);
          if (rec && isEligibleAttachedReceipt(rec)) clusterReceipts.push(rec);
        }

        const [created] = await db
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
              candidate_tweet_urls: clusterReceipts.map((r) => r.source_url),
              missing_receipts: clusterReceipts.length === 0,
            },
            hydratedReceipts: clusterReceipts,
            hasPersonalAllegation: cluster.hasPersonalAllegation,
            confidenceScore: cluster.confidenceScore,
            triageStatus: 'pending',
          })
          .onConflictDoNothing({ target: ingestionCandidates.clusterHash })
          .returning({ id: ingestionCandidates.id });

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
          try {
            await publishCandidateTransaction({ candidateId: created.id, mode: 'autopilot' });
            autoPublished += 1;
          } catch (err) {
            console.warn('[pipeline:legacy:autopilot] Publish skipped:', err);
          }
        }
      }

      // SHADOW MODE: Legacy has already committed safely; now run Agentic in isolated shadow mode
      if (editorialConfig.mode === 'shadow' && !sweepController.signal.aborted) {
        try {
          await updateSweepStage('shadow_agentic');
          const tools = createLiveEditorialToolProvider();
          const triage = await triageAndClusterSignals({
            editionDate,
            signals: rawSignals,
            existingHashes: new Set(),
            existingTweetIds: new Set(),
            existingHeadlines: [],
            pendingCandidates: [],
            todayExistingCandidates,
            abortSignal: sweepController.signal,
          });
          if (triage.usage) totalEditorialCostUsd += triage.usage.costUsd;

          const shadowRuns = await runEditorialDeskBatch({
            seeds: triage.seeds,
            sweepId,
            isShadow: true,
            editionDate,
            preHydratedById: preEnrichedById,
            tools,
            abortSignal: sweepController.signal,
          });
          for (const sr of shadowRuns) totalEditorialCostUsd += sr.estimatedCostUsd;
        } catch (err) {
          console.warn('[pipeline:shadow] Non-fatal shadow run error (legacy unaffected):', err);
        }
      }

      note = `Mode=${mode} (${editorialConfig.mode}): collected ${rawSignals.length} signal(s), created ${candidatesCreated} candidate(s), auto-published=${autoPublished}.`;
    } else {
      // =======================================================================
      // ENGINE BRANCH B: AUTONOMOUS EDITORIAL NEWSROOM (AGENTIC MODE)
      // =======================================================================
      const tools = createLiveEditorialToolProvider();
      const triage = await triageAndClusterSignals({
        editionDate,
        signals: rawSignals,
        existingHashes,
        existingTweetIds,
        existingHeadlines,
        pendingCandidates: pendingCandidatesInfo,
        todayExistingCandidates,
        abortSignal: sweepController.signal,
      });
      if (triage.usage) totalEditorialCostUsd += triage.usage.costUsd;

      clustersSelected = triage.seeds.length;
      await updateSweepStage('editorial_desk', { clustersSelected });

      const deskResults = await runEditorialDeskBatch({
        seeds: triage.seeds,
        sweepId,
        isShadow: false,
        editionDate,
        preHydratedById: preEnrichedById,
        tools,
        abortSignal: sweepController.signal,
      });

      await updateSweepStage('finalize');
      let todayAutoPublishedCount = await countTodayAutoPublishedEvents(editionDate);

      for (const res of deskResults) {
        totalEditorialCostUsd += res.estimatedCostUsd;
        if (res.status === 'discarded' || res.status === 'failed') continue;

        const forecast = triage.seeds.find(seed => seed.clusterHash === res.clusterHash)?.forecast;
        const publishSignals = initialSignals(res.hydratedReceipts, forecast);
        let persistedCandidateId: string | null = null;

        // Atomic In-Place Pending-Candidate Refresh when superseding an existing pending card
        if (res.pendingRefreshCandidateId) {
          const candLock = await acquirePipelineLease(
            `redraft:${res.pendingRefreshCandidateId}`,
            180,
          );
          if (candLock.acquired) {
            try {
              const updated = await db
                .update(ingestionCandidates)
                .set({
                  signalSources: res.signalSources,
                  sourceCount: res.sourceCount,
                  suggestedAction: res.suggestedAction,
                  matchedEventId: res.matchedEventId,
                  matchedStoryArcId: res.matchedStoryArcId,
                  llmDraft: res.draft,
                  hydratedReceipts: res.hydratedReceipts,
                  hasPersonalAllegation: res.hasPersonalAllegation,
                  confidenceScore: Number((res.editorScore / 100).toFixed(3)),
                  editorialRunId: res.editorialRunId,
                  publishSignals,
                  editorScore: res.editorScore,
                  qualityTier: res.qualityTier,
                  continuityProposal: res.continuityProposal,
                  verificationReport: res.verificationReport,
                })
                .where(
                  and(
                    eq(ingestionCandidates.id, res.pendingRefreshCandidateId),
                    eq(ingestionCandidates.triageStatus, 'pending'),
                  ),
                )
                .returning({ id: ingestionCandidates.id });

              if (updated[0]) {
                persistedCandidateId = updated[0].id;
                await db
                  .update(editorialRuns)
                  .set({ candidateId: persistedCandidateId })
                  .where(eq(editorialRuns.id, res.editorialRunId));
              }
            } finally {
              await releasePipelineLease(`redraft:${res.pendingRefreshCandidateId}`, candLock.ownerId);
            }
          }
        } else {
          const [created] = await db
            .insert(ingestionCandidates)
            .values({
              clusterHash: res.clusterHash,
              editionDate,
              signalSources: res.signalSources,
              sourceCount: res.sourceCount,
              suggestedAction: res.suggestedAction,
              matchedEventId: res.matchedEventId,
              matchedStoryArcId: res.matchedStoryArcId,
              llmDraft: res.draft,
              hydratedReceipts: res.hydratedReceipts,
              hasPersonalAllegation: res.hasPersonalAllegation,
              confidenceScore: Number((res.editorScore / 100).toFixed(3)),
              editorialRunId: res.editorialRunId,
              publishSignals,
              editorScore: res.editorScore,
              qualityTier: res.qualityTier,
              continuityProposal: res.continuityProposal,
              verificationReport: res.verificationReport,
              triageStatus: 'pending',
            })
            .onConflictDoNothing({ target: ingestionCandidates.clusterHash })
            .returning({ id: ingestionCandidates.id });

          if (created) {
            persistedCandidateId = created.id;
            candidatesCreated += 1;
            await db
              .update(editorialRuns)
              .set({ candidateId: persistedCandidateId })
              .where(eq(editorialRuns.id, res.editorialRunId));
          }
        }

        if (!persistedCandidateId) continue;

        // Evaluate 8-Lock Autopilot Safety Gate
        const gate = passesEditorialAutopilotLocks({
          autopilotEnabled,
          autoPublishedThisSweep: autoPublished,
          todayAutoPublishedCount,
          deskResult: res,
        });

        if (gate.allowed) {
          try {
            const wantCreateArc =
              res.continuityProposal.action === 'promote_prior_events_to_new_arc' &&
              res.continuityProposal.continuity_confidence >=
                editorialConfig.rubric.autopilotMinContinuityConfidence;

            await publishCandidateTransaction({
              candidateId: persistedCandidateId,
              mode: 'autopilot',
              createNewStoryArc: wantCreateArc,
              backlinkPriorEventIds: res.continuityProposal.related_prior_event_ids,
              relatedEventIds: res.continuityProposal.related_event_ids,
              updateArcSummary: res.continuityProposal.action === 'continue_existing_arc',
            });
            autoPublished += 1;
            todayAutoPublishedCount += 1;
          } catch (err) {
            console.warn('[pipeline:agentic:autopilot] Auto-publish skipped:', err);
          }
        }
      }

      const avgScore =
        deskResults.length > 0
          ? (
              deskResults.reduce((acc, r) => acc + r.editorScore, 0) / deskResults.length
            ).toFixed(1)
          : 'n/a';
      note = `Mode=${mode} (agentic/${editorialConfig.profile}): collected ${rawSignals.length} signal(s), evaluated ${deskResults.length} story desk(s) (avg Chief Editor score=${avgScore}/100), created ${candidatesCreated} candidate(s), auto-published=${autoPublished}, est_cost=$${totalEditorialCostUsd.toFixed(4)}.`;
    }

    const sweptAt = new Date().toISOString();
    await db
      .insert(appSettings)
      .values({ key: 'last_sweep_at', value: { timestamp: sweptAt } })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value: { timestamp: sweptAt }, updatedAt: new Date() },
      });

    await db
      .update(pipelineSweeps)
      .set({
        status: sweepController.signal.aborted ? 'interrupted' : 'completed',
        currentStage: 'completed',
        signalsCollected: rawSignals.length,
        clustersSelected,
        candidatesCreated,
        autoPublished,
        xReadsUsed,
        estimatedCostUsd: totalEditorialCostUsd,
        resultSummary: { note, swept_at: sweptAt },
        completedAt: new Date(),
      })
      .where(eq(pipelineSweeps.id, sweepId));

    // Opportunistic non-blocking 30-day dossier retention cleanup
    void pruneOldEditorialDossiers().catch(() => undefined);

    console.log(`[pipeline:sweep] ${note}`);
    return {
      sweep_id: sweepId,
      status: 'completed',
      mode,
      swept_at: sweptAt,
      signals_collected: rawSignals.length,
      candidates_created: candidatesCreated,
      x_reads_used: xReadsUsed,
      auto_published: autoPublished,
      note,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await db
      .update(pipelineSweeps)
      .set({
        status: sweepController.signal.aborted ? 'interrupted' : 'failed',
        errorMessage: errMsg.slice(0, 500),
        completedAt: new Date(),
      })
      .where(eq(pipelineSweeps.id, sweepId))
      .catch(() => undefined);
    throw err;
  } finally {
    clearInterval(heartbeatInterval);
    activeSweeps.delete(sweepId);
    await releasePipelineLease('ingestion_sweep', lease.ownerId);
    resolveDone();
  }
}

/**
 * Human-steered single-candidate re-investigation & redraft (`POST /admin/candidates/:id/redraft`).
 * Acquires per-candidate lock + atomic CAS (`triage_status === 'pending'`), inserts an
 * `editorial_runs` row with `sweep_id = null, trigger_kind = 'manual_redraft'`.
 */
export async function redraftSingleCandidate(params: {
  candidateId: string;
  steerInstruction: string;
  forceReinvestigate?: boolean;
}) {
  const lockKey = `redraft:${params.candidateId}`;
  const lock = await acquirePipelineLease(lockKey, 180);
  if (!lock.acquired) {
    throw new CandidateConflictError('This candidate is already being redrafted.');
  }

  try {
    const existing = await db.query.ingestionCandidates.findFirst({
      where: eq(ingestionCandidates.id, params.candidateId),
    });
    if (!existing) {
      throw new CandidateNotFoundError('Candidate not found');
    }
    if (existing.triageStatus !== 'pending') {
      throw new CandidateConflictError(
        `Only pending candidates can be redrafted (current status: ${existing.triageStatus}).`,
      );
    }

    const oldDraft = existing.llmDraft as LlmCandidateDraft;
    const oldReceipts = (existing.hydratedReceipts ?? []) as HydratedReceiptDraft[];
    const preEnriched = new Map<string, EnrichedTweetEvidence>();
    for (const r of oldReceipts) {
      const id = r.external_post_id ?? parseTweetUrl(r.source_url)?.id;
      if (id) preEnriched.set(id, wrapReceiptAsEnriched(r));
    }

    const seed: StorySeed = {
      clusterHash: existing.clusterHash,
      workingHeadline: oldDraft.headline,
      category: oldDraft.category,
      newsworthinessScore: existing.confidenceScore,
      signalIndices: [0],
      signalSources: existing.signalSources ?? [],
      sourceCount: existing.sourceCount,
      primaryEntities: (oldDraft.entities ?? []).map((e) => ({
        name: e.name,
        xHandle: e.x_handle ?? null,
      })),
      seedTweetUrls: Array.from(
        new Set([
          ...(oldDraft.candidate_tweet_urls ?? []),
          ...oldReceipts.map((r) => r.source_url),
        ]),
      ),
      seedArticleUrls: (existing.signalSources ?? [])
        .map((s) => s.url)
        .filter((u) => /^https?:\/\//i.test(u) && !u.includes('x.com/') && !u.includes('twitter.com/')),
    };

    const tools = createLiveEditorialToolProvider();
    const deskRes = await runStoryDesk({
      seed,
      sweepId: null,
      triggerKind: 'manual_redraft',
      isShadow: false,
      editionDate: existing.editionDate || todayET(),
      preHydratedById: preEnriched,
      tools,
      steerInstruction: params.steerInstruction,
    });

    // Rewriting text must not erase measured growth or start another paid watch on the same posts.
    const previous = existing.publishSignals;
    const fresh = initialSignals(deskRes.hydratedReceipts, previous?.forecast);
    const ids = (signals: typeof fresh) => Object.keys(signals.observations[0]!.engagement).sort().join(',');
    const publishSignals = previous && previous.stopped !== 'edited' && ids(previous) === ids(fresh)
      ? previous
      : fresh;
    const [updated] = await db
      .update(ingestionCandidates)
      .set({
        suggestedAction: deskRes.suggestedAction,
        matchedEventId: deskRes.matchedEventId,
        matchedStoryArcId: deskRes.matchedStoryArcId,
        llmDraft: deskRes.draft,
        hydratedReceipts: deskRes.hydratedReceipts,
        hasPersonalAllegation: deskRes.hasPersonalAllegation,
        confidenceScore: Number((deskRes.editorScore / 100).toFixed(3)),
        editorialRunId: deskRes.editorialRunId,
        publishSignals,
        editorScore: deskRes.editorScore,
        qualityTier: deskRes.qualityTier,
        continuityProposal: deskRes.continuityProposal,
        verificationReport: deskRes.verificationReport,
      })
      .where(
        and(
          eq(ingestionCandidates.id, params.candidateId),
          eq(ingestionCandidates.triageStatus, 'pending'),
        ),
      )
      .returning();

    if (!updated) {
      throw new CandidateConflictError('Candidate status changed before redraft completed.');
    }

    await db
      .update(editorialRuns)
      .set({ candidateId: updated.id })
      .where(eq(editorialRuns.id, deskRes.editorialRunId));

    return { candidate: updated, deskResult: deskRes };
  } finally {
    await releasePipelineLease(lockKey, lock.ownerId);
  }
}
