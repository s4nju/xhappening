# @xhappening/api

Backend API, PostgreSQL schema, editorial auth, media/OG generation, and Option B3 ingestion pipeline for **What Happened on Twitter Today?** (`api.xhappening.com`).

## Commands (from monorepo root)
```bash
pnpm db:migrate    # Apply Drizzle PostgreSQL migrations
pnpm db:seed       # Seed 3 realistic US-ET editions
pnpm dev:api       # Dev server on :8787
pnpm build:api     # Turborepo TypeScript build -> apps/api/dist
pnpm sync:types    # Regenerate packages/api-types from /openapi.json
```

## Admin publish recommendations

Apply migration `0006_publish_signals` before starting the updated API. The admin queue computes a weighted score for pending articles. Scores of 85+ indicate Ready now, 75–84 Ready, 60–74 Watch, and lower scores Low priority. Hold and Revise take precedence. A recommendation never triggers approval, dismissal, publication, or an autopilot setting change.

The clustering call supplies estimates for new stories. Older candidates use labeled estimates and their stored evidence without a paid backfill. Expanding the score in Triage shows each weight, data source, and any checks to resolve.

During creation the desk looks for missing primary X posts and independent coverage before writing. The verifier identifies the specific posts and reports that support the story. Only eligible posts and substantive reporting tied to supported claims count as reviewed evidence. The admin audit lists confirmed sources separately from discovery leads.

A draft that passes basic editing can receive one targeted revision within the existing revision, time and spend limits. The desk checks for partially supported claims, weak rubric sections, missing corroboration and missing X context. It runs verification again and keeps the strongest completed draft with its own evidence. A failed optional revision leaves the earlier draft available. Serious risks still require individual review. This process uses the configured search and model providers and can increase usage. It does not rewrite the pending queue.

With `ENABLE_PIPELINE_CRON=true` and `TWITTERAPI_IO_KEY`, eligible Watch candidates receive up to four observations at 15-minute intervals. Set `ENABLE_PUBLISH_WATCH=false` to disable paid checks independently. The worker reserves up to ten starts and 320 estimated tweet reads per Eastern day, subject to the shared provider budget. It tracks up to three posts and samples up to 20 direct replies once. Only aggregate reply counts are retained. Refreshes stop when the article leaves Watch, is reviewed, or reaches the time or budget limit.
