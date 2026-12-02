import { sql, type SQL } from 'drizzle-orm';
import {
  boolean,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

// Custom tsvector column type for Postgres full-text search
export const tsvector = customType<{ data: string }>({
  dataType() {
    return 'tsvector';
  },
});

// --- Enums ---
export const categoryEnum = pgEnum('category_enum', [
  'news_politics',
  'pop_culture',
  'tech_ai',
  'creators_drama',
  'sports',
  'business_crypto',
  'memes_viral',
]);

export const heatTierEnum = pgEnum('heat_tier_enum', [
  'simmering',
  'trending',
  'blowing_up',
  'all_timer',
]);

export const verificationStatusEnum = pgEnum('verification_status_enum', [
  'confirmed_news',
  'viral_discourse',
  'unverified_rumor',
  'debunked',
]);

export const editorialStateEnum = pgEnum('editorial_state_enum', [
  'draft',
  'published',
  'archived',
]);

export const entityTypeEnum = pgEnum('entity_type_enum', [
  'person',
  'brand',
  'group',
  'meme',
]);

// --- JSONB Helper Types ---
export interface EngagementSnapshot {
  likes?: number;
  reposts?: number;
  replies?: number;
  views?: number;
  bookmarks?: number;
}

export type SignalProviderName =
  | 'twitterapi_io'
  | 'socialdata'
  | 'grok_x_search'
  | 'reddit'
  | 'google_trends'
  | 'rss';

export type PipelineBudgetProvider =
  | 'twitterapi_io'
  | 'socialdata'
  | 'grok_x_search'
  | 'x_api_v2'
  | 'openrouter';

export interface SignalSourceItem {
  provider: SignalProviderName;
  url: string;
  title: string;
  score?: number;
}

export interface HydratedReceiptDraft {
  platform: 'x' | 'article' | 'reddit' | 'bluesky';
  external_post_id?: string | null;
  author_handle: string;
  author_name: string;
  content_snapshot: string;
  quoted_handle?: string | null;
  quoted_snapshot?: string | null;
  media_url?: string | null;
  media_r2_key?: string | null;
  source_url: string;
  engagement_snapshot?: EngagementSnapshot;
  is_deleted?: boolean;
  posted_at?: string | null;
}

export interface LlmCandidateDraft {
  headline: string;
  slug_suggestion: string;
  category: (typeof categoryEnum.enumValues)[number];
  verification_status: (typeof verificationStatusEnum.enumValues)[number];
  heat_tier: (typeof heatTierEnum.enumValues)[number];
  tldr_bullets: string[];
  origin_summary: string;
  discourse_summary: string;
  update_summary?: string | null;
  entities: Array<{
    name: string;
    x_handle?: string | null;
    entity_type: (typeof entityTypeEnum.enumValues)[number];
    role: 'primary' | 'mentioned';
  }>;
  candidate_tweet_urls: string[];
  missing_receipts?: boolean;
}

// --- 1. Entities (People, Brands, Groups, Memes) ---
export const entities = pgTable(
  'entities',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    slug: text('slug').notNull().unique(),
    name: text('name').notNull(),
    xHandle: text('x_handle'),
    entityType: entityTypeEnum('entity_type').notNull().default('person'),
    shortBio: text('short_bio'),
    avatarR2Key: text('avatar_r2_key'),
    mainCharacterCount: integer('main_character_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_entities_name_trgm').using('gin', sql`${table.name} gin_trgm_ops`),
    index('idx_entities_handle_trgm').using('gin', sql`${table.xHandle} gin_trgm_ops`),
  ],
);

// --- 2. Multi-Day Story Arcs (Sagas) ---
export const storyArcs = pgTable(
  'story_arcs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    slug: text('slug').notNull().unique(),
    title: text('title').notNull(),
    currentSummary: text('current_summary').notNull(),
    status: text('status').notNull().default('ongoing'), // developing | ongoing | resolved
    firstSeenDate: date('first_seen_date', { mode: 'string' }).notNull(),
    lastUpdatedAt: timestamp('last_updated_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_story_arcs_title_trgm').using('gin', sql`${table.title} gin_trgm_ops`),
  ],
);

// --- 3. Daily Editions (Anchored to US Eastern Time YYYY-MM-DD) ---
export const dailyEditions = pgTable('daily_editions', {
  editionDate: date('edition_date', { mode: 'string' }).primaryKey(),
  headlineSummary: text('headline_summary'),
  mainCharacterEntityId: uuid('main_character_entity_id').references(() => entities.id, {
    onDelete: 'set null',
  }),
  mainCharacterEventId: uuid('main_character_event_id'), // FK constraint fk_mc_event enforced in SQL migration
  mainCharacterBlurb: text('main_character_blurb'),
  ogImageR2Key: text('og_image_r2_key'),
  isAutopilotEdition: boolean('is_autopilot_edition').notNull().default(false),
  digestSentAt: timestamp('digest_sent_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// --- 4. Events (Single-Day Entries) ---
export const events = pgTable(
  'events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    slug: text('slug').notNull().unique(),
    editionDate: date('edition_date', { mode: 'string' })
      .notNull()
      .references(() => dailyEditions.editionDate, { onDelete: 'cascade' }),
    storyArcId: uuid('story_arc_id').references(() => storyArcs.id, {
      onDelete: 'set null',
    }),
    headline: text('headline').notNull(),
    category: categoryEnum('category').notNull(),
    verificationStatus: verificationStatusEnum('verification_status')
      .notNull()
      .default('viral_discourse'),
    heatTier: heatTierEnum('heat_tier').notNull().default('trending'),
    pinOrder: integer('pin_order'),
    tldrBullets: jsonb('tldr_bullets').$type<string[]>().notNull().default([]),
    originSummary: text('origin_summary').notNull(),
    discourseSummary: text('discourse_summary').notNull(),
    editorialState: editorialStateEnum('editorial_state').notNull().default('draft'),
    isAutopilot: boolean('is_autopilot').notNull().default(false),
    ogImageR2Key: text('og_image_r2_key'),
    correctionNote: text('correction_note'),
    correctedAt: timestamp('corrected_at', { withTimezone: true }),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    searchVector: tsvector('search_vector').generatedAlwaysAs(
      (): SQL =>
        sql`setweight(to_tsvector('english', coalesce(${events.headline}, '')), 'A') || setweight(to_tsvector('english', coalesce(${events.originSummary}, '') || ' ' || coalesce(${events.discourseSummary}, '')), 'B')`,
    ),
  },
  (table) => [
    index('idx_events_edition_published').on(
      table.editionDate,
      table.editorialState,
      table.pinOrder,
      table.publishedAt,
    ),
    index('idx_events_category')
      .on(table.category, table.publishedAt)
      .where(sql`${table.editorialState} = 'published'`),
    index('idx_events_fts').using('gin', table.searchVector),
  ],
);

// --- 5. Same-Day Event Updates (Chronological Escalations) ---
export const eventUpdates = pgTable('event_updates', {
  id: uuid('id').defaultRandom().primaryKey(),
  eventId: uuid('event_id')
    .notNull()
    .references(() => events.id, { onDelete: 'cascade' }),
  summary: text('summary').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// --- 6. Receipts (Deletion-Proof Persisted Posts & Media) ---
export const receipts = pgTable(
  'receipts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    eventUpdateId: uuid('event_update_id').references(() => eventUpdates.id, {
      onDelete: 'set null',
    }),
    platform: text('platform').notNull().default('x'), // x | article | reddit | bluesky
    externalPostId: text('external_post_id'),
    authorHandle: text('author_handle').notNull(),
    authorName: text('author_name').notNull(),
    authorAvatarR2Key: text('author_avatar_r2_key'),
    contentSnapshot: text('content_snapshot').notNull(),
    quotedHandle: text('quoted_handle'),
    quotedSnapshot: text('quoted_snapshot'),
    mediaR2Key: text('media_r2_key'),
    sourceUrl: text('source_url').notNull(),
    archiveUrl: text('archive_url'),
    engagementSnapshot: jsonb('engagement_snapshot')
      .$type<EngagementSnapshot>()
      .default({}),
    isDeleted: boolean('is_deleted').notNull().default(false),
    postedAt: timestamp('posted_at', { withTimezone: true }),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_receipts_event_sort').on(table.eventId, table.sortOrder),
    index('idx_receipts_handle_trgm').using('gin', sql`${table.authorHandle} gin_trgm_ops`),
  ],
);

// --- 7. Event <-> Entity Join Table ---
export const eventEntities = pgTable(
  'event_entities',
  {
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    entityId: uuid('entity_id')
      .notNull()
      .references(() => entities.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('mentioned'), // primary | mentioned
  },
  (table) => [primaryKey({ columns: [table.eventId, table.entityId] })],
);

// --- 8. Ingestion Candidates (Triage Queue) ---
export const ingestionCandidates = pgTable(
  'ingestion_candidates',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    clusterHash: text('cluster_hash').notNull().unique(),
    editionDate: date('edition_date', { mode: 'string' }).notNull(),
    signalSources: jsonb('signal_sources').$type<SignalSourceItem[]>().notNull().default([]),
    sourceCount: integer('source_count').notNull().default(1),
    suggestedAction: text('suggested_action').notNull().default('new_event'), // new_event | append_update
    matchedEventId: uuid('matched_event_id').references(() => events.id, {
      onDelete: 'set null',
    }),
    matchedStoryArcId: uuid('matched_story_arc_id').references(() => storyArcs.id, {
      onDelete: 'set null',
    }),
    llmDraft: jsonb('llm_draft').$type<LlmCandidateDraft>().notNull(),
    hydratedReceipts: jsonb('hydrated_receipts')
      .$type<HydratedReceiptDraft[]>()
      .notNull()
      .default([]),
    hasPersonalAllegation: boolean('has_personal_allegation').notNull().default(false),
    confidenceScore: real('confidence_score').notNull().default(0.5),
    triageStatus: text('triage_status').notNull().default('pending'), // pending | approved | dismissed | auto_published
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_candidates_pending').on(table.triageStatus, table.createdAt),
  ],
);

// --- 9. Reader Submissions (Turnstile-Protected Tips & Error Reports) ---
export const submissions = pgTable('submissions', {
  id: uuid('id').defaultRandom().primaryKey(),
  kind: text('kind').notNull(), // tip | error_report | tweet_submission
  eventId: uuid('event_id').references(() => events.id, { onDelete: 'set null' }),
  storyArcId: uuid('story_arc_id').references(() => storyArcs.id, { onDelete: 'set null' }),
  sourceUrl: text('source_url'),
  message: text('message').notNull(),
  reporterEmail: text('reporter_email'),
  status: text('status').notNull().default('open'), // open | resolved | ignored
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// --- 10. Newsletter Subscribers (Resend) ---
export const subscribers = pgTable('subscribers', {
  id: uuid('id').defaultRandom().primaryKey(),
  email: text('email').notNull().unique(),
  status: text('status').notNull().default('pending'), // pending | active | unsubscribed
  confirmToken: text('confirm_token').unique(),
  unsubscribeToken: text('unsubscribe_token').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
});

// --- 11. Runtime Settings (Autopilot Toggle, Grok Audit Schedule, Sweep Cursors) ---
export const appSettings = pgTable('app_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').$type<Record<string, unknown>>().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// --- 12. Pipeline Distributed Lease Locks (PgBouncer/Neon-safe) ---
export const pipelineLocks = pgTable('pipeline_locks', {
  lockKey: text('lock_key').primaryKey(),
  ownerId: text('owner_id').notNull(),
  lockedUntil: timestamp('locked_until', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// --- 13. Pipeline Daily Atomic Spend Ledger ---
export const pipelineUsageDaily = pgTable(
  'pipeline_usage_daily',
  {
    usageDate: date('usage_date', { mode: 'string' }).notNull(),
    provider: text('provider').notNull(),
    requests: integer('requests').notNull().default(0),
    itemsBilled: integer('items_billed').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    estimatedCostUsd: real('estimated_cost_usd').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.usageDate, table.provider] })],
);

// --- 14. Persistent Provider Circuit-Breaker & Cooldown State ---
export const pipelineProviderState = pgTable('pipeline_provider_state', {
  provider: text('provider').primaryKey(),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  circuitOpenUntil: timestamp('circuit_open_until', { withTimezone: true }),
  lastFailoverAt: timestamp('last_failover_at', { withTimezone: true }),
  lastManualRunAt: timestamp('last_manual_run_at', { withTimezone: true }),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
  lastError: text('last_error'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
