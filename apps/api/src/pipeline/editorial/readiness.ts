import { z } from 'zod';
import type { VerificationReport } from '../../db/schema.js';
import type { Category } from '../../lib/slug.js';
import { editorialConfig, isEligibleAttachedReceipt } from './editorial-config.js';
import type {
  ChiefEditorOutput,
  EvidenceDossier,
  FactCheckOutput,
  WebArticleEvidence,
} from './types.js';

export const needsTierOne = (category: Category) =>
  ['news_politics', 'business_crypto', 'pop_culture'].includes(category);

export const MIN_PLATFORM_RELEVANCE = 75;

// Both review modes return evidence IDs, never arbitrary URLs or self-assigned authority.
export const EvidenceReviewSchema = z
  .object({
    corroboration: z.array(z.string()).default([]),
    x_context: z.array(z.string()).default([]),
    relevance: z.number().min(0).max(1).optional().catch(undefined),
    satire_role: z.enum(['none', 'reaction_only', 'catalyst', 'uncertain']).default('uncertain'),
  })
  .optional()
  .catch(undefined);

export const EVIDENCE_REVIEW_RULE = `Assess the finished story independently in evidence_review.
- corroboration: W* IDs that independently confirm the central development. Exclude search metadata, background-only coverage, copies of the same post and unrelated results. Use [] if absent.
- x_context: E* IDs showing the actual catalyst, official response or material X conversation explained by this story. Exclude merely promotional links, satire and tangential mentions.
- Include those IDs in the corresponding SUPPORTED claims. Never invent IDs.
- relevance (0..1): how much would someone who missed X need this explanation? Routine news merely linked from X belongs below 0.5. Judge the actual reporting, independent of prose quality.
- satire_role: catalyst if the story relies on a parody or joke, reaction_only if flagged accounts merely reacted to an independently verified real event, uncertain if unclear, none if absent.
- Assess allegation risk from actual claims. A neutral result, release or public policy announcement alone carries no defamation risk. Never downplay real risks to pass review.`;

export function isUsablePost(t: EvidenceDossier['tweets'][number]) {
  return (
    !t.parodyOrSatire &&
    !t.receipt.is_deleted &&
    t.receipt.platform === 'x' &&
    Boolean(t.receipt.content_snapshot?.trim()) &&
    isEligibleAttachedReceipt(t.receipt)
  );
}

function hasReporting(w: WebArticleEvidence) {
  return (
    !/(^|\.)(x\.com|twitter\.com|news\.google\.com|t\.co)$/.test(w.domain) &&
    !w.metadataOnly &&
    /^https?:\/\//i.test(w.url) &&
    Boolean(w.excerpt.trim()) &&
    w.title.trim() !== w.excerpt.trim()
  );
}

export function assessEvidence(dossier: EvidenceDossier, fact: FactCheckOutput, selected: string[]) {
  const review = fact.evidenceReview;
  const supported = new Set(
    fact.claims.filter((c) => c.verdict === 'SUPPORTED').flatMap((c) => c.evidence_ids),
  );
  const web = dossier.webArticles.filter(
    (w) => supported.has(w.id) && review?.corroboration.includes(w.id) && hasReporting(w),
  );
  const posts = dossier.tweets.filter(
    (t) => isUsablePost(t) && supported.has(t.id) && (review?.x_context ?? selected).includes(t.id),
  );
  const tier1 = web.some((w) => w.authorityTier === 1);
  const tier2 = web.some((w) => w.authorityTier === 2);
  const flagged = dossier.tweets.some(
    (t, index) => t.parodyOrSatire && (supported.has(t.id) || selected.includes(t.id) || index < 2),
  );
  const satire =
    flagged ||
    review?.satire_role === 'catalyst' ||
    (review?.satire_role === 'uncertain' && dossier.tweets.some((t) => t.parodyOrSatire));
  const evidence: NonNullable<VerificationReport['reviewed_evidence']> = {
    sources: web.map((w) => ({ id: w.id, title: w.title, url: w.url, tier: w.authorityTier })),
    context_urls: posts.map((t) => t.receipt.source_url),
    relevance: posts.length ? review?.relevance : undefined,
    reaction_only: Boolean(
      flagged && review?.satire_role === 'reaction_only' && posts.length && (tier1 || tier2),
    ),
  };
  return { evidence, posts, tier1, tier2, satire };
}

type Dimension = keyof ChiefEditorOutput['rubricBreakdown'];
const repairs: Record<Dimension, string> = {
  factual_precision:
    'Narrow unsupported wording and verify every number, speaker and quotation against its source.',
  whole_story_completeness:
    'Supply the verified trigger, stakes, response and current status. Leave unknown details out.',
  narrative_clarity: 'Remove repeated sentences and organize the timeline around what changed on X.',
  neutrality_attribution:
    'Attribute disputed claims to their actual speakers and remove editorial judgments.',
  historical_continuity:
    'Use only relevant earlier H* or W* facts for Previously. If none exist, use null.',
  headline_packaging:
    'Front-load the subject and describe only the verified development in the headline.',
  receipt_curation:
    'Choose only eligible posts that show the catalyst, response or substantive reaction in order.',
};

export function weakDimensions(breakdown: Record<string, number>) {
  const { weights, autopilotMinDimensionRatio } = editorialConfig.rubric;
  return (Object.keys(weights) as Dimension[]).filter(
    (key) => (breakdown[key] ?? 0) < weights[key] * autopilotMinDimensionRatio,
  );
}

export function editorialRepairs(review: ChiefEditorOutput, fact: FactCheckOutput, update: boolean) {
  const { autopilotMinScore, autopilotUpdateMinScore } = editorialConfig.rubric;
  const weak = update ? [] : weakDimensions(review.rubricBreakdown);
  const below = review.totalScore < (update ? autopilotUpdateMinScore : autopilotMinScore);
  const partial = fact.claims.filter((c) => c.verdict === 'PARTIALLY_SUPPORTED');
  if (review.verdict === 'pass' && !weak.length && !below && !partial.length) return [];
  return [
    ...new Set([
      ...partial
        .slice(0, 3)
        .map(
          (c) =>
            `Narrow or remove the partially supported assertion: ${JSON.stringify({ claim: c.claim, note: c.note })}`,
        ),
      ...fact.requiredFixes,
      ...review.editDirectives,
      ...weak.map((key) => repairs[key]),
      ...(below && !weak.length && !review.editDirectives.length
        ? [repairs.whole_story_completeness]
        : []),
    ]),
  ];
}

// Prefer a verified draft that clears every dimension to a higher aggregate with a weak section.
export function attemptRank(
  review: ChiefEditorOutput,
  fact: FactCheckOutput,
  update: boolean,
  missingWeb: boolean,
  missingPost: boolean,
) {
  const ready =
    review.verdict === 'pass' && fact.passed && editorialRepairs(review, fact, update).length === 0;
  const partial = fact.claims.filter((c) => c.verdict === 'PARTIALLY_SUPPORTED').length;
  return [
    -fact.criticalFailures,
    -partial,
    Number(review.verdict === 'pass' && fact.passed),
    -Number(missingPost),
    -Number(missingWeb),
    Number(ready),
    review.totalScore,
  ];
}

export function outranks(rank: number[], previous: number[]) {
  const first = rank.findIndex((value, i) => value !== previous[i]);
  return first >= 0 && rank[first]! > previous[first]!;
}

export function evidenceCount(dossier: EvidenceDossier) {
  return dossier.tweets.filter(isUsablePost).length + dossier.webArticles.filter(hasReporting).length;
}

export function researchNeeds(category: Category, dossier: EvidenceDossier, update: boolean) {
  const maxTier = needsTierOne(category) ? 1 : 2;
  const web = !dossier.webArticles.some((w) => w.authorityTier <= maxTier && hasReporting(w));
  const post =
    !update &&
    !dossier.tweets.some((t) => {
      if (!isUsablePost(t)) return false;
      const time = Date.parse(t.receipt.posted_at ?? '');
      return (
        !Number.isFinite(time) ||
        Date.parse(dossier.editionDate) - time <=
          editorialConfig.rubric.staleEventHoursThreshold * 3_600_000
      );
    });
  return { web, post, maxTier };
}

export function synthesisBrief(seed: { category: Category }, dossier: EvidenceDossier, update: boolean) {
  const { web, maxTier } = researchNeeds(seed.category, dossier, update);
  const allowed = dossier.tweets.filter(isUsablePost).map((t) => t.id);
  return [
    'Explain the actual X catalyst or response and what changed. Anchor it to specific posts. Never manufacture reach or controversy.',
    'Separate independently reported facts from reactions. Cite the matching W* and E* IDs together when both support the same claim. A fan or parody reaction cannot establish an event.',
    web
      ? `Tier ${maxTier === 1 ? '1' : '1/2'} evidence is missing. Keep uncertainty explicit. Never upgrade a rumor or change categories to pass a check.`
      : 'Check the central fact against the actual article excerpt, not a domain, headline or background reference.',
    !allowed.length
      ? 'No eligible X receipt. Leave selection empty.'
      : `Select directly relevant receipts only from ${JSON.stringify(allowed)}.`,
  ].join('\n');
}
