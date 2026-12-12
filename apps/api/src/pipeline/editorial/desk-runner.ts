import crypto from 'node:crypto';
import { eq, lt, sql } from 'drizzle-orm';
import pLimit from 'p-limit';
import { db } from '../../db/index.js';
import {
  editorialRuns,
  type ContinuityProposal,
  type HydratedReceiptDraft,
  type LlmCandidateDraft,
  type VerificationReport,
} from '../../db/schema.js';
import type { Category } from '../../lib/slug.js';
import { providerToPlatformFamily } from '../providers/types.js';
import { runChiefEditorReview, runCombinedVerifyAndEdit } from './chief-editor.js';
import { inferHistoricalContinuity } from './continuity-agent.js';
import {
  buildCompactDossierSummaryForDb,
  createEmptyDossier,
  hydrateAndExpandPrimaryEvidence,
} from './dossier-compiler.js';
import { editorialConfig, getModelFamily } from './editorial-config.js';
import { runCrossModelFactCheck, runDeterministicAudit } from './fact-checker.js';
import {
  postSearchQuery,
  runInvestigativeEnrichment,
  runTargetedMicroResearch,
} from './investigator-agent.js';
import { isBudgetDowngraded, type LlmCallUsage } from './llm-client.js';
import {
  assessEvidence,
  attemptRank,
  evidenceCount,
  editorialRepairs,
  isUsablePost,
  MIN_PLATFORM_RELEVANCE,
  needsTierOne,
  outranks,
} from './readiness.js';
import { draftStoryBrief } from './reporter-agent.js';
import type {
  ChiefEditorOutput,
  DeskRunResult,
  EditorialDraftOutput,
  EditorialToolProvider,
  EnrichedTweetEvidence,
  EvidenceDossier,
  FactCheckOutput,
  PriorRevisionNote,
  StorySeed,
} from './types.js';

/**
 * Use unified Verify+Edit pass when configured, budget-downgraded, OR when
 * Verifier and Editor share the same model family (avoids split-pass drift
 * and halves review latency/cost unless EDITORIAL_COMBINED_VERIFY_EDIT=false
 * is explicitly set).
 */
export function shouldUseCombinedVerifyAndEdit(opts?: {
  downgraded?: boolean;
  verifierModel?: string;
  editorModel?: string;
  explicitEnv?: string | undefined;
}): boolean {
  if (opts?.downgraded) return true;
  const explicit =
    opts && 'explicitEnv' in opts ? opts.explicitEnv : process.env.EDITORIAL_COMBINED_VERIFY_EDIT;
  if (explicit === 'true') return true;
  if (explicit === 'false') return false;
  if (editorialConfig.combinedVerifyAndEdit) return true;
  const verifier = opts?.verifierModel ?? editorialConfig.models.verifier.model;
  const editor = opts?.editorModel ?? editorialConfig.models.editor.model;
  return getModelFamily(verifier) === getModelFamily(editor);
}

const CORE_AUTOPILOT_CATEGORIES = new Set<Category>(['sports', 'tech_ai', 'memes_viral']);
const TIER1_CONFIRMED_AUTOPILOT_CATEGORIES = new Set<Category>([
  'news_politics',
  'business_crypto',
  'pop_culture',
]);

/**
 * 8-Lock Autopilot Safety Gate (Defense-in-Depth):
 *  1. Autopilot enabled + sweep/daily blast-radius volume caps not reached
 *  2. New articles: editorScore >= 90 AND status === 'passed' AND lowest rubric dimension >= 75%.
 *     Same-day updates (append_update): editorScore >= 80 AND not discarded/failed.
 *  3. Zero critical fact failures, zero unsupported claims, NOT a parody/satire catalyst
 *  4. At least 1 hydrated primary receipt
 *  5. At least 2 independent platform families (or Tier-1/2 news corroboration + X)
 *  6. hasPersonalAllegation === false (Writer OR Verifier OR Layer 4A deterministic backstop)
 *     AND defamationRiskLevel in ('none', 'low')
 *  7. Core beat (sports, tech_ai, memes_viral) OR
 *     (news_politics / business_crypto / pop_culture AND confirmed_news AND >=1 Tier-1 source AND defamationRiskLevel === 'none').
 *     creators_drama is ALWAYS human-gated.
 *  8. No automatic standalone-to-arc promotion unless continuity_confidence >= 0.90.
 */
export function passesEditorialAutopilotLocks(params: {
  autopilotEnabled: boolean;
  autoPublishedThisSweep: number;
  todayAutoPublishedCount: number;
  deskResult: DeskRunResult;
}): { allowed: boolean; blockedReason: string | null } {
  if (!params.autopilotEnabled) return { allowed: false, blockedReason: 'autopilot_disabled' };

  if (params.autoPublishedThisSweep >= editorialConfig.rubric.maxAutopilotPerSweep) {
    return { allowed: false, blockedReason: 'sweep_autopilot_cap_reached' };
  }
  if (params.todayAutoPublishedCount >= editorialConfig.rubric.maxAutopilotPerDay) {
    return { allowed: false, blockedReason: 'daily_autopilot_cap_reached' };
  }

  const r = params.deskResult;
  const vr = r.verificationReport;
  const isUpdate = r.suggestedAction === 'append_update' && Boolean(r.matchedEventId);
  const minScore = isUpdate
    ? editorialConfig.rubric.autopilotUpdateMinScore
    : editorialConfig.rubric.autopilotMinScore;

  if (
    r.status === 'discarded' ||
    r.status === 'failed' ||
    (!isUpdate && r.status !== 'passed') ||
    r.editorScore < minScore
  ) {
    return { allowed: false, blockedReason: `editor_score_below_${minScore}` };
  }

  // Check every rubric dimension meets >= 75% for new articles
  if (!isUpdate) {
    const w = editorialConfig.rubric.weights;
    for (const [dim, maxPts] of Object.entries(w)) {
      const earned = vr.rubric_breakdown[dim] ?? 0;
      if (earned / maxPts < editorialConfig.rubric.autopilotMinDimensionRatio) {
        return { allowed: false, blockedReason: `rubric_dimension_low:${dim}` };
      }
    }
  }

  if (
    vr.claims?.some((c) => c.verdict === 'PARTIALLY_SUPPORTED') ||
    vr.critical_failures > 0 ||
    vr.unsupported_claims > 0 ||
    vr.contradicted_claims > 0
  ) {
    return { allowed: false, blockedReason: 'fact_check_not_clean' };
  }
  if (vr.parody_or_satire_catalyst) {
    return { allowed: false, blockedReason: 'parody_or_satire_catalyst' };
  }
  if (!isUpdate && r.hydratedReceipts.length < 1) {
    return { allowed: false, blockedReason: 'no_hydrated_receipts' };
  }

  // Platform family diversity (counting Tier-1/2 web corroboration as news/rss family)
  const families = new Set(r.signalSources.map((s) => providerToPlatformFamily(s.provider)));
  if (vr.tier1_news_corroborated || vr.tier2_news_corroborated) {
    families.add('rss');
  }
  if (families.size < 2) {
    return { allowed: false, blockedReason: 'insufficient_platform_family_diversity' };
  }

  if (r.hasPersonalAllegation || vr.defamation_backstop_triggered) {
    return { allowed: false, blockedReason: 'personal_allegation_flagged' };
  }
  if (vr.defamation_risk_level === 'medium' || vr.defamation_risk_level === 'high') {
    return { allowed: false, blockedReason: `defamation_risk_${vr.defamation_risk_level}` };
  }

  const cat = r.draft.category;
  if (cat === 'creators_drama') {
    return { allowed: false, blockedReason: 'creators_drama_always_human_gated' };
  }

  const isCoreBeat = CORE_AUTOPILOT_CATEGORIES.has(cat);
  const isConfirmedTier1Beat =
    TIER1_CONFIRMED_AUTOPILOT_CATEGORIES.has(cat) &&
    r.draft.verification_status === 'confirmed_news' &&
    vr.tier1_news_corroborated &&
    vr.defamation_risk_level === 'none';

  if (!isCoreBeat && !isConfirmedTier1Beat) {
    return { allowed: false, blockedReason: 'category_or_corroboration_lock' };
  }

  if (
    r.continuityProposal.action === 'promote_prior_events_to_new_arc' &&
    r.continuityProposal.continuity_confidence < editorialConfig.rubric.autopilotMinContinuityConfidence
  ) {
    return { allowed: false, blockedReason: 'arc_promotion_confidence_below_0.90' };
  }

  return { allowed: true, blockedReason: null };
}

export function curateReceiptsFromDossier(
  draft: EditorialDraftOutput,
  dossier: EvidenceDossier,
): HydratedReceiptDraft[] {
  const byId = new Map(dossier.tweets.map((t) => [t.id, t]));
  const chosen: Array<EnrichedTweetEvidence & { id: string }> = [];
  const seenPostIds = new Set<string>();

  for (const id of draft.selected_receipt_ids) {
    const item = byId.get(id);
    if (!item || !isUsablePost(item)) continue;
    const pid = item.receipt.external_post_id ?? item.receipt.source_url;
    if (seenPostIds.has(pid)) continue;
    seenPostIds.add(pid);
    chosen.push(item);
    if (chosen.length >= 6) break;
  }

  if (chosen.length === 0) {
    for (const item of dossier.tweets) {
      if (!isUsablePost(item)) continue;
      const pid = item.receipt.external_post_id ?? item.receipt.source_url;
      if (seenPostIds.has(pid)) continue;
      seenPostIds.add(pid);
      chosen.push(item);
      if (chosen.length >= 4) break;
    }
  }

  return chosen.map((t) => ({
    ...t.receipt,
    conversation_id: t.conversationId ?? t.receipt.conversation_id ?? null,
  }));
}

export async function runStoryDesk(params: {
  seed: StorySeed;
  sweepId: string | null;
  triggerKind: 'sweep' | 'manual_redraft' | 'pending_refresh';
  isShadow: boolean;
  editionDate: string;
  preHydratedById: Map<string, EnrichedTweetEvidence>;
  tools: EditorialToolProvider;
  steerInstruction?: string | null;
  persistAuditRow?: boolean;
  abortSignal?: AbortSignal;
}): Promise<DeskRunResult> {
  const {
    seed,
    sweepId,
    triggerKind,
    isShadow,
    editionDate,
    preHydratedById,
    tools,
    steerInstruction,
    persistAuditRow = true,
    abortSignal,
  } = params;

  const startedAt = Date.now();
  const clusterController = new AbortController();
  const clusterTimer = setTimeout(
    () =>
      clusterController.abort(
        new Error(
          `Cluster wall-clock deadline exceeded (${Math.round(editorialConfig.limits.clusterTimeoutMs / 1000)}s)`,
        ),
      ),
    editorialConfig.limits.clusterTimeoutMs,
  );
  const effectiveSignal = abortSignal
    ? AbortSignal.any([abortSignal, clusterController.signal])
    : clusterController.signal;

  const stageMetrics: Record<string, unknown> = {};
  const modelsUsed: Record<string, string> = {};
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let estimatedCostUsd = 0;

  const trackUsage = (stage: string, usage: LlmCallUsage | null) => {
    if (!usage) return;
    modelsUsed[stage] = usage.model;
    totalInputTokens += usage.inputTokens;
    totalOutputTokens += usage.outputTokens;
    estimatedCostUsd += usage.costUsd;
  };

  let editorialRunId: string = crypto.randomUUID();
  if (persistAuditRow) {
    const [insertedRun] = await db
      .insert(editorialRuns)
      .values({
        sweepId,
        triggerKind,
        editionDate,
        clusterHash: seed.clusterHash,
        isShadow,
        status: 'running',
        currentStage: 'hydrate',
      })
      .returning({ id: editorialRuns.id });
    if (insertedRun) editorialRunId = insertedRun.id;
  }

  const updateRunStage = async (stage: string, extra?: Partial<typeof editorialRuns.$inferInsert>) => {
    if (!persistAuditRow) return;
    await db
      .update(editorialRuns)
      .set({ currentStage: stage, stageMetrics, modelsUsed, ...extra })
      .where(eq(editorialRuns.id, editorialRunId));
  };

  const dossier = createEmptyDossier(seed, editionDate);
  const revisionHistory: Array<Record<string, unknown>> = [];

  try {
    // --- Stage 2A: Pre-draft Hydration, Thread Expansion & Conditional Vision OCR ---
    const t2a = Date.now();
    await hydrateAndExpandPrimaryEvidence({
      seed,
      dossier,
      preHydratedById,
      tools,
      editionDate,
    });
    stageMetrics.hydrate_ms = Date.now() - t2a;

    // --- Stage 2B: 4-Channel Historical Continuity & Memory ---
    await updateRunStage('continuity');
    const t2b = Date.now();
    const continuityRes = await inferHistoricalContinuity({
      seed,
      dossier,
      tools,
      editionDate,
      abortSignal: effectiveSignal,
    });
    trackUsage('continuity', continuityRes.usage);
    const continuity: ContinuityProposal = continuityRes.proposal;
    stageMetrics.continuity_ms = Date.now() - t2b;

    // --- Stage 2C: Gap-Driven Investigative Enrichment ---
    await updateRunStage('investigate', {
      continuityDecision: continuity as unknown as Record<string, unknown>,
    });
    const t2c = Date.now();
    const invStats = await runInvestigativeEnrichment({
      seed,
      dossier,
      continuity,
      tools,
      editionDate,
      steerInstruction,
      abortSignal: effectiveSignal,
    });
    for (const u of invStats.usage) trackUsage('investigator', u);
    stageMetrics.investigate_ms = Date.now() - t2c;
    stageMetrics.investigate_rounds = invStats.rounds;
    stageMetrics.investigate_tool_calls = invStats.toolCallsExecuted;
    stageMetrics.investigate_tool_log = invStats.toolLog;

    // Determine revision cap (tighten 2 -> 1 when OpenRouter spend >= 80%)
    const downgraded = await isBudgetDowngraded(editionDate).catch(() => false);
    const maxRevisions = downgraded ? 1 : editorialConfig.limits.maxRevisions;
    const useCombinedReview = shouldUseCombinedVerifyAndEdit({ downgraded });
    stageMetrics.review_mode = useCombinedReview ? 'combined' : 'split';
    stageMetrics.micro_research_queries = [];

    console.info(
      `[editorial:run] start runId=${editorialRunId} trigger=${triggerKind} topic=${JSON.stringify(seed.workingHeadline.slice(0, 80))} tweets=${dossier.tweets.length} web=${dossier.webArticles.length} hist=${dossier.historical.length} reviewMode=${stageMetrics.review_mode}`,
    );

    const priorRevisions: PriorRevisionNote[] = [];
    let bestAttempt: {
      draft: EditorialDraftOutput;
      factCheck: FactCheckOutput;
      review: ChiefEditorOutput;
      deterministicWarnings: string[];
      quoteMismatches: number;
      defamationBackstopTriggered: boolean;
      revisionCount: number;
      evidence: ReturnType<typeof assessEvidence>;
      rank: number[];
    } | null = null;

    let currentDraft: EditorialDraftOutput | null = null;
    let nextDirectives: string[] | undefined = undefined;

    const update =
      continuity.action === 'append_same_day_update' && Boolean(continuity.matched_event_id);
    let optionalRepair = false;
    // --- Stage 3 -> 4 -> 5 Bounded Revision Loop ---
    for (let rev = 0; rev <= maxRevisions; rev++) {
      if (effectiveSignal.aborted) break;

      const remainingMs = editorialConfig.limits.clusterTimeoutMs - (Date.now() - startedAt);
      if (rev > 0 && remainingMs < editorialConfig.limits.minRemainingMsForRevision) {
        stageMetrics.revision_skipped_deadline = true;
        break;
      }
      if (rev > 0 && estimatedCostUsd >= editorialConfig.budgets.maxCostPerStoryUsd) {
        stageMetrics.revision_skipped_cost_cap = true;
        break;
      }

      await updateRunStage('draft', { revisionCount: rev });
      let draftRes: Awaited<ReturnType<typeof draftStoryBrief>>;
      let det: ReturnType<typeof runDeterministicAudit>;
      let factCheck: FactCheckOutput;
      let review: ChiefEditorOutput;
      let writerMs = 0;
      let verifyMs = 0;
      let editMs = 0;
      let passInputTokens = 0;
      let passOutputTokens = 0;
      let passCostUsd = 0;
      const addPassUsage = (u: LlmCallUsage | null) => {
        if (!u) return;
        passInputTokens += u.inputTokens;
        passOutputTokens += u.outputTokens;
        passCostUsd += u.costUsd;
      };

      try {
        const tWriter = Date.now();
        draftRes = await draftStoryBrief({
          seed,
          dossier,
          continuity,
          editionDate,
          revisionDirectives: nextDirectives,
          previousDraft: currentDraft,
          steerInstruction,
          abortSignal: effectiveSignal,
        });
        writerMs = Date.now() - tWriter;
        trackUsage('writer', draftRes.usage);
        addPassUsage(draftRes.usage);
        currentDraft = draftRes.draft;

        // Layer 4A: Deterministic Grounding, Quote, Speaker, Lexicon & Defamation Gate
        await updateRunStage('verify', { revisionCount: rev });
        det = runDeterministicAudit({
          draft: currentDraft,
          dossier,
          continuity,
        });

        if (useCombinedReview) {
          const tCombined = Date.now();
          const combined = await runCombinedVerifyAndEdit({
            draft: currentDraft,
            dossier,
            continuity,
            deterministic: det,
            editionDate,
            revisionCount: rev,
            maxRevisions,
            priorRevisions,
            abortSignal: effectiveSignal,
          });
          verifyMs = Date.now() - tCombined;
          trackUsage('editor', combined.usage);
          addPassUsage(combined.usage);
          factCheck = combined.factCheck;
          review = combined.review;
        } else {
          const tVerify = Date.now();
          const fcRes = await runCrossModelFactCheck({
            draft: currentDraft,
            dossier,
            deterministic: det,
            editionDate,
            abortSignal: effectiveSignal,
          });
          verifyMs = Date.now() - tVerify;
          trackUsage('verifier', fcRes.usage);
          addPassUsage(fcRes.usage);
          factCheck = fcRes.result;

          await updateRunStage('edit', { revisionCount: rev });
          const tEdit = Date.now();
          const edRes = await runChiefEditorReview({
            draft: currentDraft,
            dossier,
            continuity,
            factCheck,
            editionDate,
            revisionCount: rev,
            maxRevisions,
            priorRevisions,
            abortSignal: effectiveSignal,
          });
          editMs = Date.now() - tEdit;
          trackUsage('editor', edRes.usage);
          addPassUsage(edRes.usage);
          review = edRes.review;
        }
      } catch (revErr) {
        // If a revision pass (rev > 0) hits the cluster wall-clock deadline (and not a parent sweep abort),
        // preserve the best completed draft instead of discarding it and failing the entire story.
        if (rev > 0 && bestAttempt && clusterController.signal.aborted && !abortSignal?.aborted) {
          stageMetrics.revision_aborted_deadline = true;
          console.warn(
            `[editorial:desk] Revision ${rev} hit cluster deadline; finalizing best completed attempt (score=${bestAttempt.review.totalScore}).`,
          );
          break;
        }
        if (optionalRepair && bestAttempt && !abortSignal?.aborted) {
          stageMetrics.repair_failed = true;
          break;
        }
        throw revErr;
      }

      const evidence = assessEvidence(dossier, factCheck, currentDraft.selected_receipt_ids);
      const directives = editorialRepairs(review, factCheck, update);
      const missingWeb = needsTierOne(currentDraft.category)
        ? !evidence.tier1
        : evidence.evidence.sources.length === 0;
      const relevance = evidence.evidence.relevance;
      const needsContext =
        (!update && !evidence.posts.length) ||
        (relevance != null && Math.round(relevance * 100) < MIN_PLATFORM_RELEVANCE);
      const passRecord: Record<string, unknown> = {
        pass: rev + 1,
        review_mode: useCombinedReview ? 'combined' : 'split',
        score: review.totalScore,
        verdict: review.verdict,
        rubric_breakdown: review.rubricBreakdown,
        critical_failures: factCheck.criticalFailures,
        unsupported_claims: factCheck.unsupportedClaims,
        contradicted_claims: factCheck.contradictedClaims,
        speaker_conflations: factCheck.speakerConflations,
        unverified_video_claims: factCheck.unverifiedVideoClaims,
        quote_mismatches: det.quoteMismatches.length,
        deterministic_critical_errors: det.criticalErrors,
        deterministic_warnings: det.warnings,
        editor_warnings: review.editorWarnings,
        directives,
        reviewed_evidence: evidence.evidence,
        missing_info_query: review.missingInfoQuery,
        non_supported_claims: factCheck.claims.filter((c) => c.verdict !== 'SUPPORTED'),
        draft_snapshot: {
          fact_plan: currentDraft.fact_plan ?? null,
          headline: currentDraft.headline,
          announcement_tweet: currentDraft.announcement_tweet,
          headline_candidates: currentDraft.headline_candidates,
          tldr_bullets: currentDraft.tldr_bullets,
          background_context: currentDraft.background_context ?? null,
          origin_summary: currentDraft.origin_summary,
          discourse_summary: currentDraft.discourse_summary,
          selected_receipt_ids: currentDraft.selected_receipt_ids,
        },
        writer_ms: writerMs,
        verify_ms: verifyMs,
        edit_ms: editMs,
        pass_input_tokens: passInputTokens,
        pass_output_tokens: passOutputTokens,
        pass_cost_usd: Number(passCostUsd.toFixed(6)),
      };
      revisionHistory.push(passRecord);

      priorRevisions.push({
        pass: rev + 1,
        score: review.totalScore,
        verdict: review.verdict,
        rubricBreakdown: review.rubricBreakdown,
        directives,
      });

      // Persist full per-pass history immediately so logs survive timeouts/errors on subsequent passes
      await updateRunStage(review.verdict === 'pass' ? 'finalize' : 'edit', {
        revisionCount: rev,
        editorScore: review.totalScore,
        rubricBreakdown: review.rubricBreakdown,
        revisionHistory,
      });

      console.info(
        `[editorial:run] pass=${rev + 1} runId=${editorialRunId} score=${review.totalScore} verdict=${review.verdict} crit=${factCheck.criticalFailures} directives=${directives.length} rubric=${JSON.stringify(review.rubricBreakdown)} writerMs=${writerMs} verifyMs=${verifyMs} editMs=${editMs}`,
      );

      // Keep evidence and verdict from the same pass. Later research cannot certify an older draft.
      const rank = attemptRank(review, factCheck, update, missingWeb, needsContext);
      const isBetter = !bestAttempt || factCheck.hardExclude || outranks(rank, bestAttempt.rank);
      if (isBetter) {
        bestAttempt = {
          evidence,
          rank,
          draft: currentDraft,
          factCheck,
          review,
          deterministicWarnings: det.warnings,
          quoteMismatches: det.quoteMismatches.length,
          defamationBackstopTriggered: det.defamationBackstopTriggered,
          revisionCount: rev,
        };
      }

      if (review.verdict === 'discard' || factCheck.hardExclude || rev >= maxRevisions) break;
      if (optionalRepair) break;
      const canResearch =
        estimatedCostUsd < editorialConfig.budgets.maxCostPerStoryUsd * 0.8 &&
        !effectiveSignal.aborted &&
        Date.now() - startedAt + editorialConfig.limits.minRemainingMsForRevision <
          editorialConfig.limits.clusterTimeoutMs;
      let query = review.missingInfoQuery;
      let scope: 'web' | 'x' | 'both' = 'both';
      if (review.verdict === 'pass') {
        // One bounded polish/research pass only. Do not rewrite around legal or satire warnings.
        if (
          downgraded ||
          !canResearch ||
          factCheck.hasPersonalAllegation ||
          factCheck.defamationRiskLevel === 'high' ||
          factCheck.defamationRiskLevel === 'medium' ||
          (evidence.satire && !evidence.evidence.reaction_only) ||
          currentDraft.category === 'creators_drama'
        )
          break;
        if (!directives.length && !missingWeb && !needsContext) break;
        if (!factCheck.evidenceReview && !directives.length) break;
        optionalRepair = true;
        // Spend at most one remaining investigation call on the missing evidence.
        const room =
          invStats.toolCallsExecuted < editorialConfig.limits.maxInvestigationToolCalls &&
          !(stageMetrics.micro_research_queries as string[]).length;
        const canSearchX =
          invStats.toolLog.filter((h) => h.tool === 'search_x_posts').length <
          editorialConfig.limits.maxXSearchesPerStory;
        scope = needsContext && canSearchX ? 'x' : 'web';
        query =
          scope === 'x' ? postSearchQuery(seed) : missingWeb ? query || currentDraft.headline : null;
        if (
          !room ||
          invStats.toolLog.some(
            (h) =>
              h.tool === (scope === 'x' ? 'search_x_posts' : 'search_web_news') &&
              h.target.toLowerCase() === query?.toLowerCase(),
          )
        )
          query = null;
      }
      if (query && canResearch && !(stageMetrics.micro_research_queries as string[]).includes(query)) {
        (stageMetrics.micro_research_queries as string[]).push(query);
        const before = evidenceCount(dossier);
        await runTargetedMicroResearch({
          query,
          dossier,
          tools,
          editionDate,
          scope,
        }).catch(() => {
          stageMetrics.micro_research_failed = true;
        });
        if (evidenceCount(dossier) > before) {
          directives.push(
            'Check the new evidence for independent confirmation and the actual X context. Correct only supported details and their citations. Keep unresolved claims qualified.',
          );
        }
      }
      if (optionalRepair && !directives.length) break;
      if (optionalRepair) stageMetrics.readiness_repair = directives;
      nextDirectives = directives.length
        ? directives
        : ['Fix the failed verification items and recheck all claims.'];
    }

    if (!bestAttempt) {
      throw new Error('Editorial desk produced no draft attempt.');
    }

    const { draft, factCheck, review, evidence } = bestAttempt;
    // Only attach posts explicitly verified as material to this story. Do not fill
    // empty slots with unrelated posts returned by a timeline or thread search.
    const curatedReceipts = curateReceiptsFromDossier(draft, { ...dossier, tweets: evidence.posts });
    const partial = factCheck.claims.some((c) => c.verdict === 'PARTIALLY_SUPPORTED');

    const verificationReport: VerificationReport = {
      passed: factCheck.passed && !partial && review.verdict === 'pass',
      reviewed_evidence: evidence.evidence,
      critical_failures: factCheck.criticalFailures,
      unsupported_claims: factCheck.unsupportedClaims,
      contradicted_claims: factCheck.contradictedClaims,
      quote_mismatches: bestAttempt.quoteMismatches,
      defamation_backstop_triggered: bestAttempt.defamationBackstopTriggered,
      defamation_risk_level: factCheck.defamationRiskLevel,
      parody_or_satire_catalyst: evidence.satire,
      tier1_news_corroborated: evidence.tier1,
      tier2_news_corroborated: evidence.tier2,
      deterministic_warnings: bestAttempt.deterministicWarnings,
      editor_warnings: review.editorWarnings,
      rubric_breakdown: review.rubricBreakdown,
      claims: factCheck.claims.slice(0, 25),
    };

    const finalStatus: DeskRunResult['status'] =
      factCheck.hardExclude || review.verdict === 'discard'
        ? 'discarded'
        : verificationReport.passed && factCheck.criticalFailures === 0
          ? 'passed'
          : 'needs_review';

    const qualityTier: DeskRunResult['qualityTier'] =
      finalStatus === 'passed' && review.totalScore >= editorialConfig.rubric.autopilotMinScore
        ? 'chief_editor'
        : finalStatus === 'passed'
          ? 'standard'
          : 'needs_review';

    const candidateDraft: LlmCandidateDraft = {
      headline: draft.headline,
      announcement_tweet: draft.announcement_tweet,
      slug_suggestion: draft.slug_suggestion,
      category: draft.category,
      verification_status: draft.verification_status,
      heat_tier: draft.heat_tier,
      tldr_bullets: draft.tldr_bullets,
      background_context: draft.background_context ?? null,
      origin_summary: draft.origin_summary,
      discourse_summary: draft.discourse_summary,
      update_summary: draft.update_summary ?? null,
      entities: draft.entities,
      candidate_tweet_urls: curatedReceipts.map((r) => r.source_url),
      missing_receipts: curatedReceipts.length === 0,
    };

    const durationMs = Date.now() - startedAt;

    console.info(
      `[editorial:run] done runId=${editorialRunId} status=${finalStatus} tier=${qualityTier} score=${review.totalScore} revisions=${bestAttempt.revisionCount} passes=${revisionHistory.length} durationMs=${durationMs} costUsd=${estimatedCostUsd.toFixed(4)} headline=${JSON.stringify(draft.headline)}`,
    );

    if (persistAuditRow) {
      await db
        .update(editorialRuns)
        .set({
          status: finalStatus,
          currentStage: 'finalize',
          revisionCount: bestAttempt.revisionCount,
          editorScore: review.totalScore,
          rubricBreakdown: review.rubricBreakdown,
          factCheckSummary: {
            critical_failures: factCheck.criticalFailures,
            unsupported_claims: factCheck.unsupportedClaims,
            contradicted_claims: factCheck.contradictedClaims,
            quote_mismatches: bestAttempt.quoteMismatches,
            defamation_risk_level: factCheck.defamationRiskLevel,
            hard_exclude_reason: factCheck.hardExcludeReason,
          },
          evidenceDossier: buildCompactDossierSummaryForDb(dossier),
          continuityDecision: continuity as unknown as Record<string, unknown>,
          finalDraft: candidateDraft as unknown as Record<string, unknown>,
          revisionHistory,
          stageMetrics,
          modelsUsed,
          totalInputTokens,
          totalOutputTokens,
          estimatedCostUsd,
          durationMs,
          completedAt: new Date(),
        })
        .where(eq(editorialRuns.id, editorialRunId));
    }

    return {
      editorialRunId,
      clusterHash: seed.clusterHash,
      status: finalStatus,
      qualityTier,
      editorScore: review.totalScore,
      revisionCount: bestAttempt.revisionCount,
      suggestedAction:
        continuity.action === 'append_same_day_update' && continuity.matched_event_id
          ? 'append_update'
          : 'new_event',
      matchedEventId: continuity.matched_event_id ?? null,
      matchedStoryArcId: continuity.matched_story_arc_id ?? null,
      hasPersonalAllegation: factCheck.hasPersonalAllegation,
      continuityProposal: continuity,
      verificationReport,
      draft: candidateDraft,
      hydratedReceipts: curatedReceipts,
      signalSources: seed.signalSources,
      sourceCount: seed.sourceCount,
      totalInputTokens,
      totalOutputTokens,
      estimatedCostUsd,
      durationMs,
      pendingRefreshCandidateId: seed.pendingRefreshCandidateId,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const durationMs = Date.now() - startedAt;
    console.error(
      `[editorial:run] failed runId=${editorialRunId} passes=${revisionHistory.length} durationMs=${durationMs} err=${JSON.stringify(errMsg.slice(0, 200))}`,
    );
    if (persistAuditRow) {
      await db
        .update(editorialRuns)
        .set({
          status: 'failed',
          errorMessage: errMsg.slice(0, 500),
          evidenceDossier: buildCompactDossierSummaryForDb(dossier),
          revisionHistory,
          stageMetrics,
          modelsUsed,
          totalInputTokens,
          totalOutputTokens,
          estimatedCostUsd,
          durationMs,
          completedAt: new Date(),
        })
        .where(eq(editorialRuns.id, editorialRunId))
        .catch(() => undefined);
    }
    throw err;
  } finally {
    clearTimeout(clusterTimer);
  }
}

/**
 * Runs up to MAX_CLUSTERS_PER_SWEEP isolated story desks with bounded concurrency (`pLimit(3)`).
 */
export async function runEditorialDeskBatch(params: {
  seeds: StorySeed[];
  sweepId: string | null;
  isShadow: boolean;
  editionDate: string;
  preHydratedById: Map<string, EnrichedTweetEvidence>;
  tools: EditorialToolProvider;
  abortSignal?: AbortSignal;
}): Promise<DeskRunResult[]> {
  const limit = pLimit(editorialConfig.limits.deskConcurrency);
  const settled = await Promise.allSettled(
    params.seeds.map((seed) =>
      limit(() =>
        runStoryDesk({
          seed,
          sweepId: params.sweepId,
          triggerKind: seed.pendingRefreshCandidateId ? 'pending_refresh' : 'sweep',
          isShadow: params.isShadow,
          editionDate: params.editionDate,
          preHydratedById: params.preHydratedById,
          tools: params.tools,
          abortSignal: params.abortSignal,
        }),
      ),
    ),
  );

  const results: DeskRunResult[] = [];
  for (const res of settled) {
    if (res.status === 'fulfilled') {
      results.push(res.value);
    } else {
      console.error('[editorial:desk-batch] Story desk failed:', res.reason);
    }
  }
  return results;
}

/**
 * Optional retention cleanup for old editorial_runs dossiers.
 * Disabled by default (`EDITORIAL_PRUNE_DOSSIERS=false`) so all future run logs,
 * dossiers, revision histories, and audit traces are preserved indefinitely.
 */
export async function pruneOldEditorialDossiers(): Promise<void> {
  if (!editorialConfig.limits.pruneOldDossiers) {
    return;
  }
  const cutoff = new Date(
    Date.now() - editorialConfig.limits.dossierRetentionDays * 24 * 60 * 60 * 1000,
  );
  await db
    .update(editorialRuns)
    .set({
      evidenceDossier: sql`jsonb_build_object('pruned_at', now(), 'tweet_count', COALESCE((evidence_dossier->>'tweet_count')::int, 0))`,
    })
    .where(lt(editorialRuns.createdAt, cutoff));
}
