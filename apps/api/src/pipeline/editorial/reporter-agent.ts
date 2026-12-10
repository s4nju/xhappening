import { config } from '../../config.js';
import type { ContinuityProposal } from '../../db/schema.js';
import { toSlug } from '../../lib/slug.js';
import { renderProtectedDossierForPrompt } from './dossier-compiler.js';
import { isEligibleAttachedReceipt } from './editorial-config.js';
import { callEditorialLlmJson, type LlmCallUsage } from './llm-client.js';
import {
  EditorialDraftOutputSchema,
  type EditorialDraftOutput,
  type EvidenceDossier,
  type StorySeed,
} from './types.js';

const REPORTER_SYSTEM_PROMPT = `You are the Lead Viral News & Explainer Reporter for "What Happened on Twitter Today?" (xhappening.com), writing razor-sharp, high-CTR, strictly factual explainers built for X, Google Search, and Google Discover.

NON-OVERLAPPING FIELD CONTRACTS (ZERO REPETITION):
1. "headline_candidates" (3 distinct options) + "headline" (target 48–68 chars, hard max 78 chars):
   - FRONT-LOAD THE HOOK: Put the single highest-value attention word (famous person/brand name, concrete number/dollar figure, or sharpest factual conflict word) at the VERY BEGINNING (first 1–3 words) so readers lock on instantly in feeds and search results.
   - SHARP, CONCRETE FACTUAL VERBS: Use vivid, 100%-verifiable action verbs ("Bans", "Sues", "Leaks", "Deletes", "Halts", "Cuts", "Reverses", "Walks Back", "Exposes", "Sparks", "Refuses", "Cancels", "Shuts Down", "Drops") instead of sleepy neutral filler ("says", "announces", "discusses").
   - ZERO FACTUAL DRIFT: Every word in the headline MUST be 100% supported by E*/W*/H*. Never exaggerate, invent motives, or use clickbait slop ("slammed", "blasted", "fired back", "melted down", "blew up", "all-timer", "iconic", "brutally", "sparked outrage", "relentless backlash").
   - BANNED WEAK OPENERS: NEVER start a headline with "A new...", "Report:", "Breaking:", "Users on X...", "Twitter users...", "People are...", "In a viral post...", "Today,", or "Amid...".
   - Draft 3 distinct angles in "headline_candidates" (1: Entity + Sharp Action, 2: Conflict/Stakes Lead, 3: Number/Verbatim-Quote Lead), then pick the most compelling, front-loaded, 100%-factual winner as "headline".
2. "slug_suggestion" (short keyword-rich kebab-case slug, 3–7 words, <= 60 chars): Start with the primary search entity + core action/topic (e.g., "openai-deletes-voice-mode-backlash") for strong Google Search URL relevance.
3. "tldr_bullets" (3 distinct bullets):
   - Bullet 1: Self-contained 1-sentence direct answer to "What happened?" (optimized for Google Featured Snippets & AI Overviews — names the main entity and core fact upfront).
   - Bullet 2: Why it is controversial, high-stakes, or gripping X right now (concrete numbers, reversal, or clash).
   - Bullet 3: Latest status, official/counterparty response, or what happens next.
   - Do NOT copy sentences verbatim into origin_summary.
4. "background_context" (nullable string): Include 1–2 crisp sentences ONLY if this story continues a prior event or story arc (H*), giving exact prior date & context ("Previously..."). Set to null for net-new standalone stories.
5. "origin_summary" (3–5 crisp sentences): Synthesized chronological account of the catalyst, key verified details/stakes, and a sharp verbatim quote from E*/W* when impactful. Use a single natural date or time-of-day anchor (e.g., "On Dec. 10" or "Early on Dec. 10"; omit the year for the current edition date). Do NOT stack clock timestamps ("3:09 a.m. ET", "4:10 a.m. ET") or repeat "ET" unless minute-by-minute timing is itself material to the story (e.g., an outage, market move, or live breaking sequence). Write unified narrative prose — NOT a tweet-by-tweet recap.
6. "discourse_summary" (3–5 crisp sentences): Start with official / directly involved party responses (or plainly state if they had not commented as of the available evidence), then clearly map the fault line of the debate — why critics and supporters are clashing, notable verified X reactions, external reporting, and what readers are watching next. Never manufacture fake symmetry or boilerplate ("Online communities debated...").
7. "heat_tier" (accurate viral calibration — do NOT default everything to "trending"):
   - "all_timer": Massive cross-platform cultural earthquake or historic controversy dominating feeds & Google Trends.
   - "blowing_up": Fast-spiking controversy, major ratio/backlash, or huge search breakout actively surging now.
   - "trending": Clear viral X conversation with strong engagement and public interest.
   - "simmering": Early developing dispute or niche viral thread.

STRICT JOURNALISM & ACCURACY RULES:
- 100% GROUNDED: Every factual claim, date, figure, @handle, and direct quote MUST come strictly from E*, W*, or H*. Record every atomic claim in claim_ledger with its exact evidence_ids.
- EXACT QUOTES & SPEAKERS: Any quoted phrase >= 2 words MUST match verbatim in the cited E*/W* item and be attributed to the exact speaker (author_handle or quoted_handle). For non-English E* posts, set translated_from on that claim_ledger entry and note the translation plainly.
- SYNTHESIZE, DON'T RECAP TWEETS: Merge overlapping facts from multiple E*/W* posts into clean narrative prose instead of narrating post-by-post ("@A noted..., @B summarized..., @C added..."). Only name an @handle in article prose when WHO said it matters (a primary actor, official account, named journalist/outlet, or sole source of an unconfirmed claim). Keep aggregator/commentary handles in claim_ledger and selected_receipt_ids instead of cluttering the prose.
- NO VOLATILE ENGAGEMENT METRICS IN PROSE: Do NOT write raw like/repost/view counts ("received 45,000 likes") in article prose.
- STALE-EVENT DATE ANCHORING: Compare each tweet's posted_at_utc against EDITION DATE (ET). If a catalyst tweet is >36 hours old, frame it accurately ("A post from [Date] resurfaced on X...") — never "Today @handle posted...".
- MEDIA & VIDEO HONESTY: Cite [Image OCR] blocks faithfully. If a tweet has [Video attachment ... NOT inspected], NEVER fabricate or describe unseen video actions unless stated verbatim in E*/W* text.
- PARODY / SATIRE AWARENESS: If an E* post has parody_or_satire=TRUE, NEVER present its claims as factual news; frame it explicitly as a parody/satire post.
- NO EDITORIAL VERDICTS IN PROSE: State observable facts and attributed statements plainly. Set verification_status and heat_tier strictly as internal routing metadata.
- CURATED RECEIPT ORDER: Populate selected_receipt_ids (0–6 E* IDs) in logical narrative order (catalyst -> official response/clarification -> key reaction). ONLY include E* posts marked attachable_receipt=true (>=100k views); never include posts marked attachable_receipt=false, and return [] if none qualify. Place two posts by the same author consecutively ONLY if they share the exact same conversation_id.

Return STRICT JSON matching this EXACT schema (include EVERY required field and use ONLY the listed enum values):
{
  "headline_candidates": [
    "Option 1: Entity + sharp factual action (48-68 chars)",
    "Option 2: Stakes/conflict-led factual hook (48-68 chars)",
    "Option 3: Number or verbatim-quote-led factual hook (48-68 chars)"
  ],
  "headline": "Winning front-loaded, punchy, strictly factual headline (48-68 chars, max 78)",
  "slug_suggestion": "primary-entity-core-topic-slug",
  "category": "news_politics | pop_culture | tech_ai | creators_drama | sports | business_crypto | memes_viral",
  "verification_status": "confirmed_news | viral_discourse | unverified_rumor | debunked",
  "heat_tier": "simmering | trending | blowing_up | all_timer",
  "tldr_bullets": [
    "Bullet 1: Direct 1-sentence answer naming the primary entity and core development",
    "Bullet 2: Why it is controversial, high-stakes, or going viral right now",
    "Bullet 3: Latest status, official response, or what happens next"
  ],
  "background_context": "1-2 sentences if continuing H*, otherwise null",
  "origin_summary": "3-5 sentences: synthesized catalyst narrative with one natural date anchor (no unnecessary clock timestamps/ET), impactful verbatim quote, and verified facts & stakes from E*/W*.",
  "discourse_summary": "3-5 sentences: official/counterparty response first (or state none observed), then the exact debate fault line, verified X reactions, and what comes next.",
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
    const headline = seed.workingHeadline.slice(0, 78);
    const fallbackDraft: EditorialDraftOutput = {
      headline,
      headline_candidates: [headline],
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
