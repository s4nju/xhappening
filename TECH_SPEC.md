# Technical Architecture & Implementation Spec — `xhappening.com`

> [!NOTE]
> Companion technical blueprint to [PRD.md](./PRD.md) (v2.0). Designed for immediate scaffolding across three independent repositories.

---

## 1. Repository & Deployment Topology

```text
1. xhappening-api   -> https://api.xhappening.com   (Railway: Node 22 + Hono + Drizzle + Railway Postgres)
2. xhappening-web   -> https://xhappening.com       (Cloudflare Pages/Workers: Astro 5 + Tailwind v4 + @ui-sdk/core)
3. xhappening-admin -> https://admin.xhappening.com (Cloudflare Pages: Vite + React 19 + Tailwind v4 + shadcn/ui + @ui-sdk/core)
   Asset CDN        -> https://cdn.xhappening.com   (Cloudflare R2 public bucket: receipt images + generated OG PNGs)
```

### Cross-Repo Type Safety (Zero Drift)
- `xhappening-api` uses **`@hono/zod-openapi`** to expose `GET /openapi.json` (disabled or gated in prod if desired, always live locally/CI).
- Both `xhappening-web` and `xhappening-admin` run a single script (`npm run sync:types`) using **`openapi-typescript`** to regenerate `src/lib/api-types.d.ts` directly from `xhappening-api`.

---

## 2. Database Schema (Railway PostgreSQL + Drizzle ORM)

### Core Tables & Search Indexes

```sql
-- Enums
CREATE TYPE category_enum AS ENUM (
  'news_politics', 'pop_culture', 'tech_ai',
  'creators_drama', 'sports', 'business_crypto', 'memes_viral'
);

CREATE TYPE heat_tier_enum AS ENUM ('simmering', 'trending', 'blowing_up', 'all_timer');

CREATE TYPE verification_status_enum AS ENUM (
  'confirmed_news', 'viral_discourse', 'unverified_rumor', 'debunked'
);

CREATE TYPE editorial_state_enum AS ENUM ('draft', 'published', 'archived');

CREATE TYPE entity_type_enum AS ENUM ('person', 'brand', 'group', 'meme');

-- 1. Entities (People, Brands, Groups, Memes)
CREATE TABLE entities (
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
CREATE TABLE story_arcs (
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
CREATE TABLE daily_editions (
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
CREATE TABLE events (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                TEXT NOT NULL UNIQUE, -- e.g. 2026-12-01-short-slug
  edition_date        DATE NOT NULL REFERENCES daily_editions(edition_date) ON DELETE CASCADE,
  story_arc_id        UUID REFERENCES story_arcs(id) ON DELETE SET NULL,
  headline            TEXT NOT NULL,
  category            category_enum NOT NULL,
  verification_status verification_status_enum NOT NULL DEFAULT 'viral_discourse',
  heat_tier           heat_tier_enum NOT NULL DEFAULT 'trending',
  pin_order           INT, -- NULL = sort by heat_tier desc, published_at desc; 1..N = pinned top
  tldr_bullets        JSONB NOT NULL DEFAULT '[]'::jsonb, -- string[] (2-3 crisp bullets)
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
  -- Generated FTS vector
  search_vector       TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(headline, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(origin_summary, '') || ' ' || coalesce(discourse_summary, '')), 'B')
  ) STORED
);

ALTER TABLE daily_editions
  ADD CONSTRAINT fk_mc_event FOREIGN KEY (main_character_event_id) REFERENCES events(id) ON DELETE SET NULL;

-- 5. Same-Day Event Updates (Chronological Escalations)
CREATE TABLE event_updates (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id     UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  summary      TEXT NOT NULL,
  occurred_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 6. Receipts (Deletion-Proof Persisted Posts & Media)
CREATE TABLE receipts (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id             UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  event_update_id      UUID REFERENCES event_updates(id) ON DELETE SET NULL,
  platform             TEXT NOT NULL DEFAULT 'x', -- x | article | reddit | bluesky
  external_post_id     TEXT,
  author_handle        TEXT NOT NULL,
  author_name          TEXT NOT NULL,
  author_avatar_r2_key TEXT,
  content_snapshot     TEXT NOT NULL,
  quoted_handle        TEXT,
  quoted_snapshot      TEXT,
  media_r2_key         TEXT, -- optional manual screenshot / meme upload
  source_url           TEXT NOT NULL,
  archive_url          TEXT, -- Wayback Machine snapshot URL
  engagement_snapshot  JSONB DEFAULT '{}'::jsonb, -- { likes, reposts, replies, views }
  is_deleted           BOOLEAN NOT NULL DEFAULT false,
  posted_at            TIMESTAMPTZ,
  sort_order           INT NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 7. Event <-> Entity Join Table
CREATE TABLE event_entities (
  event_id  UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  role      TEXT NOT NULL DEFAULT 'mentioned', -- primary | mentioned
  PRIMARY KEY (event_id, entity_id)
);

-- 8. Ingestion Candidates (Triage Queue)
CREATE TABLE ingestion_candidates (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cluster_hash              TEXT NOT NULL UNIQUE,
  edition_date              DATE NOT NULL,
  signal_sources            JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{ provider, url, title, score }]
  source_count              INT NOT NULL DEFAULT 1,
  suggested_action          TEXT NOT NULL DEFAULT 'new_event', -- new_event | append_update
  matched_event_id          UUID REFERENCES events(id) ON DELETE SET NULL,
  matched_story_arc_id      UUID REFERENCES story_arcs(id) ON DELETE SET NULL,
  llm_draft                 JSONB NOT NULL, -- Zod-validated structured draft
  hydrated_receipts         JSONB NOT NULL DEFAULT '[]'::jsonb,
  has_personal_allegation   BOOLEAN NOT NULL DEFAULT false,
  confidence_score          REAL NOT NULL DEFAULT 0.5,
  triage_status             TEXT NOT NULL DEFAULT 'pending', -- pending | approved | dismissed | auto_published
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at               TIMESTAMPTZ
);

-- 9. Reader Submissions (Turnstile-Protected Tips & Error Reports)
CREATE TABLE submissions (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind           TEXT NOT NULL, -- 'tip' | 'error_report'
  event_id       UUID REFERENCES events(id) ON DELETE SET NULL,
  source_url     TEXT,
  message        TEXT NOT NULL,
  reporter_email TEXT,
  status         TEXT NOT NULL DEFAULT 'open', -- open | resolved | ignored
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 10. Newsletter Subscribers (Resend)
CREATE TABLE subscribers (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email             TEXT NOT NULL UNIQUE,
  cadence           TEXT NOT NULL DEFAULT 'daily', -- daily | weekly
  status            TEXT NOT NULL DEFAULT 'pending', -- pending | active | unsubscribed
  confirm_token     TEXT UNIQUE,
  unsubscribe_token TEXT NOT NULL UNIQUE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at      TIMESTAMPTZ
);

-- 11. Runtime Settings (Autopilot Toggle, Sweep Cursors)
CREATE TABLE app_settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Indexes
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX idx_events_edition_published ON events (edition_date DESC, editorial_state, pin_order NULLS LAST, published_at DESC);
CREATE INDEX idx_events_category ON events (category, published_at DESC) WHERE editorial_state = 'published';
CREATE INDEX idx_events_fts ON events USING GIN (search_vector);
CREATE INDEX idx_entities_name_trgm ON entities USING GIN (name gin_trgm_ops);
CREATE INDEX idx_entities_handle_trgm ON entities USING GIN (x_handle gin_trgm_ops);
CREATE INDEX idx_candidates_pending ON ingestion_candidates (triage_status, created_at DESC);
```

---

## 3. REST API Contract & Security (`api.xhappening.com`)

### Security Model Across Subdomains
1. **Admin Login (`POST /admin/auth/login`):**
   - Verifies password against PBKDF2/Argon2 hash stored in `ADMIN_PASSWORD_HASH` (timing-safe comparison + IP rate limit: 5 attempts / 15 min).
   - Sets cookie: `xh_admin_session=<payload>.<hmac_sha256>; HttpOnly; Secure; SameSite=Lax; Domain=.xhappening.com; Path=/; Max-Age=604800` (local dev omits `Domain` & `Secure`).
2. **CORS & CSRF Protection:**
   - Strict CORS allowlist for `/admin/*`: `https://admin.xhappening.com` (and `http://localhost:5173` in dev) with `credentials: true`.
   - All state-mutating `/admin/*` requests (`POST`, `PATCH`, `DELETE`) verify the `Origin` header matches the exact allowlist.
3. **Public Caching & Instant Invalidation:**
   - `GET /v1/*` responses return `Cache-Control: public, s-maxage=300, stale-while-revalidate=600`.
   - On any Publish / Update / Main Character change, `xhappening-api` calls Cloudflare's Cache Purge API for affected routes (`/`, `/day/YYYY-MM-DD`, `/event/[slug]`, `/story/[slug]`, `/who/[slug]`).

### Key Endpoints

| Scope | Method & Path | Purpose |
| :--- | :--- | :--- |
| **Public** | `GET /v1/editions/today` | Current US-ET edition + early-day fallback (yesterday's edition if < 3 published today) |
| **Public** | `GET /v1/editions/:date` | Specific `YYYY-MM-DD` edition, Main Character, ranked events |
| **Public** | `GET /v1/archive/dates` | List of dates with event counts (powers Calendar Date Picker) |
| **Public** | `GET /v1/events/:slug` | Full Event brief, Same-Day Updates, Receipts, Entities, parent Story Arc |
| **Public** | `GET /v1/stories/:slug` | Multi-day Story Arc summary + chronological timeline of Events |
| **Public** | `GET /v1/entities/:slug` | Entity profile, Main Character count, and chronological Event appearances |
| **Public** | `GET /v1/categories/:category` | Paginated feed filtered by beat |
| **Public** | `GET /v1/search?q=...` | Unified Postgres FTS + trigram search across Events, Story Arcs, and Entities |
| **Public** | `POST /v1/submissions` | Turnstile-verified `"Report an Error"` or `"Submit a Tip"` intake |
| **Public** | `POST /v1/subscribers` & `GET /v1/subscribers/confirm|unsubscribe` | Double opt-in newsletter management |
| **Admin** | `POST /admin/auth/login`, `POST /admin/auth/logout`, `GET /admin/auth/me` | Session management |
| **Admin** | `GET /admin/candidates` & `POST /admin/pipeline/sweep` | View triage queue & manually trigger a sweep |
| **Admin** | `POST /admin/candidates/:id/approve` & `/dismiss` | Convert candidate -> Event or Same-Day Update, or dismiss hash |
| **Admin** | `CRUD /admin/events`, `POST /admin/events/:id/updates`, `POST /admin/events/:id/publish` | Full editorial control + cache purge + OG PNG build |
| **Admin** | `CRUD /admin/stories`, `CRUD /admin/entities`, `PATCH /admin/editions/:date/main-character` | Sagas, Entities, and Main Character crowning |
| **Admin** | `POST /admin/uploads/receipt-image` | Upload manual receipt screenshot -> Cloudflare R2 |
| **Admin** | `GET /admin/digest/:date/preview` & `POST /admin/digest/:date/send` | Preview HTML email + social thread + OG card, and 1-click Resend broadcast |
| **Admin** | `GET /admin/submissions`, `PATCH /admin/submissions/:id`, `PATCH /admin/settings/autopilot` | Review reader tips/corrections & toggle Autopilot Mode |

---

## 4. Option B3 Ingestion Pipeline & OpenRouter Prompt Contract

### `SignalProvider` Interface (`xhappening-api/src/pipeline/providers/`)
```ts
export interface RawSignal {
  provider: 'grok_x_search' | 'reddit' | 'google_trends' | 'rss';
  externalId: string;
  categoryHint?: Category;
  title: string;
  summary: string;
  url: string;
  candidateTweetUrls: string[];
  engagementMetric?: number;
  detectedAt: string;
}

export interface SignalProvider {
  name: RawSignal['provider'];
  fetchSignals(since: Date): Promise<RawSignal[]>;
}
```

### 4-Hour Job Stages (Railway Cron / `node-cron`)
1. **Collect (Parallel):**
   - `GrokXSearchProvider`: Runs 7 concise category-scoped prompts (or 2 batched prompts covering all 7 beats) via xAI Responses/Live X Search API asking for the top viral English-language X/Twitter stories & controversies from the last 4–6 hours, returning canonical tweet URLs + handles.
   - `RedditProvider`: Fetches rising/hot JSON from curated English culture/news/drama/sports subreddits.
   - `TrendsAndRssProvider`: Fetches US/UK/Global Google Trends RSS + HN + select internet-culture RSS feeds.
2. **Cluster & Draft (`OpenRouter` -> `DRAFT_LLM_MODEL`, default `deepseek/deepseek-v4.1-flash-1017`):**
   - Feeds raw signals + **today's existing published/draft Events** + **last 14 days of active Story Arcs** into a strict JSON-schema prompt.
   - System prompt enforces:
     - **Attribution-first neutrality** (*"Users accused..."*, *"In a post on X..."* — never state unverified accusations as fact).
     - **Hard exclusions** (reject private individuals/doxxing, minors, spam/crypto shills).
     - **Same-day escalation matching** (`suggested_action: "append_update"` + `matched_event_id` if it's a plot twist on an existing today story).
     - **`has_personal_allegation` boolean** (strictly blocks Autopilot Mode from auto-publishing sensitive drama).
     - **Zero fabrication** (never invent tweet quotes; flag missing receipts).
3. **Hydrate Receipts (`Official X API v2 Pay-Per-Use`):**
   - Deduplicates candidate tweet IDs across new clusters (hard budget cap: max 20 tweets per 4-hour sweep -> ≤ 120 tweets/day = ~\$0.60/day max, configurable via `MAX_X_READS_PER_SWEEP`).
   - Fetches exact `text`, `author`, `created_at`, `public_metrics`, and `referenced_tweets` (quoted text).
4. **Autopilot Safety Check (Only if `app_settings.autopilot_enabled === true`):**
   - Auto-publishes ONLY candidates where `source_count >= 2`, `has_personal_allegation === false`, `confidence_score >= 0.85`, and `(verification_status === 'confirmed_news' || category in ['sports', 'tech_ai', 'memes_viral'])`. Stamps `is_autopilot = true`.
5. **Async Receipt Preservation:**
   - On Publish, enqueues fire-and-forget Wayback Machine save (`https://web.archive.org/save/<source_url>`) and updates `receipts.archive_url` when returned.

---

## 5. Design System Spec (`ui-sdk` + `shadcn/ui`)

### Dark Wire / Terminal Theme Tokens (`global.css` shared pattern across `web` & `admin`)

```css
:root {
  /* Dark-First Wire / Terminal Magazine Palette */
  --background: #0a0a0b;
  --foreground: #f4f4f5;
  --card: #111114;
  --card-foreground: #f4f4f5;
  --popover: #141418;
  --popover-foreground: #f4f4f5;
  --muted: #1a1a1f;
  --muted-foreground: #9ca3af;
  --border: #26262c;
  --input: #26262c;
  --ring: #ff3b1d;

  /* Editorial Signal Accents */
  --primary: #ff3b1d;            /* Electric Vermilion: Main Character / Breaking */
  --primary-foreground: #ffffff;
  --accent-heat: #d9ff00;        /* Acid Lime: All-Timer / Live Pulse */
  --accent-verified: #10b981;    /* Terminal Emerald: Confirmed News */
  --accent-warn: #f59e0b;        /* Amber: Unverified Rumor / Blowing Up */
  --accent-danger: #ef4444;      /* Crimson: Deleted Receipt / Debunked */

  /* Sharp Print-Meets-Terminal Geometry */
  --radius: 2px;
}
```

### Typography & Component Mapping

| Layer | `xhappening-web` (`Astro` on Cloudflare) | `xhappening-admin` (`Vite + React` on Cloudflare) |
| :--- | :--- | :--- |
| **Display Headlines** | `Space Grotesk` (700, tight `-0.03em` tracking) | `Space Grotesk` (600–700) |
| **Body Copy** | `Inter` (400/500, comfortable `1.6` leading) | `Inter` (14px dense UI) |
| **Meta / Wire / Handles** | `JetBrains Mono` (11px–13px uppercase stamps, `@handles`, timestamps, ticker) | `JetBrains Mono` (IDs, cluster scores, JSON debug, timestamps) |
| **`@ui-sdk/core` Primitives** | `CommandDialog` (`Cmd+K` search), `Popover` + `Calendar` (date archive switcher), `Dialog` (Turnstile Tip/Error modal), `Tabs` (category roving focus) | `Combobox` (Story Arc & Entity search/attach), `Dialog`/`Sheet` (Digest Studio & OG preview), `Listbox` (keyboard `J`/`K` triage queue), `Switch` (Autopilot toggle) |
| **`shadcn/ui` Styling** | Tokenized utility classes & `cn()` conventions styled in Astro + lightweight islands | Full `shadcn/ui` component library (`Button`, `Badge`, `Input`, `Textarea`, `Select`, `Table`, `Sheet`, `Tabs`, `Toast`) themed to dark wire tokens |

### Homepage Wireframe (`xhappening.com`)

```text
+---------------------------------------------------------------------------------+
| [● LIVE WIRE] DEC 01, 2026 (ET) · 9 STORIES · MAIN CHARACTER: @HANDLE · 14M AGO |
+---------------------------------------------------------------------------------+
| WHAT HAPPENED ON TWITTER TODAY?   [< NOV 30 | DEC 01 | NEXT >]  [⌘K]  [DIGEST]  |
+---------------------------------------------------------------------------------+
| ALL | NEWS & POLITICS | POP CULTURE | TECH & AI | CREATORS | SPORTS | MEMES     |
+---------------------------------------------------------------------------------+
| [ MAIN CHARACTER OF THE DAY ]                       |  [ ACTIVE SAGAS ]         |
|  @HANDLE / ENTITY NAME                              |  01. Saga Title (Day 4)   |
|  "Punchy 1-line headline explaining why they        |  02. Saga Title (Day 2)   |
|   dominated the timeline today."                    |                           |
|  [BLOWING UP] [VIRAL DISCOURSE] [4 RECEIPTS]  ->    |  [ GET THE 8:30 PM WRAP ] |
|                                                     |  [ email@domain.com ] [GO]|
+-----------------------------------------------------+---------------------------+
| 01  [ALL-TIMER] [POP CULTURE] [CONFIRMED NEWS]                    3 RECEIPTS -> |
|     Sharp Neutral Headline That Summarizes The Story In Under 90 Chars          |
|     2-line scannable TL;DR summary giving the reader immediate context...       |
|     TAGS: @handle1 · @handle2 · SAGA: Name (Day 2) · UPDATED 2:15 PM ET         |
+---------------------------------------------------------------------------------+
| 02  [BLOWING UP] [TECH & AI] [VIRAL DISCOURSE]                    5 RECEIPTS -> |
|     ...                                                                         |
+---------------------------------------------------------------------------------+
| Independent internet-culture archive. Not affiliated with X Corp. [Tip / Error] |
+---------------------------------------------------------------------------------+
```

### Pre-Rendered OG Share Cards (Satori + Resvg -> R2)
- Generated on Railway (`xhappening-api`) using `satori` + `@resvg/resvg-js` whenever an Event or Daily Edition is published/updated, then uploaded to Cloudflare R2 (`cdn.xhappening.com/og/...`).
- 3 templates (`1200x630` PNG): **Daily Edition Recap Card**, **Main Character Spotlight Card**, and **Individual Event Brief Card**—matching the `#0A0A0B` dark wire/terminal aesthetic so every X/Bluesky share looks unmistakably branded.

---

## 9. Environment Variables Matrix

| Repo | Required Environment Variables |
| :--- | :--- |
| **`xhappening-api`** (Railway) | `DATABASE_URL`, `PORT`, `NODE_ENV`, `ADMIN_PASSWORD_HASH`, `SESSION_SECRET`, `ADMIN_ORIGIN` (`https://admin.xhappening.com`), `WEB_ORIGIN` (`https://xhappening.com`), `XAI_API_KEY`, `OPENROUTER_API_KEY`, `DRAFT_LLM_MODEL` (`deepseek/deepseek-v4.1-flash-1017`), `X_API_BEARER_TOKEN`, `MAX_X_READS_PER_SWEEP` (`20`), `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, `R2_PUBLIC_URL` (`https://cdn.xhappening.com`), `CF_ZONE_ID`, `CF_CACHE_PURGE_TOKEN`, `TURNSTILE_SECRET_KEY`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL` |
| **`xhappening-web`** (Cloudflare) | `PUBLIC_API_URL` (`https://api.xhappening.com`), `PUBLIC_CDN_URL` (`https://cdn.xhappening.com`), `PUBLIC_TURNSTILE_SITE_KEY`, `PUBLIC_SITE_URL` (`https://xhappening.com`) |
| **`xhappening-admin`** (Cloudflare) | `VITE_API_URL` (`https://api.xhappening.com`), `VITE_CDN_URL` (`https://cdn.xhappening.com`). Production public links always use `https://xhappening.com`. |
