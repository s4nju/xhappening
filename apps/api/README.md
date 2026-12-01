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
