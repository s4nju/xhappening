import crypto from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import type { LlmCandidateDraft, SignalSourceItem } from '../db/schema.js';
import { CATEGORIES, HEAT_TIERS, toSlug, VERIFICATION_STATUSES } from '../lib/slug.js';
import type { RawSignal } from './providers/types.js';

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
    slug_suggestion: z.string().min(3).max(80),
    category: z.enum(CATEGORIES),
    verification_status: z.enum(VERIFICATION_STATUSES),
    heat_tier: z.enum(HEAT_TIERS),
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
  sourceCount: number;
  draft: LlmCandidateDraft;
}

export interface DrafterContext {
  editionDate: string;
  signals: RawSignal[];
  todayEvents: Array<{ id: string; slug: string; headline: string; category: string }>;
  activeStoryArcs: Array<{ id: string; slug: string; title: string; currentSummary: string }>;
}

const SYSTEM_PROMPT = `You are the senior wire desk editor for "What Happened on Twitter Today?" (xhappening.com).
Your job is to cluster raw internet/X signals into clean, structured editorial candidates.

STRICT EDITORIAL GUARDRAILS:
1. ATTRIBUTION-FIRST NEUTRALITY: Never state unproven accusations as fact. Always attribute ("Viral posts accused...", "In a post on X, @handle claimed...", "Users debated...").
2. HARD EXCLUSIONS: Completely ignore and drop stories involving private individuals/doxxing, minors, non-consensual content, generic crypto token shills, or routine SEO spam.
3. SAME-DAY ESCALATION MATCHING: Compare every cluster against TODAY'S EXISTING EVENTS. If a cluster is a new twist, response, or escalation to one of today's existing events, set suggested_action="append_update", matched_event_id="<exact UUID>", and write a crisp update_summary.
4. MULTI-DAY SAGA MATCHING: If a cluster continues one of the ACTIVE STORY ARCS, set matched_story_arc_id="<exact UUID>".
5. PERSONAL ALLEGATION SAFETY FLAG: Set has_personal_allegation=true if the story involves personal misconduct allegations, defamation risk, interpersonal creator drama, or unverified accusations against an individual. (This blocks Autopilot Mode.)
6. ZERO FABRICATION: Never invent tweet quotes, metrics, or URLs. Only include tweet URLs present in the provided signals; if none exist, set missing_receipts=true.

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
        "headline": "Neutral wire headline under 95 chars",
        "slug_suggestion": "short-kebab-slug",
        "category": "news_politics | pop_culture | tech_ai | creators_drama | sports | business_crypto | memes_viral",
        "verification_status": "confirmed_news | viral_discourse | unverified_rumor | debunked",
        "heat_tier": "simmering | trending | blowing_up | all_timer",
        "tldr_bullets": ["Bullet 1", "Bullet 2"],
        "origin_summary": "Neutral 2-3 sentence origin explanation.",
        "discourse_summary": "Neutral 2-3 sentence summary of how Twitter/X split.",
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

function buildMockClusters(ctx: DrafterContext): DraftedCluster[] {
  // Deterministic local dev fallback grouping up to 2 top signals when OPENROUTER_API_KEY is unset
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
    console.log(
      `[pipeline:drafter] OPENROUTER_API_KEY unset; running local dev mock clusterer (model configured: ${config.draftLlmModel}).`,
    );
    return buildMockClusters(ctx);
  }

  const userPayload = {
    edition_date: ctx.editionDate,
    today_existing_events: ctx.todayEvents,
    active_story_arcs: ctx.activeStoryArcs,
    raw_signals: ctx.signals.slice(0, 40).map((s, idx) => ({
      index: idx,
      provider: s.provider,
      category_hint: s.categoryHint ?? null,
      title: s.title,
      summary: s.summary.slice(0, 350),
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
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify(userPayload) },
        ],
      }),
      signal: AbortSignal.timeout(45_000),
    });

    if (!response.ok) {
      console.error(
        `[pipeline:drafter] OpenRouter failed (${response.status}): ${await response.text()}`,
      );
      return [];
    }

    const body = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const rawContent = body.choices?.[0]?.message?.content ?? '';
    const parsedJson = JSON.parse(extractJsonObject(rawContent)) as unknown;
    const validated = OpenRouterBatchSchema.safeParse(parsedJson);

    if (!validated.success) {
      console.error('[pipeline:drafter] Zod validation failed:', validated.error.flatten());
      return [];
    }

    const validEventIds = new Set(ctx.todayEvents.map((e) => e.id));
    const validArcIds = new Set(ctx.activeStoryArcs.map((a) => a.id));

    return validated.data.clusters.map((cluster) => {
      const matchedSignals = cluster.signal_indices
        .map((idx) => ctx.signals[idx])
        .filter((s): s is RawSignal => Boolean(s));

      const distinctProviders = new Set(matchedSignals.map((s) => s.provider));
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
        sourceCount: Math.max(distinctProviders.size, sources.length > 0 ? 1 : 0),
        draft: {
          ...cluster.draft,
          candidate_tweet_urls: tweetUrls,
          missing_receipts: tweetUrls.length === 0 || Boolean(cluster.draft.missing_receipts),
        },
      };
    });
  } catch (err) {
    console.error('[pipeline:drafter] Unexpected error:', err);
    return [];
  }
}
