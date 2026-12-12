import { EvidenceReviewSchema, EVIDENCE_REVIEW_RULE } from './readiness.js';
import { z } from 'zod';
import { config } from '../../config.js';
import type { ContinuityProposal } from '../../db/schema.js';
import { renderProtectedDossierForPrompt } from './dossier-compiler.js';
import { editorialConfig } from './editorial-config.js';
import {
  SHARED_ATTRIBUTION_CONTRACT,
  SHARED_HEADLINE_CONTRACT,
  SHARED_NO_COMMENT_CONTRACT,
} from './editorial-rules.js';
import { callEditorialLlmJson, type LlmCallUsage } from './llm-client.js';
import type {
  DeterministicAuditResult,
  EditorialDraftOutput,
  EvidenceDossier,
  FactCheckOutput,
} from './types.js';

function normalizeForQuoteMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[“”„‟]/g, '"')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/\[[^\]]*\]/g, ' ') // Allow editorial [bracketed] clarifiers
    .replace(/\.{3}|…/g, ' ')
    .replace(/[^a-z0-9'@\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractQuotedPhrases(text: string): string[] {
  const results: string[] = [];
  const normalized = text.replace(/[“”]/g, '"');
  for (const m of normalized.matchAll(/"([^"\n]{3,240})"/g)) {
    const phrase = (m[1] ?? '').trim();
    const wordCount = phrase.split(/\s+/).filter(Boolean).length;
    if (wordCount >= 2) {
      results.push(phrase);
    }
  }
  return results;
}

function extractNumericTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const m of text.matchAll(/(?:\$?\d[\d,]*(?:\.\d+)?(?:\s?(?:%|percent|billion|million|thousand|[BMK]\b))?)/gi)) {
    const raw = (m[0] ?? '').trim();
    const digits = raw.replace(/\D/g, '');
    // Ignore tiny single-digit ordinals ("2 posts", "3 days") while checking years, prices, %, multi-digit figures
    if (digits.length >= 2 || raw.includes('$') || raw.includes('%')) {
      tokens.push(raw);
    }
  }
  return Array.from(new Set(tokens));
}

function parseNumericMagnitude(raw: string): number | null {
  const cleaned = raw.toLowerCase().replace(/[$,\s]/g, '');
  const m = cleaned.match(/^(\d+(?:\.\d+)?)(%|percent|billion|million|thousand|b|m|k)?$/);
  if (!m?.[1]) return null;
  let val = Number.parseFloat(m[1]);
  if (!Number.isFinite(val)) return null;
  const unit = m[2] ?? '';
  if (unit === 'b' || unit === 'billion') val *= 1_000_000_000;
  else if (unit === 'm' || unit === 'million') val *= 1_000_000;
  else if (unit === 'k' || unit === 'thousand') val *= 1_000;
  return val;
}

/**
 * Layer 4A: Zero-Cost Hard-Enforced Deterministic Grounding, Style & Safety Gate.
 */
export function runDeterministicAudit(params: {
  draft: EditorialDraftOutput;
  dossier: EvidenceDossier;
  continuity: ContinuityProposal;
}): DeterministicAuditResult {
  const { draft, dossier, continuity } = params;
  const criticalErrors: string[] = [];
  const warnings: string[] = [];
  const quoteMismatches: string[] = [];

  const allProse = [
    draft.headline,
    ...draft.tldr_bullets,
    draft.background_context ?? '',
    draft.origin_summary,
    draft.discourse_summary,
    draft.update_summary ?? '',
    draft.announcement_tweet ?? '',
  ]
    .filter(Boolean)
    .join('\n');

  // 1. Headline length, front-loaded hook check & raw t.co link check
  if (draft.headline.length > 78) {
    warnings.push(
      `Headline exceeds 78 chars (${draft.headline.length}). Tighten to 48–68 chars for Google SERP/Discover and front-load the primary hook.`,
    );
  }
  if (editorialConfig.guardrails.weakHeadlineOpenersRegex.test(draft.headline.trim())) {
    warnings.push(
      `Headline opens with a weak/filler phrase ("${draft.headline.slice(0, 28)}..."). Front-load the highest-value entity, figure, or factual action word in the first 1–3 words.`,
    );
  }
  const LEADING_ARTICLES = new Set(['the', 'a', 'an']);
  const entitySignificantTokens = (name: string): string[] =>
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\s'-]/g, ' ')
      .split(/\s+/)
      .filter((tok) => tok.length >= 3 && !LEADING_ARTICLES.has(tok));

  const primaryEntities = draft.entities.filter((e) => e.role === 'primary');
  if (primaryEntities.length > 0) {
    const openingSlice = draft.headline
      .split(/\s+/)
      .slice(0, 4)
      .join(' ')
      .toLowerCase();
    // Accept front-loading any primary entity OR any brand/group entity (e.g. "UFC", "Simpsons", "Goose Game")
    const frontLoadCandidates = [
      ...primaryEntities,
      ...draft.entities.filter(
        (e) => e.role !== 'primary' && (e.entity_type === 'brand' || e.entity_type === 'group'),
      ),
    ];
    const hasFrontLoadedEntity = frontLoadCandidates.some((e) => {
      const tokens = entitySignificantTokens(e.name).slice(0, 3);
      const handleNoAt = e.x_handle?.replace(/^@/, '').toLowerCase() ?? '';
      return (
        tokens.some((tok) => openingSlice.includes(tok)) ||
        (handleNoAt.length >= 3 && openingSlice.includes(handleNoAt))
      );
    });
    const hasFrontLoadedNumber = /\d/.test(openingSlice);
    if (!hasFrontLoadedEntity && !hasFrontLoadedNumber) {
      warnings.push(
        `Headline buries the primary entity (${primaryEntities[0]!.name}) past the opening words; front-load the main subject or concrete hook at the very start.`,
      );
    }
  }
  if (/https?:\/\/t\.co\//i.test(allProse)) {
    criticalErrors.push('Raw shortened t.co URL appeared in editorial prose.');
  }

  // 2. Selected Receipt IDs Integrity
  const validTweetIds = new Set(dossier.tweets.map((t) => t.id));
  for (const rid of draft.selected_receipt_ids) {
    if (!validTweetIds.has(rid)) {
      criticalErrors.push(`Selected receipt ID "${rid}" does not exist in Evidence Dossier.`);
    }
  }

  // 3. Handle Verification (every @handle in prose must exist in Dossier or seed/archive)
  const knownHandles = new Set<string>();
  for (const t of dossier.tweets) {
    knownHandles.add(t.receipt.author_handle.toLowerCase());
    if (t.receipt.quoted_handle) knownHandles.add(t.receipt.quoted_handle.toLowerCase());
    for (const m of t.receipt.content_snapshot.matchAll(/@([A-Za-z0-9_]{1,15})/g)) {
      knownHandles.add(`@${m[1]!.toLowerCase()}`);
    }
    if (t.imageOcrNote) {
      for (const m of t.imageOcrNote.matchAll(/@([A-Za-z0-9_]{1,15})/g)) {
        knownHandles.add(`@${m[1]!.toLowerCase()}`);
      }
    }
  }
  for (const w of dossier.webArticles) {
    for (const m of `${w.title} ${w.excerpt}`.matchAll(/@([A-Za-z0-9_]{1,15})/g)) {
      knownHandles.add(`@${m[1]!.toLowerCase()}`);
    }
  }
  for (const h of dossier.historical) {
    for (const hh of h.entityHandles) knownHandles.add(hh.toLowerCase());
  }

  for (const m of allProse.matchAll(/@([A-Za-z0-9_]{1,15})/g)) {
    const h = `@${m[1]!.toLowerCase()}`;
    if (knownHandles.size > 0 && !knownHandles.has(h)) {
      criticalErrors.push(`Unverified handle "${h}" mentioned in prose but absent from Dossier.`);
    }
  }

  // 4. Exact Quote & Speaker Alignment (>= 2 words)
  const evidenceTextById = new Map<string, string>();
  const evidenceRawTextById = new Map<string, string>();
  const evidenceSpeakersById = new Map<string, Set<string>>();
  for (const t of dossier.tweets) {
    const combined = [
      t.receipt.content_snapshot,
      t.receipt.quoted_snapshot ?? '',
      t.imageOcrNote ?? '',
    ].join(' ');
    evidenceRawTextById.set(t.id, combined);
    evidenceTextById.set(t.id, normalizeForQuoteMatch(combined));
    const speakers = new Set<string>([t.receipt.author_handle.toLowerCase()]);
    if (t.receipt.quoted_handle) speakers.add(t.receipt.quoted_handle.toLowerCase());
    evidenceSpeakersById.set(t.id, speakers);
  }
  for (const w of dossier.webArticles) {
    const combined = `${w.title} ${w.excerpt}`;
    evidenceRawTextById.set(w.id, combined);
    evidenceTextById.set(w.id, normalizeForQuoteMatch(combined));
  }
  for (const h of dossier.historical) {
    const combined = `${h.titleOrHeadline} ${h.summary}`;
    evidenceRawTextById.set(h.id, combined);
    evidenceTextById.set(h.id, normalizeForQuoteMatch(combined));
  }

  const allEvidenceCorpusRaw = Array.from(evidenceRawTextById.values()).join(' ');
  const hasTranslatedNonEnglishClaim = draft.claim_ledger.some(
    (c) => Boolean(c.translated_from && c.translated_from.toLowerCase() !== 'en'),
  );

  for (const phrase of extractQuotedPhrases(allProse)) {
    const normPhrase = normalizeForQuoteMatch(phrase);
    if (!normPhrase) continue;

    // Split on ellipsis/bracket removals into contiguous segments that must exist
    const segments = normPhrase
      .split(/\s{2,}/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 4);

    const matchedIds: string[] = [];
    for (const [eid, normBody] of evidenceTextById) {
      if (
        (segments.length > 0 && segments.every((seg) => normBody.includes(seg))) ||
        normBody.includes(normPhrase)
      ) {
        matchedIds.push(eid);
      }
    }

    if (matchedIds.length === 0) {
      if (hasTranslatedNonEnglishClaim) {
        warnings.push(
          `Quoted phrase "${phrase}" did not verbatim-match English text (routed to Stage 4B translation check).`,
        );
      } else {
        quoteMismatches.push(phrase);
        criticalErrors.push(
          `Quote mismatch: "${phrase}" does not appear verbatim in any cited E*/W*/H* evidence.`,
        );
      }
    }
  }

  // Speaker alignment check on direct_quote claims in claim_ledger
  const entityNameTokensByHandle = new Map<string, string[]>();
  for (const ent of draft.entities) {
    if (!ent.x_handle) continue;
    const h = ent.x_handle.toLowerCase().startsWith('@')
      ? ent.x_handle.toLowerCase()
      : `@${ent.x_handle.toLowerCase()}`;
    entityNameTokensByHandle.set(h, entitySignificantTokens(ent.name));
  }

  for (const claim of draft.claim_ledger) {
    if (claim.claim_type === 'direct_quote' && claim.speaker_handle) {
      const targetHandle = claim.speaker_handle.toLowerCase().startsWith('@')
        ? claim.speaker_handle.toLowerCase()
        : `@${claim.speaker_handle.toLowerCase()}`;
      const tweetCites = claim.evidence_ids.filter((id) => id.startsWith('E'));
      const hasWebCite = claim.evidence_ids.some((id) => id.startsWith('W'));
      if (tweetCites.length > 0) {
        const speakerFound = tweetCites.some((id) => evidenceSpeakersById.get(id)?.has(targetHandle));
        if (!speakerFound) {
          // If an outlet/clip tweet quotes a named person in text (or a W* article backs it),
          // avoid false-positive criticalError and let Stage 4B verify speaker attribution.
          const targetTokens = entityNameTokensByHandle.get(targetHandle) ?? [];
          const handleBare = targetHandle.replace(/^@/, '');
          const mentionedInCitedTweetText = tweetCites.some((id) => {
            const body = evidenceTextById.get(id) ?? '';
            return (
              body.includes(handleBare) ||
              targetTokens.some((tok) => tok.length >= 4 && body.includes(tok))
            );
          });
          if (hasWebCite || mentionedInCitedTweetText) {
            warnings.push(
              `Speaker check: quote attributed to ${targetHandle} appears via secondary/outlet citation (${claim.evidence_ids.join(',')}); verify speaker wording.`,
            );
          } else {
            criticalErrors.push(
              `Speaker conflation: quote attributed to ${targetHandle} is not authored/quoted by that handle in cited ${tweetCites.join(',')}.`,
            );
          }
        }
      }
    }
  }

  // 5. Numeric / Currency / Percentage Grounding & Volatile Engagement Ban
  if (
    /\b\d[\d,.]*\s*(?:k|m|thousand|million)?\s*(?:likes|retweets|reposts|views|bookmarks|replies)\b/i.test(
      allProse,
    )
  ) {
    warnings.push(
      'Prose mentions volatile live engagement counts (likes/views/reposts); remove engagement metrics from article copy.',
    );
  }

  // Extract from RAW evidence text so commas ("62,980") and decimals ("1.6 million") stay intact!
  const evidenceNumbers = extractNumericTokens(allEvidenceCorpusRaw)
    .map(parseNumericMagnitude)
    .filter((n): n is number => n !== null);
  const editionYear = Number.parseInt(dossier.editionDate.slice(0, 4), 10);
  const editionDay = Number.parseInt(dossier.editionDate.slice(8, 10), 10);
  // Strip @handles (e.g. @Awk20000) and URLs before checking prose numbers
  const proseWithoutHandlesOrUrls = allProse
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/@[A-Za-z0-9_]{1,20}/g, ' ');

  for (const rawNum of extractNumericTokens(proseWithoutHandlesOrUrls)) {
    const val = parseNumericMagnitude(rawNum);
    if (val === null) continue;
    if (val === editionYear || val === editionDay) continue; // Edition date anchor allowed
    if (evidenceNumbers.length === 0) continue;

    const matched = evidenceNumbers.some((evVal) => {
      if (evVal === val) return true;
      if (evVal === 0) return false;
      return Math.abs(evVal - val) / Math.abs(evVal) <= 0.025; // ±2.5% rounding tolerance
    });
    if (!matched) {
      warnings.push(
        `Numeric figure "${rawNum}" in prose could not be matched directly in Dossier text; verify accuracy.`,
      );
    }
  }

  // 6. Banned Tabloid / Slop / Editorial Verdict Lexicon Check
  const lowerProse = allProse.toLowerCase();
  for (const banned of editorialConfig.guardrails.bannedTabloidLexicon) {
    const rx = new RegExp(`\\b${banned.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (rx.test(allProse)) {
      warnings.push(`Banned sensational/verdict term "${banned}" found in prose.`);
    }
  }
  for (const bp of editorialConfig.guardrails.bannedBoilerplatePhrases) {
    if (lowerProse.includes(bp)) {
      warnings.push(`Banned boilerplate phrase "${bp}" found in prose.`);
    }
  }

  // 7. UUID Continuity Consistency Check
  const validHistoricalEventIds = new Set(
    dossier.historical.map((h) => h.eventId).filter((id): id is string => Boolean(id)),
  );
  const validHistoricalArcIds = new Set(
    dossier.historical.map((h) => h.storyArcId).filter((id): id is string => Boolean(id)),
  );
  if (continuity.matched_event_id && !validHistoricalEventIds.has(continuity.matched_event_id)) {
    criticalErrors.push('Continuity matched_event_id does not exist in retrieved H* records.');
  }
  if (
    continuity.matched_story_arc_id &&
    !validHistoricalArcIds.has(continuity.matched_story_arc_id)
  ) {
    criticalErrors.push('Continuity matched_story_arc_id does not exist in retrieved H* records.');
  }

  // 8. Deterministic Defamation & Legal Safety Backstop (Immune to Prompt Injection!)
  const safetyScanCorpus = [
    allProse,
    ...dossier.tweets.slice(0, 4).map((t) => t.receipt.content_snapshot),
  ].join('\n');
  const defamationBackstopTriggered =
    editorialConfig.guardrails.defamationBackstopRegex.test(safetyScanCorpus);

  const hardExcluded = Boolean(
    draft.safety_assessment.involves_minor || draft.safety_assessment.involves_private_individual,
  );
  const hardExclusionReason = draft.safety_assessment.involves_minor
    ? 'involves_minor'
    : draft.safety_assessment.involves_private_individual
      ? 'involves_private_individual'
      : null;

  return {
    passed: criticalErrors.length === 0 && !hardExcluded,
    criticalErrors,
    warnings,
    quoteMismatches,
    defamationBackstopTriggered,
    hardExcluded,
    hardExclusionReason,
  };
}

const FactCheckLlmSchema = z.object({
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
  required_fixes: z
    .array(z.string())
    .nullish()
    .transform((v) => v ?? []),
});

const FACT_CHECKER_SYSTEM_PROMPT = `You are an Adversarial Newspaper Fact-Checker & Legal Standards Auditor (independent from the Reporter).

YOUR PROCESS:
1. INDEPENDENT DECOMPOSITION: Ignore the Reporter's self-reported claim_ledger for completeness. Decompose EVERY sentence of headline, tldr_bullets, background_context, origin_summary, discourse_summary, update_summary, and announcement_tweet into atomic factual assertions.
2. AUDIT EVERY ASSERTION strictly against the <ev_*> Evidence Dossier:
   - SUPPORTED: Directly substantiated by cited E*/W*/H*.
   - PARTIALLY_SUPPORTED: Core is true but minor nuance missing.
   - UNSUPPORTED: Asserted in draft without backing in E*/W*/H*.
   - CONTRADICTED: Directly contradicted or retracted by a newer E*/W* item in the Dossier.
   - OVERSTATED_CERTAINTY: Disputed allegation, unconfirmed leak/rumor, or opinion stated as settled fact without attribution. (Do NOT flag clean, unattributed prose for undisputed facts directly verified in an official statement, product listing, filing, or Tier-1/2 news report.)
   - SPEAKER_CONFLATION: Quote or claim attributed to the wrong person/handle.
   - UNVERIFIED_VIDEO_CLAIM: Describes video action not stated in text when E* is marked [Video attachment ... NOT inspected].
3. CHECK DATE ANCHORING: If the primary E* tweet posted_at_utc is >36 hours before EDITION DATE (ET), flag if the draft falsely implies it was posted "today".
4. SARCASM, JOKES & SATIRE KILL SWITCH (CRITICAL): Do NOT rely only on parody_or_satire=TRUE. Inspect tone, exaggeration, meme templates, reply context, and lack of independent corroboration. If a primary E* post is sarcasm, deadpan humor, irony, parody, satire, or a prank/shitpost, flag UNSUPPORTED/CONTRADICTED if the draft treats it as real news — AND set hard_exclude=true with hard_exclude_reason="Sarcasm/satire/joke post mistaken for news" whenever the core story is just a joke/sarcastic post rather than a real news event.
${EVIDENCE_REVIEW_RULE}
5. INDEPENDENT LEGAL SAFETY AUDIT: Independently assess has_personal_allegation, involves_minor, involves_private_individual, defamation_risk_level, and hard_exclude (true for minors, private non-public individual doxxing, non-consensual content, crypto spam, or sarcasm/satire/joke posts mistaken for real news).

${SHARED_NO_COMMENT_CONTRACT}

${SHARED_HEADLINE_CONTRACT}

${SHARED_ATTRIBUTION_CONTRACT}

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
  "required_fixes": []
}`;

export async function runCrossModelFactCheck(params: {
  draft: EditorialDraftOutput;
  dossier: EvidenceDossier;
  deterministic: DeterministicAuditResult;
  editionDate: string;
  abortSignal?: AbortSignal;
}): Promise<{ result: FactCheckOutput; usage: LlmCallUsage | null }> {
  const { draft, dossier, deterministic, editionDate, abortSignal } = params;

  if (!config.openrouterApiKey && !config.isProd) {
    return {
      result: {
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
      },
      usage: null,
    };
  }

  const protectedDossier = renderProtectedDossierForPrompt(dossier);
  const userPayload = `EDITION DATE (ET): ${editionDate}
DETERMINISTIC VALIDATOR FINDINGS: ${JSON.stringify({
    criticalErrors: deterministic.criticalErrors,
    advisoryWarnings: deterministic.warnings,
    defamationBackstopTriggered: deterministic.defamationBackstopTriggered,
  })}

DRAFT TO AUDIT:
${JSON.stringify({
  headline: draft.headline,
  tldr_bullets: draft.tldr_bullets,
  background_context: draft.background_context ?? null,
  origin_summary: draft.origin_summary,
  discourse_summary: draft.discourse_summary,
  announcement_tweet: draft.announcement_tweet,
  update_summary: draft.update_summary ?? null,
  selected_receipt_ids: draft.selected_receipt_ids,
  claim_ledger: draft.claim_ledger,
})}

${protectedDossier}`;

  const { data, usage } = await callEditorialLlmJson({
    role: 'verifier',
    systemPrompt: FACT_CHECKER_SYSTEM_PROMPT,
    userPayload,
    schema: FactCheckLlmSchema,
    editionDate,
    signal: abortSignal,
    titleTag: 'stage4b-factcheck',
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

  return {
    result: {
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
      hardExcludeReason:
        data.hard_exclude_reason ??
        deterministic.hardExclusionReason ??
        (involvesMinor
          ? 'involves_minor'
          : involvesPrivateIndividual
            ? 'involves_private_individual'
            : null),
      evidenceReview: data.evidence_review,
      claims: data.claims,
      requiredFixes: Array.from(new Set([...deterministic.criticalErrors, ...data.required_fixes])),
      advisoryWarnings: [...deterministic.warnings],
    },
    usage,
  };
}
