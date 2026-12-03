import { z } from 'zod';
import { config } from '../../config.js';
import type { ContinuityProposal } from '../../db/schema.js';
import { headlineWordSet } from '../orchestrator.js';
import { editorialConfig } from './editorial-config.js';
import { renderProtectedDossierForPrompt } from './dossier-compiler.js';
import { callEditorialLlmJson, type LlmCallUsage } from './llm-client.js';
import type { EditorialToolProvider, EvidenceDossier, StorySeed } from './types.js';

const ContinuityJudgeSchema = z.object({
  action: z.enum([
    'append_same_day_update',
    'continue_existing_arc',
    'promote_prior_events_to_new_arc',
    'standalone_with_related_context',
    'net_new_standalone',
  ]),
  matched_event_id: z.string().uuid().nullable().optional(),
  matched_story_arc_id: z.string().uuid().nullable().optional(),
  proposed_arc_summary_update: z
    .string()
    .trim()
    .transform((s) => s.slice(0, 500))
    .nullable()
    .optional(),
  arc_status_suggestion: z.enum(['developing', 'ongoing', 'resolved']).nullable().optional(),
  proposed_new_story_arc: z
    .object({
      title: z
        .string()
        .trim()
        .min(5)
        .transform((s) => s.slice(0, 140)),
      slug_suggestion: z
        .string()
        .trim()
        .min(3)
        .transform((s) => s.slice(0, 64)),
      current_summary: z
        .string()
        .trim()
        .min(20)
        .transform((s) => s.slice(0, 500)),
      status: z.enum(['developing', 'ongoing', 'resolved']).default('ongoing'),
    })
    .nullable()
    .optional(),
  related_prior_event_ids: z
    .array(z.string().uuid())
    .nullish()
    .transform((v) => v ?? []),
  related_event_ids: z
    .array(z.string().uuid())
    .nullish()
    .transform((v) => v ?? []),
  continuity_rationale: z
    .string()
    .trim()
    .min(5)
    .transform((s) => s.slice(0, 500)),
  continuity_confidence: z
    .number()
    .min(0)
    .max(1)
    .nullish()
    .transform((v) => v ?? 0.5),
});

const CONTINUITY_SYSTEM_PROMPT = `You are the Story Continuity & Archive Editor for xhappening.com.
Compare today's developing story against the retrieved internal archive (H1..Hn: today's published events, active/recent story arcs, and past standalone published events).

Classify the relationship into EXACTLY ONE of five actions:
1. "append_same_day_update": Direct new development, response, or escalation of one of TODAY'S published events (kind="today_event"). Set matched_event_id to its exact event_id.
2. "continue_existing_arc": New day's chapter of an EXISTING story_arc (kind="story_arc", OR a past_event that already has a non-null story_arc_id). Set matched_story_arc_id and write a concise 2-sentence proposed_arc_summary_update ("Where things stand now").
3. "promote_prior_events_to_new_arc": Today's story is a DIRECT causal continuation, sequel, official response, or fallout from 1+ previously STANDALONE past events (kind="past_event" with story_arc_id=null). List their exact UUIDs in related_prior_event_ids and propose proposed_new_story_arc { title, slug_suggestion, current_summary, status }.
4. "standalone_with_related_context": Distinct story, but shares useful background with prior published event(s). Put their UUIDs in related_event_ids without merging them into a saga.
5. "net_new_standalone": Brand-new story with no meaningful archive connection.

ANTI-FALSE-MERGE GUARDRAIL (CRITICAL):
NEVER choose continue_existing_arc or promote_prior_events_to_new_arc merely because two stories share a prolific public figure, company, or league (e.g., Elon Musk, Donald Trump, OpenAI, Apple, NBA). Require explicit causal or narrative-thread continuity (same dispute, direct follow-up, response, policy/legal progression, or fallout).

Return STRICT JSON matching this EXACT schema (continuity_rationale is ALWAYS required, 1–2 concise sentences <= 400 chars):
{
  "action": "append_same_day_update | continue_existing_arc | promote_prior_events_to_new_arc | standalone_with_related_context | net_new_standalone",
  "matched_event_id": "uuid-or-null",
  "matched_story_arc_id": "uuid-or-null",
  "proposed_arc_summary_update": "string-or-null",
  "arc_status_suggestion": "developing | ongoing | resolved | null",
  "proposed_new_story_arc": null,
  "related_prior_event_ids": [],
  "related_event_ids": [],
  "continuity_rationale": "Concise 1-2 sentence explanation (<= 400 chars) of why this action was chosen.",
  "continuity_confidence": 0.9
}`;

export async function inferHistoricalContinuity(params: {
  seed: StorySeed;
  dossier: EvidenceDossier;
  tools: EditorialToolProvider;
  editionDate: string;
  abortSignal?: AbortSignal;
}): Promise<{ proposal: ContinuityProposal; usage: LlmCallUsage | null }> {
  const { seed, dossier, tools, editionDate, abortSignal } = params;

  const entityHandles = Array.from(
    new Set([
      ...seed.primaryEntities.map((e) => e.xHandle).filter((h): h is string => Boolean(h)),
      ...dossier.tweets.slice(0, 4).map((t) => t.receipt.author_handle),
    ]),
  );
  const entityNames = seed.primaryEntities.map((e) => e.name);
  const keywords = Array.from(headlineWordSet(seed.workingHeadline)).slice(0, 8);

  const historical = await tools.retrieveHistoricalCandidates({
    editionDate,
    workingHeadline: seed.workingHeadline,
    entityHandles,
    entityNames,
    keywords,
  });
  dossier.historical = historical;

  if (historical.length === 0) {
    return {
      proposal: {
        action: 'net_new_standalone',
        matched_event_id: null,
        matched_story_arc_id: null,
        arc_summary_base_updated_at: null,
        proposed_arc_summary_update: null,
        arc_status_suggestion: null,
        proposed_new_story_arc: null,
        related_prior_event_ids: [],
        related_event_ids: [],
        continuity_rationale: 'No prior matching events or active story arcs found in archive.',
        continuity_confidence: 1.0,
      },
      usage: null,
    };
  }

  // Deterministic dev fallback when OPENROUTER_API_KEY unset
  if (!config.openrouterApiKey && !config.isProd) {
    return {
      proposal: {
        action: 'net_new_standalone',
        matched_event_id: null,
        matched_story_arc_id: null,
        arc_summary_base_updated_at: null,
        proposed_arc_summary_update: null,
        arc_status_suggestion: null,
        proposed_new_story_arc: null,
        related_prior_event_ids: [],
        related_event_ids: [],
        continuity_rationale: 'Local dev fallback (OPENROUTER_API_KEY unset).',
        continuity_confidence: 0.7,
      },
      usage: null,
    };
  }

  const protectedDossier = renderProtectedDossierForPrompt(dossier);
  const userPayload = `EDITION DATE (ET): ${editionDate}
WORKING STORY SEED: ${seed.workingHeadline} (category=${seed.category})
PRIMARY ENTITIES: ${JSON.stringify(seed.primaryEntities)}

${protectedDossier}`;

  const { data, usage } = await callEditorialLlmJson({
    role: 'cluster',
    systemPrompt: CONTINUITY_SYSTEM_PROMPT,
    userPayload,
    schema: ContinuityJudgeSchema,
    editionDate,
    signal: abortSignal,
    titleTag: 'stage2b-continuity',
  });

  // Strict UUID validation against actual retrieved H* records (never trust LLM-invented UUIDs!)
  const todayEventIds = new Set(
    historical.filter((h) => h.kind === 'today_event' && h.eventId).map((h) => h.eventId!),
  );
  const pastStandaloneEventIds = new Set(
    historical
      .filter((h) => h.kind === 'past_event' && h.eventId && !h.storyArcId)
      .map((h) => h.eventId!),
  );
  const allPastEventIds = new Set(
    historical.filter((h) => h.kind === 'past_event' && h.eventId).map((h) => h.eventId!),
  );
  const arcById = new Map(
    historical
      .filter((h) => h.storyArcId)
      .map((h) => [h.storyArcId!, h]),
  );

  let action = data.action;
  const matchedEventId =
    data.matched_event_id && todayEventIds.has(data.matched_event_id)
      ? data.matched_event_id
      : null;
  let matchedStoryArcId =
    data.matched_story_arc_id && arcById.has(data.matched_story_arc_id)
      ? data.matched_story_arc_id
      : null;

  let relatedPriorEventIds = data.related_prior_event_ids.filter((id) =>
    pastStandaloneEventIds.has(id),
  );
  const relatedEventIds = Array.from(
    new Set(
      [...data.related_event_ids, ...relatedPriorEventIds].filter((id) => allPastEventIds.has(id)),
    ),
  );

  // Enforce consistency if LLM selected an action whose target UUID didn't validate
  if (action === 'append_same_day_update' && !matchedEventId) {
    action = 'net_new_standalone';
  }
  if (action === 'continue_existing_arc' && !matchedStoryArcId) {
    action = relatedEventIds.length > 0 ? 'standalone_with_related_context' : 'net_new_standalone';
  }
  if (action === 'promote_prior_events_to_new_arc' && relatedPriorEventIds.length === 0) {
    action = matchedStoryArcId
      ? 'continue_existing_arc'
      : relatedEventIds.length > 0
        ? 'standalone_with_related_context'
        : 'net_new_standalone';
  }

  // Extra anti-false-merge check: if ONLY overlap is a prolific entity and confidence < 0.85, downgrade to soft link
  const allProlific =
    entityHandles.length > 0 &&
    entityHandles.every((h) => editorialConfig.guardrails.prolificEntitiesNoAutoMerge.has(h.toLowerCase()));
  if (
    allProlific &&
    (action === 'continue_existing_arc' || action === 'promote_prior_events_to_new_arc') &&
    data.continuity_confidence < 0.85
  ) {
    action = relatedEventIds.length > 0 ? 'standalone_with_related_context' : 'net_new_standalone';
    matchedStoryArcId = null;
    relatedPriorEventIds = [];
  }

  const matchedArcMeta = matchedStoryArcId ? arcById.get(matchedStoryArcId) : undefined;

  return {
    proposal: {
      action,
      matched_event_id: matchedEventId,
      matched_story_arc_id: matchedStoryArcId,
      arc_summary_base_updated_at: matchedArcMeta?.lastUpdatedAt ?? null,
      proposed_arc_summary_update:
        action === 'continue_existing_arc' ? (data.proposed_arc_summary_update ?? null) : null,
      arc_status_suggestion:
        action === 'continue_existing_arc' ? (data.arc_status_suggestion ?? null) : null,
      proposed_new_story_arc:
        action === 'promote_prior_events_to_new_arc' ? (data.proposed_new_story_arc ?? null) : null,
      related_prior_event_ids: relatedPriorEventIds,
      related_event_ids: relatedEventIds,
      continuity_rationale: data.continuity_rationale,
      continuity_confidence: data.continuity_confidence,
    },
    usage,
  };
}
