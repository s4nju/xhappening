# Product Requirements Document (PRD): What Happened on Twitter Today? (`xhappening.com`)

> [!IMPORTANT]
> **Status:** v2.0 — Final Locked Specification · **Owner:** Solo Founder · **Target:** 2–4 Week MVP Launch
> **Domains:** `xhappening.com` (Public) · `admin.xhappening.com` (Editorial) · `api.xhappening.com` (Backend) · `cdn.xhappening.com` (R2 Media/OG)
> **Companion Doc:** See [TECH_SPEC.md](./TECH_SPEC.md) for the exact Drizzle Postgres schema, OpenAPI contract, ingestion prompts, and `ui-sdk` + `shadcn/ui` component blueprint.

---

## 1. Executive Summary & Product Vision

**What Happened on Twitter Today?** (`xhappening.com`) is a fast, sharp, searchable public directory and daily chronicle of every major news story, viral moment, meme, and controversy breaking across global English-language Twitter/X.

### The Problem
1. **Context collapse:** You open Twitter and see hundreds of quote-tweets roasting someone, with zero explanation of what triggered it.
2. **Ephemerality:** Original tweets get deleted, accounts lock, and threads vanish within hours, erasing the actual receipts.
3. **Algorithmic noise:** Feeds optimize for outrage bait over chronological clarity, making it hard to answer *"What actually happened today?"* in 2 minutes.
4. **No structured archive:** There is no clean, date-indexed, wire-magazine directory dedicated specifically to daily Twitter events, Main Characters, and multi-day sagas.

### The Solution
A dark-mode **internet-culture wire & magazine archive** organized by **Date**, **Story Arc**, and **Main Character**—powered by a 4-hour hybrid ingestion pipeline (**xAI Grok Live X Search + free Reddit/Trends/RSS + OpenRouter/DeepSeek drafting + Official X API v2 receipt hydration**) with a 15–25 minute/day editorial triage workflow, custom deletion-proof Receipt Cards, and an 8:30 PM ET daily digest.

### Brand & Legal Positioning
- **Direct Twitter Branding:** Uses `"What Happened on Twitter Today?"` directly alongside the crisp domain `xhappening.com` for maximum cultural recall and search intent.
- **Required Disclaimer:** Clear footer & About-page notice: *"Independent internet-culture archive. Not affiliated with, endorsed by, or sponsored by X Corp."*

---

## 2. Target Users & Jobs-to-be-Done (JTBD)

Focused on the **global English-reading audience** (US, UK, Canada, Australia, India, and global English internet culture), unified on **US Eastern Time (`America/New_York`)** daily editions.

| Persona | Core Pain | Job-to-be-Done | Primary Entry Point |
| :--- | :--- | :--- | :--- |
| **The "Out of the Loop" Scroller** | Logs off Twitter for 12 hours and feels completely lost by the latest drama or inside joke. | *"Give me the sharp 90-second rundown of what everyone is arguing about today."* | Direct `xhappening.com` bookmark, 8:30 PM ET email digest |
| **The Searcher (SEO Traffic)** | Sees a trending name and Googles `"what happened with [name] on twitter"`. | *"Explain this controversy neutrally with the actual receipts in under a minute."* | Google Search -> `/story/[slug]`, `/who/[slug]`, or `/event/[slug]` |
| **Creators, Journalists & PR/Brand Teams** | Need to monitor flare-ups and brand crises without doomscrolling all day. | *"Help me track global discourse and trace how a multi-day saga unfolded."* | Daily edition, Category filters, Story timelines |
| **Internet Historians / Casual Readers** | Enjoy revisiting iconic internet days and viral meltdowns. | *"Show me what happened on a specific date or a person's history of viral moments."* | Calendar archive (`/day/YYYY-MM-DD`), Main Character pages |

---

## 3. Product Scope & Prioritization

### P0 — MVP Launch (Weeks 1–4)
- **Daily Front Page (`/` & `/day/YYYY-MM-DD`):** Today's US-ET edition featuring a top **Live-Wire Ticker Strip**, asymmetric **Main Character of the Day** spotlight (falls back gracefully to top pinned story before crowning), scannable numbered wire story list, Category filter pills, and Calendar Date Switcher. Includes graceful early-day fallback (`Early Edition — Developing Today` stacked above yesterday's complete edition when < 3 stories are published before mid-morning ET).
- **Event Detail Pages (`/event/[slug]`):** Dedicated Astro SSR page per story with neutral headline, verification stamp, 4-tier Heat stamp, 10-second TL;DR bullets, "How It Started", "The Discourse Split", timestamped **Same-Day Updates** log, custom **Receipt Cards** (persisted DB text + Wayback archive link + optional R2 screenshot), and linked Entities / Story Arc.
- **Multi-Day Story Timelines (`/story/[slug]`):** Vertical chronological rail linking dated Events across days into one saga with a top *"Where Things Stand Now"* summary.
- **Entity / Main Character Archive (`/who/[slug]`):** Auto-generated profile page supporting `person`, `brand`, `group`, and `meme` entities, listing their Main Character crown count and complete appearance log.
- **7 Global Beats & Fast Search:** `News & Politics`, `Pop Culture`, `Tech & AI`, `Creators & Drama`, `Sports`, `Business & Crypto`, `Memes & Viral` + Postgres full-text `Cmd+K` search (`tsvector` + `pg_trgm`) across events, stories, receipts, and entities.
- **Turnstile-Protected Reader Tips & Error Reports (P0):** Lightweight `"Report an Error / Submit a Tip"` dialog protected by Cloudflare Turnstile, feeding directly into `/admin` for fast legal/correction responsiveness and community tip sourcing.
- **Separate Admin Triage App (`admin.xhappening.com`):** Password + signed `HttpOnly` cookie auth; single-screen triage inbox for 4-hour ingestion candidates; 1-click Publish (with automatic Cloudflare cache purge + OG PNG generation), Append Same-Day Update, Merge into Story Arc, Crown Main Character, Pin-to-Top, Dismiss, optional **Autopilot Mode** toggle for days off, and **Submissions** tab.
- **Distribution Engine:** Built-in **Resend** email subscription (Daily 8:30 PM ET + Weekly digest, own Postgres subscriber table) + 1-click Digest Studio preview/send and copy-ready X/Bluesky/Threads recap thread + downloadable magazine PNG card in `admin.xhappening.com`.

### P1 — Fast Follow (Weeks 5–8)
- **"On This Day" & Monthly Best-Of Archive:** Highlight iconic past dates and biggest sagas of the month.
- **RSS / JSON Feeds:** Global and per-category feeds for power users and newsreaders.
- **Automated Social Posting Integration:** Optional 1-click publish directly to Bluesky/Threads/X APIs.

### P2 — Future / Expansion (Month 3+)
- **Pro Alerts & Archive Tier (\$19–\$49/mo):** Real-time brand/entity alerts (email/Slack/webhook) + CSV/API historical archive access for PR teams and journalists.
- **Cross-Platform Velocity Sparklines:** Visual engagement/spread history charts on Story Arc pages.

### Explicit Non-Goals (Do Not Build in V1)
- ❌ **Public comment sections, user accounts, or community voting:** High moderation burden and defamation/harassment liability for a solo operator.
- ❌ **Sub-minute breaking news wire:** Compete on *clarity, editorial structure, and deletion-proof receipts*, not raw latency.
- ❌ **Official X client-side JS tweet embeds or native video hosting:** Slow, breaks visual identity, and vanishes on deletion.

---

## 4. Visual System & UX Direction (`ui-sdk` + `shadcn/ui`)

### Aesthetic: Dark-First Wire / Terminal Magazine
- **Palette:** `#0A0A0B` obsidian background, `#111114` elevated wire panels, crisp `1px` `#26262B` structural hairline grids, `#F4F4F5` primary ink, `#A1A1AA` secondary copy, paired with sharp signal accents:
  - **Main Character / Breaking:** Electric Vermilion (`#FF3B1D`)
  - **All-Timer / High Heat:** Signal Amber/Lime (`#D9FF00` / `#F59E0B`)
  - **Verified / Confirmed:** Terminal Emerald (`#10B981`)
  - **Deleted Receipt / Debunked:** Crimson Alert (`#EF4444`)
- **Typography:** High-contrast editorial display sans/serif for headlines (`Instrument Serif` or `Space Grotesk` / `Syne` display headings), clean neo-grotesque body (`Inter`), and strict monospace (`JetBrains Mono`) for dates, `@handles`, timestamps, heat tiers, verification stamps, and the top Ticker Strip.
- **Component & Primitive Architecture:**
  - Design tokens follow the **`shadcn/ui` CSS variable system** (sharp `0px–2px` border radius, crisp focus rings, flat hairline cards).
  - **`xhappening-web` (Astro):** Uses **`@ui-sdk/core`** behavior primitives (keyboard navigation, focus traps, roving focus, popovers) for zero-bloat interactive controls (`Cmd+K` Search Dialog, Calendar Date Picker, Turnstile Report/Tip Modal) while keeping story pages 100% crisp Astro SSR with clean full-page click-through navigation.
  - **`xhappening-admin` (Vite + React):** Uses **`shadcn/ui` components** backed by **`ui-sdk`** primitives for high-speed keyboard-driven triage (Inbox split-pane, Story Arc & Entity comboboxes, Digest Studio sheet, Submissions table).

### Reading Flow & Key Modules
1. **Top Ticker Bar:** `EDITION: DEC 01, 2026 (ET) · 9 STORIES · MAIN CHARACTER: @HANDLE · LAST SWEEP 14M AGO · [CMD+K SEARCH] · [DAILY DIGEST]`
2. **Main Character of the Day Hero:** Asymmetric dark magazine block crowning 1 Entity (`Person`, `Brand`, `Group`, or `Meme`), 1-line verdict of why they owned the timeline, Heat stamp, and direct links to the primary Event & Entity archive.
3. **Numbered Wire List (`01`..`12`):** Ranked by **4-tier Heat Stamp** (`ALL-TIMER` > `BLOWING UP` > `TRENDING` > `SIMMERING`) + editor pin-to-top override. Clicking any row navigates cleanly to `/event/[slug]`.
4. **Custom Deletion-Proof Receipt Cards:** Styled as terminal evidence cards displaying author name, `@handle`, original timestamp (converted to viewer local time), persisted tweet text, quote-tweet context, engagement snapshot at capture, optional R2 media thumbnail, `LIVE` / `DELETED — ARCHIVED` stamp, and links to both X and the Wayback Machine snapshot.

---

## 5. System Architecture (3-Repo Topology)

Three completely decoupled repositories and deployments keep the public site ultra-fast and isolate all admin/pipeline infrastructure:

```mermaid
flowchart LR
    U["Public Readers"] --> WEB["xhappening-web (Astro + Tailwind + ui-sdk on Cloudflare Pages)"]
    E["Solo Editor"] --> ADM["xhappening-admin (Vite + React + shadcn/ui on Cloudflare Pages)"]
    WEB -->|"Cached GET /v1/*"| API["xhappening-api (Hono Node/TS on Railway)"]
    ADM -->|"Cookie-Auth /admin/*"| API
    API --> DB[("Railway PostgreSQL + Drizzle + FTS")]
    API --> R2[("Cloudflare R2 -> cdn.xhappening.com")]
    API --> CF["Cloudflare Cache Purge API"]
    API --> EXT["4-Hr Pipeline: Grok X Search + Reddit/Trends/RSS + OpenRouter/DeepSeek + X API v2 + Wayback"]
    API --> MAIL["Resend (8:30 PM ET Daily Digest)"]
    WEB --> R2
```

| Repo | Domain & Host | Stack | Ownership |
| :--- | :--- | :--- | :--- |
| **`xhappening-web`** | `xhappening.com` (Cloudflare Pages/Workers) | Astro, Tailwind, `@ui-sdk/core`, `shadcn` tokens | Public SSR directory, SEO metadata, sitemaps, `Cmd+K` search, Turnstile Tip/Error form. Zero admin code. |
| **`xhappening-admin`** | `admin.xhappening.com` (Cloudflare Pages) | Vite, React, Tailwind, `shadcn/ui`, `@ui-sdk/core` | Login, Triage Queue, Event/Story/Entity editor, Same-Day Update builder, Autopilot toggle, Digest Studio, Submissions inbox. |
| **`xhappening-api`** | `api.xhappening.com` (Railway) | Node.js, TypeScript, Hono (`@hono/zod-openapi`), Drizzle ORM, Railway Postgres | DB schema, public/admin REST API, HMAC-signed `.xhappening.com` cookie auth, 4-hr ingestion cron, Satori/Resvg OG PNG generator -> R2, Resend digests, Cloudflare cache purge. |

---

## 6. Hybrid Ingestion Pipeline & Editorial Guardrails

### Option B3 Pipeline (4-Hour Sweeps + Manual Trigger)
1. **Discovery (`SignalProvider` Adapters):** Runs every 4 hours (6x/day) + on-demand via `/admin`:
   - **xAI Grok Live X Search:** Targeted sweeps across all 7 global English beats to surface live X-native controversies, viral threads, and ratio waves.
   - **Secondary Ripple Feeds (Free):** Google Trends, curated Reddit communities (`r/OutOfTheLoop`, `r/PopCultureChat`, `r/Fauxmoi`, `r/SubredditDrama`, `r/LivestreamFail`, `r/news`, `r/technology`, major sports subs), Hacker News, and culture RSS.
2. **Clustering & Neutral Drafting (OpenRouter -> DeepSeek):**
   - Deduplicates clusters against recent `EVENT`s and dismissed cluster hashes.
   - Detects whether a cluster is a **new Event**, a **Same-Day Escalation** (proposes an `EVENT_UPDATE` attached to today's existing Event), or part of an active **Multi-Day `STORY_ARC`**.
   - Outputs strict Zod-validated JSON using `DRAFT_LLM_MODEL` (default `deepseek/deepseek-v4.1-flash-1017` via OpenRouter, swappable via env var).
3. **Receipt Hydration & Archival:**
   - Calls **Official X API v2 (Pay-Per-Use)** strictly for the ~50–100 candidate/approved tweet URLs per day (~\$0.25–\$0.50/day).
   - Persists exact text/metadata in `receipts` and triggers an async Wayback Machine save.

### Editorial Safety & "Autopilot Mode" Rules
- **Default:** Strict human approval in `admin.xhappening.com` before any story goes live.
- **Autopilot Mode (Opt-In for Days Off):** Only auto-publishes candidates meeting ALL gates: `verification_status = 'confirmed_news'` OR category in `['sports', 'tech_ai', 'memes_viral']`, backed by **≥ 2 independent signal sources**, zero personal-allegation flags, and visibly stamped `AUTO-COMPILED EDITION` on the site.
- **Neutrality & Defamation Guardrails:**
  - Attribution-first voice (*"Viral posts accused..."*, *"In a now-deleted post, @handle wrote..."*).
  - Mandatory verification stamp (`Confirmed News`, `Viral Discourse`, `Unverified Rumor`, `Debunked`).
  - Hard exclusion of private individuals/doxxing, minors, and non-consensual content.
  - Inline `Updated / Corrected` changelog whenever a story is amended via editor or Turnstile error report.

---

## 7. Monthly Cost Estimate (Launch Budget)

| Component | Service | Est. Monthly Cost |
| :--- | :--- | :--- |
| Public + Admin Frontend | Cloudflare Pages/Workers + R2 + Turnstile | \$0–\$5/mo |
| Backend API + PostgreSQL | Railway (API service + Postgres) | \$10–\$20/mo |
| X-Native Discovery | xAI Grok Live X Search (6 sweeps/day) | \$10–\$25/mo |
| Clustering & JSON Drafting | OpenRouter (DeepSeek) | \$3–\$10/mo |
| Receipt Hydration | Official X API v2 Pay-Per-Use (~50–100 tweets/day) | \$8–\$15/mo |
| Daily/Weekly Email Digest | Resend | \$0–\$20/mo |
| **Total Launch Burn** | — | **~\$31–\$95/mo** |

---

## 8. 4-Week Solo MVP Roadmap

- **Week 1 (`xhappening-api` Core + Schema):** Initialize Railway Node/Hono + Drizzle Postgres schema + R2 upload client + HMAC cookie auth + OpenAPI spec + full CRUD endpoints + seed 3 realistic sample editions.
- **Week 2 (`xhappening-web` + `xhappening-admin` Core UI):** Build dark wire/terminal design tokens (`shadcn/ui` + `@ui-sdk/core`), all public Astro SSR routes (`/`, `/day/[date]`, `/event/[slug]`, `/story/[slug]`, `/who/[slug]`, `/category/[slug]`, `/archive`), `Cmd+K` search, Calendar picker, Turnstile Tip/Error modal, and the React admin manual editor + publish + Cloudflare cache purge + R2 OG card generator.
- **Week 3 (Option B3 Ingestion Pipeline + Triage UX):** Implement `SignalProvider` adapters (Grok Live X Search + Reddit/Trends/RSS), OpenRouter/DeepSeek clustering & same-day update detection, Official X API v2 receipt hydration, Wayback archiver, 4-hour Railway scheduler, Autopilot Mode gates, and the split-pane Triage Inbox in `xhappening-admin`.
- **Week 4 (Digest Studio, 5-Day Dry Run & Launch):** Wire Resend 8:30 PM ET daily/weekly digest builder + social recap thread/PNG exporter in `xhappening-admin`; run a 5-day silent dry run to tune prompts and verify < 25 min/day curation time; launch publicly on X, Bluesky, Threads, Show HN, Reddit, and Product Hunt with 5–7 live archive days populated.
