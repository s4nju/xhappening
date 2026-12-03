import { z } from 'zod';
import { config } from '../../config.js';
import type { ContinuityProposal } from '../../db/schema.js';
import { renderProtectedDossierForPrompt } from './dossier-compiler.js';
import { editorialConfig } from './editorial-config.js';
import { callEditorialLlmJson, type LlmCallUsage } from './llm-client.js';
import type {
  ChiefEditorOutput,
  DeterministicAuditResult,
  EditorialDraftOutput,
  EvidenceDossier,
  FactCheckOutput,
} from './types.js';

const RubricBreakdownSchema = z.object({
  factual_precision: z.number().min(0).max(25),
  whole_story_completeness: z.number().min(0).max(20),
  narrative_clarity: z.number().min(0).max(15),
  neutrality_attribution: z.number().min(0).max(15),
  historical_continuity: z.number().min(0).max(10),
  headline_packaging: z.number().min(0).max(10),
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

const CHIEF_EDITOR_SYSTEM_PROMPT = `You are the Chief Editor of a flagship newspaper wire desk (AP/Reuters/NYT standards) reviewing a Reporter's draft and the Fact-Checker's audit.

Score the draft strictly on a 7-Dimension 100-Point Rubric:
1. factual_precision (0..25): Every claim grounded, zero quote/date/number drift, clean incorporation of fact-check findings.
2. whole_story_completeness (0..20): Answers who/what/when/why/what-next; includes counterparty/official response or states plainly none was available.
3. narrative_clarity (0..15): Crisp, engaging newspaper prose; zero repetition between tldr_bullets and origin_summary; active voice; zero fluff.
4. neutrality_attribution (0..15): Zero tabloid verbs, zero mind-reading, zero editorial verdicts, fair attributed framing.
5. historical_continuity (0..10): Accurately connects to prior events/sagas when relevant (and abstains from false merges); clear background_context.
6. headline_packaging (0..10): Specific, accurate, engaging <=92-char wire headline; accurate beat category & entities.
7. receipt_curation (0..5): Best 1–6 primary posts in logical order (catalyst -> response -> reaction), clean thread grouping.

BE STRICT. Do not inflate scores. If the draft fails any factual check, cap factual_precision <= 14.
If score < 88, emit concrete line-level edit_directives AND (only if an external fact/response is genuinely missing) a short missing_info_query (e.g., "@handle" or targeted search phrase).

Return STRICT JSON matching this EXACT schema:
{
  "rubric_breakdown": {
    "factual_precision": 23,
    "whole_story_completeness": 18,
    "narrative_clarity": 14,
    "neutrality_attribution": 14,
    "historical_continuity": 9,
    "headline_packaging": 9,
    "receipt_curation": 4
  },
  "edit_directives": [],
  "missing_info_query": null,
  "editor_warnings": []
}`;

const COMBINED_VERIFY_EDIT_SYSTEM_PROMPT = `You are an independent Cross-Model Adversarial Fact-Checker AND Newspaper Chief Editor (AP/Reuters/NYT standards).
Perform BOTH audits thoroughly in one structured pass:

PART 1 — INDEPENDENT FACT-CHECK & LEGAL SAFETY:
- Decompose EVERY sentence of headline, tldr_bullets, background_context, origin_summary, discourse_summary, and update_summary into atomic factual assertions and audit each against <ev_*> Dossier blocks.
- Flag UNSUPPORTED, CONTRADICTED, OVERSTATED_CERTAINTY, SPEAKER_CONFLATION, or UNVERIFIED_VIDEO_CLAIM.
- Check 36-hour stale-event date anchoring vs EDITION DATE (ET) and parody_or_satire framing.
- Independently assess has_personal_allegation, involves_minor, involves_private_individual, defamation_risk_level, and hard_exclude.

PART 2 — 7-DIMENSION 100-POINT CHIEF EDITOR RUBRIC:
1. factual_precision (0..25)
2. whole_story_completeness (0..20)
3. narrative_clarity (0..15)
4. neutrality_attribution (0..15)
5. historical_continuity (0..10)
6. headline_packaging (0..10)
7. receipt_curation (0..5)

If ANY critical fact failure exists, cap factual_precision <= 14. Emit concrete line-level edit_directives and optional missing_info_query when score < 88.
Keep your reasoning concise and output compact JSON (at most 15 atomic claims; keep each claim/note <= 140 chars).

Return STRICT JSON matching this EXACT schema:
{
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
    "neutrality_attribution": 14,
    "historical_continuity": 9,
    "headline_packaging": 9,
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
  abortSignal?: AbortSignal;
}): Promise<{ review: ChiefEditorOutput; usage: LlmCallUsage | null }> {
  const { draft, dossier, continuity, factCheck, editionDate, revisionCount, maxRevisions, abortSignal } =
    params;

  if (!config.openrouterApiKey && !config.isProd) {
    const breakdown = {
      factual_precision: factCheck.criticalFailures === 0 ? 23 : 12,
      whole_story_completeness: 18,
      narrative_clarity: 14,
      neutrality_attribution: 14,
      historical_continuity: 9,
      headline_packaging: 9,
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

DRAFT:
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
      requiredFixes: [...deterministic.criticalErrors, ...deterministic.warnings],
    };
    const breakdown = {
      factual_precision: factCheck.criticalFailures === 0 ? 23 : 12,
      whole_story_completeness: 18,
      narrative_clarity: 14,
      neutrality_attribution: 14,
      historical_continuity: 9,
      headline_packaging: 9,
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
    warnings: deterministic.warnings,
    defamationBackstopTriggered: deterministic.defamationBackstopTriggered,
  })}

DRAFT TO VERIFY & GRADE:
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
    claims: data.claims,
    requiredFixes: Array.from(
      new Set([...deterministic.criticalErrors, ...deterministic.warnings, ...data.edit_directives]),
    ),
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
