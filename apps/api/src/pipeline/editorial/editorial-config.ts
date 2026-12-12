import 'dotenv/config';

/**
 * ============================================================================
 * Single Source of Truth — Autonomous Editorial Newsroom Configuration
 * ============================================================================
 * All LLM model slugs, reasoning efforts, per-model fallback pricing,
 * budget caps, timeouts, rubric thresholds, Autopilot 8-Lock gates,
 * parody/defamation rules, and source authority registries live here.
 *
 * Every model & limit can be changed in this file OR overridden via env vars.
 */

export type EditorialPipelineMode = 'legacy' | 'shadow' | 'agentic';
export type EditorialProfile = 'economy' | 'flagship';
export type WebSearchProviderName = 'octen' | 'tinyfish' | 'google_news_rss';
export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high';

export interface RoleModelSpec {
  model: string;
  reasoningEffort: ReasoningEffort;
  temperature: number;
  maxOutputTokens: number;
}

function parseEnvFloat(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const v = Number.parseFloat(raw);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

function parseEnvInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const v = Number.parseInt(raw, 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

export function parseReasoningEffort(
  raw: string | undefined,
  fallback: ReasoningEffort,
): ReasoningEffort {
  const normalized = raw?.trim().toLowerCase();
  if (
    normalized === 'none' ||
    normalized === 'low' ||
    normalized === 'medium' ||
    normalized === 'high'
  ) {
    return normalized;
  }
  if (normalized === 'max' || normalized === 'xhigh') {
    return 'high';
  }
  return fallback;
}

function parsePipelineMode(raw: string | undefined): EditorialPipelineMode {
  if (raw === 'legacy' || raw === 'shadow' || raw === 'agentic') return raw;
  return 'agentic';
}

function parseProfile(raw: string | undefined): EditorialProfile {
  return raw === 'flagship' ? 'flagship' : 'economy';
}

export function parseWebSearchProvider(
  raw: string | undefined,
  env: { OCTEN_API_KEY?: string; TINYFISH_API_KEY?: string } = process.env,
): WebSearchProviderName {
  if (raw === 'octen' || raw === 'tinyfish' || raw === 'google_news_rss') return raw;
  if (env.OCTEN_API_KEY) return 'octen';
  if (env.TINYFISH_API_KEY) return 'tinyfish';
  return 'google_news_rss';
}

const activeProfile = parseProfile(process.env.EDITORIAL_PROFILE);

/**
 * Latest cheap models centered around GPT-6.2 (medium reasoning) + cross-family
 * fast verification/editing so Writer and Verifier/Editor NEVER share a model family.
 */
const PROFILE_DEFAULTS: Record<
  EditorialProfile,
  {
    cluster: RoleModelSpec;
    investigator: RoleModelSpec;
    vision: RoleModelSpec;
    writer: RoleModelSpec;
    verifier: RoleModelSpec;
    editor: RoleModelSpec;
    fallbackWriter: RoleModelSpec;
    fallbackEditor: RoleModelSpec;
    combinedVerifyAndEdit: boolean;
    maxCostPerStoryUsd: number;
    openrouterDailyCapUsd: number;
  }
> = {
  economy: {
    cluster: {
      model: 'deepseek/deepseek-v4.1-flash-1017',
      reasoningEffort: 'low',
      temperature: 0.15,
      maxOutputTokens: 6000,
    },
    investigator: {
      model: 'deepseek/deepseek-v4.1-flash-1017',
      reasoningEffort: 'low',
      temperature: 0.15,
      maxOutputTokens: 2400,
    },
    vision: {
      model: 'google/gemini-3-flash',
      reasoningEffort: 'none',
      temperature: 0.1,
      maxOutputTokens: 800,
    },
    writer: {
      model: 'openai/gpt-6.2',
      reasoningEffort: 'medium',
      temperature: 0.35,
      maxOutputTokens: 6000,
    },
    // Strictly cross-family from openai/* writer
    verifier: {
      model: 'google/gemini-3-flash',
      reasoningEffort: 'low',
      temperature: 0.1,
      maxOutputTokens: 8000,
    },
    editor: {
      model: 'google/gemini-3-flash',
      reasoningEffort: 'low',
      temperature: 0.15,
      maxOutputTokens: 8000,
    },
    fallbackWriter: {
      model: 'deepseek/deepseek-v4.1-flash-1017',
      reasoningEffort: 'low',
      temperature: 0.2,
      maxOutputTokens: 8000,
    },
    fallbackEditor: {
      model: 'google/gemini-3-flash',
      reasoningEffort: 'low',
      temperature: 0.1,
      maxOutputTokens: 8000,
    },
    combinedVerifyAndEdit: true,
    maxCostPerStoryUsd: 0.12,
    openrouterDailyCapUsd: 1.5,
  },
  flagship: {
    cluster: {
      model: 'deepseek/deepseek-v4.1-flash-1017',
      reasoningEffort: 'low',
      temperature: 0.15,
      maxOutputTokens: 6000,
    },
    investigator: {
      model: 'google/gemini-3-flash',
      reasoningEffort: 'low',
      temperature: 0.15,
      maxOutputTokens: 2400,
    },
    vision: {
      model: 'google/gemini-3-flash',
      reasoningEffort: 'none',
      temperature: 0.1,
      maxOutputTokens: 800,
    },
    writer: {
      model: 'openai/gpt-6.2',
      reasoningEffort: 'medium',
      temperature: 0.35,
      maxOutputTokens: 6500,
    },
    // Separate cross-family passes for Verifier & Chief Editor in flagship mode
    verifier: {
      model: 'anthropic/claude-sonnet-4.5',
      reasoningEffort: 'medium',
      temperature: 0.1,
      maxOutputTokens: 5500,
    },
    editor: {
      model: 'google/gemini-3-pro',
      reasoningEffort: 'medium',
      temperature: 0.15,
      maxOutputTokens: 5500,
    },
    fallbackWriter: {
      model: 'deepseek/deepseek-v4.1-flash-1017',
      reasoningEffort: 'medium',
      temperature: 0.2,
      maxOutputTokens: 5500,
    },
    fallbackEditor: {
      model: 'google/gemini-3-flash',
      reasoningEffort: 'medium',
      temperature: 0.15,
      maxOutputTokens: 4500,
    },
    combinedVerifyAndEdit: false,
    maxCostPerStoryUsd: 0.25,
    openrouterDailyCapUsd: 4.5,
  },
};

const d = PROFILE_DEFAULTS[activeProfile];

/**
 * Conservative fallback pricing (USD per 1M tokens) used ONLY when OpenRouter
 * omits `usage.cost` / `usage.total_cost`.
 */
export const MODEL_FALLBACK_PRICING_PER_1M: Record<string, { input: number; output: number }> = {
  'openai/gpt-6.2': { input: 0.6, output: 2.4 },
  'openai/gpt-6.2-mini': { input: 0.25, output: 1.0 },
  'openai/gpt-6.1-terra': { input: 1.0, output: 5.0 },
  'openai/gpt-4.1': { input: 2.0, output: 8.0 },
  'deepseek/deepseek-v4.1-flash': { input: 0.12, output: 0.6 },
  'deepseek/deepseek-v3.2': { input: 0.28, output: 0.85 },
  'google/gemini-3-flash': { input: 0.15, output: 0.6 },
  'google/gemini-3-pro': { input: 1.25, output: 5.0 },
  'google/gemini-2.5-flash': { input: 0.15, output: 0.6 },
  'google/gemini-2.5-pro': { input: 1.25, output: 10.0 },
  'anthropic/claude-sonnet-4.5': { input: 3.0, output: 15.0 },
  __default__: { input: 1.5, output: 6.0 },
};

export function estimateFallbackModelCostUsd(
  modelSlug: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const lower = modelSlug.toLowerCase();
  let rates = MODEL_FALLBACK_PRICING_PER_1M.__default__!;
  for (const [prefix, pricing] of Object.entries(MODEL_FALLBACK_PRICING_PER_1M)) {
    if (prefix !== '__default__' && lower.startsWith(prefix)) {
      rates = pricing;
      break;
    }
  }
  return (inputTokens / 1_000_000) * rates.input + (outputTokens / 1_000_000) * rates.output;
}

export function getModelFamily(modelSlug: string): string {
  const slash = modelSlug.indexOf('/');
  return (slash > 0 ? modelSlug.slice(0, slash) : modelSlug).trim().toLowerCase();
}

export const editorialConfig = {
  // Engine rollout switch: 'legacy' | 'shadow' | 'agentic'
  mode: parsePipelineMode(process.env.EDITORIAL_PIPELINE_MODE),
  profile: activeProfile,
  enablePgvectorMemory: process.env.ENABLE_PGVECTOR_MEMORY === 'true',
  validateModelsOnBoot: process.env.EDITORIAL_VALIDATE_MODELS_ON_BOOT !== 'false',

  // Role-specific models & reasoning settings (all swappable via env)
  models: {
    cluster: {
      ...d.cluster,
      model: process.env.CLUSTER_LLM_MODEL || d.cluster.model,
      reasoningEffort: parseReasoningEffort(
        process.env.CLUSTER_REASONING_EFFORT,
        d.cluster.reasoningEffort,
      ),
    } satisfies RoleModelSpec,
    investigator: {
      ...d.investigator,
      model: process.env.INVESTIGATOR_LLM_MODEL || d.investigator.model,
      reasoningEffort: parseReasoningEffort(
        process.env.INVESTIGATOR_REASONING_EFFORT,
        d.investigator.reasoningEffort,
      ),
    } satisfies RoleModelSpec,
    vision: {
      ...d.vision,
      model: process.env.VISION_LLM_MODEL || d.vision.model,
      reasoningEffort: parseReasoningEffort(
        process.env.VISION_REASONING_EFFORT,
        d.vision.reasoningEffort,
      ),
    } satisfies RoleModelSpec,
    writer: {
      ...d.writer,
      model: process.env.WRITER_LLM_MODEL || d.writer.model,
      reasoningEffort: parseReasoningEffort(
        process.env.WRITER_REASONING_EFFORT,
        d.writer.reasoningEffort,
      ),
    } satisfies RoleModelSpec,
    verifier: {
      ...d.verifier,
      model: process.env.VERIFIER_LLM_MODEL || d.verifier.model,
      reasoningEffort: parseReasoningEffort(
        process.env.VERIFIER_REASONING_EFFORT,
        d.verifier.reasoningEffort,
      ),
    } satisfies RoleModelSpec,
    editor: {
      ...d.editor,
      model: process.env.EDITOR_LLM_MODEL || d.editor.model,
      reasoningEffort: parseReasoningEffort(
        process.env.EDITOR_REASONING_EFFORT,
        d.editor.reasoningEffort,
      ),
    } satisfies RoleModelSpec,
    fallbackWriter: {
      ...d.fallbackWriter,
      model: process.env.FALLBACK_WRITER_LLM_MODEL || d.fallbackWriter.model,
    } satisfies RoleModelSpec,
    fallbackEditor: {
      ...d.fallbackEditor,
      model: process.env.FALLBACK_EDITOR_LLM_MODEL || d.fallbackEditor.model,
    } satisfies RoleModelSpec,
  },

  combinedVerifyAndEdit:
    process.env.EDITORIAL_COMBINED_VERIFY_EDIT !== undefined
      ? process.env.EDITORIAL_COMBINED_VERIFY_EDIT === 'true'
      : d.combinedVerifyAndEdit,

  // Web search provider for Stage 2C investigative enrichment (Octen AI primary, TinyFish fallback)
  webSearch: {
    provider: parseWebSearchProvider(process.env.WEB_SEARCH_PROVIDER),
    octenApiKey: process.env.OCTEN_API_KEY ?? '',
    tinyfishApiKey: process.env.TINYFISH_API_KEY ?? '',
    octenCostPerQueryUsd: 0.003,
    tinyfishCostPerQueryUsd: 0,
  },

  // Budgets & Degradation Thresholds
  budgets: {
    maxCostPerStoryUsd: parseEnvFloat(process.env.MAX_COST_PER_STORY_USD, d.maxCostPerStoryUsd),
    openrouterDailyCapUsd: parseEnvFloat(
      process.env.MAX_DAILY_USD_OPENROUTER,
      d.openrouterDailyCapUsd,
    ),
    webSearchDailyCapUsd: parseEnvFloat(process.env.MAX_DAILY_USD_WEB_SEARCH, 0.25),
    twitterApiIoDailyCapUsd: parseEnvFloat(process.env.MAX_DAILY_USD_TWITTERAPI_IO, 1.50),
    budgetDowngradeRatio: 0.8, // At 80% OpenRouter cap, downgrade to Economy fallback & maxRevisions=1
  },

  // Execution Bounds, Concurrency & Lease Fencing
  limits: {
    maxSignalsToCluster: 50,
    maxClustersPerSweep: parseEnvInt(process.env.MAX_CLUSTERS_PER_SWEEP, 6),
    /** Minimum composite viral/controversy/search potency (0..1) required to draft a story */
    minTriagePotencyScore: parseEnvFloat(process.env.MIN_TRIAGE_POTENCY_SCORE, 0.62),
    deskConcurrency: parseEnvInt(process.env.EDITORIAL_CONCURRENCY, 3),
    maxParallelDbQueriesPerStory: 2,
    clusterTimeoutMs: parseEnvInt(process.env.EDITORIAL_CLUSTER_TIMEOUT_MS, 180_000),
    minRemainingMsForRevision: 25_000,
    llmCallTimeoutMs: parseEnvInt(process.env.EDITORIAL_LLM_CALL_TIMEOUT_MS, 60_000),
    sweepLeaseTtlSeconds: 600,
    sweepHeartbeatMs: 45_000,
    staleSweepThresholdSeconds: 120,
    maxThreadExpansionTweets: 6,
    maxVisionImagesPerStory: 2,
    /** Minimum X view count for unconditional tweet receipt attachment */
    minReceiptViews: parseEnvInt(process.env.MIN_RECEIPT_VIEWS, 100_000),
    /** Minimum X view count for high-engagement (likes:views ratio) tweet receipt attachment */
    minReceiptRatioViews: parseEnvInt(process.env.MIN_RECEIPT_RATIO_VIEWS, 10_000),
    /** Minimum likes:views ratio (0..1) required when views are between minReceiptRatioViews and minReceiptViews */
    minReceiptLikeRatio: parseEnvFloat(process.env.MIN_RECEIPT_LIKE_RATIO, 0.05),
    maxInvestigationRounds: 3,
    maxInvestigationToolCalls: 5,
    investigationWallCapMs: 18_000,
    maxXSearchesPerStory: 2,
    maxUserLookupsPerStory: 1,
    maxRevisions: 2,
    dossierRetentionDays: 30,
    /** Keep all editorial run dossiers & logs by default; opt in via EDITORIAL_PRUNE_DOSSIERS=true */
    pruneOldDossiers: process.env.EDITORIAL_PRUNE_DOSSIERS === 'true',
  },

  // Chief Editor 7-Dimension 100-Point Rubric & Autopilot 8-Lock Thresholds
  rubric: {
    weights: {
      factual_precision: 25,
      whole_story_completeness: 20,
      narrative_clarity: 15,
      neutrality_attribution: 10,
      historical_continuity: 10,
      headline_packaging: 15,
      receipt_curation: 5,
    } as const,
    passScore: 88,
    minDimensionRatio: 0.7,
    discardScore: 55,
    autopilotMinScore: 90,
    autopilotUpdateMinScore: 80,
    autopilotMinDimensionRatio: 0.75,
    autopilotMinContinuityConfidence: 0.9,
    maxAutopilotPerSweep: parseEnvInt(process.env.MAX_AUTOPILOT_PER_SWEEP, 2),
    maxAutopilotPerDay: parseEnvInt(process.env.MAX_AUTOPILOT_PER_DAY, 6),
    staleEventHoursThreshold: 36,
  },

  // Deterministic Journalism, Parody, Defamation & Safety Rules
  guardrails: {
    knownSatireHandles: new Set<string>([
      '@nbacentel',
      '@theonion',
      '@babylonbee',
      '@harddrive',
      '@harddrivemag',
      '@clickhole',
      '@reductress',
      '@thebeaverton',
      '@waterfordwhispers',
      '@ballsacksports',
      '@buttcrack_sports',
      '@barrymccockiner',
      '@dailyrotten',
    ]),
    parodyBioRegex:
      /\b(parody|satire|satirical|fan\s+account|not\s+affiliated|meme\s+account|unofficial|fake\s+news|spoof)\b/i,
    deicticMediaRegex:
      /\b(read\s+this|statement|screenshot|look\s+at|attached|notes\s+app|email|dm|dms|chart|graph|letter|filing|memo)\b/i,
    bannedTabloidLexicon: [
      'slammed',
      'blasted',
      'fired back',
      'melted down',
      'blew up',
      'all-timer',
      'iconic',
      'brutally',
      'sparked outrage',
      'relentless backlash',
      'wholesome',
      'engagement-farming',
      'stan accounts',
      'shitposters',
    ] as const,
    /** Weak, passive, or filler headline openers that bury the high-value hook */
    weakHeadlineOpenersRegex:
      /^(?:a\s+new|an?\s+viral|report:|breaking:|update:|watch:|users\s+on\s+x|x\s+users|twitter\s+users|people\s+are|netizens|the\s+internet|social\s+media|in\s+a\s+viral|today,|recently,|amid\s+)/i,
    bannedBoilerplatePhrases: [
      'online communities debated the development',
      'sparked intense debate online',
      'sent shockwaves across social media',
      'set the internet ablaze',
    ] as const,
    defamationBackstopRegex:
      /\b(arrested|charged\s+with|indicted|sued|lawsuit|fraud|scam|ponzi|embezzl\w*|assault|abuse|harassment|grooming|misconduct|plagiari\w*|doxx\w*|swatt\w*|fired\s+for|accused\s+of|leaked\s+dms|sexual\s+misconduct|defamation)\b/i,
    prolificEntitiesNoAutoMerge: new Set<string>([
      '@elonmusk',
      '@realdonaldtrump',
      '@potus',
      '@joebiden',
      '@openai',
      '@sama',
      '@nba',
      '@nfl',
      '@espn',
      '@apple',
      '@google',
      '@microsoft',
      '@x',
    ]),
    paywallSkipDomains: new Set<string>([
      'nytimes.com',
      'wsj.com',
      'ft.com',
      'bloomberg.com',
      'washingtonpost.com',
      'economist.com',
      'theinformation.com',
      'patreon.com',
      'instagram.com',
      'tiktok.com',
      'news.google.com',
      'x.com',
      'twitter.com',
    ]),
  },
} as const;

/**
 * Returns true if a receipt is eligible to be attached to an article.
 * Tweets (platform === 'x') qualify if either:
 *  - views >= minViews (default 100,000), OR
 *  - views >= minRatioViews (default 10,000) AND likes / views >= minLikeRatio (default 0.05, i.e. 5%).
 * Non-tweet receipts (article, reddit, bluesky) are unaffected.
 */
export function isEligibleAttachedReceipt(
  receipt: {
    platform?: string | null;
    engagement_snapshot?: { views?: number | null; likes?: number | null } | null;
  },
  minViews: number = editorialConfig.limits.minReceiptViews,
  minRatioViews: number = editorialConfig.limits.minReceiptRatioViews,
  minLikeRatio: number = editorialConfig.limits.minReceiptLikeRatio,
): boolean {
  const platform = receipt.platform ?? 'x';
  if (platform !== 'x') return true;
  const views = receipt.engagement_snapshot?.views;
  if (typeof views !== 'number' || !Number.isFinite(views) || views < 0) return false;
  if (views >= minViews) return true;
  const likes = receipt.engagement_snapshot?.likes;
  if (typeof likes !== 'number' || !Number.isFinite(likes) || likes < 0) return false;
  return views > 0 && views >= minRatioViews && likes / views >= minLikeRatio;
}
