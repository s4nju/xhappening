import crypto from 'node:crypto';
import { z } from 'zod';
import { ANNOUNCEMENT_TWEET_SPEC } from './editorial/editorial-rules.js';
import { AnnouncementTweetSchema } from './editorial/types.js';
import { config } from '../config.js';
import type { LlmCandidateDraft, SignalSourceItem } from '../db/schema.js';
import { CATEGORIES, HEAT_TIERS, toSlug, VERIFICATION_STATUSES } from '../lib/slug.js';
import { getOpenRouterProviderRouting } from './openrouter-routing.js';
import {
  parseTweetUrl,
  providerToPlatformFamily,
  type RawSignal,
} from './providers/types.js';
import {
  canSpendProviderBudget,
  PipelineConfigError,
  recordProviderFailure,
  recordProviderSuccess,
  recordProviderUsage,
} from './state.js';

export const PipelineClusterSchema = z.object({
  cluster_key: z.string().min(3).max(120),
  suggested_action: z.enum(['new_event', 'append_update']).default('new_event'),
  matched_event_id: z.string().uuid().nullable().optional(),
  matched_story_arc_id: z.string().uuid().nullable().optional(),
  has_personal_allegation: z.boolean().default(false),
  confidence_score: z.number().min(0).max(1).default(0.7),
  signal_indices: z.array(z.number().int().nonnegative()).min(1),
  draft: z.object({
    headline: z.string().min(8).max(180),
    announcement_tweet: AnnouncementTweetSchema,
    slug_suggestion: z.string().min(3).max(80),
    category: z.enum(CATEGORIES),
    verification_status: z.enum(VERIFICATION_STATUSES).optional().default('viral_discourse'),
    heat_tier: z.enum(HEAT_TIERS).optional().default('trending'),
    tldr_bullets: z.array(z.string().min(5)).min(1).max(4),
    origin_summary: z.string().min(15),
    discourse_summary: z.string().min(15),
    update_summary: z.string().nullable().optional(),
    entities: z
      .array(
        z.object({
          name: z.string().min(1),
          x_handle: z.string().nullable().optional(),
          entity_type: z.enum(['person', 'brand', 'group', 'meme']).default('person'),
          role: z.enum(['primary', 'mentioned']).default('mentioned'),
        }),
      )
      .default([]),
    candidate_tweet_urls: z.array(z.string()).default([]),
    missing_receipts: z.boolean().optional(),
  }),
});

const OpenRouterBatchSchema = z.object({
  clusters: z.array(PipelineClusterSchema).default([]),
});

export interface DraftedCluster {
  clusterHash: string;
  suggestedAction: 'new_event' | 'append_update';
  matchedEventId: string | null;
  matchedStoryArcId: string | null;
  hasPersonalAllegation: boolean;
  confidenceScore: number;
  signalSources: SignalSourceItem[];
  /** Number of independent platform families corroborating this cluster (x, reddit, google_trends, rss). */
  sourceCount: number;
  draft: LlmCandidateDraft;
}

export interface DrafterContext {
  editionDate: string;
  signals: RawSignal[];
  todayEvents: Array<{ id: string; slug: string; headline: string; category: string }>;
  todayExistingCandidates?: Array<{ headline: string; status: string }>;
  activeStoryArcs: Array<{ id: string; slug: string; title: string; currentSummary: string }>;
}

const SYSTEM_PROMPT = `You are the Viral Desk Editor for "What Happened on Twitter Today?" (xhappening.com).
Your job is to filter raw X/internet signals down to ONLY hot, controversial, high-virality, or high-search-volume stories and produce sharp, strictly factual, source-attributed editorial briefs.

STRICT EDITORIAL GUARDRAILS:
1. HIGH-POTENCY SELECTION ONLY: Skip routine world-wire updates, standard sports box scores, mundane press releases, minor product patch notes, and generic low-heat chatter. Focus on controversies, heated public clashes, viral reversals, breakout memes, and surging search-volume moments.
2. CLICKBAITY FACTUAL HEADLINES (48–68 chars, max 78): Write scroll-stopping, curiosity-driven headlines (curiosity gap, sharp irony/contrast, or high-stakes tension) with the primary famous entity, figure, or hook in the VERY FIRST 1–3 words. Use vivid verifiable verbs ("Leaks", "Pulls", "Bans", "Sues", "Deletes", "Halts", "Reverses", "Walks Back", "Cancels", "Admits"). NEVER start with weak openers ("Report:", "Users on X...", "A new...", "In a viral post..."). NEVER fabricate facts.
3. SENIOR NEWSROOM VOICE & CLEAN ATTRIBUTION: Synthesize overlapping facts into tight, natural journalism — NOT a tweet-by-tweet log ("@A noted..., @B summarized..."). Only name @handles when WHO said it matters (primary actor, official account, named journalist/outlet, or sole source of an unconfirmed claim). Use plain attribution verbs ("said", "wrote", "confirmed", "denied"), one natural date anchor (no stacked clock timestamps/ET), and strictly avoid both tabloid hype ("slammed", "blasted", "melted down", "blew up", "all-timer", "iconic", "brutally", "sparked outrage", "relentless backlash", "stan accounts", "shitposters") and AI clichés ("as of the available evidence", "sparking debate", "drawing mixed reactions", "underscoring", "it remains to be seen", "readers are watching", "took to X", "weighed in").
4. NO MIND-READING OR MOTIVE ATTRIBUTION: Never speculate about why someone posted, deleted, or responded unless they explicitly stated their reason. Rely strictly on verifiable facts and linked posts.
5. EXPLAIN THE FAULT LINE HONESTLY: In "discourse_summary", state official/counterparty responses first, then explain WHY people are arguing or sharing it without inventing fake symmetry.
6. HARD EXCLUSIONS: Completely ignore and drop stories built on sarcasm, deadpan jokes, parody/satire accounts, ironic shitposts, or fake-screenshot gags posing as real news, as well as private individuals/doxxing, minors, non-consensual content, generic crypto token shills, or routine SEO spam.
7. SAME-DAY UPDATE MATCHING: Compare every cluster against TODAY'S EXISTING EVENTS. If a cluster is a new development or response to one of today's existing events, set suggested_action="append_update", matched_event_id="<exact UUID>", and write a crisp factual update_summary.
8. NO DUPLICATE PENDING OR DISMISSED CANDIDATES: Compare every cluster against today_existing_candidates. Do NOT emit a new_event cluster if it covers a topic already in today_existing_candidates (pending, dismissed, approved, or auto_published) unless it is a major new escalation on a published event in today_existing_events.
9. MULTI-DAY STORY MATCHING: If a cluster continues one of the ACTIVE STORY ARCS, set matched_story_arc_id="<exact UUID>".
10. PERSONAL ALLEGATION SAFETY FLAG: Set has_personal_allegation=true if the story involves personal misconduct allegations, defamation risk against a named individual, or disputed accusations against an individual. (This blocks Autopilot Mode.)
11. ZERO FABRICATION: Never invent tweet quotes, metrics, or URLs. Only include tweet URLs present in the provided signals; if none exist, set missing_receipts=true.

${ANNOUNCEMENT_TWEET_SPEC}

Return STRICT JSON matching:
{
  "clusters": [
    {
      "cluster_key": "stable-kebab-topic-key",
      "suggested_action": "new_event | append_update",
      "matched_event_id": "uuid-or-null",
      "matched_story_arc_id": "uuid-or-null",
      "has_personal_allegation": false,
      "confidence_score": 0.88,
      "signal_indices": [0, 3],
      "draft": {
        "headline": "Scroll-stopping, curiosity-driven, front-loaded factual headline (48-68 chars, max 78)",
        "slug_suggestion": "short-kebab-slug",
        "category": "news_politics | pop_culture | tech_ai | creators_drama | sports | business_crypto | memes_viral",
        "verification_status": "confirmed_news | viral_discourse | unverified_rumor | debunked",
        "heat_tier": "simmering | trending | blowing_up | all_timer",
        "tldr_bullets": ["Direct 1-sentence answer to what happened", "Key stakes or why it is controversial", "Latest official status or response"],
        "origin_summary": "3-4 crisp sentences: synthesized newsroom account of what happened, one natural date anchor, concrete details/stakes, and verbatim quote only when sharp.",
        "discourse_summary": "3-4 crisp sentences: official/counterparty response in plain English, real fault line with specific arguments/voices, and a concrete closing detail.",
        "announcement_tweet": "Emoji and news in one sentence\\n\\nOne concrete consequence or revealing detail",
        "update_summary": null,
        "entities": [{ "name": "Entity", "x_handle": "@handle", "entity_type": "person|brand|group|meme", "role": "primary|mentioned" }],
        "candidate_tweet_urls": ["https://x.com/..."],
        "missing_receipts": false
      }
    }
  ]
}`;

function hashClusterKey(editionDate: string, key: string): string {
  return crypto
    .createHash('sha256')
    .update(`${editionDate}:${toSlug(key, 80)}`)
    .digest('hex')
    .slice(0, 32);
}

function extractJsonObject(raw: string): string {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) return raw.slice(first, last + 1);
  return raw.trim();
}

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'that',
  'with',
  'from',
  'this',
  'have',
  'about',
  'after',
  'over',
  'into',
  'just',
  'what',
  'when',
  'where',
  'they',
  'their',
  'says',
  'said',
  'google',
  'trends',
  'trending',
  'twitter',
]);

function tokenizeForOverlap(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return new Set(words);
}

/**
 * Pre-LLM Signal Deduplication & Ranking:
 *  - Deduplicates signals by canonical tweetId or normalized URL.
 *  - Boosts signals corroborated across independent platform families + high engagement.
 *  - Caps at top 45 signals to keep input tokens predictable (~12k-18k tokens).
 */
export function dedupAndRankSignals(signals: RawSignal[], maxSignals = 45): RawSignal[] {
  const deduped: RawSignal[] = [];
  const seenKeys = new Set<string>();

  for (const sig of signals) {
    const firstTweetId =
      sig.preHydratedReceipts?.[0]?.external_post_id ??
      (sig.candidateTweetUrls[0] ? parseTweetUrl(sig.candidateTweetUrls[0])?.id : null);
    const key = firstTweetId
      ? `tweet:${firstTweetId}`
      : `url:${sig.url.toLowerCase().replace(/\/+$/, '')}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    deduped.push(sig);
  }

  // Compute cross-platform-family corroboration bonus via shared significant tokens
  const tokenFamilies = new Map<string, Set<string>>();
  const signalTokens = deduped.map((s) => tokenizeForOverlap(`${s.title} ${s.summary.slice(0, 140)}`));

  for (const [idx, tokens] of signalTokens.entries()) {
    const family = deduped[idx]!.platformFamily;
    for (const tok of tokens) {
      let set = tokenFamilies.get(tok);
      if (!set) {
        set = new Set();
        tokenFamilies.set(tok, set);
      }
      set.add(family);
    }
  }

  const scored = deduped.map((sig, idx) => {
    const tokens = signalTokens[idx]!;
    let crossFamilyTokens = 0;
    let hasViralPlatformCorroboration = sig.platformFamily !== 'rss' || !sig.isCorroborationOnly;
    for (const tok of tokens) {
      const fams = tokenFamilies.get(tok);
      if ((fams?.size ?? 0) >= 2) {
        crossFamilyTokens += 1;
        if (fams && (fams.has('x') || fams.has('google_trends') || fams.has('reddit'))) {
          hasViralPlatformCorroboration = true;
        }
      }
    }

    // Corroboration bonus capped tightly so routine RSS overlap cannot outrank massive viral X explosions
    const corroborationBonus = Math.min(crossFamilyTokens, 4) * 14;
    const rawMetric = sig.searchTrafficVolume ?? sig.engagementMetric ?? (sig.isCorroborationOnly ? 20 : 100);
    const engagementScore = Math.log10(Math.max(10, rawMetric)) * 22;

    // Controversy / Ratio bonus (high reply-to-like ratio = active friction / backlash / ratio)
    const ratio = sig.replyToLikeRatio ?? 0;
    const controversyBonus =
      ratio >= 0.4 ? 28 : ratio >= 0.2 ? 18 : ratio >= 0.1 ? 9 : 0;

    // Breakout velocity bonus (fast-rising engagement per hour)
    const velocity = sig.engagementVelocity ?? 0;
    const velocityBonus =
      velocity >= 20_000 ? 24 : velocity >= 5_000 ? 15 : velocity >= 1_500 ? 8 : 0;

    // High Google Search volume bonus
    const searchVol = sig.searchTrafficVolume ?? 0;
    const searchDemandBonus =
      searchVol >= 500_000 ? 32 : searchVol >= 100_000 ? 22 : searchVol >= 50_000 ? 12 : 0;

    const providerBonus =
      sig.platformFamily === 'x'
        ? 16
        : sig.platformFamily === 'google_trends'
          ? 18
          : sig.platformFamily === 'reddit'
            ? 10
            : 4;
    const receiptBonus = (sig.preHydratedReceipts?.length ?? 0) > 0 ? 8 : 0;

    // Dampen standalone mainstream world-wire RSS items that lack viral X/Trends/Reddit heat
    const corroborationOnlyPenalty = sig.isCorroborationOnly && !hasViralPlatformCorroboration ? -55 : 0;

    return {
      sig,
      score:
        corroborationBonus +
        engagementScore +
        controversyBonus +
        velocityBonus +
        searchDemandBonus +
        providerBonus +
        receiptBonus +
        corroborationOnlyPenalty,
    };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxSignals).map((item) => item.sig);
}

function buildMockClusters(ctx: DrafterContext): DraftedCluster[] {
  const topSignals = ctx.signals.slice(0, 2);
  return topSignals.map((sig) => {
    const slug = toSlug(sig.title, 56);
    const hasTweetUrls = sig.candidateTweetUrls.length > 0;
    return {
      clusterHash: hashClusterKey(ctx.editionDate, `${sig.provider}-${slug}`),
      suggestedAction: 'new_event',
      matchedEventId: null,
      matchedStoryArcId: null,
      hasPersonalAllegation: false,
      confidenceScore: 0.78,
      signalSources: [
        {
          provider: sig.provider,
          url: sig.url,
          title: sig.title,
          score: 0.78,
        },
      ],
      sourceCount: 1,
      draft: {
        headline: sig.title.slice(0, 120),
        announcement_tweet: `🔎 ${sig.title.slice(0, 120)}\n\nHere’s what we know so far.`,
        slug_suggestion: slug,
        category: sig.categoryHint ?? 'memes_viral',
        verification_status: 'viral_discourse',
        heat_tier: 'trending',
        tldr_bullets: [
          sig.summary.slice(0, 180),
          `Surfaced via ${sig.provider} during local dev mock clustering (set OPENROUTER_API_KEY for live ${config.draftLlmModel} synthesis).`,
        ],
        origin_summary: `According to signals detected on ${sig.provider}, ${sig.summary}`,
        discourse_summary:
          'Online communities debated the development across replies and threads while awaiting further primary receipts.',
        entities: [],
        candidate_tweet_urls: sig.candidateTweetUrls,
        missing_receipts: !hasTweetUrls,
      },
    };
  });
}

export async function clusterAndDraftSignals(ctx: DrafterContext): Promise<DraftedCluster[]> {
  if (ctx.signals.length === 0) return [];

  if (!config.openrouterApiKey) {
    if (config.isProd) {
      throw new PipelineConfigError(
        'OPENROUTER_API_KEY is missing — required to cluster signals and draft stories in production.',
      );
    }
    console.log(
      `[pipeline:drafter] OPENROUTER_API_KEY unset in dev; running mock clusterer (model: ${config.draftLlmModel}).`,
    );
    return buildMockClusters(ctx);
  }

  const budget = await canSpendProviderBudget('openrouter', { usageDate: ctx.editionDate });
  if (!budget.allowed) {
    console.warn(
      `[pipeline:drafter] OpenRouter daily cap reached ($${budget.spentUsd.toFixed(4)} / $${budget.capUsd.toFixed(2)}); skipping draft.`,
    );
    return [];
  }

  const rankedSignals = dedupAndRankSignals(ctx.signals, 45);

  const userPayload = {
    edition_date: ctx.editionDate,
    today_existing_events: ctx.todayEvents,
    today_existing_candidates: (ctx.todayExistingCandidates ?? []).slice(0, 40),
    active_story_arcs: ctx.activeStoryArcs,
    raw_signals: rankedSignals.map((s, idx) => ({
      index: idx,
      provider: s.provider,
      platform_family: s.platformFamily,
      category_hint: s.categoryHint ?? null,
      title: s.title.slice(0, 160),
      summary: s.summary.slice(0, 280),
      url: s.url,
      candidate_tweet_urls: s.candidateTweetUrls.slice(0, 4),
      engagement_metric: s.engagementMetric ?? null,
    })),
  };

  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.openrouterApiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://xhappening.com',
        'X-Title': 'xhappening-api wire drafter',
      },
      body: JSON.stringify({
        model: config.draftLlmModel,
        provider: getOpenRouterProviderRouting(config.draftLlmModel),
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify(userPayload) },
        ],
      }),
      signal: AbortSignal.timeout(60_000),
    });

    if (!response.ok) {
      const errText = (await response.text()).slice(0, 300);
      await recordProviderFailure('openrouter', `HTTP ${response.status}: ${errText}`);
      console.error(`[pipeline:drafter] OpenRouter failed (${response.status}): ${errText}`);
      return [];
    }

    const body = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_cost?: number;
      };
    };

    const promptTokens = body.usage?.prompt_tokens ?? 12_000;
    const completionTokens = body.usage?.completion_tokens ?? 2_000;
    const estimatedCostUsd =
      typeof body.usage?.total_cost === 'number'
        ? body.usage.total_cost
        : (promptTokens / 1_000_000) * 0.1 + (completionTokens / 1_000_000) * 0.6;

    await recordProviderUsage({
      provider: 'openrouter',
      usageDate: ctx.editionDate,
      requests: 1,
      inputTokens: promptTokens,
      outputTokens: completionTokens,
      estimatedCostUsd,
    });

    const rawContent = body.choices?.[0]?.message?.content ?? '';
    const parsedJson = JSON.parse(extractJsonObject(rawContent)) as unknown;
    const validated = OpenRouterBatchSchema.safeParse(parsedJson);

    if (!validated.success) {
      await recordProviderFailure('openrouter', 'Zod validation failed on draft response');
      console.error('[pipeline:drafter] Zod validation failed:', validated.error.flatten());
      return [];
    }

    await recordProviderSuccess('openrouter');

    const validEventIds = new Set(ctx.todayEvents.map((e) => e.id));
    const validArcIds = new Set(ctx.activeStoryArcs.map((a) => a.id));

    return validated.data.clusters.map((cluster) => {
      const matchedSignals = cluster.signal_indices
        .map((idx) => rankedSignals[idx])
        .filter((s): s is RawSignal => Boolean(s));

      // Count independent PLATFORM FAMILIES (x, reddit, google_trends, rss),
      // so two X providers (e.g. twitterapi_io + grok_x_search) NEVER count as 2 sources.
      const distinctPlatformFamilies = new Set(
        matchedSignals.map((s) => providerToPlatformFamily(s.provider)),
      );

      const sources: SignalSourceItem[] = matchedSignals.map((s) => ({
        provider: s.provider,
        url: s.url,
        title: s.title,
        score: cluster.confidence_score,
      }));

      const tweetUrls = Array.from(
        new Set([
          ...cluster.draft.candidate_tweet_urls,
          ...matchedSignals.flatMap((s) => s.candidateTweetUrls),
        ]),
      );

      const safeMatchedEventId =
        cluster.matched_event_id && validEventIds.has(cluster.matched_event_id)
          ? cluster.matched_event_id
          : null;
      const safeMatchedArcId =
        cluster.matched_story_arc_id && validArcIds.has(cluster.matched_story_arc_id)
          ? cluster.matched_story_arc_id
          : null;

      return {
        clusterHash: hashClusterKey(ctx.editionDate, cluster.cluster_key),
        suggestedAction:
          cluster.suggested_action === 'append_update' && safeMatchedEventId
            ? 'append_update'
            : 'new_event',
        matchedEventId: safeMatchedEventId,
        matchedStoryArcId: safeMatchedArcId,
        hasPersonalAllegation: cluster.has_personal_allegation,
        confidenceScore: cluster.confidence_score,
        signalSources: sources,
        sourceCount: Math.max(distinctPlatformFamilies.size, sources.length > 0 ? 1 : 0),
        draft: {
          ...cluster.draft,
          verification_status: cluster.draft.verification_status ?? 'viral_discourse',
          heat_tier: cluster.draft.heat_tier ?? 'trending',
          candidate_tweet_urls: tweetUrls,
          missing_receipts: tweetUrls.length === 0 || Boolean(cluster.draft.missing_receipts),
        },
      };
    });
  } catch (err) {
    await recordProviderFailure('openrouter', err instanceof Error ? err.message : String(err));
    console.error('[pipeline:drafter] Unexpected error:', err);
    return [];
  }
}
