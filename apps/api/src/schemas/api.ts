import { z } from '@hono/zod-openapi';

export const CategorySchema = z
  .enum([
    'news_politics',
    'pop_culture',
    'tech_ai',
    'creators_drama',
    'sports',
    'business_crypto',
    'memes_viral',
  ])
  .openapi('Category');

export const HeatTierSchema = z
  .enum(['simmering', 'trending', 'blowing_up', 'all_timer'])
  .openapi('HeatTier');

export const VerificationStatusSchema = z
  .enum(['confirmed_news', 'viral_discourse', 'unverified_rumor', 'debunked'])
  .openapi('VerificationStatus');

export const EditorialStateSchema = z
  .enum(['draft', 'published', 'archived'])
  .openapi('EditorialState');

export const EntityTypeSchema = z
  .enum(['person', 'brand', 'group', 'meme'])
  .openapi('EntityType');

export const StoryArcStatusSchema = z
  .enum(['developing', 'ongoing', 'resolved'])
  .openapi('StoryArcStatus');

export const ErrorResponseSchema = z
  .object({
    error: z.string(),
    details: z.array(z.string()).optional(),
  })
  .openapi('ErrorResponse');

export const EngagementSnapshotSchema = z
  .object({
    likes: z.number().int().nonnegative().optional(),
    reposts: z.number().int().nonnegative().optional(),
    replies: z.number().int().nonnegative().optional(),
    views: z.number().int().nonnegative().optional(),
    bookmarks: z.number().int().nonnegative().optional(),
  })
  .openapi('EngagementSnapshot');

export const EntitySummarySchema = z
  .object({
    id: z.string().uuid(),
    slug: z.string(),
    name: z.string(),
    x_handle: z.string().nullable(),
    entity_type: EntityTypeSchema,
    short_bio: z.string().nullable(),
    avatar_url: z.string().nullable(),
    main_character_count: z.number().int(),
    role: z.enum(['primary', 'mentioned']).optional(),
  })
  .openapi('EntitySummary');

export const StoryArcSummarySchema = z
  .object({
    id: z.string().uuid(),
    slug: z.string(),
    title: z.string(),
    current_summary: z.string(),
    status: z.string(),
    first_seen_date: z.string(),
    last_updated_at: z.string(),
    event_count: z.number().int(),
    day_count: z.number().int(),
    cover_event_id: z.string().uuid().nullable().optional(),
  })
  .openapi('StoryArcSummary');

export const EventUpdateSchema = z
  .object({
    id: z.string().uuid(),
    event_id: z.string().uuid(),
    summary: z.string(),
    occurred_at: z.string(),
    created_at: z.string(),
  })
  .openapi('EventUpdate');

export const ReceiptSchema = z
  .object({
    id: z.string().uuid(),
    event_id: z.string().uuid(),
    event_update_id: z.string().uuid().nullable(),
    platform: z.string(),
    external_post_id: z.string().nullable(),
    conversation_id: z.string().nullable().optional(),
    author_handle: z.string(),
    author_name: z.string(),
    author_avatar_url: z.string().nullable(),
    content_snapshot: z.string(),
    quoted_handle: z.string().nullable(),
    quoted_snapshot: z.string().nullable(),
    media_r2_key: z.string().nullable(),
    media_url: z.string().nullable(),
    source_url: z.string(),
    archive_url: z.string().nullable(),
    engagement_snapshot: EngagementSnapshotSchema,
    is_deleted: z.boolean(),
    posted_at: z.string().nullable(),
    sort_order: z.number().int(),
    created_at: z.string(),
  })
  .openapi('Receipt');

export const EventListItemSchema = z
  .object({
    id: z.string().uuid(),
    slug: z.string(),
    edition_date: z.string(),
    story_arc_id: z.string().uuid().nullable(),
    headline: z.string(),
    category: CategorySchema,
    verification_status: VerificationStatusSchema,
    heat_tier: HeatTierSchema,
    pin_order: z.number().int().nullable(),
    tldr_bullets: z.array(z.string()),
    background_context: z.string().nullable().optional(),
    origin_summary: z.string(),
    discourse_summary: z.string(),
    editorial_state: EditorialStateSchema,
    is_autopilot: z.boolean(),
    og_image_url: z.string().nullable(),
    poster_r2_key: z.string().nullable(),
    poster_url: z.string().nullable(),
    correction_note: z.string().nullable(),
    corrected_at: z.string().nullable(),
    published_at: z.string().nullable(),
    updated_at: z.string(),
    receipt_count: z.number().int(),
    lead_receipt: ReceiptSchema.optional(),
    update_count: z.number().int(),
    latest_update_at: z.string().nullable(),
    entities: z.array(EntitySummarySchema),
  })
  .openapi('EventListItem');

export const EventDetailSchema = EventListItemSchema.extend({
  story_arc: z.object({ slug: z.string(), title: z.string() }).nullable(),
  updates: z.array(EventUpdateSchema),
  receipts: z.array(ReceiptSchema),
  related_events: z.array(
    z.object({
      id: z.string().uuid(),
      slug: z.string(),
      edition_date: z.string(),
      headline: z.string(),
      category: CategorySchema,
      heat_tier: HeatTierSchema,
    }),
  ),
}).openapi('EventDetail');

export const MainCharacterSpotlightSchema = z
  .object({
    entity: EntitySummarySchema,
    event_id: z.string().uuid().nullable(),
    event_slug: z.string().nullable(),
    event_headline: z.string().nullable(),
    event_heat_tier: HeatTierSchema.nullable(),
    event_verification_status: VerificationStatusSchema.nullable(),
    event_receipt_count: z.number().int().nullable(),
    blurb: z.string().nullable(),
  })
  .openapi('MainCharacterSpotlight');

export const DailyEditionPayloadSchema = z
  .object({
    edition_date: z.string(),
    headline_summary: z.string().nullable(),
    is_autopilot_edition: z.boolean(),
    og_image_url: z.string().nullable(),
    digest_sent_at: z.string().nullable(),
    main_character: MainCharacterSpotlightSchema.nullable(),
    events: z.array(EventListItemSchema),
    prev_date: z.string().nullable(),
    next_date: z.string().nullable(),
    active_story_arcs: z.array(StoryArcSummarySchema),
    last_sweep_at: z.string().nullable(),
  })
  .openapi('DailyEditionPayload');

export const TodayEditionResponseSchema = z
  .object({
    today_date_et: z.string(),
    is_early_edition: z.boolean(),
    edition: DailyEditionPayloadSchema,
    fallback_edition: DailyEditionPayloadSchema.nullable(),
  })
  .openapi('TodayEditionResponse');

export const ArchiveDateItemSchema = z
  .object({
    edition_date: z.string(),
    story_count: z.number().int(),
    headline_summary: z.string().nullable(),
    is_autopilot_edition: z.boolean(),
    main_character_name: z.string().nullable(),
    main_character_handle: z.string().nullable(),
  })
  .openapi('ArchiveDateItem');

export const StoryArcDetailSchema = StoryArcSummarySchema
  .omit({ event_count: true, day_count: true, cover_event_id: true })
  .extend({ events: z.array(EventListItemSchema.omit({ receipt_count: true })) })
  .openapi('StoryArcDetail');

export const EntityDetailSchema = EntitySummarySchema.extend({
  appearances: z.array(
    EventListItemSchema.extend({
      entity_role: z.string(),
      was_main_character: z.boolean(),
    }),
  ),
}).openapi('EntityDetail');

export const SearchResponseSchema = z
  .object({
    query: z.string(),
    events: z.array(
      z.object({
        id: z.string().uuid(),
        slug: z.string(),
        edition_date: z.string(),
        headline: z.string(),
        category: CategorySchema,
        heat_tier: HeatTierSchema,
        verification_status: VerificationStatusSchema,
        tldr_bullets: z.array(z.string()),
      }),
    ),
    stories: z.array(StoryArcSummarySchema),
    entities: z.array(EntitySummarySchema),
    receipts: z.array(
      z.object({
        id: z.string().uuid(),
        event_slug: z.string(),
        event_headline: z.string(),
        edition_date: z.string(),
        author_handle: z.string(),
        author_name: z.string(),
        content_snapshot: z.string(),
        is_deleted: z.boolean(),
      }),
    ),
  })
  .openapi('SearchResponse');

export const PublishAdviceSchema = z.object({
  score: z.number().int(),
  decision: z.enum(['priority', 'ready', 'watch', 'hold', 'revise', 'low']),
  reasons: z.array(z.string()),
  hold_label: z.string().nullable(),
  signals: z.array(z.object({
    label: z.string(), score: z.number(), weight: z.number(), basis: z.string(),
  })),
  monitoring: z.enum(['inactive', 'scheduled', 'complete', 'budget', 'unavailable', 'edited']),
  checks: z.number(),
  last_observed_at: z.string().nullable(),
  next_check_at: z.string().nullable(),
  replies_sampled: z.number(),
}).openapi('PublishAdvice');

export const IngestionCandidateSchema = z
  .object({
    id: z.string().uuid(),
    cluster_hash: z.string(),
    edition_date: z.string(),
    signal_sources: z.array(
      z.object({
        provider: z.string(),
        url: z.string(),
        title: z.string(),
        score: z.number().optional(),
      }),
    ),
    source_count: z.number().int(),
    suggested_action: z.string(),
    matched_event_id: z.string().uuid().nullable(),
    matched_story_arc_id: z.string().uuid().nullable(),
    llm_draft: z.record(z.any()),
    hydrated_receipts: z.array(z.record(z.any())),
    has_personal_allegation: z.boolean(),
    confidence_score: z.number(),
    publish_advice: PublishAdviceSchema.nullable(),
    editorial_run_id: z.string().uuid().nullable().optional(),
    editor_score: z.number().nullable().optional(),
    quality_tier: z.enum(['chief_editor', 'standard', 'needs_review']).optional(),
    continuity_proposal: z.record(z.any()).nullable().optional(),
    verification_report: z.record(z.any()).nullable().optional(),
    dismiss_reason: z.string().nullable().optional(),
    triage_status: z.string(),
    created_at: z.string(),
    reviewed_at: z.string().nullable(),
  })
  .openapi('IngestionCandidate');

export const SubmissionSchema = z
  .object({
    id: z.string().uuid(),
    kind: z.enum(['tip', 'error_report', 'tweet_submission']),
    event_id: z.string().uuid().nullable(),
    event_slug: z.string().nullable().optional(),
    event_headline: z.string().nullable().optional(),
    story_arc_id: z.string().uuid().nullable(),
    story_arc_slug: z.string().nullable().optional(),
    story_arc_title: z.string().nullable().optional(),
    source_url: z.string().nullable(),
    message: z.string(),
    reporter_email: z.string().nullable(),
    status: z.enum(['open', 'resolved', 'ignored']),
    created_at: z.string(),
  })
  .openapi('Submission');
