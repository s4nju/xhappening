import { z } from 'zod';
import type {
  ContinuityProposal,
  HydratedReceiptDraft,
  LlmCandidateDraft,
  SignalSourceItem,
  StoryForecast,
  VerificationReport,
} from '../../db/schema.js';
import { CATEGORIES, HEAT_TIERS, VERIFICATION_STATUSES, type Category } from '../../lib/slug.js';

export type SourceAuthorityTier = 1 | 2 | 3;

export interface EnrichedTweetEvidence {
  receipt: HydratedReceiptDraft;
  inReplyToStatusId: string | null;
  conversationId: string | null;
  expandedUrls: string[];
  mediaTypes: Array<'photo' | 'video' | 'animated_gif'>;
  photoUrls: string[];
  hasVideo: boolean;
  lang: string | null;
  authorBio: string | null;
  authorFollowers: number | null;
  authorVerifiedType: string | null;
  authorCreatedAt: string | null;
  parodyOrSatire: boolean;
  parodyReason: string | null;
  imageOcrNote?: string | null;
}

export interface WebArticleEvidence {
  id: string; // W1..Wm
  url: string;
  domain: string;
  title: string;
  publishedAt: string | null;
  authorityTier: SourceAuthorityTier;
  excerpt: string;
  metadataOnly: boolean; // true for paywall skip-list or Google News RSS snippets
}

export interface HistoricalArchiveEvidence {
  id: string; // H1..Hp
  kind: 'today_event' | 'past_event' | 'story_arc';
  eventId?: string;
  storyArcId?: string | null;
  slug: string;
  editionDate?: string;
  titleOrHeadline: string;
  summary: string;
  category?: string;
  status?: string;
  lastUpdatedAt?: string;
  entityHandles: string[];
  matchReason: string;
}

export interface EvidenceDossier {
  nonce: string;
  editionDate: string;
  tweets: Array<EnrichedTweetEvidence & { id: string }>; // E1..Ek
  webArticles: WebArticleEvidence[]; // W1..Wm
  historical: HistoricalArchiveEvidence[]; // H1..Hp
  /** Discovery leads (Grok summaries, Reddit titles, Trends) — NEVER citable as facts */
  discoveryLeads: Array<{ provider: string; title: string; url: string }>;
  observedFetchableUrls: Set<string>;
}

export interface StorySeed {
  clusterHash: string;
  workingHeadline: string;
  category: Category;
  newsworthinessScore: number;
  forecast?: StoryForecast;
  signalIndices: number[];
  signalSources: SignalSourceItem[];
  sourceCount: number;
  primaryEntities: Array<{ name: string; xHandle: string | null }>;
  seedTweetUrls: string[];
  seedArticleUrls: string[];
  pendingRefreshCandidateId?: string | null;
}

export const EditorialClaimSchema = z.object({
  claim: z.string().min(4),
  evidence_ids: z.array(z.string().min(2)).min(1),
  claim_type: z.enum([
    'fact',
    'direct_quote',
    'attribution',
    'timeline',
    'metric',
    'historical_link',
  ]),
  speaker_handle: z.string().nullable().optional(),
  translated_from: z.string().nullable().optional(),
});

export const EditorialFactPlanSchema = z.object({
  primary_hook_entity: z.string().trim().default(''),
  verified_hook_angle: z.string().trim().default(''),
  prior_history_from_H_or_W: z.string().nullable().optional(),
  official_response_found: z.boolean().default(false),
  origin_exclusive_details: z
    .array(z.string().trim())
    .nullish()
    .transform((v) => (v ?? []).slice(0, 6)),
  response_exclusive_details: z
    .array(z.string().trim())
    .nullish()
    .transform((v) => (v ?? []).slice(0, 6)),
});

// Missing or unusable social copy should never discard an otherwise valid article.
export const AnnouncementTweetSchema = z.string().trim().min(1).max(220)
  .refine((text) => !/https?:\/\/|www\./i.test(text))
  .optional().catch(undefined);

export const EditorialDraftOutputSchema = z.object({
  announcement_tweet: AnnouncementTweetSchema,
  fact_plan: EditorialFactPlanSchema.nullish().transform((v) => v ?? undefined),
  headline: z
    .string()
    .trim()
    .min(8)
    .transform((s) => s.slice(0, 160)),
  headline_candidates: z
    .array(z.string().trim().min(8))
    .nullish()
    .transform((v) => (v ?? []).slice(0, 5)),
  slug_suggestion: z
    .string()
    .trim()
    .min(3)
    .transform((s) => s.slice(0, 80)),
  category: z.enum(CATEGORIES),
  verification_status: z.enum(VERIFICATION_STATUSES).default('viral_discourse'),
  heat_tier: z.enum(HEAT_TIERS).default('trending'),
  tldr_bullets: z.array(z.string().trim().min(8)).min(2).max(4),
  background_context: z.string().nullable().optional(),
  origin_summary: z.string().trim().min(25),
  discourse_summary: z.string().trim().min(20),
  update_summary: z.string().nullable().optional(),
  selected_receipt_ids: z
    .array(z.string())
    .nullish()
    .transform((v) => v ?? []),
  entities: z
    .array(
      z.object({
        name: z.string().trim().min(1),
        x_handle: z.string().nullable().optional(),
        entity_type: z.enum(['person', 'brand', 'group', 'meme']).default('person'),
        role: z.enum(['primary', 'mentioned']).default('mentioned'),
        short_bio_suggestion: z.string().nullable().optional(),
      }),
    )
    .nullish()
    .transform((v) => v ?? []),
  claim_ledger: z
    .array(EditorialClaimSchema)
    .nullish()
    .transform((v) => v ?? []),
  safety_assessment: z.object({
    has_personal_allegation: z.boolean().default(false),
    involves_minor: z.boolean().default(false),
    involves_private_individual: z.boolean().default(false),
    defamation_risk_level: z.enum(['none', 'low', 'medium', 'high']).default('none'),
    rationale: z.string().default(''),
  }),
});

export type EditorialDraftOutput = z.infer<typeof EditorialDraftOutputSchema>;

export interface DeterministicAuditResult {
  passed: boolean;
  criticalErrors: string[];
  warnings: string[];
  quoteMismatches: string[];
  defamationBackstopTriggered: boolean;
  hardExcluded: boolean;
  hardExclusionReason: string | null;
}

export interface FactCheckOutput {
  evidenceReview?: z.infer<typeof import('./readiness.js').EvidenceReviewSchema>;
  passed: boolean;
  criticalFailures: number;
  unsupportedClaims: number;
  contradictedClaims: number;
  speakerConflations: number;
  unverifiedVideoClaims: number;
  hasPersonalAllegation: boolean;
  involvesMinor: boolean;
  involvesPrivateIndividual: boolean;
  defamationRiskLevel: 'none' | 'low' | 'medium' | 'high';
  hardExclude: boolean;
  hardExcludeReason: string | null;
  claims: Array<{
    claim: string;
    verdict:
      | 'SUPPORTED'
      | 'PARTIALLY_SUPPORTED'
      | 'UNSUPPORTED'
      | 'CONTRADICTED'
      | 'OVERSTATED_CERTAINTY'
      | 'SPEAKER_CONFLATION'
      | 'UNVERIFIED_VIDEO_CLAIM';
    evidence_ids: string[];
    note?: string;
  }>;
  requiredFixes: string[];
  advisoryWarnings?: string[];
}

export interface PriorRevisionNote {
  pass: number;
  score: number;
  verdict: ChiefEditorOutput['verdict'];
  rubricBreakdown: ChiefEditorOutput['rubricBreakdown'];
  directives: string[];
}

export interface ChiefEditorOutput {
  totalScore: number;
  rubricBreakdown: {
    factual_precision: number;
    whole_story_completeness: number;
    narrative_clarity: number;
    neutrality_attribution: number;
    historical_continuity: number;
    headline_packaging: number;
    receipt_curation: number;
  };
  verdict: 'pass' | 'revise' | 'quarantine' | 'discard';
  editDirectives: string[];
  missingInfoQuery: string | null;
  editorWarnings: string[];
}

export interface DeskRunResult {
  editorialRunId: string;
  clusterHash: string;
  status: 'passed' | 'needs_review' | 'discarded' | 'failed';
  qualityTier: 'chief_editor' | 'standard' | 'needs_review';
  editorScore: number;
  revisionCount: number;
  suggestedAction: 'new_event' | 'append_update';
  matchedEventId: string | null;
  matchedStoryArcId: string | null;
  hasPersonalAllegation: boolean;
  continuityProposal: ContinuityProposal;
  verificationReport: VerificationReport;
  draft: LlmCandidateDraft;
  hydratedReceipts: HydratedReceiptDraft[];
  signalSources: SignalSourceItem[];
  sourceCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  estimatedCostUsd: number;
  durationMs: number;
  pendingRefreshCandidateId?: string | null;
  errorMessage?: string;
}

/**
 * Dependency-injected tool interface so production uses live X/Web/DB providers
 * while the 25-case hermetic offline eval harness uses frozen deterministic fixtures.
 */
export interface EditorialToolProvider {
  hydrateTweetsByUrls(
    urls: string[],
    preHydratedById: Map<string, EnrichedTweetEvidence>,
    editionDate: string,
  ): Promise<Map<string, EnrichedTweetEvidence>>;
  fetchThreadContext(tweetId: string, editionDate: string): Promise<EnrichedTweetEvidence[]>;
  searchXPosts(query: string, editionDate: string): Promise<EnrichedTweetEvidence[]>;
  lookupXUserRecent(handle: string, editionDate: string): Promise<EnrichedTweetEvidence[]>;
  searchWebNews(
    query: string,
    editionDate: string,
  ): Promise<
    Array<{
      url: string;
      title: string;
      snippet: string;
      publishedAt: string | null;
      metadataOnly: boolean;
    }>
  >;
  fetchArticleExcerpt(
    url: string,
  ): Promise<{ title: string; excerpt: string; publishedAt: string | null } | null>;
  inspectTweetImage(imageUrl: string, editionDate: string): Promise<string | null>;
  retrieveHistoricalCandidates(params: {
    editionDate: string;
    workingHeadline: string;
    entityHandles: string[];
    entityNames: string[];
    keywords: string[];
  }): Promise<HistoricalArchiveEvidence[]>;
  lookupArchiveEventDetails(eventId: string): Promise<string | null>;
}
