import { z } from 'zod';
import { config } from '../../config.js';
import type { ContinuityProposal } from '../../db/schema.js';
import {
  addEnrichedTweetToDossier,
  addWebArticleToDossier,
  renderProtectedDossierForPrompt,
} from './dossier-compiler.js';
import { editorialConfig } from './editorial-config.js';
import { sanitizeXHandleForLookup } from './enrichment-utils.js';
import { callEditorialLlmJson, type LlmCallUsage } from './llm-client.js';
import { validateExternalArticleUrl } from './safe-fetch.js';
import type { EditorialToolProvider, EvidenceDossier, StorySeed } from './types.js';

const ClampedReasonSchema = z
  .string()
  .trim()
  .transform((s) => s.slice(0, 160))
  .default('');

const ToolCallSchema = z.discriminatedUnion('tool', [
  z.object({
    tool: z.literal('search_x_posts'),
    query: z
      .string()
      .trim()
      .min(3)
      .transform((s) => s.slice(0, 200)),
    reason: ClampedReasonSchema,
  }),
  z.object({
    tool: z.literal('lookup_x_user_recent'),
    handle: z
      .string()
      .trim()
      .min(2)
      .transform((s) => s.slice(0, 30)),
    reason: ClampedReasonSchema,
  }),
  z.object({
    tool: z.literal('search_web_news'),
    query: z
      .string()
      .trim()
      .min(3)
      .transform((s) => s.slice(0, 160)),
    reason: ClampedReasonSchema,
  }),
  z.object({
    tool: z.literal('fetch_article_excerpt'),
    url: z.string().trim().url(),
    reason: ClampedReasonSchema,
  }),
  z.object({
    tool: z.literal('search_internal_archive'),
    event_id: z.string().trim().uuid(),
    reason: ClampedReasonSchema,
  }),
]);

const InvestigationPlanSchema = z.object({
  sufficient: z.boolean().default(false),
  unanswered_questions: z
    .array(z.string())
    .nullish()
    .transform((v) => (v ?? []).slice(0, 4)),
  tool_calls: z
    .array(ToolCallSchema)
    .nullish()
    .transform((v) => (v ?? []).slice(0, 3)),
});

const INVESTIGATOR_SYSTEM_PROMPT = `You are an Investigative Field Reporter for xhappening.com preparing a complete Evidence Dossier before writing a newspaper brief.
Review the currently collected tweets (E*), web articles (W*), and internal archive items (H*).

Your goal: fill ONLY genuine journalistic gaps so the Reporter has real primary-source material on Pass 1 (not duplicate aggregator recaps):
- Primary artifact or origin catalyst (original post, official blog/statement, product listing, court filing, or the earliest breaking thread — prefer primary sources over aggregator accounts like @WatcherGuru, @DiscussingFilm, @Wario64, @PopBase)
- Official/counterparty response (ALWAYS check whether the named person, company, league, or spokesperson commented, apologized, clarified, or denied — run lookup_x_user_recent or search_web_news if missing!)
- Essential prior history / background (earlier controversies, release announcements, or prior policy moves that belong in the article's "Previously" box)
- Independent Tier-1/2 news corroboration and concrete context (hard numbers, dates, sharp reaction from a recognizable journalist or industry figure)
- Prior archive detail (if H* references a linked prior event whose deeper receipts matter)
- Sarcasm / hoax sanity check (if a viral claim sounds absurd, deadpan, tongue-in-cheek, or originates from a single unverified X account, run search_web_news or search_x_posts to verify whether it is genuine news or a joke/sarcasm/hoax)

RULES:
1. If E* + W* + H* ALREADY contain >=2 corroborating primary sources and clear origin + response/status, set sufficient=true and tool_calls=[].
2. Emit at most 2–3 high-signal tool_calls per round. Keep every "reason" and "query" concise (<= 140 chars).
3. For fetch_article_excerpt(url), ONLY pass URLs explicitly listed under OBSERVED_FETCHABLE_URLS below. NEVER invent URLs.
4. For lookup_x_user_recent(handle), pass ONLY a single clean X handle (e.g., "@openai").
5. For search_internal_archive(event_id), pass ONLY an exact event_id UUID from H*.

Allowed tool_calls shapes:
- { "tool": "search_x_posts", "query": "<=160 chars", "reason": "<=140 chars" }
- { "tool": "lookup_x_user_recent", "handle": "@handle", "reason": "<=140 chars" }
- { "tool": "search_web_news", "query": "<=140 chars", "reason": "<=140 chars" }
- { "tool": "fetch_article_excerpt", "url": "https://...", "reason": "<=140 chars" }
- { "tool": "search_internal_archive", "event_id": "uuid-from-H*", "reason": "<=140 chars" }

Return STRICT JSON:
{
  "sufficient": false,
  "unanswered_questions": ["Did @target respond?"],
  "tool_calls": [
    { "tool": "search_web_news", "query": "...", "reason": "..." }
  ]
}`;

export interface InvestigationToolLogEntry {
  round: number;
  tool: string;
  target: string;
  reason: string;
  addedCount: number;
}

export interface InvestigationStats {
  rounds: number;
  toolCallsExecuted: number;
  usage: LlmCallUsage[];
  toolLog: InvestigationToolLogEntry[];
}

export async function runInvestigativeEnrichment(params: {
  seed: StorySeed;
  dossier: EvidenceDossier;
  continuity: ContinuityProposal;
  tools: EditorialToolProvider;
  editionDate: string;
  steerInstruction?: string | null;
  abortSignal?: AbortSignal;
}): Promise<InvestigationStats> {
  const { seed, dossier, continuity, tools, editionDate, steerInstruction, abortSignal } = params;
  const stats: InvestigationStats = { rounds: 0, toolCallsExecuted: 0, usage: [], toolLog: [] };

  // Pre-fetch up to 2 allowlisted seed article URLs right away (zero LLM turns!)
  let preFetched = 0;
  for (const url of seed.seedArticleUrls) {
    if (preFetched >= 2) break;
    if (!validateExternalArticleUrl(url).ok) continue;
    const art = await tools.fetchArticleExcerpt(url);
    if (art) {
      addWebArticleToDossier(dossier, {
        url,
        title: art.title,
        publishedAt: art.publishedAt,
        excerpt: art.excerpt,
        metadataOnly: false,
      });
      preFetched += 1;
    }
  }

  // Skip LLM planning if OPENROUTER_API_KEY is unset in local dev
  if (!config.openrouterApiKey && !config.isProd) {
    return stats;
  }

  const startMs = Date.now();
  let xSearchesUsed = 0;
  let userLookupsUsed = 0;
  const validArchiveEventIds = new Set(
    dossier.historical.map((h) => h.eventId).filter((id): id is string => Boolean(id)),
  );
  const executedCallKeys = new Set<string>();

  for (let round = 1; round <= editorialConfig.limits.maxInvestigationRounds; round++) {
    if (abortSignal?.aborted) break;
    if (Date.now() - startMs >= editorialConfig.limits.investigationWallCapMs) break;
    if (stats.toolCallsExecuted >= editorialConfig.limits.maxInvestigationToolCalls) break;

    // Early-exit heuristic after round 1 if dossier already has solid corroboration
    const hasTier12Web = dossier.webArticles.some((w) => w.authorityTier <= 2);
    if (round > 1 && dossier.tweets.length >= 3 && hasTier12Web && !steerInstruction) {
      break;
    }

    const fetchableList = Array.from(dossier.observedFetchableUrls)
      .filter((u) => validateExternalArticleUrl(u).ok)
      .filter((u) => !dossier.webArticles.some((w) => w.url === u))
      .slice(0, 8);

    const userPayload = `EDITION DATE (ET): ${editionDate}
STORY SEED: ${seed.workingHeadline} (category=${seed.category})
CONTINUITY DECISION: ${continuity.action} (${continuity.continuity_rationale})
${steerInstruction ? `EDITOR STEER INSTRUCTION: ${steerInstruction}` : ''}
INVESTIGATION ROUND: ${round} / ${editorialConfig.limits.maxInvestigationRounds}
REMAINING TOOL BUDGET: total=${editorialConfig.limits.maxInvestigationToolCalls - stats.toolCallsExecuted}, x_search=${editorialConfig.limits.maxXSearchesPerStory - xSearchesUsed}, user_lookup=${editorialConfig.limits.maxUserLookupsPerStory - userLookupsUsed}
OBSERVED_FETCHABLE_URLS: ${JSON.stringify(fetchableList)}

${renderProtectedDossierForPrompt(dossier)}`;

    let plan: z.infer<typeof InvestigationPlanSchema>;
    try {
      const res = await callEditorialLlmJson({
        role: 'investigator',
        systemPrompt: INVESTIGATOR_SYSTEM_PROMPT,
        userPayload,
        schema: InvestigationPlanSchema,
        editionDate,
        signal: abortSignal,
        titleTag: `stage2c-investigate-r${round}`,
      });
      plan = res.data;
      stats.usage.push(res.usage);
      stats.rounds += 1;
    } catch {
      break;
    }

    if (plan.sufficient || plan.tool_calls.length === 0) break;

    let roundMadeProgress = false;
    for (const call of plan.tool_calls) {
      if (abortSignal?.aborted) break;
      if (Date.now() - startMs >= editorialConfig.limits.investigationWallCapMs) break;
      if (stats.toolCallsExecuted >= editorialConfig.limits.maxInvestigationToolCalls) break;

      const dedupKey = JSON.stringify(call);
      if (executedCallKeys.has(dedupKey)) continue;
      executedCallKeys.add(dedupKey);

      if (call.tool === 'search_x_posts') {
        if (xSearchesUsed >= editorialConfig.limits.maxXSearchesPerStory) continue;
        xSearchesUsed += 1;
        stats.toolCallsExecuted += 1;
        const before = dossier.tweets.length;
        const found = await tools.searchXPosts(call.query, editionDate);
        for (const t of found.slice(0, 5)) {
          addEnrichedTweetToDossier(dossier, t);
          roundMadeProgress = true;
        }
        stats.toolLog.push({
          round,
          tool: call.tool,
          target: call.query,
          reason: call.reason,
          addedCount: dossier.tweets.length - before,
        });
      } else if (call.tool === 'lookup_x_user_recent') {
        if (userLookupsUsed >= editorialConfig.limits.maxUserLookupsPerStory) continue;
        const clean = sanitizeXHandleForLookup(call.handle);
        if (!clean) continue;
        userLookupsUsed += 1;
        stats.toolCallsExecuted += 1;
        const before = dossier.tweets.length;
        const found = await tools.lookupXUserRecent(clean, editionDate);
        for (const t of found.slice(0, 3)) {
          addEnrichedTweetToDossier(dossier, t);
          roundMadeProgress = true;
        }
        stats.toolLog.push({
          round,
          tool: call.tool,
          target: `@${clean}`,
          reason: call.reason,
          addedCount: dossier.tweets.length - before,
        });
      } else if (call.tool === 'search_web_news') {
        stats.toolCallsExecuted += 1;
        const before = dossier.webArticles.length;
        const results = await tools.searchWebNews(call.query, editionDate);
        for (const item of results.slice(0, 4)) {
          const normalized = item.url.trim();
          if (!item.metadataOnly && validateExternalArticleUrl(normalized).ok) {
            dossier.observedFetchableUrls.add(normalized);
          }
          addWebArticleToDossier(dossier, {
            url: normalized,
            title: item.title,
            publishedAt: item.publishedAt,
            excerpt: item.snippet,
            metadataOnly: item.metadataOnly,
          });
          roundMadeProgress = true;
        }
        stats.toolLog.push({
          round,
          tool: call.tool,
          target: call.query,
          reason: call.reason,
          addedCount: dossier.webArticles.length - before,
        });
      } else if (call.tool === 'fetch_article_excerpt') {
        const normalized = call.url.trim();
        // STRICT URL PROVENANCE ALLOWLIST — blocks LLM-fabricated URLs & exfiltration
        if (!dossier.observedFetchableUrls.has(normalized)) continue;
        if (!validateExternalArticleUrl(normalized).ok) continue;
        stats.toolCallsExecuted += 1;
        const art = await tools.fetchArticleExcerpt(normalized);
        let added = 0;
        if (art) {
          const existing = dossier.webArticles.find((w) => w.url === normalized);
          if (existing) {
            existing.excerpt = art.excerpt;
            existing.title = art.title || existing.title;
            existing.publishedAt = art.publishedAt ?? existing.publishedAt;
            existing.metadataOnly = false;
          } else {
            addWebArticleToDossier(dossier, {
              url: normalized,
              title: art.title,
              publishedAt: art.publishedAt,
              excerpt: art.excerpt,
              metadataOnly: false,
            });
          }
          added = 1;
          roundMadeProgress = true;
        }
        stats.toolLog.push({
          round,
          tool: call.tool,
          target: normalized,
          reason: call.reason,
          addedCount: added,
        });
      } else if (call.tool === 'search_internal_archive') {
        if (!validArchiveEventIds.has(call.event_id)) continue;
        stats.toolCallsExecuted += 1;
        const detail = await tools.lookupArchiveEventDetails(call.event_id);
        let added = 0;
        if (detail) {
          const hRow = dossier.historical.find((h) => h.eventId === call.event_id);
          if (hRow) {
            hRow.summary = detail;
            added = 1;
            roundMadeProgress = true;
          }
        }
        stats.toolLog.push({
          round,
          tool: call.tool,
          target: call.event_id,
          reason: call.reason,
          addedCount: added,
        });
      }
    }

    if (!roundMadeProgress) break;
  }

  return stats;
}

/**
 * Targeted 1-turn micro-research invoked by Chief Editor revision loop when
 * missing_info_query is returned.
 */
export async function runTargetedMicroResearch(params: {
  query: string;
  dossier: EvidenceDossier;
  tools: EditorialToolProvider;
  editionDate: string;
}): Promise<void> {
  const { query, dossier, tools, editionDate } = params;
  const trimmed = query.trim();
  if (trimmed.length < 3) return;

  if (trimmed.startsWith('@')) {
    const clean = sanitizeXHandleForLookup(trimmed);
    if (clean) {
      const posts = await tools.lookupXUserRecent(clean, editionDate);
      for (const t of posts.slice(0, 3)) addEnrichedTweetToDossier(dossier, t);
      return;
    }
  }

  const [webRes, xRes] = await Promise.all([
    tools.searchWebNews(trimmed, editionDate),
    tools.searchXPosts(trimmed, editionDate),
  ]);

  for (const item of webRes.slice(0, 2)) {
    const normalized = item.url.trim();
    if (!item.metadataOnly && validateExternalArticleUrl(normalized).ok) {
      dossier.observedFetchableUrls.add(normalized);
      const art = await tools.fetchArticleExcerpt(normalized);
      addWebArticleToDossier(dossier, {
        url: normalized,
        title: art?.title ?? item.title,
        publishedAt: art?.publishedAt ?? item.publishedAt,
        excerpt: art?.excerpt ?? item.snippet,
        metadataOnly: !art,
      });
    } else {
      addWebArticleToDossier(dossier, {
        url: normalized,
        title: item.title,
        publishedAt: item.publishedAt,
        excerpt: item.snippet,
        metadataOnly: true,
      });
    }
  }

  for (const t of xRes.slice(0, 3)) {
    addEnrichedTweetToDossier(dossier, t);
  }
}
