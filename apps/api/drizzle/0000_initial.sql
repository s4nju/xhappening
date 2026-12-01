-- Initial PostgreSQL schema for xhappening.com (What Happened on Twitter Today?)
-- Includes FTS generated tsvector & pg_trgm trigram search indexes.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Enums
DO $$ BEGIN
  CREATE TYPE category_enum AS ENUM (
    'news_politics', 'pop_culture', 'tech_ai',
    'creators_drama', 'sports', 'business_crypto', 'memes_viral'
  );
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE heat_tier_enum AS ENUM ('simmering', 'trending', 'blowing_up', 'all_timer');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE verification_status_enum AS ENUM (
    'confirmed_news', 'viral_discourse', 'unverified_rumor', 'debunked'
  );
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE editorial_state_enum AS ENUM ('draft', 'published', 'archived');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE entity_type_enum AS ENUM ('person', 'brand', 'group', 'meme');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

-- 1. Entities (People, Brands, Groups, Memes)
CREATE TABLE IF NOT EXISTS entities (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                  TEXT NOT NULL UNIQUE,
  name                  TEXT NOT NULL,
  x_handle              TEXT,
  entity_type           entity_type_enum NOT NULL DEFAULT 'person',
  short_bio             TEXT,
  avatar_r2_key         TEXT,
  main_character_count  INT NOT NULL DEFAULT 0,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Multi-Day Story Arcs (Sagas)
CREATE TABLE IF NOT EXISTS story_arcs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug            TEXT NOT NULL UNIQUE,
  title           TEXT NOT NULL,
  current_summary TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'ongoing', -- developing | ongoing | resolved
  first_seen_date DATE NOT NULL,
  last_updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Daily Editions (Anchored to US Eastern Time YYYY-MM-DD)
CREATE TABLE IF NOT EXISTS daily_editions (
  edition_date             DATE PRIMARY KEY,
  headline_summary         TEXT,
  main_character_entity_id UUID REFERENCES entities(id) ON DELETE SET NULL,
  main_character_event_id  UUID, -- FK added after events table
  main_character_blurb     TEXT,
  og_image_r2_key          TEXT,
  is_autopilot_edition     BOOLEAN NOT NULL DEFAULT false,
  digest_sent_at           TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 4. Events (Single-Day Entries)
CREATE TABLE IF NOT EXISTS events (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                TEXT NOT NULL UNIQUE,
  edition_date        DATE NOT NULL REFERENCES daily_editions(edition_date) ON DELETE CASCADE,
  story_arc_id        UUID REFERENCES story_arcs(id) ON DELETE SET NULL,
  headline            TEXT NOT NULL,
  category            category_enum NOT NULL,
  verification_status verification_status_enum NOT NULL DEFAULT 'viral_discourse',
  heat_tier           heat_tier_enum NOT NULL DEFAULT 'trending',
  pin_order           INT,
  tldr_bullets        JSONB NOT NULL DEFAULT '[]'::jsonb,
  origin_summary      TEXT NOT NULL,
  discourse_summary   TEXT NOT NULL,
  editorial_state     editorial_state_enum NOT NULL DEFAULT 'draft',
  is_autopilot        BOOLEAN NOT NULL DEFAULT false,
  og_image_r2_key     TEXT,
  correction_note     TEXT,
  corrected_at        TIMESTAMPTZ,
  published_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  search_vector       TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(headline, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(origin_summary, '') || ' ' || coalesce(discourse_summary, '')), 'B')
  ) STORED
);

DO $$ BEGIN
  ALTER TABLE daily_editions
    ADD CONSTRAINT fk_mc_event FOREIGN KEY (main_character_event_id) REFERENCES events(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN null;
END $$;

-- 5. Same-Day Event Updates (Chronological Escalations)
CREATE TABLE IF NOT EXISTS event_updates (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id     UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  summary      TEXT NOT NULL,
  occurred_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 6. Receipts (Deletion-Proof Persisted Posts & Media)
CREATE TABLE IF NOT EXISTS receipts (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id             UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  event_update_id      UUID REFERENCES event_updates(id) ON DELETE SET NULL,
  platform             TEXT NOT NULL DEFAULT 'x',
  external_post_id     TEXT,
  author_handle        TEXT NOT NULL,
  author_name          TEXT NOT NULL,
  author_avatar_r2_key TEXT,
  content_snapshot     TEXT NOT NULL,
  quoted_handle        TEXT,
  quoted_snapshot      TEXT,
  media_r2_key         TEXT,
  source_url           TEXT NOT NULL,
  archive_url          TEXT,
  engagement_snapshot  JSONB DEFAULT '{}'::jsonb,
  is_deleted           BOOLEAN NOT NULL DEFAULT false,
  posted_at            TIMESTAMPTZ,
  sort_order           INT NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 7. Event <-> Entity Join Table
CREATE TABLE IF NOT EXISTS event_entities (
  event_id  UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  role      TEXT NOT NULL DEFAULT 'mentioned',
  PRIMARY KEY (event_id, entity_id)
);

-- 8. Ingestion Candidates (Triage Queue)
CREATE TABLE IF NOT EXISTS ingestion_candidates (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cluster_hash              TEXT NOT NULL UNIQUE,
  edition_date              DATE NOT NULL,
  signal_sources            JSONB NOT NULL DEFAULT '[]'::jsonb,
  source_count              INT NOT NULL DEFAULT 1,
  suggested_action          TEXT NOT NULL DEFAULT 'new_event',
  matched_event_id          UUID REFERENCES events(id) ON DELETE SET NULL,
  matched_story_arc_id      UUID REFERENCES story_arcs(id) ON DELETE SET NULL,
  llm_draft                 JSONB NOT NULL,
  hydrated_receipts         JSONB NOT NULL DEFAULT '[]'::jsonb,
  has_personal_allegation   BOOLEAN NOT NULL DEFAULT false,
  confidence_score          REAL NOT NULL DEFAULT 0.5,
  triage_status             TEXT NOT NULL DEFAULT 'pending',
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at               TIMESTAMPTZ
);

-- 9. Reader Submissions (Turnstile-Protected Tips & Error Reports)
CREATE TABLE IF NOT EXISTS submissions (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind           TEXT NOT NULL,
  event_id       UUID REFERENCES events(id) ON DELETE SET NULL,
  source_url     TEXT,
  message        TEXT NOT NULL,
  reporter_email TEXT,
  status         TEXT NOT NULL DEFAULT 'open',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 10. Newsletter Subscribers (Resend)
CREATE TABLE IF NOT EXISTS subscribers (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email             TEXT NOT NULL UNIQUE,
  cadence           TEXT NOT NULL DEFAULT 'daily',
  status            TEXT NOT NULL DEFAULT 'pending',
  confirm_token     TEXT UNIQUE,
  unsubscribe_token TEXT NOT NULL UNIQUE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at      TIMESTAMPTZ
);

-- 11. Runtime Settings (Autopilot Toggle, Sweep Cursors)
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Search & Query Indexes
CREATE INDEX IF NOT EXISTS idx_events_edition_published
  ON events (edition_date DESC, editorial_state, pin_order NULLS LAST, published_at DESC);

CREATE INDEX IF NOT EXISTS idx_events_category
  ON events (category, published_at DESC)
  WHERE editorial_state = 'published';

CREATE INDEX IF NOT EXISTS idx_events_fts
  ON events USING GIN (search_vector);

CREATE INDEX IF NOT EXISTS idx_entities_name_trgm
  ON entities USING GIN (name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_entities_handle_trgm
  ON entities USING GIN (x_handle gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_story_arcs_title_trgm
  ON story_arcs USING GIN (title gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_receipts_event_sort
  ON receipts (event_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_receipts_handle_trgm
  ON receipts USING GIN (author_handle gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_receipts_content_fts
  ON receipts USING GIN (to_tsvector('english', coalesce(content_snapshot, '') || ' ' || coalesce(quoted_snapshot, '')));

CREATE INDEX IF NOT EXISTS idx_candidates_pending
  ON ingestion_candidates (triage_status, created_at DESC);
