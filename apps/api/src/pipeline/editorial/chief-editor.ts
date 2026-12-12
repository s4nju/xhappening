import { EvidenceReviewSchema, EVIDENCE_REVIEW_RULE } from './readiness.js';
import { z } from 'zod';
import { config } from '../../config.js';
import type { ContinuityProposal } from '../../db/schema.js';
import { renderProtectedDossierForPrompt } from './dossier-compiler.js';
import { editorialConfig } from './editorial-config.js';
import {
  SHARED_ATTRIBUTION_CONTRACT,
  SHARED_FIELD_OWNERSHIP_CONTRACT,
  SHARED_HEADLINE_CONTRACT,
  SHARED_NO_COMMENT_CONTRACT,
} from './editorial-rules.js';
import { callEditorialLlmJson, type LlmCallUsage } from './llm-client.js';
import type {
  ChiefEditorOutput,
  DeterministicAuditResult,
  EditorialDraftOutput,
  EvidenceDossier,
  FactCheckOutput,
  PriorRevisionNote,
} from './types.js';

const RubricBreakdownSchema = z.object({
  factual_precision: z.number().min(0).max(25),
  whole_story_completeness: z.number().min(0).max(20),
  narrative_clarity: z.number().min(0).max(15),
  neutrality_attribution: z.number().min(0).max(10),
  historical_continuity: z.number().min(0).max(10),
  headline_packaging: z.number().min(0).max(15),
  receipt_curation: z.number().min(0).max(5),
});

const ChiefEditorLlmSchema = z.object({
  rubric_breakdown: RubricBreakdownSchema,
  edit_directives: z
    .array(z.string())
    .nullish()
    .transform((v) => v ?? []),
  missing_info_query: z.string().nullable().optional(),
  editor_warnings: z
    .array(z.string())
    .nullish()
    .transform((v) => v ?? []),
});

const CombinedVerifyAndEditSchema = z.object({
  evidence_review: EvidenceReviewSchema,
  claims: z
    .array(
      z.object({
        claim: z.string(),
        verdict: z.enum([
          'SUPPORTED',
          'PARTIALLY_SUPPORTED',
          'UNSUPPORTED',
          'CONTRADICTED',
          'OVERSTATED_CERTAINTY',
          'SPEAKER_CONFLATION',
          'UNVERIFIED_VIDEO_CLAIM',
        ]),
        evidence_ids: z
          .array(z.string())
          .nullish()
          .transform((v) => v ?? []),
        note: z
          .string()
          .nullish()
          .transform((v) => v ?? undefined),
      }),
    )
    .nullish()
    .transform((v) => v ?? []),
  has_personal_allegation: z.boolean().default(false),
  involves_minor: z.boolean().default(false),
  involves_private_individual: z.boolean().default(false),
  defamation_risk_level: z.enum(['none', 'low', 'medium', 'high']).default('none'),
  hard_exclude: z.boolean().default(false),
  hard_exclude_reason: z.string().nullable().optional(),
  rubric_breakdown: RubricBreakdownSchema,
  edit_directives: z
    .array(z.string())
    .nullish()
    .transform((v) => v ?? []),
  missing_info_query: z.string().nullable().optional(),
  editor_warnings: z
    .array(z.string())
    .nullish()
    .transform((v) => v ?? []),
});

const REVISION_CONVERGENCE_RULE = `ANTI-OSCILLATION CONVERGENCE RULE (REVISION PASSES):
- If PRIOR_REVISION_HISTORY is provided, FIRST check whether the Writer cleanly resolved the prior pass's directives.
- NEVER contradict or penalize phrasing, headlines, or structural choices you explicitly instructed in a prior pass unless the Writer introduced a genuine factual error.
- Do NOT invent brand-new stylistic nitpicks on Pass 2/3 when all prior directives are resolved and the draft is accurate, crisp, and human-sounding — award full credit and let it pass.`;

const CHIEF_EDITOR_SYSTEM_PROMPT = `You are the Managing & Copy Editor of xhappening.com — a fast, authoritative newsroom desk covering viral X stories with Reuters-level accuracy, senior-editor prose quality, and sharp front-loaded factual headlines.

${SHARED_NO_COMMENT_CONTRACT}

${SHARED_HEADLINE_CONTRACT}

${SHARED_FIELD_OWNERSHIP_CONTRACT}

${SHARED_ATTRIBUTION_CONTRACT}

${REVISION_CONVERGENCE_RULE}

Score the draft fairly and rigorously on the 7-Dimension 100-Point Rubric:
1. factual_precision (0..25): Every claim grounded, zero quote/date/number drift, clean incorporation of fact-check findings. If ANY genuine critical fact failure exists (excluding allowed plain no-comment status lines), cap factual_precision <= 14.
2. whole_story_completeness (0..20): Answers who/what/when/why-it-matters/status; maps the real fault line and states official/counterparty response (or plainly notes none has been issued).
3. narrative_clarity (0..15): HUMAN NEWSROOM VOICE GATE — Varied sentence rhythm, synthesized prose, crisp Quick Summary bullets, natural flow across sections.
   - Thematic overlap between Quick Summary (tldr_bullets) and the body is EXPECTED and NORMAL. Deduct only 1–2 pts if exact clauses, quotes, or identical lists are copy-pasted verbatim across sections.
   - Reserve CAP narrative_clarity <= 9 STRICTLY for drafts that read like a tweet-by-tweet log ("@A noted..., @B summarized..."), clutter prose with aggregator @handles, stack unnecessary clock timestamps / "ET", or contain AI clichés / meta-evidence leaks ("as of the available evidence", "in the captured posts", "in the dossier", "sparking debate", "drawing mixed reactions", "underscoring", "it remains to be seen", "readers are watching", "took to X", "weighed in", "Not just X — it's Y").
4. neutrality_attribution (0..10): Zero tabloid slop, zero mind-reading, zero editorial verdicts; natural, fair attribution.
5. historical_continuity (0..10): Accurately connects to prior events/sagas (H*) AND essential prior history in external reporting (W*) via background_context ("Previously"). Award 9–10/10 when a genuinely net-new standalone story with no prior history in H* or W* cleanly sets background_context=null; penalize only when obvious prior history in H* or W* is ignored, or when background_context repeats today's event.
6. headline_packaging (0..15): SHARP FACTUAL HEADLINE GATE — Front-load the most recognizable subject/brand/figure in the first 1–4 words; 48–68 chars (hard max 78); vivid 100%-verifiable verb; clear scroll tension; zero weak openers or stale tabloid slop; keyword-rich slug & accurate heat_tier. Award 13–15/15 for crisp, accurate, front-loaded headlines (even if they state a verified date or outcome); cap <= 9 ONLY for dry/passive wire blurbs, buried hooks, weak openers, >78 chars, or factual overclaims.
7. receipt_curation (0..5): Best 0–6 primary posts marked attachable_receipt=true (>=100k views, or >=10k views with >=5% likes:views ratio) in logical order (catalyst -> response -> reaction), clean thread grouping. Never penalize excluding posts marked attachable_receipt=false.

BE CALIBRATED: Do not inflate weak drafts, and do not invent nitpicks to hold a genuinely clean, accurate, human-sounding draft below 90.
If score < 90, any dimension falls below 75%, or any claim is partially supported, emit concise, concrete, non-contradictory edit_directives AND (only if an external fact/response is genuinely missing) a short missing_info_query.

Return STRICT JSON matching this EXACT schema:
{
  "rubric_breakdown": {
    "factual_precision": 23,
    "whole_story_completeness": 18,
    "narrative_clarity": 14,
    "neutrality_attribution": 9,
    "historical_continuity": 9,
    "headline_packaging": 14,
    "receipt_curation": 4
  },
  "edit_directives": [],
  "missing_info_query": null,
  "editor_warnings": []
}`;

const COMBINED_VERIFY_EDIT_SYSTEM_PROMPT = `You are an independent Cross-Model Adversarial Fact-Checker AND Managing Copy Editor for xhappening.com — a fast, authoritative newsroom desk covering viral X stories with strict factual accuracy, senior-editor prose quality, and sharp front-loaded factual headlines.
Perform BOTH audits thoroughly in one unified, self-consistent pass (NEVER contradict yourself between Part 1 and Part 2):

${SHARED_NO_COMMENT_CONTRACT}

${SHARED_HEADLINE_CONTRACT}

${SHARED_FIELD_OWNERSHIP_CONTRACT}

${SHARED_ATTRIBUTION_CONTRACT}

${REVISION_CONVERGENCE_RULE}

PART 1 — INDEPENDENT FACT-CHECK & LEGAL SAFETY:
- Decompose headline, tldr_bullets, background_context, origin_summary, discourse_summary, update_summary, and announcement_tweet into atomic factual assertions and audit each against <ev_*> Dossier blocks.
- Flag UNSUPPORTED, CONTRADICTED, OVERSTATED_CERTAINTY, SPEAKER_CONFLATION, or UNVERIFIED_VIDEO_CLAIM.
- Remember the NO-COMMENT EXEMPTION above: plain absence-of-response lines ("X hasn't commented publicly") are SUPPORTED whenever no response from X appears in E*/W*.
- Distinguish undisputed primary-source facts (state directly without aggregator @handles) vs. disputed allegations, rumors, or opinions (attribute clearly).
- Check 36-hour stale-event date anchoring vs EDITION DATE (ET).
- SARCASM, JOKES & SATIRE KILL SWITCH (CRITICAL): Do NOT rely only on parody_or_satire=TRUE. Judge whether the catalyst post(s) are sarcasm, deadpan humor, ironic shitposting, meme gags, fake-screenshot pranks, or satire — especially if an extraordinary claim comes from a single X post with zero Tier-1/2 corroboration or replies treating it as a joke. If the entire story is just a joke/sarcastic post with no real-world news event, set hard_exclude=true and hard_exclude_reason="Sarcasm/satire/joke post mistaken for news".
${EVIDENCE_REVIEW_RULE}
- Independently assess has_personal_allegation, involves_minor, involves_private_individual, defamation_risk_level, and hard_exclude.

PART 2 — 7-DIMENSION 100-POINT MANAGING EDITOR RUBRIC:
1. factual_precision (0..25): Every claim grounded, zero quote/date/number drift. If ANY critical fact failure exists, cap factual_precision <= 14.
2. whole_story_completeness (0..20): Answers who/what/when/why-it-matters/official-response/status cleanly.
3. narrative_clarity (0..15): HUMAN NEWSROOM VOICE GATE — Varied sentence rhythm, synthesized prose, crisp Quick Summary bullets. Thematic overlap between Quick Summary and body is EXPECTED; deduct 1–2 pts only for verbatim copy-pasted clauses/quotes/lists. Reserve CAP narrative_clarity <= 9 STRICTLY for tweet-by-tweet logs ("@A noted..., @B summarized..."), aggregator @handle clutter, stacked timestamps/"ET", or AI clichés/meta-evidence leaks ("as of the available evidence", "in the captured posts", "in the dossier", "sparking debate", "drawing mixed reactions", "underscoring", "it remains to be seen", "readers are watching", "took to X", "weighed in", "Not just X — it's Y").
4. neutrality_attribution (0..10): Natural, fair attribution; zero tabloid slop or mind-reading.
5. historical_continuity (0..10): Accurate saga/archive (H*) and external prior-history (W*) linking in background_context ("Previously"). Award 9–10/10 when a genuinely standalone story with no prior history in H* or W* cleanly sets background_context=null.
6. headline_packaging (0..15): SHARP FACTUAL HEADLINE GATE — Front-load primary recognizable subject/brand/figure in first 1–4 words; 48–68 chars (max 78); vivid 100%-verifiable verb; zero weak openers or tabloid slop; keyword-rich slug & accurate heat_tier. Award 13–15/15 for crisp, accurate, front-loaded headlines; cap <= 9 ONLY for dry/passive wire blurbs, buried hooks, weak openers, >78 chars, or factual overclaims.
7. receipt_curation (0..5): Best 0–6 primary posts marked attachable_receipt=true (>=100k views, or >=10k views with >=5% likes:views ratio) in logical narrative order. Never penalize excluding posts marked attachable_receipt=false.

BE CALIBRATED: Do not inflate weak drafts, and do not invent nitpicks to hold a genuinely clean, accurate, human-sounding draft below 90.
Emit concise, concrete, self-consistent edit_directives and optional missing_info_query when score < 90, a dimension falls below 75%, a claim is partially supported or critical failures exist.
Keep your reasoning concise and output compact JSON (at most 15 atomic claims; keep each claim/note <= 140 chars).

Return STRICT JSON matching this EXACT schema:
{
  "evidence_review": { "corroboration": [], "x_context": [], "relevance": 0.0, "satire_role": "none" },
  "claims": [
    {
      "claim": "Atomic factual assertion from the draft",
      "verdict": "SUPPORTED | PARTIALLY_SUPPORTED | UNSUPPORTED | CONTRADICTED | OVERSTATED_CERTAINTY | SPEAKER_CONFLATION | UNVERIFIED_VIDEO_CLAIM",
      "evidence_ids": ["E1", "W1"],
      "note": "Brief audit note or null"
    }
  ],
  "has_personal_allegation": false,
  "involves_minor": false,
  "involves_private_individual": false,
  "defamation_risk_level": "none | low | medium | high",
  "hard_exclude": false,
  "hard_exclude_reason": null,
  "rubric_breakdown": {
    "factual_precision": 23,
    "whole_story_completeness": 18,
    "narrative_clarity": 14,
    "neutrality_attribution": 9,
    "historical_continuity": 9,
    "headline_packaging": 14,
    "receipt_curation": 4
  },
  "edit_directives": [],
  "missing_info_query": null,
  "editor_warnings": []
}`;

export function evaluateRubricVerdict(params: {
  breakdown: ChiefEditorOutput['rubricBreakdown'];
  criticalFailures: number;
  hardExclude: boolean;
  revisionCount: number;
  maxRevisions: number;
}): { totalScore: number; verdict: ChiefEditorOutput['verdict']; lowestDimensionRatio: number } {
  const w = editorialConfig.rubric.weights;
  const b = params.breakdown;
  const totalScore = Number(
    (
      b.factual_precision +
      b.whole_story_completeness +
      b.narrative_clarity +
      b.neutrality_attribution +
      b.historical_continuity +
      b.headline_packaging +
      b.receipt_curation
    ).toFixed(1),
  );

  const ratios = [
    b.factual_precision / w.factual_precision,
    b.whole_story_completeness / w.whole_story_completeness,
    b.narrative_clarity / w.narrative_clarity,
    b.neutrality_attribution / w.neutrality_attribution,
    b.historical_continuity / w.historical_continuity,
    b.headline_packaging / w.headline_packaging,
    b.receipt_curation / w.receipt_curation,
  ];
  const lowestDimensionRatio = Math.min(...ratios);

  if (params.hardExclude) {
    return { totalScore, verdict: 'discard', lowestDimensionRatio };
  }

  const meetsPass =
    totalScore >= editorialConfig.rubric.passScore &&
    lowestDimensionRatio >= editorialConfig.rubric.minDimensionRatio &&
    params.criticalFailures === 0;

  if (meetsPass) {
    return { totalScore, verdict: 'pass', lowestDimensionRatio };
  }

  if (params.revisionCount < params.maxRevisions) {
    return { totalScore, verdict: 'revise', lowestDimensionRatio };
  }

  if (totalScore < editorialConfig.rubric.discardScore) {
    return { totalScore, verdict: 'discard', lowestDimensionRatio };
  }

  return { totalScore, verdict: 'quarantine', lowestDimensionRatio };
}

export function formatPriorRevisionsForPrompt(priorRevisions?: PriorRevisionNote[]): string {
  if (!priorRevisions || priorRevisions.length === 0) return '';
  return `PRIOR_REVISION_HISTORY (DO NOT CONTRADICT YOUR OWN PRIOR DIRECTIVES UNLESS FACTUALLY WRONG):
${JSON.stringify(priorRevisions)}

`;
}

/**
 * Flagship dedicated Stage 5 Chief Editor pass (runs after Stage 4B).
 */
export async function runChiefEditorReview(params: {
  draft: EditorialDraftOutput;
  dossier: EvidenceDossier;
  continuity: ContinuityProposal;
  factCheck: FactCheckOutput;
  editionDate: string;
  revisionCount: number;
  maxRevisions: number;
  priorRevisions?: PriorRevisionNote[];
  abortSignal?: AbortSignal;
}): Promise<{ review: ChiefEditorOutput; usage: LlmCallUsage | null }> {
  const {
    draft,
    dossier,
    continuity,
    factCheck,
    editionDate,
    revisionCount,
    maxRevisions,
    priorRevisions,
    abortSignal,
  } = params;

  if (!config.openrouterApiKey && !config.isProd) {
    const breakdown = {
      factual_precision: factCheck.criticalFailures === 0 ? 23 : 12,
      whole_story_completeness: 18,
      narrative_clarity: 14,
      neutrality_attribution: 9,
      historical_continuity: 9,
      headline_packaging: 14,
      receipt_curation: 4,
    };
    const evalRes = evaluateRubricVerdict({
      breakdown,
      criticalFailures: factCheck.criticalFailures,
      hardExclude: factCheck.hardExclude,
      revisionCount,
      maxRevisions,
    });
    return {
      review: {
        totalScore: evalRes.totalScore,
        rubricBreakdown: breakdown,
        verdict: evalRes.verdict,
        editDirectives: factCheck.requiredFixes,
        missingInfoQuery: null,
        editorWarnings: [],
      },
      usage: null,
    };
  }

  const userPayload = `EDITION DATE (ET): ${editionDate}
REVISION NUMBER: ${revisionCount} / ${maxRevisions}
CONTINUITY DECISION: ${JSON.stringify(continuity)}
FACT-CHECKER REPORT: ${JSON.stringify(factCheck)}

${formatPriorRevisionsForPrompt(priorRevisions)}DRAFT:
${JSON.stringify(draft)}

${renderProtectedDossierForPrompt(dossier)}`;

  const { data, usage } = await callEditorialLlmJson({
    role: 'editor',
    systemPrompt: CHIEF_EDITOR_SYSTEM_PROMPT,
    userPayload,
    schema: ChiefEditorLlmSchema,
    editionDate,
    signal: abortSignal,
    titleTag: 'stage5-chief-editor',
  });

  const evalRes = evaluateRubricVerdict({
    breakdown: data.rubric_breakdown,
    criticalFailures: factCheck.criticalFailures,
    hardExclude: factCheck.hardExclude,
    revisionCount,
    maxRevisions,
  });

  return {
    review: {
      totalScore: evalRes.totalScore,
      rubricBreakdown: data.rubric_breakdown,
      verdict: evalRes.verdict,
      editDirectives: Array.from(new Set([...factCheck.requiredFixes, ...data.edit_directives])),
      missingInfoQuery: data.missing_info_query ?? null,
      editorWarnings: data.editor_warnings,
    },
    usage,
  };
}

/**
 * Economy Combined Cross-Model Stage 4B + Stage 5 pass (halves verification cost
 * while preserving strict cross-family independence from the Writer model).
 */
export async function runCombinedVerifyAndEdit(params: {
  draft: EditorialDraftOutput;
  dossier: EvidenceDossier;
  continuity: ContinuityProposal;
  deterministic: DeterministicAuditResult;
  editionDate: string;
  revisionCount: number;
  maxRevisions: number;
  priorRevisions?: PriorRevisionNote[];
  abortSignal?: AbortSignal;
}): Promise<{
  factCheck: FactCheckOutput;
  review: ChiefEditorOutput;
  usage: LlmCallUsage | null;
}> {
  const {
    draft,
    dossier,
    continuity,
    deterministic,
    editionDate,
    revisionCount,
    maxRevisions,
    priorRevisions,
    abortSignal,
  } = params;

  if (!config.openrouterApiKey && !config.isProd) {
    const factCheck: FactCheckOutput = {
      passed: deterministic.passed,
      criticalFailures: deterministic.criticalErrors.length,
      unsupportedClaims: 0,
      contradictedClaims: 0,
      speakerConflations: 0,
      unverifiedVideoClaims: 0,
      hasPersonalAllegation:
        draft.safety_assessment.has_personal_allegation ||
        deterministic.defamationBackstopTriggered,
      involvesMinor: draft.safety_assessment.involves_minor,
      involvesPrivateIndividual: draft.safety_assessment.involves_private_individual,
      defamationRiskLevel: deterministic.defamationBackstopTriggered
        ? 'medium'
        : draft.safety_assessment.defamation_risk_level,
      hardExclude: deterministic.hardExcluded,
      hardExcludeReason: deterministic.hardExclusionReason,
      claims: draft.claim_ledger.map((c) => ({
        claim: c.claim,
        verdict: 'SUPPORTED' as const,
        evidence_ids: c.evidence_ids,
      })),
      requiredFixes: [...deterministic.criticalErrors],
      advisoryWarnings: [...deterministic.warnings],
    };
    const breakdown = {
      factual_precision: factCheck.criticalFailures === 0 ? 23 : 12,
      whole_story_completeness: 18,
      narrative_clarity: 14,
      neutrality_attribution: 9,
      historical_continuity: 9,
      headline_packaging: 14,
      receipt_curation: 4,
    };
    const evalRes = evaluateRubricVerdict({
      breakdown,
      criticalFailures: factCheck.criticalFailures,
      hardExclude: factCheck.hardExclude,
      revisionCount,
      maxRevisions,
    });
    return {
      factCheck,
      review: {
        totalScore: evalRes.totalScore,
        rubricBreakdown: breakdown,
        verdict: evalRes.verdict,
        editDirectives: factCheck.requiredFixes,
        missingInfoQuery: null,
        editorWarnings: [],
      },
      usage: null,
    };
  }

  const userPayload = `EDITION DATE (ET): ${editionDate}
REVISION NUMBER: ${revisionCount} / ${maxRevisions}
CONTINUITY DECISION: ${JSON.stringify(continuity)}
DETERMINISTIC VALIDATOR FINDINGS: ${JSON.stringify({
    criticalErrors: deterministic.criticalErrors,
    advisoryWarnings: deterministic.warnings,
    defamationBackstopTriggered: deterministic.defamationBackstopTriggered,
  })}

${formatPriorRevisionsForPrompt(priorRevisions)}DRAFT TO VERIFY & GRADE:
${JSON.stringify(draft)}

${renderProtectedDossierForPrompt(dossier)}`;

  const { data, usage } = await callEditorialLlmJson({
    role: 'editor',
    systemPrompt: COMBINED_VERIFY_EDIT_SYSTEM_PROMPT,
    userPayload,
    schema: CombinedVerifyAndEditSchema,
    editionDate,
    signal: abortSignal,
    titleTag: 'stage4-5-combined-verify-edit',
  });

  const unsupportedClaims = data.claims.filter((c) => c.verdict === 'UNSUPPORTED').length;
  const contradictedClaims = data.claims.filter((c) => c.verdict === 'CONTRADICTED').length;
  const speakerConflations = data.claims.filter((c) => c.verdict === 'SPEAKER_CONFLATION').length;
  const unverifiedVideoClaims = data.claims.filter(
    (c) => c.verdict === 'UNVERIFIED_VIDEO_CLAIM',
  ).length;
  const overstatedCount = data.claims.filter((c) => c.verdict === 'OVERSTATED_CERTAINTY').length;

  const criticalFailures =
    deterministic.criticalErrors.length +
    unsupportedClaims +
    contradictedClaims +
    speakerConflations +
    unverifiedVideoClaims +
    overstatedCount;

  const riskRank = { none: 0, low: 1, medium: 2, high: 3 } as const;
  const riskOrder: Array<'none' | 'low' | 'medium' | 'high'> = ['none', 'low', 'medium', 'high'];
  const combinedRiskIdx = Math.max(
    riskRank[draft.safety_assessment.defamation_risk_level],
    riskRank[data.defamation_risk_level],
    deterministic.defamationBackstopTriggered ? 2 : 0,
  );

  const hasPersonalAllegation = Boolean(
    draft.safety_assessment.has_personal_allegation ||
      data.has_personal_allegation ||
      deterministic.defamationBackstopTriggered,
  );
  const involvesMinor = Boolean(draft.safety_assessment.involves_minor || data.involves_minor);
  const involvesPrivateIndividual = Boolean(
    draft.safety_assessment.involves_private_individual || data.involves_private_individual,
  );
  const hardExclude = Boolean(
    deterministic.hardExcluded || data.hard_exclude || involvesMinor || involvesPrivateIndividual,
  );

  const factCheck: FactCheckOutput = {
    passed: criticalFailures === 0 && !hardExclude,
    criticalFailures,
    unsupportedClaims,
    contradictedClaims,
    speakerConflations,
    unverifiedVideoClaims,
    hasPersonalAllegation,
    involvesMinor,
    involvesPrivateIndividual,
    defamationRiskLevel: riskOrder[combinedRiskIdx]!,
    hardExclude,
    hardExcludeReason: data.hard_exclude_reason ?? deterministic.hardExclusionReason ?? null,
    evidenceReview: data.evidence_review,
    claims: data.claims,
    requiredFixes: Array.from(new Set([...deterministic.criticalErrors, ...data.edit_directives])),
    advisoryWarnings: [...deterministic.warnings],
  };

  const evalRes = evaluateRubricVerdict({
    breakdown: data.rubric_breakdown,
    criticalFailures,
    hardExclude,
    revisionCount,
    maxRevisions,
  });

  return {
    factCheck,
    review: {
      totalScore: evalRes.totalScore,
      rubricBreakdown: data.rubric_breakdown,
      verdict: evalRes.verdict,
      editDirectives: factCheck.requiredFixes,
      missingInfoQuery: data.missing_info_query ?? null,
      editorWarnings: data.editor_warnings,
    },
    usage,
  };
}
