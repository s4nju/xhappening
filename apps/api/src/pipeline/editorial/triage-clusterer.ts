import crypto from 'node:crypto';
import { z } from 'zod';
import { config } from '../../config.js';
import type { SignalSourceItem } from '../../db/schema.js';
import { CATEGORIES, normalizeHandle, toSlug } from '../../lib/slug.js';
import { dedupAndRankSignals } from '../drafter.js';
import { headlineWordSet, jaccardSimilarity } from '../orchestrator.js';
import { parseTweetUrl, providerToPlatformFamily, type RawSignal } from '../providers/types.js';
import { editorialConfig } from './editorial-config.js';
import { callEditorialLlmJson, type LlmCallUsage } from './llm-client.js';
import type { StorySeed } from './types.js';

const SeedClusterSchema = z.object({
  working_headline: z
    .string()
    .trim()
    .min(8)
    .max(240)
    .transform((s) => s.slice(0, 160)),
  category: z.enum(CATEGORIES),
  newsworthiness_score: z
    .number()
    .min(0)
    .max(1)
    .nullish()
    .transform((v) => v ?? 0.7),
  signal_indices: z.array(z.number().int().nonnegative()).min(1),
  primary_entities: z
    .array(
      z.object({
        name: z.string().trim().min(1),
        x_handle: z.string().nullable().optional(),
      }),
    )
    .nullish()
    .transform((v) => v ?? []),
  seed_tweet_urls: z
    .array(z.string())
    .nullish()
    .transform((v) => v ?? []),
  seed_article_urls: z
    .array(z.string())
    .nullish()
    .transform((v) => v ?? []),
  hard_exclusion_reason: z.string().nullable().optional(),
});

const TriageResponseSchema = z.object({
  clusters: z
    .array(SeedClusterSchema)
    .nullish()
    .transform((v) => v ?? []),
});

export interface ExistingPendingCandidateInfo {
  id: string;
  clusterHash: string;
  headline: string;
  tweetIds: Set<string>;
}

export interface TriageContext {
  editionDate: string;
  signals: RawSignal[];
  existingHashes: Set<string>;
  existingTweetIds: Set<string>;
  existingHeadlines: string[];
  pendingCandidates: ExistingPendingCandidateInfo[];
  todayExistingCandidates: Array<{ headline: string; status: string }>;
  abortSignal?: AbortSignal;
}

function buildClusterSystemPrompt(maxOutputClusters: number): string {
  return `You are the News Assignment Editor for xhappening.com ("What Happened on Twitter Today?").
Your ONLY job in Stage 1 is to group raw X/Reddit/Trends/RSS signals into distinct, genuinely newsworthy Story Seeds so deep investigative reporters only spend budget on real stories.

STRICT RULES:
1. MERGE DUPLICATE ANGLES: Combine all signals describing the same underlying event, controversy, announcement, or meme into ONE cluster.
2. HARD EXCLUSIONS (OMIT COMPLETELY): Do NOT include clusters for private non-public individuals / doxxing, minors, non-consensual content, generic crypto memecoin shills, giveaway spam, or routine SEO clickbait with no real X conversation. Omit excluded/low-value signals from the JSON entirely instead of outputting entries for them.
3. DO NOT REPEAT COVERED TOPICS: Compare against today_existing_candidates. Omit topics already covered UNLESS the new signals represent a major escalation, official response, or substantial new development (at least 2 new primary tweets or major news outlet reporting).
4. OUTPUT CAP & CONCISENESS: Return AT MOST ${maxOutputClusters} highest-impact non-excluded clusters, sorted by newsworthiness_score descending. Keep each cluster concise: max 3 primary_entities, max 3 representative seed_tweet_urls, and max 2 seed_article_urls (copied verbatim from signals — NEVER invent URLs).
5. RANK ACCURATELY: Score newsworthiness_score (0.0–1.0) based on cultural/news impact, cross-platform corroboration, and X discourse significance.

Return STRICT JSON:
{
  "clusters": [
    {
      "working_headline": "Clear factual topic title",
      "category": "news_politics | pop_culture | tech_ai | creators_drama | sports | business_crypto | memes_viral",
      "newsworthiness_score": 0.85,
      "signal_indices": [0, 4],
      "primary_entities": [{ "name": "Entity Name", "x_handle": "@handle" }],
      "seed_tweet_urls": ["https://x.com/..."],
      "seed_article_urls": ["https://..."],
      "hard_exclusion_reason": null
    }
  ]
}`;
}

export function computeDeterministicClusterHash(params: {
  editionDate: string;
  primaryEntities: Array<{ name: string; xHandle: string | null }>;
  tweetIds: string[];
  workingHeadline: string;
}): string {
  const entPart = params.primaryEntities
    .map((e) => (e.xHandle ? e.xHandle.toLowerCase() : toSlug(e.name, 30)))
    .filter(Boolean)
    .sort()
    .slice(0, 3)
    .join(',');

  const idPart = [...params.tweetIds].sort().slice(0, 3).join(',');
  const fallbackHeadline = Array.from(headlineWordSet(params.workingHeadline)).sort().slice(0, 5).join('-');
  const material = `${params.editionDate}|${entPart || fallbackHeadline}|${idPart || fallbackHeadline}`;

  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 32);
}

export function findMatchingPendingCandidate(
  seed: { clusterHash: string; workingHeadline: string; tweetIds: string[]; hasNewNewsSource: boolean },
  pendingCandidates: ExistingPendingCandidateInfo[],
): { candidateId: string; shouldRefresh: boolean } | null {
  const seedWords = headlineWordSet(seed.workingHeadline);

  for (const pend of pendingCandidates) {
    const hashMatch = pend.clusterHash === seed.clusterHash;
    const overlapCount = seed.tweetIds.filter((id) => pend.tweetIds.has(id)).length;
    const tweetOverlap = seed.tweetIds.length > 0 && overlapCount / seed.tweetIds.length >= 0.5;
    const headlineSim = jaccardSimilarity(seedWords, headlineWordSet(pend.headline));

    if (hashMatch || tweetOverlap || headlineSim > 0.65) {
      const novelTweetCount = seed.tweetIds.filter((id) => !pend.tweetIds.has(id)).length;
      const shouldRefresh = novelTweetCount >= 2 || seed.hasNewNewsSource;
      return { candidateId: pend.id, shouldRefresh };
    }
  }
  return null;
}

export async function triageAndClusterSignals(
  ctx: TriageContext,
): Promise<{ seeds: StorySeed[]; usage: LlmCallUsage | null }> {
  if (ctx.signals.length === 0) return { seeds: [], usage: null };

  const ranked = dedupAndRankSignals(ctx.signals, editorialConfig.limits.maxSignalsToCluster);

  // Dev fallback when OPENROUTER_API_KEY is unset
  if (!config.openrouterApiKey && !config.isProd) {
    const mockSeeds: StorySeed[] = ranked.slice(0, 2).map((sig, idx) => {
      const tweetIds = sig.candidateTweetUrls
        .map((u) => parseTweetUrl(u)?.id)
        .filter((id): id is string => Boolean(id));
      const clusterHash = computeDeterministicClusterHash({
        editionDate: ctx.editionDate,
        primaryEntities: [],
        tweetIds,
        workingHeadline: sig.title,
      });
      return {
        clusterHash,
        workingHeadline: sig.title.slice(0, 120),
        category: sig.categoryHint ?? 'memes_viral',
        newsworthinessScore: 0.8,
        signalIndices: [idx],
        signalSources: [{ provider: sig.provider, url: sig.url, title: sig.title, score: 0.8 }],
        sourceCount: 1,
        primaryEntities: [],
        seedTweetUrls: sig.candidateTweetUrls,
        seedArticleUrls: sig.url.includes('x.com/') ? [] : [sig.url],
      };
    });
    return { seeds: mockSeeds, usage: null };
  }

  const payload = {
    edition_date: ctx.editionDate,
    today_existing_candidates: ctx.todayExistingCandidates.slice(0, 40),
    raw_signals: ranked.map((s, idx) => ({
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

  const maxOutputClusters = Math.max(editorialConfig.limits.maxClustersPerSweep + 4, 10);
  const { data, usage } = await callEditorialLlmJson({
    role: 'cluster',
    systemPrompt: buildClusterSystemPrompt(maxOutputClusters),
    userPayload: JSON.stringify(payload),
    schema: TriageResponseSchema,
    editionDate: ctx.editionDate,
    signal: ctx.abortSignal,
    titleTag: 'stage1-cluster',
  });

  const seeds: StorySeed[] = [];
  const seenLocalHashes = new Set<string>();

  for (const cluster of data.clusters) {
    if (cluster.hard_exclusion_reason) continue;

    const matchedSignals = cluster.signal_indices
      .map((i) => ranked[i])
      .filter((s): s is RawSignal => Boolean(s));
    if (matchedSignals.length === 0) continue;

    const tweetUrls = Array.from(
      new Set([
        ...cluster.seed_tweet_urls,
        ...matchedSignals.flatMap((s) => s.candidateTweetUrls),
      ]),
    );
    const tweetIds = Array.from(
      new Set(tweetUrls.map((u) => parseTweetUrl(u)?.id).filter((id): id is string => Boolean(id))),
    );

    const articleUrls = Array.from(
      new Set([
        ...cluster.seed_article_urls,
        ...matchedSignals.flatMap((s) =>
          s.preEnrichedTweets ? s.preEnrichedTweets.flatMap((t) => t.expandedUrls) : [],
        ),
        ...matchedSignals
          .filter((s) => s.platformFamily === 'rss' && /^https?:\/\//i.test(s.url))
          .map((s) => s.url),
      ]),
    ).filter((u) => !u.includes('x.com/') && !u.includes('twitter.com/'));

    const primaryEntities = cluster.primary_entities.map((e) => ({
      name: e.name.trim(),
      xHandle: normalizeHandle(e.x_handle),
    }));

    const clusterHash = computeDeterministicClusterHash({
      editionDate: ctx.editionDate,
      primaryEntities,
      tweetIds,
      workingHeadline: cluster.working_headline,
    });

    if (seenLocalHashes.has(clusterHash)) continue;
    seenLocalHashes.add(clusterHash);

    const distinctFamilies = new Set(matchedSignals.map((s) => providerToPlatformFamily(s.provider)));
    const hasNewNewsSource = distinctFamilies.has('rss');

    // Check against still-pending candidates first (in-place refresh vs skip)
    const pendingMatch = findMatchingPendingCandidate(
      {
        clusterHash,
        workingHeadline: cluster.working_headline,
        tweetIds,
        hasNewNewsSource,
      },
      ctx.pendingCandidates,
    );

    let pendingRefreshCandidateId: string | null = null;
    if (pendingMatch) {
      if (!pendingMatch.shouldRefresh) {
        continue; // Already pending with no materially new evidence
      }
      pendingRefreshCandidateId = pendingMatch.candidateId;
    } else {
      // Skip already approved/dismissed duplicates before spending Stage 2 budget
      const isAlreadyKnownHash = ctx.existingHashes.has(clusterHash);
      const overlapCount = tweetIds.filter((id) => ctx.existingTweetIds.has(id)).length;
      const isTweetOverlap = tweetIds.length > 0 && overlapCount / tweetIds.length >= 0.5;
      if (isAlreadyKnownHash && isTweetOverlap) {
        continue;
      }
    }

    const signalSources: SignalSourceItem[] = matchedSignals.map((s) => ({
      provider: s.provider,
      url: s.url,
      title: s.title,
      score: cluster.newsworthiness_score,
    }));

    seeds.push({
      clusterHash,
      workingHeadline: cluster.working_headline,
      category: cluster.category,
      newsworthinessScore: cluster.newsworthiness_score,
      signalIndices: cluster.signal_indices,
      signalSources,
      sourceCount: Math.max(distinctFamilies.size, 1),
      primaryEntities,
      seedTweetUrls: tweetUrls,
      seedArticleUrls: articleUrls,
      pendingRefreshCandidateId,
    });
  }

  // Sort by newsworthiness + cross-platform diversity and cap deep desk count
  seeds.sort((a, b) => {
    const scoreA = a.newsworthinessScore + (a.sourceCount >= 2 ? 0.12 : 0);
    const scoreB = b.newsworthinessScore + (b.sourceCount >= 2 ? 0.12 : 0);
    return scoreB - scoreA;
  });

  return {
    seeds: seeds.slice(0, editorialConfig.limits.maxClustersPerSweep),
    usage,
  };
}
