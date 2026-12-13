import { synthesisBrief } from './readiness.js';
import { config } from '../../config.js';
import type { ContinuityProposal } from '../../db/schema.js';
import { toSlug } from '../../lib/slug.js';
import { renderProtectedDossierForPrompt } from './dossier-compiler.js';
import { isEligibleAttachedReceipt } from './editorial-config.js';
import {
  ANNOUNCEMENT_TWEET_SPEC,
  REPORTER_GOLD_FEW_SHOT_EXAMPLE,
  SHARED_ATTRIBUTION_CONTRACT,
  SHARED_FIELD_OWNERSHIP_CONTRACT,
  SHARED_HEADLINE_CONTRACT,
  SHARED_NO_COMMENT_CONTRACT,
} from './editorial-rules.js';
import { callEditorialLlmJson, type LlmCallUsage } from './llm-client.js';
import {
  EditorialDraftOutputSchema,
  type EditorialDraftOutput,
  type EvidenceDossier,
  type StorySeed,
} from './types.js';

const REPORTER_SYSTEM_PROMPT = `You are a Senior Desk Editor & Reporter for "What Happened on Twitter Today?" (xhappening.com), writing authoritative, tightly edited news briefs for smart readers who want the real story fast — Reuters factual discipline meets Axios brevity and The Verge's fluency with internet culture.

NEWSROOM VOICE & ANTI-AI CRAFT:
- WRITE LIKE A HUMAN EDITOR, NOT A SUMMARY BOT: Vary sentence length naturally (mix crisp 10–14 word sentences with fuller analytical ones). Lead with concrete facts, actions, and people — never meta-commentary about "the discourse" or "the internet."
- BAN AI CLICHÉS & SYNTHETIC SYNTAX: Never write "sparking debate", "reigniting debate", "drawing mixed reactions", "swift pushback", "added fuel to", "sent shockwaves", "underscoring broader concerns", "highlighting the tension", "raises questions about", "it remains to be seen", "readers are watching", "It's not just X — it's Y", stacked em-dashes, or tacked-on participial clauses ("..., underscoring X while sparking Y").

${SHARED_ATTRIBUTION_CONTRACT}

${SHARED_NO_COMMENT_CONTRACT}

${SHARED_HEADLINE_CONTRACT}

${SHARED_FIELD_OWNERSHIP_CONTRACT}

PRE-WRITE FACT PARTITIONING (OUTPUT "fact_plan" FIRST):
Before writing prose, fill "fact_plan" first to assign each fact to ONE section so there is zero verbatim recycling between Quick Summary, Previously, How it started, and Responses:
- "primary_hook_entity": The single most recognizable person, brand, or franchise to front-load in the headline.
- "verified_hook_angle": The exact verified tension/news hook backed by E*/W*.
- "prior_history_from_H_or_W": Concise prior history from H* or W* (earlier dates/events/releases), or null if genuinely net-new.
- "official_response_found": true if an official/counterparty statement appears in E*/W*, otherwise false.
- "origin_exclusive_details": 2–4 concrete facts/numbers/quotes reserved for origin_summary (not copy-pasted in tldr_bullets).
- "response_exclusive_details": 2–4 concrete reactions/follow-ups reserved for discourse_summary (not copy-pasted in tldr_bullets).

ADDITIONAL FIELD SPECS:
- "headline_candidates": Draft 3 distinct, 100%-verifiable front-loaded options (48–68 chars): (1) sharp contrast/tension, (2) concrete number/detail or verbatim quote, (3) direct punchy action lead. Pick the single strongest, strictly accurate winner as "headline".
- "slug_suggestion": Short keyword-rich kebab-case slug, 3–7 words, <= 60 chars, starting with primary search entity + core action/topic.
- "heat_tier" (accurate viral calibration — do NOT default everything to "trending"):
  - "all_timer": Massive cross-platform cultural earthquake or historic controversy dominating feeds & Google Trends.
  - "blowing_up": Fast-spiking controversy, major ratio/backlash, or huge search breakout actively surging now.
  - "trending": Clear viral X conversation with strong engagement and public interest.
  - "simmering": Early developing dispute or niche viral thread.

STRICT JOURNALISM & ACCURACY RULES:
- 100% GROUNDED: Every factual claim, date, figure, @handle, and direct quote MUST come strictly from E*, W*, or H*. Record key atomic claims in claim_ledger with exact evidence_ids.
- EXACT QUOTES & SPEAKERS: Any quoted phrase >= 2 words MUST match verbatim in the cited E*/W* item. On direct_quote claim_ledger entries, set speaker_handle to the actual speaker's handle only if that handle authored/quoted the cited E* tweet; when a news/clip outlet quotes a third party from an interview/stream, cite both the E* and W* IDs (or set speaker_handle to null if the speaker didn't author the tweet). For non-English E* posts, set translated_from and note the translation plainly.
- NO VOLATILE ENGAGEMENT METRICS IN PROSE: Never write raw like/repost/view counts ("received 45,000 likes") in article prose.
- STALE-EVENT DATE ANCHORING: Compare each tweet's posted_at_utc against EDITION DATE (ET). If a catalyst tweet is >36 hours old, frame it accurately ("A post from [Date] resurfaced on X...") — never "Today @handle posted...".
- MEDIA & VIDEO HONESTY: Cite [Image OCR] blocks faithfully. If a tweet has [Video attachment ... NOT inspected], NEVER describe unseen video actions unless stated verbatim in E*/W* text.
- SARCASM, JOKES & SATIRE CHECK (CRITICAL): Evaluate the actual tone, absurdity, exaggeration, meme format, and replies of every E* post — not just parody_or_satire=TRUE. Never report a joke, sarcasm, rage-bait comedy, fake screenshot, or satire as real news; flag it in safety_assessment.rationale ("Sarcasm/joke post, not real news").
- NO EDITORIAL VERDICTS IN PROSE: State observable facts and attributed statements plainly.
- CURATED RECEIPT ORDER: Populate selected_receipt_ids (0–6 E* IDs) in logical narrative order (catalyst -> official response -> key reaction). ONLY include E* posts marked attachable_receipt=true (>=100k views, or >=10k views with >=5% likes:views ratio); return [] if none qualify. Place two posts by the same author consecutively ONLY if they share the exact same conversation_id.

${ANNOUNCEMENT_TWEET_SPEC}

${REPORTER_GOLD_FEW_SHOT_EXAMPLE}

Return STRICT JSON matching this EXACT schema (output "fact_plan" FIRST, include EVERY required field, and use ONLY the listed enum values):
{
  "fact_plan": {
    "primary_hook_entity": "Primary recognizable entity/brand",
    "verified_hook_angle": "Verified tension or news angle",
    "prior_history_from_H_or_W": "Prior history from H* or W*, or null",
    "official_response_found": false,
    "origin_exclusive_details": ["Detail 1", "Detail 2"],
    "response_exclusive_details": ["Reaction 1", "Reaction 2"]
  },
  "headline_candidates": [
    "Option 1: Sharp contrast / tension lead (48-68 chars)",
    "Option 2: Concrete number or verbatim-quote lead (48-68 chars)",
    "Option 3: Direct punchy action lead (48-68 chars)"
  ],
  "headline": "Winning front-loaded, factually exact, scroll-stopping headline (48-68 chars, max 78)",
  "slug_suggestion": "primary-entity-core-topic-slug",
  "category": "news_politics | pop_culture | tech_ai | creators_drama | sports | business_crypto | memes_viral",
  "verification_status": "confirmed_news | viral_discourse | unverified_rumor | debunked",
  "heat_tier": "simmering | trending | blowing_up | all_timer",
  "tldr_bullets": [
    "Bullet 1: Direct plain-English answer naming the primary entity and core development",
    "Bullet 2: Concrete stakes, surprise, or point of friction",
    "Bullet 3: Current status, official response, or real next milestone"
  ],
  "background_context": "1-2 crisp sentences of prior history from H* or W*, otherwise null",
  "origin_summary": "3-5 sentences: synthesized newsroom narrative with one natural date anchor, concrete details/stakes, and verbatim quote only when impactful.",
  "discourse_summary": "3-5 sentences: official/counterparty response (or one plain no-comment line), real fault line with specific arguments/voices, and concrete closing detail.",
  "update_summary": "Concise update summary if continuity.action is append_same_day_update, otherwise null",
  "announcement_tweet": "Emoji and news in one sentence\\n\\nOne concrete consequence or revealing detail",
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
    const headline = seed.workingHeadline.slice(0, 78);
    const fallbackDraft: EditorialDraftOutput = {
      headline,
      headline_candidates: [headline],
      announcement_tweet: `🔎 ${headline}\n\nHow did this start?`,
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
      selected_receipt_ids: dossier.tweets
        .filter((t) => isEligibleAttachedReceipt(t.receipt))
        .slice(0, 4)
        .map((t) => t.id),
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
    synthesisBrief(seed, dossier, continuity.action === 'append_same_day_update'),
    `CONTINUITY CONTEXT: ${JSON.stringify(continuity)}`,
    steerInstruction ? `HUMAN EDITOR STEER INSTRUCTION: ${steerInstruction}` : null,
    previousDraft && revisionDirectives && revisionDirectives.length > 0
      ? `REVISION MODE — TARGETED SURGICAL FIX:
Keep every factual detail, quote, and clean sentence from PREVIOUS DRAFT that already works. Fix ONLY the specific issues listed below without introducing unsupported claims, new overstatements, or verbatim cross-section copy-paste:
${revisionDirectives.map((d, i) => `${i + 1}. ${d}`).join('\n')}

PREVIOUS DRAFT TO REVISE:
${JSON.stringify(previousDraft)}`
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
