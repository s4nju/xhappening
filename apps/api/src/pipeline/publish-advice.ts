import type { z } from 'zod';
import type {
  HydratedReceiptDraft,
  PublishSignals,
  StoryForecast,
  ingestionCandidates,
} from '../db/schema.js';
import type { PublishAdviceSchema } from '../schemas/api.js';
import { config } from '../config.js';
import { editorialConfig } from './editorial/editorial-config.js';
import { MIN_PLATFORM_RELEVANCE, needsTierOne, weakDimensions } from './editorial/readiness.js';
import { providerToPlatformFamily } from './providers/types.js';

type Advice = z.infer<typeof PublishAdviceSchema>;
type Candidate = Pick<
  typeof ingestionCandidates.$inferSelect,
  | 'createdAt'
  | 'triageStatus'
  | 'llmDraft'
  | 'suggestedAction'
  | 'matchedEventId'
  | 'verificationReport'
  | 'editorScore'
  | 'signalSources'
  | 'hydratedReceipts'
  | 'qualityTier'
  | 'continuityProposal'
  | 'hasPersonalAllegation'
  | 'publishSignals'
>;

const HOUR = 3_600_000;
export const CHECK_INTERVAL = HOUR / 4;
export const MAX_CHECKS = 4;
const clamp = (n: number) => Math.min(100, Math.max(0, Math.round(n)));

export function engagementOf(receipts: HydratedReceiptDraft[]) {
  const engagement: Record<string, number> = {};
  for (const r of receipts) {
    const id = r.external_post_id;
    const m = r.engagement_snapshot;
    if (!id || !/^\d{8,22}$/.test(id) || r.platform !== 'x' || r.is_deleted || !m) continue;
    if (m.likes == null && m.reposts == null && m.replies == null) continue;
    engagement[id] = (m.likes ?? 0) + 3 * (m.reposts ?? 0) + 5 * (m.replies ?? 0);
    if (Object.keys(engagement).length === 3) break;
  }
  return engagement;
}

export function initialSignals(
  receipts: HydratedReceiptDraft[],
  forecast?: StoryForecast,
  now = Date.now(),
): PublishSignals {
  return {
    forecast,
    startedAt: now,
    attempts: 0,
    observations: [{ at: now, engagement: engagementOf(receipts) }],
  };
}

// Compare identical posts only. A partial lookup must never look like a drop in engagement.
function momentum(state: PublishSignals, receipts: HydratedReceiptDraft[]) {
  const last = state.observations.at(-1)!;
  const prev = state.observations.at(-2);
  const earlier = state.observations.at(-3);
  const ids = Object.keys(last.engagement);
  const total = (sample: typeof last) => ids.reduce((sum, id) => sum + (sample.engagement[id] ?? 0), 0);
  const rate = (a: typeof last, b: typeof last) =>
    Math.max(0, total(b) - total(a)) / Math.max(1 / 60, (b.at - a.at) / HOUR);
  const scale = (perHour: number) => clamp(25 * Math.log10(1 + perHour));
  if (prev && ids.length && ids.every((id) => id in prev.engagement)) {
    const speed = rate(prev, last);
    const before = earlier && ids.every((id) => id in earlier.engagement) ? rate(earlier, prev) : null;
    const change = before == null ? 0 : (speed - before) / Math.max(100, before, speed);
    const trend =
      before == null
        ? 'Measured'
        : change > 0.15
          ? 'Accelerating'
          : change < -0.15
            ? 'Slowing'
            : 'Steady';
    return {
      score: clamp(scale(speed) + 15 * change),
      basis: `${trend} · ${Math.round(speed)} weighted interactions/hour`,
    };
  }
  let speed = 0;
  let timed = false;
  for (const id of ids) {
    const date = Date.parse(receipts.find((r) => r.external_post_id === id)?.posted_at ?? '');
    if (!Number.isFinite(date) || date > last.at) continue;
    timed = true;
    speed += last.engagement[id]! / Math.max(0.5, (last.at - date) / HOUR);
  }
  return timed
    ? { score: scale(speed), basis: 'Estimated from post age and engagement' }
    : { score: 50, basis: 'No timed observations · neutral estimate' };
}

export function summarizeReplies(texts: string[]): NonNullable<PublishSignals['replies']> {
  const sample = texts
    .slice(0, 20)
    .map((text) =>
      text
        .toLowerCase()
        .replace(/@\w+|https?:\/\/\S+/g, '')
        .trim(),
    )
    .filter(Boolean);
  const unique = [...new Set(sample)];
  return {
    sampled: sample.length,
    questions: unique.filter((t) =>
      /\b(what happened|context|can (someone|anyone) explain|out of the loop|why is everyone|what did i miss)\b/.test(
        t,
      ),
    ).length,
    corrections: unique.filter((t) =>
      /\b(misleading|fake screenshot|this is false|fact check|debunked|not true)\b/.test(t),
    ).length,
    repeated: sample.length - unique.length,
  };
}

function recommendation(score: number, hold: boolean, revise: boolean): Advice['decision'] {
  if (hold) return 'hold';
  if (revise) return 'revise';
  if (score >= 85) return 'priority';
  if (score >= 75) return 'ready';
  if (score >= 60) return 'watch';
  return 'low';
}

// Advisory only. No publication settings, mutations, or calls to the publisher.
export function publishAdvice(c: Candidate, now = Date.now()): Advice | null {
  if (c.triageStatus !== 'pending') return null;
  const state = c.publishSignals ?? initialSignals(c.hydratedReceipts, undefined, c.createdAt.getTime());
  const f = state.forecast;
  const vr = c.verificationReport;
  const update = c.suggestedAction === 'append_update';
  const limits = editorialConfig.rubric;
  const minEditor = update ? limits.autopilotUpdateMinScore : limits.autopilotMinScore;
  const sources = new Set(c.signalSources.map((s) => providerToPlatformFamily(s.provider)));
  const trends = sources.has('google_trends');
  if (vr?.tier1_news_corroborated || vr?.tier2_news_corroborated) sources.add('rss');
  const posts = c.hydratedReceipts.filter(
    (r) => r.platform === 'x' && !r.is_deleted && r.content_snapshot?.trim(),
  );
  // RSS-led stories often acquire their X sources only during investigation.
  const reviewed = vr?.reviewed_evidence;
  const context = posts.filter((r) => reviewed?.context_urls.includes(r.source_url));
  const citedPosts =
    vr?.claims?.filter(
      (claim) => claim.verdict === 'SUPPORTED' && claim.evidence_ids?.some((id) => /^E[0-9]+$/.test(id)),
    ) ?? [];
  const legacyContext = !reviewed && posts.length > 0 && citedPosts.length > 0;
  if (context.length || legacyContext) sources.add('x');
  // An independently checked web report can corroborate an X-native story even
  // when it is a local outlet. Sensitive categories still require tier 1.
  if (reviewed) {
    if (reviewed.sources.length) sources.add('rss');
    else sources.delete('rss'); // A discovery headline alone cannot corroborate the finished story.
  }
  const authors = new Set(posts.map((r) => r.author_handle?.toLowerCase()).filter(Boolean)).size;
  const latest = Math.max(...posts.map((r) => Date.parse(r.posted_at ?? '')).filter((t) => t <= now));
  const age = Math.max(0, (now - (Number.isFinite(latest) ? latest : state.startedAt)) / HOUR);
  const cat = c.llmDraft.category;
  const horizon = cat === 'memes_viral' ? 6 : ['sports', 'creators_drama'].includes(cat) ? 12 : 24;
  const speed = momentum(state, posts);
  const sample = state.replies;
  const signals: Advice['signals'] = [];
  function add(label: string, weight: number, value: number, basis: string) {
    signals.push({ label, weight, score: clamp(value), basis });
  }
  // For older candidates original discovery estimates were never stored. Label proxies explicitly.
  const checkedRelevance = context.length ? reviewed?.relevance : undefined;
  const estimate = checkedRelevance ?? f?.relevance;
  const linked =
    legacyContext &&
    citedPosts.length >= 2 &&
    citedPosts.some((c) => c.evidence_ids.some((id) => /^W[0-9]+$/.test(id)));
  const relevance =
    estimate == null
      ? Math.min(90, (sources.has('x') ? 50 : 25) + Math.min(authors, 3) * 15 + (linked ? 15 : 0))
      : clamp(estimate * 100);
  add(
    'Platform relevance',
    20,
    relevance,
    checkedRelevance != null
      ? 'Reassessed against verified X reporting'
      : estimate != null
        ? 'X-specific context and reactions · AI estimate'
        : linked
          ? 'Estimated from linked X and web claims'
          : 'Estimated from X sources and distinct authors',
  );
  add(
    'Virality potential',
    15,
    f ? f.virality * 100 : speed.score,
    f ? 'Expected spread · AI estimate' : 'Estimated from observed activity',
  );
  add('Momentum', 15, speed.score, speed.basis);
  const questions = sample?.questions ?? 0;
  add(
    'Curiosity gap',
    10,
    (f?.curiosity ?? 0.5) * 100 + Math.min(20, questions * 5),
    (f?.curiosity == null ? 'Neutral baseline' : 'AI estimate') +
      (sample ? ` · ${questions} context questions in ${sample.sampled} replies` : ''),
  );
  add(
    'Editor',
    10,
    c.editorScore ?? 0,
    c.editorScore == null
      ? 'No review yet'
      : `Minimum ${minEditor} for ${update ? 'updates' : 'articles'}`,
  );
  add(
    'Search demand',
    10,
    Math.max(trends ? 85 : 0, (f?.search ?? 0.5) * 100),
    trends
      ? 'Matched Google Trends'
      : f
        ? 'AI estimate of search interest'
        : 'No trend match · neutral estimate',
  );
  add(
    'Novelty',
    8,
    f?.novelty != null
      ? f.novelty * 100
      : c.continuityProposal?.action === 'net_new_standalone'
        ? 90
        : 60,
    f?.novelty != null
      ? 'New information vs. recent coverage · AI estimate'
      : 'Estimated from story continuity',
  );
  add(
    'Cultural impact',
    5,
    (f?.impact ?? 0.5) * 100,
    f ? 'Lasting significance · AI estimate' : 'No forecast · neutral estimate',
  );
  add(
    'Freshness',
    4,
    100 - (age / horizon) * 60,
    `${age.toFixed(1)}h since ${Number.isFinite(latest) ? 'latest attached post' : 'discovery'}`,
  );
  add(
    'Audience breadth',
    3,
    f?.breadth != null ? f.breadth * 100 : sources.size * 25 + Math.min(3, authors) * 10,
    f?.breadth != null
      ? 'Distinct communities · AI estimate'
      : 'Estimated from source types and authors',
  );
  const score = clamp(signals.reduce((sum, s) => sum + s.score * s.weight, 0) / 100);

  const reasons: string[] = [];
  let holdLabel: string | null = null;
  function flag(label: string, reason: string) {
    holdLabel ??= label;
    reasons.push(reason);
  }
  if (state.stopped === 'edited')
    flag('Evidence', 'Attached posts changed. Recheck the evidence or redraft.');
  if (!vr) flag('Review', 'Verification is missing. Request an editorial review.');
  if (
    vr &&
    (vr.critical_failures || vr.unsupported_claims || vr.contradicted_claims || vr.quote_mismatches)
  )
    flag('Claims', 'Resolve flagged claims or quote mismatches.');
  if (
    c.hasPersonalAllegation ||
    vr?.defamation_backstop_triggered ||
    (vr && !['none', 'low'].includes(vr.defamation_risk_level))
  )
    flag('Risk', 'Review personal allegations and attribution risk.');
  if (
    vr?.parody_or_satire_catalyst &&
    !(
      reviewed?.reaction_only &&
      context.length &&
      (vr.tier1_news_corroborated || vr.tier2_news_corroborated)
    )
  )
    flag('Satire', 'Check whether the original post is satire.');
  if (c.llmDraft.verification_status === 'unverified_rumor')
    flag('Rumor', 'Verify the underlying claim.');
  if ((!posts.length || (reviewed && !context.length)) && !update)
    flag('Evidence', 'Attach a verifiable X post.');
  if (sources.size < 2) flag('Sources', 'Find corroboration from another source type.');
  if (cat === 'creators_drama') flag('Review', 'Creator drama requires individual review.');
  if (needsTierOne(cat)) {
    if (!vr?.tier1_news_corroborated)
      flag('Sources', 'Find a top-tier source confirming the central development.');
    if (vr && vr.defamation_risk_level !== 'none')
      flag('Risk', 'This category requires a separate review of any allegation risk.');
    if (
      c.llmDraft.verification_status !== 'confirmed_news' &&
      c.llmDraft.verification_status !== 'unverified_rumor'
    )
      flag('Review', 'Confirm the underlying news before publishing in this category.');
  }
  if (update && !c.matchedEventId) flag('Update', 'Select the original article for this update.');
  if (
    c.continuityProposal?.action === 'promote_prior_events_to_new_arc' &&
    c.continuityProposal.continuity_confidence < limits.autopilotMinContinuityConfidence
  )
    flag('Story arc', 'Check the proposed story arc before linking articles.');
  if (age >= limits.staleEventHoursThreshold)
    flag('Stale', 'Coverage may be stale. Look for a newer development.');
  if (relevance < MIN_PLATFORM_RELEVANCE)
    flag(
      'Relevance',
      `Platform relevance is ${relevance}. Look for a stronger X connection (${MIN_PLATFORM_RELEVANCE} required).`,
    );
  if (sample && sample.sampled >= 8 && sample.repeated >= sample.sampled / 2)
    flag('Replies', 'Many sampled replies repeat the same text. Check for coordinated activity.');
  if (sample && sample.corrections >= 2)
    flag('Replies', 'Multiple replies dispute the story. Verify their claims.');
  const hold = reasons.length > 0;
  if ((c.editorScore ?? 0) < minEditor) reasons.push(`Editor score needs to reach ${minEditor}.`);
  const weak = !update && vr ? weakDimensions(vr.rubric_breakdown ?? {}) : [];
  if (weak.length) reasons.push(`Below 75% in ${weak.map((k) => k.replaceAll('_', ' ')).join(', ')}.`);
  const partial = vr?.claims?.find((c) => c.verdict === 'PARTIALLY_SUPPORTED');
  if (partial) reasons.push(`Check the partially supported claim “${partial.claim}”`);
  if (vr && (!vr.passed || c.qualityTier === 'needs_review'))
    reasons.push('The editorial review has not passed.');
  const decision = recommendation(score, hold, reasons.length > 0);
  if (!reasons.length)
    reasons.push(
      decision === 'watch'
        ? 'Wait for stronger interest. Readiness starts at 75.'
        : decision === 'low'
          ? 'Limited reader interest. Revisit if a new development emerges.'
          : `Editorial and evidence checks passed. Ready for your approval${update ? ' as an update' : ''}.`,
    );

  const due = (state.lastAttempt ?? state.startedAt) + CHECK_INTERVAL;
  const active =
    decision === 'watch' &&
    c.publishSignals &&
    config.enablePipelineCron &&
    config.enablePublishWatch &&
    config.twitterApiIoKey &&
    Object.keys(state.observations[0]!.engagement).length &&
    state.attempts < MAX_CHECKS &&
    due <= state.startedAt + HOUR + CHECK_INTERVAL &&
    now <= state.startedAt + HOUR + CHECK_INTERVAL;
  const monitoring = state.stopped ?? (active ? 'scheduled' : state.attempts ? 'complete' : 'inactive');
  return {
    score,
    signals,
    reasons,
    decision,
    monitoring,
    hold_label: holdLabel,
    checks: state.observations.length - 1,
    next_check_at: monitoring === 'scheduled' ? new Date(due).toISOString() : null,
    last_observed_at:
      state.observations.length > 1 ? new Date(state.observations.at(-1)!.at).toISOString() : null,
    replies_sampled: sample?.sampled ?? 0,
  };
}
