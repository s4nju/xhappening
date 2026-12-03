import { config } from '../../config.js';
import type { ContinuityProposal } from '../../db/schema.js';
import { toSlug } from '../../lib/slug.js';
import { renderProtectedDossierForPrompt } from './dossier-compiler.js';
import { callEditorialLlmJson, type LlmCallUsage } from './llm-client.js';
import {
  EditorialDraftOutputSchema,
  type EditorialDraftOutput,
  type EvidenceDossier,
  type StorySeed,
} from './types.js';

const REPORTER_SYSTEM_PROMPT = `You are the Lead Wire Reporter for "What Happened on Twitter Today?" (xhappening.com), writing AP/Reuters/Economist-caliber daily news briefs.

NON-OVERLAPPING FIELD CONTRACTS (ZERO REPETITION):
1. "headline" (<= 92 chars): Crisp, active-voice wire headline stating WHO did WHAT and WHY IT MATTERS. Never use tabloid verbs ("slammed", "blasted", "fired back", "melted down", "blew up", "ratioed", "all-timer", "iconic", "brutally", "sparked outrage", "relentless backlash", "quietly", "caught") or verdict labels ("debunked", "misleading").
2. "tldr_bullets" (2–3 distinct bullets): Executive 10-second scan — (1) core development, (2) essential context/stakes, (3) latest status or official response. Do NOT copy sentences verbatim into origin_summary.
3. "background_context" (nullable string): Include 1–2 crisp sentences ONLY if this story continues a prior event or story arc (H*), giving exact prior date & context ("Previously..."). Set to null for net-new standalone stories.
4. "origin_summary" (2–4 sentences): Chronological account of the exact catalyst, verified date/time anchor (US Eastern Time), short verbatim quote when impactful, and verified facts from E* and W*.
5. "discourse_summary" (2–4 sentences): Start with official / directly involved party responses (or plainly state if they had not commented as of the available evidence), then summarize notable verified X reactions and external reporting. Never manufacture fake two-sided symmetry or boilerplate ("Online communities debated...").

STRICT JOURNALISM & ACCURACY RULES:
- 100% GROUNDED: Every factual claim, date, figure, @handle, and direct quote MUST come strictly from E*, W*, or H*. Record every atomic claim in claim_ledger with its exact evidence_ids.
- EXACT QUOTES & SPEAKERS: Any quoted phrase >= 2 words MUST match verbatim in the cited E*/W* item and be attributed to the exact speaker (author_handle or quoted_handle). For non-English E* posts, set translated_from on that claim_ledger entry and note the translation plainly.
- NO VOLATILE ENGAGEMENT METRICS IN PROSE: Do NOT write raw like/repost/view counts ("received 45,000 likes") in article prose.
- STALE-EVENT DATE ANCHORING: Compare each tweet's posted_at_utc against EDITION DATE (ET). If a catalyst tweet is >36 hours old, frame it accurately ("A post from [Date] resurfaced on X...") — never "Today @handle posted...".
- MEDIA & VIDEO HONESTY: Cite [Image OCR] blocks faithfully. If a tweet has [Video attachment ... NOT inspected], NEVER fabricate or describe unseen video actions unless stated verbatim in E*/W* text.
- PARODY / SATIRE AWARENESS: If an E* post has parody_or_satire=TRUE, NEVER present its claims as factual news; frame it explicitly as a parody/satire post.
- NO EDITORIAL VERDICTS IN PROSE: State observable facts and attributed statements plainly. Set verification_status and heat_tier strictly as internal routing metadata.
- CURATED RECEIPT ORDER: Populate selected_receipt_ids (1–6 E* IDs) in logical narrative order (catalyst -> official response/clarification -> key reaction). Place two posts by the same author consecutively ONLY if they share the exact same conversation_id.

Return STRICT JSON matching this EXACT schema (include EVERY required field and use ONLY the listed enum values):
{
  "headline": "Crisp active-voice wire headline (<= 92 chars)",
  "slug_suggestion": "short-kebab-case-slug",
  "category": "news_politics | pop_culture | tech_ai | creators_drama | sports | business_crypto | memes_viral",
  "verification_status": "confirmed_news | viral_discourse | unverified_rumor | debunked",
  "heat_tier": "simmering | trending | blowing_up | all_timer",
  "tldr_bullets": [
    "Bullet 1: core development",
    "Bullet 2: essential context or stakes",
    "Bullet 3: latest status or official response"
  ],
  "background_context": "1-2 sentences if continuing H*, otherwise null",
  "origin_summary": "2-4 sentences: chronological catalyst, ET date/time anchor, verbatim quote if impactful, verified facts from E*/W*.",
  "discourse_summary": "2-4 sentences: official/counterparty response first (or state none observed), then notable verified X reactions and external reporting.",
  "update_summary": "Concise update summary if continuity.action is append_same_day_update, otherwise null",
  "selected_receipt_ids": ["E1", "E2"],
  "entities": [
    {
      "name": "Entity Name",
      "x_handle": "@handle-or-null",
      "entity_type": "person | brand | group | meme",
      "role": "primary | mentioned",
      "short_bio_suggestion": "Brief neutral identifier or null"
    }
  ],
  "claim_ledger": [
    {
      "claim": "Atomic factual assertion from the draft",
      "evidence_ids": ["E1"],
      "claim_type": "fact | direct_quote | attribution | timeline | metric | historical_link",
      "speaker_handle": "@handle-or-null",
      "translated_from": "ISO-639-1 code (e.g. es, ja) or null"
    }
  ],
  "safety_assessment": {
    "has_personal_allegation": false,
    "involves_minor": false,
    "involves_private_individual": false,
    "defamation_risk_level": "none | low | medium | high",
    "rationale": "Brief 1-sentence legal/safety rationale"
  }
}`;

export async function draftStoryBrief(params: {
  seed: StorySeed;
  dossier: EvidenceDossier;
  continuity: ContinuityProposal;
  editionDate: string;
  revisionDirectives?: string[];
  previousDraft?: EditorialDraftOutput | null;
  steerInstruction?: string | null;
  abortSignal?: AbortSignal;
}): Promise<{ draft: EditorialDraftOutput; usage: LlmCallUsage | null }> {
  const {
    seed,
    dossier,
    continuity,
    editionDate,
    revisionDirectives,
    previousDraft,
    steerInstruction,
    abortSignal,
  } = params;

  // Deterministic local dev fallback when OPENROUTER_API_KEY is unset
  if (!config.openrouterApiKey && !config.isProd) {
    const firstTweet = dossier.tweets[0];
    const headline = seed.workingHeadline.slice(0, 92);
    const fallbackDraft: EditorialDraftOutput = {
      headline,
      slug_suggestion: toSlug(headline, 56),
      category: seed.category,
      verification_status: 'viral_discourse',
      heat_tier: 'trending',
      tldr_bullets: [
        firstTweet
          ? `${firstTweet.receipt.author_handle} posted on X regarding ${headline}.`
          : `Signals surfaced regarding ${headline}.`,
        'Drafted in local dev fallback mode (set OPENROUTER_API_KEY for live GPT-6.2 synthesis).',
      ],
      background_context: null,
      origin_summary: firstTweet
        ? `In a post on X, ${firstTweet.receipt.author_handle} shared updates related to ${headline}.`
        : `Multiple signals pointed to ${headline} on ${editionDate}.`,
      discourse_summary:
        'Directly involved parties had not issued additional public comments in the captured posts.',
      update_summary:
        continuity.action === 'append_same_day_update'
          ? `New posts from ${firstTweet?.receipt.author_handle ?? 'X users'} added further developments.`
          : null,
      selected_receipt_ids: dossier.tweets.slice(0, 4).map((t) => t.id),
      entities: seed.primaryEntities.map((e, i) => ({
        name: e.name,
        x_handle: e.xHandle,
        entity_type: 'person',
        role: i === 0 ? 'primary' : 'mentioned',
        short_bio_suggestion: null,
      })),
      claim_ledger: firstTweet
        ? [
            {
              claim: `${firstTweet.receipt.author_handle} posted about ${headline}.`,
              evidence_ids: [firstTweet.id],
              claim_type: 'attribution',
              speaker_handle: firstTweet.receipt.author_handle,
              translated_from: null,
            },
          ]
        : [],
      safety_assessment: {
        has_personal_allegation: false,
        involves_minor: false,
        involves_private_individual: false,
        defamation_risk_level: 'none',
        rationale: 'Local dev mock draft.',
      },
    };
    return { draft: fallbackDraft, usage: null };
  }

  const protectedDossier = renderProtectedDossierForPrompt(dossier);

  const sections = [
    `EDITION DATE (US Eastern Time): ${editionDate}`,
    `WORKING TOPIC: ${seed.workingHeadline} (suggested category: ${seed.category})`,
    `CONTINUITY CONTEXT: ${JSON.stringify(continuity)}`,
    steerInstruction ? `HUMAN EDITOR STEER INSTRUCTION: ${steerInstruction}` : null,
    previousDraft && revisionDirectives && revisionDirectives.length > 0
      ? `REVISION MODE — FIX EVERY DIRECTIVE BELOW STRICTLY:\n${revisionDirectives
          .map((d, i) => `${i + 1}. ${d}`)
          .join('\n')}\n\nPREVIOUS DRAFT TO REVISE:\n${JSON.stringify(previousDraft)}`
      : null,
    protectedDossier,
  ].filter(Boolean);

  const { data, usage } = await callEditorialLlmJson({
    role: 'writer',
    systemPrompt: REPORTER_SYSTEM_PROMPT,
    userPayload: sections.join('\n\n'),
    schema: EditorialDraftOutputSchema,
    editionDate,
    signal: abortSignal,
    titleTag: revisionDirectives ? 'stage3-reporter-revise' : 'stage3-reporter-draft',
  });

  return { draft: data, usage };
}
