import { z } from 'zod';
import { config } from '../../config.js';
import type { ContinuityProposal } from '../../db/schema.js';
import {
  addEnrichedTweetToDossier,
  addWebArticleToDossier,
  renderProtectedDossierForPrompt,
} from './dossier-compiler.js';
import { editorialConfig } from './editorial-config.js';
import { researchNeeds } from './readiness.js';
import { getSourceAuthorityTier } from './source-authority.js';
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

type ToolCall = z.infer<typeof ToolCallSchema>;

// X search treats every term as required. A whole headline rarely matches the original post.
export function postSearchQuery(seed: StorySeed) {
  const names = seed.primaryEntities
    .slice(0, 2)
    .map((e) => e.name.trim())
    .filter(Boolean);
  const terms = seed.workingHeadline.match(/[\p{L}\p{N}]+/gu) ?? [];
  const keywords = terms.filter(
    (t) =>
      t.length > 2 &&
      !/^(the|after|before|and|for|from|with|was|has|are|over|that|this|about|its|into|says)$/i.test(t),
  );
  const topic = names.join(' ').toLowerCase();
  const extra = keywords.filter((t) => !topic.includes(t.toLowerCase())).slice(0, names.length ? 1 : 3);
  return ([...names, ...extra].join(' ') || seed.workingHeadline).slice(0, 140);
}

export function researchPlan(
  plan: z.infer<typeof InvestigationPlanSchema>,
  seed: StorySeed,
  gaps: ReturnType<typeof researchNeeds>,
  history: InvestigationToolLogEntry[],
): ToolCall[] {
  // Use existing calls first. Reserve a slot for a missing source even if the planner stops early.
  const calls = plan.sufficient ? [] : [...plan.tool_calls];
  const priority: ToolCall[] = [];
  const topic = seed.workingHeadline.slice(0, 115);
  const webAttempts = history.filter((h) => h.tool === 'search_web_news').length;
  if (gaps.web && webAttempts < 2) {
    const index = calls.findIndex((c) => c.tool === 'search_web_news');
    const prioritizeTierOne = gaps.maxTier === 1 ? webAttempts === 0 : webAttempts > 0;
    const query = prioritizeTierOne
      ? topic + ' (site:reuters.com OR site:apnews.com OR site:bbc.com)'
      : topic + ' official statement';
    priority.push(
      index >= 0
        ? calls.splice(index, 1)[0]!
        : {
            tool: 'search_web_news',
            query: query.slice(0, 180),
            reason: 'Verify the central development independently.',
          },
    );
  }
  if (gaps.post && !history.some((h) => h.tool === 'search_x_posts')) {
    const index = calls.findIndex((c) => c.tool === 'search_x_posts');
    priority.push(
      index >= 0
        ? calls.splice(index, 1)[0]!
        : {
            tool: 'search_x_posts',
            query: postSearchQuery(seed),
            reason: 'Locate a genuine original post or official response.',
          },
    );
  }
  return [...priority, ...calls].slice(0, 3);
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
  const startMs = Date.now();
  const expired = () =>
    abortSignal?.aborted || Date.now() - startMs >= editorialConfig.limits.investigationWallCapMs;
  let preFetched = 0;
  for (const url of [...seed.seedArticleUrls].sort(
    (a, b) => getSourceAuthorityTier(a) - getSourceAuthorityTier(b),
  )) {
    if (preFetched >= 2 || expired()) break;
    if (!validateExternalArticleUrl(url).ok) continue;
    preFetched += 1;
    const art = await tools.fetchArticleExcerpt(url).catch(() => null);
    if (art) {
      addWebArticleToDossier(dossier, {
        url,
        title: art.title,
        publishedAt: art.publishedAt,
        excerpt: art.excerpt,
        metadataOnly: false,
      });
    }
  }

  // Skip LLM planning if OPENROUTER_API_KEY is unset in local dev
  if (!config.openrouterApiKey && !config.isProd) {
    return stats;
  }

  let xSearchesUsed = 0;
  let userLookupsUsed = 0;
  const validArchiveEventIds = new Set(
    dossier.historical.map((h) => h.eventId).filter((id): id is string => Boolean(id)),
  );
  const executedCallKeys = new Set<string>();
  let plannerSatisfied = false;

  for (let round = 1; round <= editorialConfig.limits.maxInvestigationRounds; round++) {
    if (abortSignal?.aborted) break;
    if (Date.now() - startMs >= editorialConfig.limits.investigationWallCapMs) break;
    if (stats.toolCallsExecuted >= editorialConfig.limits.maxInvestigationToolCalls) break;

    // Early-exit heuristic after round 1 if dossier already has solid corroboration
    const gaps = researchNeeds(seed.category, dossier, continuity.action === 'append_same_day_update');
    if (
      round > 1 &&
      !gaps.web &&
      !gaps.post &&
      !steerInstruction &&
      (dossier.tweets.length >= 3 || plannerSatisfied)
    ) {
      break;
    }

    const fetchableList = Array.from(dossier.observedFetchableUrls)
      .filter((u) => validateExternalArticleUrl(u).ok)
      .filter((u) => !dossier.webArticles.some((w) => w.url === u && w.excerpt.length > 500))
      .slice(0, 8);

    const userPayload = `EDITION DATE (ET): ${editionDate}
STORY SEED: ${seed.workingHeadline} (category=${seed.category})
CONTINUITY DECISION: ${continuity.action} (${continuity.continuity_rationale})
${steerInstruction ? `EDITOR STEER INSTRUCTION: ${steerInstruction}` : ''}
INVESTIGATION ROUND: ${round} / ${editorialConfig.limits.maxInvestigationRounds}
REMAINING TOOL BUDGET: total=${editorialConfig.limits.maxInvestigationToolCalls - stats.toolCallsExecuted}, x_search=${editorialConfig.limits.maxXSearchesPerStory - xSearchesUsed}, user_lookup=${editorialConfig.limits.maxUserLookupsPerStory - userLookupsUsed}
GAPS: ${gaps.web ? 'Find independent tier ' + (gaps.maxTier === 1 ? '1' : '1/2') + ' coverage of this exact event. Use a short entity + action query and prioritize the relevant official source.' : ''} ${gaps.post ? 'Find a non-parody X catalyst or response with substantial engagement.' : ''}
PREVIOUS SEARCHES (avoid repeating): ${JSON.stringify(stats.toolLog.map((h) => h.target))}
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

    plannerSatisfied = plan.sufficient;
    const calls = researchPlan(plan, seed, gaps, stats.toolLog);
    if (!calls.length) break;

    for (const call of calls) {
      if (abortSignal?.aborted) break;
      if (Date.now() - startMs >= editorialConfig.limits.investigationWallCapMs) break;
      if (stats.toolCallsExecuted >= editorialConfig.limits.maxInvestigationToolCalls) break;

      const dedupKey = JSON.stringify({ ...call, reason: undefined }).toLowerCase();
      if (executedCallKeys.has(dedupKey)) continue;
      executedCallKeys.add(dedupKey);

      if (call.tool === 'search_x_posts') {
        if (xSearchesUsed >= editorialConfig.limits.maxXSearchesPerStory) continue;
        xSearchesUsed += 1;
        stats.toolCallsExecuted += 1;
        const before = dossier.tweets.length;
        const found = await tools.searchXPosts(call.query, editionDate).catch(() => []);
        for (const t of found.slice(0, 5)) {
          addEnrichedTweetToDossier(dossier, t);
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
        const results = await tools.searchWebNews(call.query, editionDate).catch(() => []);
        const ranked = [...results].sort(
          (a, b) =>
            Number(a.metadataOnly) - Number(b.metadataOnly) ||
            getSourceAuthorityTier(a.url) - getSourceAuthorityTier(b.url),
        );
        for (const item of ranked.slice(0, 4)) {
          const normalized = item.url.trim();
          const metadataOnly = item.metadataOnly || !validateExternalArticleUrl(normalized).ok;
          if (!metadataOnly) {
            dossier.observedFetchableUrls.add(normalized);
          }
          addWebArticleToDossier(dossier, {
            url: normalized,
            title: item.title,
            publishedAt: item.publishedAt,
            excerpt: item.snippet,
            metadataOnly,
          });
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

    if (!stats.toolLog.some((entry) => entry.round === round && entry.addedCount > 0)) break;
  }

  return stats;
}

/**
 * Targeted 1-turn micro-research invoked by Chief Editor revision loop when
 * missing_info_query is returned.
 */
export async function runTargetedMicroResearch(params: {
  query: string;
  scope?: 'web' | 'x' | 'both';
  dossier: EvidenceDossier;
  tools: EditorialToolProvider;
  editionDate: string;
}): Promise<void> {
  const { query, dossier, tools, editionDate, scope = 'both' } = params;
  const trimmed = query.trim();
  if (trimmed.length < 3) return;

  if (scope === 'both' && trimmed.startsWith('@')) {
    const clean = sanitizeXHandleForLookup(trimmed);
    if (clean) {
      const posts = await tools.lookupXUserRecent(clean, editionDate);
      for (const t of posts.slice(0, 3)) addEnrichedTweetToDossier(dossier, t);
      return;
    }
  }

  const [webRes, xRes] = await Promise.all([
    scope === 'x' ? [] : tools.searchWebNews(trimmed, editionDate),
    scope === 'web' ? [] : tools.searchXPosts(trimmed, editionDate),
  ]);

  for (const item of webRes
    .sort((a, b) => getSourceAuthorityTier(a.url) - getSourceAuthorityTier(b.url))
    .slice(0, 2)) {
    const normalized = item.url.trim();
    if (!item.metadataOnly && validateExternalArticleUrl(normalized).ok) {
      dossier.observedFetchableUrls.add(normalized);
      const art = scope === 'web' ? null : await tools.fetchArticleExcerpt(normalized).catch(() => null);
      addWebArticleToDossier(dossier, {
        url: normalized,
        title: art?.title ?? item.title,
        publishedAt: art?.publishedAt ?? item.publishedAt,
        excerpt: art?.excerpt ?? item.snippet,
        metadataOnly: false,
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
